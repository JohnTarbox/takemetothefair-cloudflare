/**
 * OPE-1743 — print the INSERT that records this production deploy.
 *
 * Run by deploy.yml's `record-deploy` job, which pipes the output into
 * `wrangler d1 execute takemetothefair-db --remote --command`. All values come
 * from the workflow's environment and are validated by
 * buildProductionDeployInsertSql — a malformed value throws (non-zero exit)
 * instead of writing a bad row. Prints SQL only; writes nothing itself.
 */
import { buildProductionDeployInsertSql } from "../packages/db-schema/src/production-deploys";

const env = (k: string) => process.env[k] ?? "";

process.stdout.write(
  buildProductionDeployInsertSql({
    runId: env("RUN_ID"),
    runAttempt: env("RUN_ATTEMPT"),
    sha: env("DEPLOY_SHA"),
    trigger: env("TRIGGER"),
    mergedAt: env("MERGED_AT"),
    runStartedAt: env("RUN_STARTED"),
    appResult: env("APP_RESULT"),
    mcpResult: env("MCP_RESULT"),
  })
);
