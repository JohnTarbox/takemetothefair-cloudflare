/**
 * OPE-1807 — the four MCP/shared writers that change an event_vendors status
 * must stamp `updated_at`. The app's promoter-stats.ts reads
 * `updated_at - created_at` as the promoter's decision time and drops rows
 * where the two match, so an unstamped decision never reaches that stat.
 *
 * Both directions are pinned: a status change stamps; any OTHER edit does not
 * (a booth number added months later is not a months-long decision).
 * Through the real tools against SQLite.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { CapturingMcpServer, createTestDb, mockIndexNowFetch, type TestDb } from "./setup-db.js";
import { registerAdminTools } from "../src/tools/admin.js";
import { registerPromoterTools } from "../src/tools/promoter.js";
import { registerVendorTools } from "../src/tools/vendor.js";

type Result = { content: Array<{ text: string }>; isError?: boolean };

const ENV = { MAIN_APP_URL: "https://meetmeatthefair.com", INTERNAL_API_KEY: "k" };
/** Long past, so a stamp is unmistakable. */
const OLD = 1_700_000_000;

let db: TestDb;
let raw: Database.Database;
let mock: ReturnType<typeof mockIndexNowFetch>;

const row = () =>
  raw
    .prepare("SELECT status, updated_at u, created_at c FROM event_vendors WHERE id='ev1'")
    .get() as {
    status: string;
    u: number;
    c: number;
  };

function adminServer() {
  const s = new CapturingMcpServer();
  registerAdminTools(s as never, db, { userId: "u-admin", role: "ADMIN" } as never, ENV as never);
  return s;
}

function promoterServer() {
  const s = new CapturingMcpServer();
  registerPromoterTools(s as never, db, { userId: "u-p", role: "PROMOTER", promoterId: "p1" });
  return s;
}

function vendorServer() {
  const s = new CapturingMcpServer();
  registerVendorTools(
    s as never,
    db,
    { userId: "u-v1", role: "VENDOR", vendorId: "v1" } as never,
    ENV as never
  );
  return s;
}

beforeEach(() => {
  ({ db, raw } = createTestDb());
  mock = mockIndexNowFetch();
  raw.exec(`
    INSERT INTO users (id, email, role) VALUES ('u-v1', 'v1@test', 'VENDOR');
    INSERT INTO promoters (id, company_name, slug) VALUES ('p1', 'Owner', 'owner');
    INSERT INTO events (id, name, slug, promoter_id, status)
      VALUES ('e1', 'Fair', 'fair', 'p1', 'APPROVED');
    INSERT INTO vendors (id, user_id, business_name, slug)
      VALUES ('v1', 'u-v1', 'Anchor Marine', 'anchor-marine');
    INSERT INTO event_vendors (id, event_id, vendor_id, status, created_at, updated_at)
      VALUES ('ev1', 'e1', 'v1', 'APPLIED', ${OLD}, ${OLD});
  `);
});

afterEach(() => mock.restore());

type Case = [string, () => CapturingMcpServer, string, Record<string, unknown>, string];

const STATUS_CHANGES: Case[] = [
  [
    "admin update_vendor_status",
    adminServer,
    "update_vendor_status",
    { event_id: "e1", vendor_id: "v1", status: "APPROVED" },
    "APPROVED",
  ],
  [
    "promoter update_application_status",
    promoterServer,
    "update_application_status",
    { event_slug: "fair", vendor_id: "v1", status: "APPROVED" },
    "APPROVED",
  ],
  [
    "vendor withdraw_application",
    vendorServer,
    "withdraw_application",
    { event_slug: "fair" },
    "WITHDRAWN",
  ],
  [
    "create_or_link_vendor on an existing link",
    adminServer,
    "create_or_link_vendor",
    { event_id: "e1", business_name: "Anchor Marine", status: "CONFIRMED" },
    "CONFIRMED",
  ],
];

const OTHER_EDITS: Array<[string, () => CapturingMcpServer, string, Record<string, unknown>]> = [
  [
    "admin payment_status",
    adminServer,
    "update_vendor_status",
    { event_id: "e1", vendor_id: "v1", payment_status: "PAID" },
  ],
  [
    "promoter payment_status",
    promoterServer,
    "update_application_status",
    { event_slug: "fair", vendor_id: "v1", payment_status: "PAID" },
  ],
  [
    "create_or_link_vendor booth_info, same status",
    adminServer,
    "create_or_link_vendor",
    { event_id: "e1", business_name: "Anchor Marine", status: "APPLIED", booth_info: "B12" },
  ],
];

describe("OPE-1807 — a status change stamps event_vendors.updated_at", () => {
  it.each(STATUS_CHANGES)("%s", async (_label, server, tool, args, expected) => {
    const before = Math.floor(Date.now() / 1000);
    const r = (await server().invoke(tool, args)) as Result;
    expect(r.isError, r.content[0]?.text).toBeFalsy();
    const after = row();
    expect(after.status).toBe(expected); // landmark: the write really happened
    expect(after.u).toBeGreaterThanOrEqual(before);
    expect(after.c).toBe(OLD);
  });
});

describe("OPE-1807 — an edit that is not a decision leaves updated_at alone", () => {
  it.each(OTHER_EDITS)("%s", async (_label, server, tool, args) => {
    const r = (await server().invoke(tool, args)) as Result;
    expect(r.isError, r.content[0]?.text).toBeFalsy();
    const edited = raw
      .prepare("SELECT payment_status p, booth_info b FROM event_vendors WHERE id='ev1'")
      .get() as { p: string; b: string | null };
    expect(edited.p === "PAID" || edited.b === "B12").toBe(true); // landmark
    expect(row()).toEqual({ status: "APPLIED", u: OLD, c: OLD });
  });
});
