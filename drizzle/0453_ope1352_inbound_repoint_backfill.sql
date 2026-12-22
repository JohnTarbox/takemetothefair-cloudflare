-- OPE-1352 — one-time backfill, John's OK 2026-12-22 ("Approve all five",
-- item 4: "backfill OK"). Follows docs/bulk-mutation-discipline.md.
--
-- 18 inbound emails still name the LOSER of a duplicate ruling made before the
-- 2026-10-16 fix (repointInboundEmailsToKeeper). Recounted on prod 2026-12-22:
-- the same 18 as the 10-15 list (8 merged_into, 10 rejected_as_duplicate_of),
-- every one ONE hop from a live keeper (17 APPROVED, 1 TENTATIVE), and no other
-- row qualifies. The ids are pinned, so a row that newly qualifies is reported
-- on the ticket, never written here.
--
-- Single writer: this migration. Idempotent: both writes require the inbound
-- row to STILL name a loser whose keeper is live, so a re-run writes nothing.
-- Audit first (same shape as repointInboundEmailsToKeeper:
-- admin_actions 'inbound_email.resulting_event_repoint', payload
-- {from_event_id, to_event_id, named_keeper_id, reason}), then the repoint.
-- No-op on an empty database (no matching rows; no FK-dependent insert).
--
-- Rollback (restores each original pointer from its audit row):
--   UPDATE inbound_emails SET resulting_event_id = (
--     SELECT json_extract(a.payload_json,'$.from_event_id') FROM admin_actions a
--     WHERE a.action='inbound_email.resulting_event_repoint'
--       AND a.target_id = inbound_emails.id
--       AND json_extract(a.payload_json,'$.backfill') = 'OPE-1352')
--   WHERE id IN (SELECT target_id FROM admin_actions
--     WHERE action='inbound_email.resulting_event_repoint'
--       AND json_extract(payload_json,'$.backfill') = 'OPE-1352');

INSERT INTO admin_actions (id, action, actor_user_id, target_type, target_id, payload_json, created_at)
SELECT
  lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' ||
        substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
  'inbound_email.resulting_event_repoint',
  NULL,
  'inbound_email',
  ie.id,
  json_object(
    'from_event_id', e.id,
    'to_event_id', k.id,
    'named_keeper_id', k.id,
    'reason', CASE WHEN e.merged_into IS NOT NULL THEN 'merged_into' ELSE 'rejected_as_duplicate_of' END,
    'backfill', 'OPE-1352'
  ),
  unixepoch()
FROM inbound_emails ie
JOIN events e ON e.id = ie.resulting_event_id
JOIN events k ON k.id = COALESCE(e.merged_into, e.rejected_as_duplicate_of)
WHERE (e.merged_into IS NOT NULL OR e.rejected_as_duplicate_of IS NOT NULL)
  AND k.merged_into IS NULL AND k.rejected_as_duplicate_of IS NULL
  AND ie.id IN (
    '190e00f4-8f2e-455d-a15a-2926e145f33d', '69bb1d30-46ff-4ae3-a6c6-23b6c7d1650b',
    '5ce41b94-5995-456f-a6a3-f8a33989a87a', 'c3198c13-3eb5-4110-bee8-8c4c8a975d90',
    'c22f7670-0e11-452b-9e27-eff99064ff26', '62c7d5d9-e171-4f4a-b78e-f1565948be44',
    'a14543b8-856b-4945-b1b1-6acd6c9ac297', '34bf9c10-cab1-43b6-b3ff-4675c5512228',
    '2496a417-413a-4937-be40-83e5b38d1261', 'feeaaa97-0486-406b-8971-7ca4fd8c9ff3',
    'd02990a9-0c4c-4571-ac1f-5ab7f2d4fe65', '9a7476c5-88af-4898-b870-d5cd217f57c4',
    'f8ef71e5-3ee4-4fc5-b6fa-1e58b18e7705', '41f6896e-58db-43ef-8f9c-629252feaf44',
    '09eccd4f-0143-4263-82f5-41dcbd871d4c', 'f5cbaaae-5fb1-4e88-afdc-f91cf786bdb3',
    '37da2bf5-f7b8-4d7d-a187-d9c8ad2998cc', '4f6bfe8a-93e9-43f9-b210-4d8b5fdc4e17'
  );

UPDATE inbound_emails
SET resulting_event_id = (
  SELECT k.id FROM events e
  JOIN events k ON k.id = COALESCE(e.merged_into, e.rejected_as_duplicate_of)
  WHERE e.id = inbound_emails.resulting_event_id
)
WHERE id IN (
    '190e00f4-8f2e-455d-a15a-2926e145f33d', '69bb1d30-46ff-4ae3-a6c6-23b6c7d1650b',
    '5ce41b94-5995-456f-a6a3-f8a33989a87a', 'c3198c13-3eb5-4110-bee8-8c4c8a975d90',
    'c22f7670-0e11-452b-9e27-eff99064ff26', '62c7d5d9-e171-4f4a-b78e-f1565948be44',
    'a14543b8-856b-4945-b1b1-6acd6c9ac297', '34bf9c10-cab1-43b6-b3ff-4675c5512228',
    '2496a417-413a-4937-be40-83e5b38d1261', 'feeaaa97-0486-406b-8971-7ca4fd8c9ff3',
    'd02990a9-0c4c-4571-ac1f-5ab7f2d4fe65', '9a7476c5-88af-4898-b870-d5cd217f57c4',
    'f8ef71e5-3ee4-4fc5-b6fa-1e58b18e7705', '41f6896e-58db-43ef-8f9c-629252feaf44',
    '09eccd4f-0143-4263-82f5-41dcbd871d4c', 'f5cbaaae-5fb1-4e88-afdc-f91cf786bdb3',
    '37da2bf5-f7b8-4d7d-a187-d9c8ad2998cc', '4f6bfe8a-93e9-43f9-b210-4d8b5fdc4e17'
  )
  AND EXISTS (
    SELECT 1 FROM events e
    JOIN events k ON k.id = COALESCE(e.merged_into, e.rejected_as_duplicate_of)
    WHERE e.id = inbound_emails.resulting_event_id
      AND (e.merged_into IS NOT NULL OR e.rejected_as_duplicate_of IS NOT NULL)
      AND k.merged_into IS NULL AND k.rejected_as_duplicate_of IS NULL
  );

-- Arm the probe drizzle/0364 seeded dormant — only once no inbound row names a
-- loser any more, so it never arms into a red it was meant to prevent. Only a
-- still-dormant row is touched.
UPDATE heartbeat_probes
SET enabled_at = unixepoch(),
    note = 'OPE-1352: armed by the 2026-12-22 backfill (drizzle/0453) once no inbound row named a merged/rejected-duplicate event',
    updated_at = unixepoch()
WHERE probe_name = 'inbound-follows-duplicate-keeper'
  AND enabled_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM inbound_emails ie JOIN events e ON e.id = ie.resulting_event_id
    WHERE e.merged_into IS NOT NULL OR e.rejected_as_duplicate_of IS NOT NULL
  );
