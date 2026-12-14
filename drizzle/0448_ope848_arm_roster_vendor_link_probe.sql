-- OPE-848 — arm the `roster-vendor-link` probe (OPE-847, seeded dormant in 0275).
-- It is armed as an OWED-WORK probe (src/lib/heartbeat.ts), not with an
-- inter-arrival window: prod on 2026-12-14 had 25 secondary-page crawls in 81
-- days and ONE roster hit, which is not a distribution. The probe goes red when a
-- crawled roster for a submission that resolved to an event has no
-- `roster-vendor-link` row 6h later. The single hit on record (2026-12-01) has its
-- link rows, so arming does not fire red on the first sweep (0 owed of 1).
-- Only sets enabled_at while it is still NULL. On an empty database, 0275 seeds
-- the row, so this arms it harmlessly. The table has no FK.
UPDATE heartbeat_probes
SET enabled_at = unixepoch(), updated_at = unixepoch(),
    note = 'OPE-847 — submit@ roster → vendor linking. Armed OPE-848 as an owed-work probe: red when a crawled roster has no roster-vendor-link row after 6h.'
WHERE probe_name = 'roster-vendor-link' AND enabled_at IS NULL;
