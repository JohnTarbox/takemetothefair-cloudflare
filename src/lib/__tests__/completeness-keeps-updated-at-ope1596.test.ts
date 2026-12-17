/**
 * OPE-1596 — recomputing the cached completeness score is not an edit. The
 * nightly recompute selects rows by `updated_at`, so bumping it made the job
 * re-select the same rows every night, kept ended PENDING events looking
 * "touched", and falsified sitemap lastmod.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, type TestDb } from "../../../mcp-server/__tests__/setup-db";
import { recomputeEventCompleteness, recomputeVendorCompleteness } from "@/lib/completeness";

const STAMP = 1_700_000_000;
let db: TestDb;
let raw: {
  exec: (s: string) => void;
  prepare: (s: string) => { get: (...a: unknown[]) => unknown };
};
const read = (table: string, id: string) =>
  raw
    .prepare(`SELECT completeness_score AS score, updated_at AS at FROM ${table} WHERE id = ?`)
    .get(id);

beforeEach(() => {
  const t = createTestDb();
  db = t.db;
  raw = t.raw as unknown as typeof raw;
  raw.exec(`
    INSERT INTO promoters (id, company_name, slug) VALUES ('p', 'P', 'p');
    INSERT INTO users (id, email) VALUES ('u', 'u@example.com');
    INSERT INTO events (id, name, slug, promoter_id, start_date, end_date, status, view_count, completeness_score, updated_at)
    VALUES ('e', 'E', 'e', 'p', ${STAMP}, ${STAMP}, 'PENDING', 0, 99, ${STAMP});
    INSERT INTO vendors (id, user_id, business_name, slug, website, completeness_score, updated_at)
    VALUES ('v', 'u', 'V', 'v', 'https://example.com', 99, ${STAMP});
  `);
});

describe("app completeness recompute", () => {
  it("writes a changed event score and leaves updated_at alone", async () => {
    const score = await recomputeEventCompleteness(db as never, "e");
    expect(score).not.toBe(99);
    expect(read("events", "e")).toEqual({ score, at: STAMP });
  });

  it("writes a changed vendor score and leaves updated_at alone", async () => {
    const score = await recomputeVendorCompleteness(db as never, "v");
    expect(score).not.toBe(99);
    expect(read("vendors", "v")).toEqual({ score, at: STAMP });
  });
});
