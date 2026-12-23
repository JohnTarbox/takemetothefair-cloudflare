-- OPE-1625 piece 2 — seed the "Start from a flyer or link" box's heartbeat probe.
--
-- CLAUDE.md (OPE-246): a new execution path ships with its probe. This one is
-- POST /api/v1/prefill-event, which records a test_submission_runs row with
-- channel 'prefill' for each fill.
--
-- ARMED at apply time: the box is on the promoter portal's event form from this
-- deploy, behind no flag. The 30-day window is a starting value. A silent probe
-- here means no promoter has used the box in 30 days, or the route has stopped
-- recording; either is worth a look.
--
-- No-op on an empty database: bare INSERT, no foreign keys.

INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'test-submission-prefill',
  unixepoch(),
  'OPE-1625 piece 2 - watches test_submission_runs rows with channel = prefill, written for each use of the Start from a flyer or link box (promoter portal event form). Window 30d is a starting value.',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
