/**
 * OPE-1750 — the GSC ingest probe must not read the whole table.
 *
 * `updated_at` has no index, so `select max(updated_at)` scanned ~629k rows
 * (1.8 s) on every run. The probe now reads only the newest reporting day. The
 * index below is prod's own DDL, and the plan is read from the SQL the probe
 * really issued.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import { HEARTBEAT_PROBES } from "@/lib/heartbeat";

const SCHEMA_SQL = `
  CREATE TABLE gsc_search_metrics (
    id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, query TEXT NOT NULL,
    page TEXT NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_gsc_search_metrics_date ON gsc_search_metrics (date);
`;

const probe = HEARTBEAT_PROBES.find((p) => p.name === "gsc-search-metrics-ingest")!;
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);

let raw: InstanceType<typeof Database>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let issued: string[];

const seed = (date: string, updatedAt: string) =>
  raw
    .prepare(
      `INSERT INTO gsc_search_metrics (date, query, page, updated_at) VALUES (?, 'q', 'p', ?)`
    )
    .run(date, T(updatedAt));

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  issued = [];
  db = drizzle(raw, { schema, logger: { logQuery: (q) => issued.push(q) } });
});

describe("OPE-1750 gsc-search-metrics-ingest probe", () => {
  it("reaches the rows through the date index, never by scanning the table", async () => {
    seed("2026-11-30", "2026-12-03T06:25:54Z");
    await probe.lastEvidenceAt(db);

    expect(issued).toHaveLength(1);
    const plan = (raw.prepare(`EXPLAIN QUERY PLAN ${issued[0]}`).all() as { detail: string }[]).map(
      (r) => r.detail
    );
    const tableReads = plan.filter((d) => d.includes("gsc_search_metrics"));
    expect(tableReads.length).toBeGreaterThan(0);
    for (const d of tableReads) expect(d).toContain("idx_gsc_search_metrics_date");
    expect(plan.some((d) => /\(date=\?\)/.test(d))).toBe(true);
  });

  it("returns the newest day's latest write", async () => {
    seed("2026-11-30", "2026-12-02T06:25:54Z");
    seed("2026-11-30", "2026-12-03T06:25:54Z");
    seed("2026-11-24", "2026-12-01T06:25:53Z");
    expect(await probe.lastEvidenceAt(db)).toEqual(new Date("2026-12-03T06:25:54Z"));
  });

  it("keeps ageing after the sync stops, and is null on an empty table", async () => {
    expect(await probe.lastEvidenceAt(db)).toBeNull();
    seed("2026-11-20", "2026-11-23T06:25:54Z");
    expect(await probe.lastEvidenceAt(db)).toEqual(new Date("2026-11-23T06:25:54Z"));
  });
});
