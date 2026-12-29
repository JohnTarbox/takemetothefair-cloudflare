/**
 * OPE-1938 (Part 2) — the reads behind the monthly AI-assistant referral
 * count. Read-only: no writer, no cron, no new table.
 *
 *  - Visitors: GA4 Data API, live (cached 10 min by `runReport`), dimensions
 *    `yearMonth` + `sessionSource`, metrics `activeUsers` + `sessions`. The
 *    stored `ga4_daily_metrics` table holds site totals only (no source
 *    split), so it cannot answer this.
 *  - Outbound clicks: D1 `analytics_events`, ticket + application outbound
 *    clicks, grouped by UTC month and `properties.trafficSource`. Synthetic
 *    rows (OPE-1498) are excluded.
 *
 * Both sides are classified by the same `classifyAiAssistant`.
 */
import { and, gte, inArray, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { analyticsEvents } from "@/lib/db/schema";
import type * as schema from "@/lib/db/schema";
import { runReport, type Ga4Env } from "@/lib/ga4";
import { CONVERSION_CLICK_EVENTS } from "@/lib/analytics/organic-conversion-clicks";
import { notSynthetic } from "@/lib/analytics/synthetic-traffic";
import {
  AI_SOURCE_PREFILTER_SUBSTRINGS,
  groupAiReferralsByMonth,
  lastMonths,
  type AiClickRow,
  type AiReferralMonth,
  type AiVisitorRow,
} from "@/lib/analytics/ai-referrals";

type Db = DrizzleD1Database<typeof schema>;

export const AI_REFERRAL_DEFAULT_MONTHS = 6;
export const AI_REFERRAL_MAX_MONTHS = 24;

/** First instant (UTC) of the oldest month in `months` (`YYYY-MM`). */
function monthStart(month: string): Date {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1));
}

const TRAFFIC_SOURCE = sql<
  string | null
>`json_extract(${analyticsEvents.properties}, '$.trafficSource')`;
const MONTH = sql<string>`strftime('%Y-%m', ${analyticsEvents.timestamp}, 'unixepoch')`;

/** Outbound ticket + application clicks per (UTC month, trafficSource) since `since`. */
export async function readOutboundClicksBySourceMonth(db: Db, since: Date): Promise<AiClickRow[]> {
  const rows = await db
    .select({ month: MONTH, source: TRAFFIC_SOURCE, clicks: sql<number>`count(*)` })
    .from(analyticsEvents)
    .where(
      and(
        inArray(analyticsEvents.eventName, [...CONVERSION_CLICK_EVENTS]),
        gte(analyticsEvents.timestamp, since),
        sql`${TRAFFIC_SOURCE} IS NOT NULL`,
        notSynthetic(analyticsEvents.properties)
      )
    )
    .groupBy(MONTH, TRAFFIC_SOURCE);
  return rows
    .filter((r): r is { month: string; source: string; clicks: number } => r.source !== null)
    .map((r) => ({ month: r.month, source: r.source, clicks: Number(r.clicks) }));
}

/** GA4 activeUsers + sessions per (yearMonth, sessionSource) for AI-looking sources. */
export async function readGa4AiVisitorsByMonth(
  env: Ga4Env,
  startDate: string,
  opts: { skipCache?: boolean } = {}
): Promise<AiVisitorRow[]> {
  const res = await runReport(
    env,
    {
      dateRanges: [{ startDate, endDate: "today" }],
      dimensions: [{ name: "yearMonth" }, { name: "sessionSource" }],
      metrics: [{ name: "activeUsers" }, { name: "sessions" }],
      dimensionFilter: {
        orGroup: {
          expressions: AI_SOURCE_PREFILTER_SUBSTRINGS.map((value) => ({
            filter: {
              fieldName: "sessionSource",
              stringFilter: { matchType: "CONTAINS" as const, value, caseSensitive: false },
            },
          })),
        },
      },
      limit: 1000,
    },
    opts
  );
  return (res.rows ?? []).map((row) => ({
    month: row.dimensionValues?.[0]?.value ?? "",
    source: row.dimensionValues?.[1]?.value ?? "",
    visitors: Number(row.metricValues?.[0]?.value ?? 0) || 0,
    sessions: Number(row.metricValues?.[1]?.value ?? 0) || 0,
  }));
}

export interface AiReferralReport {
  months: AiReferralMonth[];
  /** Why visitors are null, when GA4 could not be read. */
  ga4Error: string | null;
  generatedAt: string;
  notes: string[];
}

export const AI_REFERRAL_NOTES: readonly string[] = [
  "Sources: ChatGPT (chatgpt.com, chat.openai.com, oai.com, utm chatgpt/openai), Perplexity (perplexity.ai, utm perplexity), Gemini (gemini.google.com, bard.google.com, utm gemini/bard), Copilot (copilot.microsoft.com, copilot.com, bing.com/chat, utm copilot), Claude (claude.ai, utm claude). Host-wise, case-insensitive, subdomains included.",
  "visitors = GA4 activeUsers by sessionSource, summed across AI sources (a person arriving from two assistants in one month counts twice). Live GA4 Data API, cached 10 min.",
  "clicks = first-party D1 analytics_events outbound_ticket_click + outbound_application_click whose trafficSource (recorded at landing, OPE-1165) is an AI assistant. Includes Official Event Website fallback clicks. Synthetic rows excluded.",
  "Months are calendar months in UTC (GA4 uses the property's time zone). The current month is partial. Bing Copilot chat arrives as bing.com with no path and is not counted.",
];

/** The full monthly report. GA4 failure degrades to visitors = null, never throws for it. */
export async function loadAiReferralReport(
  db: Db,
  env: Ga4Env,
  opts: { months?: number; now?: Date; skipCache?: boolean } = {}
): Promise<AiReferralReport> {
  const count = Math.min(
    Math.max(Math.trunc(opts.months ?? AI_REFERRAL_DEFAULT_MONTHS), 1),
    AI_REFERRAL_MAX_MONTHS
  );
  const now = opts.now ?? new Date();
  const months = lastMonths(now, count);
  const since = monthStart(months[0]);

  const [clickRows, visitors] = await Promise.all([
    readOutboundClicksBySourceMonth(db, since),
    readGa4AiVisitorsByMonth(env, since.toISOString().slice(0, 10), {
      skipCache: opts.skipCache,
    }).then(
      (rows) => ({ rows, error: null as string | null }),
      (e: unknown) => ({
        rows: null,
        error: e instanceof Error ? e.message : String(e),
      })
    ),
  ]);

  return {
    months: groupAiReferralsByMonth({ months, visitorRows: visitors.rows, clickRows }),
    ga4Error: visitors.error,
    generatedAt: now.toISOString(),
    notes: [...AI_REFERRAL_NOTES],
  };
}
