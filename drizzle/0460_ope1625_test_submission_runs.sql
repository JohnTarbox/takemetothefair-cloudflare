-- OPE-1625 piece 4 — one row per test submission (preview button, calendar
-- check, API dry run / test key, and later the [TEST] email route), so tests per
-- channel, 7-day follow-through and common problems can be read from stored
-- rows. No personal data: no IP, email address or form contents. New table
-- plus a heartbeat seed (no FK), so it applies cleanly to an empty database.
CREATE TABLE IF NOT EXISTS test_submission_runs (
  id TEXT PRIMARY KEY NOT NULL,
  channel TEXT NOT NULL,
  items INTEGER NOT NULL,
  outcome_new INTEGER NOT NULL,
  outcome_match INTEGER NOT NULL,
  outcome_skip INTEGER NOT NULL,
  problem_codes TEXT NOT NULL,
  promoter_id TEXT,
  source_domain TEXT,
  name_keys TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_test_submission_runs_created ON test_submission_runs (created_at);

INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'test-submission-runs',
  unixepoch(),
  'OPE-1625 piece 4 — red when no test submission is recorded for 30 days (placeholder window)',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
