/**
 * Tests for rolloverEventIfRecurring (K27). Exercises the core directly (it's a
 * plain function, not an MCP tool): eligibility gates, the inherited field set,
 * year-bucketed idempotency, slug derivation, the audit row, and the
 * no-children / no-IndexNow guarantees.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createTestDb, mockIndexNowFetch, type TestDb } from "./setup-db.js";
import { rolloverEventIfRecurring, seasonSkipReason } from "../src/event-rollover.js";
import {
  events,
  eventDays,
  eventVendors,
  adminActions,
  promoters,
  eventReviewFlags,
  eventSeries,
} from "../src/schema.js";
import { eq } from "drizzle-orm";
import { unsafeSlug } from "@takemetothefair/utils";

let db: TestDb;
let mock: ReturnType<typeof mockIndexNowFetch>;

const NOW = new Date("2026-11-01T00:00:00.000Z");

beforeEach(() => {
  ({ db } = createTestDb());
  mock = mockIndexNowFetch();
  db.insert(promoters)
    .values({ id: "promoter-1", companyName: "Test Promoter", slug: unsafeSlug("test-promoter") })
    .run();
});

afterEach(() => mock.restore());

/** Seed an OCCURRED annual event (2026 edition) with the inheritable fields set. */
function seedAnnual(overrides: Partial<typeof events.$inferInsert> = {}): string {
  const id = (overrides.id as string) ?? "evt-2026";
  db.insert(events)
    .values({
      id,
      name: "Fryeburg Fair 2026",
      slug: unsafeSlug("fryeburg-fair-2026"),
      promoterId: "promoter-1",
      description: "A big agricultural fair.",
      venueId: "venue-1",
      stateCode: "ME",
      startDate: new Date(Date.UTC(2026, 9, 4, 12, 0, 0)),
      endDate: new Date(Date.UTC(2026, 9, 13, 12, 0, 0)),
      datesConfirmed: true,
      recurrenceRule: "FREQ=YEARLY;INTERVAL=1",
      categories: JSON.stringify(["agriculture"]),
      tags: JSON.stringify(["fair"]),
      imageUrl: "https://cdn.example.com/fryeburg.jpg",
      imageFocalX: 0.4,
      imageFocalY: 0.6,
      ticketPriceMinCents: 1500,
      ticketPriceMaxCents: 2500,
      status: "APPROVED",
      lifecycleStatus: "OCCURRED",
      featured: true,
      estimatedAttendance: 50000,
      ...overrides,
    })
    .run();
  return id;
}

