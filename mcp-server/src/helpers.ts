/** Shared helpers for MCP tool implementations */

import { formatDateOnly as canonicalFormatDateOnly } from "@takemetothefair/datetime";
import { mainAppBindingRequest } from "./main-app-fetch.js";

// Canonical decodeHtmlEntities, createSlug, dollarsToCents, formatPrice all
// live in packages/utils. Re-exported here so all existing
// `import { ... } from "../helpers.js"` call sites in MCP tools keep working.
export {
  decodeHtmlEntities,
  stripToolCallMarkup,
  sanitizeProse,
  createSlug,
  unsafeSlug,
  appendSlugSegment,
  dollarsToCents,
  formatPrice,
  computeVendorCompletenessScore,
  computeEventCompletenessScore,
  SITEMAP_MIN_COMPLETENESS,
  // DQ2 (2026-06-04) — coerce address-as-name at venue ingest. Used by
  // create_venue (admin.ts) and suggest_event venue auto-create (vendor.ts).
  coerceVenueNameAtIngest,
} from "@takemetothefair/utils";
export type { Slug } from "@takemetothefair/utils";

import { eq, ne } from "drizzle-orm";
import {
  vendors,
  eventDays,
  events,
  enrichmentLog,
  containsCI,
  nameOrSlugContains,
  eventInStateWhere,
  vendorInProgramWhere,
  type VendorProgram,
} from "./schema.js";
import {
  computeVendorCompletenessScore as _scoreVendor,
  computeEventCompletenessScore as _scoreEvent,
  internalKeyToSend,
} from "@takemetothefair/utils";
import type { Db } from "./db.js";

/**
 * §10.2 post-write completeness recompute. Mirrors src/lib/completeness.ts;
 * MCP needs its own copy because the lib alias isn't in scope.
 */
export async function recomputeVendorCompleteness(
  db: Db,
  vendorId: string
): Promise<number | null> {
  const [row] = await db
    .select({
      description: vendors.description,
      logoUrl: vendors.logoUrl,
      contactPhone: vendors.contactPhone,
      contactEmail: vendors.contactEmail,
      website: vendors.website,
      vendorType: vendors.vendorType,
      products: vendors.products,
      claimed: vendors.claimed,
    })
    .from(vendors)
    .where(eq(vendors.id, vendorId))
    .limit(1);
  if (!row) return null;
  const score = _scoreVendor(row);
  await db
    .update(vendors)
    // A derived score is not an edit: keep updated_at, which $onUpdateFn would bump (OPE-1596).
    .set({ completenessScore: score, updatedAt: sql`${vendors.updatedAt}` })
    .where(and(eq(vendors.id, vendorId), ne(vendors.completenessScore, score)));
  return score;
}

/**
 * §10.2 enrichment logger (MCP mirror of src/lib/enrichment-log.ts). Both
 * codebases need to write to enrichment_log; keeping the shared part minimal
 * (one INSERT + optional UPDATE) is cheaper than promoting to a workspace pkg.
 */
export type EnrichmentSource =
  "ai_workers" | "scraper" | "manual_admin" | "vendor_self" | "mcp_create" | "browser_enrich";
export type EnrichmentStatus = "success" | "failure" | "skipped";

export async function logEnrichment(
  db: Db,
  p: {
    targetType: "vendor" | "event" | "promoter" | "performer";
    targetId: string;
    source: EnrichmentSource;
    status: EnrichmentStatus;
    fieldsChanged?: string[];
    notes?: string;
    actorUserId?: string | null;
  }
): Promise<void> {
  const now = new Date();
  await db.insert(enrichmentLog).values({
    targetType: p.targetType,
    targetId: p.targetId,
    source: p.source,
    status: p.status,
    attemptedAt: now,
    finishedAt: p.status === "skipped" ? null : now,
    fieldsChanged: p.fieldsChanged ? JSON.stringify(p.fieldsChanged) : null,
    notes: p.notes ?? null,
    actorUserId: p.actorUserId ?? null,
  });

  if (p.status === "success" && p.targetType === "vendor") {
    await db
      .update(vendors)
      .set({ enrichmentSource: p.source, enrichmentAttemptedAt: now })
      .where(eq(vendors.id, p.targetId));
  }
}

