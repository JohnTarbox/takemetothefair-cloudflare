/**
 * OPE-1956 item 3 — the public/email submit insert stores `schedule_text`.
 * Real route, real SQLite (the MCP harness's createTestDb); only edges and
 * side-effecting helpers are mocked. Before this test, deleting the
 * `scheduleText:` line from the route's insert left every test green.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { unsafeSlug } from "@takemetothefair/utils";
import { createTestDb, type TestDb } from "../../../../../../mcp-server/__tests__/setup-db";
import { events, promoters } from "@/lib/db/schema";

let db: TestDb;

vi.mock("@/lib/cloudflare", () => ({ getCloudflareEnv: () => ({}), getCloudflareDb: () => db }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/api-auth", () => ({ internalKeyMatches: vi.fn(async () => true) }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, isAuthenticated: false })),
  rateLimitResponse: () => new Response("{}", { status: 429 }),
}));
vi.mock("@/lib/turnstile", () => ({
  verifyTurnstileToken: vi.fn(async () => ({ success: true })),
  getTurnstileErrorMessage: () => "",
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(async () => {}) }));
vi.mock("@/lib/indexnow", () => ({
  pingIndexNow: vi.fn(async () => {}),
  indexNowUrlFor: () => "",
}));
vi.mock("@/lib/completeness", () => ({ recomputeEventCompleteness: vi.fn(async () => {}) }));
vi.mock("@/lib/series/resolve-or-create-series", () => ({
  attachEventToSeries: vi.fn(async () => {}),
}));
vi.mock("@/lib/email/submission-received", () => ({
  sendSubmissionReceivedAck: vi.fn(async () => ({ sent: false, reason: "test" })),
}));
vi.mock("@/lib/url-classification", () => ({
  loadClassifications: vi.fn(async () => new Map()),
  gateUrlForField: (u: string | null) => u,
}));

const { POST } = await import("../route");

beforeEach(() => {
  ({ db } = createTestDb());
  db.insert(promoters)
    .values({ id: "community", companyName: "Community", slug: unsafeSlug("community") })
    .run();
});

async function submit(extra: Record<string, unknown>) {
  const res = await POST(
    new NextRequest("http://localhost/api/suggest-event/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Oak Bluffs Open Market",
        venueCity: "Oak Bluffs",
        venueState: "MA",
        source: "email",
        suggesterEmail: "organizer@example.test",
        ...extra,
      }),
    })
  );
  const body = (await res.json()) as { success?: boolean; event?: { id: string } };
  const id = body.event?.id;
  const row = id ? db.select().from(events).where(eq(events.id, id)).all()[0] : undefined;
  return { status: res.status, body, row };
}

describe("POST /api/suggest-event/submit — OPE-1956 schedule_text", () => {
  it("stores the stated schedule on the inserted event", async () => {
    const r = await submit({ startDate: "2027-06-13", scheduleText: "Sundays 9am–1pm" });
    expect(r.body.success).toBe(true);
    expect(r.row).toBeDefined();
    expect(r.row!.scheduleText).toBe("Sundays 9am–1pm");
  });

  it("a submission without one stores NULL (landmark: the event exists)", async () => {
    const r = await submit({ startDate: "2027-06-13" });
    expect(r.row).toBeDefined();
    expect(r.row!.scheduleText).toBeNull();
  });
});

describe("the submit route hands scheduleText to occurrence routing", () => {
  it("passes it in the maybeRouteToOccurrence call (anchored on call syntax)", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(
      join(process.cwd(), "src/app/api/suggest-event/submit/route.ts"),
      "utf8"
    );
    expect(src).toMatch(
      /await maybeRouteToOccurrence\(db, \{[^}]{0,800}scheduleText: data\.scheduleText/
    );
  });
});