describe("rolloverEventIfRecurring — happy path", () => {
  it("creates a hidden PENDING next-year draft inheriting key fields (OPE-1834)", async () => {
    const sourceId = seedAnnual();
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });

    expect(res.created).toBe(true);
    expect(res.newSlug).toBe("fryeburg-fair-2027");

    const [rolled] = db.select().from(events).where(eq(events.id, res.newEventId!)).all();
    expect(rolled.name).toBe("Fryeburg Fair 2027");
    // OPE-1834 — a hidden draft; a queue run reviews it and publishes TENTATIVE.
    expect(rolled.status).toBe("PENDING");
    expect(rolled.lifecycleStatus).toBe("TENTATIVE");
    expect(rolled.datesConfirmed).toBe(false);
    expect(rolled.startDate?.toISOString()).toBe("2027-10-04T12:00:00.000Z");
    expect(rolled.endDate?.toISOString()).toBe("2027-10-13T12:00:00.000Z");
    expect(rolled.rolledFromEventId).toBe(sourceId);
    expect(rolled.flaggedForReview).toBe(1);
    // OPE-767 — flagged FOR A REASON, so the hours axis cannot discharge it.
    const reasons = await db
      .select({ reason: eventReviewFlags.reason })
      .from(eventReviewFlags)
      .where(eq(eventReviewFlags.eventId, rolled.id));
    expect(reasons.map((r) => r.reason)).toContain("rollover");
    expect(rolled.ingestionMethod).toBe("auto_rollover");
    // Inherited fields
    expect(rolled.description).toBe("A big agricultural fair.");
    expect(rolled.venueId).toBe("venue-1");
    expect(rolled.imageUrl).toBe("https://cdn.example.com/fryeburg.jpg");
    expect(rolled.imageFocalX).toBe(0.4);
    // OPE-1834 — last year's ticket price is not carried onto a draft.
    expect(rolled.ticketPriceMinCents).toBeNull();
    expect(rolled.ticketPriceMaxCents).toBeNull();
    expect(rolled.recurrenceRule).toBe("FREQ=YEARLY;INTERVAL=1");
    // featured is NOT inherited onto a skeleton
    expect(rolled.featured).toBe(false);
    // dates-pending-official tag added, original tags preserved
    expect(JSON.parse(rolled.tags!)).toEqual(["fair", "dates-pending-official"]);
    // completeness recomputed (has desc+dates+venue+categories+image+price)
    expect(rolled.completenessScore).toBeGreaterThan(0);
  });

  it("OPE-1680 — drops last year's vendor fee and fee notes, like the deadline", async () => {
    const sourceId = seedAnnual({
      vendorFeeMinCents: 7500,
      vendorFeeMaxCents: 15000,
      vendorFeeNotes: "$75 per 10x10 booth",
      applicationDeadline: new Date(Date.UTC(2026, 7, 1, 12, 0, 0)),
      applicationUrl: "https://example.org/apply",
    });
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(res.created).toBe(true);
    const [rolled] = db.select().from(events).where(eq(events.id, res.newEventId!)).all();
    expect(rolled.vendorFeeMinCents).toBeNull();
    expect(rolled.vendorFeeMaxCents).toBeNull();
    expect(rolled.vendorFeeNotes).toBeNull();
    expect(rolled.applicationDeadline).toBeNull();
    // Positive landmark: the standing portal URL still carries over, so the
    // nulls above are the fee rule, not a rollover that copied nothing.
    expect(rolled.applicationUrl).toBe("https://example.org/apply");
    expect(rolled.description).toBe("A big agricultural fair.");
  });

  it("inherits the source's series_id so the rolled edition is series-linked (P3.5)", async () => {
    const sourceId = seedAnnual({
      id: "evt-series-2026",
      slug: unsafeSlug("series-fair-2026"),
      name: "Series Fair 2026",
      seriesId: "series-xyz",
    });
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(res.created).toBe(true);
    const [rolled] = db.select().from(events).where(eq(events.id, res.newEventId!)).all();
    expect(rolled.seriesId).toBe("series-xyz");
  });

  it("leaves series_id null for a standalone (non-series) source — inert until backfill", async () => {
    const sourceId = seedAnnual();
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    const [rolled] = db.select().from(events).where(eq(events.id, res.newEventId!)).all();
    expect(rolled.seriesId ?? null).toBeNull();
  });

  it("writes an event.auto_rollover admin_actions row", async () => {
    const sourceId = seedAnnual();
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "manual",
      actorUserId: "u-admin",
      now: NOW,
    });
    const [audit] = db
      .select()
      .from(adminActions)
      .where(eq(adminActions.action, "event.auto_rollover"))
      .all();
    expect(audit.targetId).toBe(res.newEventId);
    expect(audit.actorUserId).toBe("u-admin");
    const payload = JSON.parse(audit.payloadJson!);
    expect(payload.sourceEventId).toBe(sourceId);
    expect(payload.newSlug).toBe("fryeburg-fair-2027");
    expect(payload.via).toBe("manual");
  });

  it("copies no children and fires no IndexNow", async () => {
    const sourceId = seedAnnual();
    // give the source a child vendor + day to prove they are NOT copied
    db.insert(eventVendors).values({ id: "ev-1", eventId: sourceId, vendorId: "vend-1" }).run();
    db.insert(eventDays).values({ id: "ed-source", eventId: sourceId, date: "2026-10-04" }).run();

    // event_days on the source now gates the roll — use a fresh source without days
    const cleanId = seedAnnual({
      id: "evt-clean",
      slug: unsafeSlug("clean-fair-2026"),
      name: "Clean Fair 2026",
    });
    const res = await rolloverEventIfRecurring(db, cleanId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });

    const childVendors = db
      .select()
      .from(eventVendors)
      .where(eq(eventVendors.eventId, res.newEventId!))
      .all();
    const childDays = db
      .select()
      .from(eventDays)
      .where(eq(eventDays.eventId, res.newEventId!))
      .all();
    expect(childVendors).toHaveLength(0);
    expect(childDays).toHaveLength(0);
    expect(mock.calls).toHaveLength(0);
  });

  it("rolls biennial (INTERVAL=2) two years forward", async () => {
    const sourceId = seedAnnual({
      id: "evt-bi",
      name: "Colorful Connections Quilt Show 2025",
      slug: unsafeSlug("colorful-connections-quilt-show-2025"),
      recurrenceRule: "FREQ=YEARLY;INTERVAL=2",
      startDate: new Date(Date.UTC(2025, 8, 12, 12, 0, 0)),
      endDate: new Date(Date.UTC(2025, 8, 14, 12, 0, 0)),
    });
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(res.newSlug).toBe("colorful-connections-quilt-show-2027");
    const [rolled] = db.select().from(events).where(eq(events.id, res.newEventId!)).all();
    expect(rolled.startDate?.toISOString()).toBe("2027-09-12T12:00:00.000Z");
  });

  it("appends the year to the slug when the name carries no year token", async () => {
    const sourceId = seedAnnual({
      id: "evt-noyear",
      name: "Fryeburg Fair",
      slug: unsafeSlug("fryeburg-fair"),
    });
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(res.newSlug).toBe("fryeburg-fair-2027");
    const [rolled] = db.select().from(events).where(eq(events.id, res.newEventId!)).all();
    expect(rolled.name).toBe("Fryeburg Fair");
  });

  // OPE-1543 — a display line in the source name must not ride into next year
  // with this year's dates ("… 2027 — Aug 27–30 in Cummington, MA").
  it("strips a date-range display suffix instead of year-swapping it forward", async () => {
    const sourceId = seedAnnual({
      id: "evt-display",
      name: "Cummington Fair 2026 — Aug 27–30 in Cummington, MA",
      slug: unsafeSlug("cummington-fair-2026"),
    });
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(res.created).toBe(true);
    expect(res.newSlug).toBe("cummington-fair-2027");
    const [rolled] = db.select().from(events).where(eq(events.id, res.newEventId!)).all();
    expect(rolled.name).toBe("Cummington Fair 2027");
  });
});

