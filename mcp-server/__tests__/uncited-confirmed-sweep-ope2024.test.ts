/**
 * OPE-2024 — the daily uncited-confirmed sweep: a not-yet-over public row that
 * claims confirmed dates with no date citation at all loses the claim. Dry run
 * until `uncited_confirmed_sweep_live` = 1.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { unsafeSlug } from "@takemetothefair/utils";
import { createTestDb, type TestDb } from "./setup-db.js";
import {
  runUncitedConfirmedSweep,
  UNCITED_SWEEP_DOWNGRADE_ACTION,
  UNCITED_SWEEP_LIVE_KEY,
  UNCITED_SWEEP_RUN_ACTION,
} from "../src/uncited-confirmed-sweep.js";
import {
  adminActions,
  eventDataCitations,
  events,
  promoters,
  tunableThresholds,
} from "../src/schema.js";

const NOW = new Date("2027-01-01T12:00:00Z");
let db: TestDb;

beforeEach(() => {
  ({ db } = createTestDb());
  db.insert(promoters)
    .values({ id: "p1", companyName: "P", slug: unsafeSlug("p") })
    .run();
});

const goLive = () =>
  db
    .insert(tunableThresholds)
    .values({ key: UNCITED_SWEEP_LIVE_KEY, value: 1, unit: "flag" } as never)
    .run();

function seed(id: string, o: Partial<typeof events.$inferInsert> = {}) {
  db.insert(events)
    .values({
      id,
      name: `Event ${id}`,
      slug: unsafeSlug(`event-${id}`),
      promoterId: "p1",
      status: "APPROVED",
      startDate: new Date("2027-03-13T12:00:00Z"),
      endDate: new Date("2027-03-15T12:00:00Z"),
      datesConfirmed: true,
      ...o,
    })
    .run();
}
function cite(eventId: string, field = "start_date", state = "active", type = "official_website") {
  db.insert(eventDataCitations)
    .values({
      id: `c-${eventId}-${field}-${state}`,
      eventId,
      fieldName: field,
      value: "2027-03-13",
      sourceUrl: "https://organizer.example/show",
      sourceType: type as never,
      state,
    } as never)
    .run();
}
const confirmed = (id: string) =>
  db.select({ v: events.datesConfirmed }).from(events).where(eq(events.id, id)).all()[0].v;
const actions = (action: string) =>
  db.select().from(adminActions).where(eq(adminActions.action, action)).all();

describe("runUncitedConfirmedSweep", () => {
  it("ACCEPTANCE: a row inserted by SQL with the column default is unset by the next live sweep", async () => {
    // dates_confirmed is omitted, so the DDL default applies — the direct-D1
    // route the ticket names.
    db.run(
      sql`INSERT INTO events (id, name, slug, promoter_id, status, start_date, end_date)
          VALUES ('raw', 'Raw', 'raw', 'p1', 'APPROVED', ${Math.floor(Date.parse("2027-03-13T12:00:00Z") / 1000)}, ${Math.floor(Date.parse("2027-03-15T12:00:00Z") / 1000)})`
    );
    expect(confirmed("raw")).toBe(true); // landmark: the default really is true
    goLive();
    const r = await runUncitedConfirmedSweep(db, NOW);
    expect(r.downgraded).toEqual(["raw"]);
    expect(confirmed("raw")).toBe(false);
    expect(actions(UNCITED_SWEEP_DOWNGRADE_ACTION).map((a) => a.targetId)).toEqual(["raw"]);
  });

  it("ACCEPTANCE: an organizer-entered event keeps its confirmed state (portal date citation)", async () => {
    seed("org");
    cite("org", "start_date", "active", "user_submitted");
    goLive();
    const r = await runUncitedConfirmedSweep(db, NOW);
    expect(r.candidates).toEqual([]);
    expect(confirmed("org")).toBe(true);
  });

  it("is a DRY RUN by default: writes nothing but the run row, which lists the rows", async () => {
    seed("u1");
    const r = await runUncitedConfirmedSweep(db, NOW);
    expect(r.live).toBe(false);
    expect(r.downgraded).toEqual([]);
    expect(confirmed("u1")).toBe(true);
    const [run] = actions(UNCITED_SWEEP_RUN_ACTION);
    expect(JSON.parse(run.payloadJson!)).toMatchObject({
      mode: "dry_run",
      candidates: 1,
      downgraded: 0,
      ids: ["event-u1"],
    });
  });

  it("treats any value but exactly 1 as a dry run", async () => {
    seed("u1");
    db.insert(tunableThresholds)
      .values({ key: UNCITED_SWEEP_LIVE_KEY, value: 0.5, unit: "flag" } as never)
      .run();
    expect((await runUncitedConfirmedSweep(db, NOW)).live).toBe(false);
    expect(confirmed("u1")).toBe(true);
  });

  it("an end_date citation exempts too; a superseded or unrelated one does not", async () => {
    seed("end");
    cite("end", "end_date");
    seed("sup");
    cite("sup", "start_date", "superseded");
    seed("att");
    cite("att", "estimated_attendance");
    goLive();
    const r = await runUncitedConfirmedSweep(db, NOW);
    expect(r.downgraded.sort()).toEqual(["att", "sup"]);
    expect(confirmed("end")).toBe(true);
  });

  it("covers TENTATIVE and a running event; skips over, merged, PENDING and unconfirmed rows", async () => {
    seed("tent", { status: "TENTATIVE" });
    seed("running", {
      startDate: new Date("2026-12-31T12:00:00Z"),
      endDate: new Date("2027-01-02T12:00:00Z"),
    });
    seed("over", {
      startDate: new Date("2026-12-20T12:00:00Z"),
      endDate: new Date("2026-12-21T12:00:00Z"),
    });
    seed("merged", { mergedInto: "tent" });
    seed("pending", { status: "PENDING" });
    seed("unconf", { datesConfirmed: false });
    goLive();
    const r = await runUncitedConfirmedSweep(db, NOW);
    expect(r.downgraded.sort()).toEqual(["running", "tent"]);
  });

  it("is idempotent: a second run changes nothing and still writes its run row", async () => {
    seed("u1");
    goLive();
    await runUncitedConfirmedSweep(db, NOW);
    const second = await runUncitedConfirmedSweep(db, NOW);
    expect(second.downgraded).toEqual([]);
    expect(actions(UNCITED_SWEEP_DOWNGRADE_ACTION)).toHaveLength(1);
    expect(actions(UNCITED_SWEEP_RUN_ACTION)).toHaveLength(2);
  });
});
