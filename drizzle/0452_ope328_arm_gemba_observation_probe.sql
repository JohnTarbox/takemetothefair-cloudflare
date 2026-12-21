-- OPE-328 — arm the `gemba-observation` probe.
-- drizzle/0348 seeded it DORMANT (enabled_at NULL) until gemba@ mail actually
-- reached the Worker. The gemba@ Email Routing rule had been forwarding to a
-- mailbox instead; it was switched to the meetmeatthefair-mcp Worker on
-- 2026-12-21, and the first prod gemba_observations row landed at 19:28:47Z
-- (1797881327). Window stays 720h (30 days), per John's ruling the same day.
-- Only arms a still-dormant row (enabled_at IS NULL), so a re-run or a manual
-- arm is never overwritten. The table has no FK, so this is safe on an empty
-- database.
UPDATE heartbeat_probes
SET enabled_at = 1797881327,
    note = 'OPE-328 — armed from the first live gemba_observations row (2026-12-21)',
    updated_at = unixepoch()
WHERE probe_name = 'gemba-observation' AND enabled_at IS NULL;
