/**
 * OPE-611 — `lifecycle_status='TENTATIVE'` had no way out.
 *
 * ── The specimen ────────────────────────────────────────────────────────────
 * The Aug 28–30 weekend digest had ZERO New Hampshire events on the biggest
 * fair weekend of the year. Not a discovery failure: the Capital Mineral Club
 * Gem, Mineral & Jewelry Show (Concord NH, 1,486 views) was in the database and
 * correct in every field — dates stated twice on the organizer's own site, an
 * ACTIVE `official_website` citation at 0.95 confidence, `dates_confirmed = 1`,
 * `gate_flags` NULL. One field suppressed it from the digest:
 * `lifecycle_status = 'TENTATIVE'`. Nothing had ever revisited it, and it was
 * found by hand ONE DAY before it opened.
 *
 * ── What the grep found, which narrows the ticket's claim ───────────────────
 * The ticket inferred "nothing writes TENTATIVE→SCHEDULED except a hand edit"
 * from the data pattern, and marked it explicitly as an inference. Grepping
 * every `lifecycleStatus` write confirms it, with one refinement worth keeping:
 * the lifecycle machinery is NOT unused. `event-occurred-sweep.ts:121` promotes
 * to OCCURRED automatically on a cron. So the transition rail works and has a
 * working precedent — what was missing is a SCHEDULED trigger and any reader.
 *
 * Writers, all of them:
 *   TENTATIVE  ← create-occurrence-core, event-rollover, vendor.ts, submit route
 *   OCCURRED   ← event-occurred-sweep (automatic, cron)
 *   any        ← admin lifecycle route + `update_event_lifecycle` MCP tool (hand)
 *
 * ── Why this file exposes a queue and does not promote anything ─────────────
 * Promotion changes what appears in customer-facing email and on public pages;
 * a false promotion advertises an event that may not happen. The ticket
 * STOP-gates that (§4) and this module honours it: everything here is a READER.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/**
 * How close to opening an unpromoted event has to be before it is worth an
 * operator email.
 *
 * ⚠️ Defined in SECONDS against `start_date`, not in truncated days, and the
 * distinction is not pedantic: measured on live data 2026-08-28, counting with
 * `CAST(days AS INT) <= 14` returns SIX rows while an exact 14×86400 window
 * returns FOUR. The two extra sit between 14.0 and 15.0 days out. A test
 * written against one and a query against the other disagree at the boundary
 * and look like a flake.
 */
export const IMMINENT_DAYS = 14;
export const IMMINENT_SECONDS = IMMINENT_DAYS * 86400;

/**
 * OPE-611 rework — a row a human checked and held is not work again until this
 * long has passed. It sorts after unchecked rows and is left out of the operator
 * notice, so the queue stops handing the last pass's verdicts back as new work.
 */
export const RECHECK_AFTER_DAYS = 14;

/**
 * OPE-611 rework — a citation on OUR OWN domain is not corroboration. The OPE-612
 * drain found the top search result for a club's 2027 schedule was our own blog
 * post, generated from `events.start_date`; citing it would confirm the date
 * from itself.
 */
export const SELF_HOST = "meetmeatthefair.com";

/**
 * Promotion readiness, as three auditable tiers rather than one opaque score.
 *
 * OPE-611 §3 asks for the rule to be WRITTEN DOWN rather than left to
 * per-session judgment, and a numeric score does not satisfy that — a reviewer
 * cannot tell why 0.72 was enough. A tier states its own reason.
 *
 * `ready` is exactly the §4 auto-promotion shape. It is computed and reported
 * here so the proposal can be argued against real counts, but NOTHING in this
 * module acts on it. On 2026-08-28 it selects 37 of the 164 upcoming rows.
 */
export type ReadinessTier =
  /**
   * dates_confirmed=1 AND an active official_website citation ON start_date,
   * not hosted on our own domain, AND no gate flags.
   */
  | "ready"
  /** Organizer-grade provenance, but one of the other two conditions is unmet. */
  | "probable"
  /** No active official_website citation — a human has to source this one. */
  | "unverified";

