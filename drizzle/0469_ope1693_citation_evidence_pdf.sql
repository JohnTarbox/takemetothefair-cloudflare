-- OPE-1693 step 3 — a dated PDF of the organizer page, kept as proof of what it
-- said when we cited it. John approved option A on 2026-12-29 ("save it"):
-- PDFs go to the PRIVATE R2 bucket `mmatf-citation-evidence` (no public domain,
-- 730-day expiry rule on the bucket); the citation row records where and when.
--
-- Additive columns only (all NULL on existing rows), so this is a no-op on an
-- empty db.
ALTER TABLE event_data_citations ADD COLUMN evidence_pdf_key TEXT;
ALTER TABLE event_data_citations ADD COLUMN evidence_captured_at INTEGER;
ALTER TABLE event_data_citations ADD COLUMN evidence_attempted_at INTEGER;
ALTER TABLE event_data_citations ADD COLUMN evidence_error TEXT;
ALTER TABLE event_data_citations ADD COLUMN evidence_attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_citations_evidence_owed
  ON event_data_citations (source_type, evidence_pdf_key, created_at);

-- OPE-246 heartbeat probe for the hourly capture. Demand-conditional: it is
-- green while no official_website citation is owed a capture, so it cannot
-- false-fire on a quiet week. heartbeat_probes has no FK.
INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'citation-evidence-pdf',
  unixepoch(),
  'OPE-1693 — red when an official_website citation has waited more than 7 days for its PDF, or when 5+ captures in 7 days all failed',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
