/**
 * OPE-1854 — the decisions that keep a signed-in page out of the shared
 * Workers Cache, and keep the cache from storing anything it should not.
 *
 * The failure this guards is one visitor's page served to another. Each of the
 * three layers (gateway decision, anonymized forward, response stamp) is
 * tested on its own, so a regression in one is visible even while the others
 * still happen to hold.
 */
import { describe, it, expect } from "vitest";
import {
  DYNAMIC_PAGE_TTL_SECONDS,
  EDGE_CACHE_DECISION_HEADER,
  STATIC_PAGE_TTL_SECONDS,
  anonymizeForCache,
  decideEdgeCache,
  edgeCacheKey,
  edgeCacheRouteFor,
  hasSessionCookieAnyShape,
  isEdgeCacheEnabled,
  stampEdgeCachePolicy,
} from "../edge-page-cache";

const ORIGIN = "https://meetmeatthefair.com";
const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  new Request(`${ORIGIN}${path}`, { method, headers });

const html = (init: ResponseInit & { headers?: Record<string, string> } = {}) =>
  new Response("<html>anon</html>", {
    status: init.status ?? 200,
    headers: { "content-type": "text/html; charset=utf-8", ...(init.headers ?? {}) },
  });

describe("the flag (wrangler.toml EDGE_PAGE_CACHE)", () => {
  it('is on only for the exact string "true"', () => {
    expect(isEdgeCacheEnabled({ EDGE_PAGE_CACHE: "true" })).toBe(true);
    expect(isEdgeCacheEnabled({ EDGE_PAGE_CACHE: "false" })).toBe(false);
    expect(isEdgeCacheEnabled({ EDGE_PAGE_CACHE: "TRUE" })).toBe(false);
    expect(isEdgeCacheEnabled({})).toBe(false);
    expect(isEdgeCacheEnabled(undefined)).toBe(false);
  });

  it("off means nothing is routed to the cache, even an anonymous hot page", () => {
    expect(decideEdgeCache(get("/events/maine"), false)).toEqual({
      cache: false,
      reason: "flag-off",
    });
  });
});

describe("layer 1 — the gateway never sends a credentialed request to the cache", () => {
  it("routes a plain anonymous GET of a hot page (positive landmark)", () => {
    const d = decideEdgeCache(get("/events/maine"), true);
    expect(d.cache).toBe(true);
  });

  it.each([
    ["authjs.session-token=abc"],
    ["__Secure-authjs.session-token=abc"],
    ["__Secure-authjs.session-token.0=abc; __Secure-authjs.session-token.1=def"], // chunked JWT
    ["_ga=1; __Secure-authjs.session-token.0=abc"], // chunked, not first
    ["__Secure-next-auth.session-token=abc"],
    ["__Host-authjs.session-token=abc"],
  ])("bypasses with session cookie %s", (cookie) => {
    expect(decideEdgeCache(get("/events/maine", { cookie }), true)).toEqual({
      cache: false,
      reason: "session-cookie",
    });
  });

  // /api/auth/session sets these on every anonymous visitor; they are not
  // identity, and layer 2 strips them before the render anyway.
  it.each([
    ["__Host-authjs.csrf-token=abc"],
    ["authjs.csrf-token=abc; authjs.callback-url=http%3A%2F%2Flocalhost"],
  ])("still caches an anonymous visitor carrying only %s", (cookie) => {
    expect(decideEdgeCache(get("/events/maine", { cookie }), true).cache).toBe(true);
  });

  it("does not mistake an unrelated cookie for a session", () => {
    expect(hasSessionCookieAnyShape("_ga=GA1.1.1; consent=1")).toBe(false);
    expect(hasSessionCookieAnyShape("my.session-token=x")).toBe(false);
    expect(decideEdgeCache(get("/events/maine", { cookie: "_ga=GA1.1.1" }), true).cache).toBe(true);
  });

  it("bypasses any request with an Authorization header", () => {
    expect(
      decideEdgeCache(get("/events/maine", { authorization: "Bearer mmatf_x" }), true)
    ).toEqual({ cache: false, reason: "authorization" });
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])("bypasses %s", (method) => {
    expect(decideEdgeCache(get("/events/maine", {}, method), true)).toEqual({
      cache: false,
      reason: "method",
    });
  });

  it("routes HEAD like GET (they share an entry)", () => {
    expect(decideEdgeCache(get("/events/maine", {}, "HEAD"), true).cache).toBe(true);
  });

  it.each([
    [{ rsc: "1" }],
    [{ "next-router-state-tree": "%5B%22%22%5D" }],
    [{ "next-router-prefetch": "1" }],
    [{ "next-action": "abc" }],
  ])("bypasses Next client-router requests %o", (headers) => {
    expect(decideEdgeCache(get("/events/maine", headers), true)).toEqual({
      cache: false,
      reason: "rsc",
    });
  });

  it("bypasses an ?_rsc= flight request", () => {
    expect(decideEdgeCache(get("/events/maine?_rsc=1x2y"), true)).toEqual({
      cache: false,
      reason: "rsc",
    });
  });
});

