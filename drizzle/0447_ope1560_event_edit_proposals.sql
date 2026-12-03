-- OPE-1560 — staged edits to an event listing (John, 2026-11-02, OPE-1514
-- option C: the organizer submits changes, and nothing public changes until an
-- admin approves).
--
-- One row per submission. `changes` is a JSON object holding only the fields
-- that differ from the listing when it was submitted. Two writers: the promoter
-- portal's edit form, and the no-account correction link when its event is
-- already public. /admin/listing-edits is the reader and the only approver.
--
-- The heartbeat probe ships dormant (enabled_at NULL): 21 claimed promoters and
-- 7 correction links used all-time cannot support a window yet.
--
-- Additive only, and writes nothing but the probe row.

CREATE TABLE IF NOT EXISTS event_edit_proposals (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('promoter_portal', 'correction_link')),
  submitted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  changes TEXT NOT NULL,
  note TEXT,
  decision TEXT NOT NULL DEFAULT 'pending'
    CHECK (decision IN ('pending', 'approved', 'rejected', 'superseded')),
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at INTEGER,
  review_note TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_edit_proposals_event
  ON event_edit_proposals (event_id, created_at);
CREATE INDEX IF NOT EXISTS idx_event_edit_proposals_decision
  ON event_edit_proposals (decision, created_at);
CREATE INDEX IF NOT EXISTS idx_event_edit_proposals_submitted_by
  ON event_edit_proposals (submitted_by);
CREATE INDEX IF NOT EXISTS idx_event_edit_proposals_reviewed_by
  ON event_edit_proposals (reviewed_by);

INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'listing-edit-proposals',
  NULL,
  'OPE-1560 — dormant at ship; size the window from real rows before enabling',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
