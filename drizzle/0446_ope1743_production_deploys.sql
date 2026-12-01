-- OPE-1743 — DORA read path: one row per production deploy, per artifact.
--
-- Written by the deploy itself: the `record-deploy` job in
-- .github/workflows/deploy.yml runs scripts/record-production-deploy.ts and
-- `wrangler d1 execute --remote` once the app and MCP deploy jobs finish. The
-- job uses the deploy's own CLOUDFLARE_API_TOKEN, so no new credential exists.
-- Read by the MCP tool `get_deploy_metrics`, so the CPI retro gets deploy
-- frequency, lead time and failed deploys without git.
--
-- Additive only: one CREATE TABLE IF NOT EXISTS, one index and a heartbeat
-- probe seed (OPE-246). Writes no deploy rows, so it is a no-op on an empty
-- database apart from the probe seed, which has no FK. No backfill.

CREATE TABLE IF NOT EXISTS production_deploys (
  id TEXT PRIMARY KEY,
  run_id INTEGER NOT NULL,
  run_attempt INTEGER NOT NULL,
  artifact TEXT NOT NULL CHECK (artifact IN ('app', 'mcp')),
  sha TEXT NOT NULL,
  conclusion TEXT NOT NULL CHECK (conclusion IN ('success', 'failure', 'cancelled', 'skipped')),
  trigger TEXT NOT NULL,
  merged_at INTEGER NOT NULL,
  run_started_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_production_deploys_recorded ON production_deploys (recorded_at);

INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES
  ('production-deploy-record', unixepoch(),
   'OPE-1743 — every production deploy writes production_deploys rows (deploy.yml record-deploy). Window 240h: the largest gap between successful deploys 2026-10-14 → 12-01 was 140.9h (282 successes).', unixepoch())
ON CONFLICT(probe_name) DO NOTHING;
