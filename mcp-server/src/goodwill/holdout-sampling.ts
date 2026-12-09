/**
 * GW1.3 (2026-06-03) — Holdout-sampling cron.
 *
 * Daily random ~1% sample of events whose authoritative source is at
 * `confidence='established' AND score > 0.8`. For each sampled event,
 * re-fetch the source URL and re-run the K7 deterministic+AI extract
 * cascade, then compare fresh values against stored. Emit one
 * `event_discrepancies` row per field that diverged, with
 * `detected_by='holdout_sample'`.
 *
 * ## Why it exists
 *
 * The CPI guardrail in the GW1 spec: the index must NOT decide a high-
 * score source is never worth re-checking. Without holdout sampling, a
 * source page that gets compromised, redirected, or starts publishing
 * wrong dates after an admin change would silently keep its score
 * while quietly emitting bad ingests. This is the only mechanism in
 * GW1 that catches "the source we trust DRIFTED" before it shows up
 * as a downstream data-quality complaint.
 *
 * ## Scoring credit
 *
 * When a holdout discrepancy resolves, the source being re-checked IS
 * the authoritative side — GW1c's circularity guard handles this
 * correctly (the holdout-sampling source is the authoritative source
 * being tested, and the divergent value comes from the same source's
 * *current* page, so the "agreed-with-truth" credit goes to the right
 * side). See captureHoldoutSampleDiscrepancy for the credit shape.
 *
 * ## Cap and budget
 *
 * Cap at `MAX_PER_RUN=10` sequential events. Each event takes ~3-10s
 * wall-clock (fetch + extract HTTP round-trip to the main app), so
 * total ~30-100s — fits inside CF's cron invocation budget with
 * margin. The original spec called for 50/run; we're more
 * conservative on the first pass because the per-event cost is
 * variable and Browser Rendering escalation can push individual
 * fetches to ~25s. If coverage rates show 10/day is insufficient,
 * the follow-up is either parallelization (Promise.all chunks of 5)
 * or conversion to a CF Workflow with one `step.do` per event.
 *
 * The random sample over time covers the high-trust corpus: 10/day
 * × 365 = 3,650 re-checks/year, plenty for a few-hundred to low-
 * thousands corpus of `established + score>0.8` sources.
 *
 * ## Idempotence
 *
 * captureHoldoutSampleDiscrepancy's 24-hour guard on
 * (event_id, field_class, detected_by) means a re-run within the
 * day (e.g. cron retried by CF infrastructure) writes at most one
 * row per (event, field). Random sampling means the SAME event is
 * unlikely to be picked twice in the same day, but the guard makes
 * it safe even if RANDOM() happens to land on the same id twice.
 */

import { and, eq, gte, isNotNull, sql } from "drizzle-orm";
import { errorLogs, events, venues } from "../schema.js";
import type { Db } from "../db.js";
import { captureHoldoutSampleDiscrepancy, type FieldClass } from "./capture.js";
import { logError } from "../logger.js";
import { submitFetch, submitExtract } from "../email-handlers/submit.js";
import { NonRetryableError } from "cloudflare:workflows";
import { internalKeyToSend } from "@takemetothefair/utils";

const MAX_PER_RUN = 10;

/**
 * OPE-576 — how many random candidates to draw before de-duplicating by URL.
 * The high-trust corpus was 17 events on 7 URLs on 2026-09-16, so this reads
 * all of it today; the cap only matters if the corpus grows.
 */
const CANDIDATE_POOL = 200;

/**
 * OPE-576 — a page that could not be compared is not re-fetched for this long.
 *
 * Measured 2026-09-16: 11 of the 17 sampled events share ONE list page
 * (mafa.org/2026fairsbydate.html), so each run re-extracted it ~7 times and each
 * attempt burned the full 20 s Workers AI ceiling — the 06:10–06:14 "burst" the
 * ticket was filed about, every day since 08-26. Three more pages (hardwick,
 * westfield, hamden) timed out daily into a thin salvage that is never compared.
 * None of those outcomes changes overnight, and a drift check that cannot read
 * a page learns nothing by paying for it again tomorrow.
 */
