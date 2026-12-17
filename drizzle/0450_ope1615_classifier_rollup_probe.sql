-- OPE-1615 item 6 — heartbeat probe for the daily classifier rollup (MCP 06:00Z
-- cron). Touches heartbeat_probes only (no FK), so it is safe on an empty
-- database. Live from the ship date: the rollup stamps
-- `watchdog:classifier-rollup` on every run, whatever it finds.
INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'classifier-rollup',
  unixepoch(),
  'OPE-1615 — watchdog:classifier-rollup stamped within 48h (daily classifier error/retry figures)',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
