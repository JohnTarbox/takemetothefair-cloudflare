/**
 * OPE-1159 — Overview tab KPI cards (row 1, the §10.3/§6.3 KPI rows, and the
 * 30d/90d sparkline strips). Every entry is written from the loader that
 * computes the number (src/lib/analytics-overview/*.ts, src/lib/kpi-states.ts,
 * src/lib/ga4.ts, src/lib/search-console.ts), not from the card's label.
 */
import type { TileDefinition } from "./types";

export const OVERVIEW_KPI_TILES = {
  "overview.google-clicks": {
    measures:
      "Total Google search clicks for the whole property (an un-dimensioned GSC query), compared with the equal-length period just before it.",
    source: "Google Search Console API; the Bing footer line is Bing Webmaster GetQueryStats.",
    window:
      "Follows the window selector (default 7d): exactly that many days, ending yesterday for 7/28/30/90, otherwise ending 3 days ago. Cached 15 min.",
    caveats:
      "Google only; Bing is added as a footer, never summed in. The Bing figure is rolling: it sums every row GetQueryStats returns and ignores the window. The prior period is the same length as the current one.",
  },
  "overview.conversions": {
    measures:
      "Count of outbound_ticket_click plus outbound_application_click events in the window, compared with the equal-length period just before it.",
    source: "D1 `analytics_events` (first-party click beacon).",
    window: "Follows the window selector (default 7d), rolling from now; live D1 read, no cache.",
    caveats:
      "Clicks out to a ticket or application URL, not purchases or submitted applications. Contact clicks are not counted. No bot or duplicate filter in the query. Shows the 🕒 chip if the newest analytics_events row of any kind is over 6h old.",
  },
  "overview.catalog-growth": {
    measures:
      "New rows created in the window: APPROVED events plus all venues plus all vendors, compared with the prior period. Footer shows all-time totals.",
    source: "D1 `events`, `venues`, `vendors` (created_at).",
    window: "Follows the window selector (default 7d), rolling from now; live D1 read.",
    caveats:
      "Events count only if APPROVED now (TENTATIVE, pending and later-rejected excluded), including past events. Venue and vendor counts have no status filter and include soft-deleted vendors, so they differ from Sitemap quality's vendor and event totals.",
  },
  "overview.enhanced-profile-revenue": {
    measures:
      "Vendors with the enhanced_profile flag set, multiplied by a hard-coded $29. Footer shows how many had enhanced_profile_started_at in the window.",
    source: "D1 `vendors` (enhanced_profile, enhanced_profile_started_at).",
    window:
      "Headline is all-time current state; the new count follows the window selector (default 7d). Live D1 read.",
    caveats:
      "Not billing data: counts the flag, not payments. Does not check expiry date or soft-deletion itself; an expired profile counts until the expiry sweep clears the flag. The $29 constant is not read from any pricing source.",
  },
  "overview.site-ctr": {
    measures:
      "Site-wide Google CTR over 7 days: the same figure the badge is coloured from. A secondary line shows the window view over the top 500 queries.",
    source:
      "Google Search Console API (query plus page dimensions). Badge: D1 `gsc_daily_totals`, via `kpi_state_history`.",
    window:
      "Big number and badge: 7 days ending 2 days ago (GSC lag), recomputed every 10 min. The window-view line follows the selector.",
    caveats:
      "The big number is the badge's own value, so number and colour always agree. The window-view line uses the top 500 queries only (anonymized queries and the long tail excluded). Falls back to the window view if no badge value exists.",
    thresholds:
      "Badge: green at 2.0% or more, red below 1.0%, amber between. STALE if GSC data is over 120h old, or if the badge recompute stopped over 1h ago. Red or stale enters the action queue as P0.",
  },
  "overview.conversion-rate": {
    measures:
      "Ticket and application clicks — outbound_ticket_click (excluding the 'Official Event Website' fallback, ctaSource=source_url) plus outbound_application_click — from organic search visitors, divided by GA4 sessions whose medium is organic, over 7 days.",
    source:
      "D1 `analytics_events` (numerator; the click's trafficMedium, recorded GA4-style at landing) and the GA4 Data API (organic sessions).",
    window:
      "Fixed 7 days ending 48h ago (GA4 finalization lag); ignores the window selector. GA4 cached 10 min.",
    caveats:
      "OPE-1165: clicks record their traffic source from the day it shipped. Until 21 days of attributed clicks exist the rate shows 'not measured' and the badge is INDETERMINATE (out of the action queue); the footer then counts clicks from all sources. Attribution is per browser tab (utm → referrer → direct), close to but not identical with GA4's 30-minute session. No bot filter on clicks. Thresholds reset 2026-09-30 (OPE-265, John) from 8%/5% to 4.5%/3%: no 28- or 90-day window had reached 8%. Since OPE-265 the event-page button also falls back to the organizer source page when there is no ticket URL; from 2026-10-01 to 2026-11-16 those clicks were counted here (~85% of the numerator by mid-November). OPE-1658 split them out to the Official-site click rate tile; clicks before 10-01 carry no ctaSource and count here.",
    thresholds:
      "GREEN at 2.0% and up, RED below 1.25%, AMBER between (John, 2026-12-22, OPE-1658), on the organic basis. The old 4.5%/3% pair was ruled on the combined numerator; the badge was held INDETERMINATE from 2026-11-16 until this ruling. STALE still applies if GA4 data is over 96h old or the badge recompute stopped over 1h ago.",
  },
  "overview.official-site-click-rate": {
    measures:
      "outbound_ticket_click events with ctaSource=source_url — the 'Official Event Website' fallback button shown when an event has no ticket URL — from organic search visitors, divided by the same GA4 organic sessions as the conversion rate, over 7 days.",
    source:
      "D1 `analytics_events` (numerator, trafficMedium=organic) and the GA4 Data API (organic sessions).",
    window: "Same fixed 7 days ending 48h ago as the conversion rate; ignores the window selector.",
    caveats:
      "Split out of the conversion rate on 2026-11-16 (OPE-1658); it and the conversion rate sum to the old combined rate. The button links only to source URLs that pass the url_domain_classifications ticket gate, so third-party directory pages are excluded.",
    thresholds: "None — value only until there is a baseline (OPE-1658).",
  },
  "overview.account-engagement": {
    measures:
      "Self-serve vendor claims plus event favorites plus outbound_contact_click events, divided by the count of every first-party analytics event in the window.",
    source:
      "D1 `admin_actions` (vendor.claim_self_serve), `user_favorites` (EVENT), `analytics_events`.",
    window: "Follows the window selector (default 7d), rolling from now; live D1 read.",
    caveats:
      "The denominator is all analytics_events rows of every type, not sessions or visitors, so this is not a per-visit rate. Claims and favorites come from other tables than the denominator. No colour or target.",
  },
  "overview.aeo-referrals": {
    measures:
      "GA4 sessions whose session source exactly matches a listed AI-engine domain: ChatGPT, Perplexity, Copilot, Claude, Gemini, plus an Other bucket.",
    source: "GA4 Data API (sessionSource, sessions).",
    window:
      "GA4 range 7daysAgo to today: 8 calendar days including today's partial day. Ignores the window selector. Cached 10 min.",
    caveats:
      "DuckDuckGo hosts are not counted (duckduckgo.com is search; noai.duckduckgo.com has AI off). Bing Copilot chat arrives as www.bing.com and is not counted. Only hostnames on the list count.",
    thresholds:
      "Display-only colour, not in the KPI state machine or action queue: green at 10 or more, amber 5 to 9, red below 5.",
  },
  "overview.ai-assistant-referrals": {
    measures:
      "OPE-1938 — per calendar month, visitors and outbound clicks whose traffic source is an AI assistant: ChatGPT, Perplexity, Gemini, Copilot, Claude. The big number is the current month's visitors; the footer lists the last 6 months.",
    source:
      "Visitors: GA4 Data API (yearMonth, sessionSource, activeUsers), summed across AI sources. Clicks: D1 `analytics_events` outbound_ticket_click + outbound_application_click whose trafficSource (recorded at landing) is an AI assistant. Same as the MCP tool get_ai_assistant_referrals.",
    window:
      "The last 6 calendar months in UTC, current month partial. Ignores the window selector. GA4 cached 10 min; D1 live.",
    caveats:
      "Matched host-wise and case-insensitive on the referrer host or utm_source (chatgpt.com, chat.openai.com, perplexity.ai, gemini.google.com, copilot.microsoft.com, copilot.com, claude.ai, and bare utm tokens like `perplexity`). Bing Copilot chat arrives as bing.com and is not counted. A visitor from two assistants in one month counts twice. Clicks include Official Event Website fallback clicks. Unlike the AEO card (exact hostnames, sessions, 7 days), this also counts bare utm tokens. No colour or target.",
  },
  "overview.contact-scorecard": {
    measures:
      "OPE-1511 — share of contact emails (mail from a non-rejected promoter contact, one per email, not per intent row) that got a human reply within 1 New York business day, with the prior window beside it. The footer adds coverage, their reply rate to our outreach, and leakage counts.",
    source:
      "D1 promoter-contacts table, `inbound_emails`, `email_send_ledger` (reply:manual* / operator:outbound), `promoter_outreach_attempts`, `support_obligations`. The same computation as the MCP tool get_contact_scorecard, whose description lists every query.",
    window:
      "Fixed 28 days rolling from now, compared with the 28 days before. Ignores the window selector. Live D1 read.",
    caveats:
      "A FLOOR: replies sent from Gmail never reach email_send_ledger, so an email John answered from Gmail counts as unanswered here. Business days skip weekends and US federal holidays. Rates show — on an empty denominator, never 0%.",
  },
  "overview.facebook-traffic": {
    measures:
      "GA4 sessions (and summed active users) from Facebook sources such as facebook.com, m.facebook.com, l.facebook.com, fb.me and facebook.",
    source: "GA4 Data API source/medium report (the top 10 rows by sessions).",
    window:
      "GA4 range 28daysAgo to today, including today's partial day. Ignores the window selector. Cached 10 min.",
    caveats:
      "Only the top 10 source/medium rows are read; a Facebook row below the cut is missed (shown as a capped sample when 10 rows return). Users are summed across rows, so one person on two Facebook sources counts twice.",
  },
  "overview.brand-share": {
    measures:
      "Share of Google clicks from branded queries (meet me at the fair, meetmeatthefair, mmatf, take me to the fair): the same figure the badge is coloured from.",
    source:
      "Google Search Console API (query plus page dimensions). Badge via `kpi_state_history`.",
    window:
      "Big number and badge: 28 days ending 3 days ago. The 'last N d view' line follows the window selector.",
    caveats:
      "Top 500 queries only; anonymized queries are excluded. The big number is the badge's own value, so number and colour agree; falls back to the window view if no badge value exists.",
    thresholds:
      "Badge, lower is better: green at 40% or less, red above 60%, amber between. STALE if GSC data is over 120h old or the recompute stopped over 1h ago. Red or stale is a P0 action.",
  },
  "overview.sitemap-quality": {
    measures:
      "Share of vendors and publicly visible events whose completeness score is 40 or more, the sitemap inclusion gate: the badge's own figure. Footer gives pass counts.",
    source: "D1 `vendors` and `events` (completeness_score). Badge via `kpi_state_history`.",
    window: "Current state, all-time; live D1 read. Badge recomputed every 10 minutes.",
    caveats:
      "The big number counts publicly visible events (the badge's basis); the 'all-status view' line counts every event of any status. Not the same population as Catalog growth.",
    thresholds:
      "Badge: green at 75% or more, red below 60%, amber between. STALE if no vendor or event edited in 72h, or the recompute stopped over 1h ago. Red or stale is a P0 action.",
  },
  "overview.time-to-index": {
    measures:
      "Median, p90 and mean seconds from an IndexNow submission to the first Google crawl, over the most recent 1,000 resolved URLs.",
    source:
      "D1 `time_to_index_log` (lag_seconds), seeded by IndexNow submissions and resolved by the GSC sweep.",
    window:
      "Latest 1,000 resolved rows by first crawl time, any age; live D1 read. Badge uses rows first crawled in the last 30 days.",
    caveats:
      "Rows are only admitted on an IndexNow submission, and admission froze on 2026-06-13 (IndexNow paused), so this describes a closed cohort. The badge line (30-day median) appears only when the badge has a value; the grid is the latest resolved rows of any age.",
    thresholds:
      "Badge on the 30-day median, lower is better: green at 24h or less, red above 72h. STALE when no row admitted in 7 days, which is where it sits. Stale or red is a P0 action.",
  },
  "overview.search-visibility-trend": {
    measures:
      "Daily Google search clicks for the whole property, one point per day, with the chart's total.",
    source: "Google Search Console API (date dimension).",
    window:
      "The selected window (7 days when the selector is 1d), minus the unreported tail (usually the latest 3 days). Cached 15 min.",
    caveats:
      "Google only; no Bing. The total is the sum of the days drawn, so it covers fewer days than the title says.",
  },
  "overview.conversions-trend": {
    measures:
      "Daily count of outbound_ticket_click plus outbound_application_click events, one point per UTC day, with the chart's total.",
    source: "D1 `analytics_events`.",
    window:
      "The selected window in UTC days, today included (7 days when the selector is 1d). Live D1 read.",
    caveats:
      "Clicks out, not purchases or submitted applications. Contact clicks are not counted. No bot filter.",
  },
  "overview.publishing-trend": {
    measures: "Daily count of IndexNow submission rows with status success, one point per UTC day.",
    source: "D1 `indexnow_submissions`.",
    window:
      "The selected window in UTC days, today included (7 days when the selector is 1d, and at most 30). Live D1 read.",
    caveats:
      "Counts successful IndexNow pings, not content published. While the indexnow:paused kill-switch is set the total reads 'not measured — paused', not 0. There is no 90-day version: rows older than 30 days are deleted.",
  },
} satisfies Record<string, TileDefinition>;
