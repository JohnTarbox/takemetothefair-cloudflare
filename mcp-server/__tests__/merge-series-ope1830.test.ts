/**
 * OPE-1830 — merge_series: two series that are one fair become one, or nothing
 * is written. The redirects are asserted against the real middleware in
 * src/__tests__/merge-series-redirects-ope1830.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { createTestDb, CapturingMcpServer, type TestDb } from "./setup-db.js";
import * as schema from "../src/schema.js";
import {
  handleMergeSeries,
  registerMergeSeriesTool,
  SERIES_CHILD_TABLES,
} from "../src/tools/admin-merge-series.js";
import type { AuthContext } from "../src/auth.js";

let db: TestDb;
let raw: Database.Database;
const admin = { userId: "admin-1" };
const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

beforeEach(() => {
  ({ db, raw } = createTestDb());
  raw.pragma("foreign_keys = ON");
  raw.prepare(`INSERT INTO promoters (id, company_name, slug) VALUES ('p1', 'P', 'p')`).run();
  raw.prepare(`INSERT INTO venues (id, name, slug) VALUES ('v1', 'V', 'v')`).run();
  seedSeries("keep", "portland-golf-expo");
  seedSeries("dup", "portland-golf-expo-b26998ef");
  seedEvent("e26", "keep", "2026-02-28");
  seedEvent("e27", "dup", "2027-02-27");
});
afterEach(() => raw.close());

function seedSeries(id: string, slug: string, mode = "annual") {
  raw
    .prepare(
      `INSERT INTO event_series (id, canonical_slug, name, edition_mode) VALUES (?, ?, 'Portland Golf Expo', ?)`
    )
    .run(id, slug, mode);
}
function seedEvent(id: string, series: string, day: string, status = "APPROVED") {
  raw
    .prepare(
      `INSERT INTO events (id, name, slug, promoter_id, series_id, start_date, end_date, status)
       VALUES (?, ?, ?, 'p1', ?, ?, ?, ?)`
    )
    .run(id, id, id, series, sec(`${day}T12:00:00Z`), sec(`${day}T12:00:00Z`), status);
}
const all = (q: string) => raw.prepare(q).all() as Array<Record<string, unknown>>;
const snapshot = () =>
  JSON.stringify(
    ["event_series", ...SERIES_CHILD_TABLES, "admin_actions", "pending_search_pings"].map((t) =>
      all(`SELECT * FROM ${t}`)
    )
  );
const merge = (extra: object = {}) =>
  handleMergeSeries(db as never, admin, {
    keeper_series_id: "keep",
    duplicate_series_id: "dup",
    reason: "one fair",
    ...extra,
  });

describe("merge_series", () => {
  it("is a dry run by default: reports the plan, writes nothing", async () => {
    const before = snapshot();
    const r = await merge();
    expect(r).toMatchObject({
      applied: false,
      dry_run: true,
      redirect: "portland-golf-expo-b26998ef → portland-golf-expo",
      editions_moved: [{ slug: "e27", starts: "2027-02-27" }],
      problems: [],
    });
    expect(snapshot()).toBe(before);
  });

  it("moves editions, periods and retired slugs to the keeper, then removes the duplicate", async () => {
    raw.exec(`
      INSERT INTO series_slug_history (id, series_id, old_slug, new_slug, changed_at) VALUES
        ('h1', 'dup', 'golf-expo-old', 'portland-golf-expo-b26998ef', 1);
      INSERT INTO series_venue_periods (id, series_id, venue_id, created_at) VALUES ('sp', 'dup', 'v1', 1);
      UPDATE event_series SET description = 'from dup', venue_id = 'v1' WHERE id = 'dup';
      UPDATE event_series SET description = 'keeper text' WHERE id = 'keep';
    `);
    const r = await merge({ dry_run: false });
    expect(r.applied).toBe(true);
    expect(all("SELECT id FROM event_series")).toEqual([{ id: "keep" }]);
    expect(all("SELECT id, series_id FROM events ORDER BY id")).toEqual([
      { id: "e26", series_id: "keep" },
      { id: "e27", series_id: "keep" },
    ]);
    // Foreign keys are ON here, so the delete would have cascaded these away.
    expect(
      all("SELECT old_slug, new_slug, series_id FROM series_slug_history ORDER BY old_slug")
    ).toEqual([
      { old_slug: "golf-expo-old", new_slug: "portland-golf-expo", series_id: "keep" },
      {
        old_slug: "portland-golf-expo-b26998ef",
        new_slug: "portland-golf-expo",
        series_id: "keep",
      },
    ]);
    expect(all("SELECT series_id FROM series_venue_periods")).toEqual([{ series_id: "keep" }]);
    // Empty fields are filled; a field the keeper has is kept.
    expect(all("SELECT description, venue_id FROM event_series")).toEqual([
      { description: "keeper text", venue_id: "v1" },
    ]);
    const [audit] = all("SELECT payload_json FROM admin_actions WHERE action = 'series.merge'");
    expect(JSON.parse(audit.payload_json as string)).toMatchObject({
      duplicate: { id: "dup", canonicalSlug: "portland-golf-expo-b26998ef" },
      event_ids: ["e27"],
      venue_period_ids: ["sp"],
    });
    expect(all("SELECT entity_slug FROM pending_search_pings")).toHaveLength(2);
  });

  it("refuses when both hold a live edition of one year, but not for a rejected row", async () => {
    seedEvent("e27b", "keep", "2027-03-06");
    const before = snapshot();
    const r = await merge({ dry_run: false });
    expect(r.applied).toBe(false);
    expect(r.problems).toEqual(["e27b and e27 are both 2027"]);
    expect(snapshot()).toBe(before);
    raw.exec("UPDATE events SET status = 'REJECTED' WHERE id = 'e27b'");
    expect((await merge()).problems).toEqual([]);
  });

  it("on multi-edition series refuses the same edition key, not the same year", async () => {
    raw.exec(`
      UPDATE event_series SET edition_mode = 'multi';
      UPDATE events SET edition_key = '2027-02' WHERE id = 'e27';
    `);
    seedEvent("oct", "keep", "2027-10-02");
    raw.exec("UPDATE events SET edition_key = '2027-10' WHERE id = 'oct'");
    expect((await merge()).problems).toEqual([]);
    raw.exec("UPDATE events SET edition_key = '2027-02', status = 'REJECTED' WHERE id = 'oct'");
    expect((await merge()).problems).toEqual(["oct and e27 are both edition 2027-02"]);
  });

  it("refuses mixed edition modes and a slug retired by a third series", async () => {
    raw.exec("UPDATE event_series SET edition_mode = 'multi' WHERE id = 'dup'");
    seedSeries("third", "third");
    raw.exec(
      `INSERT INTO series_slug_history (id, series_id, old_slug, new_slug, changed_at) VALUES ('h', 'third', 'portland-golf-expo-b26998ef', 'third', 1)`
    );
    const r = await merge({ dry_run: false });
    expect(r.applied).toBe(false);
    expect(r.problems).toHaveLength(2);
  });

  it("reports an unknown id and the same id twice", async () => {
    expect(await merge({ duplicate_series_id: "nope" })).toMatchObject({
      error: "series_not_found",
      series_id: "nope",
    });
    expect(await merge({ duplicate_series_id: "keep" })).toMatchObject({ error: "same_series" });
  });

  // OPE-1943 — a moved edition's old URL survives its series being merged away.
  it("carries the duplicate's edition redirects to the keeper; the keeper's own row wins", async () => {
    raw.prepare(`INSERT INTO series_edition_redirects VALUES ('dup', '2025', 'e26', 1)`).run();
    raw.prepare(`INSERT INTO series_edition_redirects VALUES ('dup', '2024', 'e26', 1)`).run();
    raw.prepare(`INSERT INTO series_edition_redirects VALUES ('keep', '2024', 'e27', 2)`).run();
    await merge({ dry_run: false });
    expect(
      raw
        .prepare(
          `SELECT series_id, segment, event_id FROM series_edition_redirects ORDER BY segment`
        )
        .all()
    ).toEqual([
      { series_id: "keep", segment: "2024", event_id: "e27" },
      { series_id: "keep", segment: "2025", event_id: "e26" },
    ]);
  });

  it("handles every table with a foreign key to event_series", () => {
    const refs = Object.values(schema)
      .filter((t): t is SQLiteTable => is(t, SQLiteTable))
      .filter((t) =>
        getTableConfig(t).foreignKeys.some(
          (fk) => fk.reference().foreignTable === schema.eventSeries
        )
      )
      .map((t) => getTableConfig(t).name);
    expect([...new Set(refs)].sort()).toEqual([...SERIES_CHILD_TABLES].sort());
  });

  it("is registered for admins only", () => {
    const server = new CapturingMcpServer();
    registerMergeSeriesTool(server as never, db as never, { role: "VENDOR" } as AuthContext);
    expect(server.handlers.has("merge_series")).toBe(false);
    registerMergeSeriesTool(server as never, db as never, { role: "ADMIN" } as AuthContext);
    expect(server.handlers.has("merge_series")).toBe(true);
  });
});
