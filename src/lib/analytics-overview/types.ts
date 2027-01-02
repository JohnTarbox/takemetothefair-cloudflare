import type { Measurement } from "./render-state";
/**
 * Public types + value constants for the /admin/analytics Overview snapshot.
 *
 * These are the cards, deltas, and snapshot shapes consumed by the admin
 * analytics page. No DB logic lives here — only types, the small value
 * constants, and the WindowKey type guard.
 */

import type { BingIndexNowQuota } from "@/lib/bing-webmaster";
import type { KpiName } from "@/lib/kpi-thresholds";
import type { KpiStateRow } from "@/lib/kpi-states";

export const ENHANCED_PROFILE_PRICE_USD = 29;

export type WindowKey = "1d" | "7d" | "30d" | "90d";
export const WINDOW_KEYS: WindowKey[] = ["1d", "7d", "30d", "90d"];

export function isWindowKey(value: string | undefined): value is WindowKey {
  return value === "1d" || value === "7d" || value === "30d" || value === "90d";
}

export type Trend = "up" | "down" | "flat";

export type Delta = {
  current: number;
  previous: number;
  trend: Trend;
  windowDays: number;
};

export type SearchVisibilityCard =
  | {
      ok: true;
      current: number;
      previous: number;
      trend: Trend;
      windowDays: number;
      /** OPE-1347 #5 — inclusive YYYY-MM-DD dates requested from GSC. */
      window: { start: string; end: string };
      // BWT companion clicks. Bing's API only exposes aggregate query stats
      // (no day-windowed totals), so we surface BWT clicks as a footer hint
      // rather than fold them into the day-bucketed GSC trend. null when
      // BWT is misconfigured or returned an error — non-fatal, the GSC
      // headline still renders.
      bingTotal: number | null;
    }
  | { ok: false; reason: string };

export type ConversionsCard = Delta & {
  /**
   * OPE-1131 — the count, stale when the first-party beacon stopped admitting
   * rows (MAX(analytics_events.timestamp)). A silent beacon otherwise reads as
   * a quiet week.
   */
  currentMeasured: import("./render-state").Measurement<number>;
};

export type CatalogGrowthCard = {
  totals: {
    events: number;
    venues: number;
    vendors: number;
    total: number;
    promoters: number;
    users: number;
    eventVendorLinks: number;
  };
  newInWindow: number;
  newInPriorWindow: number;
  trend: Trend;
  windowDays: number;
};

export type EnhancedProfileRevenueCard = {
  payingVendors: number;
  annualizedUsd: number;
  newInWindow: number;
  newInPriorWindow: number;
  trend: Trend;
  windowDays: number;
};

export type SiteHealthCard = {
  errors: number;
  warnings: number;
  notices: number;
  total: number;
};

export type IndexNowCard = {
  /**
   * OPE-808 — the success rate as a MEASUREMENT, which can decline to be a
   * number. With zero attempts the rate is undefined, not 0% and not 100%;
   * the old boolean-ish fallback returned both, on different page loads, from
   * the same data.
   */
  todayRate: Measurement<number>;
  /**
   * Last date Bing was actually contacted (`success`/`failure`) — a `skipped`
   * row is the breaker declining to send. Renders as "paused since ...".
   */
  lastAttemptAt: string | null;
  /**
   * OPE-1161 A3 — every row logged today, including breaker `skipped` deferrals.
   * Kept for callers; the tile's big number is `todayAttempts`.
   */
  todaySubmissions: number;
  /** OPE-1161 A3 — rows where Bing was actually contacted today (success + failure). */
  todayAttempts: number;
  /**
   * OPE-1161 A3 — the kill-switch as READ from KV (`indexnow:paused`), not
   * inferred from the last send date. `unknown` when the read failed or there
   * is no KV binding.
   */
  pause: { state: "paused" | "active" | "unknown"; note: string | null };
  todaySuccessRate: number; // 0..1 — over attempts (success+failure); 0 when only deferrals (OPE-243)
  todayFailures: number;
  todayDeferred: number; // OPE-243 — breaker-skipped (paused/latched) rows; deferral != success
  quota: BingIndexNowQuota | null;
  quotaError?: string;
};

export type RecentErrorsCard = {
  last24hCount: number;
  topSources: Array<{ source: string; count: number }>;
};