export interface TentativeQueueRow {
  id: string;
  slug: string;
  name: string;
  startDate: Date | null;
  daysOut: number;
  viewCount: number;
  /**
   * OPE-1824 — page views of the previous edition in the same series, null when
   * there is none. A next-year row is new and has almost no views of its own, so
   * last year's page is the only evidence of how many people will look for it.
   *
   * ⚠️ `events.view_count` includes crawlers. No per-page human count is stored
   * (checked 2026-12-16: GA4 is kept site-wide only, and GSC holds Google clicks
   * only), so use this to ORDER rows, not as an audience figure.
   */
  trafficRank: number | null;
  priorEditionSlug: string | null;
  /** TENTATIVE, or SCHEDULED for an unconfirmed projection (OPE-1824). */
  lifecycleStatus: string;
  datesConfirmed: boolean;
  gateFlags: string | null;
  /** Active official_website citations on `start_date`, excluding our own host. */
  officialCitations: number;
  /**
   * Active official_website citations on OTHER fields. Reported, never counted
   * toward readiness: pass 4 of the OPE-612 drain promoted six rows whose only
   * official citation was on `indoor_outdoor`, `vendor_fee_max` or
   * `application_instructions` — provenance for a field that is not the date.
   */
  officialCitationsOtherFields: number;
  anyCitations: number;
  tier: ReadinessTier;
  /** Editorial status — APPROVED or TENTATIVE, the two the public reader serves. */
  status: string;
  lastCheckedAt: Date | null;
  checkNote: string | null;
  /** Checked within RECHECK_AFTER_DAYS — a held verdict, not new work. */
  recentlyChecked: boolean;
}

/** Row shape as it comes back from D1, before tiering. */
interface RawRow {
  id: string;
  slug: string;
  name: string;
  start_date: number | null;
  view_count: number | null;
  dates_confirmed: number | null;
  gate_flags: string | null;
  status: string;
  lifecycle_status: string;
  prior_views: number | null;
  prior_slug: string | null;
  official_citations: number | null;
  official_other_fields: number | null;
  any_citations: number | null;
  lifecycle_last_checked_at: number | null;
  lifecycle_check_note: string | null;
}

/**
 * The tier rule, pure and exported so a test can pin each boundary
 * independently of the query that feeds it.
 *
 * `gate_flags` is load-bearing on `ready` and is not decoration: live example,
 * Kefi Greek Festival 2026 carries `["name_em_dash_subvenue"]` alongside
 * `dates_confirmed=1` and an official citation. It is exactly the row an
 * auto-promotion rule must NOT take, and without the gate-flag clause it would
 * be the rule's best-looking candidate.
 */
export function readinessTier(input: {
  datesConfirmed: boolean;
  officialCitations: number;
  gateFlags: string | null;
}): ReadinessTier {
  if (input.officialCitations <= 0) return "unverified";
  if (input.datesConfirmed && !input.gateFlags) return "ready";
  return "probable";
}

const TIER_ORDER: Record<ReadinessTier, number> = { ready: 0, probable: 1, unverified: 2 };

/**
 * Drain order: unchecked first, then tier, then last year's traffic, then
 * soonest, then this row's own views.
 *
 * Unchecked first because a held verdict is the LAST thing a drain should
 * re-open, and the reason every earlier pass started with re-work. Rows with no
 * previous edition sort after every row that has one (OPE-1824).
 */
function byTraffic(a: TentativeQueueRow, b: TentativeQueueRow): number {
  if (a.recentlyChecked !== b.recentlyChecked) return a.recentlyChecked ? 1 : -1;
  if (a.tier !== b.tier) return TIER_ORDER[a.tier] - TIER_ORDER[b.tier];
  const traffic = (b.trafficRank ?? -1) - (a.trafficRank ?? -1);
  if (traffic !== 0) return traffic;
  if (a.daysOut !== b.daysOut) return a.daysOut - b.daysOut;
  return b.viewCount - a.viewCount;
}

/**
 * Tier, then soonest, then most-viewed. For the near-term readers (the operator
 * notice and the auto-promotion cap), where the next event to open comes first.
 */
export function bySoonest(a: TentativeQueueRow, b: TentativeQueueRow): number {
  if (a.tier !== b.tier) return TIER_ORDER[a.tier] - TIER_ORDER[b.tier];
  if (a.daysOut !== b.daysOut) return a.daysOut - b.daysOut;
  return b.viewCount - a.viewCount;
}

