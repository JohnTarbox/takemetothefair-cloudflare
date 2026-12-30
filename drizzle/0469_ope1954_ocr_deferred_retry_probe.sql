-- OPE-1954 — heartbeat probe for the deferred attachment-OCR retry
-- (mcp-server/src/workflows/inbound-email.ts deferredOcrRetry): an attachment
-- whose OCR failed on a transient Workers AI error is read once more after a
-- 10-minute durable sleep, and flagged for review if it still yields nothing.
--
-- Live from the ship date. Demand-conditional, so it reads healthy until a
-- transient failure is actually checked. No schema change; heartbeat_probes
-- has no FK, so this is a no-op-safe insert on an empty db.
INSERT INTO heartbeat_probes (probe_name, enabled_at, note, updated_at)
VALUES (
  'ocr-deferred-retry',
  unixepoch(),
  'OPE-1954 — red when a transient OCR failure was found (ocr-attachments/deferred-check ok) and no ocr-attachments/deferred-retry row followed within 2h',
  unixepoch()
)
ON CONFLICT(probe_name) DO NOTHING;
