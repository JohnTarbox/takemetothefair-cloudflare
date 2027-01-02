/**
 * OPE-2054 — the organizer's date citation lands WITH the event write.
 *
 * Both promoter create routes (and the draft update) store `dates_confirmed`
 * dates the organizer entered, and OPE-2024 cites them as `user_submitted`.
 * That citation was best-effort: a failed insert was logged and the event row
 * stayed, confirmed and uncited — exactly the row OPE-2024's uncited sweep
 * downgrades once `uncited_confirmed_sweep_live` is 1. Now the citation
 * statements ride in the same `db.batch` as the event INSERT/UPDATE, so either
 * both land or neither does.
 *
 * Real routes, real SQLite; only the session is stubbed. `db.batch` is shimmed
 * as ONE better-sqlite3 transaction, which is what D1's batch is — the
 * sequential shim other route tests use cannot show a rollback.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { and, eq, is } from "drizzle-orm";
import * as schema from "@/lib/db/schema";
import { events, eventDataCitations } from "@/lib/db/schema";

let raw: Database.Database;
let db: ReturnType<typeof drizzle<typeof schema>>;

function ddlFor(table: Parameters<typeof getTableConfig>[0]): string {
  const cfg = getTableConfig(table);
  const cols = cfg.columns.map((c) => {
    const t = c.getSQLType().toUpperCase();
    const type = t.includes("INT") ? "INTEGER" : t.includes("REAL") ? "REAL" : "TEXT";
    return `  ${c.name} ${type}${c.primary ? " PRIMARY KEY" : ""}`;
  });
  return `CREATE TABLE ${cfg.name} (\n${cols.join(",\n")}\n);`;
}

const SESSION = { user: { id: "u-promo", email: "p@example.com", role: "PROMOTER" } };
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => SESSION) }));
vi.mock("@/lib/api-auth", () => ({
  requireVerifiedSession: vi.fn(async () => ({ ok: true, session: SESSION })),
}));
vi.mock("@/lib/cloudflare", () => ({ getCloudflareDb: () => db, getCloudflareEnv: () => ({}) }));
const logError = vi.fn();
vi.mock("@/lib/logger", () => ({ logError: (...a: unknown[]) => logError(...a) }));
vi.mock("@/lib/completeness", () => ({ recomputeEventCompleteness: vi.fn() }));
vi.mock("@/lib/series/resolve-or-create-series", () => ({ attachEventToSeries: vi.fn() }));

const { POST: saveDraft } = await import("../route");
const { POST: createEvent } = await import("../../route");

async function call(
  handler: unknown,
  path: string,
  body: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await (handler as (r: Request) => Promise<Response>)(
    new Request(`https://x.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const draft = (b: Record<string, unknown>) => call(saveDraft, "/api/promoter/events/draft", b);
const create = (b: Record<string, unknown>) => call(createEvent, "/api/promoter/events", b);

const BASE = {
  venueId: "v1",
  name: "Harvest Fair",
  description: "A fair with a long enough description for validation.",
  startDate: "2027-09-12T12:00:00.000Z",
  endDate: "2027-09-13T12:00:00.000Z",
  categories: ["Fair"],
};

/** Rows the uncited sweep would downgrade: confirmed, with no ACTIVE date citation. */
const confirmedUncited = () =>
  raw
    .prepare(
      `SELECT e.id FROM events e WHERE e.dates_confirmed = 1 AND NOT EXISTS (
         SELECT 1 FROM event_data_citations c WHERE c.event_id = e.id
           AND c.state = 'active' AND c.field_name IN ('start_date','end_date'))`
    )
    .all() as Array<{ id: string }>;
const dateCites = (eventId: string, state?: "active" | "superseded") =>
  db
    .select()
    .from(eventDataCitations)
    .where(
      and(
        eq(eventDataCitations.eventId, eventId),
        ...(state ? [eq(eventDataCitations.state, state)] : [])
      )
    )
    .all()
    .filter((c) => c.fieldName === "start_date" || c.fieldName === "end_date")
    .sort((a, b) => a.fieldName.localeCompare(b.fieldName) || a.state.localeCompare(b.state));

/** Make every citation INSERT fail, the way a D1 error would. */
const breakCitationInserts = () =>
  raw.exec(`CREATE TRIGGER boom BEFORE INSERT ON event_data_citations
            BEGIN SELECT RAISE(ABORT, 'citation insert failed'); END;`);

