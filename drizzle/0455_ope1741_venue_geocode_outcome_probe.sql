-- OPE-1741 — heartbeat probe for the geocode sweep's OUTCOME (John's ruling
-- 2026-12-22, option A). Red when a venue the nightly sweep can still pin
-- (no coordinates, not FORMER, not parked) has sat in that set for 7 days.
-- Live from the ship date: the set is empty or freshly entered today, so it
-- cannot false-fire. Touches heartbeat_probes only (no FK), so it is safe on
-- an empty database.
INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'venue-geocode-outcome',
  unixepoch(),
  'OPE-1741 — red when a sweepable unpinned venue (not FORMER, not parked) waits 7 days',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