export async function recomputeEventCompleteness(db: Db, eventId: string): Promise<number | null> {
  const [row] = await db
    .select({
      description: events.description,
      startDate: events.startDate,
      endDate: events.endDate,
      venueId: events.venueId,
      isStatewide: events.isStatewide,
      categories: events.categories,
      imageUrl: events.imageUrl,
      ticketPriceMinCents: events.ticketPriceMinCents,
      ticketPriceMaxCents: events.ticketPriceMaxCents,
    })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!row) return null;
  const score = _scoreEvent(row);
  await db
    .update(events)
    // A derived score is not an edit: keep updated_at, which $onUpdateFn would bump (OPE-1596).
    .set({ completenessScore: score, updatedAt: sql`${events.updatedAt}` })
    .where(and(eq(events.id, eventId), ne(events.completenessScore, score)));
  return score;
}

/** Parse "City, ST" into { city, state }. Returns nulls if unparseable. */
export function parseLocation(location: string): { city: string | null; state: string | null } {
  const lastComma = location.lastIndexOf(",");
  if (lastComma === -1) return { city: location.trim() || null, state: null };
  const city = location.slice(0, lastComma).trim() || null;
  const state = location.slice(lastComma + 1).trim() || null;
  return { city, state };
}

/** Parse a JSON string array stored in SQLite, returning string[] */
export function parseJsonArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    return JSON.parse(value);
  } catch {
    return [];
  }
}

/** Format a Date as "Mon, Jan 15, 2026" (UTC). MCP-specific contract:
 *  returns `null` (not "") for null/undefined input, because tool responses
 *  encode "missing date" semantically as null in JSON. Routes through the
 *  canonical formatter from @takemetothefair/datetime for the actual format. */
export function formatDate(date: Date | null | undefined): string | null {
  if (!date) return null;
  return canonicalFormatDateOnly(date) || null;
}

/** Format a date range as a human-readable string. MCP-specific contract
 *  with "Ends X" / "Starts X" prefixes when only one bound is set, distinct
 *  from the canonical formatDateRange "TBD"/"start - end" semantics. */
export function formatDateRange(
  start: Date | null | undefined,
  end: Date | null | undefined
): string {
  if (!start && !end) return "TBD";
  if (!start) return `Ends ${formatDate(end)}`;
  if (!end) return `Starts ${formatDate(start)}`;
  const s = formatDate(start);
  const e = formatDate(end);
  return s === e ? s! : `${s} – ${e}`;
}

/** Strip LIKE wildcards from user input to prevent wildcard injection.
 *  Drizzle's like() doesn't support ESCAPE clauses, so we remove them. */
export function escapeLike(s: string): string {
  return s.replace(/[%_]/g, "");
}

// PUBLIC_EVENT_STATUSES and PUBLIC_VENDOR_STATUSES re-exported from
// the canonical @takemetothefair/constants package. Single source of truth.
export {
  PUBLIC_EVENT_STATUSES,
  PUBLIC_VENDOR_STATUSES,
  PUBLIC_LIFECYCLE_STATUSES,
} from "@takemetothefair/constants";

import { and, inArray as inArrayMcp, isNull as isNullMcp, or as orMcp, sql } from "drizzle-orm";
import {
  PUBLIC_EVENT_STATUSES as PE,
  PUBLIC_LIFECYCLE_STATUSES as PL,
} from "@takemetothefair/constants";