export type BlogCoverageCard = {
  events: { uncovered: number; total: number };
  vendors: { uncovered: number; total: number };
  venues: { uncovered: number; total: number };
  totalUncovered: number;
  totalEntities: number;
};

export type RecommendationsSummaryCard = {
  totalItems: number;
  totalRules: number;
  // Highest severity present in the active set, or null if zero items.
  // Drives the card's border/icon color.
  maxSeverity: "red" | "yellow" | "blue" | null;
  /** OPE-1131 — the actionable count, stale when the scanner stopped. */
  actionableMeasured: import("./render-state").Measurement<number>;
  redCount: number;
  yellowCount: number;
  blueCount: number;
  // Actionable subset: red items (always urgent) + yellow items in T1/T2
  // tier rules (high-impact opportunities). Excludes T3 yellow which is
  // content-quality noise at scale (~3.5k items). The card surfaces this
  // as the headline number; the raw totalItems goes in the footer.
  actionableCount: number;
};

// §10.3 widgets ────────────────────────────────────────────────

export type SiteCtrCard =
  | {
      ok: true;
      clicks: number;
      impressions: number;
      /** @deprecated OPE-1131 — read `ctrMeasured`; this is 0 over no impressions. */
      ctr: number;
      /** OPE-1131 — undefined over no impressions, truncated over a capped query sample. */
      ctrMeasured: import("./render-state").Measurement<number>;
      trend: Trend;
      previousCtr: number;
      /** OPE-1347 #4 — undefined over a prior window with no data. */
      previousMeasured: import("./render-state").Measurement<number>;
      /** OPE-1347 — inclusive YYYY-MM-DD bounds of the measured window, for the label. */
      windowStart: string;
      windowEnd: string;
    }
  | { ok: false; reason: string };

/**
 * §6.3 conversion rate: outbound ticket/application clicks per organic
 * search session. Numerator is the same `analyticsEvents` count the
 * row-1 "Conversions" card shows (CONVERSION_EVENT_NAMES); denominator is
 * GA4 sessions filtered to `sessionMedium='organic'`. Window ends 48h ago
 * to avoid GA4-finalization-lag flips.
 *
 * `sessions` is null when GA4 returns an error or no organic traffic — in
 * that case `rate` is also null and the card renders "—".
 */
export type ConversionRateCard = {
  conversions: number;
  sessions: number | null;
  /** @deprecated OPE-1131 — read `rateMeasured`; null here conflates two causes. */
  rate: number | null;
  /** OPE-1131 — unavailable (GA4 failed) vs undefined-rate (no sessions). */
  rateMeasured: import("./render-state").Measurement<number>;
  /** OPE-1165 — true once `conversions` counts ORGANIC clicks only. */
  organicBasis: boolean;
  /** OPE-1658 — organic "Official Event Website" fallback clicks (ctaSource=source_url). */
  officialSiteClicks: number | null;
  /** OPE-1658 — official_site_click_rate: those clicks ÷ the same organic sessions. Value only. */
  officialSiteRateMeasured: import("./render-state").Measurement<number>;
  windowDays: number;
  /** ISO date string for the window end so the tooltip can show the lag. */
  windowEndDate: string;
};

/**
 * Account engagement rate (renamed from the old multi-numerator "conversion
 * rate"). Tracks the Enhanced-Profile funnel signal: vendor-claim completions
 * + event favorites + contact-form clicks, divided by total first-party
 * analytics events in the window.
 */
export type AccountEngagementCard = {
  signals: number;
  sessions: number;
  /** @deprecated OPE-1131 — read `rateMeasured`; this is 0 over no events. */
  rate: number;
  /** OPE-1131 — undefined when no first-party events were recorded. */
  rateMeasured: import("./render-state").Measurement<number>;
  windowDays: number;
  breakdown: { vendor_claims: number; event_favorites: number; contact_clicks: number };
};

/**
 * Brand vs non-brand split. Brand-keyword list is configurable but defaults
 * to the variants of the site name. % is by clicks (impressions also tracked).
 */
export type BrandVsNonBrandCard =
  | {
      ok: true;
      brand_clicks: number;
      brand_impressions: number;
      non_brand_clicks: number;
      non_brand_impressions: number;
      /** @deprecated OPE-1131 — read `brandShareMeasured`; 0 over no clicks. */
      brand_share: number; // 0..1
      /** OPE-1131 — undefined over no clicks, truncated over a capped query sample. */
      brandShareMeasured: import("./render-state").Measurement<number>;
      windowDays: number;
    }
  | { ok: false; reason: string };