/**
 * Is this row waiting for its dates to be confirmed?
 *
 * OPE-1824 — older rollovers created the 2027 row with status TENTATIVE and
 * unconfirmed dates but lifecycle SCHEDULED. Read by lifecycle alone, all 116 of
 * them (Cummington Fair among them) were missing from the queue.
 */
export function awaitsDateConfirmation(row: {
  status: string;
  lifecycleStatus: string;
  datesConfirmed: boolean | null;
}): boolean {
  if (row.lifecycleStatus === "TENTATIVE") return true;
  return (
    row.lifecycleStatus === "SCHEDULED" &&
    row.status === "TENTATIVE" &&
    row.datesConfirmed === false
  );
}

/**
 * Upcoming APPROVED + TENTATIVE events still waiting on a decision, in drain
 * order (see byTraffic).
 *
 * `limit` is applied AFTER sorting. It used to be a SQL LIMIT on start_date, so
 * the default 50 rows were the 50 soonest and a busy autumn fair could never
 * reach the ranking at all (OPE-1824).
 */
export async function readTentativePromotionQueue(
  db: Db,
  now: Date = new Date(),
  opts: { withinSeconds?: number; limit?: number } = {}
): Promise<TentativeQueueRow[]> {
  const nowSecs = Math.floor(now.getTime() / 1000);
  const cutoff = opts.withinSeconds != null ? nowSecs + opts.withinSeconds : null;

  // Raw SQL for the two correlated citation counts: expressing them as drizzle
  // subqueries costs two extra round trips per row, and this runs on a cron
  // over a few hundred rows.
  const rows = await db.all<RawRow>(sql`
    SELECT e.id, e.slug, e.name, e.start_date, e.view_count,
           e.dates_confirmed, e.gate_flags, e.status, e.lifecycle_status,
           p.view_count AS prior_views, p.slug AS prior_slug,
           e.lifecycle_last_checked_at, e.lifecycle_check_note,
           (SELECT COUNT(*) FROM event_data_citations c
             WHERE c.event_id = e.id AND c.state = 'active'
               AND c.source_type = 'official_website'
               AND c.field_name = 'start_date'
               AND instr(lower(c.source_url), ${SELF_HOST}) = 0) AS official_citations,
           (SELECT COUNT(*) FROM event_data_citations c
             WHERE c.event_id = e.id AND c.state = 'active'
               AND c.source_type = 'official_website'
               AND c.field_name != 'start_date')        AS official_other_fields,
           (SELECT COUNT(*) FROM event_data_citations c
             WHERE c.event_id = e.id AND c.state = 'active') AS any_citations
      FROM events e
      -- OPE-1824: the previous edition. The row this one was rolled from when
      -- that is recorded, otherwise the latest earlier edition in the series.
      LEFT JOIN events p ON p.id = COALESCE(
        (SELECT r.id FROM events r
          WHERE r.id = e.rolled_from_event_id AND r.merged_into IS NULL),
        (SELECT s.id FROM events s
          WHERE s.series_id = e.series_id AND s.id != e.id
            AND s.start_date < e.start_date
            AND s.merged_into IS NULL AND s.status != 'REJECTED'
          ORDER BY s.start_date DESC LIMIT 1))
     -- OPE-611 rework: the public reader serves APPROVED and TENTATIVE
     -- (PUBLIC_EVENT_STATUSES); scoping to APPROVED hid rows on identical footing.
     WHERE e.status IN ('APPROVED', 'TENTATIVE')
       -- Same rule as awaitsDateConfirmation.
       AND (e.lifecycle_status = 'TENTATIVE'
            OR (e.lifecycle_status = 'SCHEDULED' AND e.status = 'TENTATIVE'
                AND e.dates_confirmed = 0))
       AND e.merged_into IS NULL
       AND e.start_date IS NOT NULL
       AND e.start_date >= ${nowSecs}
       ${cutoff == null ? sql`` : sql`AND e.start_date <= ${cutoff}`}
  `);

  const ranked = rows
    .map((r): TentativeQueueRow => {
      const officialCitations = Number(r.official_citations ?? 0);
      const datesConfirmed = Number(r.dates_confirmed ?? 0) === 1;
      // Treat an empty-string gate_flags as absent. `NOT(... LIKE ...)` on NULL
      // has bitten this project before; here the equivalent trap is `""` being
      // falsy in JS but present in SQL, so normalise once at the boundary.
      const gateFlags = r.gate_flags && r.gate_flags.length > 0 ? r.gate_flags : null;
      const startSecs = r.start_date == null ? null : Number(r.start_date);
      const checkedSecs =
        r.lifecycle_last_checked_at == null ? null : Number(r.lifecycle_last_checked_at);
      return {
        id: r.id,
        slug: r.slug,
        name: r.name,
        startDate: startSecs == null ? null : new Date(startSecs * 1000),
        daysOut: startSecs == null ? 0 : Math.floor((startSecs - nowSecs) / 86400),
        viewCount: Number(r.view_count ?? 0),
        trafficRank: r.prior_slug == null ? null : Number(r.prior_views ?? 0),
        priorEditionSlug: r.prior_slug ?? null,
        lifecycleStatus: r.lifecycle_status,
        datesConfirmed,
        gateFlags,
        officialCitations,
        officialCitationsOtherFields: Number(r.official_other_fields ?? 0),
        anyCitations: Number(r.any_citations ?? 0),
        tier: readinessTier({ datesConfirmed, officialCitations, gateFlags }),
        status: r.status,
        lastCheckedAt: checkedSecs == null ? null : new Date(checkedSecs * 1000),
        checkNote: r.lifecycle_check_note ?? null,
        recentlyChecked: checkedSecs != null && nowSecs - checkedSecs < RECHECK_AFTER_DAYS * 86400,
      };
    })
    .sort(byTraffic);
  return opts.limit == null ? ranked : ranked.slice(0, opts.limit);
}