/** Mirrors src/lib/event-lifecycle.ts:publicEventWhere() — combined editorial
 *  + lifecycle visibility gate. Single source-of-truth for "should this event
 *  appear in MCP public-read tool output?" Keep in sync with the main app's
 *  helper; lifecycle additions to either set must land in both places. */
export function publicEventWhere() {
  return and(inArrayMcp(events.status, [...PE]), inArrayMcp(events.lifecycleStatus, [...PL]));
}

/**
 * OPE-582 — the visibility gate for `search_events`, which alone among the
 * public readers may be asked to see the un-approved queue.
 *
 * The daily discovery task parks its own output as PENDING, and all three of
 * its dedup passes run on `search_events`. Gated to APPROVED/TENTATIVE, every
 * pass is blind to the exact queue the task fills, so it re-discovers events it
 * created itself — confirmed twice (2026-08-22, 2026-08-26), each time caught
 * only by `suggest_event`'s `exact_url` guard, which does nothing once the same
 * event turns up under a different URL.
 *
 * ⚠️ Deliberately NOT a change to `publicEventWhere()`. That helper guards
 * eight other read sites (get_event_details, the slug reads, get_vendor_events,
 * venue listings…), where returning a PENDING row would leak an unapproved
 * event to a public caller. The blindness is correct everywhere except here.
 *
 * An empty/absent list reproduces `publicEventWhere()` exactly, so existing
 * callers are untouched. An explicit list swaps ONLY the editorial half — the
 * lifecycle filter still applies, because a CANCELLED event is not a dedup
 * target.
 */
export function searchEventStatusWhere(includeStatuses?: readonly string[]) {
  if (!includeStatuses || includeStatuses.length === 0) return publicEventWhere();
  return and(
    inArrayMcp(events.status, [...includeStatuses] as (typeof PE)[number][]),
    inArrayMcp(events.lifecycleStatus, [...PL])
  );
}

/**
 * OPE-607 — the `state` predicate for `search_events`.
 *
 * Extracted from the tool so it can be run against a real database, exactly as
 * OPE-582 did for `searchEventStatusWhere`. Asserting that the tool ACCEPTS a
 * `state` parameter would not catch the case that matters — a predicate that
 * takes the argument and then quietly keeps excluding venue-less rows.
 *
 * `search_events` LEFT-joins `venues`, so a venue-less event IS in the corpus.
 * But `venues.state` is NULL for it, and `upper(NULL) = 'ME'` evaluates to NULL
 * rather than false, so the row failed every state-filtered query while
 * returning normally with `state` omitted. The tool reported "no match" against
 * a corpus with a hole in it.
 *
 * `events.state_code` is the schema's own answer for this case — "denormalized
 * from venue.state; required when venueId is null".
 *
 * The fallback is scoped to `venue_id IS NULL` rather than written as
 * `COALESCE(venues.state, events.state_code)`. Those two are equivalent on
 * every row where the venue resolves — including when venue and `state_code`
 * DISAGREE, since COALESCE takes the venue's value first. They differ in
 * exactly one case: an event whose `venue_id` IS set but whose venue row has a
 * NULL `state`. COALESCE would quietly answer that from `state_code`; this form
 * does not.
 *
 * Not matching is the right answer there. A venue with no state is a data gap,
 * and papering over it with the event's denormalized copy hides a broken venue
 * row behind a search result that looks fine — while `state_code` is only
 * guaranteed populated for the venue-less case in the first place. This form
 * therefore only ADDS rows that currently match nothing, and changes no
 * existing match.
 *
 * OPE-1028 — now delegates to the shared `eventInStateWhere`, so the public list
 * pages run this exact SQL. Same semantics as the join form it replaces, but a
 * correlated EXISTS, so it no longer depends on the caller joining `venues`.
 */
export function searchEventStateWhere(state: string) {
  return eventInStateWhere(state);
}

/** Build a concise text content response for MCP */
export function jsonContent(data: unknown): { type: "text"; text: string } {
  return { type: "text", text: JSON.stringify(data, null, 2) };
}

