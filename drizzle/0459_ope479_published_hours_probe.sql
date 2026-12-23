-- OPE-479 — heartbeat probe for the published-hours write. Red when no
-- EVENT_DAY citation (written alongside each day built from a published hours
-- block) has been created for 60 days. Live from the ship date, so the window
-- starts now. Touches heartbeat_probes only (no FK), so it is a no-op-safe
-- insert on an empty database.
INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'published-hours-write',
  unixepoch(),
  'OPE-479 — red when no event_days hours are written from a published hours block for 60 days',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
