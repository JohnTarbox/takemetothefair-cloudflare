/**
 * OPE-1743 — the DORA read path: production deploys recorded by the deploy.
 *
 * Writer: `buildProductionDeployInsertSql`, called by
 * scripts/record-production-deploy.ts in deploy.yml's `record-deploy` job.
 * Reader: `computeDeployMetrics`, behind the MCP tool `get_deploy_metrics`.
 *
 * What is and is not measured:
 *   - deploy frequency   — successful APP deploys in the window (the MCP Worker
 *                          ships in the same run, so counting both would double).
 *   - lead time          — merge (the squash commit's committer time) → the
 *                          moment the deploy jobs had finished (`recorded_at`).
 *   - failed deploys     — runs where either artifact's deploy job FAILED. This
 *                          is a deploy-failure rate, NOT DORA's change-failure
 *                          rate (a change that degraded prod), which needs
 *                          incident linkage nothing records yet. The tool says so.
 */
import { and, asc, gte, lt } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import * as schema from "./index";
import { productionDeploys } from "./index";

type Db = DrizzleD1Database<typeof schema>;

export const DEPLOY_JOB_RESULTS = ["success", "failure", "cancelled", "skipped"] as const;
export type DeployJobResult = (typeof DEPLOY_JOB_RESULTS)[number];

export interface ProductionDeployInput {
  runId: string;
  runAttempt: string;
  sha: string;
  trigger: string;
  /** Unix seconds: the deployed commit's committer time. */
  mergedAt: string;
  /** ISO 8601 — github.run_started_at. */
  runStartedAt: string;
  appResult: string;
  mcpResult: string;
  /** Unix seconds; defaults to now. */
  recordedAt?: number;
}

/**
 * Validate every value (they come from the workflow's environment) and build
 * ONE idempotent statement inserting both artifacts' rows. Throws on anything
 * malformed rather than writing a bad row; the workflow step reports the throw.
 */
