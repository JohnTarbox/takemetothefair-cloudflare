/**
 * The thin-page rule for venue and organizer pages, run against the real test
 * schema (SQLite), whose search-data table is loaded from its migration. Each case changes one thing about a thin page and checks that
 * the page leaves the thin set, so every condition is shown to matter.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { unsafeSlug } from "@takemetothefair/utils";
import { createTestDb, type TestDb } from "../../../mcp-server/__tests__/setup-db";
import { events, promoters, venues } from "@/lib/db/schema";
import { indexablePromoterWhere, MIN_DESCRIPTION_CHARS } from "../thin-entity-index";
import { indexableVenueWhere } from "../venues/venue-history-public";

const NOW = new Date("2026-12-20T12:00:00Z");
const DAY = 86_400_000;
let db: TestDb;
let raw: ReturnType<typeof createTestDb>["raw"];
let n = 0;

function event(
  over: { venueId?: string; promoterId?: string; daysFromNow: number } & Record<string, unknown>
) {
  const { daysFromNow, ...rest } = over;
  const id = `e${++n}`;
  db.insert(events)
    .values({
      id,
      name: id,
      slug: unsafeSlug(id),
      promoterId: "other",
      status: "APPROVED",
      startDate: new Date(NOW.getTime() + daysFromNow * DAY),
      endDate: new Date(NOW.getTime() + daysFromNow * DAY),
      ...rest,
    } as never)
    .run();
}
function search(page: string, daysAgo: number, clicks: number, impressions: number) {
  const date = new Date(NOW.getTime() - daysAgo * DAY).toISOString().slice(0, 10);
  raw
    .prepare(
      "INSERT INTO gsc_search_metrics (date, query, page, clicks, impressions, updated_at) VALUES (?, ?, ?, ?, ?, 0)"
    )
    .run(date, `q${++n}`, `https://meetmeatthefair.com${page}`, clicks, impressions);
}
const venueIndexable = async (id: string) =>
  (
    await db
      .select({ id: venues.id })
      .from(venues)
      .where(and(eq(venues.id, id), indexableVenueWhere(NOW)))
      .all()
  ).length === 1;
const promoterIndexable = async (id: string) =>
  (
    await db
      .select({ id: promoters.id })
      .from(promoters)
      .where(and(eq(promoters.id, id), indexablePromoterWhere(NOW)))
      .all()
  ).length === 1;

beforeEach(() => {
  ({ db, raw } = createTestDb());
  for (const id of ["other", "p"]) {
    db.insert(promoters)
      .values({ id, companyName: id, slug: unsafeSlug(`org-${id}`) } as never)
      .run();
  }
  db.insert(venues)
    .values({
      id: "v",
      name: "Hall",
      slug: unsafeSlug("hall"),
      address: "1 Main",
      city: "Town",
      state: "ME",
      zip: "",
      status: "ACTIVE",
    } as never)
    .run();
  // Thin to start with: no description, one past event, no search traffic.
  event({ venueId: "v", promoterId: "p", daysFromNow: -30 });
});

describe("a venue page", () => {
  it("is hidden while thin", async () => {
    expect(await venueIndexable("v")).toBe(false);
  });
  it("returns with a real description", async () => {
    db.update(venues)
      .set({ description: "x".repeat(MIN_DESCRIPTION_CHARS) })
      .where(eq(venues.id, "v"))
      .run();
    expect(await venueIndexable("v")).toBe(true);
  });
  it("stays hidden with a description one character too short", async () => {
    db.update(venues)
      .set({ description: "x".repeat(MIN_DESCRIPTION_CHARS - 1) })
      .where(eq(venues.id, "v"))
      .run();
    expect(await venueIndexable("v")).toBe(false);
  });
  it("returns with a second public event", async () => {
    event({ venueId: "v", daysFromNow: -400 });
    expect(await venueIndexable("v")).toBe(true);
  });
  it("does not count a cancelled or unapproved event", async () => {
    event({ venueId: "v", daysFromNow: -400, lifecycleStatus: "CANCELLED" });
    event({ venueId: "v", daysFromNow: -400, status: "PENDING" });
    expect(await venueIndexable("v")).toBe(false);
  });
  it("returns when its one event is still upcoming", async () => {
    db.update(events)
      .set({
        startDate: new Date(NOW.getTime() + 10 * DAY),
        endDate: new Date(NOW.getTime() + 10 * DAY),
      })
      .where(eq(events.venueId, "v"))
      .run();
    expect(await venueIndexable("v")).toBe(true);
  });
  it("returns once Google sends it a click", async () => {
    search("/venues/hall", 10, 1, 1);
    expect(await venueIndexable("v")).toBe(true);
  });
  it("returns once Google shows it 50 times, but not 49", async () => {
    search("/venues/hall", 10, 0, 49);
    expect(await venueIndexable("v")).toBe(false);
    search("/venues/hall", 20, 0, 1);
    expect(await venueIndexable("v")).toBe(true);
  });
  it("ignores search data older than 90 days", async () => {
    search("/venues/hall", 91, 5, 500);
    expect(await venueIndexable("v")).toBe(false);
  });
});

describe("an organizer page", () => {
  it("is hidden while thin, and returns with a second event", async () => {
    expect(await promoterIndexable("p")).toBe(false);
    event({ promoterId: "p", daysFromNow: -400 });
    expect(await promoterIndexable("p")).toBe(true);
  });
  it("reads its own search data, not a venue's", async () => {
    search("/venues/hall", 10, 3, 100);
    expect(await promoterIndexable("p")).toBe(false);
    search("/promoters/org-p", 10, 1, 1);
    expect(await promoterIndexable("p")).toBe(true);
  });
});
