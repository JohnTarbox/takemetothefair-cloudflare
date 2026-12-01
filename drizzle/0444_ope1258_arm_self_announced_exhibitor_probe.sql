-- OPE-1258 — arm the `self-announced-exhibitor` probe (OPE-1139, seeded dormant
-- in 0343). Its window (src/lib/heartbeat.ts) is now 336h, set from a prod
-- measurement on 2026-12-01: 17 distinct submit@ emails reached the step in
-- 58 days, and the largest gap between them was 223.0h. The newest evidence row
-- (2026-11-27T10:34Z) is well inside 336h, so arming does not fire red on the
-- first sweep.
-- Only sets enabled_at while it is still NULL. On an empty database, 0343 seeds
-- the row, so this arms it harmlessly. The table has no FK.
UPDATE heartbeat_probes
SET enabled_at = unixepoch(), updated_at = unixepoch(),
    note = 'OPE-1139 — submit@ self-announcement → exhibitor link/proposal. Armed OPE-1258 (window 336h from a measured 223h max gap).'
WHERE probe_name = 'self-announced-exhibitor' AND enabled_at IS NULL;