export function buildProductionDeployInsertSql(input: ProductionDeployInput): string {
  const fail = (what: string) => {
    throw new Error(`record-production-deploy: invalid ${what}`);
  };
  if (!/^\d{1,20}$/.test(input.runId)) fail("run id");
  if (!/^\d{1,4}$/.test(input.runAttempt)) fail("run attempt");
  if (!/^[0-9a-f]{40}$/.test(input.sha)) fail("sha");
  if (!/^[a-z_]{1,32}$/.test(input.trigger)) fail("trigger");
  if (!/^\d{9,11}$/.test(input.mergedAt)) fail("merged_at");
  const started = Date.parse(input.runStartedAt);
  if (!Number.isFinite(started)) fail("run_started_at");
  const results: Array<["app" | "mcp", string]> = [
    ["app", input.appResult],
    ["mcp", input.mcpResult],
  ];
  for (const [artifact, r] of results) {
    if (!(DEPLOY_JOB_RESULTS as readonly string[]).includes(r)) fail(`${artifact} result`);
  }
  const recordedAt = input.recordedAt ?? Math.floor(Date.now() / 1000);
  const startedSec = Math.floor(started / 1000);
  const values = results
    .map(
      ([artifact, r]) =>
        `('${input.runId}-${input.runAttempt}-${artifact}', ${input.runId}, ${input.runAttempt}, '${artifact}', '${input.sha}', '${r}', '${input.trigger}', ${input.mergedAt}, ${startedSec}, ${recordedAt})`
    )
    .join(", ");
  return (
    "INSERT OR REPLACE INTO production_deploys " +
    "(id, run_id, run_attempt, artifact, sha, conclusion, trigger, merged_at, run_started_at, recorded_at) " +
    `VALUES ${values};`
  );
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const round1 = (n: number | null) => (n == null ? null : Math.round(n * 10) / 10);

export async function computeDeployMetrics(db: Db, windowDays: number, now = new Date()) {
  const from = new Date(now.getTime() - windowDays * 86_400_000);
  const rows = await db
    .select()
    .from(productionDeploys)
    .where(and(gte(productionDeploys.recordedAt, from), lt(productionDeploys.recordedAt, now)))
    .orderBy(asc(productionDeploys.recordedAt));
  const [first] = await db
    .select({ t: productionDeploys.recordedAt })
    .from(productionDeploys)
    .orderBy(asc(productionDeploys.recordedAt))
    .limit(1);

  // Aggregate per RUN, not per attempt. `gh run rerun --failed` re-records an
  // artifact whose job is not re-executed with its attempt-1 conclusion, so a
  // per-attempt count would double a successful app deploy (and its lead time)
  // on every rerun — observed on the first prod rerun, run 46732198029.
  type Row = (typeof rows)[number];
  const byRun = new Map<number, Row[]>();
  for (const r of rows) byRun.set(r.runId, [...(byRun.get(r.runId) ?? []), r]);
  const finalOutcome = (rs: Row[], a: "app" | "mcp") =>
    rs.filter((r) => r.artifact === a).sort((x, y) => y.runAttempt - x.runAttempt)[0]?.conclusion;
  const count = (a: "app" | "mcp", c: DeployJobResult) =>
    [...byRun.values()].filter((rs) => finalOutcome(rs, a) === c).length;
  // The app deploy actually ran at the EARLIEST attempt that recorded it successful.
  const appSuccess = [...byRun.values()]
    .map(
      (rs) =>
        rs
          .filter((r) => r.artifact === "app" && r.conclusion === "success")
          .sort((x, y) => x.runAttempt - y.runAttempt)[0]
    )
    .filter((r): r is Row => r != null);
  const leadHours = appSuccess.map(
    (r) => (r.recordedAt.getTime() - r.mergedAt.getTime()) / 3_600_000
  );
  // A run in which ANY attempt's deploy job failed — even if a rerun fixed it.
  const failedRuns = [...byRun.values()].filter((rs) =>
    rs.some((r) => r.conclusion === "failure")
  ).length;
  const runs = byRun;
  const recordedSince = first?.t ?? null;
  const coveredFrom = recordedSince && recordedSince > from ? recordedSince : from;
  const coveredDays = Math.max(0, (now.getTime() - coveredFrom.getTime()) / 86_400_000);

  return {
    window_days: windowDays,
    window_from: from.toISOString(),
    window_to: now.toISOString(),
    // The table starts at OPE-1743's ship; a window reaching before that is
    // partly empty, and frequency is computed over the covered part only.
    recorded_since: recordedSince ? recordedSince.toISOString() : null,
    covered_days: round1(coveredDays),
    deploy_runs: runs.size,
    successful_app_deploys: appSuccess.length,
    deploys_per_day: coveredDays > 0 ? round1(appSuccess.length / coveredDays) : null,
    lead_time_hours: {
      median: round1(median(leadHours)),
      max: leadHours.length ? round1(Math.max(...leadHours)) : null,
      basis: "merge (squash commit time) → app deploy jobs finished",
    },
    by_artifact: {
      app: {
        success: count("app", "success"),
        failure: count("app", "failure"),
        cancelled: count("app", "cancelled"),
        skipped: count("app", "skipped"),
      },
      mcp: {
        success: count("mcp", "success"),
        failure: count("mcp", "failure"),
        cancelled: count("mcp", "cancelled"),
        skipped: count("mcp", "skipped"),
      },
    },
    failed_deploy_runs: failedRuns,
    deploy_attempts: new Set(rows.map((r) => `${r.runId}-${r.runAttempt}`)).size,
    deploy_failure_rate: runs.size ? round1((failedRuns / runs.size) * 100) : null,
    note:
      "deploy_failure_rate is the share of deploy runs where a deploy job FAILED in any attempt (a rerun " +
      "that fixed it still counts; by_artifact shows each run's FINAL outcome). It is not DORA's " +
      "change-failure rate (a deploy that degraded production), which needs incident linkage that is " +
      "not recorded. Deploy runs the gate skipped are not recorded at all.",
  };
}
