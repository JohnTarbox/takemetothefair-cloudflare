/**
 * OPE-1938 (Part 2) — monthly visitors and outbound clicks whose traffic
 * source is an AI assistant: ChatGPT, Perplexity, Gemini, Copilot, Claude.
 *
 * Pure helpers only (no I/O), so the classifier and the monthly grouping are
 * unit-testable. The reads live in `ai-referrals-read.ts`.
 *
 * ── Where a "source" string comes from ─────────────────────────────────────
 *
 *  - Visitors: GA4 `sessionSource`. A hostname for a plain referral
 *    (`chatgpt.com`, `perplexity.ai`), or the utm_source value when the link
 *    carried one (ChatGPT appends `utm_source=chatgpt.com`).
 *  - Outbound clicks: `analytics_events.properties.trafficSource`, recorded at
 *    landing by `classifyTrafficSource` (OPE-1165): the utm_source value
 *    lower-cased, else the referrer host with `www.` stripped. Production holds
 *    `chatgpt.com`, `perplexity`, `perplexity.ai`, `gemini` and `copilot.com`
 *    (read 2026-12-28), so bare utm tokens must classify too.
 *
 * ── Matching ──────────────────────────────────────────────────────────────
 *
 * Host-wise and case-insensitive: a host matches a listed domain when it IS
 * that domain or a subdomain of it (`www.perplexity.ai`), never by substring,
 * so `notchatgpt.com` or `claude-monet-fair.org` do not count. A value with no
 * dot is a utm token and must equal one of the listed tokens exactly. Bing
 * Copilot chat counts only when a path is present (`bing.com/chat`); a bare
 * `bing.com` / `bing` is search and is NOT counted. GA4 sessionSource and our
 * own trafficSource are host-only, so Bing chat traffic is invisible in both.
 */

export type AiAssistant = "chatgpt" | "perplexity" | "gemini" | "copilot" | "claude";

export const AI_ASSISTANT_ORDER: readonly AiAssistant[] = [
  "chatgpt",
  "perplexity",
  "gemini",
  "copilot",
  "claude",
];

export const AI_ASSISTANT_LABELS: Record<AiAssistant, string> = {
  chatgpt: "ChatGPT",
  perplexity: "Perplexity",
  gemini: "Gemini",
  copilot: "Copilot",
  claude: "Claude",
};

/** Domains per assistant. A subdomain of any listed domain matches. */
const AI_DOMAINS: Record<AiAssistant, readonly string[]> = {
  // oai.com is OpenAI's share-link redirector (same list as the GA4 AEO card).
  chatgpt: ["chatgpt.com", "chat.openai.com", "oai.com"],
  perplexity: ["perplexity.ai"],
  gemini: ["gemini.google.com", "bard.google.com"],
  copilot: ["copilot.microsoft.com", "copilot.com"],
  claude: ["claude.ai"],
};

/** Bare utm_source tokens (no dot). Exact match only. */
const AI_TOKENS: Record<string, AiAssistant> = {
  chatgpt: "chatgpt",
  openai: "chatgpt",
  perplexity: "perplexity",
  gemini: "gemini",
  bard: "gemini",
  copilot: "copilot",
  claude: "claude",
};

/**
 * Substrings that every AI source above contains. Used to pre-filter a GA4
 * report (CONTAINS, case-insensitive) before `classifyAiAssistant` makes the
 * real host-wise decision on each row, which drops any false positive.
 */
export const AI_SOURCE_PREFILTER_SUBSTRINGS: readonly string[] = [
  "chatgpt",
  "openai",
  "oai.com",
  "perplexity",
  "gemini",
  "bard",
  "copilot",
  "claude",
  "bing.com/chat",
];

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Which AI assistant a traffic source names, or null. Accepts a hostname
 * (`chatgpt.com`), a full URL (`https://www.perplexity.ai/search?q=x`), a
 * host plus path (`www.bing.com/chat`) or a bare utm token (`perplexity`).
 */
