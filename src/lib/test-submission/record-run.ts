/**
 * OPE-1625 piece 4 — record each test submission for the internal measures
 * John approved on 2026-12-22: tests per channel, tests followed by a real
 * submission within 7 days, and the most common problems.
 *
 * Called by each test channel AFTER its dry run, with the REAL database (the
 * engine itself only ever sees `readOnlyDb`). Best-effort: a failed record
 * never changes what the caller returns, because the report is the product and
 * this row is a note about it.
 *
 * Stores no personal data: no IP, email address or form contents. Match keys
 * for the 7-day follow-up are the promoter id (API keys only), the source
 * domain (a calendar or linked page) and normalized event names.
 */
import type { getCloudflareDb } from "@/lib/cloudflare";
import { testSubmissionRuns } from "@/lib/db/schema";
import { normalizeName } from "@takemetothefair/utils";
import type { ItemReport } from "./types";

type Db = ReturnType<typeof getCloudflareDb>;

export type TestChannel =
  | "preview_form"
  | "check_calendar"
  | "api_dry_run"
  | "email"
  // OPE-1625 piece 2 — the "Start from a flyer or link" box.
  | "prefill";

/** At most this many names are kept per run, so a 500-item calendar stays small. */
export const MAX_NAME_KEYS = 20;

export interface TestRunSummary {
  items: number;
  outcomeNew: number;
  outcomeMatch: number;
  outcomeSkip: number;
  problemCodes: Record<string, number>;
  nameKeys: string[];
}

/** Pure: what one run's reports add up to. */
export function summarizeItems(items: ReadonlyArray<ItemReport>): TestRunSummary {
  const problemCodes: Record<string, number> = {};
  const names = new Set<string>();
  let outcomeNew = 0;
  let outcomeMatch = 0;
  let outcomeSkip = 0;
  for (const it of items) {
    if (it.outcome.kind === "new") outcomeNew++;
    else if (it.outcome.kind === "match") outcomeMatch++;
    else outcomeSkip++;
    for (const p of it.problems) problemCodes[p.code] = (problemCodes[p.code] ?? 0) + 1;
    const key = it.title ? normalizeName(it.title) : "";
    if (key && names.size < MAX_NAME_KEYS) names.add(key);
  }
  return {
    items: items.length,
    outcomeNew,
    outcomeMatch,
    outcomeSkip,
    problemCodes,
    nameKeys: [...names],
  };
}

/** The registrable-ish host of a URL, lowercased, without `www.`; null if unparseable. */
export function sourceDomainOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

export async function recordTestRun(
  db: Db,
  channel: TestChannel,
  items: ReadonlyArray<ItemReport>,
  keys: { promoterId?: string | null; sourceUrl?: string | null } = {},
  now: Date = new Date()
): Promise<void> {
  try {
    const s = summarizeItems(items);
    await db.insert(testSubmissionRuns).values({
      channel,
      items: s.items,
      outcomeNew: s.outcomeNew,
      outcomeMatch: s.outcomeMatch,
      outcomeSkip: s.outcomeSkip,
      problemCodes: JSON.stringify(s.problemCodes),
      promoterId: keys.promoterId ?? null,
      sourceDomain: sourceDomainOf(keys.sourceUrl),
      nameKeys: JSON.stringify(s.nameKeys),
      createdAt: now,
    });
  } catch (e) {
    // Worker log only. The caller's report has already been built.
    console.error("[test-submission] recordTestRun failed", e);
  }
}

/**
 * The item reports in a promoter-API response body, when it is a dry run:
 * `{ dry_run: true, report }` (src/lib/promoter-api/dry-run.ts), or `item` /
 * `items: [...]`. Null for a
 * real (non-dry-run) response, so a live write is never counted as a test.
 */
export function dryRunItems(body: unknown): ItemReport[] | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { dry_run?: unknown; report?: unknown; item?: unknown; items?: unknown };
  if (b.dry_run !== true) return null;
  const isReport = (x: unknown): x is ItemReport =>
    !!x &&
    typeof x === "object" &&
    "outcome" in x &&
    Array.isArray((x as { problems?: unknown }).problems);
  if (Array.isArray(b.items)) return b.items.filter(isReport);
  if (isReport(b.report)) return [b.report];
  if (isReport(b.item)) return [b.item];
  return [];
}
