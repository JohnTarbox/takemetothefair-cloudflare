/**
 * OPE-1805 — TENTATIVE event↔vendor links: "listed by the organizer, not yet
 * confirmed for this year".
 *
 * The contract has two halves, and a test of only one would pass vacuously:
 *   - SHOWN: the roster surfaces (the event's all-vendors API and the vendor's
 *     events loader) return tentative links, flagged, after confirmed ones.
 *   - NOT ASSERTED: the confirmed boundary (`isPubliclyVisibleVendorLink`, which
 *     feeds counts, facets and exports) and schema.org never treat a tentative
 *     link as confirmed.
 *
 * Real SQLite (better-sqlite3) behind the handlers, the same harness as the
 * OPE-1396 public-API test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { and, eq } from "drizzle-orm";
import * as schema from "@/lib/db/schema";
import {
  PUBLIC_DISPLAY_VENDOR_STATUSES,
  PUBLIC_VENDOR_STATUSES,
  VENDOR_STATUS_TRANSITIONS,
  EVENT_VENDOR_STATUS_VALUES,
} from "@/lib/constants";

let raw: InstanceType<typeof Database>;
let db: unknown;

vi.mock("@/lib/cloudflare", () => ({ getCloudflareDb: () => db }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));

function ddlFor(table: Parameters<typeof getTableConfig>[0]): string {
  const cfg = getTableConfig(table);
  const cols = cfg.columns.map((c) => {
    const type = c.getSQLType().toUpperCase().includes("INT") ? "INTEGER" : "TEXT";
    return `  ${c.name} ${type}${c.primary ? " PRIMARY KEY" : ""}`;
  });
  return `CREATE TABLE ${cfg.name} (\n${cols.join(",\n")}\n);`;
}

const FUTURE = Math.floor(Date.now() / 1000) + 30 * 86_400;

function addVendor(id: string, name: string) {
  raw
    .prepare(
      `INSERT INTO vendors (id, user_id, business_name, slug, role, display_override_permitted)
       VALUES (?, ?, ?, ?, 'INDEPENDENT', 0)`
    )
    .run(id, `u-${id}`, name, id);
}

function link(vendorId: string, status: string, publicVisible = 1) {
  raw
    .prepare(
      `INSERT INTO event_vendors (id, event_id, vendor_id, status, payment_status, public_visible)
       VALUES (?, 'e1', ?, ?, 'NOT_REQUIRED', ?)`
    )
    .run(`ev-${vendorId}`, vendorId, status, publicVisible);
}

beforeEach(() => {
  raw = new Database(":memory:");
  for (const t of [schema.vendors, schema.events, schema.eventVendors, schema.venues]) {
    raw.exec(ddlFor(t));
  }
  db = drizzle(raw, { schema });

  raw
    .prepare(
      `INSERT INTO venues (id, name, slug, city, state, status) VALUES ('v1', 'Expo', 'expo', 'Portland', 'ME', 'ACTIVE')`
    )
    .run();
  raw
    .prepare(
      `INSERT INTO events (id, name, slug, status, lifecycle_status, venue_id, start_date, end_date)
       VALUES ('e1', 'Boat Show', 'boat-show', 'APPROVED', 'SCHEDULED', 'v1', ?, ?)`
    )
    .run(FUTURE, FUTURE);

  // Names chosen so plain alphabetical order would interleave the two groups:
  // "Anchor" (tentative) sorts before "Bilge" (confirmed).
  addVendor("anchor-marine", "Anchor Marine");
  addVendor("bilge-pumps", "Bilge Pumps");
  addVendor("cleat-co", "Cleat Co");
  addVendor("dock-works", "Dock Works");
  addVendor("hidden-hull", "Hidden Hull");
  link("anchor-marine", "TENTATIVE");
  link("bilge-pumps", "CONFIRMED");
  link("cleat-co", "INTERESTED"); // still hidden
  link("dock-works", "REJECTED"); // still hidden
  link("hidden-hull", "TENTATIVE", 0); // vendor asked to be hidden — stays hidden
});

describe("OPE-1805 — constants", () => {
  it("TENTATIVE is a status value, displayed publicly, but NOT a confirmed status", () => {
    expect(EVENT_VENDOR_STATUS_VALUES).toContain("TENTATIVE");
    expect(PUBLIC_DISPLAY_VENDOR_STATUSES).toContain("TENTATIVE");
    expect(PUBLIC_VENDOR_STATUSES as readonly string[]).not.toContain("TENTATIVE");
    // Landmark: the display list is a superset of the confirmed list.
    for (const s of PUBLIC_VENDOR_STATUSES) expect(PUBLIC_DISPLAY_VENDOR_STATUSES).toContain(s);
  });
});

describe("OPE-1805 — transitions", () => {
  const allowed: Array<[string, string]> = [
    ["INTERESTED", "TENTATIVE"],
    ["INVITED", "TENTATIVE"],
    ["TENTATIVE", "CONFIRMED"],
    ["TENTATIVE", "APPROVED"],
    ["TENTATIVE", "WITHDRAWN"],
    ["TENTATIVE", "CANCELLED"],
  ];
  const refused: Array<[string, string]> = [
    ["TENTATIVE", "APPLIED"],
    ["TENTATIVE", "REJECTED"],
    ["APPLIED", "TENTATIVE"],
    ["CONFIRMED", "TENTATIVE"],
    ["REJECTED", "TENTATIVE"],
  ];

  it.each(allowed)("%s → %s is allowed (shared state machine + app copy)", async (from, to) => {
    const { isValidTransition } = await import("@/lib/vendor-status");
    expect(VENDOR_STATUS_TRANSITIONS[from as never]).toContain(to);
    expect(isValidTransition(from, to)).toBe(true);
  });

  it.each(refused)("%s → %s is refused", async (from, to) => {
    const { isValidTransition } = await import("@/lib/vendor-status");
    expect(VENDOR_STATUS_TRANSITIONS[from as never]).not.toContain(to);
    expect(isValidTransition(from, to)).toBe(false);
  });

  it("the app's VALID_TRANSITIONS matches the shared machine for every status", async () => {
    const { VALID_TRANSITIONS } = await import("@/lib/vendor-status");
    for (const s of EVENT_VENDOR_STATUS_VALUES) {
      expect([...VALID_TRANSITIONS[s]].sort()).toEqual([...VENDOR_STATUS_TRANSITIONS[s]].sort());
    }
  });
});

describe("OPE-1805 — the confirmed boundary does not count tentative links", () => {
  it("isPubliclyVisibleVendorLink returns only the confirmed link", async () => {
    const { isPubliclyVisibleVendorLink, isPublicDisplayVendorLink } =
      await import("@/lib/vendor-status");
    const d = db as ReturnType<typeof drizzle<typeof schema>>;
    const ids = async (pred: ReturnType<typeof isPubliclyVisibleVendorLink>) =>
      (
        await d
          .select({ v: schema.eventVendors.vendorId })
          .from(schema.eventVendors)
          .where(and(eq(schema.eventVendors.eventId, "e1"), pred))
      )
        .map((r) => r.v)
        .sort();

    expect(await ids(isPubliclyVisibleVendorLink())).toEqual(["bilge-pumps"]);
    // …and the roster boundary adds exactly the visible tentative link.
    expect(await ids(isPublicDisplayVendorLink())).toEqual(["anchor-marine", "bilge-pumps"]);
  });
});

describe("OPE-1805 — roster surfaces show tentative links, flagged and last", () => {
  it("/api/events/<slug>/vendors: confirmed first, then tentative (flagged)", async () => {
    const { GET } = await import("@/app/api/events/[slug]/vendors/route");
    const res = await GET(new Request("https://x.test/api/events/boat-show/vendors"), {
      params: Promise.resolve({ slug: "boat-show" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      vendors: Array<{ slug: string; tentative: boolean }>;
    };
    expect(body.vendors.map((v) => [v.slug, v.tentative])).toEqual([
      ["bilge-pumps", false],
      ["anchor-marine", true],
    ]);
  });

  it("the vendor events loader flags the tentative event", async () => {
    const { getVendorEventsData } = await import("@/lib/vendors/vendor-events");
    const tentative = await getVendorEventsData(db as never, "anchor-marine");
    expect(tentative?.events.map((e) => [e.slug, e.tentative])).toEqual([["boat-show", true]]);
    const confirmed = await getVendorEventsData(db as never, "bilge-pumps");
    expect(confirmed?.events.map((e) => [e.slug, e.tentative])).toEqual([["boat-show", false]]);
    // Hidden statuses stay hidden.
    const interested = await getVendorEventsData(db as never, "cleat-co");
    expect(interested?.events).toEqual([]);
  });
});

describe("OPE-1805 — structured data never asserts a tentative exhibitor", () => {
  const read = (p: string) => readFileSync(resolve(__dirname, "../../../..", p), "utf8");

  it("the event page feeds JSON-LD and the confirmed count from the confirmed subset", () => {
    const src = read("src/app/events/[slug]/page.tsx");
    expect(src).toMatch(/confirmedEventVendors = event\.eventVendors\.filter\(/);
    expect(src).toContain("vendors={dedupeByResolvedSlug(confirmedEventVendors,");
    expect(src).toContain("const confirmedVendorsCount = confirmedEventVendors.length;");
    // The marker is actually rendered on the lineup card.
    expect(src).toMatch(
      /isTentativeVendorLink\(ev\.status\) && \(\s*<Badge variant="info">Tentative<\/Badge>/
    );
  });

  it("both ItemList schemas drop tentative rows", () => {
    expect(read("src/app/events/[slug]/vendors/page.tsx")).toMatch(
      /\.filter\(\(vendor\) => !vendor\.tentative\)/
    );
    expect(read("src/app/vendors/[slug]/events/VendorEventsClient.tsx")).toMatch(
      /\.filter\(\(event\) => !event\.tentative\)/
    );
  });
});