/** Build the canonical public URL for a content slug. Mirrors
 *  src/lib/indexnow.ts:indexNowUrlFor in the main app. */
export function publicUrlFor(
  kind: "events" | "venues" | "vendors" | "promoters" | "performers" | "blog",
  slug: string
): string {
  return `https://meetmeatthefair.com/${kind}/${slug}`;
}

/** Trigger an IndexNow ping via the main app's internal endpoint. The MCP
 *  server has its own DB binding so it mutates D1 directly — this endpoint is
 *  the single hook point where the actual IndexNow API call happens.
 *
 *  Fire-and-forget: never throws to the caller. Failures are logged so they
 *  surface in `wrangler tail` but never break the MCP tool response.
 *
 *  `source` lets the caller label the lifecycle event (e.g. "event-approve",
 *  "vendor-create") so the analytics tab matches the labels emitted by the
 *  main app's API routes. Falls back to "internal-api" if omitted.
 *
 *  `opts.defer` (PR 2 of the bulk-ingest perf work): when true AND opts.db is
 *  provided AND opts.entity is provided, the ping is enqueued in the
 *  pending_search_pings outbox instead of firing inline. flush_pending_search_pings
 *  (admin MCP tool) or the hourly cron drains the outbox into one batched call.
 *  If any prerequisite is missing the deferral silently falls through to
 *  inline — callers don't have to perfectly thread args at every site.
 *
 *  Transport: prefers the MAIN_APP service binding (zero-latency in-account
 *  call) when bound. Falls back to public HTTPS via MAIN_APP_URL +
 *  INTERNAL_API_KEY when not — typical in local dev where Pages service
 *  bindings aren't wired up. */
export async function triggerIndexNow(
  urls: string | string[],
  env: {
    DB?: D1Database;
    MAIN_APP?: { fetch: typeof fetch };
    MAIN_APP_URL?: string;
    INTERNAL_API_KEY?: string;
  },
  source?: string,
  opts?: {
    defer?: boolean;
    db?: import("./db.js").Db;
    entity?: {
      type: "vendor" | "venue" | "event" | "promoter" | "blog";
      id: string;
      slug: string;
      action: "create" | "update" | "status_change";
    };
  }
): Promise<void> {
  const list = Array.isArray(urls) ? urls : [urls];
  if (list.length === 0) return;
  const { logError } = await import("./logger.js");
  const LOG_SRC = "mcp:indexnow";

  // Deferred path: write an outbox row instead of firing the ping. Requires
  // db + entity metadata; if either is missing, fall through to inline.
  if (opts?.defer && opts.db && opts.entity) {
    try {
      const { enqueuePendingPing } = await import("./pending-pings.js");
      await enqueuePendingPing(opts.db, {
        entityType: opts.entity.type,
        entityId: opts.entity.id,
        entitySlug: opts.entity.slug,
        action: opts.entity.action,
      });
      return;
    } catch (err) {
      await logError(env.DB ?? null, {
        level: "warn",
        source: `${LOG_SRC}:defer`,
        message: "pending-ping enqueue failed; falling through to inline",
        error: err,
        context: { entity: opts.entity, urlCount: list.length, source },
      });
      // Don't return — let it fire inline as a degraded but-correct fallback.
    }
  }

  const body = JSON.stringify(source ? { urls: list, source } : { urls: list });

  // Service-binding path (preferred). The main app trusts the binding by
  // virtue of same-account same-project — no X-Internal-Key needed for this
  // path; the internal endpoint accepts the absence of the header when called
  // via service binding because... actually it still needs the header today.
  // Keep sending it for parity until the endpoint is updated to detect the
  // binding caller via the request's `cf` properties.
  if (env.MAIN_APP) {
    try {
      const response = await env.MAIN_APP.fetch(
        // Hostname is irrelevant for service bindings, but `fetch()` requires
        // a valid URL — use the public host so the route resolves identically
        // to a public call.
        mainAppBindingRequest("https://meetmeatthefair.com/api/internal/indexnow", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY) ?? "",
          },
          body,
        })
      );
      if (!response.ok) {
        const text = (await response.text()).slice(0, 200);
        await logError(env.DB ?? null, {
          source: `${LOG_SRC}:service-binding`,
          message: "internal/indexnow returned non-2xx via service binding",
          statusCode: response.status,
          context: { urlCount: list.length, source, bodyExcerpt: text },
        });
      }
      return;
    } catch (error) {
      await logError(env.DB ?? null, {
        source: `${LOG_SRC}:service-binding`,
        message: "service-binding fetch threw; falling through to public-fetch",
        error,
        context: { urlCount: list.length, source },
      });
      // Fall through to public-fetch path on transient binding error.
    }
  }

  // Public-fetch fallback (local dev or service binding unavailable).
  if (!env.MAIN_APP_URL || !env.INTERNAL_API_KEY) {
    await logError(env.DB ?? null, {
      level: "warn",
      source: LOG_SRC,
      message: "MAIN_APP_URL or INTERNAL_API_KEY missing; skipping ping",
      context: { urlCount: list.length, source },
    });
    return;
  }
  try {
    const response = await fetch(`${env.MAIN_APP_URL}/api/internal/indexnow`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
      },
      body,
    });
    if (!response.ok) {
      const text = (await response.text()).slice(0, 200);
      await logError(env.DB ?? null, {
        source: LOG_SRC,
        message: "internal/indexnow returned non-2xx via public fetch",
        statusCode: response.status,
        context: { urlCount: list.length, source, bodyExcerpt: text },
      });
    }
  } catch (error) {
    await logError(env.DB ?? null, {
      source: LOG_SRC,
      message: "internal/indexnow public fetch threw",
      error,
      context: { urlCount: list.length, source },
    });
  }
}

