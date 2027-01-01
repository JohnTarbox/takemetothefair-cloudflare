/**
 * OPE-246 — post-ship first-evidence heartbeat.
 *
 * The single most-recurring MMATF defect is "shipped but silently not executing"
 * (≥9 instances: IndexNow dead 2wk, fault emitter never ran, OCR silent no-op,
 * GW1d never scored a row…). Each was caught by a human noticing, days-to-weeks
 * late. This makes the check infrastructure: every probed path declares the D1
 * evidence it should keep producing; if a probe goes silent past its window it
 * escalates through the SAME OPE-75 digest that already reaches John, and — via
 * the OPE-76 filing rail — gets auto-proposed as a defect OPE.
 *
 * Design — EXTEND OPE-243, don't duplicate:
 *  - probe DEFINITIONS are code (mirrors gatherQueueFlows); the ONE stateful,
 *    operator-settable datum is `enabled_at`, in the `heartbeat_probes` table.
 *  - the silence decision reuses OPE-243's exact shape (anchor = last-evidence ??
 *    enabled-at; `shouldBeActive` gates dormant/gated paths so a deliberately-off
 *    flag is never a false RED).
 *  - auto-file dedup reuses OPE-76's `cpi_signal_filings` ledger — nothing new.
 */
import { and, eq, gte, inArray, isNotNull, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { mapWithConcurrency } from "@/lib/concurrency";
import {
  entityDuplicateSweepRuns,
  analyticsEvents,
  entityWriteLog,
  entityFieldHistory,
  adminActions,
  bingLivenessLog,
  eventDataCitations,
  entityDataCitations,
  eventDiscrepancies,
  emailSendLedger,
  emailDeliveryEvents,
  heartbeatProbes,
  testSubmissionRuns,
  siteHealthRefreshState,
  agentHeartbeats,
  errorLogs,
  eventSeries,
  events,
  inboundEmailEvents,
  inboundEmails,
  imageCoverageState,
  newsletterIssues,
  urlHealthChecks,
  photoCoverageDaily,
  ga4DailyMetrics,
  membraneCrossings,
  promoterOutreachAttempts,
  promoterOutreachRuns,
  gscDailyTotals,
  gscSearchMetrics,
  promoterEnrichmentCandidates,
  recommendationScanState,
  vendorClaimEvidence,
  vendorEnrichmentCandidates,
  queueDrainSnapshots,
  workflowRunSteps,
  gscMonthlyOracle,
  vendorSelfReportedEvents,
  performerEnrichmentCandidates,
  vendorCategoryWatchRuns,
  gembaObservations,
  promoterListArrivals,
  venues,
  supportObligations,
  promoterOnboardingRequests,
  promoterEventFeeds,
  promoterApiEventRefs,
  feedDropSamples,
  feedDiscoveryRuns,
  feedDiscoveryProbes,
  feedItemLabels,
  promoterFeedItems,
  promoterFeedItemSnapshots,
  eventEditProposals,
  productionDeploys,
} from "@/lib/db/schema";
import { oldestOwedRuleChangeFollowup } from "@takemetothefair/db-schema/feed-backtest";
import {
  SITE_URL,
  INBOUND_UNUSABLE_EXPIRY_REPLY_KINDS,
  INBOUND_UNUSABLE_EXPIRY_DAYS,
  INBOUND_UNUSABLE_EXPIRY_OPEN_STATUSES,
  INBOUND_EXPIRED_ACTION,
} from "@takemetothefair/constants";
import { NEAR_DUPLICATE_SWEEP_ACTION } from "@/lib/duplicates/near-duplicate-sweep";
import { SWEEPABLE_MISSING } from "@/lib/venues/geocode-sweep-park";
import { FULL_SWEEP_TYPES } from "@/lib/duplicates/full-sweep-types";
import {
  ENRICH_NOTHING_STAGED_ACTION,
  ENRICH_PROPOSED_ACTION,
} from "@/lib/inbound-enrich-on-match";
import { AI_EXTRACTION_OK_MESSAGE, EXTRACT_LOG_SOURCE } from "@/lib/url-import/extract-telemetry";
import { EVENT_LINK_SOURCE_FIELDS } from "@/lib/events/event-link-health";
import type { StaleRed } from "@/lib/cpi/stale-reds";
import type { AnyColumn, SQL } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { Db } from "@/lib/analytics-overview/shared";

const MS_PER_HOUR = 3_600_000;
export const HEARTBEAT_HREF = `${SITE_URL}/admin/analytics#heartbeat-probes`;

/**
 * A probe: an owned execution path + the D1 evidence it should keep producing.
 * `lastEvidenceAt` is the ONLY query — silence is "how long since the newest
 * evidence row". `expectedWindowHours` is generous for low-traffic paths so a
 * quiet week isn't a false alarm.
 */
export interface HeartbeatProbe {
  name: string; // stable key → fingerprint `cpi:heartbeat:<name>`
  ownerOpe: string;
  label: string;
  priority: "P0" | "P1";
  expectedWindowHours: number;
  /** Newest evidence-row timestamp, or null if the path has never produced any. */
  lastEvidenceAt: (db: Db) => Promise<Date | null>;
}

/**
 * OPE-325 — "last evidence" for a path that only owes evidence when there was
 * demand for it. No outstanding demand reads as healthy NOW; outstanding
 * demand starts the silence clock at the demand, never earlier.
 */
export function demandConditionalEvidence(
  demand: Date | null,
  evidence: Date | null,
  now: Date
): Date {
  if (!demand) return now;
  if (evidence && evidence.getTime() >= demand.getTime()) return now;
  return demand;
}

/** OPE-1926 — extraction methods that read a fetched page (prod: `ai`, `json-ld`).
 *  OPE-1939: plus `thin` — the deterministic salvage reads the same fetched page, and
 *  its url candidates carry the same snapshot (inbound-email.ts builds `snapshot`
 *  for every url candidate, whatever the method). */
export const SNAPSHOT_EXTRACTION_METHODS = ["ai", "json-ld", "thin"] as const;
/** OPE-1926 — source_type values the email pipeline gives a url-source citation (pipeline-citations.ts sourceTypeFor). */
export const SNAPSHOT_PIPELINE_SOURCE_TYPES = ["official_website", "other"] as const;
/** OPE-1926 — how far back the citation-source-snapshot probe looks for an owed snapshot. */
export const CITATION_SNAPSHOT_LOOKBACK_DAYS = 30;
/** OPE-1926 — an event created this soon after an email arrived was created BY that email's pipeline. */
export const SNAPSHOT_CREATED_WITHIN_SECONDS = 6 * 3600;
/** OPE-1693 — the capture's own lookback (mirror of EVIDENCE_LOOKBACK_DAYS in mcp-server/src/citations/evidence-capture.ts). */
export const CITATION_EVIDENCE_LOOKBACK_DAYS = 30;
/** OPE-1693 — mirror of EVIDENCE_MAX_ATTEMPTS: a pair at this count is given up on, not owed. */
export const CITATION_EVIDENCE_MAX_ATTEMPTS = 3;
/** OPE-1693 — this many pairs attempted in 7 days with none captured reads as "the capture is broken". */
export const CITATION_EVIDENCE_FAILING_MIN = 5;
/** OPE-1693 — citations written before the capture shipped are backlog, not owed evidence. */
export const CITATION_EVIDENCE_SHIPPED_AT = new Date("2026-12-30T00:00:00Z");
/** OPE-1927 — how far back the inbound-email-event-links probe looks for an owed link. */
export const INBOUND_EVENT_LINK_LOOKBACK_DAYS = 30;
/** OPE-1927 — an event created this soon after an email arrived was created BY that email's pipeline. */
export const EMAIL_CREATED_EVENT_WITHIN_SECONDS = 6 * 3600;

/** OPE-1626 — the feed-reader probe's own window: a deadline offset, not a cadence. */
export const FEED_READER_WINDOW_HOURS = 1;

/**
 * OPE-1626 — the feed-reader probe's evidence. Each enabled feed is due a
 * successful read by `(last_ok_at ?? created_at) + 2 × poll_interval_hours`.
 * Returns the earliest such deadline minus FEED_READER_WINDOW_HOURS, so the
 * generic silence check (now − evidence > window) is red exactly when some
 * feed is past its deadline. No enabled feed → `now` (healthy).
 */
export function feedReaderEvidence(
  feeds: Array<{ lastOkAt: Date | null; createdAt: Date; pollIntervalHours: number }>,
  now: Date
): Date {
  let earliest = Infinity;
  for (const f of feeds) {
    const from = (f.lastOkAt ?? f.createdAt).getTime();
    const deadline = from + 2 * Math.max(1, f.pollIntervalHours) * MS_PER_HOUR;
    earliest = Math.min(earliest, deadline);
  }
  if (!Number.isFinite(earliest)) return now;
  return new Date(Math.min(now.getTime(), earliest - FEED_READER_WINDOW_HOURS * MS_PER_HOUR));
}

async function maxTs(
  db: Db,
  table: SQLiteTable,
  col: AnyColumn,
  where?: SQL
): Promise<Date | null> {
  const [r] = await db
    .select({ t: sql<number | null>`max(${col})` })
    .from(table)
    .where(where);
  return r?.t != null ? new Date(Number(r.t) * 1000) : null;
}

/** OPE-1951 — submit@ emails before the free-text wiring shipped never owed a lane row. */
export const SELF_ANNOUNCE_OWED_SINCE = new Date("2026-12-30T03:00:00Z");
/** OPE-1951 — how far back the self-announced-exhibitor probe looks for an owed row. */
export const SELF_ANNOUNCE_LOOKBACK_DAYS = 30;

/** OPE-1952 — submit@ emails before the free-text citation wiring shipped never owed a `citations` row. */
export const CITATION_STEP_OWED_SINCE = new Date("2026-12-30T03:00:00Z");

/**
 * OPE-1951 — the received time of the OLDEST submit-pipeline email that
 * resolved to an event and has no `self-announced-exhibitor` step row of its
 * own, or `now` when none is owed (healthy).
 */
export function oldestEmailOwedSelfAnnouncement(db: Db, now: Date): Promise<Date> {
  return oldestEmailOwedStep(db, now, "self-announced-exhibitor", SELF_ANNOUNCE_OWED_SINCE);
}

/**
 * OPE-1952 — the same per-email demand for the OPE-540 citation writer: every
 * single-event path that resolves an email to an event writes one `citations`
 * step row per source it cites, declines included.
 */
export function oldestEmailOwedCitationStep(db: Db, now: Date): Promise<Date> {
  return oldestEmailOwedStep(db, now, "citations", CITATION_STEP_OWED_SINCE);
}

/**
 * The received time of the OLDEST submit-pipeline email (last 30 days, not
 * before `owedSince`) that resolved to one event — `resulting_event_id` set,
 * not `ok-multi` — and has no `stepName` row of its own; `now` if none.
 */
async function oldestEmailOwedStep(
  db: Db,
  now: Date,
  stepName: string,
  owedSince: Date
): Promise<Date> {
  const lookback = new Date(now.getTime() - SELF_ANNOUNCE_LOOKBACK_DAYS * 24 * MS_PER_HOUR);
  const since = lookback > owedSince ? lookback : owedSince;
  const [owed] = await db
    .select({ t: inboundEmails.receivedAt })
    .from(inboundEmails)
    .where(
      and(
        eq(inboundEmails.routedToWorkflow, "submit-pipeline"),
        isNotNull(inboundEmails.resultingEventId),
        sql`coalesce(${inboundEmails.replyKind}, '') <> 'ok-multi'`,
        gte(inboundEmails.receivedAt, since),
        sql`NOT EXISTS (SELECT 1 FROM ${workflowRunSteps} WHERE ${workflowRunSteps.inboundEmailId} = ${inboundEmails.id} AND ${workflowRunSteps.stepName} = ${stepName})`
      )
    )
    .orderBy(inboundEmails.receivedAt)
    .limit(1);
  return owed ? owed.t : now;
}

/**
 * The probe registry. Each entry's evidence query mirrors the write it guards.
 * Windows: high-traffic paths (email, detection) short; low-traffic (photos,
 * submissions) long. A gated path (booth auto-write) has NO evidence yet AND is
 * DORMANT via a null `enabled_at` — it can't false-fire until John flips the flag.
 */
export const HEARTBEAT_PROBES: HeartbeatProbe[] = [
  {
    // OPE-1651 — every wired event/vendor/venue/promoter edit (MCP update_*
    // tools, admin UI PATCHes, vendor + promoter self-edit, image uploads)
    // writes one entity_field_history row per changed field. The analyst and
    // discovery lanes edit events daily, so a week of silence means the
    // writer is dead on every path at once (the shared helper is the one thing
    // they have in common). Seeded ENABLED in drizzle/0420.
    name: "entity-field-history",
    ownerOpe: "OPE-1651",
    label: "Entity edits write field-level history",
    priority: "P1",
    expectedWindowHours: 7 * 24,
    lastEvidenceAt: (db) => maxTs(db, entityFieldHistory, entityFieldHistory.changedAt),
  },
  {
    // OPE-1496 — the `/go/<kind>/<slug>` newsletter click redirect writes one
    // analytics_events row (source='redirect') per hit, human or scanner. Mail
    // scanners prefetch every link in a sent message, so a digest that links
    // through /go/ produces rows within minutes of every send even if nobody
    // clicks. Silence across two weekly sends means the writer is dead.
    //
    // Seeded DORMANT (drizzle/0380, enabled_at NULL): today no digest links
    // through /go/ yet — the analyst lane switches the vendor + weekend
    // digests over once this ships. ARMING CONDITION: set enabled_at the day
    // the first digest sends with /go/ links (follow-up ticket on OPE-1496).
    name: "go-click-redirect",
    ownerOpe: "OPE-1496",
    label: "Newsletter /go/ click redirect logs its clicks",
    priority: "P1",
    expectedWindowHours: 14 * 24,
    // Keyed on the four names first so idx_analytics_events_name_ts narrows
    // the scan; `source` has no index of its own.
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        analyticsEvents,
        analyticsEvents.timestamp,
        and(
          inArray(analyticsEvents.eventName, [
            "outbound_application_click",
            "outbound_ticket_click",
            "outbound_application_click_scanner",
            "outbound_ticket_click_scanner",
          ]),
          eq(analyticsEvents.source, "redirect")
        )
      ),
  },
  {
    // OPE-1558 — the no-login /list-your-event form beacons `list_view` on every
    // mount (funnel-steps.ts `list`). A page that still renders but whose
    // beacon silently stopped (allowlist drift, a client error before the
    // effect) would read as "nobody came", which is the one reading this
    // funnel exists to rule out.
    //
    // Seeded DORMANT (drizzle/0388, enabled_at NULL): the page ships noindex
    // and unlinked — OPE-1559 owns the nav CTA and indexing, gated on John — so
    // real traffic is ~0 and a live window would false-fire. ARMING CONDITION:
    // set enabled_at the day OPE-1559's nav/contextual CTA ships — done in
    // drizzle/0391, which ships in the same PR as the CTA.
    name: "list-your-event-view",
    ownerOpe: "OPE-1558",
    label: "No-login /list-your-event form records its page views",
    priority: "P1",
    expectedWindowHours: 7 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        analyticsEvents,
        analyticsEvents.timestamp,
        eq(analyticsEvents.eventName, "list_view")
      ),
  },
  {
    // OPE-1845 — every "List my event" press beacons how it ended
    // (`list_submit_outcome`). Conditional on demand, because the form can go a
    // week without a press. Red = three presses in a row, since the newest
    // outcome (or since arming), with no outcome behind them. One is a tab
    // closed mid-request; three means the outcome writer is dead or the form is
    // breaking after the press. Seeded ENABLED in drizzle/0451.
    name: "list-submit-outcome",
    ownerOpe: "OPE-1845",
    label: "Every /list-your-event submit press records its outcome",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: async (db) => {
      const since = sql`max(
        coalesce((select max(${analyticsEvents.timestamp}) from ${analyticsEvents} where ${analyticsEvents.eventName} = 'list_submit_outcome'), 0),
        coalesce((select ${heartbeatProbes.enabledAt} from ${heartbeatProbes} where ${heartbeatProbes.probeName} = 'list-submit-outcome'), 4102444800)
      )`;
      const [third] = await db
        .select({ t: analyticsEvents.timestamp })
        .from(analyticsEvents)
        .where(
          and(
            eq(analyticsEvents.eventName, "list_submitted"),
            sql`${analyticsEvents.timestamp} > ${since}`
          )
        )
        .orderBy(analyticsEvents.timestamp)
        .limit(1)
        .offset(2);
      return third?.t ?? new Date();
    },
  },
  {
    // OPE-1480 — proof that venue CREATION still pulls Google's accessibility +
    // parking (geocodeNewVenue → fillVenueGoogleAmenities), so the OPE-1479
    // "About the venue (from Google)" line does not decay into "Not published"
    // the way coordinates did before OPE-408. Every new venue with a place id
    // owes both columns (an answer, or "{}" = Google has none). Demand = the
    // newest such venue created after the probe was armed; evidence = the
    // newest such venue holding both. 72h: venue creation is human-paced, and
    // the fill is synchronous with it, so a miss is a broken path, not a lull.
    name: "venue-google-amenities",
    ownerOpe: "OPE-1480",
    label: "new venues get Google accessibility + parking",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: async (db) => {
      const armed = sql`${venues.createdAt} > coalesce((select ${heartbeatProbes.enabledAt} from ${heartbeatProbes} where ${heartbeatProbes.probeName} = 'venue-google-amenities'), 4102444800)`;
      const demand = await maxTs(
        db,
        venues,
        venues.createdAt,
        and(isNotNull(venues.googlePlaceId), armed)
      );
      const evidence = await maxTs(
        db,
        venues,
        venues.createdAt,
        and(
          isNotNull(venues.googlePlaceId),
          isNotNull(venues.accessibility),
          isNotNull(venues.parking),
          armed
        )
      );
      return demandConditionalEvidence(demand, evidence, new Date());
    },
  },
  {
    // OPE-1673 — a vendor fee or application deadline is never stored without
    // its source. suggest_event drops an uncited value; update_event refuses
    // it; email auto-apply cites what it applies. So after arming, NO event
    // should hold one of these values with no ACTIVE citation for that field.
    // Demand = the OLDEST armed-window event that does (no evidence can
    // discharge it except citing or clearing the value), so the probe goes red
    // 48h after the first uncited value and stays red until it is repaired.
    // SCOPE: the MCP research lanes (ingestion_method discovery / web_research
    // — produced only by suggest_event's source_label), which is where the
    // uncited values were measured. OPE-1680 widened it as each other writer
    // began citing (see the method list below). The promoter portal and import
    // leave ingestion_method NULL, so they are guarded by their own tests, not
    // by this probe, until OPE-486 names a method for them. OPE-1680: rollover
    // (`auto_rollover`) IS in scope — it no longer copies last year's fee, so a
    // rolled edition holding an uncited fee is a regression this probe owns.
    // Tombstones (merged_into) are excluded.
    name: "vendor-field-citations",
    ownerOpe: "OPE-1673",
    label: "every new vendor fee / deadline has an active citation",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: async (db) => {
      const uncited = (field: string) =>
        sql`not exists (select 1 from ${eventDataCitations} c where c.event_id = ${events.id} and c.state = 'active' and c.field_name = ${field})`;
      const [r] = await db
        .select({ t: sql<number | null>`min(${events.createdAt})` })
        .from(events)
        .where(
          and(
            sql`${events.createdAt} > coalesce((select ${heartbeatProbes.enabledAt} from ${heartbeatProbes} where ${heartbeatProbes.probeName} = 'vendor-field-citations'), 4102444800)`,
            isNull(events.mergedInto),
            // OPE-1680 — + the three methods the suggest-event submit route
            // produces (vendor portal, email, public form), now that it cites.
            inArray(events.ingestionMethod, [
              "discovery",
              "web_research",
              "auto_rollover",
              "email_submission",
              "vendor_submission",
              "community_suggestion",
              // OPE-1680 — + the admin writers, now that they cite: admin
              // create and URL import land as admin_manual, admin create with
              // a source URL as direct_scrape / aggregator_import. The scraper
              // import and series occurrences share these methods but store
              // no fee or deadline.
              "admin_manual",
              "direct_scrape",
              "aggregator_import",
            ]),
            or(
              and(isNotNull(events.vendorFeeMinCents), uncited("vendor_fee_min")),
              and(isNotNull(events.vendorFeeMaxCents), uncited("vendor_fee_max")),
              and(isNotNull(events.applicationDeadline), uncited("application_deadline"))
            )
          )
        );
      const demand = r?.t != null ? new Date(Number(r.t) * 1000) : null;
      return demandConditionalEvidence(demand, null, new Date());
    },
  },
  {
    // OPE-1089 — proof the intent classifier is still ANSWERING, not just running.
    //
    // This path has gone fully dark twice and nobody noticed from the inside:
    // the 2026-05-22 3B model swap returned a non-string `.response` so every
    // email routed `classifier-no-json` for days, and on 2026-06-15 the 8B model
    // was deprecated and returned error 5028 on every call. In both cases mail
    // kept flowing, every reply still went out, and the only symptom was that
    // routing quietly stopped being intent-aware. That is the OPE-246 class.
    //
    // ⚠️ Evidence is a routing_source that ONLY a live classifier can produce.
    // `classifier`, `classifier_override` and `fallback_low_confidence` are all
    // written from `result.fromAi === true`; `address_only` is what a failure
    // (or a missing AI binding) leaves behind, and `trusted_fastpath` means the
    // classifier was deliberately skipped. So this probes the ANSWER, not the
    // attempt — a classifier that runs and fails on every call sets
    // `classified_at` exactly like a healthy one, which is precisely how both
    // outages hid.
    //
    // ⚠️ This is a LIVENESS probe and cannot see the failure RATE. The 9.9%
    // timeout rate that OPE-1089 was filed for would not fire it, and must not
    // be read as covered here — the retry addresses the rate, this covers going
    // dark. Do not widen it into a rate alarm; `HeartbeatProbe` has no shape for
    // one, and a probe that pretends to cover both is worse than two honest ones.
    //
    // 240h, MEASURED against the emitting population (n=209 successful
    // classifications): the largest gap between consecutive successes is
    // **167.6h** all-time and 142.3h within the last 90 days, mean 14.1h.
    // Inbound volume is low and lumpy — a quiet week is normal here — so the
    // window clears the all-time max with ~43% margin rather than tracking the
    // mean, which would cry wolf over an ordinary holiday lull and get muted.
    name: "classifier-execution",
    ownerOpe: "OPE-1089",
    label: "inbound intent classifier returning answers",
    priority: "P1",
    expectedWindowHours: 240,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        inboundEmails,
        inboundEmails.classifiedAt,
        inArray(inboundEmails.routingSource, [
          "classifier",
          "classifier_override",
          "fallback_low_confidence",
        ])
      ),
  },
  {
    // OPE-847 — proof the roster vendor-linker is still writing.
    //
    // This is the only path in the inbound pipeline that creates PUBLIC vendor
    // profiles, approved by John in session on 2026-09-07. A writer that
    // silently stops is the OPE-246 class; a writer of public rows that
    // silently stops is that class on the surface that matters most.
    //
    // OPE-848 — armed as an OWED-WORK probe, not an inter-arrival window.
    //
    // It shipped dormant (0275) because no roster had ever been crawled. Measured
    // in prod on 2026-12-14: 25 `secondary-page-crawl` rows in 81 days, and ONE
    // with `roster_names > 0` (2026-12-01). One hit is not a distribution. At
    // that rate a window sized from hit gaps would be months long, so it could
    // not tell a dead linker from a quiet week. That is the v3.8 failure the
    // 720h placeholder was standing in for.
    //
    // So the probe asks the precise question instead. Every crawl that found a
    // roster, for a submission that resolved to an event, must be followed by a
    // `roster-vendor-link` row for the same inbound email. `linkRosterBestEffort`
    // records one on every non-empty path: `ok`, a `skipped` decline
    // (OPE-1731's untied-page gate), or zero links. Evidence is the OLDEST hit
    // still owed a link row, so the probe goes red `expectedWindowHours` after
    // that hit. With nothing owed it reports now, because nothing is late.
    //
    // It does NOT cover "the crawl stopped running". `submit-secondary-page-crawl`
    // (OPE-837) owns that. The link row lands seconds after the crawl (10s on
    // 12-01), so 6h is pure grace for a slow workflow.
    name: "roster-vendor-link",
    ownerOpe: "OPE-847",
    label: "submit@ roster → vendor linking (public writes): no crawled roster left unlinked",
    priority: "P1",
    expectedWindowHours: 6,
    lastEvidenceAt: async (db) => {
      const [owed] = await db
        .select({ t: workflowRunSteps.recordedAt })
        .from(workflowRunSteps)
        .innerJoin(inboundEmails, eq(inboundEmails.id, workflowRunSteps.inboundEmailId))
        .where(
          and(
            eq(workflowRunSteps.stepName, "secondary-page-crawl"),
            eq(workflowRunSteps.status, "ok"),
            sql`CAST(json_extract(${workflowRunSteps.detail}, '$.roster_names') AS INTEGER) > 0`,
            isNotNull(inboundEmails.resultingEventId),
            sql`NOT EXISTS (SELECT 1 FROM workflow_run_steps l WHERE l.step_name = 'roster-vendor-link' AND l.inbound_email_id = ${workflowRunSteps.inboundEmailId})`
          )
        )
        .orderBy(workflowRunSteps.recordedAt)
        .limit(1);
      return owed ? owed.t : new Date();
    },
  },
  {
    // OPE-1580 — a person posted a blank vendor form to an event page. DORMANT
    // (enabled_at NULL, drizzle/0397) until the first post gives a real rate.
    name: "event-document-post",
    ownerOpe: "OPE-1580",
    label: "post_event_document → event_document.posted",
    priority: "P1",
    expectedWindowHours: 2160,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        eq(adminActions.action, "event_document.posted")
      ),
  },
  {
    // OPE-1613 — a promoter's own event feed was read and ingested (manual
    // ingest_promoter_feed or, since OPE-1626, the scheduler; a 304 writes no row).
    // Armed 2026-11-11 by drizzle/0413 when polling went on. 720h is still a
    // PLACEHOLDER: re-measure the feed.ingested gap once weeks of reads exist.
    name: "organizer-feed-ingest",
    ownerOpe: "OPE-1613",
    label: "ingest_promoter_feed → feed.ingested",
    priority: "P1",
    expectedWindowHours: 720,
    lastEvidenceAt: (db) =>
      maxTs(db, adminActions, adminActions.createdAt, eq(adminActions.action, "feed.ingested")),
  },
  {
    // OPE-1620 — a promoter's signed API call created, staged or cancel-staged an
    // event (every write touches promoter_api_event_refs.updated_at). DORMANT
    // (enabled_at NULL, drizzle/0411) until promoters use the API; 720h is a
    // PLACEHOLDER — whoever arms it replaces it with the measured cadence.
    name: "promoter-api-write",
    ownerOpe: "OPE-1620",
    label: "/api/v1/promoter/events → promoter_api_event_refs",
    priority: "P1",
    expectedWindowHours: 720,
    lastEvidenceAt: (db) => maxTs(db, promoterApiEventRefs, promoterApiEventRefs.updatedAt),
  },
  {
    // OPE-328 — gemba@ observations queued for an agent to post to Linear.
    // Seeded DORMANT (drizzle/0348); armed by drizzle/0452 from the first live
    // row (2026-12-21). A month without one row means the lane went dark.
    name: "gemba-observation",
    ownerOpe: "OPE-328",
    label: "gemba@ → gemba_observations queue",
    priority: "P1",
    expectedWindowHours: 720,
    lastEvidenceAt: (db) => maxTs(db, gembaObservations, gembaObservations.createdAt),
  },
  {
    // OPE-1265 — mail arriving at lists@ / lists+<promoter-slug>@ (promoter
    // mailing lists we subscribed to). DORMANT (enabled_at NULL, drizzle/0350):
    // the population is empty until the OPE-1266 pilot subscribes and the lists@
    // Email Routing rule exists. 720h is a PLACEHOLDER, not a measurement —
    // whoever arms it replaces it with the measured issue cadence.
    name: "promoter-list-arrival",
    ownerOpe: "OPE-1265",
    label: "lists@ → promoter_list_arrivals",
    priority: "P1",
    expectedWindowHours: 720,
    lastEvidenceAt: (db) => maxTs(db, promoterListArrivals, promoterListArrivals.createdAt),
  },
  {
    // OPE-1615 — the classifier retry loop RAN. Evidence is its per-attempt
    // step record (`classify-retry/attempt`), written for every retry whether it
    // recovered or not. Demand-conditional: it fires only on classifier errors,
    // ~10% of inbound and never below 5.8% in a month (OPE-1089), against
    // ~1.7 classified emails a day (OPE-1089: n=209, mean gap 14.1h) — about
    // one retried email per 6 days. 720h (30 days) puts a false alarm from a
    // quiet spell near 0.7% (Poisson, e^-5); tighten it from real rows later.
    name: "classifier-retry",
    ownerOpe: "OPE-1615",
    label: "inbound workflow classify-retry/attempt step",
    priority: "P1",
    expectedWindowHours: 720,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        workflowRunSteps,
        workflowRunSteps.recordedAt,
        eq(workflowRunSteps.stepName, "classify-retry/attempt")
      ),
  },
  {
    // OPE-1264 — the newsletter classifier RAN. Evidence is its step record,
    // written for EVERY email the inbound workflow evaluates (newsletter or
    // not), so a quiet fortnight of newsletters cannot false-fire it. 72h is
    // MEASURED: the largest gap between workflow emails in the 60 days to
    // 2026-10-02 was 50.5h (255 emails, mean gap 5.6h).
    name: "newsletter-classify",
    ownerOpe: "OPE-1264",
    label: "inbound workflow newsletter/classify step",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        workflowRunSteps,
        workflowRunSteps.recordedAt,
        eq(workflowRunSteps.stepName, "newsletter/classify")
      ),
  },
  {
    // OPE-1330 — the promoter-contacts capture step RAN. Like newsletter-classify
    // it records itself for EVERY email the inbound workflow evaluates, match or
    // not, so a quiet month of promoter mail (5 promoter senders in the 8 days
    // to 2026-10-06) cannot false-fire it. 72h is that same measured window:
    // largest gap between workflow emails in the 60 days to 2026-10-02 was 50.5h.
    name: "promoter-contact-capture",
    ownerOpe: "OPE-1330",
    label: "inbound workflow promoter-contacts/capture step",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        workflowRunSteps,
        workflowRunSteps.recordedAt,
        eq(workflowRunSteps.stepName, "promoter-contacts/capture")
      ),
  },
  {
    // OPE-1285 — a newsletter was itemized SUCCESSFULLY. Keyed on status='ok',
    // not on the step running: a model that times out every time still writes
    // a step record, and a stream of `failed` rows must not read as alive.
    // 720h is MEASURED: 12 newsletters 2026-07-10 → 10-02, mean gap 7.6 days,
    // largest 17.9 days.
    name: "newsletter-itemize",
    ownerOpe: "OPE-1285",
    label: "inbound workflow newsletter/itemize step (status ok)",
    priority: "P1",
    expectedWindowHours: 720,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        workflowRunSteps,
        workflowRunSteps.recordedAt,
        and(eq(workflowRunSteps.stepName, "newsletter/itemize"), eq(workflowRunSteps.status, "ok"))
      ),
  },
  {
    // OPE-1286 — the newsletter lane's creating step RAN for a newsletter the
    // lane owns (it records `ok` even when the issue has no unmatched item, so
    // a quiet month of fully-matched newsletters cannot false-fire it).
    // Seeded DORMANT: only one newsletter had been itemized since OPE-1285
    // shipped (2026-10-10), so there is no inter-arrival to size a window from.
    // 720h is newsletter-itemize's measured window, as a placeholder; arming
    // it from real rows is OPE-1286's follow-up.
    name: "newsletter-candidates",
    ownerOpe: "OPE-1286",
    label: "inbound workflow newsletter/candidates step (status ok)",
    priority: "P1",
    expectedWindowHours: 720,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        workflowRunSteps,
        workflowRunSteps.recordedAt,
        and(
          eq(workflowRunSteps.stepName, "newsletter/candidates"),
          eq(workflowRunSteps.status, "ok")
        )
      ),
  },
  {
    // OPE-1139 — the self-announced exhibitor lane (link an existing vendor
    // live, or stage a new one in exhibitor_proposals). Evidence: its step
    // record, written on EVERY evaluation, declines included.
    //
    // OPE-1951 — now DEMAND-CONDITIONAL, per email. Armed by OPE-1258 as "newest
    // step row within 336h", it went red on 2026-12-15 and stayed red for two
    // weeks for two different reasons that one number could not tell apart:
    //   - a quiet fortnight: no URL-path submit@ email resolved an event, so the
    //     lane had nothing to evaluate (organic silence, not a fault);
    //   - a real gap: the lane ran only on the multi-source fan-out, so every
    //     free-text body submission skipped it. Prod 11-01 → 12-29: all 4
    //     free-text emails that resolved an event (f67a2509, 2556de2e,
    //     aa2b1675, 7a971e99) have 0 lane rows; every fan-out one has >= 1.
    // A global "newest row" also lets a URL-path row hide a free-text miss.
    //
    // So the owed unit is one email: a submit-pipeline email that resolved to
    // an event (`resulting_event_id` set) owes a `self-announced-exhibitor` row
    // for THAT email. The probe returns the OLDEST owed email with none, so one
    // miss stays red; nothing owed reads healthy now. `ok-multi` is excluded:
    // a multi-event draft records one `resulting_event_id` for many events and
    // the lane deliberately skips it (provenanceAfterSubmit).
    //
    // Floor: emails before the OPE-1951 fix shipped are unlinked on purpose
    // (the four above) and must not hold it red forever. Lookback 30 days, the
    // inbound-email-event-links bound. The row is written in the same workflow
    // run, minutes after arrival, so 24h only has to outlast a stuck run.
    name: "self-announced-exhibitor",
    ownerOpe: "OPE-1139",
    label: "submit@ self-announcement → exhibitor link / proposal",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: (db) => oldestEmailOwedSelfAnnouncement(db, new Date()),
  },
  {
    // OPE-837 — proof the same-site nav crawl is still executing.
    //
    // This is the OPE-246 class in its purest form. The crawl is enrichment:
    // it fills empty fields and never fails a submission, so if it stops
    // running, every submission still succeeds, every event is still created,
    // and the only symptom is that prices and rosters quietly stop appearing —
    // which is indistinguishable from "the sites we were sent didn't have
    // them". A crawl that never runs and a crawl that runs and finds nothing
    // look identical from the outside (OPE-6 v3.8).
    //
    // ⚠️ Evidence is the `secondary-page-crawl` STEP ROW, not a filled field.
    // The step is written whenever the crawl phase executes, including when it
    // considers zero pages — so it proves EXECUTION rather than yield, which
    // is the distinction this repo has repeatedly got wrong by probing the
    // yield and reading a quiet week as a dead path.
    //
    // 576h, MEASURED — and measured against the right COHORT, which changed
    // the answer. The population that emits this evidence is not "URL
    // submissions" but "URL submissions that produced an event", because the
    // crawl phase only runs once a URL source has yielded one:
    //
    //   all URL submissions, 180d:        151 rows, mean gap 18.0h, MAX 243.2h
    //   ...that produced an event, 180d:   80 rows, mean gap 33.9h, MAX 371.4h
    //
    // Sizing the window on the first number would have put it BELOW the second
    // cohort's observed maximum, so the probe would have gone red on an
    // ordinary quiet fortnight. 576h is ~1.55x the real maximum, the same
    // headroom ratio OPE-803 used, and above every gap in 180 days.
    //
    // ⚠️ Detection is therefore slow by construction (up to 24 days). The
    // signal is slow: this path fires roughly twice a week. A tighter window
    // would cry wolf, and a probe that cries wolf gets muted, and a muted
    // probe reads as coverage while covering nothing.
    name: "submit-secondary-page-crawl",
    ownerOpe: "OPE-837",
    label: "submit@ same-site nav crawl (price / roster reach)",
    priority: "P1",
    expectedWindowHours: 576,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        workflowRunSteps,
        workflowRunSteps.recordedAt,
        eq(workflowRunSteps.stepName, "secondary-page-crawl")
      ),
  },
  {
    // OPE-803 — proof the spam triple-detector is still running.
    //
    // `intent='spam'` is the only terminal state in the inbound lane: across
    // all 19 historical rows, routed_to_workflow / workflow_instance_id /
    // parsed_url / resulting_event_id are ALL zero. A detector that stops
    // running there restores exactly that silence, and nothing downstream
    // would notice, because "no recoveries" is the normal state.
    //
    // ⚠️ Evidence is the `spam.event_triple` telemetry row, written on every
    // QUARANTINED spam row — a MISS, not a hit. That is deliberate: a
    // dry-run over the 19 historical rows scored 1 hit / 19, so a probe
    // watching for RECOVERIES would expect roughly one every 2-3 months and
    // be red almost always. Misses are the high-frequency signal, and they
    // prove the same thing: the detector executed.
    //
    // 504h, MEASURED against spam inter-arrival: 18 gaps, mean 4.3 days,
    // MAXIMUM 14.0 days, none beyond. 336h would sit exactly ON the observed
    // maximum and fire on the next slightly-longer quiet spell — the mistake
    // made on `entity-write-log-writer` a few hours earlier, where a window
    // was chosen by analogy rather than from the gap distribution.
    //
    // ⚠️ Detection is therefore slow by construction: up to 21 days. The
    // signal is slow. A window tight enough to be fast would be a window that
    // cries wolf, and a muted probe reads as coverage while covering nothing.
    name: "spam-event-triple-detector",
    ownerOpe: "OPE-803",
    label: "Spam event-triple detector (inbound quarantine)",
    priority: "P1",
    expectedWindowHours: 504,
    lastEvidenceAt: (db) =>
      maxTs(db, adminActions, adminActions.createdAt, eq(adminActions.action, "spam.event_triple")),
  },
  {
    // OPE-830 — proof the vendor write history is still recording.
    //
    // Two live "my profile won't save" reports in ten days could not be
    // settled because nothing recorded what a save did. This table is the
    // instrument built to settle the third one — and an instrument that
    // silently stops recording is worse than no instrument, because the
    // absence of rows will be read as "no saves happened".
    //
    // ⚠️ Evidence is the newest row of ANY outcome, including `rejected`.
    // Scoping it to `applied` would go red on a quiet week rather than on a
    // broken writer, and would miss the specific regression most worth
    // catching: the rejection path being dropped in a refactor of the auth
    // gate, which compiles clean and breaks no test.
    //
    // 336h, MEASURED — not the 72h this shipped with an hour earlier.
    //
    // I picked 72h by analogy with the citation probe and then checked it
    // against the actual signal, which is `enrichment_log` where
    // `source='vendor_self'` (the same events this table now records). Over
    // the last 60 days: 29 active days, **mean gap 2.0 days, MAXIMUM gap 12
    // days**, and 3 gaps exceeding 72h. A 72h window would have fired red
    // three times in two months on entirely ordinary quiet.
    //
    // That is the failure the comment I wrote for it warned about, committed
    // in the same breath — and it is the exact correction OPE-541 already had
    // to make (drizzle/0231, 72h → 336h) for `venue-decision-writer`.
    // `event-series-write-path` uses 336h for the same reason.
    //
    // ⚠️ The cost is real and accepted: a dead writer takes up to 14 days to
    // surface. A probe that cries wolf gets muted, and a muted probe reads as
    // coverage while covering nothing — strictly worse than a slow one.
    //
    // The better instrument here is a DIVERGENCE check — `enrichment_log`
    // has vendor_self rows in a window but `entity_write_log` has none —
    // which cannot false-fire on quiet at all. It does not fit the
    // `lastEvidenceAt: () => timestamp` shape of this rail; noted for whoever
    // widens that interface.
    name: "entity-write-log-writer",
    ownerOpe: "OPE-830",
    label: "Vendor self-edit write history",
    // P1 because the type admits only P0/P1 — not because a silent write log
    // is as urgent as a dead pipeline. Recorded rather than silently rounded.
    priority: "P1",
    expectedWindowHours: 336,
    lastEvidenceAt: (db) => maxTs(db, entityWriteLog, entityWriteLog.createdAt),
  },
  {
    // OPE-540 — proof that inbound submissions are still producing PROVENANCE.
    //
    // Every email-submitted event created on 2026-08-24 had zero citations,
    // and nobody noticed until an unrelated acceptance criterion happened to
    // check. Nothing watches this table: the pipeline reports success, the
    // event exists and looks complete, and the provenance row simply is not
    // written. A silent writer, which is the exact class OPE-246 exists for.
    //
    // Evidence is the newest citation row of ANY kind. Deliberately not
    // scoped to a source_type or an ingestion path: several writers feed this
    // table (the inbound pipeline, `update_event`'s citation arg, goodwill
    // flips), and a probe narrow enough to name one of them would go red on a
    // quiet week rather than on a broken writer.
    //
    // 72h, not 48: citation volume follows submission volume, which is bursty
    // — the 30-day history has legitimate 3-day gaps with no submissions at
    // all. A window that fires on ordinary quiet is a window that gets muted.
    name: "event-data-citations-writer",
    ownerOpe: "OPE-540",
    label: "Event provenance citations (inbound pipeline)",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) => maxTs(db, eventDataCitations, eventDataCitations.createdAt),
  },
  {
    // OPE-838 — proof the pipeline is still recording WHAT THE SOURCE SAID,
    // not merely that it wrote a citation row.
    //
    // ⚠️ This exists because the probe directly above it CANNOT catch this
    // regression. `event-data-citations-writer` counts a citation of any kind,
    // and a row with a null source_excerpt is still a row — so if the snapshot
    // capture silently stopped, that probe stays green and reports coverage it
    // does not have. Asking "what would this look like if it were inert?"
    // (OPE-6 v3.8) of the existing probe is what produced this one.
    //
    // Evidence is `source_content_hash IS NOT NULL`, and that column is the
    // discriminator on purpose. Measured on prod 2026-09-07 across all 1,539
    // citation rows: source_content_hash is non-null on **0**, while
    // source_title / source_fetched_at are non-null on 44 — the rows an agent
    // wrote by hand through `update_event`'s citation arg. Keying on title or
    // fetched_at would therefore let a HUMAN edit satisfy a probe that exists
    // to watch a MACHINE, which is the vacuous-green shape this probe is
    // guarding against in the first place. Only the automated writer hashes.
    //
    // 504h, MEASURED — not borrowed from the 72h probe above it, whose
    // population (citations from every writer) is an order of magnitude busier
    // than this one (inbound emails that fetched a URL and created an event).
    // Over 180 days that population has 43 active days and 42 gaps: mean 2.67
    // days, MAXIMUM **16 days** (2026-06-05 → 2026-06-21). A 336h window would
    // have fired once on entirely ordinary quiet, and 384h would sit exactly ON
    // the observed maximum — the mistake OPE-830 had to correct twice. 504h
    // clears it with headroom.
    //
    // ⚠️ Armed, not dormant: the writer ships unflagged in this same PR, so
    // there is no flag flip to wait for. With no evidence yet, OPE-243's anchor
    // falls back to `enabled_at`, which makes this a genuine FIRST-evidence
    // probe: if no url-sourced submission produces a hashed citation within 21
    // days of shipping, that is the finding.
    //
    // OPE-1926 — re-armed as OWED WORK. The 504h "newest hashed row" window
    // went red 2026-12-01 → 12-28 while the writer was fine: since the first
    // hashed row (2026-09-19), every email-created event extracted from a
    // fetched page had one (`ai` 15/15, `json-ld` 1/1). None was created after
    // 12-01. The 12-23 creation was `free-text`, which fetches no page and so
    // owes no snapshot (the writer snapshots url-sources only).
    //
    // Owed = an email whose resulting event was created within 6h after the
    // email arrived (so its pipeline created it, not a later held-photo or
    // correction repoint), extracted by a fetched-page method (`ai`/`json-ld`/`thin`),
    // which carries a citation to a WEB page (source_url http…) but no hashed
    // citation at all. BOTH conditions: free-text and photo emails can cite a
    // URL they never fetched (3 such rows on prod since 09-19), and the
    // multi-source pipeline labels poster/body-only creations `ai`. That is the writer's own condition:
    // it snapshots url-sources only, so a poster- or body-only creation (cited
    // `email://…`) owes nothing, even though the multi-source pipeline labels
    // it `ai` (review of #2037). The snapshot lands with the creation, so 6h is
    // pure grace. Blind spots, stated: a path that writes no citations at all
    // (the single-URL submit outside the fan-out) is not seen; an empty page
    // text or a timed-out best-effort citation step DOES read as owed, which
    // is the alarm wanted. Bounded to 30 days, as inbound-email-event-links.
    name: "citation-source-snapshot",
    ownerOpe: "OPE-838",
    label: "Citation source snapshot (title/excerpt/hash from the fetch)",
    priority: "P1",
    expectedWindowHours: 6,
    lastEvidenceAt: async (db) => {
      const since = new Date(Date.now() - CITATION_SNAPSHOT_LOOKBACK_DAYS * 24 * MS_PER_HOUR);
      // OPE-1926 round 3 — both subqueries see ONLY the pipeline writer's own
      // url-source rows (pipeline-citations.ts: createdBy null, sourceType from
      // sourceTypeFor → official_website | other), written within 6h of the
      // event's creation (the writer runs right after it). Without this, a later hand-written MCP/operator http
      // citation (createdBy set) on a poster-only `ai` creation read as a missed
      // snapshot (false P1 red), and a hand-supplied hash could mask a real miss
      // (false green). The time bound also keeps out the two other null-creator
      // writers of the same shape (feeds/provenance.ts, goodwill/flip-event-field.ts),
      // which write later, not at creation.
      const pipelineRow = sql`${eventDataCitations.createdBy} IS NULL AND ${eventDataCitations.sourceType} IN (${sql.join(
        SNAPSHOT_PIPELINE_SOURCE_TYPES.map((t) => sql`${t}`),
        sql`, `
      )}) AND ${eventDataCitations.createdAt} <= ${events.createdAt} + ${SNAPSHOT_CREATED_WITHIN_SECONDS}`;
      const [owed] = await db
        .select({ t: events.createdAt })
        .from(inboundEmails)
        .innerJoin(events, eq(events.id, inboundEmails.resultingEventId))
        .where(
          and(
            sql`${events.createdAt} >= ${inboundEmails.receivedAt}`,
            sql`${events.createdAt} <= ${inboundEmails.receivedAt} + ${SNAPSHOT_CREATED_WITHIN_SECONDS}`,
            gte(events.createdAt, since),
            inArray(inboundEmails.extractionMethod, [...SNAPSHOT_EXTRACTION_METHODS]),
            sql`EXISTS (SELECT 1 FROM ${eventDataCitations} WHERE ${eventDataCitations.eventId} = ${events.id} AND ${pipelineRow} AND ${eventDataCitations.sourceUrl} LIKE 'http%')`,
            sql`NOT EXISTS (SELECT 1 FROM ${eventDataCitations} WHERE ${eventDataCitations.eventId} = ${events.id} AND ${pipelineRow} AND ${eventDataCitations.sourceContentHash} IS NOT NULL)`
          )
        )
        .orderBy(events.createdAt)
        .limit(1);
      return owed ? owed.t : new Date();
    },
  },
  {
    // OPE-1693 step 3 — the hourly capture of a dated PDF behind each
    // official_website citation (mcp-server/src/citations/evidence-capture.ts).
    // Two ways to be red, both judged only on post-ship rows (earlier rows are
    // a backlog the capture drains in spare slots):
    //  1. OWED: the oldest active citation still without a PDF and not given up
    //     on. None owed reads healthy, so a quiet week cannot false-fire. 7 days:
    //     the capture takes ≤20 a day newest-first, so a 100-citation burst
    //     drains in five days.
    //  2. ALL FAILING: in the last 7 days, CITATION_EVIDENCE_FAILING_MIN or more
    //     pairs were attempted and NONE was captured (e.g. the browser token is
    //     gone). Without this, failures that exhaust their retries stop being
    //     owed and the probe would sit green while nothing is stored.
    name: "citation-evidence-pdf",
    ownerOpe: "OPE-1693",
    label: "Citation evidence PDF (hourly organizer-page capture)",
    priority: "P1",
    expectedWindowHours: 168,
    lastEvidenceAt: async (db) => {
      const now = new Date();
      const lookback = new Date(now.getTime() - CITATION_EVIDENCE_LOOKBACK_DAYS * 24 * MS_PER_HOUR);
      const since =
        lookback > CITATION_EVIDENCE_SHIPPED_AT ? lookback : CITATION_EVIDENCE_SHIPPED_AT;
      const official = and(
        eq(eventDataCitations.sourceType, "official_website"),
        gte(eventDataCitations.createdAt, since)
      );
      const weekAgo = new Date(now.getTime() - 7 * 24 * MS_PER_HOUR);
      const [recent] = await db
        .select({
          attempted: sql<number>`count(DISTINCT ${eventDataCitations.eventId} || '|' || ${eventDataCitations.sourceUrl})`,
          captured: sql<number>`count(DISTINCT CASE WHEN ${eventDataCitations.evidencePdfKey} IS NOT NULL THEN ${eventDataCitations.eventId} || '|' || ${eventDataCitations.sourceUrl} END)`,
        })
        .from(eventDataCitations)
        .where(and(official, gte(eventDataCitations.evidenceAttemptedAt, weekAgo)));
      if (
        Number(recent?.attempted ?? 0) >= CITATION_EVIDENCE_FAILING_MIN &&
        Number(recent?.captured ?? 0) === 0
      ) {
        // Every recent attempt failed: report silence one hour past the window.
        return new Date(now.getTime() - (168 + 1) * MS_PER_HOUR);
      }
      const [owed] = await db
        .select({ t: eventDataCitations.createdAt })
        .from(eventDataCitations)
        .where(
          and(
            official,
            isNull(eventDataCitations.evidencePdfKey),
            lt(eventDataCitations.evidenceAttempts, CITATION_EVIDENCE_MAX_ATTEMPTS),
            eq(eventDataCitations.state, "active")
          )
        )
        .orderBy(eventDataCitations.createdAt)
        .limit(1);
      return owed ? owed.t : now;
    },
  },
  {
    // OPE-547 — proof the daily OCCURRED sweep is executing.
    //
    // This cron had no probe, and that is precisely how its defect survived:
    // Pass 3 keyed on `lifecycle_status = 'OCCURRED'`, so 123 past TENTATIVE
    // events were never evaluated, and nothing anywhere said so. The sweep
    // reported success every night while a whole population went unseen.
    //
    // Watching the RUN, not the yield. The yield is not probeable: Pass 1
    // transitions nothing on a day when no event ends, and Pass 3's enqueue
    // count correctly falls to zero once the backlog drains — so a probe on
    // either would go red on a quiet week rather than on a dead cron, the
    // false-fire OPE-541 had to be corrected for. The sweep therefore stamps
    // agent_heartbeats on EVERY run and this watches the stamp.
    //
    // 48h: the sweep is daily, so one missed run is within tolerance and two
    // consecutive misses are not.
    name: "occurred-transition-sweep",
    ownerOpe: "OPE-547",
    label: "Daily OCCURRED transition + roster sweep (MCP cron)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:occurred-sweep")
      ),
  },
  {
    // OPE-1586 — the daily TENTATIVE → SCHEDULED auto-promotion rule.
    //
    // Watches the run STAMP, not promotions: a quiet week legitimately
    // promotes nothing (every page held, or no ready rows), so a yield probe
    // would go red on a healthy rule. The rule stamps on every run, including
    // a run that promoted zero. 48h: daily, one miss tolerated.
    name: "tentative-autopromote",
    ownerOpe: "OPE-1586",
    label: "Daily TENTATIVE → SCHEDULED auto-promotion (MCP cron)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:tentative-autopromote")
      ),
  },
  {
    // OPE-1596 — the nightly elapsed-PENDING expiry. Watches the run stamp,
    // not yield: once the backlog is cleared most nights expire zero rows.
    // The rule stamps on every run. 48h: daily, one miss tolerated.
    name: "elapsed-pending-expiry",
    ownerOpe: "OPE-1596",
    label: "Nightly expiry of elapsed PENDING submissions (MCP cron)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:elapsed-pending-expiry")
      ),
  },
  {
    // OPE-1615 item 6 — the daily classifier error/retry rollup. Watches the
    // run stamp, not yield: most days no email needs a retry. 48h: daily, one
    // miss tolerated.
    name: "classifier-rollup",
    ownerOpe: "OPE-1615",
    label: "Daily classifier error/retry rollup (MCP cron)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:classifier-rollup")
      ),
  },
  {
    // OPE-588 — proof the GSC sweep's FILLER tiers still select work.
    //
    // Tiers 1, 2, 2c and REL5 were unreachable for two months and nothing said
    // so: `fillerBudget = max(0, batchSize - guaranteed.size)` with a 50-URL
    // guaranteed set and a cron that passes batchSize=8 is zero, always. A tier
    // that selects nothing is indistinguishable from a tier with nothing to
    // select, which is exactly the OPE-246 class.
    //
    // ⚠️ This watches a YIELD, which OPE-547 warns against — a yield probe goes
    // red on a quiet week rather than on a dead path. It is the right shape
    // HERE because zero filler is never a quiet week: `fillerBudget` is derived
    // from constants, so zero means the arithmetic regressed, and tier 2c
    // (never-inspected URLs) cannot run dry while ~2,200 sitemap URLs rotate a
    // few per type per night. If it ever does fire on a genuinely empty filler,
    // that means the corpus is fully inspected — which has never been true and
    // would itself be worth knowing.
    //
    // 48h: the sweep is daily, so one missed run is tolerable and two are not.
    name: "gsc-sweep-filler-tiers",
    ownerOpe: "OPE-588",
    label: "GSC sweep filler tiers (Tier 1/2/2c/REL5) selecting work",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:gsc-sweep-filler")
      ),
  },
  {
    // OPE-348 — proof the agent-silence watchdog is ITSELF executing.
    //
    // The watchdog's normal output is silence, so "no alert" is indistinguishable
    // from "the watchdog is dead" — which is the same shape as the outage it
    // exists to catch, one level up. It therefore stamps a run row on EVERY run
    // (kind='watchdog'), and this probe watches that stamp.
    //
    // Deliberately NOT watching kind='agent' rows: those going stale is the
    // condition the watchdog reports, not a defect in the watchdog.
    name: "agent-silence-watchdog",
    ownerOpe: "OPE-348",
    label: "Agent-silence watchdog (Cloudflare cron)",
    priority: "P1",
    expectedWindowHours: 48,
    //
    // OPE-1637 — keyed on the watchdog's OWN code. This read `kind='watchdog'`,
    // which every cron stamp shares (`watchdog:occurred-sweep` daily,
    // `watchdog:host-silence` hourly), so any of them kept this probe green
    // while the agent-silence watchdog itself was dead.
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:agent-silence")
      ),
  },
  {
    // OPE-1637 — proof the hourly host-silence watch is itself running. It
    // stamps `watchdog:host-silence` on every run, including dormant ones (no
    // host stamp yet), so a dead hourly cron goes red here even before the
    // wrapper's token exists. 3h = two missed hourly runs plus slack.
    name: "host-silence-watch",
    ownerOpe: "OPE-1637",
    label: "Hourly Battleship host-silence watch (MCP cron)",
    priority: "P1",
    expectedWindowHours: 3,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:host-silence")
      ),
  },
  {
    // OPE-1655 — proof the hourly deploy-lag watch is itself running. It stamps
    // `watchdog:deploy-lag` on every run, whatever the verdict (ok, lagging, or
    // unknown when GitHub would not answer), so a dead hourly cron goes red here
    // and the alarm that catches a frozen deploy cannot itself die quietly.
    // 3h = two missed hourly runs plus slack.
    name: "deploy-lag-watch",
    ownerOpe: "OPE-1655",
    label: "Hourly production-behind-main watch (MCP cron)",
    priority: "P1",
    expectedWindowHours: 3,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:deploy-lag")
      ),
  },
  {
    // OPE-532 — proof the held-submission queue is still being MEASURED.
    //
    // This probe exists because of what this ticket found: three separate
    // detectors watched ten submissions be lost on 2026-08-23 and none of them
    // said anything, each for its own reason. Adding a fourth counter without
    // asking "and what tells us THIS one stopped?" would repeat the mistake at
    // one level up.
    //
    // Evidence is a snapshot ROW for this queue name — the measurement running
    // — deliberately NOT the depth. Depth going to zero is the good outcome
    // (the queue drained); depth staying flat is what the queue's own
    // freeze-alert is for. Only the presence of the row distinguishes "nothing
    // is held" from "nobody is looking".
    //
    // 48h against a daily snapshot: one missed run is a blip, two is a pattern.
    name: "inbound-held-submissions-snapshot",
    ownerOpe: "OPE-532",
    label: "Held-submission queue snapshot",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        queueDrainSnapshots,
        queueDrainSnapshots.createdAt,
        eq(queueDrainSnapshots.queueName, "inbound_held_submissions")
      ),
  },
  {
    // OPE-1117 — the possible-duplicate review queue is still being measured.
    //
    // Same shape and same reasoning as the held-submission probe above: the
    // evidence is the daily snapshot ROW for this queue, not its depth. Depth
    // reaching zero is the queue working; a missing row is the scan that feeds
    // both the tile and the deadline red having stopped — which, for a
    // detector whose whole defect was going unread, is the one silence worth
    // paging on. Written by the same daily stale-red scan as its sibling, so
    // the same 48h window.
    name: "duplicate-flags-snapshot",
    ownerOpe: "OPE-1117",
    label: "Duplicate-flag queue snapshot",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        queueDrainSnapshots,
        queueDrainSnapshots.createdAt,
        eq(queueDrainSnapshots.queueName, "duplicate_flags")
      ),
  },
  {
    // OPE-345 (A6 freshness) — the summable GSC feed. A gap here means the
    // daily ingest stopped, which would otherwise leave every property-level
    // number quietly frozen at a still-plausible value.
    name: "gsc-daily-totals",
    ownerOpe: "OPE-345",
    label: "GSC property daily totals",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) => maxTs(db, gscDailyTotals, gscDailyTotals.updatedAt),
  },
  {
    // OPE-456 — proof the derived-milestone generator is EXECUTING.
    //
    // Evidence is the info row the route logs on every successful run, not a
    // `gsc_milestone_emails` row: a crossing lands every few days at best and
    // never while traffic is flat, so probing the yield would fire on a quiet
    // month and stay green on a cron that had stopped. Level `info` only — the
    // failure path logs under the same source at level `error`, and a run that
    // throws every day is not a healthy one.
    //
    // 48h for a daily cron: one missed run is a blip, two is a fault.
    name: "gsc-milestone-derivation",
    ownerOpe: "OPE-456",
    label: "GSC click-milestone derivation (daily, after the GSC sync)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        errorLogs,
        errorLogs.timestamp,
        and(
          eq(errorLogs.source, "app/api/admin/analytics/gsc-milestones/derive"),
          eq(errorLogs.level, "info")
        )
      ),
  },
  {
    // OPE-363 — proof the synthetic funnel canary is still RUNNING.
    //
    // The CI job going red says "the canary ran and failed". Nothing says "the
    // canary stopped running" — a deleted schedule, an expired token or a
    // disabled workflow all look identical to a healthy green week. That is the
    // exact shape of the 2026-08-05→09 outage, where every dead-man check ran on
    // the thing it was watching.
    //
    // Watches kind='canary' explicitly, NOT the whole table: the agent-silence
    // probe above filters kind='watchdog', and agent rows are kind='agent'. One
    // table, three independent liveness questions, each pinned to its own kind.
    //
    // 48h against a daily schedule — one missed run is a blip (a runner outage,
    // a rate limit), two is a pattern.
    name: "funnel-canary",
    ownerOpe: "OPE-363",
    label: "Synthetic funnel canary (register/claim/submit, mobile)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "canary:funnel")
      ),
  },
  {
    // OPE-637 — proof the verification-threshold tuner is EXECUTING.
    //
    // Watches the info-level `error_logs` row the endpoint writes on EVERY run,
    // not `tunable_thresholds.updated_at`. That distinction is the whole point:
    // the tuner only WRITES when the tuned value actually moves, so a correctly-stable
    // threshold and a dead cron produce byte-identical evidence in the config
    // table. Probing the yield would go red on a healthy week and green on a
    // job that stopped running — exactly backwards.
    //
    // This ticket exists because OPE-177 scope 3 shipped without three of its
    // four constraints and nothing noticed for sixteen days, so a probe on the
    // replacement is not optional.
    //
    // 48h for a daily cron: one missed run is a blip, two is a fault.
    name: "verification-threshold-tuner",
    ownerOpe: "OPE-637",
    label: "Verification staleness threshold self-tune",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        errorLogs,
        errorLogs.timestamp,
        eq(errorLogs.source, "app/api/admin/thresholds/tune-verification")
      ),
  },
  {
    name: "photo-intake",
    ownerOpe: "OPE-202",
    label: "Photo-intake lane",
    priority: "P1",
    expectedWindowHours: 30 * 24,
    lastEvidenceAt: (db) =>
      maxTs(db, inboundEmails, inboundEmails.receivedAt, eq(inboundEmails.intent, "photo_intake")),
  },
  {
    // OPE-1341 — the snap capture page (/admin/snap) writes `routing_source=
    // 'snap-app'` inbound rows and starts the photo-intake Workflow for each.
    // Evidence is DEMAND-CONDITIONAL (OPE-325): snaps happen only when John is at
    // a fair, so "no snap lately" is healthy. What must never happen is a snap
    // that sits in received/processing — stored, but never run through the lane
    // (a failed workflow create the sweep did not recover, or a handler fault).
    // 6h is several stale-sweep cycles past the Workflow's own 120 s budget.
    name: "snap-intake",
    ownerOpe: "OPE-1341",
    label: "Snap capture page → photo-intake lane",
    priority: "P1",
    expectedWindowHours: 6,
    lastEvidenceAt: async (db) =>
      demandConditionalEvidence(
        await maxTs(
          db,
          inboundEmails,
          inboundEmails.receivedAt,
          eq(inboundEmails.routingSource, "snap-app")
        ),
        await maxTs(
          db,
          inboundEmails,
          inboundEmails.receivedAt,
          and(
            eq(inboundEmails.routingSource, "snap-app"),
            notInArray(inboundEmails.status, ["received", "processing"])
          )
        ),
        new Date()
      ),
  },
  {
    // OPE-1057 rework — proof the inbound Workflow's B2 free-text branch RECORDS
    // each run. Inbound 01ad5525 (2026-10-14) reached `submit/free-text-extract`,
    // the extract route timed out, and the branch's bare `catch {}` wrote
    // nothing — so a review read "0 runs ever" off a branch that had run. The
    // branch now writes one `workflow_run_steps` row per run (ok / failed /
    // skipped), and this probe watches that the row keeps coming.
    //
    // DEMAND-CONDITIONAL (OPE-325): ~1 qualifying email a fortnight, so "no row
    // lately" is ordinary quiet. Demand is an email the classifier called
    // `free_text`, with no parsed URL and no attachment, routed to the submit
    // pipeline — every such run reaches the branch (a free_text body never fans
    // out, and with no attachment there is no OCR fan-out). Only demand AFTER
    // `enabled_at` counts, so the pre-ship specimen cannot redden it on arming.
    // The row is written seconds after the run starts; 24h outlasts a slow
    // Workflow queue and the digest cycle.
    //
    // ⚠️ SHIPS DORMANT (`enabled_at` NULL, drizzle/0363): the MCP Worker that
    // writes the row deploys separately from the app that reads it. Arm it once
    // the MCP deploy carrying the writer is live.
    name: "free-text-extract-record",
    ownerOpe: "OPE-1057",
    label: "Inbound B2 free-text extraction → workflow_run_steps record",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: async (db) => {
      const armed = await db
        .select({ enabledAt: heartbeatProbes.enabledAt })
        .from(heartbeatProbes)
        .where(eq(heartbeatProbes.probeName, "free-text-extract-record"))
        .limit(1);
      const since = armed[0]?.enabledAt ?? null;
      if (!since) return null; // dormant — the evaluator ignores it anyway
      return demandConditionalEvidence(
        await maxTs(
          db,
          inboundEmails,
          inboundEmails.receivedAt,
          and(
            eq(inboundEmails.classifiedSubIntent, "free_text"),
            isNull(inboundEmails.parsedUrl),
            eq(inboundEmails.attachmentCount, 0),
            eq(inboundEmails.routedToWorkflow, "submit-pipeline"),
            gte(inboundEmails.receivedAt, since)
          )
        ),
        await maxTs(
          db,
          workflowRunSteps,
          workflowRunSteps.recordedAt,
          eq(workflowRunSteps.stepName, "submit/free-text-extract")
        ),
        new Date()
      );
    },
  },
  {
    // OPE-1505 — proof the no-URL submit branch RECORDS its text match. The
    // matcher (mcp-server/src/inbound/text-event-match.ts) runs on every no-URL
    // submission, before and independent of the AI extraction — on 01ad5525 the
    // extraction timed out and no match was ever attempted — and writes one
    // `submit/text-match` row per run whatever the outcome (matched / ambiguous
    // / below-threshold / no-candidate / no-query, in `detail`). So "it never
    // matches" is countable from those rows, and THIS probe catches the row
    // disappearing, which would make that count read 0 for the wrong reason.
    //
    // DEMAND-CONDITIONAL on exactly the free-text-extract-record demand: every
    // such email enters the same branch, and the text match runs first in it.
    //
    // ⚠️ SHIPS DORMANT (`enabled_at` NULL, drizzle/0384) for the same reason as
    // its sibling: the writer is in the separately deployed MCP Worker.
    name: "text-match-record",
    ownerOpe: "OPE-1505",
    label: "Inbound no-URL submission → text-match record",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: async (db) => {
      const armed = await db
        .select({ enabledAt: heartbeatProbes.enabledAt })
        .from(heartbeatProbes)
        .where(eq(heartbeatProbes.probeName, "text-match-record"))
        .limit(1);
      const since = armed[0]?.enabledAt ?? null;
      if (!since) return null; // dormant — the evaluator ignores it anyway
      return demandConditionalEvidence(
        await maxTs(
          db,
          inboundEmails,
          inboundEmails.receivedAt,
          and(
            eq(inboundEmails.classifiedSubIntent, "free_text"),
            isNull(inboundEmails.parsedUrl),
            eq(inboundEmails.attachmentCount, 0),
            eq(inboundEmails.routedToWorkflow, "submit-pipeline"),
            gte(inboundEmails.receivedAt, since)
          )
        ),
        await maxTs(
          db,
          workflowRunSteps,
          workflowRunSteps.recordedAt,
          eq(workflowRunSteps.stepName, "submit/text-match")
        ),
        new Date()
      );
    },
  },
  {
    // OPE-1506 — proof that auto-apply APPLIES. A trusted sender's or verified
    // organizer's unambiguous match with an empty, allowed field writes it in
    // the same step and records `dedup.enrich_applied`. The OPE-1152 shape this
    // guards against: a writer that ran on every match and applied ONE row in
    // its lifetime, while every match row looked healthy.
    //
    // DEMAND-CONDITIONAL: demand is a staged enrich row (`dedup.enrich_proposed`
    // / `dedup.enrich_nothing_staged`) whose payload records a qualifying
    // sender (`autoApply.basis` set) AND at least one eligible field. Such a
    // match owes an applied row within seconds; 24h outlasts a slow queue.
    // A field filled meanwhile is a legitimate non-apply, so a single miss
    // reads red until the next qualifying match applies — that is the intent.
    //
    // Armed by OPE-1529 (drizzle/0400) with zero qualifying matches so far, so
    // the writer's first real match is checked. The writer stamps the applied
    // row and the demand row with ONE timestamp: the applied row is written
    // first, and a demand row a second later would read as silent here.
    name: "enrich-auto-apply",
    ownerOpe: "OPE-1506",
    label: "Enrich-on-match auto-apply (trusted/verified senders) → dedup.enrich_applied",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: async (db) => {
      const armed = await db
        .select({ enabledAt: heartbeatProbes.enabledAt })
        .from(heartbeatProbes)
        .where(eq(heartbeatProbes.probeName, "enrich-auto-apply"))
        .limit(1);
      const since = armed[0]?.enabledAt ?? null;
      if (!since) return null; // dormant — the evaluator ignores it anyway
      return demandConditionalEvidence(
        await maxTs(
          db,
          adminActions,
          adminActions.createdAt,
          and(
            inArray(adminActions.action, ["dedup.enrich_proposed", "dedup.enrich_nothing_staged"]),
            sql`json_extract(${adminActions.payloadJson}, '$.autoApply.basis') IS NOT NULL`,
            sql`json_array_length(json_extract(${adminActions.payloadJson}, '$.autoApply.eligible')) > 0`,
            gte(adminActions.createdAt, since)
          )
        ),
        await maxTs(
          db,
          adminActions,
          adminActions.createdAt,
          eq(adminActions.action, "dedup.enrich_applied")
        ),
        new Date()
      );
    },
  },
  {
    // OPE-1510 — proof the contact-mail lane still opens its obligations. A
    // known contact's ack is withheld by the same step that writes this row, so
    // a lane that stopped running would mean contacts back on generic acks, or
    // silence, with nothing else to say so.
    name: "contact-lane",
    ownerOpe: "OPE-1510",
    label: "Contact-mail lane → contact obligation opened",
    priority: "P1",
    expectedWindowHours: 720,
    lastEvidenceAt: async (db) =>
      maxTs(
        db,
        supportObligations,
        supportObligations.openedAt,
        eq(supportObligations.kind, "contact")
      ),
  },
  {
    // OPE-1921 — proof the out-of-region vendor lane still runs. Its evidence
    // is the `stubbed` ledger row it writes whenever it withholds the generic
    // vendor ack (draft queued, or location unclear). Low traffic, so a long
    // window; dormant until John's go-live sets enabled_at.
    name: "out-of-region-vendor",
    ownerOpe: "OPE-1921",
    label: "Out-of-region vendor → ack held, draft or obligation queued",
    priority: "P1",
    expectedWindowHours: 1440,
    lastEvidenceAt: async (db) =>
      maxTs(
        db,
        emailSendLedger,
        emailSendLedger.sentAt,
        and(
          eq(emailSendLedger.status, "stubbed"),
          or(
            sql`${emailSendLedger.error} LIKE 'suppressed: out-of-region vendor%'`,
            sql`${emailSendLedger.error} LIKE 'suppressed: vendor location unclear%'`
          )
        )
      ),
  },
  {
    // OPE-1683 — a sent operator draft answers its recipient's contact
    // obligation. The email-jobs consumer closes it on the confirmed send, so
    // after arming NO sent `operator:outbound` row should sit next to an OPEN
    // contact obligation from the same address that opened before the send.
    // Demand = the oldest such send (only closing the obligation discharges
    // it); 2h is ample for a close that runs in the same consumer pass.
    name: "operator-draft-closes-obligation",
    ownerOpe: "OPE-1683",
    label: "sent operator draft → contact obligation closed",
    priority: "P1",
    expectedWindowHours: 2,
    lastEvidenceAt: async (db) => {
      const [r] = await db
        .select({ t: sql<number | null>`min(${emailSendLedger.sentAt})` })
        .from(emailSendLedger)
        .innerJoin(
          supportObligations,
          and(
            sql`lower(${supportObligations.fromAddress}) = lower(${emailSendLedger.recipient})`,
            eq(supportObligations.kind, "contact"),
            eq(supportObligations.status, "open"),
            sql`${supportObligations.openedAt} <= ${emailSendLedger.sentAt}`
          )
        )
        .where(
          and(
            eq(emailSendLedger.source, "operator:outbound"),
            eq(emailSendLedger.status, "sent"),
            sql`${emailSendLedger.sentAt} > coalesce((select ${heartbeatProbes.enabledAt} from ${heartbeatProbes} where ${heartbeatProbes.probeName} = 'operator-draft-closes-obligation'), 4102444800)`
          )
        );
      const demand = r?.t != null ? new Date(Number(r.t) * 1000) : null;
      return demandConditionalEvidence(demand, null, new Date());
    },
  },
  {
    // OPE-403 — proof the lane still RECORDS what it stored.
    //
    // The probe directly above watches `intent='photo_intake'` arrivals, and it
    // stayed green through the 2026-08-15 loss: five emails arrived, were acked
    // as matched, and stored nothing. Arrivals were never the problem.
    //
    // The reconciliation in `photo-intake-reconcile.ts` catches the WRONG
    // outcome (`photos_stored = 0`). This probe catches the case that
    // reconciliation is blind to: the write disappearing entirely. If a refactor
    // drops the `photosStored` update, no row is ever 0, the reconciliation sees
    // a clean table and reports healthy — which is precisely the shape of the
    // original defect, one level up. Liveness and reconciliation are not
    // redundant here; each is the other's blind spot.
    //
    // NOT gated: the count is written whenever a photo email with attachments is
    // processed, regardless of PHOTO_VISION_ENABLED. A 0 written while the gate
    // is off is evidence the lane is working as designed, not evidence of a gap.
    name: "photo-intake-storage-record",
    ownerOpe: "OPE-403",
    label: "Photo-intake storage accounting",
    priority: "P1",
    // Matches the sibling probe: this lane is seasonal and genuinely quiet for
    // weeks at a time, so a tighter window would page for winter, not for a bug.
    expectedWindowHours: 30 * 24,
    lastEvidenceAt: (db) =>
      maxTs(db, inboundEmails, inboundEmails.receivedAt, isNotNull(inboundEmails.photosStored)),
  },
  {
    name: "ocr-attachment",
    ownerOpe: "OPE-68",
    label: "Attachment OCR/extract",
    priority: "P1",
    expectedWindowHours: 21 * 24,
    lastEvidenceAt: (db) =>
      maxTs(db, inboundEmails, inboundEmails.receivedAt, isNotNull(inboundEmails.attachmentRefs)),
  },
  {
    name: "email-send",
    ownerOpe: "OPE-151",
    label: "Outbound email (send ledger)",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) =>
      maxTs(db, emailSendLedger, emailSendLedger.sentAt, eq(emailSendLedger.status, "sent")),
  },
  {
    // OPE-177 — proof the Email Sending event subscription is still publishing.
    //
    // Distinct from the `email-send` probe directly above, which watches that we
    // still SEND. That one stayed green for the entire failure this ticket is
    // about: three verification emails went out, all recorded 'sent', and none
    // arrived. Sending was never the problem — knowing what happened next was.
    //
    // A dead subscription is invisible by construction: no events arrive, no
    // error is raised, and every ledger row simply keeps reading 'sent' with a
    // NULL delivery_status. That is indistinguishable from "our mail is fine"
    // unless something watches for the silence.
    //
    // 72h window: at ~15 sends/day every day produces delivered events, so three
    // silent days is a fault, not a quiet weekend. Seeded dormant (enabled_at
    // NULL in drizzle/0193) because a probe enabled ahead of its producer just
    // teaches the operator to ignore reds.
    //
    // ENABLED 2026-08-23, once the producer was proven rather than assumed. The
    // subscription was created 08-17 00:57:28Z and the first event did not
    // arrive until 06:01:37Z — a ~5h gap on Cloudflare's side that read exactly
    // like a dead subscription while it lasted, and briefly got recorded as one.
    // Do not treat a few silent hours after creating a subscription as evidence
    // of anything.
    //
    // The window is now measured, not estimated: 91 events over the first seven
    // days, 6-32 per day, with no zero days. 72h holds.
    name: "email-delivery-events",
    ownerOpe: "OPE-177",
    label: "Email delivery events (CF subscription)",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) => maxTs(db, emailDeliveryEvents, emailDeliveryEvents.receivedAt),
  },
  {
    // OPE-1530 — evidence is EITHER intent the submit pipeline runs on.
    //
    // `submit` is only the submit@ ADDRESS-FALLBACK intent (classifier below
    // threshold or errored — `routeIntents`, mcp-server/src/email-handler.ts);
    // a confident classifier stores `new_event`, and both dispatch to the same
    // submit pipeline (workflows/inbound-email.ts). Keyed on `submit` alone,
    // the probe watched the low-confidence slice of the lane: its last row was
    // 2026-10-05 15:01Z, and the probe sat red ~22 days while `new_event`
    // submissions kept arriving (11 in the 30 days to 10-27, last 10-26).
    //
    // 21d window, re-measured 2026-10-27 on BOTH intents: 169 inter-arrival
    // gaps since 2026-05-18, worst 197h (07-01 → 07-10), then 195h and 169h,
    // p90 78h. 504h ≈ 2.6x the worst real gap — kept, not widened.
    name: "inbound-submit",
    ownerOpe: "OPE-174",
    label: "Inbound event submissions",
    priority: "P1",
    expectedWindowHours: 21 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        inboundEmails,
        inboundEmails.receivedAt,
        inArray(inboundEmails.intent, ["submit", "new_event"])
      ),
  },
  {
    // OPE-944 — proof the original-sender forward analysis is still executing.
    //
    // The path this guards is the OPE-246 class at its sharpest. Forward
    // analysis is PURE ENRICHMENT: it records who really wrote a forwarded
    // message and never fails a submission. If `analyzeForward` starts throwing
    // — a DoH outage, a postal-mime upgrade, a bad deploy — the handler's
    // fail-soft catch logs a warn and ingestion continues perfectly. Every
    // email still lands, every event is still created, and the only symptom is
    // that `original_sender_auth` quietly goes NULL on new rows. Nothing else
    // in the system would ever mention it.
    //
    // ⚠️ EVIDENCE IS THE COLUMN BEING WRITTEN, NOT AN .EML BEING RECOVERED —
    // probe the RUN, never the yield (this file's own rule, OPE-488).
    //
    // Probing "a forwarded message was recovered" would be the yield, and it
    // would be wrong in the expensive direction: that depends on a human
    // choosing Gmail's "Forward as attachment", which had happened ZERO times
    // in the whole archive as of 2026-09-11. Such a probe would fire forever,
    // get muted, and cover nothing. `analyzeForward` by contrast runs on EVERY
    // inbound email and stamps a verdict on every row — including the
    // overwhelmingly common `not_forwarded` — so a NULL on fresh mail is
    // unambiguous evidence the path died.
    //
    // 72h, MEASURED on 195 rows over 22 days (2026-08-21 → 09-11): median
    // inter-arrival gap 0.03h, p90 9.3h, p99 17.5h, WORST OBSERVED 18.0h. So
    // 72h is 4x the worst real gap — loose enough that a quiet weekend cannot
    // cry wolf, tight enough that a dead path reaches the OPE-75 digest within
    // three days. Not an analogy: a window chosen by analogy is what produced
    // the wrong 72h figure on OPE-830, where the real max gap was 12 days.
    //
    // Ships ARMED (`enabled_at` set in drizzle/0281), not dormant. The dormant
    // cases are a flag-gated path or an unmeasurable window; this is neither —
    // OPE-944 is live on every inbound email and the window is measured above.
    // Pre-OPE-944 rows are NULL, so the first evidence is the first mail to
    // arrive after the deploy, which the measurement says is inside 18h.
    name: "inbound-forward-analysis",
    ownerOpe: "OPE-944",
    label: "Inbound original-sender forward analysis (verdict writer)",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        inboundEmails,
        inboundEmails.receivedAt,
        isNotNull(inboundEmails.originalSenderAuth)
      ),
  },
  {
    // OPE-463 — proof the inbound → event link is still being written.
    //
    // `inbound_email_events` shipped in #1187 and sat EMPTY for 17 days (0 rows
    // against 36 event-creating emails) because no writer existed: the table
    // was "shipped" and nothing noticed it never filled. submitEvent now writes
    // one row per created event. This probe is the thing that would have
    // caught the original gap.
    //
    // OPE-1927 — armed as OWED WORK, not "newest link row". The old evidence
    // (max link created_at, 21d window) read a quiet stretch as a dead writer:
    // it went red 2026-12-01 → 12-23 while the writer was fine. No email
    // created an event in those 22 days. The 12 Ethereal Markets events the
    // audit credited to a 12-15 email were feed imports from 12-14.
    //
    // Owed = an email whose resulting event was created within 6h AFTER the
    // email arrived (so the pipeline created it; a match to an older event
    // links nothing, and a held photo or correction later pointed at a newer
    // event is not a creation), and NO email has a link to that event. "No
    // email", not "this email": a re-send that matched the event its twin just
    // created and linked owes nothing (prod 2026-10-04, review of #2036).
    // submitEvent writes the link a second after the event, so 6h is pure
    // grace. Anchors on the OLDEST owed creation, so one missed link cannot
    // hide behind a later good one. Blind spot, as before: a fan-out records
    // one `resulting_event_id`, so a missed link on its OTHER events is not
    // seen.
    // Bounded to 30 days: rows from before the writer existed (#1187) are
    // unlinked on purpose and must not hold the probe red forever.
    name: "inbound-email-event-links",
    ownerOpe: "OPE-463",
    label: "Inbound email → created-event link (inbound_email_events writer)",
    priority: "P1",
    expectedWindowHours: 6,
    lastEvidenceAt: async (db) => {
      const since = new Date(Date.now() - INBOUND_EVENT_LINK_LOOKBACK_DAYS * 24 * MS_PER_HOUR);
      const [owed] = await db
        .select({ t: events.createdAt })
        .from(inboundEmails)
        .innerJoin(events, eq(events.id, inboundEmails.resultingEventId))
        .where(
          and(
            sql`${events.createdAt} >= ${inboundEmails.receivedAt}`,
            sql`${events.createdAt} <= ${inboundEmails.receivedAt} + ${EMAIL_CREATED_EVENT_WITHIN_SECONDS}`,
            gte(events.createdAt, since),
            sql`NOT EXISTS (SELECT 1 FROM ${inboundEmailEvents} WHERE ${inboundEmailEvents.eventId} = ${events.id})`
          )
        )
        .orderBy(events.createdAt)
        .limit(1);
      return owed ? owed.t : new Date();
    },
  },
  {
    // OPE-325 — proof that a poster which resolved to an event left EVIDENCE:
    // an archived copy on our CDN, citations pointing at it, a hero proposal.
    //
    // ⚠️ DEMAND-CONDITIONAL, because the yield is rare and bursty. Posters
    // staged 4 events 08-24 → 08-27 and none in the 27 days since — every image
    // after that was a booth photo. "Newest evidence row" would read a quiet
    // month as a dead path, fire, and get muted: this file's OPE-488 rule
    // (probe the run, not the yield) in its sharpest form.
    //
    // So silence is measured from DEMAND, not from the last success:
    //   demand   = newest `poster-staged` info log (a poster resolved to an
    //              event — created, or matched an existing one)
    //   evidence = newest `poster-evidence` INFO log (warn = the step failed)
    // If evidence is at or after demand, nothing is owed and the probe reads
    // healthy. If a poster resolved and no evidence followed, the clock starts
    // at that poster. Evidence is written seconds after demand in the same
    // handler call, so 24h only has to outlast a slow digest cycle.
    name: "poster-evidence",
    ownerOpe: "OPE-325",
    label: "Emailed poster → archived + cited + hero-proposed (photo intake)",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: async (db) =>
      demandConditionalEvidence(
        await maxTs(
          db,
          errorLogs,
          errorLogs.timestamp,
          and(eq(errorLogs.source, "mcp:photo-intake:poster-staged"), eq(errorLogs.level, "info"))
        ),
        await maxTs(
          db,
          errorLogs,
          errorLogs.timestamp,
          and(eq(errorLogs.source, "mcp:photo-intake:poster-evidence"), eq(errorLogs.level, "info"))
        ),
        new Date()
      ),
  },
  {
    // OPE-284 — the newsletter broadcast path. Evidence is deliberately
    // `newsletter_issues.sent_at`, NOT the send ledger: a `test_recipient`
    // preview writes ledger rows with the same `newsletter:weekly-digest`
    // source, so a ledger-keyed probe would go green on a preview to John while
    // the list received nothing. `sent_at` is stamped only by a real broadcast
    // (the send route's isBroadcast branch and the OPE-231 approve latch).
    //
    // Window is 21d, not 7d: a real send needs John's approve click, so a
    // skipped week is normal operation, not a defect. Three silent weeks means
    // the flow is broken — which is exactly the failure that hid here before
    // (the gate silently reverted to "false" on a deploy and no one knew until
    // an approve click failed).
    //
    // ⚠️ OPE-865 — this used to have NO `audience` filter, and covered two
    // independent newsletters through one query. The weekend digest sends far
    // more often than every 21 days, so the vendor digest could be silent
    // indefinitely without this ever going stale — the vendor list going dark
    // being precisely the failure it read as covering. Worse: the accidental
    // vendor broadcast of 2026-09-09 stamped `sent_at` and refreshed the probe
    // for BOTH audiences, so the incident cleared the only signal that could
    // have reported it.
    //
    // It was never inert. It ran, and it would have fired if BOTH newsletters
    // died. It simply could not distinguish the case anyone cares about, which
    // is the amendment-H shape: a control whose population is wider than the
    // condition it claims to watch.
    name: "newsletter-broadcast-weekend",
    ownerOpe: "OPE-284",
    label: "Newsletter broadcast — weekend digest (real sends)",
    priority: "P1",
    expectedWindowHours: 21 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        newsletterIssues,
        newsletterIssues.sentAt,
        and(isNotNull(newsletterIssues.sentAt), eq(newsletterIssues.audience, "weekend"))
      ),
  },
  {
    // OPE-865 — the vendor half, and it ships DORMANT.
    //
    // ⚠️ `enabled_at` is NULL on purpose (drizzle/0277). Two independent
    // reasons, either of which alone would justify it:
    //
    //   1. Under the PARKED OPE-710(a) ruling, Path A — the only thing that
    //      stamps `newsletter_issues.sent_at` for the vendor audience — is
    //      SUPPOSED to be silent. An armed probe keyed on `sent_at` would be a
    //      permanent false positive, which is exactly the naive canary OPE-855
    //      item H proposed and then withdrew.
    //   2. Path B, the rail that actually sends today, writes NO
    //      `newsletter_issues` row at all while it rides `send_test_email`, so
    //      there is no evidence stream to measure a window from. Any number
    //      written now would be an analogy, and a window chosen by analogy is
    //      what produced the wrong 72h figure on OPE-830 (real gap: 12 days).
    //
    // The 21 * 24 below is the weekend probe's window copied across as a
    // PLACEHOLDER so the registry type-checks. It is not a measurement and must
    // be replaced before arming.
    //
    // ARMING CONDITION (a dormant probe nobody arms is the OPE-6 v3.8 failure
    // wearing a different hat):
    //   1. OPE-610 §4 lands — Path B moves onto a rail that writes a real
    //      `newsletter_issues` row with `audience='vendor'`.
    //   2. Measure the real send cadence from those rows. OPE-855 item H
    //      observed Mondays 11:18–14:09Z with one 23:59Z outlier; that is a
    //      starting point, not the answer.
    //   3. Set `expectedWindowHours` from that measurement, THEN
    //      `UPDATE heartbeat_probes SET enabled_at = unixepoch()
    //         WHERE probe_name = 'newsletter-broadcast-vendor';`
    name: "newsletter-broadcast-vendor",
    ownerOpe: "OPE-865",
    label: "Newsletter broadcast — vendor digest (real sends)",
    priority: "P1",
    expectedWindowHours: 21 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        newsletterIssues,
        newsletterIssues.sentAt,
        and(isNotNull(newsletterIssues.sentAt), eq(newsletterIssues.audience, "vendor"))
      ),
  },
  {
    // OPE-868 — the promoter website-health sweep RAN.
    //
    // CLAUDE.md (OPE-246) requires a probe in the same PR as a new execution
    // path, and this is one: a sweep driven from the daily event-date-drift
    // workflow, writing url_health_checks rows with source_field
    // 'promoters.website'.
    //
    // Evidence is scoped to THAT source_field, deliberately. OPE-860 already
    // writes to this table from the drift sweep with source_field
    // 'events.source_url', so an unscoped probe would be kept green by the
    // other writer while this one was dead — the exact defect OPE-865 fixed on
    // the newsletter probe hours earlier, and it would have been very easy to
    // repeat here.
    //
    // Window 72h: the driving workflow is on `0 6 * * *`, so the cadence is
    // daily BY CONSTRUCTION rather than by estimate, and 72h is three missed
    // runs. That is derived from the schedule, not chosen by analogy with a
    // neighbouring probe.
    name: "promoter-url-health-sweep",
    ownerOpe: "OPE-868",
    label: "Promoter website health sweep",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        urlHealthChecks,
        urlHealthChecks.checkedAt,
        eq(urlHealthChecks.sourceField, "promoters.website")
      ),
  },
  {
    // OPE-1270 — the vendor website-health sweep RAN.
    //
    // Driven by the same daily EventDateDriftWorkflow as the promoter sweep, 20
    // chunks a run, rotating least-recently-checked first. Every chunk writes a
    // row per site it examines (3,181 live sites, so a chunk is never empty), so
    // the evidence is the newest check itself — daily by construction, and 72h
    // is three missed runs.
    //
    // ⚠️ Scoped to source_field='vendors.website': four other writers share
    // url_health_checks, and an unscoped probe would be kept green by any of
    // them while this sweep was dead (the OPE-865 defect).
    name: "vendor-url-health-sweep",
    ownerOpe: "OPE-1270",
    label: "Vendor website health sweep",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        urlHealthChecks,
        urlHealthChecks.checkedAt,
        eq(urlHealthChecks.sourceField, "vendors.website")
      ),
  },
  {
    // OPE-436 — the event outbound-link sweep (ticket_url / application_url /
    // source_url) RAN. Same daily driver as the promoter and vendor sweeps
    // (EventDateDriftWorkflow, `0 6 * * *`), so 72h is three missed runs.
    //
    // ⚠️ Scoped to this sweep's OWN source fields. Plain 'events.source_url' is
    // the drift sweep's (OPE-860) and would keep this probe green while the
    // link sweep was dead — the OPE-865 defect.
    name: "event-link-health-sweep",
    ownerOpe: "OPE-436",
    label: "Event outbound-link health sweep",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        urlHealthChecks,
        urlHealthChecks.checkedAt,
        inArray(urlHealthChecks.sourceField, [...EVENT_LINK_SOURCE_FIELDS])
      ),
  },
  {
    // OPE-987 — the organizer-page cancellation recheck RAN.
    //
    // A new pass inside the daily EventDateDriftWorkflow
    // (mcp-server/src/goodwill/cancellation-recheck.ts). check-heartbeat-probes
    // cannot see it — a step inside an existing Workflow is not a new path by
    // its definition — so this rests on the OPE-246 rule, not the check.
    //
    // ⚠️ Evidence is the RUN STAMP, not discrepancies and not url_health_checks.
    // Discrepancies are the yield: organizers almost never cancel, so a probe on
    // them would be red nearly always (the OPE-541 false-fire). url_health_checks
    // rows are only written when a url is DUE, and a window with no candidates
    // writes none. The stamp is written on every completed call, including one
    // with nothing to read, and NOT when the pass throws — so a broken selector
    // goes red instead of looking like a quiet week.
    //
    // 48h, derived from the schedule: the workflow is on `0 6 * * *`, so one
    // missed run is tolerated and two are not — the same reasoning as the other
    // 06:00Z run-stamp probes, from the same cron.
    name: "organizer-cancellation-recheck",
    ownerOpe: "OPE-987",
    label: "Organizer-page cancellation recheck (daily drift workflow)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:organizer-cancellation-recheck")
      ),
  },
  {
    // OPE-988 — the source-agreement / domain-takeover sweep RAN.
    //
    // A new execution path (a loop in the daily event-date-drift workflow
    // calling /api/admin/url-health/source-agreement/sweep), so it ships its
    // probe in the same PR. Evidence is url_health_checks rows under
    // source_field 'events.source_url@source-agreement' — its OWN field, because
    // the drift sweep writes 'events.source_url' and the promoter sweep
    // 'promoters.website' to the same table, and either would hold an unscoped
    // probe green while this path was dead.
    //
    // The sweep writes a row for EVERY verdict, including `ok`, so a quiet
    // estate still produces evidence. Disagreement rows in event_discrepancies
    // would not do: zero findings is the expected steady state.
    //
    // Window 72h = three missed runs of the `0 6 * * *` driver — derived from
    // the schedule, same as the OPE-868 probe it sits beside.
    name: "source-agreement-sweep",
    ownerOpe: "OPE-988",
    label: "Source-agreement & domain-takeover sweep (events.source_url)",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        urlHealthChecks,
        urlHealthChecks.checkedAt,
        eq(urlHealthChecks.sourceField, "events.source_url@source-agreement")
      ),
  },
  {
    name: "vendor-enrichment",
    ownerOpe: "OPE-I1",
    label: "Vendor enrichment cron",
    priority: "P1",
    expectedWindowHours: 7 * 24,
    lastEvidenceAt: (db) =>
      maxTs(db, vendorEnrichmentCandidates, vendorEnrichmentCandidates.createdAt),
  },
  {
    // OPE-225 — the photo-coverage rails' single writer. Evidence is the
    // freshest `checked_at`: the scan touches EVERY live entity on each run, so
    // a stale max means the scan itself stopped, not merely that no image
    // changed. A probe keyed on image CHANGES would sit silent during a genuine
    // no-change week and be indistinguishable from a dead scan.
    name: "image-coverage-scan",
    ownerOpe: "OPE-225",
    label: "Photo-coverage scan",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) => maxTs(db, imageCoverageState, imageCoverageState.checkedAt),
  },
  {
    // OPE-225 PR2 — the rot sweep. Evidence is the freshest url_checked_at:
    // the sweep stamps it on EVERY row it checks, healthy or dead, so a stale
    // max means the sweep stopped rather than that nothing rotted. Window is
    // wider than the scan's because this one round-robins ~60 URLs a night.
    name: "image-url-health-sweep",
    ownerOpe: "OPE-225",
    label: "Image URL rot sweep",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) => maxTs(db, imageCoverageState, imageCoverageState.urlCheckedAt),
  },
  {
    // OPE-227 — the photo flywheel's daily proposal run (MCP 06:00Z cron,
    // chained after the coverage scan). Probes the RUN, not the yield: every
    // candidate leaves exactly one row, a proposal OR an attempt, so a day of
    // pages with no usable og:image is still evidence. The pool (664 imageless
    // events with a source on 2026-09-16) outlasts the 30-day hold-out
    // (10/day × 30 = 300), so a healthy run always selects something.
    // 48h on a daily cron: one missed fire is a blip, two is a fault.
    name: "photo-flywheel-hero-proposals",
    ownerOpe: "OPE-227",
    label: "Photo flywheel hero proposals (daily, after the coverage scan)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        inArray(adminActions.action, ["event.hero_proposed", "event.hero_propose_attempt"])
      ),
  },
  {
    // OPE-226 — the scorecard's snapshot writer, which runs inside the daily
    // coverage scan. It gets its OWN probe rather than riding on the scan's
    // because the two can fail independently: the snapshot write is fail-soft
    // by design (a snapshot error must not fail a good scan), so it can be
    // broken for weeks while `image-coverage-scan` stays green — and the only
    // visible symptom would be a trend that stops moving, which looks exactly
    // like a metric that legitimately did not change.
    name: "photo-coverage-snapshot",
    ownerOpe: "OPE-226",
    label: "Photo-coverage daily snapshot",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) => maxTs(db, photoCoverageDaily, photoCoverageDaily.updatedAt),
  },
  {
    // OPE-237 — every vendor SELF-REGISTRATION must write a realness-evidence
    // row. Evidence is created_at rather than assessed_at: created_at proves
    // the inline write at signup fired, which is the part that can silently
    // regress if the register route is refactored. assessed_at only moves when
    // a registrant declares a website, so keying on it would read RED for a
    // fortnight of perfectly healthy website-less craft-vendor signups.
    //
    // 30-day window: ~13 self-registrations in the 16 days to 2026-07-27, but
    // signups are seasonal (they stop dead after fair season), so a tighter
    // window would false-fire every quiet fortnight.
    name: "vendor-claim-evidence",
    ownerOpe: "OPE-237",
    label: "Vendor registration realness screen",
    priority: "P1",
    expectedWindowHours: 30 * 24,
    lastEvidenceAt: (db) => maxTs(db, vendorClaimEvidence, vendorClaimEvidence.createdAt),
  },
  {
    // OPE-237 — the nightly corroboration pass RAN (MCP 08:30Z cron →
    // /api/admin/claims/corroborate). Probes the run, not the yield: at ~1
    // declared website a day most nights corroborate nothing, and a yield
    // probe would be red by construction. `claim.corroborate.sweep` is written
    // on every completed sweep call and not on a single-vendor re-check.
    // 48h on a daily cron: one missed fire is a blip, two is a fault.
    name: "claim-corroboration-sweep",
    ownerOpe: "OPE-237",
    label: "Vendor claim corroboration pass (nightly 08:30 cron)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        eq(adminActions.action, "claim.corroborate.sweep")
      ),
  },
  {
    // OPE-1018 — the operator notice for a customer answering a question a
    // PERSON asked them. Evidence is the notice's own ledger row
    // (`operator-owed-human-notice`, written by the EMAIL_JOBS consumer).
    //
    // ⚠️ SHIPS DORMANT — `enabled_at = NULL` in migration 0290, deliberately.
    // `inbound_emails.thread_id` only exists from 2026-09-04, and across those
    // 11 days exactly TWO rows qualified (both on 2026-09-14, the specimens).
    // Two arrivals are not an inter-arrival distribution, so any window here
    // would be a guess — and a guessed window either cries wolf on a quiet
    // fortnight or sleeps through a dead path. A dormant probe never
    // false-fires.
    //
    // ARMED 2026-10-20 (OPE-1034, drizzle/0382) on a wall-clock window (372h
    // = 3 × the measured p90 gap between notices).
    //
    // OPE-1755 — DEMAND-CONDITIONED. The wall clock measured how often
    // customers answer a person, not whether the notice works: human sends fell
    // from ~17/week (Sept) to 1–3/week (late Nov), so the probe went red 16 days
    // after the last notice with nothing owed. Demand is now the rule itself,
    // recomputed from stored rows: an inbound that (a) replies to OUR message
    // (In-Reply-To/References name `@…meetmeatthefair.com>`, the
    // `isReplyToOurThread` test) and (b) whose newest SENT ledger row on its
    // thread before it arrived is a person's (`reply:manual*`,
    // `isHumanSendSource`); replay-suppressed and closed-by-sender rows are
    // exempt, as in the workflow. Only rows after the newest notice (floored at
    // enabled_at) are candidates, so the scan is a handful of rows. No candidate
    // reads healthy; the oldest one starts the clock.
    //
    // Window MEASURED 2026-12-09 by running this rule over prod since 09-14:
    // 25 qualifying rows; 23 got their notice 11–19 s later; the 2 without are
    // the 09-14 specimens that predate the fix. 2h is ~380× the worst lag.
    //
    // Known blind spot: the notice ledger row carries no inbound id, so if A's
    // notice fails and a later B's succeeds, B's notice hides A.
    name: "owed-human-notice",
    ownerOpe: "OPE-1018",
    label: "Operator notice: a customer answered a human's email",
    priority: "P1",
    expectedWindowHours: 2,
    lastEvidenceAt: async (db) => {
      const prevSendSource = sql`(select l.source from ${emailSendLedger} l
          join ${inboundEmails} j on j.id = l.inbound_email_id
          where j.thread_id = ${inboundEmails.threadId}
            and l.inbound_email_id <> ${inboundEmails.id}
            and l.status = 'sent'
            and l.sent_at < ${inboundEmails.receivedAt}
          order by l.sent_at desc limit 1)`;
      const floor = sql`max(
          coalesce((select max(n.sent_at) from ${emailSendLedger} n
                    where n.source = 'operator-owed-human-notice'), 0),
          coalesce((select ${heartbeatProbes.enabledAt} from ${heartbeatProbes}
                    where ${heartbeatProbes.probeName} = 'owed-human-notice'), 4102444800))`;
      const [r] = await db
        .select({ t: sql<number | null>`min(${inboundEmails.receivedAt})` })
        .from(inboundEmails)
        .where(
          and(
            sql`${inboundEmails.receivedAt} > ${floor}`,
            isNotNull(inboundEmails.threadId),
            sql`(${inboundEmails.inReplyTo} like '%@%meetmeatthefair.com>%'
                 or ${inboundEmails.emailReferences} like '%@%meetmeatthefair.com>%')`,
            isNull(inboundEmails.repliesSuppressedReason),
            sql`coalesce(${inboundEmails.status}, '') <> 'closed_by_sender'`,
            sql`${prevSendSource} like 'reply:manual%'`
          )
        );
      const demand = r?.t != null ? new Date(Number(r.t) * 1000) : null;
      return demandConditionalEvidence(demand, null, new Date());
    },
  },
  {
    name: "promoter-enrichment",
    ownerOpe: "OPE-36",
    label: "Promoter enrichment cron",
    priority: "P1",
    expectedWindowHours: 7 * 24,
    lastEvidenceAt: (db) =>
      maxTs(db, promoterEnrichmentCandidates, promoterEnrichmentCandidates.createdAt),
  },
  {
    // OPE-1712 — the nightly promoter cron now AUTO-APPLIES (it had merged 0
    // candidates ever while dry-run). Evidence = a cron candidate the live
    // gates let through, stamped auto_merged (reviewed_at set by applyFills).
    // Prod 11-06 → 11-26: an unflagged high-confidence cron candidate appeared
    // on 11 of 21 days, longest gap ~4 days; 240h is ~2.5× that. Silence means
    // the flag flipped back, the cron stopped, or every gate is now refusing.
    name: "promoter-cron-auto-merge",
    ownerOpe: "OPE-1712",
    label: "Promoter enrichment cron auto-applies high-confidence fills",
    priority: "P1",
    expectedWindowHours: 10 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        promoterEnrichmentCandidates,
        promoterEnrichmentCandidates.reviewedAt,
        sql`${promoterEnrichmentCandidates.decision} = 'auto_merged'
            AND ${promoterEnrichmentCandidates.jobRunId} LIKE 'promoter-cron-%'`
      ),
  },
  {
    // OPE-1689 — the promoter run's one same-site Contact-page hop STAGED a
    // value. Only that hop writes a candidate whose source_url is not the
    // promoter's own website (the homepage pass stamps website verbatim), so
    // this reads the hop's output, not the enrichment cron's. It fires only
    // when a promoter's email/phone is empty AND its contact page yields one
    // (2 of 4 in the 11-18 hand check), so the window is two weeks, not one.
    name: "promoter-contact-page-hop",
    ownerOpe: "OPE-1689",
    label: "Promoter enrichment Contact-page hop → candidate",
    priority: "P1",
    expectedWindowHours: 14 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        promoterEnrichmentCandidates,
        promoterEnrichmentCandidates.createdAt,
        sql`${promoterEnrichmentCandidates.proposedField} IN ('contact_email','contact_phone')
            AND ${promoterEnrichmentCandidates.sourceUrl} IS NOT NULL
            AND ${promoterEnrichmentCandidates.sourceUrl} <> COALESCE(
              (SELECT trim(p.website) FROM promoters p
                WHERE p.id = ${promoterEnrichmentCandidates.promoterId}), '')`
      ),
  },
  {
    // OPE-1503 — re-measured after gate tuning (OPE-1032 09-15, OPE-815 09-23)
    // cut inflow from tens of rows a day to a few a week. Prod, 09-24 → 10-21:
    // the longest closed gap between new rows was 102h (10-07 → 10-11), next
    // 77.5h; the old 72h window paged on ordinary quiet stretches while the
    // detectors ran clean (holdout + source_agreement touched rows daily, no
    // capture errors in error_logs). 240h is ~2.35× the longest gap, with
    // margin for the off-season, when fewer future events exist to check.
    name: "discrepancy-detection",
    ownerOpe: "OPE-GW1",
    label: "Discrepancy detection",
    priority: "P1",
    expectedWindowHours: 240,
    lastEvidenceAt: (db) => maxTs(db, eventDiscrepancies, eventDiscrepancies.detectedAt),
  },
  {
    // OPE-1065 — proof verification passes are filing live-field findings as
    // work items instead of burying them in citation notes.
    //
    // Evidence is the newest `citation_flag` discrepancy — filed either by a
    // pass declaring `live_defect` on a citation tool, or automatically when a
    // citation is written with `update_event_column=false` over a differing
    // live value. The silence this watches for is the specimen's: passes keep
    // finding defects and writing them as prose, and the queue goes quiet.
    //
    // Shipped dormant (drizzle/0295, 720h placeholder); ARMED by OPE-1083
    // (drizzle/0379) on a measurement. Prod, 2026-09-19 → 10-19: 28 rows, 26
    // organic (two hand backfills on 09-19 excluded). They arrive in batches
    // per verification pass, on 10 distinct pass days; the gaps between
    // passes run from under a day to 130h (09-23→09-29), 144h (10-11→10-17)
    // and 166h (10-04→10-11), the longest. 336h is ~2× that longest gap: a
    // normal slow week does not page, two silent weeks do.
    //
    // OPE-1735 (2026-12-01) — re-sized 336h → 1128h on a second measurement.
    // Red since 11-08; it was not a stall. The writer is deployed (MCP gitSha
    // = main) and its handler tests pass; error_logs holds no capture failure
    // since 11-01. The automatic trigger missed nothing: of 317 numeric
    // price/fee citations written 11-08 → 12-01, 315 match the live column and
    // the other 2 were applied, then cleared by a later update_event. Passes
    // kept citing (1,318 citations in that span) but now FIX a wrong field in
    // the same call rather than flag it, so there is little left to file.
    // Inflow after the early-October passes: 5 rows in 51 days. Gaps between
    // pass days: 166h, 144h, then 525h (10-17 → 11-08), and the open gap was
    // 557h when measured. Not OPE-1622: its community_default outcome has
    // fired 0 times. 1128h (47d) is ~2× the longest gap seen, open one
    // included. A writer that breaks still surfaces sooner, as `failed` in the
    // tool response and an error_logs row.
    name: "citation-live-defect",
    ownerOpe: "OPE-1065",
    label: "Citation live-defect findings → event_discrepancies",
    priority: "P1",
    expectedWindowHours: 1128,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        eventDiscrepancies,
        eventDiscrepancies.detectedAt,
        eq(eventDiscrepancies.detectedBy, "citation_flag")
      ),
  },
  {
    name: "gw1d-scorer",
    ownerOpe: "OPE-245",
    label: "GW1d outreach scorer",
    priority: "P1",
    expectedWindowHours: 7 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        eventDiscrepancies,
        eventDiscrepancies.detectedAt,
        isNotNull(eventDiscrepancies.outreachPriorityScore)
      ),
  },
  {
    name: "booth-autowrite",
    ownerOpe: "OPE-240",
    label: "Booth-photo decision stage (auto-write + staging)",
    priority: "P1",
    // DORMANT until PHOTO_AUTOWRITE_ENABLED flips on — set `enabled_at` that day
    // (drizzle/0164 seeded it NULL). Armed 2026-09-26 (drizzle/0327) with the flip.
    //
    // OPE-1486 (2026-10-18): the flag is back to "false" (John's 09-30 ruling on
    // OPE-240) and the probe is deliberately LEFT ARMED. Its evidence is the
    // stage's decision, not the auto-write: with the gate off every would-write
    // booth stages as `vendor.photo_proposed` (would_auto_write: true), so the
    // flag going off cannot make this probe go silent. Silence here still means
    // the stage stopped running. Re-pointed 2026-09-13, while still dormant:
    //
    // Evidence is the booth stage's DECISION for any photo — a staged proposal
    // OR an auto-write — not auto-writes alone. The original watched only
    // `vendor.photo_autowritten`, which is YIELD: at the 1.0 bar only ~1 in 3
    // booths auto-writes (4 of 12 on the first real batch), and booths arrive
    // only when John is at a fair. That probe would page every winter and on
    // any batch of hand-held shots, then get muted. Every booth photo the stage
    // examines writes exactly one of these two rows, so their absence means the
    // stage stopped running, which is what a probe here can honestly assert.
    //
    // 30d matches the photo-intake siblings for the same reason they give: the
    // lane is seasonal and genuinely quiet for weeks at a time.
    //
    // Action strings mirror mcp-server BOOTH_PROPOSED_ACTION (booth-pipeline.ts)
    // and BOOTH_AUTOWRITTEN_ACTION (auto-write.ts).
    //
    // OPE-969 (2026-09-13) split the classifier: a performer photo now writes
    // performer.photo_proposed / performer.photo_confirmed and a neighbour's
    // banner writes photo.signage_not_presence, instead of a booth proposal. A
    // batch of only those would otherwise read as "the stage stopped running".
    // Scenery still writes no audit row, as before.
    expectedWindowHours: 30 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        inArray(adminActions.action, [
          "vendor.photo_proposed",
          "vendor.photo_autowritten",
          "performer.photo_proposed",
          "performer.photo_confirmed",
          "photo.signage_not_presence",
          // OPE-978 — scenery now records its gallery decision too.
          "photo.gallery_attached",
          // OPE-1705 — a business card records its own decision, never a booth
          // proposal; a batch of only cards must not read as a stopped stage.
          "vendor.card_proposed",
          "vendor.card_applied",
        ])
      ),
  },
  {
    // OPE-1705 — the business-card lane: a card photo is read for its fields
    // and either applied to a matched vendor (blank-fill + staged contact
    // candidates) or staged as a card proposal. OPE-246: the new execution path
    // ships with its probe.
    //
    // Seeded DORMANT (drizzle/0434, enabled_at NULL): cards arrive only when John
    // photographs one, so a window armed before the first real card would page
    // on a lane nobody has used yet. ARMED by drizzle/0437 (OPE-1709) from the
    // first live `vendor.card_applied` row, 2026-11-26T03:39:05Z.
    name: "business-card-lane",
    ownerOpe: "OPE-1705",
    label: "Business-card photo → vendor fields / card proposal",
    priority: "P1",
    // 30d, the photo-intake siblings' window: seasonal, quiet for weeks.
    expectedWindowHours: 30 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        inArray(adminActions.action, ["vendor.card_proposed", "vendor.card_applied"])
      ),
  },
  {
    // OPE-1705 slice 2 — a card paired with the booth shot just before it.
    // Seeded dormant (drizzle/0435); ARMED by drizzle/0449 from the first live
    // `vendor.card_paired` row, 2026-11-28T13:05:29Z.
    name: "card-booth-pairing",
    ownerOpe: "OPE-1705",
    label: "Business card paired with its booth photo",
    priority: "P1",
    // Same 30d as the card lane: pairings only happen at a fair, in season.
    expectedWindowHours: 30 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        eq(adminActions.action, "vendor.card_paired")
      ),
  },
  {
    // OPE-1709 — every Snap photo's vision pass records a workflow step
    // (`photo/cards-only` before a fair is chosen or the hold, `photo/classify`
    // at a resolved fair) naming what each photo was read as. The first real
    // card took the hold path and left no such trace.
    //
    // SERVED-NESS, not a clock (the extract-context-telemetry shape): photo
    // intake is seasonal, so "no step in N days" would page all winter. It
    // fires only when a Snap upload arrived AFTER the newest step row and is
    // older than the window — a photo the vision pass never recorded. Every
    // Snap row is eligible (OPE-1341) and reaches one of the two passes, so an
    // unserved one is a real miss. Inputs before enabled_at are ignored.
    name: "photo-classify-step",
    ownerOpe: "OPE-1709",
    label: "Snap photo → vision classification recorded as a workflow step",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: async (db) => {
      const evidence = await maxTs(
        db,
        workflowRunSteps,
        workflowRunSteps.recordedAt,
        inArray(workflowRunSteps.stepName, ["photo/cards-only", "photo/classify"])
      );
      const [r] = await db
        .select({ t: sql<number | null>`min(${inboundEmails.receivedAt})` })
        .from(inboundEmails)
        .where(
          and(
            eq(inboundEmails.intent, "photo_intake"),
            eq(inboundEmails.routingSource, "snap-app"),
            // Newer than the newest evidence ⇒ unserved by construction.
            sql`${inboundEmails.receivedAt} > ${evidence ? Math.floor(evidence.getTime() / 1000) : 0}`,
            sql`${inboundEmails.receivedAt} > coalesce((select ${heartbeatProbes.enabledAt} from ${heartbeatProbes} where ${heartbeatProbes.probeName} = 'photo-classify-step'), 4102444800)`
          )
        );
      return r?.t != null ? new Date(Number(r.t) * 1000) : new Date();
    },
  },
  // ── OPE-1634 — feed quality labels and the weekly drop sample ───────
  {
    // Every review_feed_item action writes a feed_item_labels row beside its
    // admin_actions row (src/lib/feed-review/review.ts). Served-ness: a
    // feed_item.* action newer than enabled_at with no review label at or after
    // it is a miss. A quiet review week is healthy (no demand).
    name: "feed-review-labels",
    ownerOpe: "OPE-1634",
    label: "Feed review actions record quality labels",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: async (db) => {
      const demand = await maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        and(
          sql`${adminActions.action} LIKE 'feed_item.%'`,
          sql`${adminActions.createdAt} > coalesce((select ${heartbeatProbes.enabledAt} from ${heartbeatProbes} where ${heartbeatProbes.probeName} = 'feed-review-labels'), 4102444800)`
        )
      );
      const evidence = await maxTs(
        db,
        feedItemLabels,
        feedItemLabels.createdAt,
        eq(feedItemLabels.source, "review")
      );
      return demandConditionalEvidence(demand, evidence, new Date());
    },
  },
  {
    // The MCP hourly cron writes one feed_drop_samples row per week, EVEN WHEN
    // EMPTY (packages/db-schema/src/feed-quality.ts ensureWeeklyDropSample), so
    // this is genuinely periodic: 8 days of silence = a missed week.
    name: "feed-drop-sample-built",
    ownerOpe: "OPE-1634",
    label: "Weekly feed drop sample built",
    priority: "P1",
    expectedWindowHours: 8 * 24,
    lastEvidenceAt: (db) => maxTs(db, feedDropSamples, feedDropSamples.createdAt),
  },
  {
    // The Worker cannot file Linear issues (no token — OPE-76's rail), so an
    // agent files each non-empty sample via list_feed_drop_samples and stamps
    // it with record_feed_drop_sample_filing. A sample unfiled past the window
    // means no agent is doing that: the silence clock starts at the OLDEST
    // unfiled non-empty sample; none outstanding reads healthy.
    name: "feed-drop-sample-filed",
    ownerOpe: "OPE-1634",
    label: "Weekly feed drop sample filed as a ticket for the analyst",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: async (db) => {
      const [r] = await db
        .select({ t: sql<number | null>`min(${feedDropSamples.createdAt})` })
        .from(feedDropSamples)
        .where(and(isNull(feedDropSamples.opeId), sql`${feedDropSamples.itemCount} > 0`));
      return r?.t != null ? new Date(Number(r.t) * 1000) : new Date();
    },
  },
  {
    // OPE-1635 — the ingest keeps every distinct version of a feed item. The
    // write rides the same read that updates the item, so ANY item whose
    // current content_hash has no history row is a miss; the clock starts at
    // that item's last read. None outstanding reads healthy.
    name: "feed-item-snapshot-history",
    ownerOpe: "OPE-1635",
    label: "Feed item versions kept for the backtest replay corpus",
    priority: "P1",
    expectedWindowHours: 2,
    lastEvidenceAt: async (db) => {
      const [r] = await db
        .select({ t: sql<number | null>`min(${promoterFeedItems.lastSeenAt})` })
        .from(promoterFeedItems)
        .where(
          and(
            isNotNull(promoterFeedItems.contentHash),
            isNotNull(promoterFeedItems.snapshot),
            sql`NOT EXISTS (SELECT 1 FROM ${promoterFeedItemSnapshots} h
              WHERE h.feed_item_id = ${promoterFeedItems.id}
                AND h.content_hash = ${promoterFeedItems.contentHash})`
          )
        );
      return r?.t != null ? new Date(Number(r.t) * 1000) : new Date();
    },
  },
  {
    // OPE-1635 — the change log's "after" metrics, taken by the hourly cron
    // once a change is 7 days old. Demand-conditional: nothing owed reads
    // healthy; an owed row starts the clock when it BECAME owed.
    name: "feed-rule-change-followup",
    ownerOpe: "OPE-1635",
    label: "Feed rule change log: metrics 7 days after each change",
    priority: "P1",
    expectedWindowHours: 3,
    lastEvidenceAt: async (db) =>
      (await oldestOwedRuleChangeFollowup(db, new Date())) ?? new Date(),
  },
  {
    // OPE-1636 — the monthly feed discovery run. While this month's run is open
    // the MCP hourly cron probes a slice each fire, so the newest probe should
    // be under 6h old. A closed run reads healthy. No run yet this month: the
    // clock starts at the 1st 00:00Z (one hourly fire opens it); no run EVER:
    // null, so the anchor is enabled_at and a fresh ship cannot read red.
    name: "feed-discovery-probing",
    ownerOpe: "OPE-1636",
    label: "Monthly feed discovery probing promoter sites",
    priority: "P1",
    expectedWindowHours: 6,
    lastEvidenceAt: async (db) => {
      const now = new Date();
      const month = now.toISOString().slice(0, 7);
      const [run] = await db
        .select({
          startedAt: feedDiscoveryRuns.startedAt,
          completedAt: feedDiscoveryRuns.completedAt,
        })
        .from(feedDiscoveryRuns)
        .where(eq(feedDiscoveryRuns.month, month))
        .limit(1);
      if (!run) {
        const [any] = await db
          .select({ m: feedDiscoveryRuns.month })
          .from(feedDiscoveryRuns)
          .limit(1);
        return any ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) : null;
      }
      if (run.completedAt) return now;
      const [p] = await db
        .select({ t: sql<number | null>`max(${feedDiscoveryProbes.probedAt})` })
        .from(feedDiscoveryProbes)
        .where(eq(feedDiscoveryProbes.month, month));
      return p?.t != null ? new Date(Number(p.t) * 1000) : run.startedAt;
    },
  },
  {
    // OPE-1636 — the Worker cannot file Linear issues (OPE-76's rail): an agent
    // files each completed run via list_feed_discovery_runs and stamps it with
    // record_feed_discovery_filing. The clock starts at the OLDEST completed,
    // unfiled run; none outstanding reads healthy.
    name: "feed-discovery-filed",
    ownerOpe: "OPE-1636",
    label: "Monthly feed discovery filed as a task for the analyst",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: async (db) => {
      const [r] = await db
        .select({ t: sql<number | null>`min(${feedDiscoveryRuns.completedAt})` })
        .from(feedDiscoveryRuns)
        .where(and(isNull(feedDiscoveryRuns.opeId), isNotNull(feedDiscoveryRuns.completedAt)));
      return r?.t != null ? new Date(Number(r.t) * 1000) : new Date();
    },
  },
  // ── OPE-309 (assurance audit A6 / A7) ──────────────────────────────
  //
  // Three genuinely PERIODIC feeds. All three are written by the 06:00Z daily
  // cron and were last written 2026-08-03 06:00Z when these were added, so a
  // 48h window tolerates exactly one missed run before going red — long enough
  // that a single hiccup is not an alarm, short enough that a dead feed is
  // caught the next morning.
  //
  // A6 called these the highest-blast-radius silent gap, and rightly: both
  // metrics tables back KPI tiles, so if ingestion stops the tiles keep showing
  // the last-known number indefinitely and nothing notices.
  //
  // NOTE — the audit also asked for a "fault-emitter" probe watching
  // `fault_signatures.last_seen`. Still deliberately NOT added, and the reasoning
  // stands: that column only advances WHEN A FAULT OCCURS, so a quiet period is
  // indistinguishable from a dead emitter (it stood at 51.7h when this shipped,
  // with nothing wrong). Probing it would rebuild the exact false-STALE pattern
  // OPE-295 removed — a freshness SLA on a signal whose cadence is driven by
  // events rather than a schedule.
  //
  // OPE-488 found the probe that IS sound, by applying that same rule instead of
  // overturning it. The emitter writes one `mcp:fault-signatures-emit` info row
  // per RUN, hourly, whether or not it finds anything. That signal is
  // schedule-driven, so absence genuinely is evidence — the distinction this note
  // already drew. Probe the run, never the yield.
  //
  // Why it was worth adding: on 2026-08-19 the ledger had not moved in ~50h and
  // two tickets were filed asserting the emitter had stopped. It had not — it ran
  // every hour on schedule, and the ledger was quiet because ChunkLoadError is on
  // the curated NOISE_DENYLIST by design. This probe answers "did it run?"
  // definitively, so that question never again has to be inferred from the ledger.
  {
    // OPE-472 rework. The defect this probe exists for is not a crash — it is
    // SILENCE. `event_series` was backfilled once and went inert for seven
    // weeks while every new event was born unparented, and nothing said so;
    // the newest-series date sat frozen at 2026-06-30 and no one was looking.
    //
    // Evidence is a series row being CREATED, not an orphan count falling.
    // The orphan total legitimately climbs whenever a venue-less event arrives
    // (the resolver skips those by design), so it cannot distinguish "working"
    // from "dead" — reading it that way is what produced a REVIEW FAIL against
    // a live fix on 2026-08-20.
    //
    // 336h (14d) because series creation is demand-driven: a parent is minted
    // only for the FIRST edition of a fair at a venue, and a quiet fortnight of
    // familiar events is normal. Prod rate at ship time was ~4 series/day, so
    // 14d of true silence is a real signal rather than a slow week.
    name: "series-write-path",
    ownerOpe: "OPE-472",
    label: "Series parent minted at event write time",
    priority: "P1",
    expectedWindowHours: 336,
    lastEvidenceAt: (db) => maxTs(db, eventSeries, eventSeries.createdAt),
  },
  {
    // OPE-541 — proof the venue-decision path (and with it, minting) still runs.
    //
    // This ships a NEW WRITER: ingest now creates venue rows from email prose
    // when `autoLinkVenue` returns `no-match`. The OPE-246 rule wants a probe
    // for it, and the obvious one is wrong.
    //
    // Watching "newest venue minted by ingest" would be a YIELD, not a run.
    // Minting fires only when a submission carries an unknown venue AND a city
    // AND a state; a quiet week, or a week in which every venue happened to
    // match, produces zero minted rows with nothing broken at all. That probe
    // REDs on ordinary weather, gets muted, and then reads as coverage while
    // covering nothing.
    //
    // The RUN is the decision record. `venue-resolution` is emitted once per
    // submission for EVERY outcome — matched, ambiguous, no-match, minted,
    // refused — so its absence means the venue path itself stopped executing,
    // which is the only thing a probe here can honestly assert.
    //
    // 336h, and the 72h this shipped with was WRONG — measured, not guessed.
    //
    // This path has no cron: it executes only when somebody submits, so the
    // probe's floor is however long the submission queue can legitimately go
    // quiet. Over the last 90 days there are 313 gaps between consecutive
    // submit-route events; SEVEN exceed 72h and the largest is 241.5h. Three
    // of those are from the last month alone (126.7h ending 08-17, 115.4h
    // ending 08-03, 94.7h ending 08-11).
    //
    // A 72h window would therefore have RED'd about once a fortnight on
    // nothing but a quiet week — which is the failure this probe's own note
    // warns about: it gets muted, and a muted probe is worse than no probe
    // because it reads as coverage. 336h clears the observed maximum with
    // headroom and matches the window `event-series-write-path` already uses
    // for the same reason.
    //
    // The cost is honest: a dead venue-decision writer now takes up to 14 days
    // to surface. That is weak, and it is the most this path can support
    // without crying wolf — the alternative is not a faster probe, it is a
    // muted one.
    name: "venue-decision-writer",
    ownerOpe: "OPE-541",
    label: "Venue resolution decisions (submit pipeline)",
    priority: "P1",
    expectedWindowHours: 336,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        errorLogs,
        errorLogs.timestamp,
        eq(errorLogs.source, "api/suggest-event/submit:venue-resolution")
      ),
  },
  {
    // OPE-408 — the nightly venue-geocode sweep RAN.
    //
    // Deliberately probes the RUN, not the yield. The obvious evidence — the
    // `venue.update` row each successful geocode writes — is a YIELD, and a
    // yield probe on this path cries wolf by construction: the sweep's job is
    // to drain a finite backlog, so a night where every remaining venue is
    // legitimately refused (low-confidence, non-point, duplicate-place) writes
    // nothing and is indistinguishable from a dead cron. Two of the ten nights
    // to 2026-08-28 wrote zero rows.
    //
    // `venue.geocode.sweep` is emitted once per `missing_only` call regardless
    // of outcome, so its absence means the sweep itself stopped executing —
    // which is the thing worth paging about, and which had NO D1 evidence at
    // all before this PR (success went to `console.log`).
    //
    // 48h on a daily 08:30 cron: one missed fire is a blip, two is a fault.
    name: "venue-geocode-sweep",
    ownerOpe: "OPE-408",
    label: "Venue geocode sweep (nightly 08:30 cron)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        eq(adminActions.action, "venue.geocode.sweep")
      ),
  },
  {
    // OPE-1741 — the sweep's OUTCOME, beside the run probe above.
    //
    // `venue-geocode-sweep` proves the cron fired. It was green for 185 days
    // while `venues_missing_coords` moved zero rows, because every unpinned
    // venue was parked or FORMER and the sweep skipped them all, correctly.
    // That probe stays: a dead cron must still page within 48h.
    //
    // This one watches the work set itself (`SWEEPABLE_MISSING`, the fragment
    // the sweep selects with). A sweepable venue leaves it within two nights
    // either way: pinned, or refused twice and parked. So a venue still in the
    // set 7 days after it entered (created, or edited out of parking) means the
    // sweep is not processing it: the cron is down, every lookup errors (errors
    // never park), or the selection broke. Evidence = when the oldest such
    // venue entered (`updated_at`, else `created_at`); an empty set is healthy
    // now. Seeded ENABLED in drizzle/0455.
    //
    // Limit, stated: an unrelated edit to a stuck venue bumps `updated_at` and
    // restarts its clock. Edits are rare next to a 7-day window.
    name: "venue-geocode-outcome",
    ownerOpe: "OPE-1741",
    label: "Venue geocode sweep outcome (no sweepable venue left unpinned 7 days)",
    priority: "P1",
    expectedWindowHours: 7 * 24,
    lastEvidenceAt: async (db) => {
      const [r] = await db
        .select({
          since: sql<number | null>`min(coalesce(${venues.updatedAt}, ${venues.createdAt}))`,
        })
        .from(venues)
        .where(SWEEPABLE_MISSING);
      const since = r?.since != null ? new Date(Number(r.since) * 1000) : null;
      return demandConditionalEvidence(since, null, new Date());
    },
  },
  {
    // OPE-540 — the inbound pipeline's citation writer RAN.
    //
    // Watches the STEP RECORD, not the citation rows: the `citations` row is
    // written on every attempt whatever the outcome, `skipped` with its reason
    // included, so its absence means the path stopped executing.
    //
    // OPE-1952 — now DEMAND-CONDITIONAL, per email (the OPE-1951 shape). As
    // "newest row within 336h" it sat red from 2026-12-15: the writer ran only
    // inside the multi-source fan-out, the free-text body path never cited, and
    // the only event-resolving submit@ email since then was free-text
    // (f67a2509, 12-23). Prod 11-01 → 12-29: all 4 free-text emails that
    // resolved an event had 0 `citations` rows; every fan-out one had >= 1.
    // Each submit-pipeline email that resolved to one event now owes its own
    // row; red 24h after the oldest owed email with none. See
    // oldestEmailOwedStep for the population and its floor.
    name: "inbound-citation-writer",
    ownerOpe: "OPE-540",
    label: "Inbound pipeline citation writer (per-source provenance)",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: (db) => oldestEmailOwedCitationStep(db, new Date()),
  },
  {
    // OPE-832 — proof the email defect-CANDIDATE detector is still executing.
    //
    // ⚠️ Watches the RUN, never the yield. Measured over 180 days in prod:
    // three distinct customer defect reports, four emails — roughly one
    // incident every 60 days. A probe watching for CANDIDATES would be red
    // almost always, get muted, and a muted probe reads as coverage while
    // covering nothing. The `defect-candidate` step row is written on EVERY
    // dispatched email whatever the outcome (`created` / `no-defect-language`
    // / `already-reported` / `intent-skipped`), so a MISS proves the detector
    // ran just as well as a hit does. Same reasoning as OPE-803's spam probe.
    //
    // Its absence is unambiguous: the step is unconditional on the dispatch
    // path, so no rows means the path stopped executing, not that nobody
    // reported a bug.
    //
    // 240h, MEASURED on this probe's own population — every inbound email that
    // reaches the workflow, which is far busier than the citation writer above
    // it, so 336h would be needlessly slow here. Over 180 days: 83 active days,
    // 82 gaps, mean 1.37 days, MAXIMUM **6.0 days (144h)**.
    //
    //   72h  → would have fired on 4 ordinary-quiet gaps
    //   120h → 1
    //   168h → 0, but only 1.17x the observed maximum
    //   240h → 0, with real headroom
    //
    // ⚠️ 168h is NOT chosen despite testing clean, and the reason is a limit of
    // the measurement rather than of the data: all 180 days sampled are fair
    // season. Winter inbound volume is unobserved and is very likely quieter,
    // so a window sized to summer gaps would start crying wolf in January —
    // a seasonal version of the "chosen by analogy" error OPE-830 corrected
    // twice. 240h buys that margin for a detection cost of at most four extra
    // days.
    name: "email-defect-candidate-detector",
    ownerOpe: "OPE-832",
    label: "Email defect-candidate detector (inbound dispatch)",
    priority: "P1",
    expectedWindowHours: 240,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        workflowRunSteps,
        workflowRunSteps.recordedAt,
        eq(workflowRunSteps.stepName, "defect-candidate")
      ),
  },
  {
    // OPE-510 §3 — the newsletter list-balance canary RAN.
    //
    // Watches the run stamp, not the alert. The alert is the yield and the
    // yield is ZERO on every healthy day, so a yield probe here would be red
    // whenever the system is working — the inversion that gets probes muted.
    //
    // This one is load-bearing rather than decorative. The canary's own query
    // shipped weeks before anything called it, and the gap was invisible
    // because a report field that nobody reads and a cron that never runs look
    // identical from the database. Four confirmed subscribers went five to
    // seven days receiving nothing while the check that would have caught them
    // sat uninvoked.
    //
    // 48h on a daily cron: one missed fire is a blip, two is a fault.
    name: "newsletter-list-balance-canary",
    ownerOpe: "OPE-510",
    label: "Newsletter list-balance canary (daily cron)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:newsletter-list-balance")
      ),
  },
  {
    // OPE-951 — proof the HARD burst cap still refuses, measured in production.
    //
    // Evidence is a PASS of the daily self-test, not a run: the main app drives
    // `getBurstLimiter()` — the function the eight abuse-prone routes call — to
    // a refusal on a throwaway key and stamps this row only when calls 1–5 are
    // admitted AND call 6 is refused. So the probe goes silent on all three
    // failures that matter: the cron stops, the binding disappears, or the cap
    // stops refusing. The last is what OPE-904's binding did, invisibly, while
    // every mocked unit test stayed green.
    //
    // 48h against a once-daily cron (06:00Z): tolerates one missed fire without
    // crying wolf, the same headroom as newsletter-list-balance-canary.
    name: "burst-cap-selftest",
    ownerOpe: "OPE-951",
    label: "Burst cap self-test (daily cron — the cap still refuses)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:burst-cap-selftest")
      ),
  },
  {
    name: "fault-emitter-run",
    ownerOpe: "OPE-488",
    label: "Render-fault emitter run (hourly cron)",
    priority: "P1",
    // Hourly cron; 6h tolerates a few missed fires without crying wolf.
    expectedWindowHours: 6,
    lastEvidenceAt: (db) =>
      maxTs(db, errorLogs, errorLogs.timestamp, eq(errorLogs.source, "mcp:fault-signatures-emit")),
  },
  {
    // OPE-366 — the hourly E2 push over unterminated membrane crossings.
    // Evidence is the RUN stamp, written on every completed run whether or not
    // it notified: a quiet week has no notices, and keying on sends would go
    // red on a healthy table. Same 6h tolerance as the other hourly cron.
    name: "unterminated-crossing-notice",
    ownerOpe: "OPE-366",
    label: "Unterminated-crossing E2 alarm run (hourly MCP cron)",
    priority: "P1",
    expectedWindowHours: 6,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:unterminated-crossing-notice")
      ),
  },
  {
    name: "gsc-search-metrics-ingest",
    ownerOpe: "OPE-309",
    label: "GSC search-metrics ingest",
    priority: "P0",
    expectedWindowHours: 48,
    // Newest reporting day only. `updated_at` has no index, so an unfiltered
    // max() read the whole table (~629k rows, 1.8 s of D1's single query
    // thread) on every run. The sync re-upserts its trailing window, newest day
    // included, so this is the same evidence through idx_gsc_search_metrics_date.
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        gscSearchMetrics,
        gscSearchMetrics.updatedAt,
        sql`${gscSearchMetrics.date} = (select max(${gscSearchMetrics.date}) from ${gscSearchMetrics})`
      ),
  },
  {
    name: "ga4-daily-metrics-ingest",
    ownerOpe: "OPE-309",
    label: "GA4 daily-metrics ingest",
    priority: "P0",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) => maxTs(db, ga4DailyMetrics, ga4DailyMetrics.updatedAt),
  },
  {
    name: "recommendation-scan",
    ownerOpe: "OPE-309",
    label: "Recommendation scan (cron output)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) => maxTs(db, recommendationScanState, recommendationScanState.lastRunAt),
  },
  // ── OPE-330 (Demux D-4) ────────────────────────────────────────────
  //
  // The crossing ledger only helps if it is ALIVE. If recordCrossing silently
  // stopped writing — a binding change, a schema drift — every boundary would
  // go back to being invisible and nothing would say so. That is precisely the
  // silent-boundary failure the ledger exists to end, so the ledger needs its
  // own liveness check.
  //
  // 72h: inbound email is not daily, and a quiet weekend must not read as a
  // dead writer. Note this probes the LEDGER, not the holds — "a hold with no
  // exit" is a JOIN the operator runs against source_ref, not a silence signal,
  // because a legitimately-open hold is indistinguishable from a stalled one
  // by age alone.
  // ── OPE-309 (assurance audit A5) ───────────────────────────────────
  //
  // Evidence is the freshest GREEN check, not the freshest check. That single
  // choice makes ONE probe answer both questions that matter:
  //   - Bing has been unhealthy for 2+ days  → no new green rows → RED
  //   - the prober itself stopped running    → no new green rows → RED
  // Both demand the same operator move (go look at Bing), and the log row
  // carries `status`/`error` so which one it is takes a single query.
  //
  // Keying on checked_at instead would be the classic verify-by-echo mistake:
  // the check would keep stamping rows saying "critical" every morning and the
  // probe would call that healthy, because something was still writing.
  //
  // 48h matches BING_ALERT_AFTER_CONSECUTIVE=2 on a daily cron, so the probe
  // and the streak counter cross their thresholds together instead of
  // disagreeing about when Bing is in trouble.
  //
  // P0 per the ticket's "consecutive-failure P0 escalation". Note this rail —
  // assessAllHeartbeat → StaleRed → OPE-75 digest — is deliberately NOT the
  // admin_actions row the GA4 original writes: nothing reads admin_actions as
  // an alert channel, which is why ga4.liveness_alert has fired 96 times since
  // 2026-05-07 without ever reaching anyone.
  {
    name: "bing-liveness",
    ownerOpe: "OPE-309",
    label: "Bing Webmaster API liveness",
    priority: "P0",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(db, bingLivenessLog, bingLivenessLog.checkedAt, eq(bingLivenessLog.status, "green")),
  },
  // ── OPE-309 (assurance audit A7/A8, third instance) ─────────────────
  //
  // The site-health refresh, probed on its RUN rather than its output.
  //
  // Measured before choosing: BING_SCAN / BING_SITEMAP / GSC_SITEMAP — the
  // three sources this cron owns — have written ZERO rows across the entire
  // life of `health_issues` (639 rows, all GSC_URL_INSPECTION + 1
  // EMAIL_DELIVERY). Not a dead cron: Bing's GetCrawlIssues genuinely returns
  // [] and all 8 sitemaps report Success. A healthy site produces no issue
  // rows, indefinitely.
  //
  // So an output-freshness probe here would sit permanently RED on a perfectly
  // working feed — the same false-STALE pattern declined for the fault emitter
  // on this very ticket. The distinction is that the fault emitter's RUN is
  // event-driven too, whereas this one is a daily cron: the run is periodic
  // even though the output is not, so the run is what gets stamped and read.
  {
    name: "site-health-refresh",
    ownerOpe: "OPE-309",
    label: "Site-health refresh (cron output)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) => maxTs(db, siteHealthRefreshState, siteHealthRefreshState.lastRunAt),
  },
  {
    name: "membrane-crossing-ledger",
    ownerOpe: "OPE-330",
    label: "Membrane-crossing ledger",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) => maxTs(db, membraneCrossings, membraneCrossings.createdAt),
  },
  {
    // OPE-384 stage 1 — promoter confirmation outreach.
    //
    // ⚠️ Ships DORMANT (`enabled_at` NULL). `PROMOTER_OUTREACH_ENABLED` is
    // "false" until John approves the organizer-facing copy, and a probe that
    // fired while the capability was deliberately switched off would be pure
    // noise. Set `enabled_at` the day the flag flips — that is the whole
    // convention the OPE-246 rule describes for gated ships.
    //
    // Watches `created_at`, not `sent_at`, on purpose. The row is written
    // BEFORE the send and survives a gated refusal, so this measures "is the
    // capability being exercised at all" rather than "is mail going out" —
    // which is the question that distinguishes a dead rail from a paused one.
    name: "promoter-outreach-attempts",
    ownerOpe: "OPE-384",
    label: "Promoter confirmation outreach",
    // P1 like every other probe. This is less urgent than a dead GSC feed, and
    // the type offers only P0/P1 — widening the union to say so would reach
    // into the alerting pipeline for a cosmetic gain. Once enabled, a silent
    // outreach rail IS the shipped-but-never-executing class, so P1 is not a
    // misfit; the long 14-day window carries the "this is slower-moving"
    // signal instead.
    priority: "P1",
    // OPE-1345 — the lane is now a weekly research-first run (John, 2026-10-13:
    // ruling A, amended the same day). Most weeks it fixes listings from the
    // organizer's own page and sends NOTHING, so an attempts-only probe read a
    // working lane as 19 days of silence. Evidence is now the newer of the
    // lane's own run stamp and any attempt. Window: the weekly Tuesday cadence
    // plus 2 days of slack, so ONE missed run goes red by Thursday — the
    // ruling asked that "a missed week should go red". 7×24 alone would
    // false-fire on a run that drifts a few hours later than last week's.
    expectedWindowHours: 9 * 24,
    lastEvidenceAt: async (db) => {
      const [run, attempt] = await Promise.all([
        maxTs(db, promoterOutreachRuns, promoterOutreachRuns.ranAt),
        maxTs(db, promoterOutreachAttempts, promoterOutreachAttempts.createdAt),
      ]);
      if (!run) return attempt;
      if (!attempt) return run;
      return run.getTime() >= attempt.getTime() ? run : attempt;
    },
  },
  {
    // OPE-1509 — an organizer's reply moves its outreach ask to `replied` at
    // capture (`promoter-outreach/link-reply`), with no tool call. Before this,
    // the Message-ID rule compared a bracketed ledger id to a bracket-stripped
    // header and never matched, and nothing ran the linker unless asked.
    //
    // The failure is directly observable, so there is no separate evidence
    // query: an inbound that THREADS to one of our outreach sends (its
    // In-Reply-To/References carry the ledger's provider_message_id) while the
    // ask it answers is STILL `sent` (sent before the reply arrived). That row
    // existing means the link did not happen. 24h outlasts every retry.
    //
    // ⚠️ SHIPS DORMANT (`enabled_at` NULL, drizzle/0386): the linker is in the
    // separately deployed MCP Worker. Arm once that deploy is live.
    name: "outreach-reply-link",
    ownerOpe: "OPE-1509",
    label: "Outreach reply linked at capture → promoter_outreach_attempts 'replied'",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: async (db) => {
      const [r] = await db
        .select({ t: sql<number | null>`max(${inboundEmails.receivedAt})` })
        .from(inboundEmails)
        .innerJoin(
          emailSendLedger,
          and(
            eq(emailSendLedger.source, "email:promoter-outreach"),
            isNotNull(emailSendLedger.providerMessageId),
            sql`(instr(coalesce(${inboundEmails.inReplyTo}, ''), ${emailSendLedger.providerMessageId}) > 0
              OR instr(coalesce(${inboundEmails.emailReferences}, ''), ${emailSendLedger.providerMessageId}) > 0)`
          )
        )
        .innerJoin(
          promoterOutreachAttempts,
          and(
            sql`lower(${promoterOutreachAttempts.toAddress}) = lower(${emailSendLedger.recipient})`,
            eq(promoterOutreachAttempts.status, "sent"),
            sql`${promoterOutreachAttempts.sentAt} <= ${inboundEmails.receivedAt}`
          )
        );
      const unlinked = r?.t != null ? new Date(Number(r.t) * 1000) : null;
      return demandConditionalEvidence(unlinked, null, new Date());
    },
  },
  // ── OPE-975 — three seeds that existed with NO registry entry ─────────
  //
  // Found by scripts/check-heartbeat-probes.ts on its first run. A seed row
  // with no registry entry is read by nothing: `enabled_at` means nothing, and
  // arming it later does nothing. Registered rather than deleted because each
  // seed records a real decision about a real path.
  {
    // OPE-344 — Google's monthly Search email, stored as an external oracle.
    // Its seed (drizzle/0181) was ARMED on 2026-08-09 with "~40 days covers a
    // late send" — and has had no registry entry since, so nothing watched it.
    // Measured 2026-09-13: ONE row (2026-07, ingested 08-09); the August email
    // (~Sept 4, per the seed) never landed. With this entry that silence
    // becomes visible at 40 days instead of never.
    //
    // OPE-1568 re-check of the window, measured from Gmail receipt times of
    // Google's own sends: 07-07, 08-04, 09-08, 10-06 (2026) → gaps 28/35/28d.
    // Evidence is `updated_at` (ingest time), so delivery lag counts too.
    //
    // OPE-1863 (John, 2026-12-20, "file the 49d window"): 40d → 49d. With
    // 11-03 and 12-08 added the gaps are 28/35/28/28/35d, and the analyst lane
    // drains the emails WEEKLY (OPE-1569), adding up to 7d. Two prompt ingests
    // can therefore be 42d apart, so 40d went red while the drain was working.
    // 49 = 35 (longest gap) + 7 (weekly drain) + 7 (slack). A missing month is
    // still caught loudly on the analyst side after the 10th (OPE-1569).
    name: "gsc-monthly-oracle",
    ownerOpe: "OPE-344",
    label: "GSC monthly oracle (Google's own monthly email figures)",
    priority: "P1",
    expectedWindowHours: 49 * 24,
    lastEvidenceAt: (db) => maxTs(db, gscMonthlyOracle, gscMonthlyOracle.updatedAt),
  },
  {
    // OPE-239 — vendor self-attested event participation. Seeded DORMANT
    // (drizzle/0170): a demand-driven writer has no honest window until a
    // baseline rate exists. The window here is a PLACEHOLDER, not a
    // measurement — measure the real cadence, set it, THEN set enabled_at.
    name: "vendor-self-reported-events",
    ownerOpe: "OPE-239",
    label: "Vendor self-reported event participation (dormant)",
    priority: "P1",
    expectedWindowHours: 30 * 24,
    lastEvidenceAt: (db) => maxTs(db, vendorSelfReportedEvents, vendorSelfReportedEvents.createdAt),
  },
  {
    // OPE-375 — seeded DORMANT (drizzle/0197) because the scheduled performer
    // enrichment producer does not exist; performer-dispatch is reachable only
    // via the manual enrich_performer tool. Arm when a scheduled selector ships
    // (and measure its window then; this one is a placeholder).
    name: "performer-enrichment-producer",
    ownerOpe: "OPE-375",
    label: "Performer enrichment producer (dormant — no scheduled selector yet)",
    priority: "P1",
    expectedWindowHours: 7 * 24,
    lastEvidenceAt: (db) =>
      maxTs(db, performerEnrichmentCandidates, performerEnrichmentCandidates.createdAt),
  },
  {
    // OPE-971 — request_samples retention, moved off a 1%-per-write dice roll
    // onto the MCP 06:00Z cron. Evidence is the RUN STAMP, not rows deleted:
    // most days nothing ages past 60 days, and a deleted-count probe would go
    // red on a quiet table (the OPE-541 false-fire). 48h tolerates one missed
    // daily run, matching the other 06:00Z cron probes.
    name: "request-sample-retention",
    ownerOpe: "OPE-971",
    label: "request_samples 60-day retention (daily MCP cron)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:request-sample-retention")
      ),
  },
  {
    // OPE-1664 — the */10 MCP cron drains the KV buffer of error_logs rows a D1
    // overload kept out of the table. Evidence is the RUN STAMP, written only
    // when a drain COMPLETED (an empty buffer included): a drain that D1 refused,
    // or that threw, writes none. 2h = twelve missed runs, so one blip doesn't
    // fire it, but a dead replay path is seen the same morning.
    name: "error-log-buffer-replay",
    ownerOpe: "OPE-1664",
    label: "error_logs KV buffer replay (*/10 MCP cron)",
    priority: "P1",
    expectedWindowHours: 2,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:error-log-buffer-replay")
      ),
  },
  {
    // OPE-993 — error_logs 30-day retention, moved off a 1%-per-write dice roll
    // (src/lib/logger.ts) onto the MCP 06:00Z cron. Evidence is the RUN STAMP,
    // which is written only when the prune SUCCEEDED (0 deleted included): a
    // delete that throws writes no stamp, so a broken prune goes silent here
    // within one missed day. 48h matches the other 06:00Z cron probes.
    name: "error-log-retention",
    ownerOpe: "OPE-993",
    label: "error_logs 30-day retention (daily MCP cron)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:error-log-retention")
      ),
  },
  {
    // OPE-993 — indexnow_submissions 30-day retention, moved off a 1% dice
    // roll (src/lib/indexnow.ts recordSubmission) onto the MCP 06:00Z cron.
    // Same run-stamp evidence and same success-only stamping as above.
    name: "indexnow-submission-retention",
    ownerOpe: "OPE-993",
    label: "indexnow_submissions 30-day retention (daily MCP cron)",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        agentHeartbeats,
        agentHeartbeats.lastSeenAt,
        eq(agentHeartbeats.agentCode, "watchdog:indexnow-submission-retention")
      ),
  },
  {
    // OPE-1165 — every outbound ticket/application click carries the tab
    // session's traffic source (trafficMedium), which the conversion rate's
    // organic numerator depends on. The capture is client-side and fail-soft
    // (a blocked sessionStorage or a render that never mounts the capture
    // component just yields clicks without it), so the only symptom of it
    // dying is clicks that keep arriving unattributed.
    //
    // Demand-conditional: demand = newest conversion click of any kind;
    // evidence = newest one carrying trafficMedium. A quiet week with no clicks
    // reads healthy; 24h of clicks with none attributed fires.
    name: "click-traffic-attribution",
    ownerOpe: "OPE-1165",
    label: "Outbound clicks carry a traffic source (conversion-rate numerator)",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: async (db) => {
      const clicks = inArray(analyticsEvents.eventName, [
        "outbound_ticket_click",
        "outbound_application_click",
      ]);
      return demandConditionalEvidence(
        await maxTs(db, analyticsEvents, analyticsEvents.timestamp, clicks),
        await maxTs(
          db,
          analyticsEvents,
          analyticsEvents.timestamp,
          and(
            clicks,
            sql`json_extract(${analyticsEvents.properties}, '$.trafficMedium') IS NOT NULL`
          )
        ),
        new Date()
      );
    },
  },
  {
    // OPE-1164 — the Monday vendor-category watch (MCP daily cron, gated to
    // Monday). A run writes one vendor_category_watch_runs row per field even
    // when nothing is new, so the RUN is the evidence, not the yield. Weekly:
    // 8 days tolerates a late fire, a missed Monday fires.
    name: "vendor-category-watch",
    ownerOpe: "OPE-1164",
    label: "Weekly vendor-category new-value watch",
    priority: "P1",
    expectedWindowHours: 8 * 24,
    lastEvidenceAt: (db) => maxTs(db, vendorCategoryWatchRuns, vendorCategoryWatchRuns.runAt),
  },
  {
    // OPE-1201 — proof the daily near-duplicate candidate sweep still RUNS.
    //
    // OPE-627's duplicate check only fires at insert, so rows that predate it
    // were never evaluated — its own PTTF / Scarborough fixtures sat unflagged
    // for a month. The MCP Worker's daily cron now POSTs the main app's
    // /api/admin/duplicates/near-sweep, which records ONE admin_actions row per
    // run whether or not it flags anything. That row is the evidence: a sweep
    // that finds nothing is healthy, a sweep that stops running is not.
    //
    // 48h = two daily cron cycles, so one skipped or failed run does not page.
    name: "near-duplicate-sweep",
    ownerOpe: "OPE-1201",
    label: "daily near-duplicate candidate sweep running",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        eq(adminActions.action, NEAR_DUPLICATE_SWEEP_ACTION)
      ),
  },
  {
    // OPE-1597 — proof the daily full-table similarity sweep still runs for
    // EVERY entity type. Reads the OLDEST run row, not the newest: vendors is
    // the type most likely to fail alone, and a newest-row read would stay
    // green on the other three.
    name: "entity-duplicate-full-sweep",
    ownerOpe: "OPE-1597",
    label: "daily full-table duplicate sweep running for every entity type",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: async (db) => {
      const [r] = await db
        .select({
          oldest: sql<number | null>`min(${entityDuplicateSweepRuns.lastRunAt})`,
          types: sql<number>`count(*)`,
        })
        .from(entityDuplicateSweepRuns);
      if (!r || r.oldest == null || Number(r.types) < FULL_SWEEP_TYPES.length) return null;
      return new Date(Number(r.oldest) * 1000);
    },
  },
  {
    // OPE-1152 — proof enrich-on-match still RECORDS a disposition for every
    // match. It staged ONE proposal in its lifetime because its writer was
    // reachable from one branch with a scope that was always already filled —
    // and nothing could tell that apart from "no matches". The stager now
    // writes exactly one admin_actions row per match (`dedup.enrich_proposed`
    // or `dedup.enrich_nothing_staged`), so it owes evidence whenever an email
    // matched. Demand = the newest `already-exists` reply (the single-event
    // HIGH branch always stages before replying it); healthy when the newest
    // disposition row postdates it. 72h, because matches are a low-traffic,
    // human-paced input.
    name: "enrich-on-match-disposition",
    ownerOpe: "OPE-1152",
    label: "enrich-on-match records a disposition for each matched submission",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: async (db) => {
      // Demand counts only replies received after this probe was armed: the
      // newest pre-ship `already-exists` (2026-10-04) predates the writer, so
      // without the floor the probe would read red on its first evaluation.
      const demand = await maxTs(
        db,
        inboundEmails,
        inboundEmails.receivedAt,
        and(
          eq(inboundEmails.replyKind, "already-exists"),
          sql`${inboundEmails.receivedAt} > coalesce((select ${heartbeatProbes.enabledAt} from ${heartbeatProbes} where ${heartbeatProbes.probeName} = 'enrich-on-match-disposition'), 4102444800)`
        )
      );
      const evidence = await maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        inArray(adminActions.action, [ENRICH_PROPOSED_ACTION, ENRICH_NOTHING_STAGED_ACTION])
      );
      return demandConditionalEvidence(demand, evidence, new Date());
    },
  },
  {
    // OPE-1617 — proof the hourly organizer-feed poll still RUNS. It writes one
    // info row per run whether FEED_POLLING_ENABLED is on or off ("read nothing"
    // is a run too), so this is live from the ship date while the reads it
    // gates stay dormant (organizer-feed-ingest). 3h = three runs missed.
    // Literal source: the job lives in the MCP Worker (FEED_POLL_SOURCE).
    name: "organizer-feed-poll",
    ownerOpe: "OPE-1617",
    label: "hourly organizer-feed poll is running (reads gated by FEED_POLLING_ENABLED)",
    priority: "P1",
    expectedWindowHours: 3,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        errorLogs,
        errorLogs.timestamp,
        and(eq(errorLogs.source, "feeds:scheduled-poll"), eq(errorLogs.level, "info"))
      ),
  },
  {
    // OPE-1621 — proof a change ping (POST /api/v1/ping, or a verified WebSub
    // notification) is actually SERVED: the 10-minute pinged-feed pass reads
    // the feed and clears `ping_requested_at`. Demand-conditional: no
    // outstanding ping reads healthy now; an outstanding one starts the clock
    // at the OLDEST ping still waiting. 1h = six passes missed.
    //
    // Seeded DORMANT (drizzle/0412, enabled_at NULL) while FEED_POLLING_ENABLED
    // was "false"; armed 2026-11-11 by drizzle/0413 when the flag flipped.
    name: "feed-change-ping",
    ownerOpe: "OPE-1621",
    label: "a pinged organizer feed is re-read within the hour",
    priority: "P1",
    expectedWindowHours: 1,
    lastEvidenceAt: async (db) => {
      const [r] = await db
        .select({ oldest: sql<number | null>`min(${promoterEventFeeds.pingRequestedAt})` })
        .from(promoterEventFeeds)
        .where(eq(promoterEventFeeds.enabled, true));
      const oldest = r?.oldest != null ? new Date(Number(r.oldest) * 1000) : null;
      return demandConditionalEvidence(oldest, null, new Date());
    },
  },
  {
    // OPE-1626 — per-feed staleness: every ENABLED feed has had a successful
    // read (ingested or 304, `last_ok_at`) within 2× its own poll interval.
    // Job liveness is organizer-feed-poll's (3h), so this does not repeat it.
    // Intervals differ per feed (1–168h), so the evidence is synthetic: the
    // earliest feed deadline minus this probe's 1h window — red exactly when a
    // deadline has passed (feedReaderEvidence). No enabled feed reads healthy.
    // A feed never read starts its clock at registration. An auto-disabled
    // feed leaves the probe (it is not enabled); its fault row reports it.
    name: "feed-reader",
    ownerOpe: "OPE-1626",
    label: "every enabled organizer feed read successfully within 2× its poll interval",
    priority: "P1",
    expectedWindowHours: FEED_READER_WINDOW_HOURS,
    lastEvidenceAt: async (db) => {
      const rows = await db
        .select({
          lastOkAt: promoterEventFeeds.lastOkAt,
          createdAt: promoterEventFeeds.createdAt,
          pollIntervalHours: promoterEventFeeds.pollIntervalHours,
        })
        .from(promoterEventFeeds)
        .where(eq(promoterEventFeeds.enabled, true));
      return feedReaderEvidence(rows, new Date());
    },
  },
  {
    // OPE-1633 — proof the hourly feed poll still EVALUATES feed health. The
    // flags table is rightly empty while every feed is healthy, so the evidence
    // is the one info row each hourly run writes under `feeds:health-eval`
    // after the freshness pass (mcp-server/src/feeds/schedule.ts). 3h = three
    // missed hourly runs. Polling is on (OPE-1626), so it is live from ship.
    name: "feed-health-eval",
    ownerOpe: "OPE-1633",
    label: "the hourly feed poll evaluated every enabled feed's health",
    priority: "P1",
    expectedWindowHours: 3,
    lastEvidenceAt: async (db) =>
      maxTs(
        db,
        errorLogs,
        errorLogs.timestamp,
        and(eq(errorLogs.source, "feeds:health-eval"), eq(errorLogs.level, "info"))
      ),
  },
  {
    // OPE-1610 — proof the hourly pending-contact attach job still RUNS. Most
    // runs attach nothing, so it writes one info row per run. 3h = three runs
    // missed. Literal source: the job lives in the MCP Worker.
    name: "pending-contact-attach",
    ownerOpe: "OPE-1610",
    label: "hourly attach of pending promoter contacts is running",
    priority: "P1",
    expectedWindowHours: 3,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        errorLogs,
        errorLogs.timestamp,
        and(eq(errorLogs.source, "mcp:inbound:pending-contact-attach"), eq(errorLogs.level, "info"))
      ),
  },
  {
    // OPE-1608 — the onboarding lane. Two questions, one answer: has the pass
    // run lately (its info row), and is any request overdue? A request with no
    // draft after 2h, or a draft past its deadline, is RED at once, which is
    // why it returns the epoch rather than the request's own age.
    name: "promoter-onboarding",
    ownerOpe: "OPE-1608",
    label: "onboarding lane running, no request overdue for a draft or a send",
    priority: "P1",
    expectedWindowHours: 3,
    lastEvidenceAt: async (db) => {
      const now = new Date();
      const [overdue] = await db
        .select({ id: promoterOnboardingRequests.id })
        .from(promoterOnboardingRequests)
        .where(
          and(
            isNull(promoterOnboardingRequests.closedAt),
            or(
              and(
                isNull(promoterOnboardingRequests.draftId),
                lt(promoterOnboardingRequests.createdAt, new Date(now.getTime() - 2 * 3_600_000))
              ),
              and(
                isNotNull(promoterOnboardingRequests.draftId),
                isNull(promoterOnboardingRequests.repliedAt),
                lt(promoterOnboardingRequests.targetAt, now)
              )
            )
          )
        )
        .limit(1);
      if (overdue) return new Date(0);
      return maxTs(
        db,
        errorLogs,
        errorLogs.timestamp,
        and(eq(errorLogs.source, "mcp:inbound:promoter-onboarding"), eq(errorLogs.level, "info"))
      );
    },
  },
  {
    // OPE-1609 — proof the hourly replied-row ledger check still RUNS. Its
    // normal output is "0 faults", so it writes one info row per run. 3h = three
    // runs missed. Literal source: the checker lives in the MCP Worker.
    name: "replied-ledger-check",
    ownerOpe: "OPE-1609",
    label: "hourly check that replied inbound rows have a ledger row is running",
    priority: "P1",
    expectedWindowHours: 3,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        errorLogs,
        errorLogs.timestamp,
        and(eq(errorLogs.source, "mcp:inbound:replied-without-ledger"), eq(errorLogs.level, "info"))
      ),
  },
  {
    // OPE-1205 — proof the daily sync-staleness sweep still RUNS. It writes one
    // admin_actions row per run (event.sync_stale_sweep) whether or not it
    // downgrades anything, so silence means the cron stopped, not that nothing
    // was stale. 48h = two daily cycles.
    name: "sync-stale-sweep",
    ownerOpe: "OPE-1205",
    label: "daily sync-staleness sweep running",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        eq(adminActions.action, "event.sync_stale_sweep")
      ),
  },
  {
    // OPE-2024 — proof the daily uncited-confirmed sweep still RUNS. One
    // admin_actions row per run, dry run included, so silence means the cron
    // stopped, not that nothing was uncited. 48h = two daily cycles.
    name: "uncited-confirmed-sweep",
    ownerOpe: "OPE-2024",
    label: "daily uncited-confirmed-dates sweep running",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        eq(adminActions.action, "event.uncited_confirmed_sweep")
      ),
  },
  {
    // OPE-1239 — proof the CI-trigger watchdog still RUNS. Its normal output is
    // silence (no alert), which is indistinguishable from a dead watchdog, so it
    // stamps admin_actions `ci.trigger_watchdog.run` at most once an hour from
    // the */10 cron. 3h = three stamps missed before it pages.
    name: "ci-trigger-watchdog",
    ownerOpe: "OPE-1239",
    label: "CI-trigger watchdog (Cloudflare cron) running",
    priority: "P1",
    expectedWindowHours: 3,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        eq(adminActions.action, "ci.trigger_watchdog.run")
      ),
  },
  {
    // OPE-1325 — multi-edition series, step 2/5. Proof the edition-key writer
    // (create_occurrence on a series with edition_mode='multi', built in
    // OPE-1327) is still producing keyed editions. Evidence is the newest events
    // row carrying a non-NULL `edition_key` — only that writer sets one.
    //
    // DORMANT: seeded with enabled_at NULL (drizzle/0356). No row can carry a
    // key until OPE-1327 ships the writer and OPE-1328 flips NEAR-Fest, so an
    // armed probe would only false-fire. OPE-1328 sets enabled_at.
    //
    // ARMED 2026-10-06 (drizzle/0358) after the NEAR-Fest flip (OPE-1328).
    //
    // ⚠️ The window is a JUDGEMENT, not a measurement: one multi-edition series
    // with one member (n=1), so there is no inter-arrival to measure. Evidence
    // is the newest keyed row's created_at — XL's is 2026-05-18, because it was
    // created annual and keyed at the flip. A twice-yearly series adds a new
    // edition row only when its organizer publishes dates, which can trail the
    // previous edition by 6+ months; 183 days (the dormant placeholder) would
    // have fired ~2026-11-17 on a healthy writer. 270 days clears that. Re-derive
    // it from real rows once a second edition (or series) exists.
    name: "series-edition-key",
    ownerOpe: "OPE-1325",
    label: "multi-edition series writing edition keys",
    priority: "P1",
    expectedWindowHours: 6480,
    lastEvidenceAt: (db) => maxTs(db, events, events.createdAt, isNotNull(events.editionKey)),
  },
  {
    // OPE-1316 — proof the import-url AI extractor is still ANSWERING. Every
    // successful extraction (email workflow, holdout sampler, photo intake,
    // admin import) now writes one `info` row; before this only failures
    // logged, so "the extractor went quiet" and "nothing was submitted" looked
    // identical.
    //
    // Seeded dormant (drizzle/0357). ARMED 2026-10-20 (OPE-1329, drizzle/0383),
    // window MEASURED on prod 2026-10-07 → 10-19: 33 rows, 32 gaps, largest
    // 24.01h, p90 24.0h, mean ~9.75h. By caller: holdout-sampler 29 (one daily
    // 06:10Z run, so it sets the cadence), email-workflow 2, internal-unnamed 2.
    // 72h = 3 × the largest gap: two consecutive missed sampler days fire it.
    //
    // ⚠️ What it can and cannot see: it proves the shared extractor endpoint
    // still answers, because the daily sampler calls it. It cannot tell the
    // email path alone going quiet (n=2 in 13 days, nothing to size a window
    // from) — that would need its own per-caller probe once there is volume.
    name: "import-url-extract-success",
    ownerOpe: "OPE-1316",
    label: "import-url AI extractor returning answers",
    priority: "P1",
    expectedWindowHours: 72,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        errorLogs,
        errorLogs.timestamp,
        and(
          eq(errorLogs.source, EXTRACT_LOG_SOURCE),
          eq(errorLogs.message, AI_EXTRACTION_OK_MESSAGE)
        )
      ),
  },
  {
    // OPE-1352 — an inbound email never keeps naming an event that lost a
    // duplicate adjudication. All three writers (update_event_status,
    // flag-queue reject, mergeEvents) repoint via repointInboundEmailsToKeeper;
    // a fourth writer that forgets to is exactly what this sees.
    //
    // An invariant, read as demand-conditional evidence: no inbound pointing at
    // a `merged_into` / `rejected_as_duplicate_of` row reads healthy NOW; any
    // such row starts the clock at the loser's updated_at (≈ the adjudication).
    //
    // DORMANT (drizzle/0364, enabled_at NULL): 18 pre-fix rows exist in prod
    // until the one-time backfill runs. Arm it the day the backfill lands.
    name: "inbound-follows-duplicate-keeper",
    ownerOpe: "OPE-1352",
    label: "inbound emails repointed off rejected/merged duplicates",
    priority: "P1",
    expectedWindowHours: 24,
    lastEvidenceAt: async (db) => {
      const [r] = await db
        .select({ t: sql<number | null>`min(${events.updatedAt})` })
        .from(inboundEmails)
        .innerJoin(events, eq(events.id, inboundEmails.resultingEventId))
        .where(or(isNotNull(events.mergedInto), isNotNull(events.rejectedAsDuplicateOf)));
      return r?.t != null ? new Date(Number(r.t) * 1000) : new Date();
    },
  },
  {
    // OPE-1408 — proof the K7.4 extract-context writer still runs for URL
    // submissions. `content_length_chars` / `content_sha256_first16` were NULL on
    // every row from 2026-08-24 to ship: the writer lived only in the single-URL
    // path, the multi-source fan-out never called it, and OPE-537 (#1019) moved
    // all bare-URL traffic into the fan-out. Nothing noticed for 7 weeks.
    //
    // Demand = an inbound row whose URL was extracted (`parsed_url` set AND
    // `extraction_method` in ai/json-ld/thin — set at mark-done, AFTER the
    // persist step in the same run). Evidence = a row carrying
    // content_length_chars. The clock starts at the OLDEST demand row newer
    // than the newest evidence: keying on the newest demand instead would let a
    // steady inflow of unserved emails reset the clock forever and never fire.
    //
    // Floored at enabled_at so the ~45 pre-fix NULL rows are not demand.
    //
    // 240h, MEASURED (prod, n=60 URL-extract rows, all-time): inter-arrival
    // mean 58.4h; the largest gaps are 647h, 416h, 218h, 185h, 166h. A dead
    // writer fires 10 days after its first unserved email. A lone LEGITIMATE
    // miss (a fan-out whose URL fetch failed but whose body prose produced the
    // event still records extraction_method='ai') is cleared by the next served
    // email, and only 2 of 59 gaps exceed 240h — so a false RED needs that rare
    // miss to land right before a rare lull.
    name: "extract-context-telemetry",
    ownerOpe: "OPE-1408",
    label: "URL submissions record extract context (content_length_chars)",
    priority: "P1",
    expectedWindowHours: 240,
    lastEvidenceAt: async (db) => {
      const evidence = await maxTs(
        db,
        inboundEmails,
        inboundEmails.receivedAt,
        isNotNull(inboundEmails.contentLengthChars)
      );
      const [r] = await db
        .select({ t: sql<number | null>`min(${inboundEmails.receivedAt})` })
        .from(inboundEmails)
        .where(
          and(
            isNotNull(inboundEmails.parsedUrl),
            inArray(inboundEmails.extractionMethod, ["ai", "json-ld", "thin"]),
            // Newer than the newest evidence ⇒ unserved by construction.
            sql`${inboundEmails.receivedAt} > ${evidence ? Math.floor(evidence.getTime() / 1000) : 0}`,
            sql`${inboundEmails.receivedAt} > coalesce((select ${heartbeatProbes.enabledAt} from ${heartbeatProbes} where ${heartbeatProbes.probeName} = 'extract-context-telemetry'), 4102444800)`
          )
        );
      return r?.t != null ? new Date(Number(r.t) * 1000) : new Date();
    },
  },
  {
    // OPE-1722 — every newsletter BROADCAST (approve route, admin send, vendor
    // digest) writes one `admin_actions` row via recordNewsletterBroadcast. Two
    // lists send weekly, so silence means either the audit writer died on all
    // three doors at once or no newsletter went out at all — both worth a page.
    // 240h is MEASURED: 32 broadcasts 2026-07-31 → 11-27; since both lists
    // started (08-14) the largest gap between any two was 5.1 days (09-03 →
    // 09-09), so 10 days is ~2x it. Seeded ENABLED in drizzle/0443.
    name: "newsletter-broadcast-audit",
    ownerOpe: "OPE-1722",
    label: "Newsletter broadcasts write an admin_actions audit row",
    priority: "P1",
    expectedWindowHours: 240,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        adminActions,
        adminActions.createdAt,
        eq(adminActions.action, "newsletter.broadcast")
      ),
  },
  {
    // OPE-1743 — deploy.yml's `record-deploy` job writes production_deploys rows
    // after every production deploy (any outcome). Its step is
    // continue-on-error, so THIS probe is what catches a dead writer. Window:
    // the largest gap between successful deploys 2026-10-14 → 12-01 was 140.9h
    // (282 successful runs); 240h is ~1.7× that.
    name: "production-deploy-record",
    ownerOpe: "OPE-1743",
    label: "Production deploys recorded for DORA (deploy.yml record-deploy)",
    priority: "P1",
    expectedWindowHours: 240,
    lastEvidenceAt: (db) => maxTs(db, productionDeploys, productionDeploys.recordedAt),
  },
  {
    // OPE-1560 — organizer edits staged for review. Dormant (enabled_at NULL in
    // drizzle/0447): 7 correction links used all-time is too few to size a
    // window, so 720h is a placeholder until real rows exist.
    name: "listing-edit-proposals",
    ownerOpe: "OPE-1560",
    label: "Organizer listing edits staged for review",
    priority: "P1",
    expectedWindowHours: 720,
    lastEvidenceAt: (db) => maxTs(db, eventEditProposals, eventEditProposals.createdAt),
  },
  {
    name: "source-dispositions",
    ownerOpe: "OPE-1894",
    label: "Per-source dispositions written for routed inbound submissions",
    priority: "P1",
    // ⚠️ 30 days is a PLACEHOLDER sized from one measurement: 48 submit
    // routings in the 90 days to 2026-12-23 (37 fan-outs, 11 declines), so a
    // normal gap is days, and a month of silence means the writer stopped.
    // Every routed submission writes the record (it is written before any
    // branch returns), so this reads the stamp column directly. Seeded live
    // in drizzle/0465.
    expectedWindowHours: 30 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        inboundEmails,
        inboundEmails.sourceDispositionsAt,
        isNotNull(inboundEmails.sourceDispositions)
      ),
  },
  {
    // OPE-1834 — the occurred-sweep drafts next year's page (hidden PENDING,
    // ingestion_method auto_rollover) when an annual event ends. It produced
    // nothing for months because two gates refused every row, and nothing said
    // so. Window: the thinnest month (January 2026) had 7 eligible events end,
    // and ~58% of events already have a next-year page, so 21 days could go
    // quiet honestly; 45 days spans January into February. Seeded live in
    // drizzle/0458.
    name: "rollover-drafts",
    ownerOpe: "OPE-1834",
    label: "Next year's page drafted when an annual event ends (auto_rollover)",
    priority: "P1",
    expectedWindowHours: 45 * 24,
    lastEvidenceAt: (db) =>
      maxTs(db, events, events.createdAt, eq(events.ingestionMethod, "auto_rollover")),
  },
  {
    // OPE-479 — a published hours block written to event_days. Both creation
    // paths (admin import-url, suggest-event submit) cite the source page on
    // every day they write from it, so the newest EVENT_DAY citation is the
    // evidence the write path ran. ⚠️ 60 days is a PLACEHOLDER, not a
    // measurement: only a single-candidate extraction of a page with a weekday
    // hours block, and a source URL, writes. Re-size from the first real rows.
    // Seeded live in drizzle/0459.
    name: "published-hours-write",
    ownerOpe: "OPE-479",
    label: "Published hours blocks written to event_days with a cited source",
    priority: "P1",
    expectedWindowHours: 60 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        entityDataCitations,
        entityDataCitations.createdAt,
        eq(entityDataCitations.entityType, "EVENT_DAY")
      ),
  },
  {
    // OPE-1625 piece 4 — every test channel (Preview button, Check my
    // calendar, promoter API dry run / test key) records a test_submission_runs
    // row after its dry run. ⚠️ 30 days is a PLACEHOLDER: test traffic has never
    // been measured, because nothing recorded it before this. Re-size from the
    // first month of rows. Seeded live in drizzle/0460.
    name: "test-submission-runs",
    ownerOpe: "OPE-1625",
    label: "Organizer test submissions recorded (for the OPE-1625 measures)",
    priority: "P1",
    expectedWindowHours: 30 * 24,
    lastEvidenceAt: (db) => maxTs(db, testSubmissionRuns, testSubmissionRuns.createdAt),
  },
  {
    // OPE-1625 piece 3 — the `[TEST]` email route records one channel='email'
    // row per answered test, through /api/internal/test-submission/email. Seeded
    // dormant (drizzle/0462), armed by drizzle/0466 with the help-page line that
    // announces the route. Size the window from the first month of email rows.
    name: "test-submission-email",
    ownerOpe: "OPE-1625",
    label: "[TEST] emails to submit@ answered with a test report",
    priority: "P1",
    expectedWindowHours: 30 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        testSubmissionRuns,
        testSubmissionRuns.createdAt,
        eq(testSubmissionRuns.channel, "email")
      ),
  },
  {
    // OPE-1625 piece 2 — the "Start from a flyer or link" box on the promoter
    // portal's event form (POST /api/v1/prefill-event). Armed by drizzle/0463
    // at apply time; 30d is a starting value.
    name: "test-submission-prefill",
    ownerOpe: "OPE-1625",
    label: '"Start from a flyer or link" box fills on the promoter event form',
    priority: "P1",
    expectedWindowHours: 30 * 24,
    lastEvidenceAt: (db) =>
      maxTs(
        db,
        testSubmissionRuns,
        testSubmissionRuns.createdAt,
        eq(testSubmissionRuns.channel, "prefill")
      ),
  },
  {
    // OPE-1903 — the daily 06:00Z rail that closes unusable inbound emails
    // 60 days old (mcp-server/src/inbound/unusable-expiry.ts). Its normal
    // output is nothing at all on most days, so this is an OVERDUE probe: red
    // when a qualifying row has stayed open 48h past the day it became due.
    // The clock starts no earlier than enablement, so the backlog standing on
    // the ship date is not red before the first morning run.
    name: "inbound-60d-expiry",
    ownerOpe: "OPE-1903",
    label: "Unusable inbound emails close at 60 days",
    priority: "P1",
    expectedWindowHours: 48,
    lastEvidenceAt: async (db) => {
      const armed = await db
        .select({ enabledAt: heartbeatProbes.enabledAt })
        .from(heartbeatProbes)
        .where(eq(heartbeatProbes.probeName, "inbound-60d-expiry"))
        .limit(1);
      const since = armed[0]?.enabledAt ?? null;
      if (!since) return null; // dormant — the evaluator ignores it anyway
      const now = new Date();
      const dayMs = 24 * 3_600_000;
      const cutoff = new Date(now.getTime() - INBOUND_UNUSABLE_EXPIRY_DAYS * dayMs);
      const [oldest] = await db
        .select({ receivedAt: inboundEmails.receivedAt })
        .from(inboundEmails)
        .where(
          and(
            isNull(inboundEmails.resultingEventId),
            inArray(inboundEmails.replyKind, [...INBOUND_UNUSABLE_EXPIRY_REPLY_KINDS]),
            inArray(inboundEmails.status, [...INBOUND_UNUSABLE_EXPIRY_OPEN_STATUSES]),
            lt(inboundEmails.receivedAt, cutoff),
            sql`NOT EXISTS (SELECT 1 FROM ${adminActions}
              WHERE ${adminActions.action} = ${INBOUND_EXPIRED_ACTION}
                AND ${adminActions.targetType} = 'inbound_email'
                AND ${adminActions.targetId} = ${inboundEmails.id})`
          )
        )
        .orderBy(inboundEmails.receivedAt)
        .limit(1);
      if (!oldest?.receivedAt) return now;
      const dueAt = new Date(
        new Date(oldest.receivedAt).getTime() + INBOUND_UNUSABLE_EXPIRY_DAYS * dayMs
      );
      return demandConditionalEvidence(
        dueAt.getTime() > since.getTime() ? dueAt : since,
        null,
        now
      );
    },
  },
];