describe("rolloverEventIfRecurring — idempotency + gates", () => {
  it("is idempotent: re-running produces no second edition", async () => {
    const sourceId = seedAnnual();
    const first = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(first.created).toBe(true);
    const second = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(second.created).toBe(false);
    expect(second.skipReason).toBe("edition-exists");
    const all2027 = db.select().from(events).where(eq(events.rolledFromEventId, sourceId)).all();
    expect(all2027).toHaveLength(1);
  });

  it("skips when there is no recurrence rule", async () => {
    const sourceId = seedAnnual({
      id: "evt-norule",
      slug: unsafeSlug("no-rule-2026"),
      recurrenceRule: null,
    });
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(res).toEqual({ created: false, skipReason: "no-recurrence-rule" });
  });

  it("skips non-YEARLY cadences", async () => {
    const sourceId = seedAnnual({
      id: "evt-weekly",
      slug: unsafeSlug("weekly-2026"),
      recurrenceRule: "FREQ=WEEKLY",
    });
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(res.skipReason).toBe("unsupported-cadence");
  });

  it("OPE-1834 — day rows no longer refuse, and none are copied", async () => {
    const sourceId = seedAnnual({ id: "evt-days", slug: unsafeSlug("days-2026") });
    db.insert(eventDays).values({ id: "ed-1", eventId: sourceId, date: "2026-10-04" }).run();
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(res.created).toBe(true);
    const days = db.select().from(eventDays).where(eq(eventDays.eventId, res.newEventId!)).all();
    expect(days).toHaveLength(0);
  });

  it("skips discontinuous-dates events", async () => {
    const sourceId = seedAnnual({
      id: "evt-disc",
      slug: unsafeSlug("disc-2026"),
      discontinuousDates: true,
    });
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(res.skipReason).toBe("discontinuous-dates");
  });

  it("skips when dates are missing", async () => {
    const sourceId = seedAnnual({
      id: "evt-nodate",
      slug: unsafeSlug("nodate-2026"),
      startDate: null,
      endDate: null,
    });
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    expect(res.skipReason).toBe("missing-dates");
  });
});

