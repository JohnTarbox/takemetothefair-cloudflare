/**
 * OPE-1744 — a re-run that restages UNCHANGED proposals adds 0 to inflow.
 *
 * `queue_drain_snapshots` counts `created_at` within the window as inflow
 * (src/lib/analytics-overview/queue-drain.ts `timestampQueueFlow`). Every
 * dispatcher deletes and re-inserts its pending candidates, and used to stamp
 * them `now`, so prod vendor_enrichment read inflow 155–285/day while depth
 * moved by single digits.
 *
 * Each test runs the REAL dispatcher (dry run: stage only), backdates the
 * staged rows by 3 days, re-runs with the same page, and counts rows the 1-day
 * inflow window would see. Positive landmark: a page that changes a value DOES
 * register exactly one new row, so a guard that froze every stamp would fail.
 */
import { describe, it, expect, afterEach } from "vitest";
import { eq, gte } from "drizzle-orm";
import { createTestDb, type TestDb } from "./setup-db.js";
import {
  vendors,
  vendorEnrichmentCandidates,
  promoters,
  promoterEnrichmentCandidates,
  performers,
  performerEnrichmentCandidates,
} from "../src/schema.js";
import { processEnrichmentJob } from "../src/enrichment/dispatch.js";
import { processPromoterEnrichmentJob } from "../src/enrichment/promoter-dispatch.js";
import { processPerformerEnrichmentJob } from "../src/enrichment/performer-dispatch.js";
import { restageCreatedAt } from "../src/enrichment/restage-created-at.js";

const ENV = {
  CLOUDFLARE_ACCOUNT_ID: "t",
  MAIN_APP_URL: "https://x",
  INTERNAL_API_KEY: "k",
} as never;
const DAY_MS = 86_400_000;

function page(type: string, email: string) {
  return `<script type="application/ld+json">${JSON.stringify({
    "@type": type,
    telephone: "(207) 265-4318",
    email,
    address: { addressLocality: "Bangor", addressRegion: "ME" },
  })}</script>`;
}

let html = "";
let restore: (() => void) | null = null;
function serve(host: string) {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes(host)) {
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    }
    if (url.includes("indexnow") || url.includes("bing")) return new Response("", { status: 200 });
    return orig(input, init);
  }) as typeof fetch;
  restore = () => (globalThis.fetch = orig);
}
afterEach(() => {
  restore?.();
  restore = null;
});

type Table =
  | typeof vendorEnrichmentCandidates
  | typeof promoterEnrichmentCandidates
  | typeof performerEnrichmentCandidates;

/** What timestampQueueFlow's inflow_1d would count for this table. */
async function inflow1d(db: TestDb, table: Table): Promise<number> {
  const rows = await db
    .select()
    .from(table)
    .where(gte(table.createdAt, new Date(Date.now() - DAY_MS)));
  return rows.length;
}

async function backdatePending(db: TestDb, table: Table) {
  await db
    .update(table)
    .set({ createdAt: new Date(Date.now() - 3 * DAY_MS) })
    .where(eq(table.decision, "pending"));
}

async function pendingCount(db: TestDb, table: Table) {
  return (await db.select().from(table).where(eq(table.decision, "pending"))).length;
}

const LANES: Array<{
  name: string;
  table: Table;
  seed: (db: TestDb) => Promise<void>;
  run: (db: TestDb) => Promise<unknown>;
  type: string;
}> = [
  {
    name: "vendor",
    table: vendorEnrichmentCandidates,
    type: "LocalBusiness",
    seed: async (db) => {
      await db.insert(vendors).values({
        id: "v1",
        userId: "u-v1",
        businessName: "Merge Co",
        slug: "merge-co",
        website: "https://mergeco.com",
        city: "Bangor",
        state: "ME",
      } as never);
    },
    run: (db) => processEnrichmentJob(db, ENV, { vendorId: "v1", jobRunId: "j", dryRun: true }),
  },
  {
    name: "promoter",
    table: promoterEnrichmentCandidates,
    type: "Organization",
    seed: async (db) => {
      await db.insert(promoters).values({
        id: "p1",
        companyName: "Merge Co",
        slug: "merge-co",
        website: "https://mergeco.com",
        enrichmentStatus: "NEEDS_ENRICHMENT",
      } as never);
    },
    run: (db) =>
      processPromoterEnrichmentJob(db, ENV, { promoterId: "p1", jobRunId: "j", dryRun: true }),
  },
  {
    name: "performer",
    table: performerEnrichmentCandidates,
    type: "MusicGroup",
    seed: async (db) => {
      await db.insert(performers).values({
        id: "pf1",
        name: "Merge Co Band",
        slug: "merge-co-band",
        website: "https://mergeco.com",
      } as never);
    },
    run: (db) =>
      processPerformerEnrichmentJob(db, ENV, { performerId: "pf1", jobRunId: "j", dryRun: true }),
  },
];

describe("OPE-1744 — a restage of unchanged proposals is not inflow (real dispatchers)", () => {
  for (const lane of LANES) {
    it(`${lane.name}: re-run with an unchanged page adds 0 to inflow_1d; a changed value adds exactly 1`, async () => {
      const { db } = createTestDb();
      await lane.seed(db);
      serve("mergeco.com");

      html = page(lane.type, "team@mergeco.com");
      await lane.run(db);
      const staged = await pendingCount(db, lane.table);
      expect(staged).toBeGreaterThan(0); // landmark: the run staged something
      expect(await inflow1d(db, lane.table)).toBe(staged); // first sight IS inflow

      await backdatePending(db, lane.table);
      expect(await inflow1d(db, lane.table)).toBe(0);

      await lane.run(db); // same page
      expect(await pendingCount(db, lane.table)).toBe(staged); // restaged, not lost
      expect(await inflow1d(db, lane.table)).toBe(0);

      html = page(lane.type, "new@mergeco.com"); // one value changes
      await lane.run(db);
      expect(await pendingCount(db, lane.table)).toBe(staged);
      expect(await inflow1d(db, lane.table)).toBe(1);
    });
  }
});

describe("restageCreatedAt", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const old = new Date("2026-11-20T00:00:00Z");
  it("keeps the prior stamp for an identical (field, value), else now", () => {
    const at = restageCreatedAt(
      [{ field: "contact_email", value: "a@x.com", createdAt: old }],
      now
    );
    expect(at("contact_email", "a@x.com")).toEqual(old);
    expect(at("contact_email", "b@x.com")).toEqual(now);
    expect(at("contact_phone", "a@x.com")).toEqual(now);
  });
  it("null values match null; the oldest stamp wins on a repeat", () => {
    const older = new Date("2026-11-01T00:00:00Z");
    const at = restageCreatedAt(
      [
        { field: "f", value: null, createdAt: old },
        { field: "f", value: null, createdAt: older },
      ],
      now
    );
    expect(at("f", null)).toEqual(older);
  });
});
