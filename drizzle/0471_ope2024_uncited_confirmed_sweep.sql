-- OPE-2024 — daily sweep that unsets dates_confirmed on not-yet-over public
-- rows with no active start_date/end_date citation (mcp-server/src/uncited-confirmed-sweep.ts).
--
-- The sweep is a DRY RUN until this value is 1. John approves the first live run
-- after seeing the dry run's list (admin_actions action=event.uncited_confirmed_sweep).
-- Measured 2027-01-01: 484 not-yet-over confirmed APPROVED/TENTATIVE rows, all
-- with an active date citation, so a live run today would change 0 rows.
--
-- Both inserts are no-ops on an empty db and on a re-run (ON CONFLICT DO NOTHING).
INSERT INTO tunable_thresholds (key, value, unit, note, updated_at)
VALUES (
  'uncited_confirmed_sweep_live',
  0,
  'flag',
  'OPE-2024 - 1 = the daily uncited-confirmed sweep writes dates_confirmed = 0; anything else = dry run (it only records the rows it would change). Flip only on John''s go.',
  unixepoch()
)
ON CONFLICT(key) DO NOTHING;

-- The sweep writes one run row per day, dry or live, so the probe is enabled now.
INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'uncited-confirmed-sweep',
  unixepoch(),
  'OPE-2024 - admin_actions action=event.uncited_confirmed_sweep must appear at least every 48h (daily cron, one row per run, dry run included).',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
