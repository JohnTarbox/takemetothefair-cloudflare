/**
 * OPE-1941 — move_event_to_series: one edition into another series, or
 * nothing is written. Specimen: `concord-shriners-gun-show-2027` (November)
 * filed under the JANUARY show's series, which no tool could correct.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb, CapturingMcpServer, type TestDb } from "./setup-db.js";
import {
  handleMoveEventToSeries,
  registerMoveEventToSeriesTool,
} from "../src/tools/admin-move-event-series.js";
import type { AuthContext } from "../src/auth.js";

let db: TestDb;
let raw: Database.Database;
const admin = { userId: "admin-1" };
const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

beforeEach(() => {
  ({ db, raw } = createTestDb());
  raw.pragma("foreign_keys = ON");
  raw.prepare(`INSERT INTO promoters (id, company_name, slug) VALUES ('p1', 'P', 'p')`).run();
  seedSeries("jan", "concord-shriners-gun-show-january");
  seedSeries("nov", "concord-shriners-gun-show");
  seedEvent("jan26", "jan", "2026-01-10");
  seedEvent("jan27", "jan", "2027-01-09");
  seedEvent("nov26", "nov", "2026-11-07");
  seedEvent("nov27", "jan", "2027-11-06"); // filed in the wrong series
});
afterEach(() => raw.close());

function seedSeries(id: string, slug: string, mode = "annual") {
  raw
    .prepare(
      `INSERT INTO event_series (id, canonical_slug, name, edition_mode) VALUES (?, ?, 'Concord Shriners Gun Show', ?)`
    )
    .run(id, slug, mode);
}
function seedEvent(
  id: string,
  series: string | null,
  day: string,
  extra: { status?: string; merged?: string; key?: string } = {}
) {
  raw
    .prepare(
      `INSERT INTO events (id, name, slug, promoter_id, series_id, start_date, end_date, status, merged_into, edition_key)
       VALUES (?, ?, ?, 'p1', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      id,
      id,
      series,
      sec(`${day}T12:00:00Z`),
      sec(`${day}T12:00:00Z`),
      extra.status ?? "APPROVED",
      extra.merged ?? null,
      extra.key ?? null
    );
}
const all = (q: string) => raw.prepare(q).all() as Array<Record<string, unknown>>;
const seriesOf = (id: string) =>
  (raw.prepare("SELECT series_id FROM events WHERE id = ?").get(id) as { series_id: string | null })
    .series_id;
const snapshot = (
  tables = [
    "events",
    "event_series",
    "admin_actions",
    "pending_search_pings",
    "entity_field_history",
    "series_edition_redirects",
  ]
) => JSON.stringify(tables.map((t) => all(`SELECT * FROM ${t}`)));
const move = (event_id: string, target_series_id: string, extra: object = {}) =>
  handleMoveEventToSeries(db as never, admin, {
    event_id,
    target_series_id,
    reason: "November is its own show",
    ...extra,
  });

describe("move_event_to_series", () => {
  it("is a dry run by default: both series before and after, nothing written", async () => {
    const before = snapshot();
    const r = await move("nov27", "nov");
    expect(r).toMatchObject({
      applied: false,
      dry_run: true,
      problems: [],
      source: { id: "jan" },
      target: { id: "nov" },
      source_editions_after: [{ slug: "jan26" }, { slug: "jan27" }],
      target_editions_after: [{ slug: "nov26" }, { slug: "nov27", starts: "2027-11-06" }],
      source_left_empty: false,
    });
    expect((r.source_editions_before as unknown[]).length).toBe(3);
    expect(snapshot()).toBe(before);
  });

  it("applies: moves the row, audits, records field history, pings both hubs, purges pages", async () => {
    const purgePages = vi.fn().mockResolvedValue({ ok: true });
    const r = await handleMoveEventToSeries(
      db as never,
      admin,
      { event_id: "nov27", target_series_id: "nov", reason: "Nov show", dry_run: false },
      { APP_PAGE_CACHE: { purgePages } }
    );
    expect(r).toMatchObject({ applied: true, dry_run: false });
    expect(seriesOf("nov27")).toBe("nov");
    expect(seriesOf("jan27")).toBe("jan");
    const [audit] = all(`SELECT * FROM admin_actions WHERE action = 'event.move_series'`);
    expect(audit).toMatchObject({ target_type: "event", target_id: "nov27" });
    expect(JSON.parse(audit.payload_json as string)).toMatchObject({
      from_series_id: "jan",
      to_series_id: "nov",
      reason: "Nov show",
    });
    expect(
      all(`SELECT old_value, new_value FROM entity_field_history WHERE entity_id = 'nov27'`)
    ).toEqual([{ old_value: "jan", new_value: "nov" }]);
    expect(
      all(`SELECT entity_slug FROM pending_search_pings ORDER BY entity_slug`).map(
        (p) => p.entity_slug
      )
    ).toEqual([
      "concord-shriners-gun-show",
      "concord-shriners-gun-show-january",
      "concord-shriners-gun-show/2027", // OPE-1943 — the edition's new URL
    ]);
    expect(purgePages).toHaveBeenCalledWith({
      paths: [],
      pathPrefixes: [
        "/events/nov27",
        "/events/concord-shriners-gun-show",
        "/events/concord-shriners-gun-show-january",
      ],
    });
  });

  it("REFUSES when the target already holds a live edition of the same year, naming it", async () => {
    // jan27 (Jan 2027) into the November series, which will hold nov27 (2027).
    raw.prepare(`UPDATE events SET series_id = 'nov' WHERE id = 'nov27'`).run();
    const before = snapshot();
    const r = await move("jan27", "nov", { dry_run: false });
    expect(r).toMatchObject({ applied: false, clashing_editions: ["nov27"] });
    expect((r.problems as string[]).join()).toMatch(/nov27 and jan27 are both 2027.*merge_events/);
    expect(snapshot()).toBe(before);
  });

  it("a REJECTED row of that year in the target does not block the move", async () => {
    seedEvent("nov27-old", "nov", "2027-11-06", { status: "REJECTED" });
    const r = await move("nov27", "nov");
    expect(r).toMatchObject({ problems: [] });
  });

  it("REFUSES a merge tombstone", async () => {
    seedEvent("tomb", "jan", "2028-11-04", { status: "REJECTED", merged: "nov26" });
    const before = snapshot();
    const r = await move("tomb", "nov", { dry_run: false });
    expect(r).toMatchObject({ applied: false });
    expect((r.problems as string[]).join()).toMatch(/tomb is a merge tombstone/);
    expect(snapshot()).toBe(before);
  });

  it("REFUSES a multi-edition target when the event has no edition key", async () => {
    seedSeries("multi", "concord-multi", "multi");
    const r = await move("nov27", "multi", { dry_run: false });
    expect((r.problems as string[]).join()).toMatch(/multi-edition .* no edition_key/);
    expect(seriesOf("nov27")).toBe("jan");
  });

  it("an event already in the target series is a no-op, not an error", async () => {
    const r = await move("nov26", "nov", { dry_run: false });
    expect(r).toMatchObject({ applied: false, no_op: true });
    expect(String(r.message)).toMatch(/already in target series/);
  });

  it("attaches an event with NO series, and says when a move empties the source", async () => {
    seedEvent("loose", null, "2028-11-04");
    const r1 = await move("loose", "nov", { dry_run: false });
    expect(r1).toMatchObject({ applied: true, source: null, source_left_empty: false });
    expect(seriesOf("loose")).toBe("nov");

    seedSeries("solo", "solo-show");
    seedEvent("solo28", "solo", "2028-03-04");
    const r2 = await move("solo28", "jan", { dry_run: false });
    expect(r2).toMatchObject({ applied: true, source_left_empty: true });
    expect(String(r2.note)).toMatch(/solo-show now has no editions/);
    // Reported, not removed.
    expect(all(`SELECT id FROM event_series WHERE id = 'solo'`)).toHaveLength(1);
  });

  it("REFUSES to move the clean-slug member that carries its source series' hub URL", async () => {
    // Review finding on #2047: /events/<series-slug> resolves by event slug first,
    // so moving this row would 301 the November hub to the January series.
    seedEvent("concord-shriners-gun-show", "nov", "2025-11-08");
    const before = snapshot();
    const r = await move("concord-shriners-gun-show", "jan", { dry_run: false });
    expect(r).toMatchObject({ applied: false });
    expect((r.problems as string[]).join()).toMatch(/carries its source series' hub URL/);
    expect(snapshot()).toBe(before);
  });

  it("misfiled case: the source's year URL shows its OWN edition, so no redirect is kept", async () => {
    // jan27 (January) is what /events/<january-series>/2027 shows, not nov27.
    const r = await move("nov27", "nov");
    expect(r.old_url_redirect).toBeNull();
    expect(r.new_url).toBe("/events/concord-shriners-gun-show/2027");
    expect(r.warnings).toEqual([]);
    await move("nov27", "nov", { dry_run: false });
    expect(all(`SELECT * FROM series_edition_redirects`)).toEqual([]);
  });

  it("keeps the old URL as a redirect row when it showed this edition (OPE-1943)", async () => {
    seedSeries("solo", "harvest-show");
    seedEvent("h27", "solo", "2027-09-18");
    const r = await move("h27", "nov");
    expect(r.old_url_redirect).toBe("/events/harvest-show/2027");
    await move("h27", "nov", { dry_run: false });
    expect(all(`SELECT series_id, segment, event_id FROM series_edition_redirects`)).toEqual([
      { series_id: "solo", segment: "2027", event_id: "h27" },
    ]);
  });

  it("names the edition-key URL when the source is multi-edition", async () => {
    seedSeries("multi", "concord-market", "multi");
    seedEvent("m1", "multi", "2027-03-06", { key: "2027-03-06" });
    const r = await move("m1", "nov");
    expect(r.old_url_redirect).toBe("/events/concord-market/2027-03-06");
  });

  it("has no old URL, and writes no redirect row, for an edition with no start date", async () => {
    raw.prepare(`UPDATE events SET start_date = NULL, end_date = NULL WHERE id = 'nov27'`).run();
    const r = await move("nov27", "nov");
    expect(r.old_url_redirect).toBeNull();
    await move("nov27", "nov", { dry_run: false });
    expect(seriesOf("nov27")).toBe("nov");
    expect(all(`SELECT * FROM series_edition_redirects`)).toEqual([]);
  });

  // OPE-1943 item 2 — the move and its audit are one transaction.
  it("a failing audit statement leaves the row unmoved and writes nothing", async () => {
    // D1's batch is one transaction; the harness shim (setup-db `shimBatch`) is
    // not, so wrap it here to model D1. What this test pins is ORDER: with the
    // old code the UPDATE ran in its own round trip before the audit batch, so
    // the row moved even though the audit failed.
    const shim = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementation(async (stmts) => {
      raw.exec("BEGIN");
      try {
        const out = await shim(stmts as never);
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    });
    raw.exec(`DROP TABLE pending_search_pings`); // the batch's ping INSERT now fails
    const tables = ["events", "admin_actions", "entity_field_history", "series_edition_redirects"];
    const before = snapshot(tables);
    await expect(move("nov27", "nov", { dry_run: false })).rejects.toThrow();
    expect(seriesOf("nov27")).toBe("jan");
    expect(snapshot(tables)).toBe(before);
  });

  it("a row moved by someone else after the read is left alone, and nothing is audited", async () => {
    // Simulate the lost race: the guard (series_id = 'jan') no longer holds when
    // the batch runs, because another writer moved the row in between.
    const spy = vi.spyOn(db, "batch").mockImplementationOnce(async (stmts) => {
      raw.prepare(`UPDATE events SET series_id = NULL WHERE id = 'nov27'`).run();
      spy.mockRestore();
      return db.batch(stmts as never);
    });
    const r = await move("nov27", "nov", { dry_run: false });
    expect(r).toMatchObject({ applied: false });
    expect(seriesOf("nov27")).toBeNull();
    expect(all(`SELECT * FROM admin_actions`)).toEqual([]);
    expect(all(`SELECT * FROM entity_field_history`)).toEqual([]);
    expect(all(`SELECT * FROM pending_search_pings`)).toEqual([]);
    expect(all(`SELECT * FROM series_edition_redirects`)).toEqual([]);
  });

  it("stores the audit timestamps in seconds, like every timestamp-mode column", async () => {
    const t0 = Math.floor(Date.now() / 1000);
    await move("nov27", "nov", { dry_run: false });
    const t1 = Math.floor(Date.now() / 1000);
    const stamps = [
      ...all(`SELECT created_at AS t FROM admin_actions`),
      ...all(`SELECT changed_at AS t FROM entity_field_history`),
      ...all(`SELECT queued_at AS t FROM pending_search_pings`),
    ].map((r) => r.t as number);
    expect(stamps).toHaveLength(5); // audit, history, 3 pings
    for (const t of stamps) {
      expect(t).toBeGreaterThanOrEqual(t0);
      expect(t).toBeLessThanOrEqual(t1);
    }
  });

  it("bumps both series' updated_at so their hubs revalidate (OPE-1943)", async () => {
    raw.exec(`UPDATE event_series SET updated_at = 1`);
    await move("nov27", "nov", { dry_run: false });
    const rows = all(`SELECT id, updated_at FROM event_series ORDER BY id`);
    const t = Math.floor(Date.now() / 1000);
    for (const r of rows) expect(Math.abs((r.updated_at as number) - t)).toBeLessThan(5);
  });

  it("a lost race bumps no series stamp", async () => {
    raw.exec(`UPDATE event_series SET updated_at = 1`);
    // Another writer moves the row between the tool's read and its batch.
    const spy = vi.spyOn(db, "batch").mockImplementationOnce(async (stmts) => {
      raw.prepare(`UPDATE events SET series_id = NULL WHERE id = 'nov27'`).run();
      spy.mockRestore();
      return db.batch(stmts as never);
    });
    await move("nov27", "nov", { dry_run: false });
    expect(all(`SELECT updated_at FROM event_series`).map((r) => r.updated_at)).toEqual([1, 1]);
  });

  it("reports unknown ids as errors", async () => {
    expect(await move("nope", "nov")).toMatchObject({ applied: false, error: "event_not_found" });
    expect(await move("nov27", "nope")).toMatchObject({
      applied: false,
      error: "series_not_found",
    });
  });

  it("registers for ADMIN only", () => {
    const s = new CapturingMcpServer();
    registerMoveEventToSeriesTool(s as never, db, { role: "USER" } as AuthContext);
    expect(s.handlers.has("move_event_to_series")).toBe(false);
    registerMoveEventToSeriesTool(s as never, db, { role: "ADMIN", userId: "a" } as AuthContext);
    expect(s.handlers.has("move_event_to_series")).toBe(true);
  });
});