beforeEach(() => {
  logError.mockReset();
  raw = new Database(":memory:");
  for (const t of Object.values(schema)) {
    if (is(t, SQLiteTable)) raw.exec(ddlFor(t as never));
  }
  raw.exec("CREATE UNIQUE INDEX ux_days ON event_days (event_id, date, vendor_only)");
  db = drizzle(raw, { schema });
  // D1's batch is one implicit transaction: all statements land or none do.
  (db as unknown as { batch: (s: unknown[]) => Promise<unknown[]> }).batch = async (stmts) =>
    raw.transaction(() =>
      stmts.map((st) => {
        const x = st as { run?: () => unknown };
        if (typeof x.run !== "function") throw new Error("batch shim: statement has no run()");
        return x.run();
      })
    )();
  db.insert(schema.promoters)
    .values({ id: "p1", userId: "u-promo", companyName: "Harvest Fair Assoc", slug: "p" } as never)
    .run();
  db.insert(schema.venues)
    .values({
      id: "v1",
      name: "Fairground",
      slug: "fairground",
      city: "Union",
      state: "ME",
    } as never)
    .run();
  // A saved draft whose dates an earlier save cited.
  db.insert(events)
    .values({
      id: "e1",
      venueId: "v1",
      name: "Harvest Fair",
      slug: "harvest-fair",
      promoterId: "p1",
      status: "DRAFT",
      datesConfirmed: true,
      startDate: new Date("2027-09-12T12:00:00Z"),
      endDate: new Date("2027-09-13T12:00:00Z"),
    } as never)
    .run();
  for (const [id, fieldName, value] of [
    ["c-start", "start_date", "2027-09-12"],
    ["c-end", "end_date", "2027-09-13"],
  ]) {
    db.insert(eventDataCitations)
      .values({
        id,
        eventId: "e1",
        fieldName,
        value,
        sourceUrl: "submission://promoter-portal/e1",
        sourceType: "user_submitted",
        state: "active",
      } as never)
      .run();
  }
});

describe("OPE-2054 item 3 — a failed date citation never leaves a confirmed, uncited portal row", () => {
  it("landmark: with citations working, create stores a confirmed row WITH active date citations", async () => {
    const r = await create(BASE);
    expect(r.status).toBeLessThan(300);
    const id = (r.body as { id?: string }).id ?? (r.body as { event?: { id: string } }).event?.id;
    expect(id).toBeTruthy();
    expect(dateCites(id!, "active").map((c) => c.fieldName)).toEqual(["end_date", "start_date"]);
    expect(confirmedUncited()).toEqual([]);
  });

  it("POST /api/promoter/events: the citation insert throws → no event row is left behind", async () => {
    breakCitationInserts();
    const r = await create(BASE);
    expect(r.status).toBe(500);
    expect(confirmedUncited()).toEqual([]);
    expect(
      db
        .select()
        .from(events)
        .all()
        .map((e) => e.id)
    ).toEqual(["e1"]);
  });

  it("draft create: the citation insert throws → no event row is left behind", async () => {
    breakCitationInserts();
    const r = await draft(BASE);
    expect(r.status).toBe(500);
    expect(confirmedUncited()).toEqual([]);
    expect(
      db
        .select()
        .from(events)
        .all()
        .map((e) => e.id)
    ).toEqual(["e1"]);
  });

  it("draft update moving a date: the citation insert throws → the stored date does not move", async () => {
    breakCitationInserts();
    const r = await draft({
      id: "e1",
      name: "Harvest Fair",
      venueId: "v1",
      startDate: "2027-09-19T12:00:00.000Z",
    });
    expect(r.status).toBe(500);
    const [e1] = db.select().from(events).where(eq(events.id, "e1")).all();
    expect(e1.startDate?.toISOString()).toBe("2027-09-12T12:00:00.000Z");
    // …and its citation still names the date that is stored.
    expect(dateCites("e1", "active").find((c) => c.fieldName === "start_date")?.value).toBe(
      "2027-09-12"
    );
  });
});

describe("OPE-2054 item 4 — the draft update cites only the dates it moved (route level)", () => {
  it("moving only the end date supersedes end_date and leaves start_date's citation alone", async () => {
    const r = await draft({
      id: "e1",
      name: "Harvest Fair",
      venueId: "v1",
      endDate: "2027-09-14T12:00:00.000Z",
    });
    expect(r.status).toBeLessThan(300);
    const active = dateCites("e1", "active");
    expect(active.map((c) => [c.fieldName, c.value, c.id])).toEqual([
      ["end_date", "2027-09-14", expect.not.stringMatching(/^c-end$/)],
      ["start_date", "2027-09-12", "c-start"],
    ]);
    expect(dateCites("e1", "superseded").map((c) => c.id)).toEqual(["c-end"]);
  });

  it("re-saving the SAME dates writes no date citation", async () => {
    const r = await draft({
      id: "e1",
      name: "Harvest Fair",
      venueId: "v1",
      startDate: "2027-09-12T12:00:00.000Z",
      endDate: "2027-09-13T12:00:00.000Z",
    });
    expect(r.status).toBeLessThan(300);
    expect(dateCites("e1").map((c) => c.id)).toEqual(["c-end", "c-start"]);
  });
});

describe("OPE-2054 item 5 — clearing a date retires its citation", () => {
  it("a draft save that clears the end date supersedes the old active end_date citation", async () => {
    const r = await draft({ id: "e1", name: "Harvest Fair", venueId: "v1", endDate: null });
    expect(r.status).toBeLessThan(300);
    const [e1] = db.select().from(events).where(eq(events.id, "e1")).all();
    expect(e1.endDate).toBeNull(); // landmark: the save really cleared it
    expect(dateCites("e1", "active").map((c) => c.fieldName)).toEqual(["start_date"]);
    expect(dateCites("e1", "superseded").map((c) => c.id)).toEqual(["c-end"]);
  });
});
