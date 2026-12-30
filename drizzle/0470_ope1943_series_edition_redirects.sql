-- OPE-1943 — keep an edition's old year URL working after move_event_to_series.
--
-- `/events/<source-series>/<year-or-edition-key>` was the edition's canonical
-- URL (possibly indexed). After a move it no longer resolves: the year-page
-- redirects only cover retired series slugs and edition-scheme swaps. One row
-- per (series, segment) the edition used to live at, written in the same batch
-- as the move; the middleware's live-series branch reads it by primary key.
--
-- New, empty table: a no-op on an empty database, nothing to backfill (the two
-- moves made by hand before the tool existed are not recorded anywhere).
CREATE TABLE IF NOT EXISTS series_edition_redirects (
  series_id TEXT NOT NULL REFERENCES event_series(id) ON DELETE CASCADE,
  segment TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (series_id, segment)
);