export const NOT_COMPARABLE_COOLDOWN_DAYS = 7;

/** Why a sampled page yielded no comparison. Stamped into the log row's context. */
export type HoldoutOutcome = "fetch_failed" | "extract_failed" | "thin" | "multi_event";

export interface HoldoutDeps {
  submitFetch: typeof submitFetch;
  submitExtract: typeof submitExtract;
  now: () => Date;
}

/**
 * OPE-576 — is this extraction evidence of what the page SAYS?
 *
 * `thin` means the K7 deterministic composer produced it: a name lifted from
 * an OG title or an <h1>, a date from a month-day-range regex. That is a
 * best-effort reconstruction, not a reading, and comparing it against stored
 * fields manufactures disagreements out of formatting — an OG title of
 * "Ledyard Fair | Home" does not match the stored name, and the resulting
 * discrepancy says something about the title tag rather than about the source.
 *
 * A named predicate rather than an inline `!== "thin"` because the reason is
 * the part worth keeping: GATE-NOISE (2026-08-03) took this queue from 7,193
 * to ~200 open, and a future author adding a fourth extraction method needs to
 * decide deliberately which side of this line it falls on.
 */
export function isComparableExtraction(extractionMethod: string | undefined): boolean {
  return extractionMethod !== "thin";
}
const HIGH_TRUST_SCORE_THRESHOLD = 0.8;

export interface HoldoutSamplingResult {
  /** How many events the SELECT returned (i.e. sampled). */
  sampled: number;
  /** How many fetches succeeded. */
  fetched: number;
  /** How many extracts succeeded (subset of fetched). */
  extracted: number;
  /** OPE-576 — extracted, but THIN, so deliberately not compared. */
  skippedThin: number;
  /** How many discrepancy rows were inserted (across all fields). */
  emitted: number;
  /** How many emit calls returned null due to the 24-hour idempotence
   *  guard (same event/field/detector already captured today). */
  skipped_dedup: number;
  /** How many events failed at fetch or extract. */
  errors: number;
  /** OPE-576 — extracted, but the page lists several events, so not compared. */
  skippedMultiEvent: number;
  /** OPE-576 — candidates dropped because another sampled event shares their URL. */
  skippedDuplicateUrl: number;
  /** OPE-576 — URLs skipped because they were not comparable within the cooldown. */
  skippedCooldown: number;
  /** OPE-1316 — persistently-unreadable pages alerted on this run (each at most once). */
  alertsRaised: number;
  /** OPE-1555 — name comparisons that differed only cosmetically, so no row was minted. */
  normalizedAwayName: number;
}

export interface HoldoutEnv {
  DB: D1Database;
  MAIN_APP_URL: string;
  INTERNAL_API_KEY: string;
}

/**
 * Per [[feedback_drizzle_d1_unit_test_inject_db]] — accept `db: Db`
 * directly. The cron caller in `mcp-server/src/index.ts` wraps env.DB
 * via `getDb(env.DB)` and passes the env shape separately for the
 * cross-service fetch helpers.
 */
