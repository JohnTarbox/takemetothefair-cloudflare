-- OPE-1625 — arm the `[TEST]` email probe seeded DORMANT by 0462.
--
-- This deploy publishes the help-page line that tells organizers to email
-- submit@ with [TEST] in the subject (wording approved by John, 2026-12-23), so
-- the route is now announced and its silence means something.
--
-- Idempotent: only a still-dormant row is armed. A no-op on an empty database.

UPDATE heartbeat_probes
SET enabled_at = unixepoch(),
    note = 'OPE-1625 piece 3 - watches test_submission_runs rows with channel = email, written for each [TEST] email to submit@ answered with a report. Armed 2026-12-23 with the help-page line that announces it; window 30d is a placeholder, re-size from the first month of email rows.',
    updated_at = unixepoch()
WHERE probe_name = 'test-submission-email' AND enabled_at IS NULL;
