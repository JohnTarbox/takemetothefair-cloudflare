/**
 * OPE-1854 — Workers Cache for anonymous public pages.
 *
 * The app Worker renders every public page on every request, so a crawler
 * flood that gets past the WAF costs a Worker run plus D1 reads per hit (the
 * 2026-12-19 flood: ~133k requests in 3 h from residential IPs that no IP/ASN/UA
 * rule can separate from real visitors). Workers Cache puts a tiered cache in
 * front of a Worker *entrypoint* and collapses concurrent misses per key, so a
 * burst on one URL runs the Worker about once per data center per TTL.
 *
 * Shape (Cloudflare's "gateway" pattern, /workers/cache/examples/):
 *
 *   eyeball ─▶ default entrypoint (cache DISABLED in wrangler.toml `exports`)
 *                 │  decideEdgeCache(): flag on? anonymous? GET/HEAD? HTML
 *                 │  navigation (not RSC)? allow-listed path?
 *                 ├─ no  ─▶ OpenNext handler, exactly as before
 *                 └─ yes ─▶ ctx.exports.CachedPages.fetch(stripped request)
 *                              (cache ENABLED) ─▶ OpenNext handler
 *                                               ─▶ stampEdgeCachePolicy()
 *
 * Everything that decides *whether* something is shared lives here, as pure
 * functions, so it is unit-tested without a Worker runtime. `worker.ts` at the
 * repo root is only wiring.
 *
 * ── What keeps a signed-in page out of the shared cache (three layers) ──────
 * 1. The gateway never routes a request carrying an Auth.js / next-auth
 *    SESSION cookie (plain or chunked `.0`/`.1`, any `__Secure-`/`__Host-`
 *    prefix) or an `Authorization` header to the cached entrypoint, so a
 *    signed-in visitor always gets their own render.
 *    NOT the csrf-token / callback-url cookies: `/api/auth/session` sets both
 *    on EVERY anonymous visitor (measured under `wrangler dev`), so keying on
 *    them would bypass the cache for every real browser after its first page.
 *    Layer 2 is why that is safe: a missed session cookie could only show a
 *    signed-in visitor the anonymous page, never someone else's data.
 * 2. The request forwarded to the cached entrypoint has `Cookie` and
 *    `Authorization` DELETED, so even if (1) were wrong the render is
 *    anonymous — `auth()` sees no cookie. The cache can only ever hold what an
 *    anonymous visitor would see.
 * 3. The inner entrypoint marks a response shareable only when it is a 200
 *    `text/html` with no `Set-Cookie`. Everything else is stamped `no-store`
 *    (Workers Cache would otherwise apply RFC 9111 heuristic freshness — a 200
 *    with no cache header is cached for ~2 h).
 *
 * ── Edge TTL vs browser TTL ────────────────────────────────────────────────
 * The edge TTL goes in `Cloudflare-CDN-Cache-Control`, which outranks
 * `Cache-Control` for Cloudflare and is STRIPPED before the browser. The
 * browser keeps whatever `Cache-Control` the app already sends (OPE-332's
 * `public, max-age=0, must-revalidate`), so a visitor who signs in never sees
 * a stale anonymous copy out of their own browser cache.
 *
 * ── Freshness ──────────────────────────────────────────────────────────────
 * Short TTLs as the backstop, plus purge-on-edit (OPE-1865): the cached
 * entrypoint exposes `purgePages()` over RPC, because a purge only reaches the
 * entries of the entrypoint that calls it, and writers (mostly the MCP Worker)
 * reach it through a service binding to that entrypoint. See
 * `buildPurgeRequest` below. 5 minutes on anything data-driven is
 * the same staleness the KV listing caches (OPE-1662/1668/1677) already accept.
 * Responses carry `Cache-Tag`s so a later purge path has something to target.
 * Each deploy is a new Worker version and therefore a cold cache.
 */

/** wrangler.toml `[vars]` key. Plain var, committed: a dashboard flip is wiped
 *  by the next deploy (OPE-284), so the file IS the live value. */