/**
 * OPE-644 — re-export of the shared implementation.
 *
 * This copy was the broken one. It read:
 *
 *     publicStartDate: new Date(publicDays[0] + "T00:00:00")
 *
 * which is midnight AND locale-dependent (no `Z`). OPE-482 fixed the app's copy
 * to a noon-UTC anchor and never touched this one, so the Worker went on minting
 * midnight-anchored `public_start_date` rows for five more weeks — and those
 * columns SHADOW start/end on the public event page, where date-only rendering
 * is Eastern. Midnight UTC is 20:00 the previous day in Eastern, so the served
 * date band read one day early at both ends while the `Dates:` list on the same
 * page stayed correct.
 *
 * 39 of 668 rows carried it; 17 were live and upcoming.
 */
export { computePublicDates } from "@takemetothefair/utils";

/**
 * OPE-1203 — the parent event's public date range, recomputed IN SQL from the
 * `event_days` rows that exist when the statement runs.
 *
 * The tools used to read the surviving days, compute in JS, then write — three
 * round trips. Three parallel `delete_event_day` calls on one event interleaved
 * there: one computed from a row another call had just deleted, and its UPDATE
 * surfaced to the caller as a raw D1 error AFTER its own delete had committed,
 * so the caller could not tell whether the day was gone.
 *
 * As one statement batched with the day write, the range is always derived
 * from committed rows. It must stay equal to `computePublicDates` — public
 * (non-vendor-only) days, min/max by string order, noon-UTC anchor — and a test
 * pins the two against each other.
 */
function publicDateFromDaysSql(eventId: string, agg: "MIN" | "MAX") {
  return sql`(SELECT CAST(strftime('%s', ${sql.raw(agg)}(${eventDays.date}) || ' 12:00:00') AS INTEGER) FROM ${eventDays} WHERE ${eventDays.eventId} = ${eventId} AND COALESCE(${eventDays.vendorOnly}, 0) = 0)`;
}

