import { requireAdmin } from "@/lib/require-admin";
import { Fragment } from "react";
import Link from "next/link";
import { normalizeHealthMessageKey } from "@/lib/site-health-group-key";
import {
  bingPagesIndexed,
  bingScanIssueCount,
  bingWeekTotal,
  indexNowChip,
  indexNowCount,
  type BingReport,
  bingActionInputsUnmeasured,
  bingSubmittedUrlCount,
} from "@/lib/analytics-overview/bing-tiles";
import {
  freshness,
  measurementText,
  sparklineTotal,
  unavailable,
  type Measurement,
} from "@/lib/analytics-overview/render-state";
import type { TileId } from "@/lib/analytics-overview/tile-definitions";
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  BarChart3,
  CheckCircle2,
  ClipboardList,
  DollarSign,
  FileText,
  MessageSquare,
  Search,
  Sparkles,
  TrendingUp,
  ExternalLink,
} from "lucide-react";
import { count, desc, eq, gte, sql } from "drizzle-orm";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { IndexNowKillSwitchToggle } from "@/components/admin/indexnow-kill-switch-toggle";
import { TileInfo } from "@/components/admin/tile-info";
import { getCloudflareDb, getCloudflareEnv, getCloudflareRateLimitKv } from "@/lib/cloudflare";
import {
  checkIndexNowBreaker,
  readIndexNowPauseForDisplay,
  type BreakerState,
} from "@/lib/indexnow-breaker";
import { analyticsEvents, bingDailyMetrics, indexnowSubmissions } from "@/lib/db/schema";
import {
  BingApiError,
  BingConfigError,
  getQueryStats,
  getPageStats,
  getCrawlStats,
  getSiteScanIssues,
  getIndexNowQuota,
  getTrafficStats,
  getSitemaps,
  type BingQueryRow,
  type BingPageRow,
  type BingCrawlStatsRow,
  type BingSiteScanIssue,
  type BingIndexNowQuota,
  type BingTrafficStatsRow,
  type BingSitemap,
} from "@/lib/bing-webmaster";
import {
  ScApiError,
  ScConfigError,
  getSiteSearchQueries,
  getSitePropertyTotals,
  getSitemapStatus,
  type SitePropertyTotals,
  type SiteSearchQueriesResult,
  type SitemapStatus,
} from "@/lib/search-console";
import { MilestoneEChart } from "@/components/admin/charts/admin-charts";
import { toMilestonePoints, type GscMilestonePoint } from "@/lib/charts/milestone-points";
import { rollingWindowTotals, type WindowTotal } from "@/lib/analytics/derive-gsc-milestones";
import { formatDateOnly, formatTimestampForServer } from "@/lib/datetime";
import {
  isWindowKey,
  loadOverviewSnapshot,
  WINDOW_KEYS,
  type ActionQueueEntry,
  type ActivityEntry,
  type OverviewSnapshot,
  type SparklinePoint,
  type Trend,
  type WindowKey,
} from "@/lib/analytics-overview";
import { gscWindowRange, windowDays } from "@/lib/analytics-overview/shared";
import { chartDaysForWindow, chartPointsSince } from "@/lib/analytics-overview/window-series";
import { INDEXNOW_SUBMISSION_RETENTION_DAYS } from "@takemetothefair/constants";
import type { SiteHealthVerdict, InstrumentReading } from "@/lib/site-health-unified/verdict";
import { ENGAGEMENT_WINDOW_DAYS } from "@/lib/site-health-unified/engagement";
import {
  KPI_THRESHOLDS,
  formatKpiValue,
  formatStaleAge,
  type KpiName,
  type KpiState,
} from "@/lib/kpi-thresholds";
import { isExpectedNonIndexing } from "@/lib/site-health-classify";
import { CATALOG_BASIS_NOTE } from "@/lib/analytics-overview/catalog-basis";
import { resolveTabAlias } from "@/lib/analytics-overview/tab-aliases";
import { notFound, redirect } from "next/navigation";
import {
  parseRulePage,
  ruleRowWindow,
  RULE_PAGE_SIZE,
  sortRuleRowsByLabel,
} from "@/lib/recommendations/rule-row-window";
import {
  AEO_BUCKET_LABELS,
  aeoBadgeColor,
  Ga4ApiError,
  Ga4ConfigError,
  getAeoReferrals,
  getFacebookTrafficSafe,
  TRAFFIC_SOURCE_LIMIT,
  type AeoReferralsResult,
  type FacebookTrafficSummary,
  type Ga4Env,
} from "@/lib/ga4";
import { safeHref } from "@takemetothefair/utils";
import { FacebookIcon } from "@/components/icons/brand-icons";
import { computeContactScorecard, type ContactScorecard } from "@takemetothefair/db-schema";
import { loadAiReferralReport, type AiReferralReport } from "@/lib/analytics/ai-referrals-read";

export const dynamic = "force-dynamic";

const TABS = [
  { key: "overview", label: "Overview" },
  { key: "recommendations", label: "Recommendations" },
  { key: "google", label: "Google" },
  { key: "bing", label: "Bing" },
  { key: "site-health", label: "Site Health" },
  { key: "first-party-events", label: "First-party events" },
  { key: "indexnow", label: "IndexNow" },
] as const;

type TabKey = (typeof TABS)[number]["key"];

function isTabKey(value: string | undefined): value is TabKey {
  return TABS.some((t) => t.key === value);
}

type PageProps = {
  searchParams: Promise<{
    tab?: string;
    window?: string;
    // IndexNow tab filters — only consumed by IndexNowTab. Other tabs ignore.
    indexnow_limit?: string;
    indexnow_source?: string;
    // OPE-1574 — Recommendations tab: focus one rule and page its rows.
    rule?: string;
    rpage?: string;
  }>;
};

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

function fmtUsd(n: number): string {
  return `$${n.toLocaleString("en-US")}`;
}

export default async function AdminAnalyticsPage({ searchParams }: PageProps) {
  await requireAdmin();
  const params = await searchParams;
  // OPE-1347 #7 — an unknown tab used to fall through to Overview silently, so
  // `?tab=first-party` showed the wrong page with no hint. A missing tab is
  // still Overview; a known near-miss redirects to its slug; anything else is
  // a real not-found.
  const tabParam = typeof params.tab === "string" ? params.tab : undefined;
  const aliased = tabParam ? resolveTabAlias(tabParam) : undefined;
  if (aliased) {
    const q = new URLSearchParams({ tab: aliased });
    if (typeof params.window === "string") q.set("window", params.window);
    redirect(`/admin/analytics?${q.toString()}`);
  }
  if (tabParam !== undefined && !isTabKey(tabParam)) notFound();
  const tab: TabKey = isTabKey(tabParam) ? tabParam : "overview";
  const window: WindowKey = isWindowKey(params.window) ? params.window : "7d";

  return (
    <div>
      <div className="flex items-center justify-between mb-6 flex-wrap gap-3">
        <h1 className="text-2xl font-bold text-foreground">Analytics</h1>
        {/* OPE-1347 rework — the Google tab now honours the window, so it gets
            the selector too (links keep the tab). */}
        {tab === "google" && <WindowSelector currentWindow={window} tab="google" />}
        {tab === "overview" && (
          <div className="flex items-center gap-3">
            <WindowSelector currentWindow={window} />
            <Link
              prefetch={false}
              href="/admin/diagnostics"
              className="inline-flex items-center gap-1.5 text-sm text-royal hover:text-navy"
            >
              Diagnostics <ArrowRight className="w-3.5 h-3.5" />
            </Link>
            <Link
              prefetch={false}
              href="/admin/analytics/ga4"
              className="inline-flex items-center gap-1.5 text-sm text-royal hover:text-navy"
            >
              GA4 dashboard <ArrowRight className="w-3.5 h-3.5" />
            </Link>
            <Link
              prefetch={false}
              href="/admin/analytics/automation"
              className="inline-flex items-center gap-1.5 text-sm text-royal hover:text-navy"
            >
              Automation candidates <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </div>
        )}
      </div>

      <TabBar currentTab={tab} />

      {tab === "overview" && <OverviewTab window={window} />}
      {tab === "recommendations" && (
        <RecommendationsTab
          focusRuleId={typeof params.rule === "string" ? params.rule : undefined}
          focusPage={parseRulePage(typeof params.rpage === "string" ? params.rpage : undefined)}
        />
      )}
      {tab === "google" && <GoogleTab window={window} />}
      {tab === "bing" && <BingTab />}
      {tab === "site-health" && <SiteHealthTab />}
      {tab === "first-party-events" && <FirstPartyEventsTab />}
      {tab === "indexnow" && (
        <IndexNowTab limit={params.indexnow_limit} source={params.indexnow_source} />
      )}
    </div>
  );
}

// ─── Overview triage dashboard ──────────────────────────────────────

async function loadAeoReferralsSafe(env: Ga4Env): Promise<AeoReferralsResult | null> {
  // AEO data is informational; surface as a soft empty state rather than
  // breaking the whole overview if GA4 is misconfigured or rate-limited.
  try {
    return await getAeoReferrals(env);
  } catch (e) {
    if (e instanceof Ga4ConfigError || e instanceof Ga4ApiError) return null;
    return null;
  }
}

