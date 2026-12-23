/**
 * OPE-1865 — purge the app's edge page cache after a write.
 *
 * The app Worker caches anonymous public pages (OPE-1854) for 5 minutes. Most
 * edits happen here, in the MCP Worker, and a Workers Cache purge only reaches
 * the entries of the entrypoint that calls it, so the purge runs inside the
 * app's `CachedPages` entrypoint (`purgePages`, an RPC method). This Worker
 * reaches it through the `APP_PAGE_CACHE` service binding
 * (`entrypoint = "CachedPages"` in wrangler.toml).
 *
 * Fail-soft by design: the write has already committed, a purge is a
 * freshness improvement, and the 5-minute TTL is the backstop. A failed or
 * refused purge is logged to error_logs and never reaches the caller.
 *
 * What gets purged per entity:
 *   - the detail page by PATH PREFIX (`/events/<slug>` also covers
 *     `/events/<slug>/2026` and `/events/<slug>/vendors`), old slug too on a
 *     rename;
 *   - the section's listing pages as EXACT paths (purged by their `path:` tag),
 *     never the whole section.
 * Not covered (the TTL handles it): a venue or promoter edit showing on the
 * EVENT pages that embed it.
 */
import { logError } from "./logger.js";

export type PurgeEntity = "event" | "vendor" | "venue" | "promoter";

export interface PurgeInput {
  paths: string[];
  pathPrefixes: string[];
}

export interface PurgeResult {
  ok: boolean;
  reason?: string;
  result?: unknown;
}

/** The app's `CachedPages.purgePages` as seen over the service binding. */
export interface PagePurgeBinding {
  purgePages(input: PurgeInput): Promise<PurgeResult>;
}

/**
 * Every public listing an event can appear on. Exact paths, one call; kept
 * well under the app's 30-path cap. Mirrors src/app/events/** and the home
 * page's upcoming-events block. A new listing route that is not added here is
 * merely stale for up to 5 minutes, which is today's behaviour.
 */
export const EVENT_LISTING_PATHS: readonly string[] = [
  "/",
  "/events",
  "/events/all",
  "/events/past",
  "/events/craft-fairs",
  "/events/craft-shows",
  "/events/fairs",
  "/events/farmers-markets",
  "/events/festivals",
  "/events/markets",
  "/events/maine",
  "/events/new-hampshire",
  "/events/vermont",
  "/events/massachusetts",
  "/events/connecticut",
  "/events/rhode-island",
];

const SECTION: Record<PurgeEntity, { base: string; listings: readonly string[] }> = {
  event: { base: "/events", listings: EVENT_LISTING_PATHS },
  vendor: { base: "/vendors", listings: ["/vendors", "/vendors/browse"] },
  venue: { base: "/venues", listings: ["/venues", "/venues/browse"] },
  promoter: { base: "/promoters", listings: ["/promoters"] },
};

/** Slugs are `[a-z0-9-]` by construction (createSlug); anything else is not a
 *  page path we would ever cache, so it is dropped rather than sent. */
const SLUG = /^[a-z0-9][a-z0-9-]*$/;

/** The pages to purge for one entity write. Pure. */
export function purgeInputFor(
  entity: PurgeEntity,
  slugs: ReadonlyArray<string | null | undefined>,
  opts: { listings?: boolean } = {}
): PurgeInput {
  const section = SECTION[entity];
  const prefixes = [
    ...new Set(
      slugs.filter((s): s is string => !!s && SLUG.test(s)).map((s) => `${section.base}/${s}`)
    ),
  ];
  return {
    paths: opts.listings === false ? [] : [...section.listings],
    pathPrefixes: prefixes,
  };
}

const PURGE_TIMEOUT_MS = 3000;

/**
 * Ask the app to purge. Never throws. Returns what happened so the caller can
 * report it, or null when there is nothing to do (no binding, empty ask).
 */
export async function purgeEdgePages(
  env: { APP_PAGE_CACHE?: PagePurgeBinding; DB?: D1Database },
  input: PurgeInput,
  source: string
): Promise<PurgeResult | null> {
  if (input.paths.length === 0 && input.pathPrefixes.length === 0) return null;
  const binding = env.APP_PAGE_CACHE;
  if (!binding || typeof binding.purgePages !== "function") return null;
  let outcome: PurgeResult;
  try {
    outcome = await Promise.race([
      binding.purgePages(input),
      new Promise<PurgeResult>((resolve) =>
        setTimeout(() => resolve({ ok: false, reason: "timeout" }), PURGE_TIMEOUT_MS)
      ),
    ]);
  } catch (err) {
    outcome = { ok: false, reason: `threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!outcome?.ok) {
    await logError(env.DB ?? null, {
      level: "warn",
      source: "mcp:edge-purge",
      message: `edge page purge failed (${outcome?.reason ?? "no result"}); the 5-minute TTL still applies`,
      context: { source, paths: input.paths.length, pathPrefixes: input.pathPrefixes },
    }).catch(() => {});
  }
  return outcome;
}