/** Sitemap quality ratio: rows passing the completeness gate / total. */
export type SitemapQualityCard = {
  /** OPE-808 — pass rate that can decline to be a number. */
  overallRate: Measurement<number>;
  vendors: { pass: number; total: number };
  events: { pass: number; total: number };
  overall_pass_rate: number; // 0..1
  threshold: number;
};

/**
 * OPE-83 — render-fault health tile. Sourced from the OPE-81 `fault_signatures`
 * ledger (all rows) + a windowed slice of `error_logs`. Every ratio is nullable
 * so a cold ledger (or an un-instrumented metric) renders "—"/"n/a" instead of
 * NaN — same nullable-metric convention as ConversionRateCard.
 */
export type RenderFaultHealthCard = {
  totalSignatures: number;
  openSignatures: number; // status proposed|filed|regressed
  autoDetectedPct: number | null; // signatures with ope_id set / total (pipeline-filed share); null if 0 sigs
  meanTimeToDetectHours: number | null; // avg(filedAt - firstSeen) over filed rows; null if none filed
  serverMessagePct: number | null; // OPE-1161 A2 — server-render rows / render-fault rows (server-render + client) in window; null if 0
  // Dedup collapse: 1 - (distinct signatures / total occurrences summed). The
  // share of raw occurrences the ledger folded away — HIGH is healthy (a hot
  // page's thousands of crashes collapse to one signature). Informative inverse
  // of the design doc's "duplicate-file rate", which is ~0 by construction (the
  // ledger files once per signature). Null if 0 occurrences.
  dedupCollapseRate: number | null;
  recurrenceRate: number | null; // regressed / (done + regressed); null if none ever done
  guardCoveragePct: number | null; // NOT YET INSTRUMENTED → always null (render "n/a")
  windowDays: number;
};

/** Time-to-index summary computed from time_to_index_log. */
export type TimeToIndexCard = {
  /**
   * Rows the statistics were computed over — the SAMPLE, capped at
   * `sampleCap`. ⚠️ OPE-808: this used to be rendered as the resolved count.
   * It is a LIMIT. `resolvedTotal` is the population.
   */
  resolved: number;
  /** True population of resolved rows (5,501 on 2026-09-05 vs a 1,000 sample). */
  resolvedTotal: number;
  sampleCap: number;
  /** The sample hit the cap AND the population exceeds it. */
  truncated: boolean;
  /**
   * Last date the feed ADMITTED a row (`indexnow_submitted_at`), not the last
   * date anything in it changed. Frozen at 2026-06-13 while `first_crawl_at`
   * keeps advancing — which is why the median climbs on its own.
   */
  feedLastAt: string | null;
  feedStale: boolean;
  unresolved: number;
  median_seconds: number | null;
  p90_seconds: number | null;
  avg_seconds: number | null;
};

/** This week's actions: last 7 days of admin_actions ordered by recency. */
export type ThisWeeksActionsCard = {
  count: number;
  actions: Array<{
    action: string;
    actorUserId: string | null;
    targetType: string;
    targetId: string;
    createdAt: number; // ms-epoch
  }>;
};

/** 90-day per-KPI mini sparkline strip. */
export type KpiSparklineStrip = {
  searchVisibility: SparklineSeries;
  conversions: SparklinePoint[];
  publishing: SparklinePoint[];
};

export type SparklinePoint = { date: string; value: number };

/**
 * OPE-1131 — a daily series that can say it was never fetched. The GSC loaders
 * return a zero-filled series on failure so the chart still draws; without this
 * tag the card summed those zeros into a "0" total captioned "through <today>".
 */
export type SparklineSeries = SparklinePoint[] & { unavailableReason?: string };

export type ActivityEntry = {
  // ms-epoch
  ts: number;
  kind: "admin" | "indexnow" | "conversion";
  description: string;
  href?: string;
  actor?: string | null;
};