/** The `set` values for the recompute — spread into an `events` update. */
export function publicDatesFromDaysSet(eventId: string) {
  return {
    publicStartDate: publicDateFromDaysSql(eventId, "MIN"),
    publicEndDate: publicDateFromDaysSql(eventId, "MAX"),
  };
}

/** The recompute as a standalone statement, for `db.batch([dayWrite, this])`. */
export function recomputePublicDatesStmt(db: Db, eventId: string) {
  return db
    .update(events)
    .set({ ...publicDatesFromDaysSet(eventId), updatedAt: new Date() })
    .where(eq(events.id, eventId));
}

// Status enums + transition state machine — sourced from the canonical
// @takemetothefair/constants package. Aliases kept for backwards compat
// with existing imports inside mcp-server/.
export {
  VENDOR_STATUS_TRANSITIONS as VALID_TRANSITIONS,
  EVENT_STATUS_VALUES as EVENT_STATUS_ENUM,
  EVENT_VENDOR_STATUS_VALUES as VENDOR_STATUS_ENUM,
  PAYMENT_STATUS_VALUES as PAYMENT_STATUS_ENUM,
  PARTICIPATION_TYPE_VALUES as PARTICIPATION_TYPE_ENUM,
} from "@takemetothefair/constants";

// ---------------------------------------------------------------------------
// Fuzzy token-overlap scoring for event name matching
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(["the", "a", "an", "of", "at", "in", "and", "for", "to"]);
const YEAR_RE = /^(19|20)\d{2}$/;
const ORDINAL_RE = /^\d+(st|nd|rd|th)$/i;

/**
 * OPE-434 — minimum token length.
 *
 * Punctuation is replaced with spaces before splitting, so possessives and
 * initialisms shatter into single letters: "Martha's" → ["martha", "s"] and
 * "W.I.H.A." → ["w", "i", "h", "a"]. Those fragments carry no meaning, and
 * combined with the substring rule below they matched almost everything —
 * `martha` contains `h`, `vineyard`/`agricultural`/`fair` all contain `i`, and
 * `s` is inside `strawberry`. That scored "W.I.H.A. Strawberry Festival" a
 * perfect 1.0 against "Martha's Vineyard Agricultural Fair", above the real
 * Martha's Vineyard row at 0.800.
 *
 * They also poisoned the SQL pre-filter in search_events, which ORs a
 * `LIKE '%<token>%'` per token: `%s%` matches nearly every row in the catalog,
 * so the candidate set blew past the 200-row cap and the genuine matches were
 * sliced out before scoring ever ran. That is why they were absent entirely
 * rather than merely mis-ranked.
 */
const MIN_TOKEN_LEN = 2;

/**
 * Shortest token allowed to match by PREFIX rather than exact equality.
 * Keeps the useful cases ("fair"/"fairgrounds", "art"/"artisan",
 * "market"/"markets") while stopping a 2-letter fragment from matching a long
 * word that merely starts with it.
 */
const MIN_PREFIX_LEN = 3;

/**
 * OPE-434 — tokens that appear across a large share of the catalog and so
 * carry almost no discriminating signal. Down-weighted rather than dropped:
 * "Fair" is still evidence, just weak evidence, and dropping it outright would
 * make a query of nothing but generic words score 0 against everything.
 */
const GENERIC_TOKENS = new Set([
  "fair",
  "fairs",
  "festival",
  "festivals",
  "craft",
  "crafts",
  "annual",
  "show",
  "shows",
  "market",
  "markets",
  "expo",
  "event",
  "events",
]);

const GENERIC_WEIGHT = 0.25;
const NORMAL_WEIGHT = 1;

function tokenWeight(t: string): number {
  return GENERIC_TOKENS.has(t) ? GENERIC_WEIGHT : NORMAL_WEIGHT;
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(
      (t) =>
        t.length >= MIN_TOKEN_LEN && !STOP_WORDS.has(t) && !YEAR_RE.test(t) && !ORDINAL_RE.test(t)
    );
}