describe("OPE-1116 — rolled_from_event_id is a guarded lineage pointer", () => {
  // The column sat NULL on every row for three months and nothing noticed:
  // the 124 rolled rows came from an offline script that never set it, and
  // this committed writer (which does) has had no qualifying input. So pin
  // both what the writer stores and what the column refuses.

  it("a rollover's CREATED ROW carries its parent, read back from the table", async () => {
    const sourceId = seedAnnual();
    const res = await rolloverEventIfRecurring(db, sourceId, {
      via: "cron",
      actorUserId: null,
      now: NOW,
    });
    // Read the stored row, not the function's return value.
    const [row] = db.select().from(events).where(eq(events.id, res.newEventId!)).all();
    expect(row.rolledFromEventId).toBe(sourceId);
    expect(row.ingestionMethod).toBe("auto_rollover");
  });

  it("a parent reference to a row that does not exist is REJECTED, not stored or NULLed", () => {
    // Prod declares REFERENCES events(id) (drizzle/0124) and D1 enforces FKs.
    // The test DB used to declare the column bare, so this guard was invisible
    // to every test in the suite.
    expect(() =>
      db
        .insert(events)
        .values({
          id: "evt-orphan-2027",
          name: "Orphan 2027",
          slug: unsafeSlug("orphan-2027"),
          promoterId: "promoter-1",
          status: "TENTATIVE",
          rolledFromEventId: "evt-does-not-exist",
        })
        .run()
    ).toThrow(/FOREIGN KEY/i);
    expect(db.select().from(events).where(eq(events.id, "evt-orphan-2027")).all()).toEqual([]);
  });
});

describe("OPE-1834 — rolls from the annual series, with explicit exclusions", () => {
  const roll = (id: string) =>
    rolloverEventIfRecurring(db, id, { via: "cron", actorUserId: null, now: NOW });

  function seedSeries(id: string, editionMode: "annual" | "multi" = "annual") {
    db.insert(eventSeries)
      .values({ id, canonicalSlug: unsafeSlug(`series-${id}`), name: `Series ${id}`, editionMode })
      .run();
  }

  it("an annual-series event with NO rule rolls as yearly, recorded as basis=annual_series", async () => {
    seedSeries("s-annual");
    const id = seedAnnual({ recurrenceRule: null, seriesId: "s-annual" });
    const res = await roll(id);
    expect(res.created).toBe(true);
    const [rolled] = db.select().from(events).where(eq(events.id, res.newEventId!)).all();
    expect(rolled.status).toBe("PENDING");
    expect(rolled.seriesId).toBe("s-annual");
    expect(rolled.startDate?.getUTCFullYear()).toBe(2027);
    // The draft does not invent a rule the source never had.
    expect(rolled.recurrenceRule).toBeNull();
    const [audit] = db
      .select()
      .from(adminActions)
      .where(eq(adminActions.action, "event.auto_rollover"))
      .all();
    expect(JSON.parse(audit.payloadJson!).basis).toBe("annual_series");
  });

  it("a 2027 page already in the series under another name blocks a duplicate draft", async () => {
    seedSeries("s-linked");
    db.insert(promoters)
      .values({ id: "promoter-2", companyName: "New Owner", slug: unsafeSlug("new-owner") })
      .run();
    const id = seedAnnual({ recurrenceRule: null, seriesId: "s-linked" });
    seedAnnual({
      id: "evt-2027-renamed",
      name: "The Fryeburg Agricultural Fair",
      slug: unsafeSlug("the-fryeburg-agricultural-fair-2027"),
      promoterId: "promoter-2",
      recurrenceRule: null,
      seriesId: "s-linked",
      status: "TENTATIVE",
      startDate: new Date(Date.UTC(2027, 9, 3, 12)),
      endDate: new Date(Date.UTC(2027, 9, 12, 12)),
    });
    expect((await roll(id)).skipReason).toBe("edition-exists");
  });

  it("no rule and no annual series still refuses", async () => {
    seedSeries("s-multi", "multi");
    const id = seedAnnual({ recurrenceRule: null, seriesId: "s-multi" });
    expect((await roll(id)).skipReason).toBe("no-recurrence-rule");
  });

  it("refuses a Farmers Market", async () => {
    seedSeries("s-fm");
    const id = seedAnnual({
      recurrenceRule: null,
      seriesId: "s-fm",
      categories: JSON.stringify(["Farmers Market"]),
    });
    expect((await roll(id)).skipReason).toBe("farmers-market");
  });

  it("refuses a season-long run (> 31 days)", async () => {
    seedSeries("s-season");
    const id = seedAnnual({
      recurrenceRule: null,
      seriesId: "s-season",
      startDate: new Date(Date.UTC(2026, 5, 1, 12)),
      endDate: new Date(Date.UTC(2026, 8, 30, 12)),
    });
    expect((await roll(id)).skipReason).toBe("season-long");
  });

  it("refuses a series holding two editions in one year (a per-date market)", async () => {
    seedSeries("s-weekly");
    const id = seedAnnual({ recurrenceRule: null, seriesId: "s-weekly" });
    seedAnnual({
      id: "evt-2026-b",
      slug: unsafeSlug("fryeburg-fair-2026-b"),
      recurrenceRule: null,
      seriesId: "s-weekly",
      startDate: new Date(Date.UTC(2026, 10, 4, 12)),
      endDate: new Date(Date.UTC(2026, 10, 4, 12)),
    });
    expect((await roll(id)).skipReason).toBe("several-per-year");
  });
});

