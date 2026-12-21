/**
 * OPE-1884 — the URL import's "create a new venue" option does not create one
 * outside New England or from a bare town name. The event saves venue-less and
 * PENDING, and the response says why. Same harness as the OPE-1206 test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { unsafeSlug } from "@takemetothefair/utils";
import { createTestDb, type TestDb } from "../../../../../../mcp-server/__tests__/setup-db";
import { events, promoters, venues } from "@/lib/db/schema";

let db: TestDb;

vi.mock("@/lib/api/with-auth", () => ({
  withAuth:
    (
      _opts: unknown,
      handler: (c: { request: NextRequest; db: unknown; session: unknown }) => unknown
    ) =>
    (request: NextRequest) =>
      handler({ request, db, session: { user: { id: "admin-1", role: "ADMIN" } } }),
}));
vi.mock("@/lib/cloudflare", () => ({ getCloudflareEnv: () => ({}), getCloudflareDb: () => db }));
vi.mock("@/lib/audit/record-mutation", () => ({ recordMutation: vi.fn(async () => {}) }));
vi.mock("@/lib/series/resolve-or-create-series", () => ({
  attachEventToSeries: vi.fn(async () => {}),
}));
vi.mock("@/lib/completeness", () => ({ recomputeEventCompleteness: vi.fn(async () => {}) }));
vi.mock("@/lib/enrichment-log", () => ({ logEnrichment: vi.fn(async () => {}) }));
vi.mock("@/lib/indexnow", () => ({
  pingIndexNow: vi.fn(async () => {}),
  indexNowUrlFor: () => "",
}));
vi.mock("@/lib/venues/geocode-one", () => ({ geocodeNewVenue: vi.fn(async () => {}) }));
vi.mock("@/lib/url-classification", () => ({
  loadClassifications: vi.fn(async () => new Map()),
  gateUrlForField: (u: string | null) => u,
}));
vi.mock("@/lib/duplicates/venue-date-collision", () => ({
  detectPossibleDuplicate: vi.fn(async () => null),
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(async () => {}) }));
vi.mock("@/lib/events/insert-helpers", async (orig) => ({
  ...(await orig<typeof import("@/lib/events/insert-helpers")>()),
  insertEventDaysBatched: vi.fn(async () => {}),
}));

const { POST } = await import("../route");

beforeEach(() => {
  ({ db } = createTestDb());
  db.insert(promoters)
    .values({ id: "p1", companyName: "Some Promoter", slug: unsafeSlug("some-promoter") })
    .run();
});

async function importWithNewVenue(
  label: string,
  venue: { name: string; address?: string; city: string; state: string }
) {
  const res = await POST(
    new NextRequest("http://localhost/api/admin/import-url", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event: {
          name: `Show ${label}`,
          startDate: "2027-03-13",
          endDate: "2027-03-14",
          venueName: venue.name,
          venueCity: venue.city,
          venueState: venue.state,
        },
        venueOption: { type: "new", ...venue },
        promoterId: "p1",
        sourceUrl: `https://example.org/${label}`,
      }),
    }) as never,
    {} as never
  );
  const body = (await res.json()) as { success: boolean; event?: { id: string }; warning?: string };
  const row = body.event
    ? db.select().from(events).where(eq(events.id, body.event.id)).all()[0]
    : undefined;
  return { body, row, venueRows: db.select().from(venues).all() };
}

describe("POST /api/admin/import-url — OPE-1884", () => {
  it("does not create a venue in NY; event venue-less, PENDING, warned", async () => {
    const r = await importWithNewVenue("ny", {
      name: "National Museum of Mathematics",
      address: "225 Fifth Ave",
      city: "New York",
      state: "NY",
    });
    expect(r.body.success).toBe(true);
    expect(r.venueRows).toHaveLength(0);
    expect(r.row?.venueId).toBeNull();
    expect(r.row?.status).toBe("PENDING");
    expect(r.body.warning).toContain("state-outside-new-england");
  });

  it("does not create a venue whose address is only the town", async () => {
    const r = await importWithNewVenue("nbpt", {
      name: "Newburyport",
      address: "Newburyport, MA, USA",
      city: "Newburyport",
      state: "MA",
    });
    expect(r.venueRows).toHaveLength(0);
    expect(r.row?.venueId).toBeNull();
    expect(r.body.warning).toContain("town-name");
  });

  it("still creates Downtown Mystic (control)", async () => {
    const r = await importWithNewVenue("mystic", {
      name: "Downtown Mystic",
      city: "Mystic",
      state: "CT",
    });
    expect(r.venueRows).toHaveLength(1);
    expect(r.row?.venueId).toBe(r.venueRows[0].id);
    expect(r.body.warning).toBeUndefined();
  });
});
