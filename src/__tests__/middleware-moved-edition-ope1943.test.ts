/**
 * OPE-1943 — an edition moved out of a series by `move_event_to_series` keeps
 * its former URL `/events/<old-series>/<year|edition-key>` as a 301 to its new
 * one, driven through the REAL middleware (drizzle-orm/d1 swapped for the
 * better-sqlite3 driver, as in middleware-editions-ope1326.test.ts).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";

vi.mock("drizzle-orm/d1", async () => {
  const sqlite = await import("drizzle-orm/better-sqlite3");
  return { drizzle: (client: Database.Database) => sqlite.drizzle(client) };
});

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { middleware } from "../middleware";

const ORIGIN = "https://meetmeatthefair.com";
const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

let db: Database.Database;

function event(id: string, series: string | null, start: string, key: string | null = null) {
  db.prepare(
    "INSERT INTO events VALUES (?, ?, ?, 'APPROVED', 'SCHEDULED', ?, ?, ?, ?, 1800000000, NULL)"
  ).run(id, id, id, sec(start), sec(start), series, key);
}
function redirectRow(series: string, segment: string, eventId: string) {
  db.prepare("INSERT INTO series_edition_redirects VALUES (?, ?, ?, 1800000000)").run(
    series,
    segment,
    eventId
  );
}

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(`
    CREATE TABLE event_series (id TEXT PRIMARY KEY, canonical_slug TEXT NOT NULL UNIQUE, name TEXT,
      edition_mode TEXT NOT NULL DEFAULT 'annual', updated_at INTEGER);
    CREATE TABLE events (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT, status TEXT,
      lifecycle_status TEXT, start_date INTEGER, end_date INTEGER, series_id TEXT, edition_key TEXT,
      updated_at INTEGER, merged_into TEXT);
    CREATE TABLE series_slug_history (id TEXT PRIMARY KEY, old_slug TEXT, new_slug TEXT, series_id TEXT, changed_at INTEGER);
    CREATE TABLE event_slug_history (id TEXT PRIMARY KEY, old_slug TEXT, new_slug TEXT, event_id TEXT, changed_at INTEGER);
    CREATE TABLE series_edition_redirects (series_id TEXT NOT NULL, segment TEXT NOT NULL,
      event_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (series_id, segment));
    INSERT INTO event_series VALUES ('jan', 'shriners-january', 'Jan', 'annual', 1700000000);
    INSERT INTO event_series VALUES ('nov', 'shriners-november', 'Nov', 'annual', 1700000000);
    INSERT INTO event_series VALUES ('mkt', 'harbor-market', 'Market', 'multi', 1700000000);
  `);
  event("jan26", "jan", "2026-01-10T12:00:00Z");
  event("nov26", "nov", "2026-11-07T12:00:00Z");
  // Moved jan → nov by move_event_to_series; the move wrote the redirect row.
  event("nov27", "nov", "2027-11-06T12:00:00Z");
  redirectRow("jan", "2027", "nov27");

  vi.mocked(getCloudflareContext).mockReturnValue({
    env: { DB: db },
    ctx: { waitUntil() {}, passThroughOnException() {} },
    cf: {},
  } as never);
});

const location = async (path: string) => {
  const res = await middleware(new NextRequest(`${ORIGIN}${path}`));
  return { status: res.status, location: res.headers.get("location") };
};

describe("OPE-1943 — a moved edition's old year URL", () => {
  it("301s to the edition's URL under its new series", async () => {
    expect(await location("/events/shriners-january/2027")).toEqual({
      status: 301,
      location: `${ORIGIN}/events/shriners-november/2027`,
    });
  });

  it("landmark: the source series' own year URL still renders (no row, no redirect)", async () => {
    expect(await location("/events/shriners-january/2026")).toEqual({
      status: 200,
      location: null,
    });
  });

  it("a newer edition of the source series at that year wins over the redirect", async () => {
    event("jan27", "jan", "2027-01-09T12:00:00Z");
    expect(await location("/events/shriners-january/2027")).toEqual({
      status: 200,
      location: null,
    });
  });

  it("an edition moved BACK into the source series is not redirected away", async () => {
    db.prepare("UPDATE events SET series_id = 'jan' WHERE id = 'nov27'").run();
    expect((await location("/events/shriners-january/2027")).location).toBeNull();
  });

  it("an edition no longer public is not redirected to", async () => {
    db.prepare("UPDATE events SET status = 'REJECTED' WHERE id = 'nov27'").run();
    expect((await location("/events/shriners-january/2027")).location).toBeNull();
  });

  it("an edition-key URL on a multi-edition source 301s too", async () => {
    event("mkt-mar", "nov", "2027-03-06T12:00:00Z");
    redirectRow("mkt", "2027-03", "mkt-mar");
    // nov27 already holds nov/2027; the year resolves to the earliest, so the
    // moved row's own canonical path is what occurrencePath gives it.
    const r = await location("/events/harbor-market/2027-03");
    expect(r.status).toBe(301);
    expect(r.location).toBe(`${ORIGIN}/events/shriners-november/2027`);
  });

  it("an edition left with no series lands on its own event page", async () => {
    db.prepare("UPDATE events SET series_id = NULL WHERE id = 'nov27'").run();
    expect(await location("/events/shriners-january/2027")).toEqual({
      status: 301,
      location: `${ORIGIN}/events/nov27`,
    });
  });
});

describe("OPE-1943 — a hub's validator follows its series", () => {
  it("the hub ETag changes when the series stamp moves, though the member row did not", async () => {
    db.prepare("UPDATE event_series SET canonical_slug = 'nov26' WHERE id = 'nov'").run();
    const etag = async () =>
      (await middleware(new NextRequest(`${ORIGIN}/events/nov26`))).headers.get("etag");
    const before = await etag();
    expect(before).toBeTruthy();
    db.prepare("UPDATE event_series SET updated_at = 1900000000 WHERE id = 'nov'").run();
    const after = await etag();
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
  });
});