/** A probe joined to its enablement anchor + newest evidence — the input to the
 *  pure silence decision. Mirrors OPE-243's IntegrationActivity. */
export interface HeartbeatActivity {
  probe: HeartbeatProbe;
  /** Operator-set enablement time; null = dormant (never fires). */
  enabledAt: Date | null;
  lastEvidenceAt: Date | null;
}

/**
 * Pure decision: is this probe SILENT past its window? Returns null when
 * dormant (`enabledAt` null), when there's no anchor to age from, or when the
 * newest evidence is recent enough. Never throws. Mirrors
 * `assessIntegrationSilence` (OPE-243).
 */
export function assessHeartbeatSilence(a: HeartbeatActivity, now: Date): StaleRed | null {
  if (a.enabledAt === null) return null; // dormant — nothing shipped/enabled yet

  // Silence clock = newest evidence, or (if none ever) since enablement.
  const anchor = a.lastEvidenceAt ?? a.enabledAt;
  const hoursSilent = (now.getTime() - anchor.getTime()) / MS_PER_HOUR;
  if (hoursSilent <= a.probe.expectedWindowHours) return null; // producing → healthy

  const neverProduced = a.lastEvidenceAt === null;
  const days = Math.floor(hoursSilent / 24);
  const title =
    `${a.probe.label} (${a.probe.ownerOpe}): 0 evidence rows in ~${days}d ` +
    `(expected within ${Math.round(a.probe.expectedWindowHours / 24)}d of activity)` +
    (neverProduced ? " — no evidence on record since enablement" : "");

  return {
    priority: a.probe.priority,
    title,
    refKey: `heartbeat:${a.probe.name}`,
    href: HEARTBEAT_HREF,
    firstDetectedAt: anchor.toISOString(),
    hoursInRed: hoursSilent,
  };
}