export const EDGE_PAGE_CACHE_FLAG = "EDGE_PAGE_CACHE";

/** Response header naming what the cached entrypoint decided. Stored with the
 *  entry, so a HIT shows it too — the post-deploy probe reads it. */
export const EDGE_CACHE_DECISION_HEADER = "x-edge-cache";

/** Data-driven pages: listings and detail pages. */
export const DYNAMIC_PAGE_TTL_SECONDS = 300;
/** Marketing / legal / help copy that only changes with a deploy (and every
 *  deploy is a cold cache anyway). */
export const STATIC_PAGE_TTL_SECONDS = 3600;

export interface EdgeCacheRoute {
  ttl: number;
  /** Cache-Tag values, comma-joined on the response. */
  tags: string[];
}

const STATIC_EXACT = new Set([
  "/about",
  "/faq",
  "/privacy",
  "/terms",
  "/vendor-guide",
  "/for-vendors",
  "/for-promoters",
  "/help",
]);

const DYNAMIC_EXACT = new Set([
  "/",
  "/events",
  "/vendors",
  "/venues",
  "/promoters",
  "/performers",
  "/blog",
  "/list-your-event",
]);

/** Public sections whose children are anonymous detail/listing pages.
 *  `maxDepth` counts segments AFTER the prefix:
 *  /events/<state|category|all|past|slug>, /events/<slug>/<year|vendors>. */
const DYNAMIC_PREFIXES: ReadonlyArray<{ prefix: string; maxDepth: number; tag: string }> = [
  { prefix: "/events/", maxDepth: 2, tag: "events" },
  { prefix: "/vendors/", maxDepth: 1, tag: "vendors" },
  { prefix: "/venues/", maxDepth: 1, tag: "venues" },
  { prefix: "/promoters/", maxDepth: 1, tag: "promoters" },
  { prefix: "/performers/", maxDepth: 1, tag: "performers" },
  { prefix: "/blog/", maxDepth: 1, tag: "blog" },
];

/** Children of an allowed prefix that are NOT anonymous pages. Defensive: none
 *  exist today, but a future `/events/new` form must not inherit caching. */
const DENY_SEGMENTS = new Set(["new", "edit", "create", "submit", "manage", "claim", "admin"]);

/** A path segment that looks like a file (`.md`, `.xml`, `.json`) is not an
 *  HTML page — `/help/<slug>.md` has its own Cache-Control in middleware. */
const FILE_LIKE = /\.[a-z0-9]{1,5}$/i;

/**
 * OPE-1865 — the per-page tag. Every cached response carries one, so a write
 * can purge an EXACT page (a listing like `/events/maine`) without purging its
 * whole section. Detail pages are purged by path prefix instead (it also covers
 * `/events/<slug>/2026` and `/vendors`), so this tag matters most for listings.
 *
 * Cache-Tag values are case-insensitive and may not contain spaces or commas;
 * slugs and our paths are `[a-z0-9-]`, so `/` → `:` keeps the tag readable and
 * well inside the 1,024-character tag limit.
 */
