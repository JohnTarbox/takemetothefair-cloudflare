-- OPE-1903 — arm the heartbeat probe for the 60-day close of unusable inbound
-- emails (mcp-server/src/inbound/unusable-expiry.ts, run by the daily 06:00Z
-- inbound-exception rail). No schema change: the close writes the existing
-- inbound_emails.status column ('expired') and an admin_actions audit row.
--
-- Live from the ship date. The probe starts its clock no earlier than
-- enabled_at, so the backlog standing today is not red before the first run.
-- heartbeat_probes has no FK, so this is a no-op-safe insert on an empty db.
INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'inbound-60d-expiry',
  unixepoch(),
  'OPE-1903 — red when an unusable inbound email (no event; reply_kind no-url / no-url-prose-failed / unfetchable-url / extract-failed; status replied/failed) stays open 48h past its 60-day close date',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