/**
 * The subset worth waking the operator for.
 *
 * ── Why imminence and NOT "the cohort exceeds a threshold" ──────────────────
 * The ticket offers both triggers. Only this one is built, deliberately.
 *
 * A backlog-size threshold fires every day forever: 51 rows carry organizer
 * citations today and the number moves slowly, so "51 > 20" would be true every
 * morning until the backlog is drained by hand. `operator-queue-notice.ts`
 * already records the rule this violates — a WORK QUEUE whose steady count
 * means "seen, not yet got to" must not re-nag, because that is what trains
 * someone to filter the sender. (An INVARIANT is the opposite case and does
 * nag daily; that is the OPE-510 canary, and the distinction is deliberate.)
 *
 * Imminence is self-clearing: a row leaves this set by being promoted, or by
 * the event starting. Measured on live data it selects FOUR rows today, which
 * is a list an operator can act on rather than a number they learn to ignore.
 * The 51-row backlog is exposed through the reader above for a deliberate
 * drain — surfaced, not pushed.
 *
 * `unverified` rows are excluded: with no organizer-grade citation there is
 * nothing for the operator to act ON, so including them would restore exactly
 * the wallpaper problem this avoids.
 */
export function selectImminentTentative(rows: TentativeQueueRow[]): TentativeQueueRow[] {
  return rows
    .filter(
      (r) =>
        r.tier !== "unverified" &&
        // OPE-611 rework — a human already looked and held it. Re-mailing it
        // daily is the wallpaper this notice was designed not to be.
        !r.recentlyChecked &&
        r.daysOut <= IMMINENT_DAYS &&
        r.daysOut >= 0
    )
    .sort(bySoonest);
}

/** One human-readable line per row, for the operator email. */
export function formatTentativeLine(r: TentativeQueueRow): string {
  const cite = `${r.officialCitations} official citation${r.officialCitations === 1 ? "" : "s"}`;
  const gate = r.gateFlags ? `, gate ${r.gateFlags}` : "";
  const conf = r.datesConfirmed ? "dates confirmed" : "dates UNconfirmed";
  return (
    `TENTATIVE ${r.daysOut}d out — ${r.name} (${r.slug}) — ` +
    `${r.tier}: ${conf}, ${cite}${gate}, ${r.viewCount} views`
  );
}
