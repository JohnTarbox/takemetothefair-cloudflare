-- OPE-1834 — heartbeat probe for the rollover drafts (John's ruling 2026-12-22,
-- option A). Red when no auto_rollover draft has been created for 45 days.
-- Live from the ship date: the window starts now, so it cannot false-fire
-- before the sweep has had 45 days to produce one. Touches heartbeat_probes
-- only (no FK), so it is safe on an empty database.
INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'rollover-drafts',
  unixepoch(),
  'OPE-1834 — red when no next-year draft (auto_rollover) is created for 45 days',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