/**
 * Does query token `q` match target token `t`?
 *
 * PREFIX containment, not substring. The old rule was bidirectional
 * `includes()`, which matched any word sitting anywhere inside another — so
 * "agricultural" matched "cultural" and scored "Johnny Appleseed Arts and
 * Cultural Festival" as a candidate duplicate of "Martha's Vineyard
 * Agricultural Fair". Word interiors are not evidence of relatedness.
 *
 * Prefixes are: they absorb plurals and suffixes ("market"/"markets",
 * "art"/"artisan", "fair"/"fairgrounds") without ever matching mid-word. The
 * shorter token must still clear MIN_PREFIX_LEN, otherwise a 2-letter fragment
 * would match every word starting with it.
 */
function tokensMatch(q: string, t: string): boolean {
  if (q === t) return true;
  if (Math.min(q.length, t.length) < MIN_PREFIX_LEN) return false;
  return t.startsWith(q) || q.startsWith(t);
}

/**
 * Score how well `query` matches `target` by weighted keyword overlap (0.0–1.0).
 *
 * 1.0 means every query token is present in the target, so a near-identical
 * name is the only way to reach it — which is what makes the number usable as
 * a confidence signal by the dedup callers that rely on this tool.
 */
export function fuzzyTokenScore(query: string, target: string): number {
  const qTokens = tokenize(query);
  const tTokens = tokenize(target);
  if (qTokens.length === 0) return 0;

  let matchedWeight = 0;
  let totalWeight = 0;
  for (const q of qTokens) {
    const w = tokenWeight(q);
    totalWeight += w;
    if (tTokens.some((t) => tokensMatch(q, t))) matchedWeight += w;
  }
  if (totalWeight === 0) return 0;
  return matchedWeight / totalWeight;
}

/**
 * OPE-632/OPE-566 — the `search_vendors` WHERE clause, in one testable place.
 *
 * Two defects landed on this clause in four days, and neither was findable from
 * outside the tool:
 *
 *   OPE-566  no base filter at all, so 121 soft-deleted merge tombstones
 *            returned as live vendors.
 *   OPE-632  `verified_only` did nothing. The ticket read it as a declared
 *            filter dropped before the WHERE clause; in fact the parameter had
 *            NEVER existed — `git log -S verified_only --all` returns no commit
 *            — and an MCP tool silently ignores an argument it does not
 *            declare, so a caller got all 6,567 rows back with no error.
 *
 * Both fail PERMISSIVELY, which is the dangerous direction. A filter returning
 * nothing reads as "we have none of those" and gets investigated; one returning
 * everything reads as "we have hundreds" and gets quoted. On 2026-08-30 the
 * true count of `verified=1` was **6**.
 *
 * Extracted so the predicate can be run against a real SQLite database with a
 * row that MUST be excluded — the shape `search-events-pending-ope582.test.ts`
 * established. Asserting a parameter merely exists proves nothing here: a
 * no-op filter passes every include-only assertion, which is exactly how this
 * survived (OPE-530 describes the same gap for parameter validation generally).
 */