export function pathTag(pathname: string): string {
  const body = pathname === "/" ? "home" : pathname.replace(/^\//, "").replace(/\//g, ":");
  return `path:${body.toLowerCase().replace(/[^a-z0-9:_-]/g, "-")}`;
}

/** Allow-list lookup. `null` = never cache this path. */
export function edgeCacheRouteFor(pathname: string): EdgeCacheRoute | null {
  const route = edgeCacheRouteForUntagged(pathname);
  return route ? { ...route, tags: [...route.tags, pathTag(pathname)] } : null;
}

function edgeCacheRouteForUntagged(pathname: string): EdgeCacheRoute | null {
  if (pathname.length > 1 && pathname.endsWith("/")) return null; // Next 308s these
  if (STATIC_EXACT.has(pathname)) {
    return { ttl: STATIC_PAGE_TTL_SECONDS, tags: ["page", "static"] };
  }
  if (DYNAMIC_EXACT.has(pathname)) {
    const tag = pathname === "/" ? "home" : pathname.slice(1);
    return { ttl: DYNAMIC_PAGE_TTL_SECONDS, tags: ["page", tag] };
  }
  if (pathname.startsWith("/help/")) {
    const rest = pathname.slice("/help/".length);
    if (rest && !rest.includes("/") && !FILE_LIKE.test(rest)) {
      return { ttl: STATIC_PAGE_TTL_SECONDS, tags: ["page", "static"] };
    }
    return null;
  }
  for (const { prefix, maxDepth, tag } of DYNAMIC_PREFIXES) {
    if (!pathname.startsWith(prefix)) continue;
    const segments = pathname.slice(prefix.length).split("/");
    if (segments.length === 0 || segments.length > maxDepth) return null;
    if (segments.some((s) => s === "" || DENY_SEGMENTS.has(s) || FILE_LIKE.test(s))) return null;
    return { ttl: DYNAMIC_PAGE_TTL_SECONDS, tags: ["page", tag] };
  }
  return null;
}

/** An Auth.js / next-auth SESSION cookie in any shape: plain, chunked
 *  (`session-token.0=` — Auth.js splits a JWT over ~4 KB), any prefix.
 *  `hasSessionCookie` (conditional-get.ts) misses the chunked form. */
const SESSION_COOKIE = /(^|;\s*)(__Secure-|__Host-)?(authjs|next-auth)\.session-token(\.\d+)?=/;

export function hasSessionCookieAnyShape(cookieHeader: string | null): boolean {
  return !!cookieHeader && SESSION_COOKIE.test(cookieHeader);
}

/** Request headers that mark a Next.js client-router (RSC) request rather than
 *  a document navigation. Those responses are flight payloads keyed on router
 *  state; they stay uncached. */
const RSC_REQUEST_HEADERS = [
  "rsc",
  "next-router-state-tree",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "next-action",
  "next-url",
];

/** Query params that never change a page's HTML. Dropped from the cache key so
 *  a campaign link does not make its own cache entry per click. */
const TRACKING_PARAM =
  /^(utm_[a-z]+|gclid|gbraid|wbraid|fbclid|msclkid|mc_cid|mc_eid|_ga|_gl|ref)$/i;

export type EdgeCacheDecision =
  { cache: true; route: EdgeCacheRoute; cacheKey: string } | { cache: false; reason: string };

export function isEdgeCacheEnabled(env: Record<string, unknown> | undefined): boolean {
  return String(env?.[EDGE_PAGE_CACHE_FLAG] ?? "false") === "true";
}

/** The gateway's whole decision. Pure: request + flag in, decision out. */
export function decideEdgeCache(request: Request, enabled: boolean): EdgeCacheDecision {
  if (!enabled) return { cache: false, reason: "flag-off" };
  if (request.method !== "GET" && request.method !== "HEAD") {
    return { cache: false, reason: "method" };
  }
  const h = request.headers;
  if (h.has("authorization")) return { cache: false, reason: "authorization" };
  if (hasSessionCookieAnyShape(h.get("cookie"))) return { cache: false, reason: "session-cookie" };
  if (RSC_REQUEST_HEADERS.some((name) => h.has(name))) return { cache: false, reason: "rsc" };

  const url = new URL(request.url);
  if (url.searchParams.has("_rsc")) return { cache: false, reason: "rsc" };
  const route = edgeCacheRouteFor(url.pathname);
  if (!route) return { cache: false, reason: "path" };
  return { cache: true, route, cacheKey: edgeCacheKey(url) };
}

/** Path + query with tracking params removed and the rest sorted, so
 *  `?b=2&a=1&utm_source=x` and `?a=1&b=2` share an entry. */
export function edgeCacheKey(url: URL): string {
  const kept = [...url.searchParams.entries()]
    .filter(([k]) => !TRACKING_PARAM.test(k))
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : a < b ? -1 : 1));
  if (kept.length === 0) return url.pathname;
  return `${url.pathname}?${new URLSearchParams(kept).toString()}`;
}