async function OverviewTab({ window }: { window: WindowKey }) {
  const db = getCloudflareDb();
  const env = getCloudflareEnv();
  const [snapshot, aeo, fb, contacts, aiReferrals] = await Promise.all([
    loadOverviewSnapshot(db, env, window),
    loadAeoReferralsSafe(env),
    getFacebookTrafficSafe(env),
    loadContactScorecardSafe(db),
    loadAiReferralReportSafe(db, env),
  ]);
  const chartDays = chartDaysForWindow(windowDays(window));
  // indexnow_submissions keeps 30 days, so a 90-day chart could never fill.
  const publishingDays = Math.min(chartDays, INDEXNOW_SUBMISSION_RETENTION_DAYS);
  const searchPoints = chartPointsSince(snapshot.kpiStrip90d.searchVisibility, chartDays);

  return (
    <>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <SearchVisibilityCard snapshot={snapshot} />
        <ConversionsCard snapshot={snapshot} />
        <CatalogGrowthCard snapshot={snapshot} />
        <RevenueCard snapshot={snapshot} />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <RecommendationsSummaryCardView snapshot={snapshot} />
        <SiteHealthCardView snapshot={snapshot} />
        <IndexNowCardView snapshot={snapshot} />
        <RecentErrorsCardView snapshot={snapshot} />
      </div>

      {/* OPE-83 — render-fault health (OPE-81 ledger + error_logs). Sits with the
          health row; wider tile since it surfaces six labeled KPIs. */}
      <div className="mb-6">
        <RenderFaultHealthCardView snapshot={snapshot} />
      </div>

      {/* OPE-247 — per-queue drain ratios (inflow vs outflow). A frozen queue
          (backlog with 0 outflow/7d) turns red here AND escalates through the
          OPE-75 stale-red digest. */}
      <div className="mb-6">
        <QueueDrainRatiosCardView snapshot={snapshot} />
      </div>

      {/* OPE-246 — post-ship first-evidence heartbeat. A probe that has gone
          silent (0 evidence past its window) turns red here, escalates via the
          OPE-75 digest, AND is auto-proposed as a defect OPE (OPE-76 rail). */}
      <div className="mb-6">
        <HeartbeatProbesCardView snapshot={snapshot} />
      </div>

      {/* §10.3 KPI quartet — site CTR, conversion rate, brand split, sitemap quality —
          plus OPE-1658's value-only official-site click rate beside conversion.
          State coloring (GREEN/YELLOW/RED) added in §6.3 — see kpiCardState helper. */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <SiteCtrCardView snapshot={snapshot} />
        <ConversionRateCardView snapshot={snapshot} />
        <OfficialSiteClickRateCardView snapshot={snapshot} />
        <BrandVsNonBrandCardView snapshot={snapshot} />
        <SitemapQualityCardView snapshot={snapshot} />
      </div>

      {/* §6.3: account engagement (renamed from old multi-numerator
          "conversion rate") — preserved as Enhanced-Profile funnel signal.
          AEO referrals card sits alongside as the leading-indicator for
          AI-engine citation pickup. */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <AccountEngagementCardView snapshot={snapshot} />
        <AeoReferralsCardView aeo={aeo} />
        <FacebookReferralsCardView summary={fb} />
        <ContactScorecardCardView card={contacts} />
      </div>

      {/* OPE-1938 — monthly visitors + outbound clicks from AI assistants. */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <AiAssistantReferralsCardView report={aiReferrals} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-6">
        <TimeToIndexCardView snapshot={snapshot} />
        <ActionQueueCardView snapshot={snapshot} />
      </div>

      <div className="mb-6">
        <RecentActivityCardView snapshot={snapshot} />
      </div>

      <BlogCoverageCardView snapshot={snapshot} />

      {/* OPE-1602 item 7 — one row of charts that follows the window selector,
          replacing a fixed 30-day row and a fixed 90-day row. */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 mb-6">
        <SparklineCard
          title={`Search visibility (last ${chartDays} days)`}
          tileId="overview.search-visibility-trend"
          subtitle={`Daily Google search clicks · source: GSC${throughCaption(searchPoints)}`}
          points={searchPoints}
          colorClass="stroke-violet-600"
          fillClass="fill-violet-100"
        />
        <SparklineCard
          title={`Conversions (last ${chartDays} days)`}
          tileId="overview.conversions-trend"
          subtitle="Daily outbound ticket + application clicks · source: D1 analytics_events"
          points={chartPointsSince(snapshot.kpiStrip90d.conversions, chartDays)}
          colorClass="stroke-blue-600"
          fillClass="fill-blue-100"
        />
        <SparklineCard
          title={`Publishing activity (last ${publishingDays} days)`}
          tileId="overview.publishing-trend"
          pausedReason={
            snapshot.indexnow.pause.state === "paused"
              ? "IndexNow paused (kill-switch set) — nothing is sent"
              : undefined
          }
          subtitle="Successful IndexNow submissions per day · source: D1 indexnow_submissions"
          points={chartPointsSince(snapshot.publishingSparkline, publishingDays)}
          feed="indexnow_submissions"
          colorClass="stroke-emerald-600"
          fillClass="fill-emerald-100"
        />
      </div>

      {/* Analyst cross-cutting fix (2026-05-29): split activity feed into
          two cards. Two audiences, two decision types:
          - User-side: conversion events (outbound_ticket_click,
            outbound_application_click) tell us "is the catalog actually
            driving clicks?" — relevant to content + outreach decisions.
          - Operator-side: admin actions + IndexNow pings show what the
            ops team is doing or what auto-pipelines are firing —
            relevant to triage + workflow decisions.
          Mixing them masked low-volume signals on either side. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <ActivityFeedCard
          title="User activity"
          tileId="overview.user-activity"
          subtitle="Visitor clicks on ticket / application URLs"
          activity={snapshot.activity.filter((a) => a.kind === "conversion")}
        />
        <ActivityFeedCard
          title="Operator activity"
          tileId="overview.operator-activity"
          subtitle="Admin actions + high-priority IndexNow"
          activity={snapshot.activity.filter((a) => a.kind === "admin" || a.kind === "indexnow")}
        />
      </div>

      <KpiStatusLegend />

      <p className="text-xs text-muted-foreground mt-4">
        Window: {window} · Generated {formatTimestampForServer(snapshot.generatedAt)} · Page-level
        cache up to 10 min on each underlying source
      </p>
    </>
  );
}

function KpiStatusLegend() {
  // Legend for the badge glyphs used on KPI cards (KPI_STATE_STYLES).
  // Surfaces meanings of ◯ / ⚠ / ⛔ / 🕒 so the dashboard isn't a puzzle
  // for first-time viewers.
  return (
    <div className="mt-6 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">KPI status:</span>
      <span aria-label="On target">◯ on target</span>
      <span aria-label="Below target">⚠ below target</span>
      <span aria-label="Action required">⛔ action required</span>
      <span aria-label="Data feed stale">🕒 data feed stale</span>
    </div>
  );
}

function WindowSelector({
  currentWindow,
  tab = "overview",
}: {
  currentWindow: WindowKey;
  tab?: "overview" | "google";
}) {
  return (
    <div className="inline-flex items-center bg-muted rounded-lg p-1 text-xs">
      {WINDOW_KEYS.map((w) => {
        const active = w === currentWindow;
        return (
          <Link
            prefetch={false}
            key={w}
            href={
              tab === "overview"
                ? `/admin/analytics?window=${w}`
                : `/admin/analytics?tab=${tab}&window=${w}`
            }
            className={`px-2.5 py-1 rounded-md font-medium ${
              active
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {w}
          </Link>
        );
      })}
    </div>
  );
}

function deltaPct(current: number, previous: number): number | null {
  if (previous === 0) return current === 0 ? 0 : null;
  return ((current - previous) / previous) * 100;
}

function TrendBadge({
  trend,
  current,
  previous,
}: {
  trend: Trend;
  current: number;
  previous: number;
}) {
  const pct = deltaPct(current, previous);
  const colorClass =
    trend === "up" ? "text-green-700" : trend === "down" ? "text-red-700" : "text-muted-foreground";
  const Icon = trend === "up" ? ArrowUp : trend === "down" ? ArrowDown : ArrowRight;
  const label = pct === null ? "vs prior" : `${pct >= 0 ? "+" : ""}${pct.toFixed(0)}% vs prior`;
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium ${colorClass}`}>
      <Icon className="w-3 h-3" /> {label}
    </span>
  );
}

// §6.3 KPI state → border / badge / aria-label mapping. INDETERMINATE
// produces no border or badge so the card looks visually identical to the
// pre-§6.3 version (graceful degradation when data isn't flowing).
const KPI_STATE_STYLES: Record<
  KpiState,
  { border: string; badge: string | null; ariaLabel: string }
> = {
  GREEN: { border: "border-l-4 border-l-emerald-500", badge: "◯", ariaLabel: "On target" },
  YELLOW: { border: "border-l-4 border-l-amber-400", badge: "⚠", ariaLabel: "Below target" },
  RED: { border: "border-l-4 border-l-red-500", badge: "⛔", ariaLabel: "Action required" },
  // STALE = data feed is broken (older than the per-KPI SLA). Distinct from
  // RED (a real value below threshold) — STALE means the value can't be
  // trusted at all. Orange chosen so it reads as urgent without colliding
  // with RED's "value-too-low" semantics.
  STALE: { border: "border-l-4 border-l-orange-500", badge: "🕒", ariaLabel: "Data feed stale" },
  INDETERMINATE: { border: "", badge: null, ariaLabel: "No data yet" },
};

function KpiCard({
  title,
  value,
  icon,
  iconColor,
  href,
  footer,
  state,
  actionPrompt,
  tileId,
  measurement,
}: {
  title: string;
  /** OPE-1159 — required, so a new KPI card cannot ship without a definition. */
  tileId: TileId;
  /** OPE-1159 — this tile's render state, echoed in its tooltip when not `ok`. */
  measurement?: Measurement<unknown> | null;
  value: React.ReactNode;
  icon: React.ReactNode;
  iconColor: string;
  href?: string;
  footer?: React.ReactNode;
  state?: KpiState;
  /** Surfaced under the value when state === RED. Effort string from kpi-thresholds. */
  actionPrompt?: string;
}) {
  const stateStyle = state ? KPI_STATE_STYLES[state] : null;
  const cardClass = `h-full ${stateStyle?.border ?? ""}`.trim();
  const inner = (
    <Card className={cardClass}>
      <CardContent className="p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">
              {title} <TileInfo id={tileId} title={title} measurement={measurement} />
            </p>
            <p className="text-3xl font-bold text-foreground mt-2 tabular-nums">{value}</p>
            {(state === "RED" || state === "STALE") && actionPrompt && (
              <p
                className={`text-xs mt-1 font-medium ${state === "STALE" ? "text-orange-600" : "text-red-600"}`}
              >
                {actionPrompt}
              </p>
            )}
            {footer && <div className="mt-2">{footer}</div>}
          </div>
          <div className="flex flex-col items-end gap-1 shrink-0">
            {stateStyle?.badge && (
              <span
                aria-label={stateStyle.ariaLabel}
                className="text-base leading-none"
                title={stateStyle.ariaLabel}
              >
                {stateStyle.badge}
              </span>
            )}
            <div className={`w-10 h-10 rounded-lg flex items-center justify-center ${iconColor}`}>
              {icon}
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
  if (href) {
    return (
      <CardLink href={href} label={title} className="h-full">
        {inner}
      </CardLink>
    );
  }
  return inner;
}

/**
 * OPE-1159 — a whole-card link that leaves room for the ⓘ.
 *
 * These cards used to be wrapped in a `<Link>`, and a tooltip button inside an
 * `<a>` is invalid HTML — and a tap on it navigated away. The link is now an
 * overlay stretched over the card; `InfoTip` sits above it (`z-10`), so the
 * whole card still clicks through and the ⓘ still opens.
 */
function CardLink({
  href,
  label,
  className,
  children,
}: {
  href: string;
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`relative block hover:opacity-90 transition-opacity ${className ?? ""}`.trim()}>
      {children}
      <Link
        prefetch={false}
        href={href}
        aria-label={label}
        className="absolute inset-0 rounded-lg"
      />
    </div>
  );
}

function SearchVisibilityCard({ snapshot }: { snapshot: OverviewSnapshot }) {
  const card = snapshot.searchVisibility;
  if (!card.ok) {
    return (
      <KpiCard
        tileId="overview.google-clicks"
        title="Google clicks"
        value="—"
        icon={<Search className="w-5 h-5 text-muted-foreground" />}
        iconColor="bg-muted"
        href="/admin/analytics?tab=google"
        footer={<span className="text-xs text-muted-foreground">{card.reason}</span>}
      />
    );
  }
  // Two-line footer: trend (windowed, GSC) + Bing total (rolling, no window).
  // Bing's API doesn't expose day-windowed click counts, so we don't combine
  // them — surfacing both honestly avoids the "-100%" reading the analyst
  // flagged when Bing was delivering clicks fine but only Google was shown.
  const footer = (
    <div className="flex flex-col gap-0.5">
      <TrendBadge trend={card.trend} current={card.current} previous={card.previous} />
      {card.bingTotal !== null && (
        <span className="text-xs text-muted-foreground">
          + {fmt(card.bingTotal)} from Bing (rolling)
        </span>
      )}
    </div>
  );
  return (
    <KpiCard
      tileId="overview.google-clicks"
      title={`Google clicks (${card.window.start} → ${card.window.end})`}
      value={fmt(card.current)}
      icon={<Search className="w-5 h-5 text-royal" />}
      iconColor="bg-info-soft"
      href="/admin/analytics?tab=google"
      footer={footer}
    />
  );
}

function ConversionsCard({ snapshot }: { snapshot: OverviewSnapshot }) {
  const card = snapshot.conversions;
  return (
    <KpiCard
      tileId="overview.conversions"
      measurement={card.currentMeasured}
      title={`Conversions (last ${card.windowDays}d)`}
      value={measurementText(card.currentMeasured, fmt)}
      icon={<TrendingUp className="w-5 h-5 text-emerald-600" />}
      iconColor="bg-emerald-100"
      href="/admin/analytics?tab=first-party-events"
      footer={<TrendBadge trend={card.trend} current={card.current} previous={card.previous} />}
    />
  );
}

function CatalogGrowthCard({ snapshot }: { snapshot: OverviewSnapshot }) {
  const card = snapshot.catalogGrowth;
  return (
    <KpiCard
      tileId="overview.catalog-growth"
      title={`Catalog growth (last ${card.windowDays}d)`}
      value={`+${fmt(card.newInWindow)}`}
      icon={<BarChart3 className="w-5 h-5 text-violet-600" />}
      iconColor="bg-violet-100"
      footer={
        <div className="flex flex-col gap-1">
          <TrendBadge
            trend={card.trend}
            current={card.newInWindow}
            previous={card.newInPriorWindow}
          />
          <span className="text-xs text-muted-foreground">
            {fmt(card.totals.events)} events · {fmt(card.totals.venues)} venues ·{" "}
            {fmt(card.totals.vendors)} vendors
          </span>
          <span className="text-xs text-muted-foreground">
            {fmt(card.totals.promoters)} promoters · {fmt(card.totals.users)} real users ·{" "}
            {fmt(card.totals.eventVendorLinks)} event-vendor links
          </span>
          {/* OPE-1347 #2 — say which population each count is. */}
          <span className="text-[11px] text-muted-foreground">{CATALOG_BASIS_NOTE}</span>
        </div>
      }
    />
  );
}

function RevenueCard({ snapshot }: { snapshot: OverviewSnapshot }) {
  const card = snapshot.enhancedProfileRevenue;
  return (
    <KpiCard
      tileId="overview.enhanced-profile-revenue"
      title="Enhanced Profile (annualized)"
      value={fmtUsd(card.annualizedUsd)}
      icon={<DollarSign className="w-5 h-5 text-amber-600" />}
      iconColor="bg-amber-100"
      footer={
        <div className="flex flex-col gap-1">
          <TrendBadge
            trend={card.trend}
            current={card.newInWindow}
            previous={card.newInPriorWindow}
          />
          <span className="text-xs text-muted-foreground">
            {fmt(card.payingVendors)} paying · {fmt(card.newInWindow)} new in {card.windowDays}d
          </span>
        </div>
      }
    />
  );
}

function SiteHealthCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.siteHealth;
  const hasErrors = c.errors > 0;
  return (
    <CardLink href="/admin/analytics?tab=site-health" label="Site health">
      <Card
        className={`h-full ${hasErrors ? "border-red-300" : c.warnings > 0 ? "border-amber-300" : ""}`}
      >
        <CardContent className="p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">
                {/* OPE-1347 #9 — a different NAME from the Site Health tab's
                    "action items": this counts every open issue at every
                    severity; the tab counts errors + warnings (minus expected
                    non-indexing) plus data/traffic items. */}
                Open site issues (all severities)
                <TileInfo id="overview.site-health" title="Open site issues" />
              </p>
              <p className="text-3xl font-bold text-foreground mt-2 tabular-nums">{fmt(c.total)}</p>
              <p className="text-[11px] text-muted-foreground mt-1">
                incl. notices · the Site Health tab&apos;s &ldquo;action items&rdquo; is a narrower
                count
              </p>
              <div className="mt-2 text-xs flex gap-2">
                <span
                  className={c.errors > 0 ? "text-red-700 font-semibold" : "text-muted-foreground"}
                >
                  {fmt(c.errors)} err
                </span>
                <span className={c.warnings > 0 ? "text-amber-700" : "text-muted-foreground"}>
                  {fmt(c.warnings)} warn
                </span>
                <span className="text-muted-foreground">{fmt(c.notices)} notice</span>
              </div>
            </div>
            <div
              className={`w-10 h-10 rounded-lg flex items-center justify-center ${
                hasErrors ? "bg-red-100" : c.warnings > 0 ? "bg-amber-100" : "bg-muted"
              }`}
            >
              <AlertTriangle
                className={`w-5 h-5 ${
                  hasErrors
                    ? "text-red-600"
                    : c.warnings > 0
                      ? "text-amber-600"
                      : "text-muted-foreground"
                }`}
              />
            </div>
          </div>
        </CardContent>
      </Card>
    </CardLink>
  );
}

// §10.3 cards ─────────────────────────────────────────────────

/**
 * `x` is a FRACTION (0.75 → "75.0%"). OPE-1131 found three call sites passing
 * `x * 100`, which rendered a 75% coverage as "7500.0%" — pinned by a test.
 */
function fmtPct(x: number, digits = 1): string {
  return `${(x * 100).toFixed(digits)}%`;
}

function fmtSeconds(s: number | null): string {
  if (s === null || !isFinite(s)) return "—";
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${(s / 3600).toFixed(1)}h`;
  return `${(s / 86400).toFixed(1)}d`;
}

// §6.3 helper: read the latest state + action prompt for a KPI.
// RED → "fix the value" prompt. STALE → "fix the data feed" prompt.
// Returns INDETERMINATE when the recompute hasn't fired yet (cold-start).
/**
 * OPE-1161 C11 — the value the KPI BADGE was computed from, formatted the way
 * the action queue formats it.
 *
 * Four cards showed one number and coloured it from another: the value came
 * from the card's own loader (a windowed, sampled or all-status basis) while
 * the badge came from the KPI state machine on a different population or
 * window. The big number is now the badge's own value, so the number and its
 * colour always describe the same thing; the card's former figure stays as a
 * labelled secondary line.
 */
function badgeValue(snapshot: OverviewSnapshot, name: KpiName): string | null {
  const row = snapshot.kpiStates.get(name);
  return row && row.value != null ? formatKpiValue(name, row.value) : null;
}

function kpiCardState(
  snapshot: OverviewSnapshot,
  name: KpiName
): { state: KpiState; actionPrompt?: string } {
  const row = snapshot.kpiStates.get(name);
  // OPE-1131 — a badge is itself a measurement. If the */10 recompute stops,
  // the last state stays on the card forever; judge it on its own age.
  if (row) {
    const badge = freshness(row.state, "kpi_state_history", row.computedAt, snapshot.generatedAt);
    if (badge.state === "stale") {
      return {
        state: "STALE",
        actionPrompt: `KPI badge frozen — ${badge.reason} (recompute stopped)`,
      };
    }
  }
  const state: KpiState = row?.state ?? "INDETERMINATE";
  if (state === "RED") {
    const cfg = KPI_THRESHOLDS[name];
    return { state, actionPrompt: `${cfg.actionDescription} — ${cfg.effort}` };
  }
  if (state === "STALE") {
    const meta = row?.meta as { dataAgeSeconds?: number } | null;
    const ageSec = meta?.dataAgeSeconds;
    const ageLabel = typeof ageSec === "number" ? formatStaleAge(ageSec) : "unknown duration";
    return { state, actionPrompt: `Data feed stale ${ageLabel} — investigate source` };
  }
  // OPE-1658 — a measured value held INDETERMINATE while its target is re-ruled.
  const held = KPI_THRESHOLDS[name].awaitingRebaseline;
  if (state === "INDETERMINATE" && held) return { state, actionPrompt: held };
  return { state };
}

function SiteCtrCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.siteCtr;
  const { state, actionPrompt } = kpiCardState(snapshot, "site_ctr");
  if (!c.ok) {
    return (
      <KpiCard
        tileId="overview.site-ctr"
        title="Site CTR"
        value="—"
        icon={<Search className="w-5 h-5 text-muted-foreground" />}
        iconColor="bg-muted"
        href="/admin/analytics?tab=google"
        footer={<span className="text-xs text-muted-foreground">{c.reason}</span>}
      />
    );
  }
  const trend = c.trend;
  const TrendIcon = trend === "up" ? ArrowUp : trend === "down" ? ArrowDown : ArrowRight;
  const trendColor =
    trend === "up"
      ? "text-emerald-600"
      : trend === "down"
        ? "text-red-600"
        : "text-muted-foreground";
  const badge = badgeValue(snapshot, "site_ctr");
  return (
    <KpiCard
      tileId="overview.site-ctr"
      measurement={badge ? null : c.ctrMeasured}
      title={`Site CTR (Google, ${c.windowStart} → ${c.windowEnd})`}
      value={badge ?? measurementText(c.ctrMeasured, (v) => fmtPct(v, 2))}
      icon={<Search className="w-5 h-5 text-violet-600" />}
      iconColor="bg-violet-100"
      href="/admin/analytics?tab=google"
      state={state}
      actionPrompt={actionPrompt}
      footer={
        <div className="flex flex-col gap-0.5">
          {/* OPE-1347 #4/#5 — same table (gsc_daily_totals) and window as the
              headline, and the dates are printed so it never reads as another
              tile's window. */}
          <span className="text-xs text-muted-foreground">
            {c.windowStart} → {c.windowEnd} · {fmt(c.clicks)} clicks / {fmt(c.impressions)} impr
          </span>
          <span className={`inline-flex items-center gap-1 text-xs font-medium ${trendColor}`}>
            <TrendIcon className="w-3 h-3" /> prev{" "}
            {measurementText(c.previousMeasured, (v) => fmtPct(v, 2))}
          </span>
        </div>
      }
    />
  );
}

function ConversionRateCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.conversionRate;
  const { state, actionPrompt } = kpiCardState(snapshot, "conversion_rate");
  return (
    <KpiCard
      tileId="overview.conversion-rate"
      measurement={c.rateMeasured}
      title={`Conversion rate (${c.windowDays}d)`}
      value={measurementText(c.rateMeasured, (v) => fmtPct(v, 2))}
      icon={<TrendingUp className="w-5 h-5 text-emerald-600" />}
      iconColor="bg-emerald-100"
      state={state}
      actionPrompt={actionPrompt}
      footer={
        <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {/* OPE-1165 — organic clicks ÷ organic sessions once 21 days of clicks
              carry a traffic source (John, OPE-1161 D13 option C). Until then
              the rate is "insufficient data" and the footer keeps the #1418
              all-source wording, so the number shown is never the old
              mismatched fraction. */}
          <span>
            {fmt(c.conversions)} ticket + application clicks (
            {c.organicBasis ? "organic search" : "all sources"}) /{" "}
            {c.sessions != null ? fmt(c.sessions) : "—"} organic sessions
          </span>
          <span title={`Window ends ${c.windowEndDate} (48h GA4 finalization lag)`}>
            window ends {c.windowEndDate}
          </span>
        </div>
      }
    />
  );
}

/**
 * OPE-1658 — click-through to the organizer's own page via the "Official Event
 * Website" fallback button (no ticket URL). Its own number, value only: no
 * GREEN/RED until there is a baseline, so it carries no KPI badge.
 */
function OfficialSiteClickRateCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.conversionRate;
  return (
    <KpiCard
      tileId="overview.official-site-click-rate"
      measurement={c.officialSiteRateMeasured}
      title={`Official-site click rate (${c.windowDays}d)`}
      value={measurementText(c.officialSiteRateMeasured, (v) => fmtPct(v, 2))}
      icon={<ExternalLink className="w-5 h-5 text-sky-600" />}
      iconColor="bg-sky-100"
      footer={
        <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          <span>
            {c.officialSiteClicks != null ? fmt(c.officialSiteClicks) : "—"} &ldquo;Official Event
            Website&rdquo; clicks (organic search) / {c.sessions != null ? fmt(c.sessions) : "—"}{" "}
            organic sessions
          </span>
          <span>no target yet — value only (OPE-1658)</span>
        </div>
      }
    />
  );
}

function AccountEngagementCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.accountEngagement;
  return (
    <KpiCard
      tileId="overview.account-engagement"
      measurement={c.rateMeasured}
      title={`Account engagement (${c.windowDays}d)`}
      value={measurementText(c.rateMeasured, (v) => fmtPct(v, 2))}
      icon={<Activity className="w-5 h-5 text-emerald-600" />}
      iconColor="bg-emerald-100"
      footer={
        <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          <span>
            {fmt(c.signals)} signals / {fmt(c.sessions)} events
          </span>
          <span>
            claims {fmt(c.breakdown.vendor_claims)} · favs {fmt(c.breakdown.event_favorites)} ·
            contacts {fmt(c.breakdown.contact_clicks)}
          </span>
        </div>
      }
    />
  );
}

// AEO threshold (≥10/wk green, 5–9 yellow, <5 red) maps onto the KpiCard
// state styling so the card matches the §6.3 KPI strip visually. The state
// values here are display-only — AEO referrals aren't part of the §6.3 KPI
// state machine in `kpi-thresholds.ts`.
function aeoStateFromTotal(total: number): KpiState {
  const color = aeoBadgeColor(total);
  if (color === "green") return "GREEN";
  if (color === "yellow") return "YELLOW";
  return "RED";
}

// OPE-1511 — contact relationship scorecard. A read failure shows "—" rather
// than taking the Overview tab down with it.
async function loadContactScorecardSafe(
  db: ReturnType<typeof getCloudflareDb>
): Promise<ContactScorecard | null> {
  try {
    return await computeContactScorecard(db, { windowDays: 28 });
  } catch (e) {
    console.error("[analytics] contact scorecard failed", e);
    return null;
  }
}

function pctOrDash(x: number | null): string {
  return x === null ? "—" : fmtPct(x, 0);
}

function ContactScorecardCardView({ card }: { card: ContactScorecard | null }) {
  const title = "Contact replies ≤1 business day (28d)";
  if (!card) {
    return (
      <KpiCard
        tileId="overview.contact-scorecard"
        title={title}
        value="—"
        icon={<MessageSquare className="w-5 h-5 text-muted-foreground" />}
        iconColor="bg-muted"
        footer={<span className="text-xs text-muted-foreground">Scorecard unavailable</span>}
      />
    );
  }
  const cur = card.current;
  const pri = card.prior;
  const leaks =
    cur.leakage.contactEmailsWithoutObligation.length +
    card.allTime.unlinkedOutreachReplies.length +
    card.allTime.validatedContactsSilent12Months.length;
  return (
    <KpiCard
      tileId="overview.contact-scorecard"
      title={title}
      value={pctOrDash(cur.ourResponsiveness.pctWithin1BusinessDay)}
      icon={<MessageSquare className="w-5 h-5 text-teal-600" />}
      iconColor="bg-teal-100"
      footer={
        <div className="text-xs text-muted-foreground space-y-0.5">
          <div>
            Prior 28d: {pctOrDash(pri.ourResponsiveness.pctWithin1BusinessDay)} ·{" "}
            {fmt(cur.ourResponsiveness.contactEmails)} contact emails (prior{" "}
            {fmt(pri.ourResponsiveness.contactEmails)})
          </div>
          <div>
            {fmt(card.coverage.contactsByStatus.validated ?? 0)} validated of{" "}
            {fmt(card.coverage.contactsTotal)} contacts · upcoming covered{" "}
            {pctOrDash(card.coverage.pctUpcomingWithValidatedContact)}
          </div>
          <div>
            Their reply rate {pctOrDash(cur.theirResponsiveness.replyRate)} (prior{" "}
            {pctOrDash(pri.theirResponsiveness.replyRate)}) · leakage {fmt(leaks)}
          </div>
          <div>Floor: Gmail-sent replies are not counted.</div>
        </div>
      }
    />
  );
}

function AeoReferralsCardView({ aeo }: { aeo: AeoReferralsResult | null }) {
  if (!aeo) {
    return (
      <KpiCard
        tileId="overview.aeo-referrals"
        title="AEO referrals (last 7d)"
        value="—"
        icon={<Sparkles className="w-5 h-5 text-muted-foreground" />}
        iconColor="bg-muted"
        href="/admin/analytics/ga4"
        footer={<span className="text-xs text-muted-foreground">GA4 unavailable</span>}
      />
    );
  }
  return (
    <KpiCard
      tileId="overview.aeo-referrals"
      title="AEO referrals (last 7d)"
      value={fmt(aeo.total)}
      icon={<Sparkles className="w-5 h-5 text-purple-600" />}
      iconColor="bg-purple-100"
      href="/admin/analytics/ga4"
      state={aeoStateFromTotal(aeo.total)}
      footer={
        <span className="text-xs text-muted-foreground">
          {AEO_BUCKET_LABELS.chatgpt} · {AEO_BUCKET_LABELS.perplexity} · {AEO_BUCKET_LABELS.copilot}{" "}
          · {AEO_BUCKET_LABELS.claude} · {AEO_BUCKET_LABELS.gemini}
        </span>
      }
    />
  );
}

// OPE-1938 — monthly AI-assistant referrals. A D1 failure shows "—" rather
// than taking the Overview tab down; a GA4 failure only blanks the visitors.
async function loadAiReferralReportSafe(
  db: ReturnType<typeof getCloudflareDb>,
  env: Ga4Env
): Promise<AiReferralReport | null> {
  try {
    return await loadAiReferralReport(db, env, { months: 6 });
  } catch (e) {
    console.error("[analytics] AI referral report failed", e);
    return null;
  }
}

function AiAssistantReferralsCardView({ report }: { report: AiReferralReport | null }) {
  const title = "AI assistant visitors (this month)";
  if (!report) {
    return (
      <KpiCard
        tileId="overview.ai-assistant-referrals"
        title={title}
        value="—"
        icon={<Sparkles className="w-5 h-5 text-muted-foreground" />}
        iconColor="bg-muted"
        footer={<span className="text-xs text-muted-foreground">Report unavailable</span>}
      />
    );
  }
  const current = report.months[report.months.length - 1];
  const visitorsText = (v: number | null) => (v === null ? "—" : fmt(v));
  return (
    <KpiCard
      tileId="overview.ai-assistant-referrals"
      title={title}
      value={visitorsText(current?.visitors ?? null)}
      icon={<Sparkles className="w-5 h-5 text-purple-600" />}
      iconColor="bg-purple-100"
      footer={
        <div className="text-xs text-muted-foreground space-y-0.5">
          {[...report.months].reverse().map((m) => (
            <div key={m.month} className="tabular-nums">
              {m.month}: {visitorsText(m.visitors)} visitors · {fmt(m.clicks)} outbound clicks
            </div>
          ))}
          {report.ga4Error && <div>GA4 unavailable: visitors not shown</div>}
        </div>
      }
    />
  );
}

// Facebook traffic KPI tile. No state coloring — FB volume is highly
// posting-dependent and "0 sessions" likely means "we haven't posted",
// not "something is broken" — so a RED dot would mislead. Clicks through
// to the detailed FB tile on /admin/analytics/ga4. 28d window matches
// that detail view so the number doesn't change when you click through.
function FacebookReferralsCardView({ summary }: { summary: FacebookTrafficSummary | null }) {
  if (!summary) {
    return (
      <KpiCard
        tileId="overview.facebook-traffic"
        title="Facebook traffic (last 28d)"
        value="—"
        icon={<FacebookIcon className="w-5 h-5 text-muted-foreground" />}
        iconColor="bg-muted"
        href="/admin/analytics/ga4"
        footer={<span className="text-xs text-muted-foreground">GA4 unavailable</span>}
      />
    );
  }
  const sessionsM: Measurement<number> = summary.sourcesCapped
    ? {
        state: "truncated",
        value: summary.sessions,
        reason: `from GA4's top ${TRAFFIC_SOURCE_LIMIT} sources — may undercount`,
      }
    : { state: "ok", value: summary.sessions, reason: "" };
  return (
    <KpiCard
      tileId="overview.facebook-traffic"
      measurement={sessionsM}
      title="Facebook traffic (last 28d)"
      value={measurementText(sessionsM, fmt)}
      icon={<FacebookIcon className="w-5 h-5 text-royal" />}
      iconColor="bg-info-soft"
      href="/admin/analytics/ga4"
      footer={
        <span className="text-xs text-muted-foreground">
          {summary.sessions === 1 ? "1 session" : `${fmt(summary.sessions)} sessions`} ·{" "}
          {summary.activeUsers === 1 ? "1 user" : `${fmt(summary.activeUsers)} users`}
        </span>
      }
    />
  );
}

function BrandVsNonBrandCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.brandVsNonBrand;
  const { state, actionPrompt } = kpiCardState(snapshot, "brand_share");
  if (!c.ok) {
    return (
      <KpiCard
        tileId="overview.brand-share"
        title="Brand share"
        value="—"
        icon={<Search className="w-5 h-5 text-muted-foreground" />}
        iconColor="bg-muted"
        href="/admin/analytics?tab=google"
        footer={<span className="text-xs text-muted-foreground">{c.reason}</span>}
      />
    );
  }
  const badge = badgeValue(snapshot, "brand_share");
  return (
    <KpiCard
      tileId="overview.brand-share"
      measurement={badge ? null : c.brandShareMeasured}
      title={
        // OPE-1347 #4 — the badge is a SAMPLE (top 500 queries) over days
        // 30→3 ago (readBrandShare), not a 28-day total; say so.
        badge
          ? "Brand share (Google, top-500 query sample, days 30→3 ago)"
          : `Brand vs non-brand (Google, top-500 query sample, last ${c.windowDays}d)`
      }
      value={badge ?? measurementText(c.brandShareMeasured, (v) => fmtPct(v, 0))}
      icon={<TrendingUp className="w-5 h-5 text-royal" />}
      iconColor="bg-info-soft"
      href="/admin/analytics?tab=google"
      state={state}
      actionPrompt={actionPrompt}
      footer={
        // OPE-1347 rework #4 — one window per block. With a badge, the headline
        // is days 30→3 ago and everything below is a SEPARATE last-Nd sample;
        // the counts used to sit unlabelled under the 30→3 heading.
        <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          <span className="font-medium">
            {badge ? `Separately — last ${c.windowDays}d, top-500 sample:` : "Sample counts:"}
            {badge && <> {measurementText(c.brandShareMeasured, (v) => fmtPct(v, 0))}</>}
          </span>
          <span>
            brand {fmt(c.brand_clicks)} clicks · non-brand {fmt(c.non_brand_clicks)} clicks
          </span>
          <span>
            impr {fmt(c.brand_impressions)} / {fmt(c.non_brand_impressions)}
          </span>
        </div>
      }
    />
  );
}

function SitemapQualityCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.sitemapQuality;
  const { state, actionPrompt } = kpiCardState(snapshot, "sitemap_quality");
  const badge = badgeValue(snapshot, "sitemap_quality");
  return (
    <KpiCard
      tileId="overview.sitemap-quality"
      measurement={badge ? null : c.overallRate}
      title={`Sitemap quality (≥ ${c.threshold})`}
      value={badge ?? measurementText(c.overallRate, (v) => fmtPct(v, 0))}
      icon={<CheckCircle2 className="w-5 h-5 text-emerald-600" />}
      iconColor="bg-emerald-100"
      state={state}
      actionPrompt={actionPrompt}
      footer={
        <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {badge && (
            <span>footer basis: {measurementText(c.overallRate, (v) => fmtPct(v, 0))}</span>
          )}
          <span>
            live vendors {fmt(c.vendors.pass)}/{fmt(c.vendors.total)}
          </span>
          <span>
            public events {fmt(c.events.pass)}/{fmt(c.events.total)}
          </span>
        </div>
      }
    />
  );
}

function TimeToIndexCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.timeToIndex;
  const { state, actionPrompt } = kpiCardState(snapshot, "time_to_index_h");
  // Until the gsc-sweep + sweep-time-to-index cron has been running for ~7
  // days, samples are sparse — the kpi state machine returns INDETERMINATE
  // and we render "—" with a "data collection in progress" hint.
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center justify-between">
          <span>
            Time-to-index (median lag){" "}
            <TileInfo id="overview.time-to-index" title="Time-to-index" />
          </span>
          {state !== "INDETERMINATE" && (
            <span aria-label={KPI_STATE_STYLES[state].ariaLabel} className="text-base">
              {KPI_STATE_STYLES[state].badge}
            </span>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-3 gap-4">
          <div>
            <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">
              Median
            </p>
            <p className="text-3xl font-bold text-foreground mt-1 tabular-nums">
              {fmtSeconds(c.median_seconds)}
            </p>
          </div>
          <div>
            <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">P90</p>
            <p className="text-3xl font-bold text-foreground mt-1 tabular-nums">
              {fmtSeconds(c.p90_seconds)}
            </p>
          </div>
          <div>
            <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">Avg</p>
            <p className="text-3xl font-bold text-foreground mt-1 tabular-nums">
              {fmtSeconds(c.avg_seconds)}
            </p>
          </div>
        </div>
        {/* OPE-1347 rework #3 — a closed cohort's staleness is the expected
            state (IndexNow is paused, see the 🕒 note below), not a fault to
            "investigate". Printing both read as a contradiction on one tile. */}
        {(state === "RED" || (state === "STALE" && !c.feedStale)) && actionPrompt && (
          <p
            className={`text-xs mt-3 font-medium ${state === "STALE" ? "text-orange-600" : "text-red-600"}`}
          >
            {actionPrompt}
          </p>
        )}
        {/* OPE-1161 C11 — the badge is the 30-day median; the grid above is the
            latest 1,000 resolved rows of any age. Say which is which. */}
        {badgeValue(snapshot, "time_to_index_h") && (
          <p className="text-xs text-muted-foreground mt-3">
            Badge basis — 30-day median: {badgeValue(snapshot, "time_to_index_h")}. Grid: latest
            resolved rows, any age.
          </p>
        )}
        <p className="text-xs text-muted-foreground mt-4">
          {state === "INDETERMINATE"
            ? "Data collection in progress — first results expected ~7 days post-deploy."
            : // OPE-808 — `c.resolved` is a LIMIT, not a count. Rendering it
              // bare read "1,000 resolved" against a store holding 5,501, and
              // the capped sample reported 61.6d where the population mean is
              // 40.8d. Say which number is which.
              `${c.truncated ? `${fmt(c.resolved)} of ${fmt(c.resolvedTotal)} sampled` : `${fmt(c.resolved)} resolved`} · ${fmt(c.unresolved)} unresolved`}
        </p>
        {c.feedStale && (
          // The 🕒 state the Overview legend has always documented and nothing
          // rendered. A closed cohort is not a live KPI: this feed is admitted
          // by IndexNow submission, which is paused, while crawls keep
          // resolving — so the median climbs on its own and the figure can only
          // worsen regardless of real indexing performance.
          <p className="text-xs text-orange-600 mt-1">
            🕒 feed closed {c.feedLastAt ?? "unknown"} — closed cohort, not a live breach
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * §6.3 prioritized action queue. Shows P0 entries (RED KPI breaches) first,
 * then P1 entries (YELLOW KPIs that haven't been RED in the last 7d, plus
 * Tier-1 recommendation rules with affected_count >= 50). Each entry has a
 * one-line "what to do" + effort label, plus a "first detected" stamp for
 * KPI entries so long-running RED states surface their staleness.
 *
 * When the queue is empty (everything GREEN), renders an "All clear" message
 * — that's the green-light read the analyst memo wants execs to walk in to.
 */
function ActionQueueCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const entries = snapshot.actionQueue;
  const suppressed = snapshot.actionQueueSuppressed ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          Action queue
          {entries.length > 0 && (
            <span className="ml-2 text-sm font-normal text-muted-foreground">
              ({entries.filter((e) => e.priority === "P0").length} P0,{" "}
              {entries.filter((e) => e.priority === "P1").length} P1)
            </span>
          )}
          <TileInfo id="overview.action-queue" title="Action queue" />
        </CardTitle>
      </CardHeader>
      <CardContent>
        {entries.length === 0 && suppressed.length === 0 ? (
          <p className="text-sm text-emerald-700">
            All clear — no KPIs in RED/YELLOW state, no T1 rules above threshold.
          </p>
        ) : entries.length === 0 ? null : (
          <ul className="space-y-3">
            {entries.map((e) => (
              <ActionQueueRow key={`${e.source}:${e.refKey}`} entry={e} />
            ))}
          </ul>
        )}
        {/* OPE-1161 E16 — say what the suppression rule is holding back, rather
            than printing "All clear" while a KPI is YELLOW. */}
        {suppressed.length > 0 && (
          <p className="mt-3 text-sm text-amber-700">
            {suppressed.length} YELLOW KPI{suppressed.length === 1 ? "" : "s"} suppressed (RED in
            the last 7 days): {suppressed.map((k) => KPI_THRESHOLDS[k].displayName).join(", ")}.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/** OPE-78 — SLA chip for an action-queue row. `red`=breached (Move-1 alert
 *  point), `amber`=approaching, `green`=on track. `none` (no age) → no chip. */
function actionQueueSlaChip(
  status: ActionQueueEntry["slaStatus"],
  hoursInRed: number | null
): { label: string; cls: string } | null {
  if (status === "none" || hoursInRed === null) return null;
  const age = hoursInRed < 48 ? `${Math.round(hoursInRed)}h` : `${Math.round(hoursInRed / 24)}d`;
  if (status === "red")
    return { label: `breached · ${age}`, cls: "bg-red-100 text-red-700 border border-red-300" };
  if (status === "amber")
    return { label: `aging · ${age}`, cls: "bg-amber-100 text-amber-800 border border-amber-300" };
  return {
    label: `on track · ${age}`,
    cls: "bg-emerald-50 text-emerald-700 border border-emerald-200",
  };
}

function ActionQueueRow({ entry }: { entry: ActionQueueEntry }) {
  const badgeClass =
    entry.priority === "P0" ? "bg-red-100 text-red-700" : "bg-amber-100 text-amber-800";
  const detectedDate = entry.firstDetectedAt ? new Date(entry.firstDetectedAt) : null;
  const sla = actionQueueSlaChip(entry.slaStatus, entry.hoursInRed);
  return (
    <li className="flex items-start justify-between gap-3 text-sm">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className={`px-1.5 py-0.5 rounded text-xs font-semibold ${badgeClass}`}>
            {entry.priority}
          </span>
          {sla && (
            <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${sla.cls}`}>
              {sla.label}
            </span>
          )}
          <Link
            prefetch={false}
            href={entry.href}
            className="font-medium text-foreground hover:underline truncate"
          >
            {entry.title}
          </Link>
        </div>
        {detectedDate && (
          <p className="text-xs text-muted-foreground mt-0.5">
            First detected {formatTimestampForServer(detectedDate)}
          </p>
        )}
      </div>
      <span className="text-xs text-muted-foreground shrink-0 mt-0.5">{entry.effort}</span>
    </li>
  );
}

/**
 * Recent admin activity (the chronological log that used to live in the
 * "This week's actions" panel). Demoted to a small panel below the action
 * queue; still useful as an audit trail but no longer the primary surface.
 */
function RecentActivityCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.thisWeeksActions;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">
          Admin actions ({fmt(c.count)} last 7 days · source: admin_actions)
          <TileInfo id="overview.admin-actions" title="Admin actions" />
        </CardTitle>
      </CardHeader>
      <CardContent>
        {c.actions.length === 0 ? (
          <p className="text-sm text-muted-foreground">No admin actions in the last 7 days.</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {c.actions.slice(0, 8).map((a, i) => (
              <li key={i} className="flex justify-between gap-4">
                <span className="font-mono text-xs text-foreground truncate">{a.action}</span>
                <span className="text-xs text-muted-foreground shrink-0">
                  {a.targetType}/{a.targetId.slice(0, 8)} ·{" "}
                  {formatTimestampForServer(new Date(a.createdAt))}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function BlogCoverageCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.blogCoverage;
  // Three-row mini-table inside one full-width card. Click anywhere → coverage page.
  // Background color reflects the worst gap (red if any group is 100% uncovered).
  const groups = [
    { label: "Events with 0 posts", uncovered: c.events.uncovered, total: c.events.total },
    { label: "Vendors with 0 posts", uncovered: c.vendors.uncovered, total: c.vendors.total },
    { label: "Venues with 0 posts", uncovered: c.venues.uncovered, total: c.venues.total },
  ];
  const worstRatio = Math.max(...groups.map((g) => (g.total > 0 ? g.uncovered / g.total : 0)));
  const border = worstRatio >= 0.9 ? "border-red-300" : worstRatio >= 0.5 ? "border-amber-300" : "";
  return (
    <CardLink href="/admin/coverage" label="Blog coverage gaps" className="mb-6">
      <Card className={border}>
        <CardContent className="p-5">
          <div className="flex items-start justify-between gap-3 mb-4">
            <div>
              <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">
                Blog coverage gaps
                <TileInfo id="overview.blog-coverage" title="Blog coverage gaps" />
              </p>
              <p className="text-3xl font-bold text-foreground mt-2 tabular-nums">
                {fmt(c.totalUncovered)}
                <span className="text-sm font-normal text-muted-foreground ml-2">
                  / {fmt(c.totalEntities)} uncovered
                </span>
              </p>
            </div>
            <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-violet-100 shrink-0">
              <FileText className="w-5 h-5 text-violet-600" />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {groups.map((g) => {
              const pct = g.total > 0 ? Math.round((g.uncovered / g.total) * 100) : 0;
              const tone =
                pct >= 90 ? "text-red-700" : pct >= 50 ? "text-amber-700" : "text-foreground";
              return (
                <div key={g.label} className="rounded-md border border-border bg-muted p-3">
                  <p className="text-xs text-muted-foreground">{g.label}</p>
                  <p className={`text-lg font-bold mt-1 tabular-nums ${tone}`}>
                    {fmt(g.uncovered)}{" "}
                    <span className="text-xs font-normal text-muted-foreground">
                      / {fmt(g.total)} ({pct}%)
                    </span>
                  </p>
                </div>
              );
            })}
          </div>
          <p className="text-[11px] text-muted-foreground mt-3">{CATALOG_BASIS_NOTE}</p>
        </CardContent>
      </Card>
    </CardLink>
  );
}

function RecommendationsSummaryCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.recommendations;
  const sevStyle: Record<"red" | "yellow" | "blue", { border: string; bg: string; icon: string }> =
    {
      red: { border: "border-red-300", bg: "bg-red-100", icon: "text-red-600" },
      yellow: { border: "border-amber-300", bg: "bg-amber-100", icon: "text-amber-600" },
      blue: { border: "border-info-soft", bg: "bg-info-soft", icon: "text-royal" },
    };
  const style = c.maxSeverity
    ? sevStyle[c.maxSeverity]
    : { border: "", bg: "bg-muted", icon: "text-muted-foreground" };
  return (
    <CardLink href="/admin/analytics?tab=recommendations" label="Recommendations (actionable)">
      <Card className={`h-full ${style.border}`}>
        <CardContent className="p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">
                Recommendations (actionable)
                <TileInfo
                  id="overview.recommendations-summary"
                  title="Recommendations (actionable)"
                />
              </p>
              <p className="text-3xl font-bold text-foreground mt-2 tabular-nums">
                {measurementText(c.actionableMeasured, fmt)}
              </p>
              <div className="mt-2 text-xs">
                {c.actionableMeasured.state === "stale" ? (
                  <span className="text-orange-600">
                    scanner stopped — items age out after 7d, so this is not a clean bill
                  </span>
                ) : c.totalItems === 0 ? (
                  <span className="text-muted-foreground">All clear</span>
                ) : (
                  <>
                    <span className="text-muted-foreground">
                      red + T1/T2 yellow · {fmt(c.totalItems)} total across {fmt(c.totalRules)} rule
                      {c.totalRules === 1 ? "" : "s"}
                    </span>
                    <div className="mt-1 flex gap-2">
                      {c.redCount > 0 && (
                        <span className="text-red-700 font-semibold">{fmt(c.redCount)} red</span>
                      )}
                      {c.yellowCount > 0 && (
                        <span className="text-amber-700">{fmt(c.yellowCount)} yellow</span>
                      )}
                      {c.blueCount > 0 && (
                        <span className="text-navy">{fmt(c.blueCount)} blue</span>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
            <div className={`w-10 h-10 rounded-lg flex items-center justify-center ${style.bg}`}>
              <ClipboardList className={`w-5 h-5 ${style.icon}`} />
            </div>
          </div>
        </CardContent>
      </Card>
    </CardLink>
  );
}

function IndexNowCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.indexnow;
  const hasFailures = c.todayFailures > 0;
  // OPE-808 — the rate may legitimately have no value. `todayRate` says which;
  // `todaySuccessRate` is retained only for callers not yet migrated.
  const successPct = c.todayRate.value == null ? null : Math.round(c.todayRate.value * 100);
  return (
    <CardLink href="/admin/analytics?tab=indexnow" label="IndexNow today">
      <Card className={`h-full ${hasFailures ? "border-red-300" : ""}`}>
        <CardContent className="p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">
                IndexNow today
                <TileInfo id="overview.indexnow-today" title="IndexNow today" />
              </p>
              {/* OPE-1161 A3 — sent to Bing, not every log row: breaker-skipped
                  deferrals used to fill this number while nothing reached Bing. */}
              <p className="text-3xl font-bold text-foreground mt-2 tabular-nums">
                {fmt(c.todayAttempts)}
              </p>
              <p className="text-xs text-muted-foreground">
                sent to Bing
                {c.todayDeferred > 0 ? ` · ${fmt(c.todayDeferred)} deferred by the breaker` : ""}
              </p>
              <div className="mt-2 text-xs">
                <span
                  className={hasFailures ? "text-red-700 font-semibold" : "text-muted-foreground"}
                >
                  {successPct == null ? (
                    // No attempts → the rate does not exist. Say what happened
                    // and when, rather than picking 0% or 100% — the old
                    // expression returned BOTH on different loads of the same
                    // data, depending on whether a `skipped` row landed.
                    // OPE-1161 A3 — "paused" comes from the kill-switch in KV;
                    // the last send date is a separate fact, labelled as one.
                    <>
                      — ·{" "}
                      {c.pause.state === "paused"
                        ? "paused (kill-switch set)"
                        : c.pause.state === "unknown"
                          ? "pause state unknown"
                          : c.todayRate.reason || "no sends"}
                      {c.lastAttemptAt ? ` · last sent ${c.lastAttemptAt}` : ""}
                    </>
                  ) : (
                    `${successPct}% success`
                  )}
                </span>
                {c.quota && (
                  <span className="text-muted-foreground ml-2">
                    · {fmt(c.quota.dailyRemaining)} BWT quota
                  </span>
                )}
                {c.quotaError && (
                  <span className="text-muted-foreground ml-2 italic">· quota unavailable</span>
                )}
              </div>
            </div>
            <div
              className={`w-10 h-10 rounded-lg flex items-center justify-center ${
                hasFailures ? "bg-red-100" : "bg-emerald-100"
              }`}
            >
              <CheckCircle2
                className={`w-5 h-5 ${hasFailures ? "text-red-600" : "text-emerald-600"}`}
              />
            </div>
          </div>
        </CardContent>
      </Card>
    </CardLink>
  );
}

function RecentErrorsCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.recentErrors;
  const high = c.last24hCount > 10;
  return (
    <Card className={`h-full ${high ? "border-red-300" : ""}`}>
      <CardContent className="p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">
              Errors (last 24h)
              <TileInfo id="overview.recent-errors" title="Errors (last 24h)" />
            </p>
            <p className="text-3xl font-bold text-foreground mt-2 tabular-nums">
              {fmt(c.last24hCount)}
            </p>
            <div className="mt-2 text-xs text-muted-foreground truncate">
              {c.topSources.length === 0
                ? "No errors logged."
                : c.topSources.map((s) => `${s.source} (${fmt(s.count)})`).join(" · ")}
            </div>
          </div>
          <div
            className={`w-10 h-10 rounded-lg flex items-center justify-center ${
              high ? "bg-red-100" : "bg-muted"
            }`}
          >
            <AlertTriangle
              className={`w-5 h-5 ${high ? "text-red-600" : "text-muted-foreground"}`}
            />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

// OPE-83 — render-fault health tile. Six KPIs from the OPE-81 fault_signatures
// ledger + error_logs, laid out as labeled rows. Null metrics render "—" (or
// "n/a" for the not-yet-instrumented guard-coverage), same convention as the
// nullable §10.3 KPI tiles. The `id` is the deep-link anchor the stale-red
// alert (selectStaleFaultReds) points at.
function RenderFaultHealthCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const c = snapshot.renderFaultHealth;
  // OPE-1131 — each null names its empty denominator (fault-health.ts:94-102)
  // rather than a bare "—".
  const pct = (x: number | null, why: string) =>
    x === null ? `— · ${why}` : `${Math.round(x * 100)}%`;
  const mttd =
    c.meanTimeToDetectHours === null
      ? "— · none filed yet"
      : c.meanTimeToDetectHours < 48
        ? `${Math.round(c.meanTimeToDetectHours)}h`
        : `${(c.meanTimeToDetectHours / 24).toFixed(1)}d`;
  const rows: Array<{ label: string; value: string }> = [
    { label: "Open signatures", value: `${fmt(c.openSignatures)} / ${fmt(c.totalSignatures)}` },
    { label: "Auto-detected", value: pct(c.autoDetectedPct, "no signatures yet") },
    { label: "Mean time to detect", value: mttd },
    { label: "Server-message share", value: pct(c.serverMessagePct, "no error rows in window") },
    { label: "Dedup collapse", value: pct(c.dedupCollapseRate, "no occurrences") },
    { label: "Recurrence rate", value: pct(c.recurrenceRate, "none resolved yet") },
    {
      label: "Guard coverage",
      value: pct(c.guardCoveragePct, "not instrumented yet"),
    },
  ];
  const hasOpen = c.openSignatures > 0;
  return (
    <Card id="render-fault-health" className={`h-full ${hasOpen ? "border-amber-300" : ""}`}>
      <CardHeader className="pb-2">
        <CardTitle className="text-base flex items-center gap-2">
          <AlertTriangle
            className={`w-4 h-4 ${hasOpen ? "text-amber-600" : "text-muted-foreground"}`}
          />
          Render-fault health
          <TileInfo id="overview.render-fault-health" title="Render-fault health" />
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          OPE-81 ledger · error_logs (last {c.windowDays}d)
        </p>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 gap-y-3">
          {rows.map((r) => (
            <div key={r.label} className="min-w-0">
              <dt className="text-xs uppercase tracking-wide text-muted-foreground font-medium truncate">
                {r.label}
              </dt>
              <dd className="text-xl font-bold text-foreground mt-1 tabular-nums">{r.value}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

// OPE-247 — per-queue drain ratios. One row per work queue: current depth,
// trailing-7d inflow/outflow, and drain ratio (outflow÷inflow). A queue with a
// backlog and zero outflow over 7d is FROZEN (red) — the failure this exists to
// surface (the discrepancy queue grew to ~5,890 with 0 daily resolutions). The
// card border/anchor matches the OPE-75 stale-red deep-link.
function QueueDrainRatiosCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const queues = snapshot.queueDrain.queues;
  const anyFrozen = queues.some((q) => q.frozen);
  const fmtRatio = (r: number | null) => (r === null ? "—" : r.toFixed(2));
  return (
    <Card id="queue-drain-ratios" className={`h-full ${anyFrozen ? "border-red-300" : ""}`}>
      <CardHeader className="pb-2">
        <CardTitle className="text-base flex items-center gap-2">
          <AlertTriangle
            className={`w-4 h-4 ${anyFrozen ? "text-red-600" : "text-muted-foreground"}`}
          />
          Queue drain ratios
          <TileInfo id="overview.queue-drain" title="Queue drain ratios" />
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          inflow vs outflow per work queue · trailing 7d · frozen = backlog with 0 outflow/7d
          (OPE-247)
        </p>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto">
          <table className="w-full text-sm tabular-nums">
            <thead>
              <tr className="text-xs uppercase tracking-wide text-muted-foreground">
                <th className="text-left font-medium py-1">Queue</th>
                <th className="text-right font-medium py-1">Depth</th>
                <th className="text-right font-medium py-1">7d in</th>
                <th className="text-right font-medium py-1">7d out</th>
                <th className="text-right font-medium py-1">Drain</th>
              </tr>
            </thead>
            <tbody>
              {queues.map((q) => (
                <tr
                  key={q.queueName}
                  className={`border-t ${
                    q.drainState === "frozen"
                      ? "bg-red-50 text-red-900"
                      : q.drainState === "slow"
                        ? "bg-amber-50 text-amber-900"
                        : ""
                  }`}
                >
                  <td className="text-left py-1.5 pr-2">
                    {q.label}
                    {/* OPE-1161 E17 — FROZEN only when nothing closed; a queue that
                        is closing items, just too slowly, is SLOW. */}
                    {q.drainState === "frozen" && (
                      <span className="ml-2 text-xs font-semibold text-red-600">FROZEN</span>
                    )}
                    {q.drainState === "slow" && (
                      <span className="ml-2 text-xs font-semibold text-amber-700">SLOW</span>
                    )}
                    {q.unmeasured?.flows && (
                      <span className="ml-2 text-xs text-muted-foreground">
                        · flows not measured: {q.unmeasured.flows}
                      </span>
                    )}
                    {/* OPE-2017 — measured, but deliberately never red; say why. */}
                    {q.alarmExemption && (
                      <span className="ml-2 text-xs text-muted-foreground">
                        · never alarms: {q.alarmExemption}
                      </span>
                    )}
                  </td>
                  {/* OPE-1131 — a flow that was never measured says so, not "0". */}
                  <td className="text-right py-1.5" title={q.unmeasured?.depth}>
                    {q.unmeasured?.depth ? "—" : fmt(q.depth)}
                  </td>
                  <td className="text-right py-1.5" title={q.unmeasured?.flows}>
                    {q.unmeasured?.flows ? "—" : fmt(q.inflow7d)}
                  </td>
                  <td
                    className="text-right py-1.5"
                    title={
                      q.unmeasured?.flows ??
                      (q.outflow7d === null ? "no snapshot history yet" : undefined)
                    }
                  >
                    {q.unmeasured?.flows || q.outflow7d === null ? "—" : fmt(q.outflow7d)}
                  </td>
                  <td
                    className="text-right py-1.5 font-semibold"
                    title={
                      q.unmeasured?.flows ??
                      (q.drainRatio7d === null
                        ? q.outflow7d === null
                          ? "outflow not yet computable"
                          : // OPE-2017 — permanent where arrivals are never counted
                            // (venues_geocode_parked). FROZEN reads 7d out, not this.
                            "no inflow counted in 7d, so no ratio. Some queues never count arrivals. FROZEN reads 7d out, not the ratio."
                        : undefined)
                    }
                  >
                    {q.unmeasured?.flows ? "—" : fmtRatio(q.drainRatio7d)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

// OPE-246 — post-ship first-evidence heartbeat probe status. One row per probed
// execution path: owner OPE, when it last produced evidence, and whether it's
// SILENT (past its window → red, escalates + auto-files) or DORMANT (not yet
// enabled → grey, never fires). This is the surface for the "shipped but never
// executing" class the framework catches.
function HeartbeatProbesCardView({ snapshot }: { snapshot: OverviewSnapshot }) {
  const probes = snapshot.heartbeat.probes;
  const anySilent = probes.some((p) => p.silent);
  const rel = (ms: number | null) => {
    if (ms === null) return "—";
    const days = (Date.now() - ms) / 86_400_000;
    if (days < 1) return `${Math.max(0, Math.round(days * 24))}h ago`;
    return `${Math.round(days)}d ago`;
  };
  return (
    <Card id="heartbeat-probes" className={`h-full ${anySilent ? "border-red-300" : ""}`}>
      <CardHeader className="pb-2">
        <CardTitle className="text-base flex items-center gap-2">
          <AlertTriangle
            className={`w-4 h-4 ${anySilent ? "text-red-600" : "text-muted-foreground"}`}
          />
          Post-ship heartbeat
          <TileInfo id="overview.heartbeat-probes" title="Heartbeat probes" />
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          first-evidence probes · SILENT = 0 evidence past the window (escalates + auto-files) ·
          DORMANT = not yet enabled (OPE-246)
        </p>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto">
          <table className="w-full text-sm tabular-nums">
            <thead>
              <tr className="text-xs uppercase tracking-wide text-muted-foreground">
                <th className="text-left font-medium py-1">Probe</th>
                <th className="text-left font-medium py-1">Owner</th>
                <th className="text-right font-medium py-1">Last evidence</th>
                <th className="text-right font-medium py-1">Status</th>
              </tr>
            </thead>
            <tbody>
              {probes.map((p) => (
                <tr key={p.name} className={`border-t ${p.silent ? "bg-red-50 text-red-900" : ""}`}>
                  <td className="text-left py-1.5 pr-2">{p.label}</td>
                  <td className="text-left py-1.5 pr-2 text-muted-foreground">{p.ownerOpe}</td>
                  <td className="text-right py-1.5">{p.enabled ? rel(p.lastEvidenceAt) : "—"}</td>
                  <td className="text-right py-1.5 font-semibold">
                    {!p.enabled ? (
                      <span className="text-muted-foreground">dormant</span>
                    ) : p.silent ? (
                      <span className="text-red-600">SILENT</span>
                    ) : (
                      <span className="text-emerald-600">ok</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * OPE-95 — "· through Jun 30"-style suffix from a (trimmed) daily series' last
 * point, so a GSC chart states its data window and the trailing-lag trim is
 * explicit. Empty string when there are no points.
 */
function throughCaption(points: SparklinePoint[] & { unavailableReason?: string }): string {
  // A zero-filled failure series ends "today" — that date is not a data window.
  if (points.length === 0 || points.unavailableReason) return "";
  const last = points[points.length - 1].date;
  const d = new Date(`${last}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  return ` · through ${d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`;
}

function SparklineCard({
  title,
  subtitle,
  points,
  colorClass,
  fillClass,
  feed,
  tileId,
  pausedReason,
}: {
  title: string;
  /** OPE-1159 — required: the card's tooltip definition. */
  tileId: TileId;
  /**
   * OPE-1161 B10 — when the feed is deliberately stopped, the total is "not
   * measured, because paused", not a flat 0 that reads as "we published nothing".
   */
  pausedReason?: string;
  subtitle: string;
  points: SparklinePoint[] & { unavailableReason?: string };
  colorClass: string;
  fillClass: string;
  /** OPE-1131 — judge the total for staleness on this feed (render-state). */
  feed?: string;
}) {
  const total = pausedReason ? unavailable(pausedReason) : sparklineTotal(points, feed);
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">
          {title} <TileInfo id={tileId} title={title} measurement={total} />
        </CardTitle>
        <p className="text-xs text-muted-foreground">{subtitle}</p>
      </CardHeader>
      <CardContent>
        <div className="flex items-end justify-between mb-2">
          <p className="text-2xl font-bold text-foreground tabular-nums">
            {measurementText(total, fmt)}
          </p>
          <p className="text-xs text-muted-foreground">{points.length}-day total</p>
        </div>
        <Sparkline points={points} colorClass={colorClass} fillClass={fillClass} />
      </CardContent>
    </Card>
  );
}

function Sparkline({
  points,
  colorClass,
  fillClass,
}: {
  points: SparklinePoint[];
  colorClass: string;
  fillClass: string;
}) {
  const width = 600;
  const height = 80;
  const padding = 4;
  const max = Math.max(1, ...points.map((p) => p.value));
  const stepX = points.length > 1 ? (width - padding * 2) / (points.length - 1) : 0;

  const coords = points.map((p, i) => {
    const x = padding + i * stepX;
    const y = padding + (height - padding * 2) * (1 - p.value / max);
    return { x, y, value: p.value, date: p.date };
  });

  if (coords.length === 0) {
    return <div className="text-xs text-muted-foreground italic">No data yet.</div>;
  }

  const linePath = coords.map((c, i) => `${i === 0 ? "M" : "L"} ${c.x} ${c.y}`).join(" ");
  const areaPath = `${linePath} L ${coords[coords.length - 1].x} ${height - padding} L ${coords[0].x} ${
    height - padding
  } Z`;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className="w-full h-20"
      aria-label="30-day sparkline"
    >
      <path d={areaPath} className={fillClass} opacity={0.4} />
      <path d={linePath} className={`${colorClass} fill-none`} strokeWidth={2} />
    </svg>
  );
}

// K11 (analyst 2026-06-01 EVE) — "Search clicks milestone" growth-chart card.
// Renders the milestone line chart with on-point value labels plus a 4-stat
// row above (latest / earliest / count / May ramp). Sibling to SparklineCard
// above — same hand-rolled SVG approach the rest of the page uses (no chart
// lib in the codebase). Differs from SparklineCard in three ways: (1) value
// label on each point (8 points, not 30 — labels fit), (2) x-axis date
// labels at start/middle/end, (3) dots at each milestone so the
// non-monotonic Mar 1 → Mar 5 dip reads as an honest data point.
// K12 (2026-06-16): the chart defaults to the post-launch growth arc. The 3
// pre-May points (Mar 1 / Mar 5 / Apr 29 — including the Mar 1→5 send-order
// dip artifact) are flat pre-launch noise; starting at May 1 shows the real
// ramp. Stats above the chart still compute over the full series (e.g. the
// "May ramp vs April end" stat needs the April point).
const MILESTONE_CHART_DEFAULT_START = "2026-05-01";

function GscMilestoneChartCard({
  points,
  rolling = [],
}: {
  points: GscMilestonePoint[];
  rolling?: WindowTotal[];
}) {
  if (points.length === 0) {
    return (
      <Card className="mb-6">
        <CardHeader>
          <CardTitle>
            Search clicks milestones{" "}
            <TileInfo id="google.milestones" title="Search clicks milestones" />
          </CardTitle>
          <p className="text-xs text-muted-foreground mt-0.5">
            Milestones as reported by Google Search Console emails
          </p>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground italic">No milestones yet.</p>
        </CardContent>
      </Card>
    );
  }

  const sorted = [...points]; // already sorted by reached date in loader
  const latest = sorted[sorted.length - 1];
  const earliest = sorted[0];
  // "May ramp" = total threshold growth across May 2026 — the cited story
  // from the email. Defined as (last May threshold) - (last April threshold,
  // or earliest if no April rows). Falls back to 0 if either side is missing.
  const maySorted = sorted.filter((p) => p.date.startsWith("2026-05"));
  const aprilOrEarlier = sorted.filter((p) => p.date < "2026-05-01");
  // OPE-1131 — a missing side is no measurement, not a flat ramp of 0.
  const mayRamp =
    maySorted.length > 0 && aprilOrEarlier.length > 0
      ? maySorted[maySorted.length - 1].threshold -
        aprilOrEarlier[aprilOrEarlier.length - 1].threshold
      : null;

  // Default the plotted series to the post-launch arc (May 1 onward). Fall
  // back to the full series if that leaves nothing to draw (e.g. a property
  // with only pre-May milestones) so the chart never renders blank.
  const inRange = sorted.filter((p) => p.date >= MILESTONE_CHART_DEFAULT_START);
  const chartPoints = inRange.length > 0 ? inRange : sorted;
  // The 28-day total, clipped to the same window the milestones are plotted on.
  const chartRolling = rolling.filter((r) => r.date >= chartPoints[0].date);
  const rollingThrough = chartRolling.length
    ? formatDateOnly(chartRolling[chartRolling.length - 1].date)
    : "";

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle>
          Search clicks milestones{" "}
          <TileInfo id="google.milestones" title="Search clicks milestones" />
        </CardTitle>
        <p className="text-xs text-muted-foreground mt-0.5">
          {chartRolling.length > 0
            ? `Line: clicks in the trailing 28 days · dots: milestones · log scale · from May 2026${
                rollingThrough ? ` · through ${rollingThrough}` : ""
              }`
            : "28-day click window · log scale · from May 2026"}
        </p>
        {/* OPE-456 — the two sources answer different questions and must not be
            conflated. Google skipped several badges outright (it jumped
            1.5K → 3K), so a badge-only chart under-reports growth; relabelling
            our derivations as badges would invent awards Google never made. */}
        <p className="text-xs text-muted-foreground mt-1 flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <svg width="10" height="10" aria-hidden="true">
              <circle cx="5" cy="5" r="4" className="fill-blue-600" />
            </svg>
            Badge awarded by Google
          </span>
          <span className="inline-flex items-center gap-1.5">
            <svg width="10" height="10" aria-hidden="true">
              <circle cx="5" cy="5" r="3" className="fill-white stroke-blue-600" strokeWidth={2} />
            </svg>
            Crossing derived from our own daily totals
          </span>
        </p>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
          <div>
            <p className="text-xs text-muted-foreground">Latest</p>
            <p className="text-2xl font-bold text-foreground tabular-nums">
              {fmt(latest.threshold)}
            </p>
            <p className="text-xs text-muted-foreground">{formatDateOnly(latest.date) || "—"}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Earliest</p>
            <p className="text-2xl font-bold text-foreground tabular-nums">
              {fmt(earliest.threshold)}
            </p>
            <p className="text-xs text-muted-foreground">{formatDateOnly(earliest.date) || "—"}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Milestones</p>
            <p className="text-2xl font-bold text-foreground tabular-nums">{fmt(sorted.length)}</p>
            {/* OPE-602 defect 5 — the cards compute over the FULL series while
                the chart plots from May 2026, so "Milestones 28" sat inches
                above a plot of 25 dots and the two never reconciled. Saying so
                where both are visible costs one line; making the reader work it
                out from a subtitle several inches away is how an admin panel
                stops being trusted. */}
            <p className="text-xs text-muted-foreground">
              {chartPoints.length === sorted.length
                ? "Across span"
                : `across span · ${fmt(chartPoints.length)} plotted`}
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">May ramp</p>
            <p className="text-2xl font-bold text-foreground tabular-nums">
              {mayRamp === null
                ? `— · no ${maySorted.length === 0 ? "May" : "April"} milestone`
                : mayRamp > 0
                  ? `+${fmt(mayRamp)}`
                  : fmt(mayRamp)}
            </p>
            <p className="text-xs text-muted-foreground">vs. April end</p>
          </div>
        </div>
        <MilestoneChart points={chartPoints} rolling={chartRolling} />
      </CardContent>
    </Card>
  );
}

// OPE-1565 — was hand-rolled SVG with stride/anchor collision arithmetic
// (`@/lib/charts/milestone-layout`, OPE-602) that broke again as the series
// grew to 42 points, and viewBox-scaled text (~5px on a phone). Now the shared
// admin ECharts host; label collisions are the library's job.
function MilestoneChart({
  points,
  rolling,
}: {
  points: GscMilestonePoint[];
  rolling: WindowTotal[];
}) {
  return (
    <MilestoneEChart
      points={points.map((p) => ({
        threshold: p.threshold,
        date: p.date,
        dateLabel: formatDateOnly(p.date) || p.date,
        derived: p.derived,
      }))}
      rolling={rolling.map((r) => ({
        date: r.date,
        total: r.total,
        dateLabel: formatDateOnly(r.date) || r.date,
      }))}
    />
  );
}

function ActivityFeedCard({
  activity,
  title = "Activity feed",
  subtitle,
  tileId,
}: {
  activity: ActivityEntry[];
  title?: string;
  subtitle?: string;
  /** OPE-1159 — required: the card's tooltip definition. */
  tileId: TileId;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Activity className="w-4 h-4 text-muted-foreground" /> {title}{" "}
          <TileInfo id={tileId} title={title} />
        </CardTitle>
        {subtitle && <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>}
      </CardHeader>
      <CardContent className="p-0">
        {activity.length === 0 ? (
          <p className="px-6 py-6 text-sm text-muted-foreground">
            No recent activity in this window.
          </p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {activity.map((entry, i) => (
              <li key={i} className="px-6 py-3 flex items-start gap-3">
                <ActivityIcon kind={entry.kind} />
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-foreground break-words">
                    {entry.href ? (
                      <a
                        href={safeHref(entry.href, { allowRelative: true })}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="hover:underline"
                      >
                        {entry.description}
                      </a>
                    ) : (
                      entry.description
                    )}
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {formatTimestampForServer(new Date(entry.ts))}
                    {entry.actor && <span className="ml-2">· actor {entry.actor}</span>}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function ActivityIcon({ kind }: { kind: ActivityEntry["kind"] }) {
  const map: Record<ActivityEntry["kind"], { Icon: typeof Activity; color: string; bg: string }> = {
    admin: { Icon: BarChart3, color: "text-violet-600", bg: "bg-violet-100" },
    indexnow: { Icon: CheckCircle2, color: "text-emerald-600", bg: "bg-emerald-100" },
    conversion: { Icon: TrendingUp, color: "text-royal", bg: "bg-info-soft" },
  };
  const { Icon, color, bg } = map[kind];
  return (
    <span className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 ${bg}`}>
      <Icon className={`w-3.5 h-3.5 ${color}`} />
    </span>
  );
}

// ─── Recommendations tab ────────────────────────────────────────────

/** Threshold above which a rule's last-scanned timestamp is flagged red.
 *  Pre-5/19 the scan-all loop chronically timed out and 12 of 26 rules
 *  hadn't scanned for days. Crons run hourly; >24h means something is
 *  silently broken. Analyst A1 (2026-05-29). */
const SCAN_STALE_THRESHOLD_HOURS = 24;

function ScanFreshnessBadge({ lastScannedAt }: { lastScannedAt: Date | null }) {
  if (!lastScannedAt) {
    return (
      <span className="inline-block px-1.5 py-0.5 rounded text-[10px] font-medium border bg-red-50 text-red-800 border-red-300">
        never scanned
      </span>
    );
  }
  const hoursAgo = (Date.now() - lastScannedAt.getTime()) / 3_600_000;
  const isStale = hoursAgo > SCAN_STALE_THRESHOLD_HOURS;
  const label =
    hoursAgo < 1
      ? `scanned ${Math.max(1, Math.round(hoursAgo * 60))}m ago`
      : hoursAgo < 24
        ? `scanned ${Math.round(hoursAgo)}h ago`
        : `scanned ${Math.round(hoursAgo / 24)}d ago`;
  const cls = isStale
    ? "bg-red-50 text-red-800 border-red-300"
    : "bg-muted text-muted-foreground border-border";
  return (
    <span className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-medium border ${cls}`}>
      {label}
    </span>
  );
}

/**
 * OPE-1160 — why the Recommendations week-over-week chip is not measured
 * (OPE-808 "unavailable" state): a delta between two differently-defined
 * counts is not a trend, and last week's count cannot be rebuilt on the same
 * basis as this week's.
 */
const RECS_WOW_UNAVAILABLE_REASON =
  "Week-over-week not measured: last week's active count can't be rebuilt (last-seen times and snoozes aren't kept as history), and comparing it with a different count showed changes that never happened.";

async function RecommendationsTab({
  focusRuleId,
  focusPage,
}: {
  /** OPE-1574 — `?rule=<ruleId>`: show this rule's rows paged, not previewed. */
  focusRuleId?: string;
  focusPage: number;
}) {
  const { getActiveItems, getScanState, getCycleState } =
    await import("@/lib/recommendations/engine");
  const { RecommendationActions } = await import("@/components/admin/recommendation-actions");
  const { RecommendationBulkActions } =
    await import("@/components/admin/recommendation-bulk-actions");
  const { RecommendationScanButton } =
    await import("@/components/admin/recommendation-scan-button");
  const tiersMod = await import("@/lib/recommendations/tiers");
  const { tierFor, TIER_META, opportunityScore } = tiersMod;
  type Tier = import("@/lib/recommendations/tiers").Tier;

  const db = getCloudflareDb();
  // OPE-1160 — no week-over-week query here any more; see the chip below.
  const [rawItems, scanState, cycleState] = await Promise.all([
    getActiveItems(db),
    getScanState(db),
    getCycleState(db),
  ]);

  // Resolve gsc_query items' topPagePath through slug-history at render
  // time so renamed-but-live slugs surface their CURRENT path instead of
  // the pre-rename one captured in the stored payload (analyst 2026-05-29
  // cross-cutting fix). The helper is a no-op for non-gsc items.
  const { resolveActiveItemPaths } = await import("@/lib/recommendations/resolve-active-items");
  const items = await resolveActiveItemPaths(db, rawItems);

  type Sev = "red" | "yellow" | "blue";
  type Item = (typeof items)[number];

  // Group by rule first (one card per rule). Keep the rule's own severity for
  // sort within tier; tier (from rule key) drives the top-level bucket.
  type RuleGroup = {
    ruleId: string;
    ruleKey: string;
    title: string;
    rationaleTemplate: string;
    severity: Sev;
    tier: Tier;
    totalMatchCount: number;
    /** Most-recent successful scan for this rule. Drives the per-card
     *  staleness badge (>24h → red). Denormalized via getActiveItems so
     *  no extra query is needed here. Null when the rule has never
     *  scanned (in practice covered by the failedRules banner since
     *  never-scanned rules don't produce items, but kept defensively). */
    lastScannedAt: Date | null;
    items: Item[];
  };
  const ruleGroups = new Map<string, RuleGroup>();
  for (const it of items) {
    let g = ruleGroups.get(it.ruleId);
    if (!g) {
      g = {
        ruleId: it.ruleId,
        ruleKey: it.ruleKey,
        title: it.title,
        rationaleTemplate: it.rationaleTemplate,
        severity: it.severity as Sev,
        tier: tierFor(it.ruleKey),
        totalMatchCount: it.ruleTotalMatchCount,
        lastScannedAt: it.ruleLastScannedAt,
        items: [],
      };
      ruleGroups.set(it.ruleId, g);
    }
    g.items.push(it);
  }

  // §10.3: bucket by TIER first; severity drives sort order within each tier.
  const byTier: Record<Tier, RuleGroup[]> = { T1: [], T2: [], T3: [] };
  for (const g of ruleGroups.values()) byTier[g.tier].push(g);
  const sevRank = (s: Sev) => (s === "red" ? 0 : s === "yellow" ? 1 : 2);
  for (const t of ["T1", "T2", "T3"] as Tier[]) {
    byTier[t].sort((a, b) => {
      if (a.severity !== b.severity) return sevRank(a.severity) - sevRank(b.severity);
      return b.items.length - a.items.length;
    });
  }

  // §10.3 opportunities feed: top 10 highest-scoring items across all tiers.
  // Score combines severity weight + match count so high-severity-low-count
  // beats low-severity-high-count, but match count breaks ties.
  const opportunities = Array.from(ruleGroups.values())
    .map((g) => ({ group: g, score: opportunityScore(g.severity, g.items.length) }))
    // OPE-1347 #8 — the score caps the count at 99, so within a severity every
    // rule with ≥99 items TIED and kept insertion order (849 above 7,269). The
    // uncapped count breaks the tie, so the list is sorted by what it states.
    .sort((a, b) => b.score - a.score || b.group.items.length - a.group.items.length)
    .slice(0, 10);

  // Analyst Item 2 (2026-05-30): per-ITEM opportunities feed showing the
  // 10 highest-leverage individual targets across all rules — different
  // from the per-rule rollup above. Operator clicks a row and goes
  // straight to "rewrite this title and meta description for THIS event"
  // rather than "look at the low_ctr_pages bucket and pick one yourself."
  //
  // Limited to gsc_query items because they have the single-line format
  // the spec calls for (query · impressions · clicks · position · action).
  // Other item types have varied payloads that don't render cleanly in
  // a uniform list — they remain visible via the per-rule grouping below.
  // Sort key: impressions descending (impact proxy that works for both
  // page_1_zero_click_queries and low_ctr_pages — clicks foregone is
  // proportional to impressions × baseline-CTR-at-position).
  interface PerItemOpportunity {
    itemId: string;
    ruleId: string;
    ruleKey: string;
    severity: Sev;
    query: string;
    impressions: number;
    clicks: number;
    position: number;
    suggestedAction: string;
    targetUrl: string | null;
  }
  const perItemOpportunities: PerItemOpportunity[] = items
    .filter((it) => it.targetType === "gsc_query" && it.payload != null)
    .map((it): PerItemOpportunity | null => {
      const p = it.payload as Record<string, unknown>;
      const query = typeof p.query === "string" ? p.query : null;
      const impressions = typeof p.impressions === "number" ? p.impressions : null;
      if (!query || impressions == null) return null;
      const clicks = typeof p.clicks === "number" ? p.clicks : 0;
      const position = typeof p.position === "number" ? p.position : 0;
      const action =
        typeof p.suggestedAction === "string"
          ? p.suggestedAction
          : it.ruleKey === "low_ctr_pages"
            ? "Rewrite title and meta description"
            : it.ruleKey === "seo_position_11_20"
              ? "Boost internal links and refresh content"
              : "Review opportunity";
      const url =
        "resolvedTopPagePath" in it && typeof it.resolvedTopPagePath === "string"
          ? it.resolvedTopPagePath
          : typeof p.topPagePath === "string"
            ? p.topPagePath
            : null;
      return {
        itemId: it.itemId,
        ruleId: it.ruleId,
        ruleKey: it.ruleKey,
        severity: it.severity as Sev,
        query,
        impressions,
        clicks,
        position,
        suggestedAction: action,
        targetUrl: url,
      };
    })
    .filter((x): x is PerItemOpportunity => x != null)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 10);

  const severityMeta: Record<
    Sev,
    { label: string; cardBorder: string; badge: string; chip: string }
  > = {
    red: {
      label: "Action required",
      cardBorder: "border-red-300",
      badge: "bg-red-100 text-red-800 border-red-200",
      chip: "bg-red-50 text-red-800 border-red-200",
    },
    yellow: {
      label: "High-impact opportunities",
      cardBorder: "border-amber-300",
      badge: "bg-amber-100 text-amber-800 border-amber-200",
      chip: "bg-amber-50 text-amber-800 border-amber-200",
    },
    blue: {
      label: "Nice to have",
      cardBorder: "border-info-soft",
      badge: "bg-info-soft text-navy-dark border-info-soft",
      chip: "bg-info-soft text-navy-dark border-info-soft",
    },
  };

  function rationaleFor(group: RuleGroup): string {
    return group.rationaleTemplate.replace(/\{n\}/g, String(group.items.length));
  }

  function targetLink(item: Item): string | null {
    // Admin vendor edit page is keyed by id (route is /admin/vendors/[id]/edit
    // — there is no slug-based admin vendor route). targetId is the vendor.id
    // for every vendor-targeting rule; previous code used payload.slug which
    // always 404'd.
    if (item.targetType === "vendor" && item.targetId) {
      return `/admin/vendors/${item.targetId}/edit`;
    }
    if (item.targetType === "event" && item.payload && typeof item.payload.slug === "string") {
      return `/events/${item.payload.slug}`;
    }
    if (item.targetType === "venue" && item.payload && typeof item.payload.slug === "string") {
      return `/venues/${item.payload.slug}`;
    }
    if (
      item.targetType === "static_page" &&
      item.payload &&
      typeof item.payload.path === "string"
    ) {
      return item.payload.path;
    }
    // gsc_query items don't have a public detail page — surface a deep
    // link to the page the query is hitting instead. Prefer the
    // render-time resolved path (slug-history-aware) over the stored
    // payload.topPagePath; "stale" status falls through to no-link.
    if (item.targetType === "gsc_query") {
      const resolved =
        "resolvedTopPagePath" in item && typeof item.resolvedTopPagePath === "string"
          ? item.resolvedTopPagePath
          : null;
      const resolvedStatus = "resolvedTopPageStatus" in item ? item.resolvedTopPageStatus : null;
      if (resolved && resolvedStatus !== "stale") return resolved;
    }
    return null;
  }

  function targetLabel(item: Item): string {
    if (item.payload && typeof item.payload.businessName === "string") {
      return item.payload.businessName;
    }
    if (item.payload && typeof item.payload.name === "string") {
      return item.payload.name;
    }
    if (item.payload && typeof item.payload.query === "string") {
      return item.payload.query;
    }
    if (item.payload && typeof item.payload.label === "string") {
      return item.payload.label;
    }
    return item.targetId ?? "(global)";
  }

  function targetMeta(item: Item): string | null {
    // Compact second-line metadata per target type.
    const p = item.payload ?? {};
    const descLen = typeof p.descriptionLength === "number" ? `${p.descriptionLength} chars` : null;
    if (item.targetType === "vendor") {
      const loc = typeof p.location === "string" ? p.location : null;
      const exp = typeof p.daysUntil === "number" ? `${p.daysUntil}d to expiry` : null;
      return [loc, exp, descLen].filter(Boolean).join(" · ") || null;
    }
    if (item.targetType === "event") {
      const views = typeof p.views30d === "number" ? `${p.views30d} views/30d` : null;
      return [views, descLen].filter(Boolean).join(" · ") || null;
    }
    if (item.targetType === "venue") {
      return descLen;
    }
    if (item.targetType === "static_page") {
      const status = typeof p.status === "string" ? p.status : null;
      if (status === "missing") return "no meta description";
      const path = typeof p.path === "string" ? p.path : null;
      return [path, descLen].filter(Boolean).join(" · ") || null;
    }
    if (item.targetType === "gsc_query") {
      const pos = typeof p.position === "number" ? `pos ${p.position}` : null;
      const impr = typeof p.impressions === "number" ? `${p.impressions} impr` : null;
      // Show the path Google's reporting on. Prefer the render-time
      // resolved (slug-history-aware) value; if it differs from the
      // stored payload value, mark it "(renamed)" so the operator
      // knows the suggestion still points at a live page even though
      // the original GSC report didn't.
      const resolved =
        "resolvedTopPagePath" in item && typeof item.resolvedTopPagePath === "string"
          ? item.resolvedTopPagePath
          : null;
      const stored = typeof p.topPagePath === "string" ? p.topPagePath : null;
      let pathStr: string | null = null;
      if (resolved) {
        const status = "resolvedTopPageStatus" in item ? item.resolvedTopPageStatus : null;
        if (status === "renamed" && stored && stored !== resolved) {
          pathStr = `${resolved} (renamed from ${stored})`;
        } else if (status === "stale") {
          pathStr = `${resolved} (stale)`;
        } else {
          pathStr = resolved;
        }
      } else if (stored) {
        pathStr = stored;
      }
      return [pathStr, pos, impr].filter(Boolean).join(" · ") || null;
    }
    return null;
  }

  const totalRules = ruleGroups.size;

  return (
    <>
      <div className="mb-6 flex items-center justify-between flex-wrap gap-3">
        <p className="text-sm text-muted-foreground">
          {items.length === 0
            ? "No active recommendations. Run a scan to surface new ones."
            : `${items.length} active item${items.length === 1 ? "" : "s"} across ${totalRules} rule${
                totalRules === 1 ? "" : "s"
              }. Click any rule to expand affected targets.`}
        </p>
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted-foreground">
            {scanState.lastSuccessfulScanAt
              ? `Last successful scan: ${formatTimestampForServer(scanState.lastSuccessfulScanAt)}`
              : "Never scanned"}
          </span>
          <RecommendationScanButton />
        </div>
      </div>

      {/* REL3 (2026-06-08) — cycle-progress surface. The daily scan now
          runs N chunks per fire and persists a cursor across runs; the
          full sweep wraps around every ~2 days. This banner shows where
          the cursor sits so operators can correlate "tail-stale items"
          with "we're 2 chunks into the next cycle." */}
      {cycleState && (
        <div className="mb-6 rounded-md border border-border bg-muted/40 p-4 text-xs space-y-1">
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span className="font-medium text-foreground">Scan cycle progress</span>
            <span className="text-muted-foreground">
              cursor {cycleState.cursor} of {cycleState.totalRules} rules
              {cycleState.cursor === 0 ? " (at start)" : ""}
            </span>
            <span className="text-muted-foreground">
              {cycleState.completedCycles} completed cycle
              {cycleState.completedCycles === 1 ? "" : "s"}
            </span>
            {cycleState.lastRunAt && (
              <span className="text-muted-foreground">
                last run: {formatTimestampForServer(cycleState.lastRunAt)} (
                {cycleState.lastRunChunks} chunk{cycleState.lastRunChunks === 1 ? "" : "s"})
              </span>
            )}
          </div>
        </div>
      )}

      {/* Per-rule scan-error banners. PR #148 + #150 (this PR): scanAll
          catches per-rule failures, persists the message on
          recommendation_rules.last_scan_error, and clears on next success.
          Surfaces here so silent broken rules don't decay invisibly. */}
      {scanState.failedRules.length > 0 && (
        <div className="mb-6 rounded-md border border-red-300 bg-red-50 p-4">
          <p className="text-sm font-medium text-red-900 mb-2">
            {scanState.failedRules.length} rule
            {scanState.failedRules.length === 1 ? "" : "s"} failed during last scan
          </p>
          <ul className="space-y-2">
            {scanState.failedRules.map((fr) => (
              <li key={fr.ruleId} className="text-xs">
                <div className="font-mono text-red-900">{fr.ruleKey}</div>
                <div className="text-red-800 break-words">{fr.error}</div>
                <div className="text-red-700/80 mt-0.5">
                  Last successful scan:{" "}
                  {fr.lastScannedAt ? formatTimestampForServer(fr.lastScannedAt) : "never"}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Analyst Item 2 (2026-05-30): per-ITEM opportunities feed —
          top 10 individual gsc_query targets across all rules, sorted
          by impressions (impact proxy). Operator clicks a row and goes
          straight to a specific URL with a specific action; bridges
          the gap between the Site CTR KPI ("rewrite event title /
          description template" — abstract) and Monday work. Distinct
          from the per-rule rollup below. */}
      {perItemOpportunities.length > 0 && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>
              Top opportunities (next 10 to work){" "}
              <TileInfo id="recommendations.top-opportunities" title="Top opportunities" />
            </CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5">
              Highest-impact individual queries across all SEO rules. Sorted by impressions —
              biggest potential traffic recovery first.
            </p>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1.5 text-sm">
              {perItemOpportunities.map((o) => {
                const sevMeta = severityMeta[o.severity];
                return (
                  <li key={o.itemId} className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-2 min-w-0 flex-1">
                      <span
                        className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-medium border shrink-0 mt-0.5 ${sevMeta.chip}`}
                      >
                        {o.ruleKey === "page_1_zero_click_queries"
                          ? "0-click"
                          : o.ruleKey === "low_ctr_pages"
                            ? "low CTR"
                            : o.ruleKey === "seo_position_11_20"
                              ? "page 2"
                              : "SEO"}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm text-foreground truncate">{o.query}</div>
                        <div className="text-xs text-muted-foreground mt-0.5">
                          {o.targetUrl &&
                            (() => {
                              // OPE-1385 — a stored page path/URL: link it only when
                              // it is http(s) or a same-origin path.
                              const href = safeHref(o.targetUrl, { allowRelative: true });
                              return href ? (
                                <Link
                                  prefetch={false}
                                  href={href}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-royal hover:underline"
                                >
                                  {o.targetUrl}
                                </Link>
                              ) : (
                                <span>{o.targetUrl}</span>
                              );
                            })()}
                          {o.targetUrl && " · "}
                          <span className="tabular-nums">
                            {o.impressions} imp, {o.clicks} clicks, pos {o.position}
                          </span>
                          {" · "}
                          <span className="text-foreground">{o.suggestedAction}</span>
                        </div>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      {/* §10.3 opportunities feed — top 10 across all tiers ordered by score.
          Per-RULE rollup. Complement to the per-ITEM feed above. */}
      {opportunities.length > 0 && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>
              Top rules by impact ({opportunities.length}){" "}
              <TileInfo id="recommendations.top-rules" title="Top rules by impact" />
            </CardTitle>
            <p className="text-xs text-muted-foreground">
              Sorted by severity, then by number of affected items.
            </p>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1.5 text-sm">
              {opportunities.map(({ group: g }) => {
                const sevMeta = severityMeta[g.severity];
                return (
                  <li key={g.ruleId} className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      {/* OPE-1347 rework #8 — the list is sorted by SEVERITY,
                          so the chip names the severity. It used to print the
                          tier (T1/T2/T3), and a severity-sorted list labelled
                          by tier reads as unsorted. Tier stays, as a quiet tag. */}
                      <span
                        className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-medium border ${sevMeta.chip}`}
                      >
                        {sevMeta.label}
                      </span>
                      <span className="text-[10px] text-muted-foreground shrink-0">{g.tier}</span>
                      <span className="text-sm text-foreground truncate">{g.title}</span>
                    </div>
                    <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                      {g.items.length} affected
                    </span>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      {(["T1", "T2", "T3"] as Tier[]).map((tier) => {
        const groups = byTier[tier];
        if (groups.length === 0) return null;
        const tMeta = TIER_META[tier];
        return (
          <div key={tier} className="mb-8">
            <h2 className="text-sm font-semibold text-foreground uppercase tracking-wide mb-1 flex items-center gap-2">
              <span className="inline-block px-2 py-0.5 rounded text-xs font-medium border bg-muted text-foreground border-border">
                {tMeta.label}
              </span>
              <span className="text-muted-foreground font-normal">{groups.length}</span>
            </h2>
            <p className="text-xs text-muted-foreground mb-3">{tMeta.description}</p>
            <div className="space-y-3">
              {groups.map((group) => {
                const meta = severityMeta[group.severity];
                const count = group.items.length;
                const focused = focusRuleId === group.ruleId;
                const defaultOpen = count === 1 || focused;
                // OPE-1574 — render a window of rows, never all of them. A
                // collapsed <details> is still serialized into the HTML, so
                // rendering every item made this tab 39 MB. Counts above and
                // in the chip still come from the full group.items.
                const win = ruleRowWindow({ total: count, focused, page: focusPage });
                const ruleHref = (page: number) =>
                  `/admin/analytics?tab=recommendations&rule=${encodeURIComponent(group.ruleId)}${
                    page > 1 ? `&rpage=${page}` : ""
                  }#rule-${group.ruleId}`;
                return (
                  <Card key={group.ruleId} id={`rule-${group.ruleId}`} className={meta.cardBorder}>
                    <details open={defaultOpen} className="group">
                      <summary className="cursor-pointer p-5 list-none [&::-webkit-details-marker]:hidden">
                        <div className="flex items-start justify-between gap-4 flex-wrap">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-muted-foreground group-open:rotate-90 transition-transform inline-block">
                                ▶
                              </span>
                              <p className="text-sm font-semibold text-foreground">
                                {group.title}{" "}
                                <TileInfo id="recommendations.rule-group" title={group.title} />
                              </p>
                              <span
                                className={`inline-block px-2 py-0.5 rounded-full text-xs font-medium border ${meta.chip}`}
                              >
                                {group.totalMatchCount > count
                                  ? `${count} of ${group.totalMatchCount} affected`
                                  : `${count} affected`}
                              </span>
                              {/* OPE-1160 — the week-over-week chip is NOT
                                  measured. It compared the ACTIVE count now
                                  (seen by a scan in the last 7d, not acted on,
                                  not snoozed, rule enabled) with every item
                                  first seen by a week ago and not acted on —
                                  snoozed and aged-out items included. Prod
                                  2026-09-26: page_1_zero_click_queries showed
                                  "↓ −436" (108 now vs 544) for an improvement
                                  that never happened. Last week's ACTIVE count
                                  cannot be rebuilt: last_seen_at and snoozes are
                                  overwritten, not kept as history. */}
                              <span
                                className="inline-block px-1.5 py-0.5 rounded text-[10px] font-medium border tabular-nums text-muted-foreground bg-muted border-border"
                                title={RECS_WOW_UNAVAILABLE_REASON}
                              >
                                wk/wk —
                              </span>
                            </div>
                            <p className="text-sm text-foreground mt-1.5 ml-6">
                              {rationaleFor(group)}
                            </p>
                            <p className="text-xs text-muted-foreground mt-1 ml-6 flex items-center gap-2 flex-wrap">
                              <span>rule {group.ruleKey}</span>
                              <ScanFreshnessBadge lastScannedAt={group.lastScannedAt} />
                            </p>
                          </div>
                          <div className="shrink-0">
                            <RecommendationBulkActions
                              ruleId={group.ruleId}
                              itemCount={group.items.length}
                            />
                          </div>
                        </div>
                      </summary>
                      <div className="border-t border-border divide-y divide-gray-100">
                        {/* OPE-1574 — one shared collator, label computed once
                            per row: the per-call localeCompare(options) sort
                            of the 24K-row vendor rule cost seconds of CPU. */}
                        {sortRuleRowsByLabel(group.items, targetLabel)
                          .slice(win.start, win.end)
                          .map((item) => {
                            const link = targetLink(item);
                            const meta2 = targetMeta(item);
                            return (
                              <div
                                key={item.itemId}
                                className="px-5 py-3 flex items-start justify-between gap-4 flex-wrap hover:bg-muted"
                              >
                                <div className="min-w-0 flex-1">
                                  <p className="text-sm text-foreground">
                                    {link ? (
                                      <Link
                                        prefetch={false}
                                        href={link}
                                        className="text-royal hover:underline"
                                      >
                                        {targetLabel(item)}
                                      </Link>
                                    ) : (
                                      <span className="font-mono">{targetLabel(item)}</span>
                                    )}
                                  </p>
                                  {meta2 && (
                                    <p className="text-xs text-muted-foreground mt-0.5">{meta2}</p>
                                  )}
                                </div>
                                <RecommendationActions itemId={item.itemId} />
                              </div>
                            );
                          })}
                        {win.truncated && (
                          <div className="px-5 py-3 text-xs text-muted-foreground flex items-center gap-3 flex-wrap">
                            <span className="tabular-nums">
                              Showing {fmt(win.start + 1)}–{fmt(win.end)} of {fmt(count)}
                            </span>
                            {!focused ? (
                              <Link
                                prefetch={false}
                                href={ruleHref(1)}
                                className="text-royal hover:underline"
                              >
                                View all {fmt(count)}
                              </Link>
                            ) : (
                              <>
                                {win.page > 1 && (
                                  <Link
                                    prefetch={false}
                                    href={ruleHref(win.page - 1)}
                                    className="text-royal hover:underline"
                                  >
                                    ← Previous {RULE_PAGE_SIZE}
                                  </Link>
                                )}
                                <span>
                                  page {win.page} of {win.pageCount}
                                </span>
                                {win.page < win.pageCount && (
                                  <Link
                                    prefetch={false}
                                    href={ruleHref(win.page + 1)}
                                    className="text-royal hover:underline"
                                  >
                                    Next {RULE_PAGE_SIZE} →
                                  </Link>
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </details>
                  </Card>
                );
              })}
            </div>
          </div>
        );
      })}

      {/* Scan freshness — every enabled rule, including ones with zero
          current matches. Catches the chronic case the analyst flagged:
          rules that never finished a scan are invisible above because
          they produce no items, but they're still in the queue. Sorted
          stale-first so red rows are immediately visible. */}
      {scanState.allRules.length > 0 && (
        <Card className="mt-8">
          <CardHeader>
            <CardTitle className="text-sm">
              Scan freshness ({scanState.allRules.length} enabled rule
              {scanState.allRules.length === 1 ? "" : "s"})
              <TileInfo id="recommendations.scan-freshness" title="Scan freshness" />
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1 text-xs">
              {[...scanState.allRules]
                .sort((a, b) => {
                  const aMs = a.lastScannedAt ? a.lastScannedAt.getTime() : 0;
                  const bMs = b.lastScannedAt ? b.lastScannedAt.getTime() : 0;
                  // Stale first: NULL ranks oldest, then ascending time
                  // means most-stale at the top.
                  if (aMs === bMs) return a.ruleKey.localeCompare(b.ruleKey);
                  return aMs - bMs;
                })
                .map((r) => (
                  <li key={r.ruleId} className="flex items-center justify-between gap-3 py-0.5">
                    <span className="flex items-center gap-2 min-w-0 flex-1">
                      <span className="font-mono text-foreground truncate">{r.ruleKey}</span>
                      {r.hasError && (
                        <span className="inline-block px-1.5 py-0.5 rounded text-[10px] font-medium border bg-red-50 text-red-800 border-red-300 shrink-0">
                          last scan errored
                        </span>
                      )}
                    </span>
                    <span className="shrink-0">
                      <ScanFreshnessBadge lastScannedAt={r.lastScannedAt} />
                    </span>
                  </li>
                ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <p className="text-xs text-muted-foreground mt-6">
        Active items refresh on scan or when an item&apos;s match expires the 7-day window.
        Per-target Snooze hides an item temporarily; Mark done resolves it permanently. All actions
        are logged to <code>admin_actions</code>.
      </p>
    </>
  );
}

// ─── Existing tabs (unchanged below this line) ──────────────────────

// Allowed display sizes; anything else falls back to the default.
const INDEXNOW_LIMITS = [25, 100, 250] as const;
type IndexNowLimit = (typeof INDEXNOW_LIMITS)[number];

function parseIndexNowLimit(raw: string | undefined): IndexNowLimit {
  const n = Number(raw);
  return INDEXNOW_LIMITS.includes(n as IndexNowLimit) ? (n as IndexNowLimit) : 25;
}

/**
 * OPE-1602 item 6 — the one place IndexNow's operational state is shown. It was
 * split across this tab, a Bing-tab tile and card, and a Diagnostics card.
 */
function IndexNowOperationsCard({
  indexnow,
  quota,
}: {
  indexnow: IndexNowOps;
  quota: BingIndexNowQuota | null;
}) {
  // Kill-switch (paused) wins over cooldown, matching the breaker's precedence.
  // With no KV read the chip says Unknown, where this would have said Active.
  const inState: { label: string; className: string } = !indexnow.kvAvailable
    ? indexNowChip(indexnow)
    : indexnow.paused
      ? {
          label: `PAUSED${indexnow.pauseNote ? ` — ${indexnow.pauseNote}` : ""}`,
          className: "text-amber-600",
        }
      : indexnow.breaker.reason === "cooldown"
        ? {
            label: `Cooldown until ${
              indexnow.breaker.until
                ? formatTimestampForServer(new Date(indexnow.breaker.until))
                : "unknown"
            }`,
            className: "text-amber-600",
          }
        : { label: "Active", className: "text-emerald-600" };
  const attempted7d = indexnow.sent7d + indexnow.failed7d;
  const successRate7d =
    indexnow.countsAvailable && attempted7d > 0
      ? `${((indexnow.sent7d / attempted7d) * 100).toFixed(1)}%`
      : "—";

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle className="flex items-center justify-between gap-2">
          <span>
            IndexNow operations{" "}
            <TileInfo id="bing.indexnow-operations" title="IndexNow operations" />
          </span>
          <IndexNowKillSwitchToggle />
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-sm text-muted-foreground">Ping pipeline</p>
            <p className={`text-lg font-semibold mt-1 ${inState.className}`}>{inState.label}</p>
            {!indexnow.kvAvailable && (
              <p className="text-xs text-muted-foreground mt-1 italic">
                Breaker state unavailable (no KV binding).
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-6 text-sm">
            <div>
              <p className="text-xs text-muted-foreground">Sent 24h / 7d</p>
              <p className="font-semibold tabular-nums mt-1">
                {measurementText(indexNowCount(indexnow.sent24h, indexnow.countsAvailable), fmt)} /{" "}
                {measurementText(indexNowCount(indexnow.sent7d, indexnow.countsAvailable), fmt)}
              </p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Failed 24h / 7d</p>
              <p className="font-semibold tabular-nums mt-1">
                {measurementText(indexNowCount(indexnow.failed24h, indexnow.countsAvailable), fmt)}{" "}
                / {measurementText(indexNowCount(indexnow.failed7d, indexnow.countsAvailable), fmt)}
              </p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Success rate 7d</p>
              <p className="font-semibold tabular-nums mt-1">{successRate7d}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Skipped 24h</p>
              <p className="font-semibold tabular-nums mt-1">
                {measurementText(indexNowCount(indexnow.skipped24h, indexnow.countsAvailable), fmt)}
              </p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">BWT submit quota</p>
              <p className="font-semibold tabular-nums mt-1">
                {quota
                  ? `${fmt(quota.dailyRemaining)} / ${fmt(quota.dailyQuota)}`
                  : "— · quota API unavailable"}
              </p>
            </div>
          </div>
        </div>
        <p className="text-xs text-muted-foreground mt-3">
          Source: D1 indexnow_submissions + REL4/REL6 breaker in RATE_LIMIT_KV. BWT submit quota is
          the separate Bing Webmaster URL-submission API. &ldquo;Skipped&rdquo; counts
          dedup-suppressed, no-key, and breaker-paused submissions.
        </p>
      </CardContent>
    </Card>
  );
}

async function IndexNowTab({ limit: rawLimit, source }: { limit?: string; source?: string }) {
  const db = getCloudflareDb();
  const limit = parseIndexNowLimit(rawLimit);
  const [indexnowOps, quota] = await Promise.all([
    loadIndexNowOps(),
    getIndexNowQuota(getCloudflareEnv()).catch(() => null),
  ]);
  // Source filter: free-form (event.approve, vendor.create, etc.), but we
  // restrict to a sane set for the dropdown so admins don't have to guess.
  const trimmedSource = source?.trim() || null;

  // Build the source set for the dropdown by aggregating distinct values from
  // recent submissions. Cap to 50 distinct sources to bound the query cost.
  const distinctSources = await db
    .selectDistinct({ source: indexnowSubmissions.source })
    .from(indexnowSubmissions)
    .orderBy(indexnowSubmissions.source)
    .limit(50);

  const baseQuery = db
    .select()
    .from(indexnowSubmissions)
    .orderBy(desc(indexnowSubmissions.timestamp));

  const recent = trimmedSource
    ? await baseQuery.where(eq(indexnowSubmissions.source, trimmedSource)).limit(limit)
    : await baseQuery.limit(limit);

  const statusBadge = (status: string) => {
    const map: Record<string, string> = {
      success: "bg-green-100 text-green-800",
      failure: "bg-red-100 text-red-800",
      no_key: "bg-muted text-foreground",
      no_eligible_urls: "bg-yellow-100 text-yellow-800",
    };
    const cls = map[status] ?? "bg-muted text-foreground";
    return (
      <span className={`inline-block px-2 py-0.5 rounded text-xs font-medium ${cls}`}>
        {status}
      </span>
    );
  };

  // Filter URL builder — keeps `tab=indexnow` and other params, swaps the one
  // we're toggling. Server-component-driven, so each interaction is a navigation.
  const filterUrl = (overrides: { limit?: number; source?: string | null }) => {
    const sp = new URLSearchParams();
    sp.set("tab", "indexnow");
    const newLimit = overrides.limit ?? limit;
    if (newLimit !== 25) sp.set("indexnow_limit", String(newLimit));
    const newSource = overrides.source !== undefined ? overrides.source : trimmedSource;
    if (newSource) sp.set("indexnow_source", newSource);
    const qs = sp.toString();
    return `/admin/analytics?${qs}`;
  };

  return (
    <>
      <IndexNowOperationsCard indexnow={indexnowOps} quota={quota} />
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between flex-wrap gap-3">
            <CardTitle>
              Recent IndexNow submissions
              {trimmedSource ? ` · source=${trimmedSource}` : ""} (last {limit})
              <TileInfo id="indexnow.recent-submissions" title="Recent IndexNow submissions" />
            </CardTitle>
            <div className="flex items-center gap-2 text-sm">
              {/* Source dropdown — server-rendered <select> wrapped as a controlled
                navigation. We render distinct options from recent submissions. */}
              <form method="get" action="/admin/analytics" className="flex items-center gap-2">
                <input type="hidden" name="tab" value="indexnow" />
                {limit !== 25 && (
                  <input type="hidden" name="indexnow_limit" value={String(limit)} />
                )}
                <select
                  name="indexnow_source"
                  defaultValue={trimmedSource ?? ""}
                  className="rounded-md border border-border px-2 py-1 text-sm"
                >
                  <option value="">All sources</option>
                  {distinctSources.map((row) => (
                    <option key={row.source} value={row.source}>
                      {row.source}
                    </option>
                  ))}
                </select>
                <button
                  type="submit"
                  className="rounded-md border border-border px-2 py-1 text-sm hover:bg-muted"
                >
                  Apply
                </button>
              </form>
              <div className="inline-flex items-center bg-muted rounded-lg p-1 text-xs">
                {INDEXNOW_LIMITS.map((n) => (
                  <Link
                    prefetch={false}
                    key={n}
                    href={filterUrl({ limit: n })}
                    className={
                      "px-2 py-0.5 rounded " +
                      (n === limit
                        ? "bg-card shadow text-foreground"
                        : "text-muted-foreground hover:text-foreground")
                    }
                  >
                    {n}
                  </Link>
                ))}
              </div>
            </div>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr>
                <th className="text-left px-6 py-2 font-medium">Time</th>
                <th className="text-left px-6 py-2 font-medium">Source</th>
                <th className="text-right px-6 py-2 font-medium">URLs</th>
                <th className="text-left px-6 py-2 font-medium">Status</th>
                <th className="text-right px-6 py-2 font-medium">HTTP</th>
                <th className="text-left px-6 py-2 font-medium">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {recent.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-6 py-6 text-muted-foreground">
                    No IndexNow submissions recorded yet. Trigger one by editing a published blog
                    post or transitioning an event to APPROVED.
                  </td>
                </tr>
              ) : (
                recent.map((row) => {
                  let urlsArr: string[] = [];
                  try {
                    urlsArr = JSON.parse(row.urls) as string[];
                  } catch {
                    // leave empty
                  }
                  return (
                    <tr key={row.id} className="align-top">
                      <td className="px-6 py-2 whitespace-nowrap text-foreground tabular-nums">
                        {formatTimestampForServer(row.timestamp)}
                      </td>
                      <td className="px-6 py-2 font-mono text-xs text-foreground">{row.source}</td>
                      <td className="px-6 py-2 text-right tabular-nums">{fmt(row.urlCount)}</td>
                      <td className="px-6 py-2">{statusBadge(row.status)}</td>
                      <td className="px-6 py-2 text-right tabular-nums text-foreground">
                        {row.httpStatus ?? "—"}
                      </td>
                      <td className="px-6 py-2 text-xs text-foreground break-all max-w-md">
                        {row.errorMessage ? (
                          <span className="text-red-700">{row.errorMessage}</span>
                        ) : urlsArr.length === 0 ? (
                          "—"
                        ) : urlsArr.length === 1 ? (
                          <a
                            href={safeHref(urlsArr[0])}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-mono text-navy hover:underline"
                          >
                            {urlsArr[0]}
                          </a>
                        ) : (
                          <details className="cursor-pointer">
                            <summary className="select-none">
                              <span className="font-mono">{urlsArr[0]}</span>
                              <span className="text-muted-foreground">
                                {" "}
                                +{urlsArr.length - 1} more (click to expand)
                              </span>
                            </summary>
                            <ul className="mt-2 space-y-1 pl-4 border-l-2 border-border">
                              {urlsArr.map((url, i) => (
                                <li key={i} className="font-mono break-all">
                                  <a
                                    href={safeHref(url)}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-navy hover:underline"
                                  >
                                    {url}
                                  </a>
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>
    </>
  );
}

async function FirstPartyEventsTab() {
  const db = getCloudflareDb();
  const days = 30;
  const sinceTimestamp = new Date(Date.now() - days * 86400 * 1000);

  const [recent, summary] = await Promise.all([
    db
      .select()
      .from(analyticsEvents)
      .where(gte(analyticsEvents.timestamp, sinceTimestamp))
      .orderBy(desc(analyticsEvents.timestamp))
      .limit(100),
    db
      .select({
        eventName: analyticsEvents.eventName,
        count: sql<number>`COUNT(*)`,
      })
      .from(analyticsEvents)
      .where(gte(analyticsEvents.timestamp, sinceTimestamp))
      .groupBy(analyticsEvents.eventName)
      .orderBy(sql`COUNT(*) DESC`),
  ]);

  // OPE-1131 — a stopped beacon and a quiet month render the same table. Judge
  // the feed on the newest row it admitted (`recent` is newest-first).
  const beacon = recent[0]
    ? freshness(null, "analytics_events", recent[0].timestamp)
    : { state: "stale" as const, reason: `no events in ${days} days` };

  return (
    <>
      <Card className="mb-6">
        <CardHeader>
          <CardTitle>
            Event counts (last {days} days){" "}
            <TileInfo id="first-party-events.event-counts" title="Event counts" />
          </CardTitle>
          {beacon.state === "stale" && (
            <p className="text-xs text-orange-600 mt-1">
              🕒 beacon {beacon.reason} — counts below are not a live reading
            </p>
          )}
        </CardHeader>
        <CardContent className="p-0">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr>
                <th className="text-left px-6 py-2 font-medium">Event</th>
                <th className="text-right px-6 py-2 font-medium">Count</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {summary.length === 0 ? (
                <tr>
                  <td colSpan={2} className="px-6 py-6 text-muted-foreground">
                    No first-party events recorded yet.
                  </td>
                </tr>
              ) : (
                summary.map((row) => (
                  <tr key={row.eventName}>
                    <td className="px-6 py-2 font-mono text-xs text-foreground">{row.eventName}</td>
                    <td className="px-6 py-2 text-right tabular-nums">{fmt(row.count)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>
            Recent events <TileInfo id="first-party-events.recent-events" title="Recent events" />
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr>
                <th className="text-left px-6 py-2 font-medium">Time</th>
                <th className="text-left px-6 py-2 font-medium">Category</th>
                <th className="text-left px-6 py-2 font-medium">Event</th>
                <th className="text-left px-6 py-2 font-medium">User</th>
                <th className="text-left px-6 py-2 font-medium">Properties</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {recent.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-6 py-6 text-muted-foreground">
                    No events in the last {days} days.
                  </td>
                </tr>
              ) : (
                recent.map((row) => (
                  <tr key={row.id} className="align-top">
                    <td className="px-6 py-2 whitespace-nowrap text-foreground tabular-nums">
                      {formatTimestampForServer(row.timestamp)}
                    </td>
                    <td className="px-6 py-2 text-foreground">{row.eventCategory}</td>
                    <td className="px-6 py-2 font-mono text-xs text-foreground">{row.eventName}</td>
                    <td className="px-6 py-2 font-mono text-xs text-muted-foreground">
                      {row.userId ? row.userId.slice(0, 8) : "—"}
                    </td>
                    <td className="px-6 py-2 font-mono text-xs text-foreground break-all max-w-md">
                      {row.properties && row.properties !== "{}" ? row.properties : "—"}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>
    </>
  );
}

function TabBar({ currentTab }: { currentTab: TabKey }) {
  return (
    <div
      role="tablist"
      aria-label="Analytics sections"
      className="mb-6 flex flex-wrap items-center gap-2 border-b border-border pb-2"
    >
      {TABS.map((tab) => {
        const isActive = currentTab === tab.key;
        const href =
          tab.key === "overview" ? "/admin/analytics" : `/admin/analytics?tab=${tab.key}`;
        return (
          <Fragment key={tab.key}>
            <Link
              prefetch={false}
              href={href}
              role="tab"
              aria-selected={isActive}
              className={`inline-flex items-center px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${
                isActive
                  ? "bg-secondary text-secondary-foreground"
                  : "bg-muted text-foreground hover:bg-muted"
              }`}
            >
              {tab.label}
            </Link>
            {/* OPE-1602 item 6 — its own route, but it belongs beside Google. */}
            {tab.key === "google" && (
              <Link
                prefetch={false}
                href="/admin/stuck-urls"
                className="inline-flex items-center px-3 py-1.5 rounded-full text-sm font-medium transition-colors bg-muted text-foreground hover:bg-muted"
              >
                Stuck URLs
              </Link>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

type GscLoad =
  | {
      ok: true;
      queries: SiteSearchQueriesResult | null;
      sitemaps: SitemapStatus | null;
      /** OPE-312 (A3) — real property aggregate, distinct from `queries.totals`
       *  which only ever sums the rows that pull returned. */
      propertyTotals: SitePropertyTotals | null;
    }
  | { ok: false; kind: "config" | "api" | "unknown"; message: string };

async function loadGscData(window: WindowKey): Promise<GscLoad> {
  // OPE-1347 rework — the tab ignored the range selector: "Total clicks 23,826"
  // was the API default 28d while the selector read 7d. Both window-dependent
  // pulls now take the selected range; sitemap status has no window.
  const dateRange = gscWindowRange(windowDays(window));
  try {
    const env = getCloudflareEnv();
    const settled = await Promise.allSettled([
      // OPE-1161 D12 — top 25 BY CLICKS, as both cards below are labelled. The
      // helper defaults to impressions, which made "Top-25 query clicks" the
      // clicks of the 25 most-SEEN queries.
      getSiteSearchQueries(env, { rowLimit: 25, orderBy: "clicks", dateRange }),
      getSitemapStatus(env),
      // OPE-312 (A3) — real property totals. The rowLimit-25 pull above can
      // only ever sum its own 25 rows, so it must not feed a tile that says
      // "total".
      getSitePropertyTotals(env, { dateRange }),
    ]);
    const firstFailure = settled.find((r) => r.status === "rejected");
    if (firstFailure && firstFailure.status === "rejected") {
      const err = firstFailure.reason;
      // Surface config errors as a tab-level setup card; downgrade per-endpoint
      // failures to silent nulls so one outage doesn't blank the whole tab.
      if (err instanceof ScConfigError) {
        return { ok: false, kind: "config", message: err.message };
      }
    }
    const [queries, sitemaps, propertyTotals] = settled.map((r) =>
      r.status === "fulfilled" ? r.value : null
    );
    return {
      ok: true,
      queries: (queries as SiteSearchQueriesResult | null) ?? null,
      sitemaps: (sitemaps as SitemapStatus | null) ?? null,
      propertyTotals: (propertyTotals as SitePropertyTotals | null) ?? null,
    };
  } catch (error) {
    if (error instanceof ScConfigError) {
      return { ok: false, kind: "config", message: error.message };
    }
    if (error instanceof ScApiError) {
      return { ok: false, kind: "api", message: error.detail };
    }
    return {
      ok: false,
      kind: "unknown",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

// K11 (analyst 2026-06-01 EVE) — "Congrats on X clicks in 28 days" milestone
// rows from gsc_milestone_emails. siteUrl filter is critical: the table also
// holds milestones for the Maine Cardworks property; the MMATF chart must
// scope by site_url='https://meetmeatthefair.com/'. Hard-coded (not env-var)
// because this is the admin page for THIS site.
async function loadGscMilestones(): Promise<GscMilestonePoint[]> {
  const { gscMilestoneEmails } = await import("@/lib/db/schema");
  const { and, eq, asc } = await import("drizzle-orm");
  const db = getCloudflareDb();
  const rows = await db
    .select({
      threshold: gscMilestoneEmails.threshold,
      emailDate: gscMilestoneEmails.emailDate,
      reachedDate: gscMilestoneEmails.reachedDate,
      // OPE-456 — ruling option 3: plot BOTH Google's awarded badges and our
      // own derived threshold crossings, distinguished so neither pretends to
      // be the other. Google skipped several badges outright (row 13's note:
      // it jumped 1.5K → 3K), so a badge-only chart under-reports growth while
      // a chart that relabels derivations as badges would invent awards.
      source: gscMilestoneEmails.source,
    })
    .from(gscMilestoneEmails)
    .where(
      and(
        eq(gscMilestoneEmails.metric, "clicks"),
        eq(gscMilestoneEmails.windowDays, 28),
        eq(gscMilestoneEmails.siteUrl, "https://meetmeatthefair.com/")
      )
    )
    .orderBy(asc(gscMilestoneEmails.emailDate));
  // OPE-456 — points plot the REACHED date; see toMilestonePoints.
  return toMilestonePoints(rows);
}

/**
 * The trailing 28-day click total per day, from our own GSC dailies — the line
 * the milestone dots sit on. A milestone records only a new high, so without
 * this line a seasonal decline (31.2K on 2026-09-20 → 16.7K on 10-30) read as
 * "no data since Sep 19".
 *
 * Reads from 27 days before the chart's start so its first window is complete.
 * Refuses (returns []) if the table ever holds two GSC properties, for the same
 * reason the milestone derivation does: summing them would double every total.
 * Degrades to no line on any error — the milestone chart must still render.
 */
async function loadGscRollingClicks(): Promise<WindowTotal[]> {
  try {
    const { gscDailyTotals } = await import("@/lib/db/schema");
    const { gte: gteOp, asc } = await import("drizzle-orm");
    const from = new Date(
      Date.parse(`${MILESTONE_CHART_DEFAULT_START}T00:00:00Z`) - 27 * 86_400_000
    )
      .toISOString()
      .slice(0, 10);
    const rows = await getCloudflareDb()
      .select({
        siteUrl: gscDailyTotals.siteUrl,
        date: gscDailyTotals.date,
        clicks: gscDailyTotals.clicks,
      })
      .from(gscDailyTotals)
      .where(gteOp(gscDailyTotals.date, from))
      .orderBy(asc(gscDailyTotals.date));
    if (new Set(rows.map((r) => r.siteUrl)).size > 1) return [];
    return rollingWindowTotals(rows, 28);
  } catch {
    return [];
  }
}

async function GoogleTab({ window }: { window: WindowKey }) {
  // Milestone card reads from our own D1 (gsc_milestone_emails), not the
  // Search Console API — so it must render whether or not SC_SITE_URL is
  // configured. Load + render it ABOVE the GSC API gate. The GSC-API
  // sections below early-return GscErrorPanel when SC is unconfigured.
  const [milestones, rollingClicks] = await Promise.all([
    loadGscMilestones(),
    loadGscRollingClicks(),
  ]);
  const result = await loadGscData(window);
  if (!result.ok) {
    return (
      <>
        <GscMilestoneChartCard points={milestones} rolling={rollingClicks} />
        <GscErrorPanel kind={result.kind} message={result.message} />
      </>
    );
  }
  const { queries, sitemaps, propertyTotals } = result;
  const sitemapErrorCount = sitemaps?.sitemaps.reduce((acc, s) => acc + (s.errors ?? 0), 0) ?? 0;
  const sitemapWarningCount =
    sitemaps?.sitemaps.reduce((acc, s) => acc + (s.warnings ?? 0), 0) ?? 0;

  // Compute true indexed count from gsc_inspection_state. The Sitemaps API's
  // per-content `indexed` field has been deprecated by Google for years
  // (always returns 0 now) — the real per-URL signal lives in URL Inspection,
  // which our daily sweep persists into gsc_inspection_state.
  const { gscInspectionState } = await import("@/lib/db/schema");
  const { count, inArray } = await import("drizzle-orm");
  const dbForIndexed = getCloudflareDb();
  const [indexedRow, inspectedRow] = await Promise.all([
    dbForIndexed
      .select({ c: count() })
      .from(gscInspectionState)
      .where(inArray(gscInspectionState.lastVerdict, ["PASS", "SUCCESS"])),
    dbForIndexed.select({ c: count() }).from(gscInspectionState),
  ]);
  const indexedCount = indexedRow[0]?.c ?? 0;
  const inspectedCount = inspectedRow[0]?.c ?? 0;

  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-6">
        <Card>
          <CardContent className="p-6">
            {/* OPE-312 (A3) — property total, not the sum of the top 25. */}
            <p className="text-sm text-muted-foreground">
              Total clicks <TileInfo id="google.total-clicks" title="Total clicks" />
            </p>
            <p className="text-2xl font-bold text-foreground mt-1 tabular-nums">
              {propertyTotals ? fmt(propertyTotals.clicks) : <UnavailableBadge />}
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              {propertyTotals
                ? `${fmt(propertyTotals.impressions)} impressions · ${propertyTotals.dateRange.startDate} → ${propertyTotals.dateRange.endDate}`
                : "—"}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-6">
            {/* OPE-312 (A3) — this pull is rowLimit 25, so the tile says so
                rather than implying a site-wide figure. */}
            <p className="text-sm text-muted-foreground">
              Top-25 query clicks{" "}
              <TileInfo id="google.top25-query-clicks" title="Top-25 query clicks" />
            </p>
            <p className="text-2xl font-bold text-foreground mt-1 tabular-nums">
              {queries ? fmt(queries.totals.clicks) : <UnavailableBadge />}
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              {queries
                ? `${fmt(queries.totals.queries)} queries · ${fmt(queries.totals.impressions)} impressions`
                : "—"}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-6">
            <p className="text-sm text-muted-foreground">
              Sitemap status <TileInfo id="google.sitemap-status" title="Sitemap status" />
            </p>
            <p className="text-2xl font-bold text-foreground mt-1 tabular-nums">
              {fmt(indexedCount)} /{" "}
              <span className="text-base font-normal text-muted-foreground">
                {sitemaps ? fmt(sitemaps.totals.submitted) : <UnavailableBadge />}
              </span>
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              {/* OPE-1131 — with the Sitemaps API down, "0 errors" was a reading it never took. */}
              indexed / submitted ·{" "}
              {sitemaps
                ? `${fmt(sitemapErrorCount)} errors · ${fmt(sitemapWarningCount)} warnings`
                : "errors / warnings — · GSC Sitemaps unavailable"}
            </p>
            <p className="text-xs text-muted-foreground mt-2">
              Indexed = URLs with PASS verdict in our URL Inspection sweep ({fmt(inspectedCount)}{" "}
              inspected). GSC Sitemaps API stopped reporting per-URL indexed counts in 2022.
            </p>
          </CardContent>
        </Card>
      </div>

      <GscMilestoneChartCard points={milestones} rolling={rollingClicks} />

      <Card className="mb-6">
        <CardHeader>
          <CardTitle>
            Top GSC queries (by clicks){" "}
            <TileInfo id="google.top-queries" title="Top GSC queries (by clicks)" />
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr>
                <th className="text-left px-6 py-2 font-medium">Query</th>
                <th className="text-right px-6 py-2 font-medium">Clicks</th>
                <th className="text-right px-6 py-2 font-medium">Impressions</th>
                <th className="text-right px-6 py-2 font-medium">CTR</th>
                <th className="text-right px-6 py-2 font-medium">Avg position</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {!queries || queries.queries.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-6 py-6 text-muted-foreground">
                    No GSC query data for the current window.
                  </td>
                </tr>
              ) : (
                queries.queries.map((row, i) => (
                  <tr key={`${row.query}-${i}`}>
                    <td className="px-6 py-2 text-foreground truncate max-w-md">{row.query}</td>
                    <td className="px-6 py-2 text-right tabular-nums">{fmt(row.clicks)}</td>
                    <td className="px-6 py-2 text-right tabular-nums text-muted-foreground">
                      {fmt(row.impressions)}
                    </td>
                    <td className="px-6 py-2 text-right tabular-nums text-muted-foreground">
                      {(row.ctr * 100).toFixed(1)}%
                    </td>
                    <td className="px-6 py-2 text-right tabular-nums text-muted-foreground">
                      {row.position.toFixed(1)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>
            Submitted sitemaps{" "}
            <TileInfo id="google.submitted-sitemaps" title="Submitted sitemaps" />
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr>
                <th className="text-left px-6 py-2 font-medium">Path</th>
                <th className="text-right px-6 py-2 font-medium">Submitted</th>
                {/* OPE-90 — the per-sitemap "Indexed" GSC field is deprecated and
                    returns 0 unconditionally (misleading); dropped. "Last read"
                    (lastDownloaded) is the useful freshness signal, matching GSC's
                    own Sitemaps panel; "Last submitted" is the low-value register
                    date, kept as harmless secondary context. */}
                <th className="text-right px-6 py-2 font-medium">Warnings</th>
                <th className="text-right px-6 py-2 font-medium">Errors</th>
                <th className="text-left px-6 py-2 font-medium">Last read</th>
                <th className="text-left px-6 py-2 font-medium">Last submitted</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {!sitemaps || sitemaps.sitemaps.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-6 py-6 text-muted-foreground">
                    {/* OPE-1131 — a failed fetch is not "none submitted". */}
                    {sitemaps ? "No sitemaps submitted to GSC." : "GSC Sitemaps API unavailable."}
                  </td>
                </tr>
              ) : (
                sitemaps.sitemaps.map((row) => {
                  const submittedTotal = row.contents.reduce((acc, c) => acc + c.submitted, 0);
                  return (
                    <tr key={row.path}>
                      <td className="px-6 py-2 font-mono text-xs truncate max-w-md">{row.path}</td>
                      <td className="px-6 py-2 text-right tabular-nums">{fmt(submittedTotal)}</td>
                      <td className="px-6 py-2 text-right tabular-nums text-amber-700">
                        {fmt(row.warnings)}
                      </td>
                      <td className="px-6 py-2 text-right tabular-nums text-red-700">
                        {fmt(row.errors)}
                      </td>
                      <td className="px-6 py-2 text-foreground">
                        {row.lastDownloaded ? formatDateOnly(row.lastDownloaded) || "—" : "—"}
                      </td>
                      <td className="px-6 py-2 text-muted-foreground">
                        {row.lastSubmitted ? formatDateOnly(row.lastSubmitted) || "—" : "—"}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>
    </>
  );
}

function GscErrorPanel({ kind, message }: { kind: "config" | "api" | "unknown"; message: string }) {
  const isConfig = kind === "config";
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <BarChart3 className="w-5 h-5 text-muted-foreground" />
          {isConfig ? "Search Console not configured" : "Could not load Search Console data"}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-foreground mb-4">{message}</p>
        {isConfig && (
          <div className="text-sm text-foreground space-y-2">
            <p className="font-medium">One-time setup:</p>
            <ol className="list-decimal pl-5 space-y-2">
              <li>
                Confirm{" "}
                <span className="font-mono text-xs bg-muted px-1.5 py-0.5 rounded">
                  SC_SITE_URL
                </span>{" "}
                is set on the Pages deployment to either <code>sc-domain:meetmeatthefair.com</code>{" "}
                (Domain property) or <code>https://meetmeatthefair.com/</code> (URL-prefix
                property).
              </li>
              <li>
                Confirm the GA4 service account email has been granted access to the Search Console
                property under Settings → Users and permissions.
              </li>
              <li>Redeploy and reload this tab.</li>
            </ol>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

type BingLoad =
  | { ok: true; data: BingTabData }
  | { ok: false; kind: "config" | "api" | "unknown"; message: string };

// OPE-71 FIX 2 — operational truth for the IndexNow ping pipeline, so the Bing
// tab can distinguish "healthy, quota full" from "paused/cooling, nothing being
// sent" (which the raw quota "remaining" number can't). Reuses the existing
// breaker + kill-switch machinery and the indexnow_submissions ledger; adds NO
// new pinging.
interface IndexNowOps {
  breaker: BreakerState;
  paused: boolean;
  pauseNote: string | null;
  sent24h: number;
  failed24h: number;
  skipped24h: number;
  sent7d: number;
  failed7d: number;
  kvAvailable: boolean;
  /** OPE-1131 — false when the D1 read failed, so the zeros above are not counts. */
  countsAvailable: boolean;
}

const EMPTY_INDEXNOW_OPS: IndexNowOps = {
  breaker: { blocked: false, reason: null, until: null, note: null },
  paused: false,
  pauseNote: null,
  sent24h: 0,
  failed24h: 0,
  skipped24h: 0,
  sent7d: 0,
  failed7d: 0,
  kvAvailable: false,
  countsAvailable: false,
};

/**
 * Read IndexNow breaker/kill-switch state + a 24h/7d submission-status rollup.
 * NEVER throws — any failure (no KV, DB error) degrades to EMPTY_INDEXNOW_OPS so
 * the Bing tab still renders. Aggregation is a single group-by-status query over
 * the 7d window with a conditional 24h sub-count.
 */
async function loadIndexNowOps(): Promise<IndexNowOps> {
  try {
    const kv = getCloudflareRateLimitKv();
    // OPE-1161 E15 — the display reader: a KV read that throws is "unknown",
    // not "not paused" (the send path's fail-open reader showed a green Active).
    const [breaker, pause] = await Promise.all([
      checkIndexNowBreaker(kv),
      readIndexNowPauseForDisplay(kv),
    ]);

    const now = Date.now();
    const cutoff7d = new Date(now - 7 * 24 * 60 * 60 * 1000);
    const cutoff24hSec = Math.floor((now - 24 * 60 * 60 * 1000) / 1000);

    let sent24h = 0;
    let failed24h = 0;
    let skipped24h = 0;
    let sent7d = 0;
    let failed7d = 0;
    let countsAvailable = true;
    try {
      const db = getCloudflareDb();
      const rows = await db
        .select({
          status: indexnowSubmissions.status,
          count7d: count(),
          count24h: sql<number>`sum(case when ${indexnowSubmissions.timestamp} >= ${cutoff24hSec} then 1 else 0 end)`,
        })
        .from(indexnowSubmissions)
        .where(gte(indexnowSubmissions.timestamp, cutoff7d))
        .groupBy(indexnowSubmissions.status);
      for (const r of rows) {
        const c24 = Number(r.count24h ?? 0);
        const c7 = Number(r.count7d ?? 0);
        if (r.status === "success") {
          sent24h += c24;
          sent7d += c7;
        } else if (r.status === "failure") {
          failed24h += c24;
          failed7d += c7;
        } else {
          // no_key / no_eligible_urls / skipped / suppressed_dedup / breaker_paused / …
          skipped24h += c24;
        }
      }
    } catch {
      // DB read failed — breaker state is still useful, but the zeros are not
      // counts (OPE-1131: they rendered as "0 sent · 0 failed").
      countsAvailable = false;
    }

    return {
      breaker,
      paused: pause.paused,
      pauseNote: pause.note,
      sent24h,
      failed24h,
      skipped24h,
      sent7d,
      failed7d,
      kvAvailable: kv !== null && pause.readOk,
      countsAvailable,
    };
  } catch {
    return EMPTY_INDEXNOW_OPS;
  }
}

interface BingTabData {
  queries: BingQueryRow[];
  pages: BingPageRow[];
  crawl: BingCrawlStatsRow[];
  scan: BingSiteScanIssue[];
  indexnow: IndexNowOps;
  // OPE-72 — wired into the allSettled batch below. Traffic drives the KPI-header
  // WoW deltas + sparklines; sitemaps drive the submission table + duplicate-host
  // warning + index-coverage ratio. Both degrade to [] on failure.
  traffic: BingTrafficStatsRow[];
  sitemaps: BingSitemap[];
  /** OPE-1131 — reports that were REJECTED, so their `[]` is not "no data". */
  failed: BingReport[];
}

async function loadBingData(): Promise<BingLoad> {
  try {
    const env = getCloudflareEnv();
    // Run all Bing reports in parallel. Each result is independently catchable
    // so a transient failure on one (e.g. site-scan returning 404 before Bing
    // has completed a scan) doesn't blank the whole tab.
    const settled = await Promise.allSettled([
      getQueryStats(env),
      getPageStats(env),
      getCrawlStats(env),
      getSiteScanIssues(env),
      getTrafficStats(env),
      getSitemaps(env),
    ]);
    // If the first call (queries) hit BingConfigError, surface that as the
    // tab-level error so the operator knows the API key isn't set.
    const firstFailure = settled.find((r) => r.status === "rejected");
    if (firstFailure && firstFailure.status === "rejected") {
      const err = firstFailure.reason;
      if (err instanceof BingConfigError) {
        return { ok: false, kind: "config", message: err.message };
      }
    }
    const [queries, pages, crawl, scan, traffic, sitemaps] = settled.map((r) =>
      r.status === "fulfilled" ? r.value : null
    );
    const reportOrder: Array<BingReport | null> = [
      "queries",
      "pages",
      "crawl",
      "scan",
      "traffic",
      "sitemaps",
    ];
    const failed = settled.flatMap((r, i) =>
      r.status === "rejected" && reportOrder[i] ? [reportOrder[i] as BingReport] : []
    );
    // Operational IndexNow state — self-contained + non-throwing, so it never
    // affects whether the rest of the Bing tab renders.
    const indexnow = await loadIndexNowOps();
    return {
      ok: true,
      data: {
        queries: (queries as BingQueryRow[] | null) ?? [],
        pages: (pages as BingPageRow[] | null) ?? [],
        crawl: (crawl as BingCrawlStatsRow[] | null) ?? [],
        scan: (scan as BingSiteScanIssue[] | null) ?? [],
        indexnow,
        traffic: (traffic as BingTrafficStatsRow[] | null) ?? [],
        sitemaps: (sitemaps as BingSitemap[] | null) ?? [],
        failed,
      },
    };
  } catch (error) {
    if (error instanceof BingConfigError) {
      return { ok: false, kind: "config", message: error.message };
    }
    if (error instanceof BingApiError) {
      return { ok: false, kind: "api", message: error.detail };
    }
    return {
      ok: false,
      kind: "unknown",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

// ── OPE-72 Bing health-dashboard helpers ───────────────────────────────────

/** Map a WoW current-vs-prior comparison onto the TrendBadge `Trend` enum. */
function bingTrend(current: number, previous: number): Trend {
  const pct = deltaPct(current, previous);
  if (pct === null || pct === 0) return "flat";
  return pct > 0 ? "up" : "down";
}

/** Bing reports `-1` (and OPE-71 normalized some to `null`) as the "no ranked
 *  position" sentinel — surface those as an em dash rather than a bogus number. */
function fmtPos(pos: number | null): string {
  if (pos === null || pos < 0) return "—";
  return pos.toFixed(1);
}

/** Click-through rate as a percentage string; "—" when there are no impressions
 *  (division-by-zero guard, not a real 0% CTR). */
function fmtCtr(clicks: number, impressions: number): string {
  if (impressions <= 0) return "—";
  return `${((clicks / impressions) * 100).toFixed(1)}%`;
}

/**
 * Detect sitemap URLs that differ ONLY by a `www.` vs non-`www.` host on the
 * same path (e.g. https://www.x.com/sitemap.xml + https://x.com/sitemap.xml).
 * Serving both splits crawl signals across two canonical hosts. Returns the
 * `<bareHost><path>` keys that appear under more than one real host.
 */
function detectDuplicateHostSitemaps(sitemaps: BingSitemap[]): string[] {
  const hostsByKey = new Map<string, Set<string>>();
  for (const sm of sitemaps) {
    if (!sm.url) continue;
    let u: URL;
    try {
      u = new URL(sm.url);
    } catch {
      continue; // unparseable URL — can't compare hosts
    }
    const bareHost = u.host.replace(/^www\./i, "");
    const key = `${bareHost}${u.pathname}`;
    const set = hostsByKey.get(key) ?? new Set<string>();
    set.add(u.host);
    hostsByKey.set(key, set);
  }
  return [...hostsByKey.entries()].filter(([, hosts]) => hosts.size > 1).map(([key]) => key);
}

/** Severity → text/badge color for crawl-issue rows. */
function bingSeverityClass(severity: string): string {
  if (severity === "Error") return "text-red-700 bg-red-50";
  if (severity === "Warning") return "text-amber-700 bg-amber-50";
  return "text-muted-foreground bg-muted";
}

/**
 * OPE-1347 #10 — why a Bing series is empty, from the record: a never-populated
 * feed and a feed that STOPPED are different facts with different fixes.
 */
function bingEmptySeriesText(lastStoredDate: string | null, storedDays: number): string {
  if (!lastStoredDate || storedDays === 0) {
    return "No Bing traffic series yet (populates ~7–14 days post-verification).";
  }
  return `Bing feed stale — the live read returned no rows; last stored day ${lastStoredDate} (${storedDays} days stored).`;
}

async function BingTab() {
  const result = await loadBingData();
  if (!result.ok) {
    return <BingErrorPanel kind={result.kind} message={result.message} />;
  }
  // OPE-1347 #10 — the stored series' last day, so an empty live read says
  // "stale since <date>" instead of claiming the feed has never populated.
  // bing_daily_metrics held 131 days ending 2026-09-06 while the tab read
  // "No Bing traffic series yet (populates ~7–14 days post-verification)".
  const [lastStored] = await getCloudflareDb()
    .select({
      last: sql<string | null>`MAX(${bingDailyMetrics.date})`,
      days: sql<number>`COUNT(*)`,
    })
    .from(bingDailyMetrics);
  const { queries, pages, crawl, scan, indexnow, traffic, sitemaps, failed } = result.data;
  // OPE-1131 — headline figures that can say "not measured" (bing-tiles.ts).
  const clicks7dM = bingWeekTotal(
    traffic,
    (r) => r.clicks,
    failed.includes("traffic"),
    "bing_traffic"
  );
  const impr7dM = bingWeekTotal(
    traffic,
    (r) => r.impressions,
    failed.includes("traffic"),
    "bing_traffic"
  );
  const pagesIndexedM = bingPagesIndexed(crawl, failed.includes("crawl"));
  const crawlErrors7dM = bingWeekTotal(
    crawl,
    (r) => r.crawlErrors,
    failed.includes("crawl"),
    "bing_crawl"
  );
  const scanFailed = failed.includes("scan");
  const errorCount = scan.filter((i) => i.severity === "Error").length;
  const warningCount = scan.filter((i) => i.severity === "Warning").length;

  // ── Block 1 derivations — WoW (last 7d vs prior 7d) from the daily series ──
  const trafficAsc = [...traffic].sort((a, b) => a.date.localeCompare(b.date));
  const clicksSeries: SparklinePoint[] = trafficAsc
    .slice(-30)
    .map((r) => ({ date: r.date, value: r.clicks }));
  const imprSeries: SparklinePoint[] = trafficAsc
    .slice(-30)
    .map((r) => ({ date: r.date, value: r.impressions }));
  const last7 = trafficAsc.slice(-7);
  const prior7 = trafficAsc.slice(-14, -7);
  const clicks7d = last7.reduce((a, r) => a + r.clicks, 0);
  const clicksPrior7d = prior7.reduce((a, r) => a + r.clicks, 0);
  const impr7d = last7.reduce((a, r) => a + r.impressions, 0);
  const imprPrior7d = prior7.reduce((a, r) => a + r.impressions, 0);

  // Crawl rows arrive from Bing in an unsorted order — sort DESC by date so the
  // trend always runs to the most-recent day (fixes the stale-rows-on-top bug).
  const crawlDesc = [...crawl].sort((a, b) => b.date.localeCompare(a.date));
  const latestCrawl = crawlDesc[0] ?? null;
  const pagesIndexed = latestCrawl ? latestCrawl.totalPages : null;
  const crawlErrors7d = crawlDesc.slice(0, 7).reduce((a, r) => a + r.crawlErrors, 0);

  // Index coverage — Bing's site-wide in-index count ÷ our sitemap URLs.
  // OPE-1161 F18 — deduplicated: www/non-www copies once, and the sitemap index
  // not counted alongside the children it lists.
  const submittedUrlCount = bingSubmittedUrlCount(sitemaps);
  const coveragePct =
    pagesIndexed !== null && submittedUrlCount > 0
      ? (pagesIndexed / submittedUrlCount) * 100
      : null;

  const duplicateSitemapKeys = detectDuplicateHostSitemaps(sitemaps);

  const scanSorted = [...scan].sort(
    (a, b) =>
      (SITE_HEALTH_SEVERITY_RANK[a.severity.toUpperCase()] ?? 9) -
      (SITE_HEALTH_SEVERITY_RANK[b.severity.toUpperCase()] ?? 9)
  );

  // ── Block 5 — actionable issues synthesized from the loaded data ──
  const actionItems: string[] = [];
  if (indexnow.paused) {
    actionItems.push(
      `IndexNow pings paused${indexnow.pauseNote ? ` — ${indexnow.pauseNote}` : ""}`
    );
  }
  if (indexnow.breaker.reason === "cooldown") {
    actionItems.push("IndexNow breaker in cooldown — pings throttled");
  }
  if (duplicateSitemapKeys.length > 0) {
    actionItems.push(
      `Duplicate www + non-www sitemap (${duplicateSitemapKeys.length}) — pick one canonical host`
    );
  }
  if (crawlErrors7d > 0) {
    actionItems.push(`Crawl errors: ${fmt(crawlErrors7d)} across the last 7 crawl days`);
  }
  if (coveragePct !== null && coveragePct < 90) {
    actionItems.push(
      `Indexed ${coveragePct.toFixed(0)}% of sitemap URLs (<90%) — site-wide indexed pages below deduplicated sitemap URLs`
    );
  }
  if (errorCount > 0) {
    actionItems.push(`Bingbot crawl issues: ${fmt(errorCount)} error-severity`);
  }
  if (indexnow.failed24h > 0) {
    actionItems.push(`IndexNow failures: ${fmt(indexnow.failed24h)} in the last 24h`);
  }

  const actionInputsUnmeasured = bingActionInputsUnmeasured(failed, indexnow);

  // Green only for a MEASURED zero — an unavailable report is not clean.
  const crawlErrColor =
    crawlErrors7dM.state !== "ok" && crawlErrors7dM.state !== "stale"
      ? "text-muted-foreground"
      : crawlErrors7d === 0
        ? "text-emerald-600"
        : "text-amber-600";
  const coverageColor =
    coveragePct === null
      ? "text-foreground"
      : coveragePct > 95
        ? "text-emerald-600"
        : coveragePct < 90
          ? "text-red-600"
          : "text-amber-600";

  return (
    <>
      {/* ══ Block 1 — KPI header (7-day WoW) ══════════════════════════════ */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mb-4">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              Search clicks (7d) <TileInfo id="bing.search-clicks" title="Search clicks (7d)" />
            </CardTitle>
            <p className="text-xs text-muted-foreground">Bing · last 7 days vs prior 7</p>
          </CardHeader>
          <CardContent>
            <div className="flex items-end justify-between mb-2">
              <p className="text-2xl font-bold text-foreground tabular-nums">
                {measurementText(clicks7dM, fmt)}
              </p>
              {/* OPE-1347 #10 — no "+0% vs prior" under a "—": a trend over an
                  unmeasured window is the A4 defect in miniature. */}
              {clicks7dM.state === "ok" && (
                <TrendBadge
                  trend={bingTrend(clicks7d, clicksPrior7d)}
                  current={clicks7d}
                  previous={clicksPrior7d}
                />
              )}
            </div>
            {clicksSeries.length > 0 ? (
              <Sparkline
                points={clicksSeries}
                colorClass="stroke-blue-600"
                fillClass="fill-blue-100"
              />
            ) : (
              <p className="text-xs text-muted-foreground italic">
                {bingEmptySeriesText(lastStored?.last ?? null, Number(lastStored?.days ?? 0))}
              </p>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              Impressions (7d) <TileInfo id="bing.impressions" title="Impressions (7d)" />
            </CardTitle>
            <p className="text-xs text-muted-foreground">Bing · last 7 days vs prior 7</p>
          </CardHeader>
          <CardContent>
            <div className="flex items-end justify-between mb-2">
              <p className="text-2xl font-bold text-foreground tabular-nums">
                {measurementText(impr7dM, fmt)}
              </p>
              {impr7dM.state === "ok" && (
                <TrendBadge
                  trend={bingTrend(impr7d, imprPrior7d)}
                  current={impr7d}
                  previous={imprPrior7d}
                />
              )}
            </div>
            {imprSeries.length > 0 ? (
              <Sparkline
                points={imprSeries}
                colorClass="stroke-violet-600"
                fillClass="fill-violet-100"
              />
            ) : (
              <p className="text-xs text-muted-foreground italic">
                {bingEmptySeriesText(lastStored?.last ?? null, Number(lastStored?.days ?? 0))}
              </p>
            )}
          </CardContent>
        </Card>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mb-8">
        <Card>
          <CardContent className="p-6">
            <p className="text-sm text-muted-foreground">
              Pages indexed{" "}
              <TileInfo id="bing.pages-indexed" title="Pages indexed" measurement={pagesIndexedM} />
            </p>
            <p className="text-2xl font-bold text-foreground mt-1 tabular-nums">
              {measurementText(pagesIndexedM, fmt)}
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              {latestCrawl ? `Latest crawl ${latestCrawl.date}` : "No crawl data yet"}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-6">
            <p className="text-sm text-muted-foreground">
              Crawl errors (7d){" "}
              <TileInfo
                id="bing.crawl-errors"
                title="Crawl errors (7d)"
                measurement={crawlErrors7dM}
              />
            </p>
            <p className={`text-2xl font-bold mt-1 tabular-nums ${crawlErrColor}`}>
              {measurementText(crawlErrors7dM, fmt)}
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              {failed.includes("crawl")
                ? "Bing crawl report unavailable"
                : crawl.length === 0
                  ? "No crawl data yet"
                  : crawlErrors7d === 0
                    ? "Clean — no errors in last 7 crawl days"
                    : "Sum over last 7 crawl days"}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* ══ Block 2 — Search performance ═════════════════════════════════ */}
      <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">
        Search performance
      </h3>
      <Card className="mb-6">
        <CardHeader>
          <CardTitle>
            Top Bing queries <TileInfo id="bing.top-queries" title="Top Bing queries" />
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr>
                <th className="text-left px-6 py-2 font-medium">Query</th>
                <th className="text-right px-6 py-2 font-medium">Clicks</th>
                <th className="text-right px-6 py-2 font-medium">Impressions</th>
                <th className="text-right px-6 py-2 font-medium">CTR</th>
                <th className="text-right px-6 py-2 font-medium">Avg position</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {queries.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-6 py-6 text-muted-foreground">
                    {failed.includes("queries") ? (
                      "Bing query report unavailable — not measured."
                    ) : (
                      <>
                        No Bing query data yet. Bing typically takes 7&ndash;14 days after site
                        verification to start reporting search-performance data.
                      </>
                    )}
                  </td>
                </tr>
              ) : (
                [...queries]
                  .sort((a, b) => b.clicks - a.clicks)
                  .slice(0, 25)
                  .map((row, i) => (
                    <tr key={`${row.query}-${i}`}>
                      <td className="px-6 py-2 text-foreground truncate max-w-md">{row.query}</td>
                      <td className="px-6 py-2 text-right tabular-nums">{fmt(row.clicks)}</td>
                      <td className="px-6 py-2 text-right tabular-nums text-muted-foreground">
                        {fmt(row.impressions)}
                      </td>
                      <td className="px-6 py-2 text-right tabular-nums text-muted-foreground">
                        {fmtCtr(row.clicks, row.impressions)}
                      </td>
                      <td className="px-6 py-2 text-right tabular-nums text-muted-foreground">
                        {fmtPos(row.avgImpressionPosition)}
                      </td>
                    </tr>
                  ))
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Card className="mb-8">
        <CardHeader>
          <CardTitle>
            Top pages (Bing) <TileInfo id="bing.top-pages" title="Top pages (Bing)" />
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr>
                <th className="text-left px-6 py-2 font-medium">Page</th>
                <th className="text-right px-6 py-2 font-medium">Clicks</th>
                <th className="text-right px-6 py-2 font-medium">Impr.</th>
                <th className="text-right px-6 py-2 font-medium">CTR</th>
                <th className="text-right px-6 py-2 font-medium">Avg position</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {pages.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-6 py-6 text-muted-foreground">
                    {failed.includes("pages") ? (
                      "Bing page report unavailable — not measured."
                    ) : (
                      <>
                        No page data yet. Populates after Bing accumulates impression data
                        (typically 7&ndash;14 days post-verification).
                      </>
                    )}
                  </td>
                </tr>
              ) : (
                [...pages]
                  .sort((a, b) => b.clicks - a.clicks)
                  .slice(0, 15)
                  .map((row, i) => (
                    <tr key={`${row.page}-${i}`}>
                      <td className="px-6 py-2 font-mono text-xs truncate max-w-xs">{row.page}</td>
                      <td className="px-6 py-2 text-right tabular-nums">{fmt(row.clicks)}</td>
                      <td className="px-6 py-2 text-right tabular-nums text-muted-foreground">
                        {fmt(row.impressions)}
                      </td>
                      <td className="px-6 py-2 text-right tabular-nums text-muted-foreground">
                        {fmtCtr(row.clicks, row.impressions)}
                      </td>
                      <td className="px-6 py-2 text-right tabular-nums text-muted-foreground">
                        {fmtPos(row.avgImpressionPosition)}
                      </td>
                    </tr>
                  ))
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      {/* ══ Block 3 — Crawl & index health ═══════════════════════════════ */}
      <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">
        Crawl &amp; index health
      </h3>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
        <Card>
          <CardHeader>
            <CardTitle>
              Crawl trend <TileInfo id="bing.crawl-trend" title="Crawl trend" />
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <table className="w-full text-sm">
              <thead className="bg-muted text-muted-foreground">
                <tr>
                  <th className="text-left px-6 py-2 font-medium">Date</th>
                  <th className="text-right px-6 py-2 font-medium">Crawled</th>
                  <th className="text-right px-6 py-2 font-medium">Errors</th>
                  <th className="text-right px-6 py-2 font-medium">In index</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {crawlDesc.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-6 py-6 text-muted-foreground">
                      No crawl data yet. Bingbot needs to visit the site at least once; can take a
                      few days after sitemap submission.
                    </td>
                  </tr>
                ) : (
                  crawlDesc.slice(0, 30).map((row) => (
                    <tr key={row.date}>
                      <td className="px-6 py-2 tabular-nums text-foreground">{row.date}</td>
                      <td className="px-6 py-2 text-right tabular-nums">{fmt(row.crawledPages)}</td>
                      <td
                        className={`px-6 py-2 text-right tabular-nums ${
                          row.crawlErrors > 0 ? "text-red-600 font-medium" : "text-muted-foreground"
                        }`}
                      >
                        {fmt(row.crawlErrors)}
                      </td>
                      <td className="px-6 py-2 text-right tabular-nums text-muted-foreground">
                        {fmt(row.totalPages)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </CardContent>
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center justify-between gap-2">
                <span>
                  Crawl issues <TileInfo id="bing.crawl-issues" title="Crawl issues" />
                </span>
                <span className="text-xs font-normal text-muted-foreground">
                  {scanFailed
                    ? measurementText(bingScanIssueCount(scan, true), fmt)
                    : `${fmt(errorCount)} errors · ${fmt(warningCount)} warnings`}
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {scanFailed ? (
                <p className="text-sm text-muted-foreground">
                  Bing site-scan report unavailable — not measured, not healthy.
                </p>
              ) : scanSorted.length === 0 ? (
                <p className="text-sm text-emerald-600 font-medium">0 issues — healthy ✓</p>
              ) : (
                <ul className="space-y-2">
                  {scanSorted.map((issue, i) => (
                    <li
                      key={`${issue.issueType}-${i}`}
                      className="flex items-center justify-between gap-2 text-sm"
                    >
                      <span className="flex items-center gap-2">
                        <span
                          className={`px-1.5 py-0.5 rounded text-xs font-medium ${bingSeverityClass(
                            issue.severity
                          )}`}
                        >
                          {issue.severity}
                        </span>
                        <span className="text-foreground">{issue.issueType}</span>
                      </span>
                      <span className="tabular-nums text-muted-foreground">
                        {fmt(issue.affectedUrlCount)} URL
                        {issue.affectedUrlCount === 1 ? "" : "s"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-xs text-muted-foreground mt-3">
                From Bingbot&apos;s crawl (GetCrawlIssues). BWT&apos;s on-page Site Scan is UI-only
                / not exposed via API —{" "}
                <a
                  href="https://www.bing.com/webmasters/sitescan?siteUrl=https://meetmeatthefair.com/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-royal hover:text-navy"
                >
                  view in BWT
                </a>
                .
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>
                {/* OPE-1161 F18 — relabelled: the numerator is Bing's SITE-WIDE
                    in-index count (the API gives no per-sitemap figure), so this
                    compares two populations and can exceed 100%. */}
                Indexed (site-wide) vs sitemap URLs{" "}
                <TileInfo id="bing.index-coverage" title="Indexed (site-wide) vs sitemap URLs" />
              </CardTitle>
            </CardHeader>
            <CardContent>
              {coveragePct !== null ? (
                <>
                  <p className={`text-2xl font-bold tabular-nums ${coverageColor}`}>
                    {coveragePct.toFixed(0)}%
                  </p>
                  <p className="text-xs text-muted-foreground mt-1 tabular-nums">
                    {fmt(pagesIndexed ?? 0)} indexed ÷ {fmt(submittedUrlCount)} submitted (Σ sitemap
                    URLs)
                  </p>
                </>
              ) : (
                <>
                  <p className="text-sm text-muted-foreground">
                    Ratio unavailable —{" "}
                    {pagesIndexed === null
                      ? "no crawl index count yet"
                      : "no submitted URL count from sitemaps yet"}
                    .
                  </p>
                  <p className="text-xs text-muted-foreground mt-2 tabular-nums">
                    Pages indexed: {pagesIndexed !== null ? fmt(pagesIndexed) : "—"} · Submitted:{" "}
                    {submittedUrlCount > 0 ? fmt(submittedUrlCount) : "—"}
                  </p>
                </>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {/* ══ Block 4 — Sitemaps & submission ══════════════════════════════ */}
      <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">
        Sitemaps &amp; submission
      </h3>
      {duplicateSitemapKeys.length > 0 && (
        <div className="mb-4 rounded-md border-l-4 border-l-amber-400 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <span className="font-semibold">Duplicate www + non-www sitemap</span> — pick one
          canonical host. Affected path{duplicateSitemapKeys.length === 1 ? "" : "s"}:{" "}
          <span className="font-mono text-xs">{duplicateSitemapKeys.join(", ")}</span>
        </div>
      )}
      <Card className="mb-6">
        <CardHeader>
          <CardTitle>
            Submitted sitemaps <TileInfo id="bing.submitted-sitemaps" title="Submitted sitemaps" />
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr>
                <th className="text-left px-6 py-2 font-medium">URL</th>
                <th className="text-left px-6 py-2 font-medium">Submitted</th>
                <th className="text-left px-6 py-2 font-medium">Last crawled</th>
                <th className="text-right px-6 py-2 font-medium">URLs</th>
                <th className="text-left px-6 py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {sitemaps.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-6 py-6 text-muted-foreground">
                    No sitemaps reported by Bing yet. Submit a sitemap in Bing Webmaster Tools (or
                    via the resubmit_sitemap tool); Bing populates this after it fetches the feed.
                  </td>
                </tr>
              ) : (
                sitemaps.map((sm, i) => (
                  <tr key={`${sm.url}-${i}`}>
                    <td className="px-6 py-2 font-mono text-xs truncate max-w-xs">{sm.url}</td>
                    <td className="px-6 py-2 tabular-nums text-muted-foreground">
                      {sm.submitted ? formatDateOnly(new Date(sm.submitted)) : "—"}
                    </td>
                    <td className="px-6 py-2 tabular-nums text-muted-foreground">
                      {sm.lastCrawled ? formatDateOnly(new Date(sm.lastCrawled)) : "—"}
                    </td>
                    <td className="px-6 py-2 text-right tabular-nums">{fmt(sm.urlCount)}</td>
                    <td className="px-6 py-2 text-muted-foreground">{sm.status}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      {/* ══ Block 5 — Actionable issues ══════════════════════════════════ */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle>
            Action items <TileInfo id="bing.action-items" title="Action items" />
          </CardTitle>
        </CardHeader>
        <CardContent>
          {actionItems.length === 0 && actionInputsUnmeasured.length > 0 ? (
            // OPE-1161 E14 — an empty list over inputs we could not read is not
            // "healthy"; say what was not measured.
            <p className="text-sm text-muted-foreground">
              Nothing flagged — but not measured: {actionInputsUnmeasured.join(", ")}.
            </p>
          ) : actionItems.length === 0 ? (
            <p className="text-sm text-emerald-600 font-medium">No action items — healthy ✓</p>
          ) : (
            <ul className="space-y-2">
              {actionItems.map((item, i) => (
                <li key={i} className="flex items-start gap-2 text-sm text-foreground">
                  <AlertTriangle className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          )}
          {actionItems.length > 0 && actionInputsUnmeasured.length > 0 && (
            <p className="mt-3 text-xs text-muted-foreground">
              Also not measured: {actionInputsUnmeasured.join(", ")}.
            </p>
          )}
        </CardContent>
      </Card>
    </>
  );
}

// OPE-310 (audit A2) — the "Referring domains" card is gone.
//
// It was fed only by a manual BWT CSV import (Bing's API exposes no backlink
// data). That feed never ran: bing_backlinks held 0 rows across 0 snapshots at
// removal, so the card's entire production life was an empty table telling the
// operator to go import a CSV. A5's liveness ping plus the API-fed Bing tiles
// cover the real need. The store + import_bing_backlinks tool are untouched and
// the card is resurrectable from git if a use appears.

/**
 * OPE-310 (audit A4) — "unavailable", never 0.
 *
 * loadGscData downgrades a per-endpoint failure to null so one outage doesn't
 * blank the whole tab. The tiles then rendered `?? 0`, which states a fact we
 * do not have: an API timeout looked exactly like a genuine zero-click week.
 * Zero and unknown are different facts and must not share a rendering.
 *
 * Convention for the dashboard: when a fetch fails, show this badge. Reserve
 * the number for a number we actually received.
 */
function UnavailableBadge({ reason }: { reason?: string }) {
  return (
    <span
      className="inline-flex items-center rounded-md bg-muted px-2 py-0.5 text-sm font-medium text-muted-foreground align-middle"
      title={reason ?? "This figure could not be fetched — it is unknown, not zero."}
    >
      unavailable
    </span>
  );
}

function BingErrorPanel({
  kind,
  message,
}: {
  kind: "config" | "api" | "unknown";
  message: string;
}) {
  const isConfig = kind === "config";
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <BarChart3 className="w-5 h-5 text-muted-foreground" />
          {isConfig ? "Bing Webmaster Tools not configured" : "Could not load Bing data"}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-foreground mb-4">{message}</p>
        {isConfig && (
          <div className="text-sm text-foreground space-y-2">
            <p className="font-medium">One-time setup:</p>
            <ol className="list-decimal pl-5 space-y-2">
              <li>
                Sign in at{" "}
                <a
                  href="https://www.bing.com/webmasters/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-royal hover:text-navy"
                >
                  Bing Webmaster Tools
                </a>{" "}
                and verify ownership of <code>meetmeatthefair.com</code>.
              </li>
              <li>
                In Settings → API Access, generate an account-wide API key. Treat this key like a
                password — it grants read access to all sites under the account.
              </li>
              <li>
                Set the secret on the Worker:
                <pre className="mt-2 bg-muted p-2 rounded font-mono text-xs">
                  wrangler secret put BING_WEBMASTER_API_KEY
                </pre>
              </li>
              <li>Redeploy the main app, then reload this tab.</li>
            </ol>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ── Site Health helpers (OPE-49) ──────────────────────────────────────────
// A row is "stale" — i.e. the tiered sweep hasn't re-inspected it — once its
// last_detected_at is older than this, so its still-open status is unconfirmed.
const SITE_HEALTH_STALE_MS = 14 * 24 * 3600 * 1000;

const SITE_HEALTH_SEVERITY_RANK: Record<string, number> = { ERROR: 0, WARNING: 1, NOTICE: 2 };

/** Terse "what do I do about this" hint, keyed by issueType + tier. */
function nextStepForIssue(issueType: string, tier: "ACTION" | "EXPECTED"): string {
  if (tier === "EXPECTED") return "No action — expected for thin/seasonal pages";
  switch (issueType) {
    case "GSC_RICH_RESULT_FAIL":
      return "Fix structured-data field, then Request indexing";
    case "GSC_INSPECTION_NON_OK":
      return "Investigate crawl/return code";
    case "GSC_SITEMAP_ERRORS":
    case "GSC_SITEMAP_WARNINGS":
      return "Review the sitemap entry in Search Console";
    // OPE-1280 — an outbound link we store on a promoter/vendor record.
    case "URL_HEALTH_DOMAIN_TAKEOVER":
      return "Remove or replace the stored website — it now serves someone else's site";
    case "URL_HEALTH_CLOSURE_NOTICE":
      return "Read the notice, then check the organizer's upcoming listings";
    case "URL_HEALTH_HTTP_ERROR":
    case "URL_HEALTH_UNREACHABLE":
      return "Open the link; if it stays down, find the organizer's current site";
    default:
      if (issueType.startsWith("SITEMAP_")) return "Resubmit the sitemap in Bing Webmaster Tools";
      return "Investigate the flagged URL";
  }
}

interface SiteHealthRowInput {
  source: string;
  issueType: string;
  severity: string;
  url: string | null;
  message: string | null;
  lastDetectedAt: Date;
  snoozedUntil: Date | null;
}

interface SiteHealthGroup {
  key: string;
  source: string;
  issueType: string;
  severity: string;
  tier: "ACTION" | "EXPECTED";
  message: string | null;
  nextStep: string;
  urls: Array<{ url: string | null; lastDetectedAt: Date; snoozedUntil: Date | null }>;
  count: number;
  mostRecent: Date;
  stale: boolean;
}

/** Aggregate rows into (source + issueType + normalized-message) groups, each
 *  carrying the individual affected URLs for the expandable detail. */
function buildSiteHealthGroups(rows: SiteHealthRowInput[], now: number): SiteHealthGroup[] {
  const map = new Map<string, SiteHealthGroup>();
  for (const row of rows) {
    const tier: "ACTION" | "EXPECTED" = isExpectedNonIndexing(row.issueType, row.message)
      ? "EXPECTED"
      : "ACTION";
    const key = `${row.source}|${row.issueType}|${normalizeHealthMessageKey(row.message)}`;
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        source: row.source,
        issueType: row.issueType,
        severity: row.severity,
        tier,
        message: row.message,
        nextStep: nextStepForIssue(row.issueType, tier),
        urls: [],
        count: 0,
        mostRecent: row.lastDetectedAt,
        stale: false,
      };
      map.set(key, group);
    }
    group.urls.push({
      url: row.url,
      lastDetectedAt: row.lastDetectedAt,
      snoozedUntil: row.snoozedUntil,
    });
    group.count++;
    if (row.lastDetectedAt.getTime() > group.mostRecent.getTime()) {
      group.mostRecent = row.lastDetectedAt;
    }
  }
  const groups = Array.from(map.values());
  for (const g of groups) {
    g.stale = now - g.mostRecent.getTime() > SITE_HEALTH_STALE_MS;
    g.urls.sort((a, b) => b.lastDetectedAt.getTime() - a.lastDetectedAt.getTime());
  }
  groups.sort(
    (a, b) =>
      (SITE_HEALTH_SEVERITY_RANK[a.severity] ?? 9) - (SITE_HEALTH_SEVERITY_RANK[b.severity] ?? 9) ||
      b.mostRecent.getTime() - a.mostRecent.getTime()
  );
  return groups;
}

/** Server-rendered, JS-free expandable list of aggregated issue groups. Uses
 *  <details>/<summary> so each group's affected URLs can be expanded without a
 *  client component. */
function SiteHealthIssueGroups({
  groups,
  now,
  defaultOpen,
  emptyLabel,
}: {
  groups: SiteHealthGroup[];
  now: number;
  defaultOpen: boolean;
  emptyLabel: string;
}) {
  if (groups.length === 0) {
    return <p className="px-6 py-6 text-sm text-muted-foreground">{emptyLabel}</p>;
  }
  return (
    <div className="divide-y divide-gray-100">
      {groups.map((group) => {
        const sevColor =
          group.severity === "ERROR"
            ? "text-red-700"
            : group.severity === "WARNING"
              ? "text-amber-700"
              : "text-muted-foreground";
        return (
          <details
            key={group.key}
            open={defaultOpen}
            className={`px-6 py-3 ${group.stale ? "opacity-60" : ""}`}
          >
            <summary className="cursor-pointer text-sm">
              <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 align-middle">
                <span className={`font-medium ${sevColor}`}>{group.severity}</span>
                <span className="font-mono text-xs text-muted-foreground">{group.source}</span>
                <span className="font-medium text-foreground">{group.issueType}</span>
                {group.message && <span className="text-muted-foreground">· {group.message}</span>}
                <span className="tabular-nums text-xs text-muted-foreground">
                  {fmt(group.count)} URL{group.count === 1 ? "" : "s"}
                </span>
                <span className="tabular-nums text-xs text-muted-foreground">
                  last verified {formatStaleAge((now - group.mostRecent.getTime()) / 1000)} ago
                </span>
                {group.stale && (
                  <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                    stale
                  </span>
                )}
              </span>
            </summary>
            <p className="mt-1 text-xs text-royal">Next step: {group.nextStep}</p>
            <ul className="mt-2 space-y-1">
              {group.urls.map((u, i) => {
                const snoozed = u.snoozedUntil != null && u.snoozedUntil.getTime() > now;
                return (
                  <li
                    key={`${u.url ?? "null"}-${i}`}
                    className={`flex flex-wrap items-center gap-x-3 text-xs ${snoozed ? "opacity-50" : ""}`}
                  >
                    {u.url ? (
                      <a
                        href={safeHref(u.url, { allowRelative: true })}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="max-w-lg truncate font-mono text-royal hover:underline"
                      >
                        {u.url}
                      </a>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                    <span className="tabular-nums text-muted-foreground">
                      {formatStaleAge((now - u.lastDetectedAt.getTime()) / 1000)} ago
                    </span>
                    {snoozed && u.snoozedUntil && (
                      <span className="text-muted-foreground">
                        snoozed until {formatDateOnly(u.snoozedUntil)}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

// ─── OPE-391 unified Site Health presentation ───────────────────────
// Types only — the readers themselves are dynamically imported inside the
// tab so this page's other tabs do not pay for them.

const VERDICT_STYLES: Record<
  SiteHealthVerdict["status"],
  { wrap: string; dot: string; label: string }
> = {
  healthy: { wrap: "border-green-300 bg-green-50", dot: "bg-green-600", label: "Healthy" },
  // Deliberately amber, not grey. "We could not measure this" must look like
  // something to fix, not like a disabled feature.
  unknown: { wrap: "border-amber-300 bg-amber-50", dot: "bg-amber-500", label: "Unverified" },
  attention: { wrap: "border-amber-300 bg-amber-50", dot: "bg-amber-600", label: "Attention" },
  critical: { wrap: "border-red-300 bg-red-50", dot: "bg-red-600", label: "Needs attention" },
};

function VerdictBanner({ verdict }: { verdict: SiteHealthVerdict }) {
  const style = VERDICT_STYLES[verdict.status];
  return (
    <div className={`mb-6 rounded-lg border px-4 py-3 ${style.wrap}`}>
      <div className="flex items-start gap-3">
        <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${style.dot}`} />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">{verdict.headline}</p>
          {verdict.problems.length > 0 && (
            <ul className="mt-1.5 space-y-0.5">
              {verdict.problems.map((p) => (
                <li key={p.key} className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{p.label}:</span> {p.detail}
                  {p.href && (
                    <Link
                      prefetch={false}
                      href={p.href}
                      className="ml-1.5 text-royal hover:text-navy"
                    >
                      view
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

function InstrumentTile({ reading }: { reading: InstrumentReading }) {
  const tone =
    reading.severity === "critical"
      ? "text-red-700"
      : reading.severity === "attention"
        ? "text-amber-700"
        : reading.severity === "unknown"
          ? "text-muted-foreground"
          : "text-green-700";
  return (
    <Card>
      <CardContent className="p-5">
        <div className="flex items-baseline justify-between gap-2">
          <p className="text-sm text-muted-foreground">
            {reading.label}{" "}
            <TileInfo id={`site-health.instrument.${reading.key}` as const} title={reading.label} />
          </p>
          <span className={`text-xs font-medium uppercase tracking-wide ${tone}`}>
            {reading.severity === "ok" ? "ok" : reading.severity}
          </span>
        </div>
        <p className={`mt-1 text-3xl font-bold tabular-nums ${tone}`}>
          {/* An em dash, never 0 — see verdict.ts. */}
          {(() => {
            const shown =
              reading.displayValue !== undefined ? reading.displayValue : reading.actionItems;
            return shown === null ? "—" : fmt(shown);
          })()}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">{reading.detail}</p>
        {reading.href && (
          <Link
            prefetch={false}
            href={reading.href}
            className="mt-2 inline-flex items-center gap-1 text-xs text-royal hover:text-navy"
          >
            Detail <ArrowRight className="w-3 h-3" />
          </Link>
        )}
      </CardContent>
    </Card>
  );
}

/** A labelled count row, used across the data/engagement/email blocks. */
function StatRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-border/50 last:border-0">
      <span className="text-sm text-muted-foreground">
        {label}
        {hint && <span className="ml-1 text-xs opacity-70">({hint})</span>}
      </span>
      <span className="text-sm font-semibold text-foreground tabular-nums">{value}</span>
    </div>
  );
}

async function SiteHealthTab() {
  const db = getCloudflareDb();
  const env = getCloudflareEnv();
  const { getCurrentIssues } = await import("@/lib/site-health");
  const { getUnclassifiedOutboundDestinations } =
    await import("@/lib/url-classification-discovery");
  const { ClassifyDomainButtons } = await import("@/components/admin/classify-domain-buttons");
  const { SiteHealthSweepButton } = await import("@/components/admin/site-health-sweep-button");
  const { gscInspectionState } = await import("@/lib/db/schema");
  const { count: dCount } = await import("drizzle-orm");
  // OPE-391 — the three instruments "site health" actually spans. Loaded in
  // parallel; each reader degrades to an explicit unknown rather than a zero,
  // and `computeSiteHealthVerdict` refuses to say "healthy" while any of them
  // is unmeasured.
  const { getDataHealthReport } = await import("@/lib/site-health-unified/data-health");
  const { getEngagementReport, getEmailFacet } =
    await import("@/lib/site-health-unified/engagement");
  const { getTrafficReport } = await import("@/lib/site-health-unified/traffic");
  const { computeSiteHealthVerdict } = await import("@/lib/site-health-unified/verdict");
  const { technicalReading, dataReading, trafficReading } =
    await import("@/lib/site-health-unified/readings");
  const [issues, unclassifiedDestinations, inspectionRow, dataHealth, traffic, engagement, email] =
    await Promise.all([
      getCurrentIssues(db, { hideSnoozed: false }),
      getUnclassifiedOutboundDestinations(db, { days: 7, minClicks: 5 }),
      db.select({ c: dCount() }).from(gscInspectionState),
      getDataHealthReport(db),
      getTrafficReport(env),
      getEngagementReport(db),
      getEmailFacet(db),
    ]);
  const inspectionCount = inspectionRow[0]?.c ?? 0;
  const now = Date.now();
  const isActivelySnoozed = (snoozedUntil: Date | null | undefined) =>
    snoozedUntil != null && snoozedUntil.getTime() > now;
  const activeSnoozeCount = issues.filter((i) => isActivelySnoozed(i.snoozedUntil)).length;
  const isExpectedRow = (i: (typeof issues)[number]) =>
    isExpectedNonIndexing(i.issueType, i.message);
  // ACTION-tier counts drive the top-line cards so "open errors" reflects real
  // defects, not the expected non-indexing pile.
  const errorCount = issues.filter(
    (i) => i.severity === "ERROR" && !isExpectedRow(i) && !isActivelySnoozed(i.snoozedUntil)
  ).length;
  const warningCount = issues.filter(
    (i) => i.severity === "WARNING" && !isExpectedRow(i) && !isActivelySnoozed(i.snoozedUntil)
  ).length;
  const expectedCount = issues.filter(
    (i) => isExpectedRow(i) && !isActivelySnoozed(i.snoozedUntil)
  ).length;

  const groups = buildSiteHealthGroups(issues, now);
  const actionGroups = groups.filter((g) => g.tier === "ACTION");
  const expectedGroups = groups.filter((g) => g.tier === "EXPECTED");

  // OPE-391 — the rich-result subset drives the verdict's lead clause, because
  // it is the one technical issue class that is a real defect on a real page
  // rather than a coverage state. Counted from the same ACTION-tier filter as
  // the cards above, so the banner and the table can never disagree.
  const richResultFailCount = issues.filter(
    (i) =>
      i.issueType === "GSC_RICH_RESULT_FAIL" &&
      !isExpectedRow(i) &&
      !isActivelySnoozed(i.snoozedUntil)
  ).length;
  const readings = [
    technicalReading({ errorCount, warningCount, richResultFailCount }),
    dataReading(dataHealth),
    trafficReading(traffic),
  ];
  const verdict = computeSiteHealthVerdict(readings);

  return (
    <>
      {/* ── OPE-391 Block 0 — verdict ─────────────────────────────────
          One line answering "is the whole site healthy?" across all three
          instruments. `unknown` is a distinct state and never renders green:
          a health page that says "Healthy" because its data source is down
          would be the purest form of the failure it exists to catch. */}
      <VerdictBanner verdict={verdict} />

      {/* ── OPE-391 Block A — unified KPI header ──────────────────────── */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
        {readings.map((r) => (
          <InstrumentTile key={r.key} reading={r} />
        ))}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-6 mb-6">
        <Card>
          <CardContent className="p-6">
            <p className="text-sm text-muted-foreground">
              Action errors <TileInfo id="site-health.action-errors" title="Action errors" />
            </p>
            {/* OPE-1161 optional — red only when there IS an error (was fixed red, even at 0). */}
            <p
              className={`text-3xl font-bold mt-1 tabular-nums ${errorCount > 0 ? "text-red-700" : "text-foreground"}`}
            >
              {fmt(errorCount)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-6">
            <p className="text-sm text-muted-foreground">
              Action warnings <TileInfo id="site-health.action-warnings" title="Action warnings" />
            </p>
            <p
              className={`text-3xl font-bold mt-1 tabular-nums ${warningCount > 0 ? "text-amber-700" : "text-foreground"}`}
            >
              {fmt(warningCount)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-6">
            <p className="text-sm text-muted-foreground">
              Expected (non-indexing){" "}
              <TileInfo id="site-health.expected-count" title="Expected (non-indexing)" />
            </p>
            <p className="text-3xl font-bold text-muted-foreground mt-1 tabular-nums">
              {fmt(expectedCount)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-6">
            <p className="text-sm text-muted-foreground">
              Snoozed <TileInfo id="site-health.snoozed" title="Snoozed" />
            </p>
            <p className="text-3xl font-bold text-muted-foreground mt-1 tabular-nums">
              {fmt(activeSnoozeCount)}
            </p>
          </CardContent>
        </Card>
      </div>

      <Card id="technical">
        <CardHeader>
          <CardTitle>
            Action needed <TileInfo id="site-health.action-needed" title="Action needed" />
          </CardTitle>
          <p className="text-sm text-muted-foreground mt-1">
            Real defects — 5xx/fetch errors, broken structured data, sitemap errors, robots blocks.
            Near-identical rows are grouped; expand a group to see the affected URLs. Grey rows with
            a <span className="font-medium">stale</span> chip haven&apos;t been re-verified by the
            sweep in 14 days, so their open status is unconfirmed.
          </p>
        </CardHeader>
        <CardContent className="p-0">
          <SiteHealthIssueGroups
            groups={actionGroups}
            now={now}
            defaultOpen
            emptyLabel="No action-needed issues. Run the daily sweep to refresh."
          />
        </CardContent>
      </Card>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle>
            Expected (non-indexing){" "}
            <TileInfo id="site-health.expected-non-indexing" title="Expected (non-indexing)" />
          </CardTitle>
          <p className="text-sm text-muted-foreground mt-1">
            Normal GSC coverage states for thin / seasonal / duplicate pages (e.g. &quot;Discovered
            – currently not indexed&quot; on an off-season market page). Not defects — collapsed by
            default. Expand a group to review the URLs.
          </p>
        </CardHeader>
        <CardContent className="p-0">
          <SiteHealthIssueGroups
            groups={expectedGroups}
            now={now}
            defaultOpen={false}
            emptyLabel="No expected non-indexing rows."
          />
        </CardContent>
      </Card>

      <div className="mt-6 flex items-start justify-between flex-wrap gap-3 rounded-md border border-border bg-muted p-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">URL Inspection sweep</p>
          <p className="text-xs text-muted-foreground mt-1">
            Inspects up to 8 URLs per click against GSC&apos;s URL Inspection API and persists
            verdicts to <code>gsc_inspection_state</code>. Drives the Google tab&apos;s &quot;real
            indexed&quot; count and detects new health issues. Each inspection takes 3-5 seconds;
            larger batches hit Cloudflare&apos;s 30s request timeout. Run repeatedly until inspected
            count stops growing (~250+ clicks for the full ~2,000-URL sitemap).
          </p>
          <p className="text-xs text-muted-foreground mt-1 tabular-nums">
            Currently inspected: {fmt(inspectionCount)} URLs
          </p>
        </div>
        <SiteHealthSweepButton />
      </div>

      <p className="text-xs text-muted-foreground mt-4">
        Snooze (temporary mute) and resolve (durable &quot;fixed&quot;) actions are exposed via the
        API endpoints under <code>/api/admin/site-health/*</code> and the{" "}
        <code>get_site_health_issues</code> / <code>snooze_site_health_issue</code> /{" "}
        <code>resolve_site_health_issue</code> MCP tools — use the group&apos;s fingerprint from{" "}
        <code>get_site_health_issues</code>. A resolved issue re-opens automatically if the sweep
        re-detects it.
      </p>

      <Card className="mt-8">
        <CardHeader>
          <CardTitle>
            Unclassified outbound destinations{" "}
            <TileInfo
              id="site-health.unclassified-outbound"
              title="Unclassified outbound destinations"
            />
          </CardTitle>
          <p className="text-sm text-muted-foreground mt-1">
            Domains that received outbound ticket clicks in the last 7 days but aren&apos;t in{" "}
            <code>url_domain_classifications</code> yet. Classify each one so the ingestion gate
            (see <code>src/lib/url-classification.ts</code>) knows whether it&apos;s a legitimate
            ticket destination, a promoter, an aggregator to block, etc.
          </p>
        </CardHeader>
        <CardContent className="p-0">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr>
                <th className="text-left px-6 py-2 font-medium">Domain</th>
                <th className="text-right px-6 py-2 font-medium">7d clicks</th>
                <th className="text-left px-6 py-2 font-medium">Sample event</th>
                <th className="text-left px-6 py-2 font-medium">Classify as</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {unclassifiedDestinations.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-6 py-6 text-muted-foreground">
                    No unclassified destinations with 5+ clicks in the last 7 days. The gate is
                    holding.
                  </td>
                </tr>
              ) : (
                unclassifiedDestinations.map((row) => (
                  <tr key={row.domain} className="align-top">
                    <td className="px-6 py-3 font-mono text-xs text-foreground break-all">
                      {row.domain}
                    </td>
                    <td className="px-6 py-3 text-right tabular-nums font-medium">
                      {fmt(row.clicks)}
                    </td>
                    <td className="px-6 py-3 text-foreground break-all max-w-xs">
                      {row.sampleEventSlug ? (
                        <Link
                          prefetch={false}
                          href={`/events/${row.sampleEventSlug}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-royal hover:underline font-mono text-xs"
                        >
                          {row.sampleEventSlug}
                        </Link>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="px-6 py-3">
                      <ClassifyDomainButtons domain={row.domain} />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </CardContent>
      </Card>

      {/* ── OPE-391 Block B — data health ─────────────────────────────────
          Net-new: there was no Data Health surface anywhere in admin before
          this (/admin/data-health, /admin/recommendations and /admin/cpi all
          404). Counts are LIVE, not read from the nightly snapshot, so a dead
          canary cannot freeze them at their last good value. */}
      <Card className="mt-8" id="data-health">
        <CardHeader>
          <CardTitle>
            Data health — Goodwill discrepancy pipeline{" "}
            <TileInfo id="site-health.data-health" title="Data health" />
          </CardTitle>
          <p className="text-sm text-muted-foreground mt-1">
            Where our event data disagrees with a source we trust. Counts are queried live; the
            trend comes from the nightly snapshot.
          </p>
        </CardHeader>
        <CardContent>
          {dataHealth.snapshotStale && (
            <p className="mb-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <strong>Trend is stale.</strong>{" "}
              {dataHealth.latestSnapshotAgeDays === null
                ? "No health snapshot has ever been written — the nightly canary has never run."
                : `The newest snapshot is ${dataHealth.latestSnapshotAgeDays} days old, so the line below is not current.`}{" "}
              The live counts above it are unaffected.
            </p>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8">
            <div>
              <StatRow label="Open discrepancies" value={fmt(dataHealth.liveOpen)} hint="live" />
              <StatRow label="Outreach candidates" value={fmt(dataHealth.liveOutreachCandidates)} />
              <StatRow
                label="Weighted priority"
                value={dataHealth.liveWeightedPriority.toFixed(1)}
              />
              {/* OPE-1161 A5 — relabelled: no override action exists to count.
                  The query counts every discrepancy.* audit row (create +
                  resolve), and nothing in a resolve marks it as an override. */}
              <StatRow
                label="Operator discrepancy actions"
                value={fmt(dataHealth.operatorOverrides28d)}
                hint="28d · created + resolved"
              />
            </div>
            <div>
              {/* The honest coverage figure. `ground_truth_coverage` in the MCP
                  report counts superseded_* bookkeeping closures as resolved and
                  reads ~0.999 while meaning nothing — on 2026-08-30, 6,574 of its
                  7,039 numerator was one bulk duplicate cleanup. */}
              <StatRow
                label="Adjudicated coverage"
                value={
                  dataHealth.resolutions.adjudicatedCoverage === null
                    ? "— · nothing judged in 28d"
                    : fmtPct(dataHealth.resolutions.adjudicatedCoverage)
                }
                hint="judged rows only, 28d"
              />
              <StatRow
                label="Adjudicated"
                value={fmt(dataHealth.resolutions.adjudicated)}
                hint="28d"
              />
              <StatRow label="Dismissed" value={fmt(dataHealth.resolutions.dismissed)} hint="28d" />
              <StatRow
                label="Superseded"
                value={fmt(dataHealth.resolutions.superseded)}
                hint="bookkeeping, 28d"
              />
            </div>
          </div>

          {dataHealth.trend.length > 1 ? (
            <div className="mt-5">
              <p className="text-xs text-muted-foreground mb-1">
                Open discrepancies, {dataHealth.trend.length} days
                {dataHealth.liveVsSnapshotDelta !== null &&
                  Math.abs(dataHealth.liveVsSnapshotDelta) > 0 &&
                  ` · live count differs from the newest snapshot by ${dataHealth.liveVsSnapshotDelta > 0 ? "+" : ""}${dataHealth.liveVsSnapshotDelta}`}
              </p>
              <Sparkline
                points={dataHealth.trend.map((t) => ({ date: t.date, value: t.openCount }))}
                colorClass="stroke-amber-600"
                fillClass="fill-amber-100"
              />
            </div>
          ) : (
            <p className="mt-5 text-xs text-muted-foreground">
              Not enough snapshot history to draw a trend yet.
            </p>
          )}

          {/* B8 — never a silent zero. These metrics have no data source until
              the outreach communication layer ships. */}
          <p className="mt-4 text-xs text-muted-foreground">
            <strong>Awaiting Phase 2 promoter-reply data:</strong> calibration vs promoter-confirmed
            truth, false-flag rate, promoter reply rate. These are pending, not zero.
          </p>
        </CardContent>
      </Card>

      {/* ── OPE-391 Block D1 — traffic ────────────────────────────────── */}
      <Card id="traffic" className="mt-6">
        <CardHeader>
          <CardTitle>
            Traffic <TileInfo id="site-health.traffic" title="Traffic" />
          </CardTitle>
          <p className="text-sm text-muted-foreground mt-1">
            Organic search sessions, not raw active users — the raw figure is inflated by (direct)
            and bot traffic. Window ends {traffic.windowEndDate}, two days back, because GA4
            back-fills for roughly 48h and a window ending today invents a decline.
          </p>
        </CardHeader>
        <CardContent>
          {traffic.current === null ? (
            <p className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <strong>GA4 did not report.</strong> This is not zero traffic — the query failed or
              GA4 is misconfigured. The verdict above is marked unverified accordingly.
            </p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8">
              <div>
                <StatRow
                  label="Organic sessions"
                  value={fmt(traffic.current)}
                  hint={`${traffic.windowDays}d`}
                />
                <StatRow
                  label="Previous period"
                  value={traffic.previous === null ? "— · GA4 unavailable" : fmt(traffic.previous)}
                />
                <StatRow
                  label="Week over week"
                  value={
                    traffic.deltaPct === null
                      ? traffic.current == null || traffic.previous == null
                        ? "— · GA4 unavailable"
                        : "— · no sessions in previous window"
                      : `${traffic.deltaPct >= 0 ? "+" : ""}${Math.round(traffic.deltaPct * 100)}%`
                  }
                />
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── OPE-391 Block D2 — first-party engagement ──────────────────
          GA4 traffic is not engagement. These are the site's own beacons,
          which fire before any consent/adblock layer can drop them — on
          2026-08-25 GA4 saw 3,151 blog outbound clicks against our 4,113. */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle>
            On-site engagement — first-party{" "}
            <TileInfo id="site-health.engagement" title="On-site engagement" />
          </CardTitle>
          <p className="text-sm text-muted-foreground mt-1">
            Last {engagement.windowDays} days, from our own beacons. Anonymous behaviour; the email
            facet below is the identity-bearing half and is deliberately kept separate.
          </p>
        </CardHeader>
        <CardContent>
          {/* OPE-392 — the two named strips. Attendance intent is pre-visit
              (deciding to go); connected-to-source is the hand-off (leaving us
              for the organiser). Blended into one number, neither question has
              an answer. A zero here is real: these events ship with OPE-392 and
              their first-party series starts at deploy, since GA4's ~90 days
              cannot be backfilled into D1. */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-4 mb-4">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">
                Attendance intent
              </p>
              {engagement.intentStrip.map((e) => (
                <StatRow key={e.name} label={e.name} value={fmt(e.count)} />
              ))}
            </div>
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">
                Connected to the source
              </p>
              {engagement.connectedStrip.map((e) => (
                <StatRow key={e.name} label={e.name} value={fmt(e.count)} />
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-4">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">
                Engagement
              </p>
              {engagement.engagement.length === 0 ? (
                <p className="text-xs text-muted-foreground">No engagement events in window.</p>
              ) : (
                engagement.engagement.map((e) => (
                  <StatRow key={e.name} label={e.name} value={fmt(e.count)} />
                ))
              )}
            </div>
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">
                Conversion
              </p>
              {engagement.conversion.length === 0 ? (
                <p className="text-xs text-muted-foreground">No conversion events in window.</p>
              ) : (
                engagement.conversion.map((e) => (
                  <StatRow key={e.name} label={e.name} value={fmt(e.count)} />
                ))
              )}
            </div>
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">
                Blog outbound clicks by target
              </p>
              {engagement.blogTargetMix.map((t) => (
                <StatRow
                  key={t.name}
                  label={t.name}
                  value={`${fmt(t.count)} · ${
                    engagement.blogClickTotal === 0
                      ? "—"
                      : fmtPct(t.count / engagement.blogClickTotal)
                  }`}
                />
              ))}
            </div>
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">
                Top source posts
              </p>
              {engagement.topSourcePosts.map((t) => (
                <StatRow key={t.name} label={t.name} value={fmt(t.count)} />
              ))}
            </div>
          </div>

          <div className="mt-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">
              Internal searches returning nothing
            </p>
            {engagement.zeroResultSearches.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No zero-result searches in window — every search found something.
              </p>
            ) : (
              <>
                <p className="text-xs text-muted-foreground mb-1">
                  Each of these is a visitor who asked for something we do not have or cannot match.
                  Search fires as you type, so a real query also leaves its own prefixes here
                  (&quot;two brothers m&quot;, &quot;two brothers ma&quot;…) — read the longest form
                  of a repeated stem, not the count.
                </p>
                {engagement.zeroResultSearches.map((q) => (
                  <StatRow key={q.name} label={`"${q.name}"`} value={fmt(q.count)} />
                ))}
              </>
            )}
          </div>
        </CardContent>
      </Card>

      {/* ── OPE-391 Block E — email & relationship ─────────────────────── */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle>
            Email &amp; relationships{" "}
            <TileInfo id="site-health.email-relationships" title="Email & relationships" />
          </CardTitle>
          <p className="text-sm text-muted-foreground mt-1">
            Higher-intent, identity-bearing engagement — read by intent, not volume. Queue counts
            are all-time (an obligation stays open until closed); click-back rates cover the last{" "}
            {ENGAGEMENT_WINDOW_DAYS} days.
          </p>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-4">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">
                Inbound support queue
              </p>
              <StatRow label="Open obligations" value={fmt(email.openCount)} />
              <StatRow
                label="Oldest open"
                value={email.oldestOpenDays === null ? "—" : `${email.oldestOpenDays} days`}
              />
              {/* Triaged-out rows are cold outreach and clutter. Shown apart so
                  the open count is not read as "N people waiting on us". */}
              <StatRow
                label="Triaged out"
                value={fmt(email.triagedOutCount)}
                hint="not an obligation / duplicate"
              />
              {email.byStatus.map((sRow) => (
                <StatRow key={sRow.name} label={sRow.name} value={fmt(sRow.count)} />
              ))}
            </div>
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">
                Confirm click-back
              </p>
              <StatRow label="Newsletter submits" value={fmt(email.newsletterSubmits)} />
              <StatRow label="Newsletter confirms" value={fmt(email.newsletterConfirms)} />
              <StatRow
                label="Confirm rate"
                value={
                  email.newsletterConfirmRate === null
                    ? "— · no newsletter submits"
                    : fmtPct(email.newsletterConfirmRate)
                }
              />
              <StatRow label="Register views" value={fmt(email.registerViews)} />
              <StatRow label="Register interacted" value={fmt(email.registerInteracted)} />
              <StatRow label="Register submitted" value={fmt(email.registerSubmitted)} />
            </div>
          </div>

          {/* Never a zero. There is no open/click telemetry to report. */}
          <p className="mt-4 rounded border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <strong>Blind spot, not zero:</strong> outbound opens, click-through and deliverability
            are <em>not measurable</em> on Cloudflare <code>cf-email</code> — there is no tracking
            pixel and no delivery-event feed (OPE-177). Any dashboard showing 0% open rate here
            would be reporting an absent instrument as a result. Reply counts also undercount:
            replies sent outside the ledger are invisible (OPE-361/353).
          </p>
        </CardContent>
      </Card>
    </>
  );
}
