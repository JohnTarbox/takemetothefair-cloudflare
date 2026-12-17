-- OPE-1845 — heartbeat probe for `list_submit_outcome`, the beacon that says how
-- each /list-your-event submit press ended. Touches heartbeat_probes only (no
-- FK), so it is safe on an empty database. Live from the ship date.
INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'list-submit-outcome',
  unixepoch(),
  'OPE-1845 — red when 3 list_submitted presses in a row have no list_submit_outcome after them',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
