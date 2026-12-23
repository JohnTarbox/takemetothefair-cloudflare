-- OPE-477 — persist which dedup stages could not evaluate an event when it was
-- created, so "checked and cleared" is distinguishable from "never checked"
-- from the data alone (review ruling 0405e061, 2026-08-20).
--
-- NULL on every existing row, deliberately not backfilled: re-running the
-- matcher today would record today's inputs, not the ones dedup saw.
--
-- No-op on an empty database: a nullable column, no default, no backfill.
ALTER TABLE events ADD COLUMN dedup_stages_skipped TEXT;
