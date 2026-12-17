-- OPE-1705 — arm the `card-booth-pairing` probe.
-- drizzle/0435 seeded it DORMANT (enabled_at NULL), to be armed the day the
-- first live booth+card pairing lands. That was 2026-11-28: the first prod
-- `vendor.card_paired` admin_actions row is at 13:05:29Z (1795871129), and
-- there were 5 by 2026-12-13. The newest is inside the probe's 30-day window,
-- so arming does not fire red.
-- Only arms a still-dormant row (enabled_at IS NULL), so a re-run or a manual
-- arm is never overwritten. The table has no FK, so this is safe on an empty
-- database.
UPDATE heartbeat_probes
SET enabled_at = 1795871129,
    note = 'OPE-1705 slice 2 — armed from the first live vendor.card_paired row (2026-11-28)',
    updated_at = unixepoch()
WHERE probe_name = 'card-booth-pairing' AND enabled_at IS NULL;
