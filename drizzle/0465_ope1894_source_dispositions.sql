-- OPE-1894 — record one disposition per source found in an inbound email
-- (every body URL including those past the cap, denylisted and AI-answer links,
-- the body pseudo-source, and each attachment), so a lost source is a query
-- instead of a hand diff of body vs ack.
--
-- Nullable, no default, no backfill: NULL means the submit routing never ran
-- for the row. Re-deriving old rows would record today's scanner, not what
-- routing saw. The probe row is live from the ship date (heartbeat_probes has
-- no FK), so all of this is a no-op on an empty database.
ALTER TABLE inbound_emails ADD COLUMN source_dispositions TEXT;
ALTER TABLE inbound_emails ADD COLUMN source_dispositions_at INTEGER;

INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'source-dispositions',
  unixepoch(),
  'OPE-1894 — red when no inbound email has had its per-source dispositions written for 30 days',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