describe("the path allow-list", () => {
  it.each([
    "/",
    "/events",
    "/events/maine",
    "/events/all",
    "/events/past",
    "/events/craft-fairs",
    "/events/some-fair-slug",
    "/events/some-fair-slug/2027",
    "/events/some-fair-slug/vendors",
    "/vendors",
    "/vendors/acme-pottery",
    "/venues",
    "/venues/fryeburg-fairgrounds",
    "/promoters",
    "/promoters/some-org",
    "/performers",
    "/performers/a-band",
    "/blog",
    "/blog/a-post",
    "/list-your-event",
  ])("caches %s for the dynamic TTL", (path) => {
    expect(edgeCacheRouteFor(path)?.ttl).toBe(DYNAMIC_PAGE_TTL_SECONDS);
  });

  it.each([
    "/help",
    "/help/how-to-list",
    "/for-vendors",
    "/for-promoters",
    "/about",
    "/faq",
    "/privacy",
    "/terms",
  ])("caches %s for the static TTL", (path) => {
    expect(edgeCacheRouteFor(path)?.ttl).toBe(STATIC_PAGE_TTL_SECONDS);
  });

  it.each([
    "/api/auth/session",
    "/api/events",
    "/admin",
    "/admin/events",
    "/login",
    "/register",
    "/dashboard",
    "/vendor/profile",
    "/promoter/events",
    "/suggest-event",
    "/claim/vendor/acme",
    "/search",
    "/go/abc",
    "/unsubscribe",
    "/feedback/tok",
    "/verify-email/tok",
    "/newsletter/2026-12-14",
    "/sitemap.xml",
    "/sitemap-events.xml",
    "/help/how-to-list.md",
    "/events/a/b/c",
    "/events/new",
    "/vendors/acme/edit",
    "/events/maine/",
    "/events//x",
  ])("never caches %s", (path) => {
    expect(edgeCacheRouteFor(path)).toBeNull();
    expect(decideEdgeCache(get(path), true).cache).toBe(false);
  });
});

describe("the cache key", () => {
  it("drops tracking params and sorts the rest", () => {
    const a = edgeCacheKey(new URL(`${ORIGIN}/events?b=2&utm_source=x&a=1&gclid=z`));
    const b = edgeCacheKey(new URL(`${ORIGIN}/events?a=1&b=2`));
    expect(a).toBe("/events?a=1&b=2");
    expect(a).toBe(b);
  });

  it("is the bare path when nothing meaningful is left", () => {
    expect(edgeCacheKey(new URL(`${ORIGIN}/events/maine?utm_campaign=dec`))).toBe("/events/maine");
  });

  it("keeps page and filter params apart", () => {
    expect(edgeCacheKey(new URL(`${ORIGIN}/events?page=2`))).not.toBe(
      edgeCacheKey(new URL(`${ORIGIN}/events?page=3`))
    );
  });
});

describe("layer 2 — what the cached entrypoint receives is anonymous", () => {
  it("strips Cookie, Authorization and Accept-Encoding, keeps the rest", () => {
    const original = get("/events/maine", {
      cookie: "_ga=1; authjs.session-token=abc",
      authorization: "Bearer x",
      "accept-encoding": "gzip, br",
      "user-agent": "UA",
      "cf-connecting-ip": "203.0.113.9",
    });
    const fwd = anonymizeForCache(original);
    expect(fwd.headers.has("cookie")).toBe(false);
    expect(fwd.headers.has("authorization")).toBe(false);
    expect(fwd.headers.has("accept-encoding")).toBe(false);
    expect(fwd.headers.get("user-agent")).toBe("UA");
    expect(fwd.headers.get("cf-connecting-ip")).toBe("203.0.113.9");
    expect(fwd.url).toBe(original.url);
    // The original is untouched — the gateway's own copy still carries it.
    expect(original.headers.get("cookie")).toContain("session-token");
  });
});

describe("layer 3 — the response stamp", () => {
  const req = get("/events/maine");

  it("shares a 200 HTML page at the edge only, leaving the browser header alone", () => {
    const res = stampEdgeCachePolicy(
      req,
      html({ headers: { "cache-control": "public, max-age=0, must-revalidate" } })
    );
    expect(res.headers.get("cloudflare-cdn-cache-control")).toBe(
      `public, max-age=${DYNAMIC_PAGE_TTL_SECONDS}`
    );
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(res.headers.get("cache-tag")).toBe("page,events,path:events:maine");
    expect(res.headers.get(EDGE_CACHE_DECISION_HEADER)).toBe(
      `shared; ttl=${DYNAMIC_PAGE_TTL_SECONDS}`
    );
    expect(res.status).toBe(200);
  });

  it.each([
    ["a Set-Cookie", html({ headers: { "set-cookie": "a=b" } }), "set-cookie"],
    ["a 404", html({ status: 404 }), "status-404"],
    ["a 500", html({ status: 500 }), "status-500"],
    ["a 304", new Response(null, { status: 304 }), "status-304"],
    ["a redirect", new Response(null, { status: 301, headers: { location: "/x" } }), "status-301"],
    ["JSON", new Response("{}", { headers: { "content-type": "application/json" } }), "not-html"],
    ["no content-type", new Response("x"), "not-html"],
    ["Vary: *", html({ headers: { vary: "*" } }), "vary-star"],
  ])(
    "never shares %s — stamps no-store so heuristic freshness cannot cache it",
    (_label, response, reason) => {
      const res = stampEdgeCachePolicy(req, response);
      expect(res.headers.get("cloudflare-cdn-cache-control")).toBe("no-store");
      expect(res.headers.get(EDGE_CACHE_DECISION_HEADER)).toBe(`skip; ${reason}`);
      expect(res.headers.has("cache-tag")).toBe(false);
    }
  );

  it("never shares a path off the allow-list even if the gateway were wrong", () => {
    const res = stampEdgeCachePolicy(get("/dashboard"), html());
    expect(res.headers.get("cloudflare-cdn-cache-control")).toBe("no-store");
    expect(res.headers.get(EDGE_CACHE_DECISION_HEADER)).toBe("skip; path");
  });

  it("keeps the body and status", async () => {
    const res = stampEdgeCachePolicy(req, html());
    expect(await res.text()).toBe("<html>anon</html>");
  });
});