describe("OPE-2057 — one continuous season rolls; a range of separate show dates does not", () => {
  const roll = (id: string) =>
    rolloverEventIfRecurring(db, id, { via: "cron", actorUserId: null, now: NOW });

  function seedSeries(id: string) {
    db.insert(eventSeries)
      .values({
        id,
        canonicalSlug: unsafeSlug(`series-${id}`),
        name: `Series ${id}`,
        editionMode: "annual",
      })
      .run();
  }

  /** Seed day rows for every day in [start, end] except those `skip` returns true for. */
  function seedDays(
    eventId: string,
    start: Date,
    end: Date,
    skip: (d: Date) => boolean = () => false
  ) {
    let n = 0;
    for (let t = start.getTime(); t <= end.getTime(); t += 86_400_000) {
      const d = new Date(t);
      if (skip(d)) continue;
      db.insert(eventDays)
        .values({ id: `${eventId}-d${n++}`, eventId, date: d.toISOString().slice(0, 10) })
        .run();
    }
    return n;
  }

  it("a 39-day light show (Gift of Lights shape: Nov 26 – Jan 3, no gaps) gets a PENDING draft", async () => {
    seedSeries("s-gol");
    const start = new Date(Date.UTC(2026, 10, 26, 12));
    const end = new Date(Date.UTC(2027, 0, 3, 12));
    const id = seedAnnual({
      id: "evt-gol",
      name: "Gift of Lights",
      slug: unsafeSlug("gift-of-lights-2026"),
      recurrenceRule: null,
      seriesId: "s-gol",
      categories: JSON.stringify(["Festival"]),
      startDate: start,
      endDate: end,
    });
    seedDays(id, start, end);
    const res = await roll(id);
    expect(res.created).toBe(true);
    const [rolled] = db.select().from(events).where(eq(events.id, res.newEventId!)).all();
    expect(rolled.status).toBe("PENDING");
    expect(rolled.seriesId).toBe("s-gol");
    expect(rolled.startDate?.toISOString().slice(0, 10)).toBe("2027-11-26");
    expect(rolled.endDate?.getUTCFullYear()).toBe(2028);
  });

  it("a 54-day light show closed Mondays (LaBelle shape, discontinuous_dates set) gets a PENDING draft", async () => {
    seedSeries("s-labelle");
    const start = new Date(Date.UTC(2026, 10, 18, 12));
    const end = new Date(Date.UTC(2027, 0, 10, 12));
    const id = seedAnnual({
      id: "evt-labelle",
      name: "LaBelle Lights",
      slug: unsafeSlug("labelle-lights-2026"),
      recurrenceRule: null,
      seriesId: "s-labelle",
      discontinuousDates: true,
      categories: JSON.stringify(["Festival", "Other"]),
      startDate: start,
      endDate: end,
    });
    const n = seedDays(id, start, end, (d) => d.getUTCDay() === 1);
    expect(n).toBeGreaterThan(40);
    const res = await roll(id);
    expect(res.created).toBe(true);
    const [rolled] = db.select().from(events).where(eq(events.id, res.newEventId!)).all();
    expect(rolled.status).toBe("PENDING");
  });

  it("a multi-date coin show stored as one 64-day range (3 show days) is refused: not-one-season", async () => {
    seedSeries("s-coin");
    const start = new Date(Date.UTC(2026, 8, 1, 12));
    const end = new Date(Date.UTC(2026, 10, 3, 12));
    const id = seedAnnual({
      id: "evt-coin",
      name: "Devens MA Coin and Currency Show",
      slug: unsafeSlug("devens-ma-coin-and-currency-show-2026"),
      recurrenceRule: null,
      seriesId: "s-coin",
      discontinuousDates: true,
      categories: JSON.stringify(["Trade Show", "Antique Show"]),
      startDate: start,
      endDate: end,
    });
    for (const [i, day] of ["2026-09-01", "2026-10-06", "2026-11-03"].entries()) {
      db.insert(eventDays)
        .values({ id: `coin-d${i}`, eventId: id, date: day })
        .run();
    }
    expect((await roll(id)).skipReason).toBe("not-one-season");
  });

  it("closed day rows don't count as season days", async () => {
    seedSeries("s-closed");
    const start = new Date(Date.UTC(2026, 8, 1, 12));
    const end = new Date(Date.UTC(2026, 9, 10, 12));
    const id = seedAnnual({
      id: "evt-closed",
      slug: unsafeSlug("closed-rows-2026"),
      recurrenceRule: null,
      seriesId: "s-closed",
      discontinuousDates: true,
      startDate: start,
      endDate: end,
    });
    // 40 rows, but only every 4th is an open show day (10 of 40 calendar days).
    let i = 0;
    for (let t = start.getTime(); t <= end.getTime(); t += 86_400_000, i++) {
      db.insert(eventDays)
        .values({
          id: `closed-d${i}`,
          eventId: id,
          date: new Date(t).toISOString().slice(0, 10),
          closed: i % 4 !== 0,
        })
        .run();
    }
    expect((await roll(id)).skipReason).toBe("not-one-season");
  });

  it("a 45-day Farmers Market is still refused", async () => {
    seedSeries("s-fm-long");
    const id = seedAnnual({
      id: "evt-fm-long",
      slug: unsafeSlug("winter-farmers-market-2026"),
      recurrenceRule: null,
      seriesId: "s-fm-long",
      categories: JSON.stringify(["Farmers Market"]),
      startDate: new Date(Date.UTC(2026, 10, 1, 12)),
      endDate: new Date(Date.UTC(2026, 11, 16, 12)),
    });
    expect((await roll(id)).skipReason).toBe("farmers-market");
  });

  it("a long run with gaps but no day rows can't be measured and is refused", async () => {
    seedSeries("s-gapped");
    const id = seedAnnual({
      id: "evt-gapped",
      slug: unsafeSlug("gapped-2026"),
      recurrenceRule: null,
      seriesId: "s-gapped",
      discontinuousDates: true,
      startDate: new Date(Date.UTC(2026, 10, 13, 12)),
      endDate: new Date(Date.UTC(2026, 11, 31, 12)),
    });
    expect((await roll(id)).skipReason).toBe("discontinuous-dates");
  });

  describe("seasonSkipReason boundaries", () => {
    const d = (m: number, day: number) => new Date(Date.UTC(2026, m, day, 12));
    const span = (days: number) =>
      [d(0, 1), new Date(d(0, 1).getTime() + days * 86_400_000)] as const;

    it("up to 31 days: unchanged (gaps refuse, otherwise roll)", () => {
      expect(seasonSkipReason(...span(31), false, 0)).toBeNull();
      expect(seasonSkipReason(...span(31), true, 20)).toBe("discontinuous-dates");
    });
    it("32 to 75 days: rolls as one season", () => {
      expect(seasonSkipReason(...span(32), false, 0)).toBeNull();
      expect(seasonSkipReason(...span(75), false, 0)).toBeNull();
    });
    it("over 75 days: season-long, even fully covered", () => {
      expect(seasonSkipReason(...span(76), false, 77)).toBe("season-long");
    });
    it("coverage cut-off is half the calendar days", () => {
      // 40-day span = 41 calendar days: 21 rows is >= 50%, 20 is not.
      expect(seasonSkipReason(...span(40), true, 21)).toBeNull();
      expect(seasonSkipReason(...span(40), true, 20)).toBe("not-one-season");
    });
  });
});
