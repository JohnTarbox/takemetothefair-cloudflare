/**
 * OPE-1560 — an organizer's edit is staged, and reaches the event only when an
 * admin approves it.
 *
 * Real routes (portal submit, correction link, admin decision, and the admin
 * event PATCH that approval replays through) on real SQLite built from the
 * schema. Only the session and outbound side effects are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { eq, is } from "drizzle-orm";
import { NextRequest } from "next/server";
import * as schema from "@/lib/db/schema";
import { eventDays, eventEditProposals, eventSlugHistory, events } from "@/lib/db/schema";

let db: ReturnType<typeof drizzle<typeof schema>>;
let USER = "u-promo";

function ddlFor(table: Parameters<typeof getTableConfig>[0]): string {
  const cfg = getTableConfig(table);
  const cols = cfg.columns.map((c) => {
    const t = c.getSQLType().toUpperCase();
    const type = t.includes("INT") ? "INTEGER" : t.includes("REAL") ? "REAL" : "TEXT";
    return `  ${c.name} ${type}${c.primary ? " PRIMARY KEY" : ""}`;
  });
  return `CREATE TABLE ${cfg.name} (\n${cols.join(",\n")}\n);`;
}

vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => ({ user: { id: USER } })) }));
vi.mock("@/lib/api-auth", () => ({ requireVerifiedSession: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/api/with-auth", () => ({
  withAuth:
    (_opts: unknown, handler: (ctx: unknown) => Promise<Response>) =>
    async (request: Request, ctx: { params: Promise<unknown> }) =>
      handler({
        request,
        db,
        session: { user: { id: "admin-1", role: "ADMIN" } },
        params: await ctx.params,
      }),
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/cloudflare", () => ({ getCloudflareDb: () => db, getCloudflareEnv: () => ({}) }));
vi.mock("@/lib/indexnow", () => ({ pingIndexNow: vi.fn(), indexNowUrlFor: () => "" }));
vi.mock("@/lib/approval-notification", () => ({ notifyApprovalIfNeeded: vi.fn() }));
vi.mock("@/lib/queues/producers", () => ({ enqueueSyndicationChange: vi.fn() }));
vi.mock("@/lib/content-links-sync", () => ({ repairBlogLinksForSlugChange: vi.fn() }));
vi.mock("@/lib/completeness", () => ({ recomputeEventCompleteness: vi.fn() }));
vi.mock("@/lib/syndication/outbox", () => ({ eventSyndicationStatements: () => [] }));

const portal = await import("@/app/api/promoter/events/[id]/edit/route");
const admin = await import("@/app/api/admin/listing-edits/[id]/route");
const link = await import("@/app/api/submit-event/[token]/route");
const claim = await import("@/app/api/promoter/events/[id]/claim/route");
const { loadPromoterListing } = await import("../index");

async function post(
  handler: unknown,
  params: Record<string, string>,
  body: unknown
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await (handler as (r: Request, c: { params: Promise<unknown> }) => Promise<Response>)(
    new NextRequest("https://x.test/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve(params) }
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const submit = (body: unknown, id = "e1") => post(portal.POST, { id }, body);
const decide = (id: string, body: unknown) => post(admin.POST, { id }, body);
const event = (id = "e1") => db.select().from(events).where(eq(events.id, id)).get()!;
const days = () => db.select().from(eventDays).where(eq(eventDays.eventId, "e1")).all();
const proposals = () => db.select().from(eventEditProposals).all();
const pending = () => proposals().filter((p) => p.decision === "pending");

const TOKEN = "live-token-0123456789abcdef";

beforeEach(() => {
  USER = "u-promo";
  const raw = new Database(":memory:");
  for (const t of Object.values(schema)) {
    if (is(t, SQLiteTable)) raw.exec(ddlFor(t as never));
  }
  db = Object.assign(drizzle(raw, { schema }), {
    batch: async (stmts: Array<PromiseLike<unknown>>) => {
      for (const s of stmts) await s;
    },
  });
  db.insert(schema.promoters)
    .values([
      { id: "p1", userId: "u-promo", companyName: "Mine", slug: "mine" },
      { id: "p2", userId: "u-other", companyName: "Theirs", slug: "theirs" },
    ] as never)
    .run();
  const base = {
    name: "Harvest Fair",
    description: "Pumpkins & cider",
    promoterId: "p1",
    stateCode: "ME",
    startDate: new Date("2027-09-11T12:00:00Z"),
    endDate: new Date("2027-09-12T12:00:00Z"),
  };
  db.insert(events)
    .values([
      { ...base, id: "e1", slug: "harvest-fair", status: "APPROVED" },
      { ...base, id: "e2", slug: "theirs", status: "APPROVED", promoterId: "p2" },
      { ...base, id: "e3", slug: "queued", status: "PENDING" },
      { ...base, id: "e4", slug: "gone", status: "REJECTED", mergedInto: "e1" },
    ] as never)
    .run();
  db.insert(eventDays)
    .values(
      ["2027-09-11", "2027-09-12"].map((date, i) => ({
        id: `d${i}`,
        eventId: "e1",
        date,
        openTime: "09:00",
        closeTime: "16:00",
      })) as never
    )
    .run();
});

const token = (eventId: string) =>
  db
    .insert(schema.submissionCorrectionTokens)
    .values({
      token: TOKEN,
      eventId,
      expiresAt: new Date(Date.now() + 3_600_000),
      createdAt: new Date(),
    } as never)
    .run();

describe("promoter portal", () => {
  it("stages every changed field, and the listing does not move", async () => {
    const before = event();
    const res = await submit({
      name: "Harvest Fair & Market",
      description: "Pumpkins & cider", // untouched: must not appear as a change
      startDate: "2027-09-18",
      endDate: "2027-09-19",
      ticketUrl: "https://harvest.example/",
      eventDays: [{ date: "2027-09-18", openTime: "10:00", closeTime: null }],
    });
    expect(res.status).toBe(200);
    expect(event()).toEqual(before);
    expect(days()).toHaveLength(2);
    expect(pending()).toHaveLength(1);
    expect(Object.keys(JSON.parse(pending()[0].changes)).sort()).toEqual(
      ["endDate", "eventDays", "name", "startDate", "ticketUrl"].sort()
    );
  });

  it("refuses another promoter's event and a merged one", async () => {
    expect((await submit({ name: "Mine now" }, "e2")).status).toBe(404);
    expect((await submit({ name: "Ghost" }, "e4")).status).toBe(404);
    expect(proposals()).toHaveLength(0);
  });

  it("a second submission replaces the first; re-sending the live values withdraws it", async () => {
    await submit({ name: "First idea" });
    const view = await loadPromoterListing(db as never, USER, "e1");
    expect(view!.view.form.name).toBe("First idea"); // the form builds on it
    await submit({ name: "Second idea" });
    expect(pending().map((p) => JSON.parse(p.changes).name)).toEqual(["Second idea"]);
    const res = await submit({ name: "Harvest Fair" });
    expect(res.body.outcome).toBe("withdrawn");
    expect(pending()).toHaveLength(0);
  });

  it("refuses hours outside the event's dates", async () => {
    const res = await submit({ eventDays: [{ date: "2027-10-01" }] });
    expect(res.status).toBe(400);
    expect(proposals()).toHaveLength(0);
  });
});

describe("admin decision", () => {
  it("approve applies every staged field through the admin edit route", async () => {
    await submit({
      name: "Harvest Market",
      startDate: "2027-09-18",
      endDate: "2027-09-19",
      ticketUrl: "https://harvest.example/",
      eventDays: [{ date: "2027-09-18", openTime: "10:00", closeTime: "15:00" }],
    });
    const id = pending()[0].id;
    const res = await decide(id, { action: "approve", note: "Thanks" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(event()).toMatchObject({
      name: "Harvest Market",
      status: "APPROVED",
      ticketUrl: "https://harvest.example/",
      startDate: new Date("2027-09-18T12:00:00Z"),
      endDate: new Date("2027-09-19T12:00:00Z"),
    });
    expect(days().map((d) => [d.date, d.openTime])).toEqual([["2027-09-18", "10:00"]]);
    // Proof it went through the admin route: the old URL redirects.
    expect(db.select().from(eventSlugHistory).all()).toHaveLength(1);
    expect(proposals()[0]).toMatchObject({ decision: "approved", reviewedBy: "admin-1" });
    expect((await decide(id, { action: "approve" })).status).toBe(409);
  });

  it("reject changes nothing on the listing", async () => {
    await submit({ name: "Nope" });
    const before = event();
    expect((await decide(pending()[0].id, { action: "reject" })).status).toBe(200);
    expect(event()).toEqual(before);
    expect(proposals()[0].decision).toBe("rejected");
  });

  it("a refused event edit leaves the proposal pending", async () => {
    await submit({ startDate: "2027-09-12" });
    db.update(events)
      .set({ endDate: new Date("2027-09-11T12:00:00Z") })
      .where(eq(events.id, "e1"))
      .run();
    expect((await decide(pending()[0].id, { action: "approve" })).status).toBe(409);
    expect(pending()).toHaveLength(1);
  });
});

describe("correction link", () => {
  it("a PUBLIC listing is staged, not written; hours for the old dates are dropped visibly", async () => {
    token("e1");
    const before = event();
    const res = await post(
      link.POST,
      { token: TOKEN },
      {
        name: "Harvest Fair",
        startDate: "2027-09-18",
        endDate: "2027-09-19",
        stateCode: "ME",
      }
    );
    expect(res.body).toMatchObject({ success: true, staged: true });
    expect(event()).toEqual(before);
    expect(JSON.parse(pending()[0].changes)).toEqual({
      startDate: "2027-09-18",
      endDate: "2027-09-19",
      eventDays: [],
    });
  });

  it("an event still in review is corrected in place, anchored at noon UTC", async () => {
    token("e3");
    await post(link.POST, { token: TOKEN }, { startDate: "2027-09-10", endDate: "" });
    expect(event("e3").startDate).toEqual(new Date("2027-09-10T12:00:00Z"));
    expect(event("e3").endDate).toEqual(new Date("2027-09-12T12:00:00Z"));
    expect(proposals()).toHaveLength(0);
  });
});

describe("claiming a submitted event", () => {
  const COMMUNITY = "system-community-suggestions";
  const post1 = (id = "c1") => post(claim.POST, { id }, {});

  beforeEach(() => {
    db.insert(schema.users)
      .values([
        { id: "u-promo", email: "Fair@Example.com", emailVerified: new Date() },
        { id: "u-other", email: "other@example.com", emailVerified: new Date() },
        { id: "u-unverified", email: "fair@example.com" },
      ] as never)
      .run();
    db.insert(schema.promoters)
      .values([
        { id: COMMUNITY, userId: "sys", companyName: "Community Suggestions", slug: "cs" },
        { id: "p3", userId: "u-unverified", companyName: "Squatter", slug: "squatter" },
      ] as never)
      .run();
    db.insert(schema.eventSeries)
      .values({ id: "s1", name: "Sub", canonicalSlug: "sub", promoterId: COMMUNITY } as never)
      .run();
    db.insert(events)
      .values({
        id: "c1",
        name: "Submitted Fair",
        slug: "submitted",
        status: "PENDING",
        promoterId: COMMUNITY,
        suggesterEmail: "fair@example.com",
        seriesId: "s1",
      } as never)
      .run();
  });

  it("moves the event and its series off the placeholder, only once approved", async () => {
    expect((await post1()).status).toBe(200);
    expect((await post1()).status).toBe(200); // a second click does not queue a second claim
    expect(pending()).toHaveLength(1);
    expect(event("c1").promoterId).toBe(COMMUNITY);

    const res = await decide(pending()[0].id, { action: "approve" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(event("c1").promoterId).toBe("p1");
    expect(db.select().from(schema.eventSeries).get()!.promoterId).toBe("p1");
    expect((await submit({ name: "Now editable" }, "c1")).status).toBe(200);
  });

  it("refuses anyone else, including the same address unverified", async () => {
    for (const id of ["u-other", "u-unverified"]) {
      USER = id;
      expect((await post1()).status).toBe(404);
    }
    USER = "u-promo";
    expect((await post1("e2")).status).toBe(404); // an event that has an organizer
    expect(proposals()).toHaveLength(0);
  });

  it("cannot take an event that gained an organizer while the claim waited", async () => {
    await post1();
    db.update(events).set({ promoterId: "p2" }).where(eq(events.id, "c1")).run();
    expect((await decide(pending()[0].id, { action: "approve" })).status).toBe(409);
    expect(event("c1").promoterId).toBe("p2");
  });
});