export async function runScheduledHoldoutSampling(
  db: Db,
  env: HoldoutEnv,
  deps: HoldoutDeps = { submitFetch, submitExtract, now: () => new Date() }
): Promise<HoldoutSamplingResult> {
  const SOURCE = "mcp:schedule:holdout-sampling";
  const result: HoldoutSamplingResult = {
    sampled: 0,
    fetched: 0,
    extracted: 0,
    skippedThin: 0,
    emitted: 0,
    skipped_dedup: 0,
    errors: 0,
    skippedMultiEvent: 0,
    skippedDuplicateUrl: 0,
    skippedCooldown: 0,
    alertsRaised: 0,
    normalizedAwayName: 0,
  };

  try {
    // Sample the high-trust corpus.
    //
    // Gate: events whose `source_domain` is at `confidence='established'
    // AND score > 0.8` on the accuracy axis. Sources cross that bar by
    // having enough observations to stabilize the Beta posterior — that's
    // exactly the set we worry about "drifting silently".
    //
    // Why `events.source_domain` instead of going through
    // `event_data_citations.source_key` (the spec's literal text):
    // `event_data_citations` doesn't have a `source_key` column today —
    // it has `source_url`. And we want to re-fetch the EVENT'S source
    // page (`events.source_url`), so gating on the event's own source-
    // key is both schema-correct AND more semantically precise: we
    // only re-check when the page we're about to fetch is the one
    // whose reliability we trust. `events.source_domain` is already
    // lowercased + www-stripped (set by source-classification.ts at
    // write time per the schema comment), so it matches
    // `source_reliability.source_key` directly.
    //
    // The query is one statement; D1 does the random selection
    // server-side via ORDER BY RANDOM() LIMIT N. LEFT JOIN through
    // venues up front so the comparator has city/state without a
    // second round-trip per row.
    const candidates = await db
      .select({
        eventId: events.id,
        eventName: events.name,
        eventStartDate: events.startDate,
        eventEndDate: events.endDate,
        eventVenueId: events.venueId,
        eventSourceUrl: events.sourceUrl,
        venueCity: venues.city,
        venueState: venues.state,
      })
      .from(events)
      .leftJoin(venues, sql`${events.venueId} = ${venues.id}`)
      .where(
        and(
          isNotNull(events.sourceUrl),
          isNotNull(events.sourceDomain),
          sql`${events.sourceDomain} IN (
            SELECT source_key FROM source_reliability
            WHERE confidence = 'established'
              AND axis = 'accuracy'
              AND score > ${HIGH_TRUST_SCORE_THRESHOLD}
          )`
        )
      )
      .orderBy(sql`RANDOM()`)
      .limit(CANDIDATE_POOL);

    // OPE-576 — one fetch per PAGE, not per event, and none for a page that
    // could not be compared recently. Both fall out of the same fact: the
    // comparison reads a page, and several stored events can point at one.
    const coolingDown = await notComparableUrls(db, deps.now());
    const seenUrls = new Set<string>();
    const sampled: typeof candidates = [];
    for (const row of candidates) {
      if (sampled.length >= MAX_PER_RUN) break;
      const url = row.eventSourceUrl;
      if (!url) continue;
      if (seenUrls.has(url)) {
        result.skippedDuplicateUrl += 1;
        continue;
      }
      seenUrls.add(url);
      if (coolingDown.has(url)) {
        result.skippedCooldown += 1;
        continue;
      }
      sampled.push(row);
    }

    result.sampled = sampled.length;

    for (const row of sampled) {
      if (!row.eventSourceUrl) continue; // shouldn't happen post-WHERE, defensive

      // Re-fetch — submitFetch throws on 4xx (NonRetryableError) or
      // 5xx/network (plain Error). Either way the event is unfetchable
      // right now; record + continue.
      let fetched: Awaited<ReturnType<typeof submitFetch>>;
      try {
        fetched = await deps.submitFetch(
          {
            DB: env.DB,
            MAIN_APP_URL: env.MAIN_APP_URL,
            INTERNAL_API_KEY: internalKeyToSend(env, env.INTERNAL_API_KEY),
          },
          row.eventSourceUrl
        );
      } catch (err) {
        result.errors += 1;
        await logError(db, {
          level: "warn",
          source: SOURCE,
          message: `submitFetch failed for event=${row.eventId}`,
          error: err,
          context: { sourceUrl: row.eventSourceUrl, holdoutOutcome: "fetch_failed" },
        });
        continue;
      }
      result.fetched += 1;

      // Re-extract via the K7 deterministic+AI cascade. submitExtract
      // throws NonRetryableError on every failure mode by design (see
      // its header comment). Same per-event isolation as fetch.
      let extracted: Awaited<ReturnType<typeof submitExtract>>;
      try {
        extracted = await deps.submitExtract(
          {
            DB: env.DB,
            MAIN_APP_URL: env.MAIN_APP_URL,
            INTERNAL_API_KEY: internalKeyToSend(env, env.INTERNAL_API_KEY),
          },
          fetched,
          "",
          "holdout-sampler"
        );
      } catch (err) {
        result.errors += 1;
        // NonRetryableError from extract is expected when the page now
        // has zero events (event ended + page was removed/repurposed)
        // or returns thin content. That's itself an interesting signal
        // — log at warn so the canary can pick it up if it spikes.
        const level: "warn" | "error" = err instanceof NonRetryableError ? "warn" : "error";
        await logError(db, {
          level,
          source: SOURCE,
          message: `submitExtract failed for event=${row.eventId}`,
          error: err,
          context: { sourceUrl: row.eventSourceUrl, holdoutOutcome: "extract_failed" },
        });
        continue;
      }
      // OPE-576 — a THIN extraction is a deterministic guess, not a reading
      // of the page, and it must never raise a discrepancy.
      //
      // `composeDeterministicExtract` lifts a name from the OG title or an
      // <h1> and a date from a month-day-range regex. Comparing that against
      // stored fields manufactures disagreements out of formatting: an OG
      // title of "Ledyard Fair | Home" does not match the stored name, and
      // the queue fills with differences that say nothing about the source.
      //
      // This guard is NOT only about the new timeout path. The zero-events
      // salvage has returned `thin` here since K7 (2026-05-31) and this
      // comparison has been unguarded that whole time — so the fix is
      // pre-existing, and OPE-576 merely widens the path that reaches it.
      //
      // Counted separately rather than as an error: the fetch and extract
      // both worked, and GATE-NOISE (2026-08-03) took the discrepancy queue
      // from 7,193 to ~200 open. Re-inflating it with deterministic guesses
      // would undo that quietly.
      // OPE-576 — a page listing several events cannot be compared to ONE
      // stored event: `submitExtract` hands back `events[0]`, which is whichever
      // fair the page lists first, and every field of it would "drift".
      if (extracted.totalEventsDetected > 1) {
        result.skippedMultiEvent += 1;
        await logError(db, {
          level: "info",
          source: SOURCE,
          message: `skipping multi-event page for event=${row.eventId} — ${extracted.totalEventsDetected} events listed, events[0] is not this event`,
          context: { sourceUrl: row.eventSourceUrl, holdoutOutcome: "multi_event" },
        });
        continue;
      }

      if (!isComparableExtraction(extracted.extractionMethod)) {
        result.skippedThin += 1;
        await logError(db, {
          level: "warn",
          source: SOURCE,
          message: `skipping thin extraction for event=${row.eventId} — deterministic salvage is not evidence of drift`,
          context: { sourceUrl: row.eventSourceUrl, holdoutOutcome: "thin" },
        });
        continue;
      }

      result.extracted += 1;

      // Compare each tracked field. We emit one discrepancy per
      // diverged field; multiple per event are possible (the source
      // page might have drifted on both date AND venue).
      const ev = extracted.event;
      const disagreements: Array<{
        fieldClass: FieldClass;
        stored: string | null;
        fresh: string | null;
        notes: string;
      }> = [];

      // ── date (start) ──────────────────────────────────────────
      const storedStart = row.eventStartDate ? toIsoDate(row.eventStartDate) : null;
      const freshStart = ev.startDate ? isoOrNull(ev.startDate) : null;
      if (storedStart && freshStart && storedStart !== freshStart) {
        disagreements.push({
          fieldClass: "date",
          stored: storedStart,
          fresh: freshStart,
          notes: `holdout: start_date drifted on source (${storedStart} → ${freshStart})`,
        });
      }

      // ── venue (city/state strings) ────────────────────────────
      // The K7 extract returns venue strings, not a resolved venueId.
      // Same proxy used by GW1.1's comparator — city/state mismatch is
      // a reliable signal of "the source page now names a different
      // location". Skip when the event has no venue at all (statewide
      // events, online-only).
      const storedVenue = composeVenue(row.venueCity, row.venueState);
      const freshVenue = composeVenue(ev.venueCity ?? null, ev.venueState ?? null);
      if (storedVenue && freshVenue && storedVenue.toLowerCase() !== freshVenue.toLowerCase()) {
        disagreements.push({
          fieldClass: "venue",
          stored: storedVenue,
          fresh: freshVenue,
          notes: `holdout: venue location drifted on source (${storedVenue} → ${freshVenue})`,
        });
      }

      // ── name ──────────────────────────────────────────────────
      // Conservative: exact normalized equality. We don't use a
      // Levenshtein threshold here because the two values come from
      // THE SAME source page — any change is intentional and worth
      // capturing. The threshold-based check used at ingest is for
      // CROSS-source comparison, where minor formatting differences
      // are common.
      const storedNameNorm = simpleNormalize(row.eventName);
      const freshNameNorm = simpleNormalize(ev.name);
      if (storedNameNorm && freshNameNorm && storedNameNorm !== freshNameNorm) {
        // OPE-1555 — a year moved or dropped, a leading "The", `&`/`and`, or
        // our own em-dash qualifier is not the page renaming the event. The
        // same six were dismissed four weeks running and re-minted on 10-28.
        // Counted and logged, never silently dropped (OPE-1174 scope 3).
        if (namesDifferOnlyCosmetically(row.eventName, ev.name)) {
          result.normalizedAwayName += 1;
          await logError(db, {
            level: "info",
            source: SOURCE,
            message: `name difference normalized away for event=${row.eventId} ("${row.eventName}" ~ "${ev.name}")`,
            // Deliberately NO `holdoutOutcome`: this page WAS compared, so it
            // must not feed the cooldown or the unreadable-page alert.
            context: { sourceUrl: row.eventSourceUrl, holdoutNameNormalized: true },
          });
        } else {
          disagreements.push({
            fieldClass: "name",
            stored: row.eventName,
            fresh: ev.name,
            notes: `holdout: name drifted on source ("${row.eventName}" → "${ev.name}")`,
          });
        }
      }

      for (const d of disagreements) {
        const id = await captureHoldoutSampleDiscrepancy(db, {
          eventId: row.eventId,
          fieldClass: d.fieldClass,
          storedValue: d.stored,
          refreshValue: d.fresh,
          sourceUrl: row.eventSourceUrl,
          notes: d.notes,
        });
        if (id) result.emitted += 1;
        else result.skipped_dedup += 1;
      }
    }

    // OPE-1316 — the cooldown stops the daily re-fetch, but on its own it
    // retries an unreadable page every 8 days forever and tells nobody:
    // mafa.org was not comparable on every attempt for a month. Say so once.
    result.alertsRaised = await alertPersistentlyUnreadable(db, deps.now(), SOURCE);

    console.log(
      `[cron] holdout-sampling ok — sampled=${result.sampled} fetched=${result.fetched} ` +
        `extracted=${result.extracted} skippedThin=${result.skippedThin} emitted=${result.emitted} ` +
        `skipped_dedup=${result.skipped_dedup} errors=${result.errors} ` +
        `skippedMultiEvent=${result.skippedMultiEvent} skippedDuplicateUrl=${result.skippedDuplicateUrl} ` +
        `skippedCooldown=${result.skippedCooldown} alertsRaised=${result.alertsRaised} ` +
        `normalizedAwayName=${result.normalizedAwayName}`
    );
    return result;
  } catch (error) {
    await logError(db, {
      source: SOURCE,
      message: "holdout-sampling threw unhandled exception",
      error,
    });
    return result;
  }
}