/** Max heartbeat probe queries in flight at once (OPE-1573). */
export const HEARTBEAT_PROBE_CONCURRENCY = 4;

/** Join every probe to its `heartbeat_probes.enabled_at` + newest evidence. */
export async function gatherHeartbeatActivity(db: Db): Promise<HeartbeatActivity[]> {
  const anchors = await db
    .select({ probeName: heartbeatProbes.probeName, enabledAt: heartbeatProbes.enabledAt })
    .from(heartbeatProbes);
  const enabledByName = new Map(anchors.map((a) => [a.probeName, a.enabledAt ?? null]));

  // OPE-1573: bounded, not Promise.all. ~110 probes fired at once put ~110
  // requests in D1's single-threaded queue on every Overview render and every
  // stale-red scan; concurrent public renders then failed with "Requests
  // queued for too long". See src/lib/concurrency.ts.
  return mapWithConcurrency(HEARTBEAT_PROBES, HEARTBEAT_PROBE_CONCURRENCY, async (probe) => ({
    probe,
    enabledAt: enabledByName.get(probe.name) ?? null,
    lastEvidenceAt: await probe.lastEvidenceAt(db),
  }));
}

/** Assess all probes; returns the silent ones as StaleReds (healthy drop out). */
export async function assessAllHeartbeat(db: Db, now: Date): Promise<StaleRed[]> {
  const activities = await gatherHeartbeatActivity(db);
  const out: StaleRed[] = [];
  for (const a of activities) {
    const red = assessHeartbeatSilence(a, now);
    if (red) out.push(red);
  }
  return out;
}

