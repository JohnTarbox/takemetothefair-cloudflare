-- OPE-436 — seed the event outbound-link health probe, ARMED.
--
-- CLAUDE.md (OPE-246): a new execution path ships with its probe. This is one —
-- POST /api/admin/url-health/events/sweep, driven by the daily
-- event-date-drift workflow, writing url_health_checks rows under
-- source_field events.ticket_url / events.application_url /
-- events.source_url@link-liveness.
--
-- ARMED: no flag gates the loop; the driver is on `0 6 * * *` (daily by
-- construction, 72h = three missed runs); the population is measured — about
-- 300 (field, url) pairs on 259 live events in prod on 2026-12-23, and each pair
-- is due again after 20h, so every daily run writes rows.
--
-- No-op on an empty database: bare INSERT, no foreign keys.

INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'event-link-health-sweep',
  unixepoch(),
  'OPE-436 - watches url_health_checks for source_field IN (events.ticket_url, events.application_url, events.source_url@link-liveness), written by the event outbound-link sweep the daily event-date-drift workflow drives. Window 72h = three missed runs of a 0 6 * * * cron.',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