/**
 * The request handed to the cached entrypoint. Credentials are removed so the
 * render is anonymous by construction (layer 2), and `Accept-Encoding` is
 * removed because the app's `Vary` includes it and every textual spelling
 * would otherwise become its own variant (the edge compresses for the client).
 */
export function anonymizeForCache(request: Request): Request {
  const forwarded = new Request(request);
  forwarded.headers.delete("cookie");
  forwarded.headers.delete("authorization");
  forwarded.headers.delete("accept-encoding");
  return forwarded;
}

/** Why a response from the cached entrypoint may NOT be shared, or null. */
export function unshareableReason(response: Response): string | null {
  if (response.status !== 200) return `status-${response.status}`;
  if (response.headers.has("set-cookie")) return "set-cookie";
  const type = response.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("text/html")) return "not-html";
  if ((response.headers.get("vary") ?? "").includes("*")) return "vary-star";
  return null;
}

/**
 * Layer 3: stamp the edge policy on what the cached entrypoint returns.
 * Always returns a new Response (OpenNext responses can have immutable headers).
 */
export function stampEdgeCachePolicy(request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  const route = edgeCacheRouteFor(new URL(request.url).pathname);
  const reason = route ? unshareableReason(response) : "path";
  if (route && reason === null) {
    headers.set("Cloudflare-CDN-Cache-Control", `public, max-age=${route.ttl}`);
    headers.set("Cache-Tag", route.tags.join(","));
    headers.set(EDGE_CACHE_DECISION_HEADER, `shared; ttl=${route.ttl}`);
  } else {
    headers.set("Cloudflare-CDN-Cache-Control", "no-store");
    headers.set(EDGE_CACHE_DECISION_HEADER, `skip; ${reason}`);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// ── OPE-1865: purge-on-edit ─────────────────────────────────────────────────

/** What a writer asks to purge. `paths` are exact pages (purged by their
 *  `pathTag`); `pathPrefixes` purge a page and everything under it. */
export interface PagePurgeInput {
  paths?: string[];
  pathPrefixes?: string[];
}

/** Bounds on one purge call. A write touches a handful of pages; anything near
 *  these limits is a bulk run, which should let the 5-minute TTL do the work
 *  rather than spend Cloudflare's purge rate limit (Free-tier limits apply to
 *  Workers Cache whatever the plan). */
export const MAX_PURGE_PATHS = 30;
export const MAX_PURGE_PREFIXES = 30;

/** Prefixes too broad to purge on an edit: they would empty a whole section,
 *  which is `purgeEverything` under another name. */
const TOO_BROAD_PREFIXES = new Set([
  "/",
  "/events",
  "/events/",
  "/vendors",
  "/vendors/",
  "/venues",
  "/venues/",
  "/promoters",
  "/promoters/",
  "/performers",
  "/performers/",
  "/blog",
  "/blog/",
]);

export type PagePurgeRequest =
  { ok: true; tags: string[]; pathPrefixes: string[] } | { ok: false; reason: string };

/**
 * Validate a writer's purge ask and turn it into the `ctx.cache.purge()`
 * options. Pure, so the rules are unit-tested without a Worker runtime.
 * Never produces `purgeEverything`.
 */
export function buildPurgeRequest(input: PagePurgeInput): PagePurgeRequest {
  const paths = [...new Set(input.paths ?? [])];
  const prefixes = [...new Set(input.pathPrefixes ?? [])];
  if (paths.length === 0 && prefixes.length === 0) return { ok: false, reason: "empty" };
  if (paths.length > MAX_PURGE_PATHS || prefixes.length > MAX_PURGE_PREFIXES) {
    return { ok: false, reason: "too-many" };
  }
  for (const p of [...paths, ...prefixes]) {
    if (typeof p !== "string" || !p.startsWith("/") || p.includes("?") || /\s|,/.test(p)) {
      return { ok: false, reason: "bad-path" };
    }
  }
  if (prefixes.some((p) => TOO_BROAD_PREFIXES.has(p))) return { ok: false, reason: "too-broad" };
  return { ok: true, tags: paths.map(pathTag), pathPrefixes: prefixes };
}
