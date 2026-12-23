-- OPE-1625 piece 3 — seed the `[TEST]` email route's heartbeat probe, DORMANT.
--
-- CLAUDE.md (OPE-246): a new execution path ships with its probe. This one is
-- the inbound workflow's test branch, which records a test_submission_runs row
-- with channel 'email' for each answered test.
--
-- DORMANT (enabled_at NULL): organizers have not been told about the route yet
-- (the help-page "Send a test first" line still waits on John), so no traffic
-- is expected and an armed probe would false-fire. Arm it with a dated
-- UPDATE once the route is announced.
--
-- No-op on an empty database: bare INSERT, no foreign keys.

INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'test-submission-email',
  NULL,
  'OPE-1625 piece 3 - watches test_submission_runs rows with channel = email, written for each [TEST] email to submit@ answered with a report. Dormant until the route is announced to organizers; window 30d is a placeholder.',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
