-- OPE-1742 — vendor program memberships (Maine Made first).
--
-- One row per (vendor, program): which certification / maker program a vendor
-- belongs to, where we saw it (`source_url`, required — a membership is data
-- with a citation, never a default), the vendor's own listing on the program
-- site (`member_url`), and whether it is active, lapsed or unverified.
-- `program` is a short key from the allowlist in
-- packages/db-schema/src/vendor-program-memberships.ts.
--
-- Written only by the MCP tools `set_vendor_program_membership` /
-- `remove_vendor_program_membership`; every write is audit-logged in
-- admin_actions by the writer.
--
-- Additive only: one CREATE TABLE IF NOT EXISTS and two indexes. Writes no
-- rows, so it is a no-op on an empty database.

CREATE TABLE IF NOT EXISTS vendor_program_memberships (
  id TEXT PRIMARY KEY,
  vendor_id TEXT NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  program TEXT NOT NULL,
  member_url TEXT,
  source_url TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'lapsed', 'unverified')),
  verified_at INTEGER,
  verified_by TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_vendor_program_memberships_vendor_program
  ON vendor_program_memberships (vendor_id, program);
CREATE INDEX IF NOT EXISTS idx_vendor_program_memberships_program
  ON vendor_program_memberships (program, status);