/**
 * OPE-576 — source URLs this job could not compare within the cooldown.
 *
 * Read from the job's own log rows, keyed on the `holdoutOutcome` it stamps into
 * their context rather than on message text, so rewording a message cannot
 * silently switch the cooldown off. `error_logs` retention (~30 days) comfortably
 * exceeds the window.
 */
export async function notComparableUrls(db: Db, now: Date): Promise<Set<string>> {
  const since = new Date(now.getTime() - NOT_COMPARABLE_COOLDOWN_DAYS * 86_400_000);
  const rows = await db
    .select({ url: sql<string | null>`json_extract(${errorLogs.context}, '$.sourceUrl')` })
    .from(errorLogs)
    .where(
      and(
        eq(errorLogs.source, "mcp:schedule:holdout-sampling"),
        gte(errorLogs.timestamp, since),
        sql`json_extract(${errorLogs.context}, '$.holdoutOutcome') IS NOT NULL`
      )
    );
  return new Set(rows.map((r) => r.url).filter((u): u is string => typeof u === "string"));
}

/** Strip non-alphanumeric + lowercase + collapse whitespace. Used for
 *  same-source name comparison (no Levenshtein threshold — see why
 *  inline in the cron body). */
export function simpleNormalize(s: string | null | undefined): string {
  if (!s) return "";
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const LEADING_YEAR = /^(?:19|20)\d{2}\s+/;
const TRAILING_YEAR = /\s+(?:19|20)\d{2}$/;
const LEADING_ARTICLE = /^the\s+/;

/**
 * OPE-1555 — the comparison key for a holdout name check. On top of
 * `simpleNormalize`: `&` reads as `and`, and ONE year token at either END and
 * a leading "The" are dropped. That is the whole list. A year is the only
 * token allowed to move. A general word-order or subset match would fuse
 * genuinely different events (the OPE-481 / OPE-712 lesson), so "Hardwick
 * Fair" vs "Hardwick Winter Market" must still differ.
 */
export function cosmeticNameKey(s: string | null | undefined): string {
  const base = simpleNormalize((s ?? "").replace(/&/g, " and "));
  let k = base.replace(LEADING_YEAR, "");
  k = k.replace(LEADING_ARTICLE, "");
  k = k.replace(LEADING_YEAR, "");
  k = k.replace(TRAILING_YEAR, "");
  // A name that is nothing but a year (or "The 2026") keeps its full form.
  return k.length > 0 ? k : base;
}

/**
 * OPE-1555 — true when two names that are NOT equal under `simpleNormalize`
 * are equal once the cosmetic differences are removed. When exactly one side
 * carries an em-dash qualifier ("Belchertown Fair 2026 — Sep 25–27 in …"), only
 * the part before the first em-dash is compared. That tail is our own display
 * suffix, not something the source page said.
 */
export function namesDifferOnlyCosmetically(
  stored: string | null | undefined,
  fresh: string | null | undefined
): boolean {
  let a = stored ?? "";
  let b = fresh ?? "";
  const aDash = a.includes("—");
  const bDash = b.includes("—");
  if (aDash && !bDash) a = a.slice(0, a.indexOf("—"));
  if (bDash && !aDash) b = b.slice(0, b.indexOf("—"));
  const ka = cosmeticNameKey(a);
  const kb = cosmeticNameKey(b);
  return ka.length > 0 && ka === kb;
}

/** "City, ST" or null when either component is missing. */
export function composeVenue(city: string | null, state: string | null): string | null {
  if (!city || !state) return null;
  const c = city.trim();
  const s = state.trim().toUpperCase();
  if (c.length === 0 || s.length === 0) return null;
  return `${c}, ${s}`;
}

function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function isoOrNull(s: string | null | undefined): string | null {
  if (!s) return null;
  const direct = s.match(/^\d{4}-\d{2}-\d{2}/);
  if (direct) return direct[0];
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return toIsoDate(d);
}

/**
 * OPE-1316 — a page the sampler has failed to compare on this many DISTINCT
 * days within the lookback is not a blip. With the 7-day cooldown, 3 days means
 * three consecutive cooldown cycles (~3 weeks) without a single readable visit.
 */
export const PERSISTENT_UNREADABLE_MIN_DAYS = 3;
export const PERSISTENT_UNREADABLE_LOOKBACK_DAYS = 30;
// "Not comparable", not "unreadable": `multi_event` is a page we read fine and
// deliberately do not compare (a list page whose first event is not this one).
// All three outcomes mean the same thing to the drift check — it learned nothing.
export const PERSISTENT_UNREADABLE_MESSAGE =
  "holdout-sampling: high-trust source page not comparable in 3+ cooldown cycles — the drift check has learned nothing from it";

/**
 * OPE-1316 — raise ONE error-level row per persistently-unreadable page.
 *
 * Evidence is the job's own `holdoutOutcome` rows (the same rows the cooldown
 * reads), counted by distinct day. De-duplicated against an existing alert row
 * for the same URL inside the lookback, so a page is named once a month, not
 * once a run. The alert row deliberately carries NO `holdoutOutcome`, so it can
 * never feed back into the cooldown or this count.
 *
 * WHERE IT SURFACES — read from source, 2026-10-06:
 *   - the fault ledger: the hourly emitter (OPE-93, widened by OPE-615) ingests
 *     every `error` row except its own (`faults/candidates/route.ts`, the
 *     `notInArray(NEVER_INGEST_SOURCES)` filter), grouped by (source, message),
 *     so every alert row joins ONE family. It becomes a fileable candidate for
 *     the OPE-84 scan at count ≥ 3 in 7 days — true of a first run that finds
 *     several pages (7 on 2026-10-06), NOT of a lone page found later;
 *   - the admin data-health report and the analytics health tile (pull);
 *   - NOT the page-error canary (`app/%page.tsx:%` only) and NOT the
 *     standing-failure canary (≥3 distinct days per source) — so nothing
 *     pushes it to Slack/email. Whether it should is John's call (OPE-1316).
 */
export async function alertPersistentlyUnreadable(
  db: Db,
  now: Date,
  source: string
): Promise<number> {
  const since = new Date(now.getTime() - PERSISTENT_UNREADABLE_LOOKBACK_DAYS * 86_400_000);
  const urlExpr = sql<string | null>`json_extract(${errorLogs.context}, '$.sourceUrl')`;
  const persistent = await db
    .select({
      url: urlExpr,
      days: sql<number>`count(DISTINCT date(${errorLogs.timestamp}, 'unixepoch'))`,
      attempts: sql<number>`count(*)`,
      outcomes: sql<string>`group_concat(DISTINCT json_extract(${errorLogs.context}, '$.holdoutOutcome'))`,
      firstAt: sql<number>`min(${errorLogs.timestamp})`,
      lastAt: sql<number>`max(${errorLogs.timestamp})`,
    })
    .from(errorLogs)
    .where(
      and(
        eq(errorLogs.source, source),
        gte(errorLogs.timestamp, since),
        sql`json_extract(${errorLogs.context}, '$.holdoutOutcome') IS NOT NULL`
      )
    )
    .groupBy(urlExpr)
    .having(
      sql`count(DISTINCT date(${errorLogs.timestamp}, 'unixepoch')) >= ${PERSISTENT_UNREADABLE_MIN_DAYS}`
    );
  if (persistent.length === 0) return 0;

  const alerted = await db
    .select({ url: urlExpr })
    .from(errorLogs)
    .where(
      and(
        eq(errorLogs.source, source),
        eq(errorLogs.message, PERSISTENT_UNREADABLE_MESSAGE),
        gte(errorLogs.timestamp, since)
      )
    );
  const already = new Set(alerted.map((a) => a.url));

  let raised = 0;
  for (const p of persistent) {
    if (!p.url || already.has(p.url)) continue;
    await logError(db, {
      level: "error",
      source,
      message: PERSISTENT_UNREADABLE_MESSAGE,
      context: {
        sourceUrl: p.url,
        notComparableDays: p.days,
        attempts: p.attempts,
        outcomes: p.outcomes,
        firstAt: new Date(Number(p.firstAt) * 1000).toISOString(),
        lastAt: new Date(Number(p.lastAt) * 1000).toISOString(),
        remedy:
          "Re-check the page by hand. If it is a multi-event list page the extractor cannot read, " +
          "point the events at their own pages, or drop the source's high-trust standing.",
      },
    });
    raised += 1;
  }
  return raised;
}