export function vendorSearchWhere(params: {
  query?: string;
  type?: string;
  include_deleted?: boolean;
  verified_only?: boolean;
  program?: VendorProgram;
}) {
  const conditions = [];

  // OPE-566 — merge tombstones are soft-deleted and their slugs 301 away.
  if (!params.include_deleted) conditions.push(isNullMcp(vendors.deletedAt));

  if (params.query) {
    // EH2.1 — business_name OR display_name, so a brand search finds the
    // office row whose override stores that surface.
    //
    // OPE-647 — plus the slug, which is the diacritic bridge. SQLite's LIKE and
    // lower() are ASCII-only, so `search_vendors("aehko")` returned 0 while
    // `search_vendors("aéhkō")` returned the row. `slug` already stores the
    // transliterated form, so folding the query through the same slugifier
    // matches both spellings with no schema change and no backfill.
    //
    // OPE-653 — the name-or-slug half now goes through the SHARED helper, which
    // four sibling search sites also call. It was inlined here when OPE-647
    // shipped this morning; leaving it inlined would have meant five copies of
    // one idea, and this repo has already shipped that defect three times
    // (containsCI reaching only the app, computePublicDates, the dedup note).
    // The emitted SQL is unchanged — see the OPE-647 mutation tests, which
    // pass untouched across this refactor.
    conditions.push(
      orMcp(
        nameOrSlugContains(params.query, vendors.businessName, vendors.slug),
        sql`${vendors.displayName} IS NOT NULL AND ${containsCI(vendors.displayName, params.query)}`
      )!
    );
  }
  if (params.type) conditions.push(containsCI(vendors.vendorType, params.type));

  // OPE-632 — `verified` is the PAID Enhanced Profile tier, NOT
  // owner-confirmation or email verification. OPE-238 §2 documents the
  // collision with `verifiedPro` and a proposed owner-confirmed state; do not
  // redefine this to mean claimed.
  if (params.verified_only) conditions.push(eq(vendors.verified, true));

  // OPE-1742 — an ACTIVE program membership only; lapsed / unverified rows are
  // not membership.
  if (params.program) conditions.push(vendorInProgramWhere(params.program));

  return conditions.length > 0 ? and(...conditions) : undefined;
}

/**
 * OPE-645 — the value `update_event` REPORTS for a changed field.
 *
 * `previousValues` reads the STORED column; `newValues` used to echo the raw
 * argument. For any field with a `transform` those are different units, and the
 * response says so with the same key twice:
 *
 *     previousValues: { ticket_price_min: 1300 }   // cents, from the column
 *     newValues:      { ticket_price_min: 13   }   // dollars, from the argument
 *
 * Nothing had changed. A no-op confirmation of $13 was indistinguishable from
 * someone cutting the price to 13¢ — and `update_event`'s own response warns
 * that field-level edits leave no audit trail (OPE-505), so this IS the record.
 *
 * The fix is structural rather than a per-field conversion: report the value
 * that was actually written. `updates` is keyed by column, exactly like the row
 * `previousValues` reads, so both sides describe the same representation by
 * construction and a diff means what it looks like.
 *
 * That also closes the same latent divergence on every OTHER transformed field
 * — `application_deadline` (date-normalized), `ticket_url` (URL-gated), the
 * image focal clamps. The ticket found it on money; money was not special.
 *
 * Fields with no mapping (`name`, `slug`) are handled by the caller and fall
 * back to the argument, which for them is already the stored form.
 */
/**
 * OPE-1124 — present a STORED value in the unit the caller writes and the
 * reader returns. Applied to BOTH `previousValues` and `newValues`, so the
 * OPE-645 parity (both sides read the stored representation) survives: this is
 * one presentation step over two stored values, not a second source of truth.
 *
 * Money is stored in `*Cents` columns but accepted in dollars and read back in
 * dollars (`get_event_details_admin`). Reporting the raw column made a correct
 * `vendor_fee_max: 20` read as 2000 — a $2,000 error to anyone following the
 * "verify your write from the response" rule (OPE-534) — while the reader said
 * 20. Keyed on the column-name suffix so a new money column is covered without
 * being listed.
 */
export function presentStoredValue(column: string | undefined, value: unknown): unknown {
  if (column?.endsWith("Cents") && typeof value === "number") return value / 100;
  return value;
}

export function reportedNewValue(
  field: string,
  mapping: { column: string } | undefined,
  updates: Record<string, unknown>,
  params: Record<string, unknown>
): unknown {
  if (mapping && Object.prototype.hasOwnProperty.call(updates, mapping.column)) {
    return updates[mapping.column];
  }
  return params[field];
}