/** Tile row for /admin/analytics. */
export type HeartbeatProbeTileRow = {
  name: string;
  label: string;
  ownerOpe: string;
  enabled: boolean;
  lastEvidenceAt: number | null; // ms-epoch
  hoursSilent: number | null;
  expectedWindowHours: number;
  silent: boolean;
};
export type HeartbeatCard = { probes: HeartbeatProbeTileRow[] };

/** Tile loader — reuses gather + assess so the tile's `silent` flag matches the
 *  digest (exactly as loadQueueDrain reuses assessQueueFreeze). */
export async function loadHeartbeat(db: Db): Promise<HeartbeatCard> {
  const now = new Date();
  const activities = await gatherHeartbeatActivity(db);
  return {
    probes: activities.map((a) => {
      const anchor = a.lastEvidenceAt ?? a.enabledAt;
      const hoursSilent = anchor === null ? null : (now.getTime() - anchor.getTime()) / MS_PER_HOUR;
      return {
        name: a.probe.name,
        label: a.probe.label,
        ownerOpe: a.probe.ownerOpe,
        enabled: a.enabledAt !== null,
        lastEvidenceAt: a.lastEvidenceAt ? a.lastEvidenceAt.getTime() : null,
        hoursSilent,
        expectedWindowHours: a.probe.expectedWindowHours,
        silent: assessHeartbeatSilence(a, now) !== null,
      };
    }),
  };
}
