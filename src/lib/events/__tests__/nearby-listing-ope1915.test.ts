import { describe, it, expect, vi, beforeEach } from "vitest";

const cached = vi.fn();
const live = vi.fn();
const cacheable = vi.fn();
vi.mock("@/lib/events/events-listing", () => ({
  canServeEventsFromCache: (...a: unknown[]) => cacheable(...a),
  loadEventsListingCached: (...a: unknown[]) => cached(...a),
  loadEventsListingLive: (...a: unknown[]) => live(...a),
}));

import { applyDistance, loadEventsNearby, NEARBY_PAGE_SIZE } from "@/lib/events/nearby-listing";

const AUGUSTA = { lat: 44.3106, lng: -69.7795 };
const BOSTON = { latitude: 42.36, longitude: -71.06 };

function card(
  id: string,
  venue: { latitude: number | null; longitude: number | null } | null = BOSTON
) {
  return { id, name: id, venue, eventDayHours: [] };
}

// 40 events in date order; the only one near Augusta is #35 — page 2 at 30/page.
const FORTY = Array.from({ length: 40 }, (_, i) =>
  card(`e${String(i).padStart(2, "0")}`, i === 35 ? { latitude: 44.32, longitude: -69.77 } : BOSTON)
);

const db = {} as never;

beforeEach(() => {
  cached.mockReset();
  live.mockReset();
  cacheable.mockReset();
  cacheable.mockReturnValue(true);
  cached.mockResolvedValue({ events: FORTY, total: FORTY.length });
});

describe("OPE-1915 loadEventsNearby — the radius covers every page", () => {
  it("finds the nearby event that sits on page 2 of the plain listing", async () => {
    expect(NEARBY_PAGE_SIZE).toBe(30);
    const r = await loadEventsNearby(
      db,
      null,
      {},
      {
        origin: AUGUSTA,
        radiusMiles: 25,
        nearest: false,
        page: 1,
        limit: NEARBY_PAGE_SIZE,
      }
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.events.map((e) => e.id)).toEqual(["e35"]);
    expect(r.total).toBe(1);
    // It asked for the WHOLE filtered list (unpaged), not one page.
    expect(cached).toHaveBeenCalledWith(
      db,
      null,
      { sort: undefined },
      expect.objectContaining({ page: 1, limit: 0, isCalendarView: true })
    );
    // And the per-day hours the calendar shape carries are stripped.
    expect("eventDayHours" in r.events[0]).toBe(false);
  });

  it("nearest-first is global: the page-2 event leads page 1, and paging still works", async () => {
    const p1 = await loadEventsNearby(
      db,
      null,
      { sort: "nearest" },
      {
        origin: AUGUSTA,
        nearest: true,
        page: 1,
        limit: NEARBY_PAGE_SIZE,
      }
    );
    const p2 = await loadEventsNearby(
      db,
      null,
      { sort: "nearest" },
      {
        origin: AUGUSTA,
        nearest: true,
        page: 2,
        limit: NEARBY_PAGE_SIZE,
      }
    );
    if (!p1.ok || !p2.ok) throw new Error("unexpected refusal");
    expect(p1.events[0].id).toBe("e35");
    expect(p1.total).toBe(40);
    expect(p1.events).toHaveLength(30);
    expect(p2.events).toHaveLength(10);
    // "nearest" is not passed down as a listing sort.
    expect(cached.mock.calls[0][2]).toEqual({ sort: undefined });
  });

  it("uses the live query (unpaged) for non-cacheable filters", async () => {
    cacheable.mockReturnValue(false);
    live.mockResolvedValue({ events: FORTY, total: 40 });
    const r = await loadEventsNearby(
      db,
      null,
      { query: "fair" },
      {
        origin: AUGUSTA,
        radiusMiles: 25,
        nearest: false,
        page: 1,
        limit: 30,
        favoriteUserId: "u1",
      }
    );
    expect(r.ok && r.events.map((e) => e.id)).toEqual(["e35"]);
    expect(live).toHaveBeenCalledWith(
      db,
      { query: "fair", sort: undefined },
      expect.objectContaining({
        limit: 0,
        isCalendarView: true,
        includeVendorDays: false,
        favoriteUserId: "u1",
      })
    );
    expect(cached).not.toHaveBeenCalled();
  });

  it("refuses includePast (unpaged it would be the whole history) without querying", async () => {
    const r = await loadEventsNearby(
      db,
      null,
      { includePast: "true" },
      {
        origin: AUGUSTA,
        radiusMiles: 25,
        nearest: false,
        page: 1,
        limit: 30,
      }
    );
    expect(r).toEqual({ ok: false, reason: "include-past-unsupported" });
    expect(cached).not.toHaveBeenCalled();
    expect(live).not.toHaveBeenCalled();
  });
});

describe("OPE-1915 review finding 1 — a page past the end is clamped", () => {
  it("a radius chosen on page 4 serves the last real page, not an empty one", async () => {
    const r = await loadEventsNearby(
      db,
      null,
      {},
      {
        origin: AUGUSTA,
        radiusMiles: 25,
        nearest: false,
        page: 4,
        limit: NEARBY_PAGE_SIZE,
      }
    );
    if (!r.ok) throw new Error("unexpected refusal");
    expect(r.page).toBe(1);
    expect(r.events.map((e) => e.id)).toEqual(["e35"]);
  });
});

describe("OPE-1915 applyDistance", () => {
  const rows = [
    card("far"),
    card("nopin", null),
    card("near", { latitude: 44.32, longitude: -69.77 }),
  ];

  it("a radius drops events with no coordinates", () => {
    expect(applyDistance(rows, AUGUSTA, { radiusMiles: 300 }).map((r) => r.id)).toEqual([
      "far",
      "near",
    ]);
  });

  it("nearest without a radius keeps unknown-distance events, last", () => {
    expect(applyDistance(rows, AUGUSTA, { nearest: true }).map((r) => r.id)).toEqual([
      "near",
      "far",
      "nopin",
    ]);
  });

  it("is stable for equal distances (keeps the listing's order)", () => {
    const same = [card("b"), card("a")];
    expect(applyDistance(same, AUGUSTA, { nearest: true }).map((r) => r.id)).toEqual(["b", "a"]);
  });
});
