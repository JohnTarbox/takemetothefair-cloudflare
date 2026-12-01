/**
 * OPE-1743 — `get_deploy_metrics`: the CPI retro's read path to DORA deploy
 * data, so deploy frequency, lead time and failed deploys are computable
 * without git or `gh`. Reads `production_deploys`, which deploy.yml's
 * `record-deploy` job writes on every production deploy. The computation lives
 * in packages/db-schema/src/production-deploys.ts. Read-only. Admin only.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { computeDeployMetrics } from "@takemetothefair/db-schema";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";
import { jsonContent } from "../helpers.js";

export function registerDeployMetricsTools(server: McpServer, db: Db, auth: AuthContext) {
  if (auth.role !== "ADMIN") return;

  server.tool(
    "get_deploy_metrics",
    "OPE-1743 — DORA deploy metrics from production_deploys (one row per artifact per production deploy " +
      "run, written by the deploy itself). Returns deploy runs, successful app deploys and deploys/day over " +
      "the covered part of the window, lead time (merge → app deploy finished) median and max in hours, " +
      "per-artifact success/failure/cancelled/skipped counts, and a deploy-failure rate. Rows start at " +
      "OPE-1743's ship (2026-12-01); `recorded_since` and `covered_days` say how much of the window has data. " +
      "deploy_failure_rate is NOT DORA's change-failure rate (no incident linkage is recorded). Read-only. Admin only.",
    {
      window_days: z
        .number()
        .int()
        .min(1)
        .max(366)
        .optional()
        .describe("Look-back window in days (default 30)."),
    },
    async (params) => {
      const metrics = await computeDeployMetrics(db as never, params.window_days ?? 30);
      return { content: [jsonContent(metrics)] };
    }
  );
}
