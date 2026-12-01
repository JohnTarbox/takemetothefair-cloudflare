/**
 * OPE-1743 — the DORA read path. The writer's SQL is executed against the
 * table drizzle/0446 creates (setup-db loads the migration file), so this tests
 * the statement deploy.yml actually ships, not a copy of it.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb, type TestDb } from "./setup-db.js";
import {
  buildProductionDeployInsertSql,
  computeDeployMetrics,
  type ProductionDeployInput,
} from "@takemetothefair/db-schema";
import { registerDeployMetricsTools } from "../src/tools/admin-deploy-metrics.js";

type Handler = (a: never) => Promise<{ content: Array<{ text: string }> }>;

let db: TestDb;
let raw: Database.Database;
let tool: Handler;

const NOW = Date.UTC(2026, 11, 1, 18, 0) / 1000;
const SHA = "82bd0b32".padEnd(40, "a");

function deploy(over: Partial<ProductionDeployInput> & { at: number }): string {
  const { at, ...rest } = over;
  return buildProductionDeployInsertSql({
    runId: "100",
    runAttempt: "1",
    sha: SHA,
    trigger: "workflow_run",
    mergedAt: String(at - 3600 * 2), // merged 2h before the deploy finished
    runStartedAt: new Date((at - 600) * 1000).toISOString(),
    appResult: "success",
    mcpResult: "success",
    recordedAt: at,
    ...rest,
  });
}

async function metrics(window_days?: number) {
  const res = await tool({ window_days } as never);
  return JSON.parse(res.content[0].text);
}

beforeEach(() => {
  ({ db, raw } = createTestDb());
  const tools = new Map<string, Handler>();
  registerDeployMetricsTools(
    { tool: (n: string, _d: string, _s: unknown, cb: Handler) => void tools.set(n, cb) } as never,
    db as never,
    { role: "ADMIN", userId: "u" } as never
  );
  tool = tools.get("get_deploy_metrics")!;
});

describe("buildProductionDeployInsertSql", () => {
  it("writes one row per artifact, and is idempotent per run attempt", () => {
    const sql = deploy({ at: NOW - 3600 });
    raw["exec"](sql);
    raw["exec"](sql);
    const rows = raw
      .prepare(
        "SELECT id, artifact, conclusion, sha, merged_at, recorded_at FROM production_deploys ORDER BY artifact"
      )
      .all();
    expect(rows).toEqual([
      {
        id: "100-1-app",
        artifact: "app",
        conclusion: "success",
        sha: SHA,
        merged_at: NOW - 3600 - 7200,
        recorded_at: NOW - 3600,
      },
      {
        id: "100-1-mcp",
        artifact: "mcp",
        conclusion: "success",
        sha: SHA,
        merged_at: NOW - 3600 - 7200,
        recorded_at: NOW - 3600,
      },
    ]);
  });

  it.each([
    ["sha", { sha: "82bd0b32" }],
    ["sha", { sha: `${SHA.slice(0, 39)}'` }],
    ["run id", { runId: "1; DROP TABLE x" }],
    ["trigger", { trigger: "push'--" }],
    ["merged_at", { mergedAt: "" }],
    ["run_started_at", { runStartedAt: "not a date" }],
    ["app result", { appResult: "" }],
    ["mcp result", { mcpResult: "neutral" }],
  ])("refuses an invalid %s", (what, over) => {
    expect(() => deploy({ at: NOW, ...over })).toThrow(`invalid ${what}`);
  });
});

describe("get_deploy_metrics", () => {
  it("counts runs, app deploys, lead time and failed runs inside the window only", async () => {
    raw["exec"](deploy({ at: NOW - 86_400 * 40, runId: "1" })); // outside a 30-day window
    raw["exec"](deploy({ at: NOW - 86_400 * 10, runId: "2" }));
    raw["exec"](
      deploy({ at: NOW - 86_400 * 5, runId: "3", mergedAt: String(NOW - 86_400 * 5 - 3600 * 6) })
    );
    raw["exec"](deploy({ at: NOW - 86_400 * 2, runId: "4", mcpResult: "failure" }));
    raw["exec"](
      deploy({ at: NOW - 86_400, runId: "5", appResult: "skipped", mcpResult: "skipped" })
    );

    const m = await computeAt(30);
    expect(m.deploy_runs).toBe(4);
    expect(m.successful_app_deploys).toBe(3);
    expect(m.lead_time_hours).toMatchObject({ median: 2, max: 6 });
    expect(m.by_artifact.mcp).toEqual({ success: 2, failure: 1, cancelled: 0, skipped: 1 });
    expect(m.by_artifact.app).toEqual({ success: 3, failure: 0, cancelled: 0, skipped: 1 });
    expect(m.failed_deploy_runs).toBe(1);
    expect(m.deploy_failure_rate).toBe(25);
    // The table starts before this window, so the whole window is covered.
    expect(m.covered_days).toBe(30);
    expect(m.deploys_per_day).toBe(0.1);
  });

  it("computes frequency over the covered part when the table starts inside the window", async () => {
    raw["exec"](deploy({ at: NOW - 86_400 * 2, runId: "7" }));
    raw["exec"](deploy({ at: NOW - 86_400, runId: "8" }));
    const m = await computeAt(30);
    expect(m.recorded_since).toBe(new Date((NOW - 86_400 * 2) * 1000).toISOString());
    expect(m.covered_days).toBe(2);
    expect(m.deploys_per_day).toBe(1);
  });

  it("a `rerun --failed` counts ONE app deploy, ONE failed run, and the run's FINAL mcp outcome", async () => {
    // The prod shape of run 46732198029: attempt 1 app success / mcp failure
    // (Cloudflare 10500 on the queues API); attempt 2 re-ran only mcp, but the
    // app row is re-recorded with its attempt-1 "success".
    raw["exec"](deploy({ at: NOW - 3600, runId: "9", mcpResult: "failure" }));
    raw["exec"](deploy({ at: NOW - 1800, runId: "9", runAttempt: "2" }));
    const m = await computeAt(30);
    expect(m.deploy_runs).toBe(1);
    expect(m.deploy_attempts).toBe(2);
    expect(m.successful_app_deploys).toBe(1);
    // Lead time from the attempt the app deploy actually ran in (attempt 1).
    expect(m.lead_time_hours).toMatchObject({ median: 2, max: 2 });
    expect(m.by_artifact.mcp).toEqual({ success: 1, failure: 0, cancelled: 0, skipped: 0 });
    expect(m.failed_deploy_runs).toBe(1);
    expect(m.deploy_failure_rate).toBe(100);
  });

  it("returns nulls, not zeros-as-data, on an empty table", async () => {
    const m = await metrics();
    expect(m).toMatchObject({
      deploy_runs: 0,
      recorded_since: null,
      deploy_failure_rate: null,
      lead_time_hours: { median: null, max: null },
    });
  });
});

// The tool reads the clock; pin "now" by computing through the shared function.
async function computeAt(windowDays: number) {
  return computeDeployMetrics(db as never, windowDays, new Date(NOW * 1000));
}
