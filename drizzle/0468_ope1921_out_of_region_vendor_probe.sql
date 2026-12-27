-- OPE-1921 — heartbeat probe for the out-of-region vendor lane
-- (mcp-server/src/inbound/out-of-region-vendor.ts): a vendor_inquiry from a
-- business stating a place outside New England gets a contact obligation and,
-- when the place is clear, an operator draft instead of the generic ack.
--
-- DORMANT (enabled_at NULL): the lane changes what customers receive, so it
-- ships only on John's go-live. Set enabled_at the day it deploys. No schema
-- change; heartbeat_probes has no FK, so this is a no-op-safe insert on an
-- empty db.
INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'out-of-region-vendor',
  NULL,
  'OPE-1921 — red when no out-of-region vendor draft or held vendor ack has been written in 60 days after arming',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
