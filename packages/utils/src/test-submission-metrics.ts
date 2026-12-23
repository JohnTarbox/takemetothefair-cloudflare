/**
 * OPE-1625 piece 4 — the three internal measures of test submissions that John
 * approved on 2026-12-22, computed from stored `test_submission_runs` rows:
 *
 *   1. tests per channel;
 *   2. tests followed by a real submission within 7 days;
 *   3. the most common problems.
 *
 * Pure, so the MCP tool and any admin view compute the same numbers. A test is
 * "followed" when a real (non-merged) event was created within 7 days after it
 * and shares a key with it: the promoter (API keys), the source domain (a
 * calendar or linked page), or a normalized event name.
 *
 * ⚠️ A follow-up is an association, not proof the test caused the submission.
 * The 7-day count also only covers tests at least 7 days old; younger tests are
 * reported separately as `follow_up_pending`.
 */
import { normalizeName } from "./duplicates";

export const FOLLOW_UP_WINDOW_MS = 7 * 86_400_000;

export interface TestRunRow {
  channel: string;
  createdAt: Date;
  promoterId: string | null;
  sourceDomain: string | null;
  /** JSON object: code → count. */
  problemCodes: string;
  /** JSON array of normalized names. */
  nameKeys: string;
  items: number;
}

export interface RealEventRow {
  /** Null rows (legacy) are ignored. */
  createdAt: Date | null;
  name: string;
  promoterId: string | null;
  sourceDomain: string | null;
}

export interface ChannelMetrics {
  channel: string;
  tests: number;
  items: number;
  /** Tests at least 7 days old: the denominator for the follow-up rate. */
  follow_up_eligible: number;
  followed_by_real_submission: number;
  /** followed / eligible, or null when nothing is old enough yet. */
  follow_up_rate: number | null;
  follow_up_pending: number;
}

export interface TestSubmissionMetrics {
  since: string;
  until: string;
  total_tests: number;
  channels: ChannelMetrics[];
  top_problems: Array<{ code: string; count: number }>;
}

function parseJson<T>(s: string, fallback: T): T {
  try {
    const v = JSON.parse(s) as unknown;
    return (v ?? fallback) as T;
  } catch {
    return fallback;
  }
}

export function computeTestSubmissionMetrics(
  runs: ReadonlyArray<TestRunRow>,
  events: ReadonlyArray<RealEventRow>,
  since: Date,
  now: Date
): TestSubmissionMetrics {
  const evs = events
    .filter((e): e is RealEventRow & { createdAt: Date } => e.createdAt != null)
    .map((e) => ({
      t: e.createdAt.getTime(),
      name: normalizeName(e.name ?? ""),
      promoterId: e.promoterId,
      sourceDomain: e.sourceDomain?.toLowerCase().replace(/^www\./, "") ?? null,
    }));
  const byChannel = new Map<string, ChannelMetrics>();
  const problems = new Map<string, number>();

  for (const r of runs) {
    const m =
      byChannel.get(r.channel) ??
      ({
        channel: r.channel,
        tests: 0,
        items: 0,
        follow_up_eligible: 0,
        followed_by_real_submission: 0,
        follow_up_rate: null,
        follow_up_pending: 0,
      } satisfies ChannelMetrics);
    byChannel.set(r.channel, m);
    m.tests++;
    m.items += r.items;

    for (const [code, n] of Object.entries(parseJson<Record<string, number>>(r.problemCodes, {})))
      if (typeof n === "number") problems.set(code, (problems.get(code) ?? 0) + n);

    const t0 = r.createdAt.getTime();
    if (now.getTime() - t0 < FOLLOW_UP_WINDOW_MS) {
      m.follow_up_pending++;
      continue;
    }
    m.follow_up_eligible++;
    const names = new Set(parseJson<string[]>(r.nameKeys, []));
    const followed = evs.some(
      (e) =>
        e.t > t0 &&
        e.t <= t0 + FOLLOW_UP_WINDOW_MS &&
        ((r.promoterId != null && e.promoterId === r.promoterId) ||
          (r.sourceDomain != null && e.sourceDomain === r.sourceDomain) ||
          (e.name !== "" && names.has(e.name)))
    );
    if (followed) m.followed_by_real_submission++;
  }

  for (const m of byChannel.values())
    m.follow_up_rate =
      m.follow_up_eligible > 0
        ? Math.round((m.followed_by_real_submission / m.follow_up_eligible) * 1000) / 1000
        : null;

  return {
    since: since.toISOString(),
    until: now.toISOString(),
    total_tests: runs.length,
    channels: [...byChannel.values()].sort((a, b) => b.tests - a.tests),
    top_problems: [...problems.entries()]
      .map(([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
      .slice(0, 10),
  };
}