export function classifyAiAssistant(raw: string | null | undefined): AiAssistant | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (!value) return null;

  if (!value.includes(".") && !value.includes("/")) {
    return AI_TOKENS[value] ?? null;
  }

  let host: string;
  let path: string;
  try {
    const url = new URL(value.includes("://") ? value : `http://${value}`);
    host = url.hostname.replace(/\.$/, "");
    path = url.pathname;
  } catch {
    return null;
  }
  if (!host) return null;

  for (const assistant of AI_ASSISTANT_ORDER) {
    if (AI_DOMAINS[assistant].some((d) => hostMatches(host, d))) return assistant;
  }
  if (hostMatches(host, "bing.com") && (path === "/chat" || path.startsWith("/chat/"))) {
    return "copilot";
  }
  return null;
}

// ── Monthly grouping ──────────────────────────────────────────────────────

/** `YYYY-MM` for the last `count` calendar months (UTC), oldest first, ending with `now`'s month. */
export function lastMonths(now: Date, count: number): string[] {
  const out: string[] = [];
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - i, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

/** GA4 `yearMonth` is `YYYYMM`; D1 strftime gives `YYYY-MM`. Both → `YYYY-MM`. */
export function normalizeMonth(raw: string): string | null {
  const s = raw.trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  if (/^\d{6}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4)}`;
  return null;
}

export interface AiVisitorRow {
  month: string;
  source: string;
  /** GA4 activeUsers for that month and source. */
  visitors: number;
  sessions: number;
}

export interface AiClickRow {
  month: string;
  source: string;
  clicks: number;
}

export interface AiSourceCounts {
  visitors: number;
  sessions: number;
  clicks: number;
}

export interface AiReferralMonth {
  month: string;
  /** Summed GA4 activeUsers across AI sources; null when GA4 could not be read. */
  visitors: number | null;
  sessions: number | null;
  clicks: number;
  bySource: Record<AiAssistant, AiSourceCounts>;
}

function emptyBySource(): Record<AiAssistant, AiSourceCounts> {
  const out = {} as Record<AiAssistant, AiSourceCounts>;
  for (const a of AI_ASSISTANT_ORDER) out[a] = { visitors: 0, sessions: 0, clicks: 0 };
  return out;
}

/**
 * One entry per requested month (oldest first, zero-filled). Rows whose source
 * is not an AI assistant, or whose month is outside `months`, are dropped.
 * `visitorRows: null` means GA4 was unavailable: visitors/sessions are null
 * rather than a misleading 0.
 */
export function groupAiReferralsByMonth(input: {
  months: readonly string[];
  visitorRows: readonly AiVisitorRow[] | null;
  clickRows: readonly AiClickRow[];
}): AiReferralMonth[] {
  const byMonth = new Map<string, AiReferralMonth>();
  for (const month of input.months) {
    byMonth.set(month, {
      month,
      visitors: input.visitorRows ? 0 : null,
      sessions: input.visitorRows ? 0 : null,
      clicks: 0,
      bySource: emptyBySource(),
    });
  }

  for (const row of input.visitorRows ?? []) {
    const month = normalizeMonth(row.month);
    const entry = month ? byMonth.get(month) : undefined;
    const assistant = classifyAiAssistant(row.source);
    if (!entry || !assistant) continue;
    const visitors = Number(row.visitors) || 0;
    const sessions = Number(row.sessions) || 0;
    entry.visitors = (entry.visitors ?? 0) + visitors;
    entry.sessions = (entry.sessions ?? 0) + sessions;
    entry.bySource[assistant].visitors += visitors;
    entry.bySource[assistant].sessions += sessions;
  }

  for (const row of input.clickRows) {
    const month = normalizeMonth(row.month);
    const entry = month ? byMonth.get(month) : undefined;
    const assistant = classifyAiAssistant(row.source);
    if (!entry || !assistant) continue;
    const clicks = Number(row.clicks) || 0;
    entry.clicks += clicks;
    entry.bySource[assistant].clicks += clicks;
  }

  return input.months.map((m) => byMonth.get(m)!);
}