/** OPE-247 — one work queue's drain row for the /admin/analytics tile. */
export type QueueDrainTileRow = {
  queueName: string;
  label: string;
  depth: number;
  inflow7d: number;
  /** null = outflow not yet computable (inbound queue before snapshot history). */
  outflow7d: number | null;
  /** trailing-7d outflow ÷ inflow; null when inflow 0 or outflow unknown. */
  drainRatio7d: number | null;
  /** OPE-1131 — figures this queue cannot compute, and why (see QueueDrainRow). */
  unmeasured?: { flows?: string; depth?: string };
  /**
   * OPE-2017 — why this queue is measured but can never go FROZEN/SLOW
   * (`QueueFlow.alarmExemption`). Shown on the tile, because once flows are
   * measured the `unmeasured.flows` text that used to say so is gone.
   */
  alarmExemption?: string;
  /** True only for zero outflow — see `drainState`. */
  frozen: boolean;
  /**
   * OPE-1161 E17 — `frozen` (nothing closed) vs `slow` (closing, but under the
   * 14-day drain ratio), from the same detector and thresholds as the alert.
   */
  drainState: "frozen" | "slow" | null;
};
export type QueueDrainCard = {
  queues: QueueDrainTileRow[];
};

export type OverviewSnapshot = {
  window: WindowKey;
  generatedAt: Date;
  searchVisibility: SearchVisibilityCard;
  conversions: ConversionsCard;
  catalogGrowth: CatalogGrowthCard;
  enhancedProfileRevenue: EnhancedProfileRevenueCard;
  siteHealth: SiteHealthCard;
  indexnow: IndexNowCard;
  recentErrors: RecentErrorsCard;
  recommendations: RecommendationsSummaryCard;
  blogCoverage: BlogCoverageCard;
  publishingSparkline: SparklinePoint[];
  activity: ActivityEntry[];
  // §10.3 additions
  siteCtr: SiteCtrCard;
  conversionRate: ConversionRateCard;
  brandVsNonBrand: BrandVsNonBrandCard;
  sitemapQuality: SitemapQualityCard;
  timeToIndex: TimeToIndexCard;
  renderFaultHealth: RenderFaultHealthCard;
  /** OPE-247 — per-queue inflow/outflow/depth/drain-ratio. */
  queueDrain: QueueDrainCard;
  /** OPE-246 — post-ship first-evidence heartbeat probe status. */
  heartbeat: import("@/lib/heartbeat").HeartbeatCard;
  thisWeeksActions: ThisWeeksActionsCard;
  kpiStrip90d: KpiSparklineStrip;
  // §6.3 additions
  accountEngagement: AccountEngagementCard;
  kpiStates: Map<KpiName, KpiStateRow>;
  actionQueue: ActionQueueEntry[];
  /** OPE-1161 E16 — YELLOW KPIs held out of the queue because they were RED in the last 7 days. */
  actionQueueSuppressed: KpiName[];
};

/** OPE-78 — SLA state of an action-queue item vs. its age-in-red threshold.
 *  `red` = breached (== the Move-1 alert trigger); `amber` = approaching;
 *  `green` = within window; `none` = no first-detected stamp (e.g. rec rules). */
export type ActionQueueSla = "red" | "amber" | "green" | "none";

/** §6.3 action-queue entry — one row in the prioritized action panel. */
export type ActionQueueEntry = {
  priority: "P0" | "P1";
  /** OPE-246 — "heartbeat" entries are synthesized from silent first-evidence
   *  probes and injected into the auto-file rail (fingerprint cpi:heartbeat:<probe>).
   *  OPE-1636 — "feed" entries are the top feed fault family once it clears the
   *  auto-file threshold (fingerprint cpi:feed:<family>; refKey = the family id). */
  source: "kpi" | "recommendation" | "heartbeat" | "feed";
  title: string;
  effort: string;
  href: string;
  /** ISO date string for the "first detected" stamp (KPI entries only). */
  firstDetectedAt: string | null;
  /** KPI name when source='kpi'; rule key when source='recommendation'. */
  refKey: string;
  /** OPE-78 — hours the item has been red (now − firstDetectedAt); null when
   *  there is no first-detected stamp. Exposed so Move 1 (alert) + Move 2
   *  (auto-file) read one field instead of each recomputing age. */
  hoursInRed: number | null;
  /** OPE-78 — SLA chip state derived from hoursInRed vs the per-priority
   *  threshold (same thresholds Move 1 alerts on). */
  slaStatus: ActionQueueSla;
};
