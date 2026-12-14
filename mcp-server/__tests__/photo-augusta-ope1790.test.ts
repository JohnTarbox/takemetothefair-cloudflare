/**
 * OPE-1790 — Augusta, 2026-12-13. Two photos created fake public vendors and
 * two staged proposals hid an exact-name vendor. Pinned on the real (sqlite)
 * schema through `runBoothPipeline`, each beside the legitimate write that
 * must still happen (amendment H: a guard that stages everything is not a fix).
 *
 *  1. A card read that is ONLY a name ("Kuppa Jones LLC" @ 1.0, nothing else)
 *     with "Add as vendor" ticked → stages `card_name_only`, creates nothing.
 *  2. A booth that would CREATE "Tree of Life" at a fair whose roster already
 *     has Rapha Salves and Craftings (Salves, Lotions…) → stages
 *     `booth_new_vendor_roster_lookalike`, creates nothing.
 *  3. A staged booth whose name is exactly an existing vendor's shows it
 *     (`match_basis: "name"`, `matched_vendor_id`).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, type TestDb } from "./setup-db.js";
import { adminActions, eventVendors, events, promoters, users, vendors } from "../src/schema.js";
import {
  BOOTH_PROPOSED_ACTION,
  CARD_APPLIED_ACTION,
  CARD_PROPOSED_ACTION,
  runBoothPipeline,
  type BoothPipelineEnv,
} from "../src/photo/booth-pipeline.js";
import { meaningfulTokens, rosterLookalikes } from "../src/photo/roster-lookalike.js";
import type { Db } from "../src/db.js";

const f = (value: unknown, confidence = 1) => ({ value, confidence });

let db: TestDb;
function seedVendor(id: string, businessName: string, products: string[] = []) {
  db.insert(users)
    .values({ id: `u-${id}`, email: `${id}@example.test`, role: "VENDOR" } as never)
    .run();
  db.insert(vendors)
    .values({
      id,
      userId: `u-${id}`,
      businessName,
      slug: id,
      products: JSON.stringify(products),
    } as never)
    .run();
}
function onRoster(vendorId: string) {
  db.insert(eventVendors)
    .values({ id: `ev-${vendorId}`, eventId: "ev1", vendorId, status: "CONFIRMED" } as never)
    .run();
}
const RAPHA_PRODUCTS = ["Salves", "Lotions", "Lip balms", "Face whips", "Body oils", "Sunscreen"];

beforeEach(() => {
  ({ db } = createTestDb());
  db.insert(promoters).values({ id: "p1", companyName: "P", slug: "p" }).run();
  db.insert(events)
    .values({
      id: "ev1",
      name: "Augusta Last Minute Christmas Fair",
      slug: "augusta",
      promoterId: "p1",
      status: "APPROVED",
    })
    .run();
});

const actions = () => db.select().from(adminActions).all();
const payloadOf = (action: string) =>
  actions()
    .filter((a) => a.action === action)
    .map((a) => JSON.parse(a.payloadJson ?? "{}"));
const vendorNames = () =>
  db
    .select()
    .from(vendors)
    .all()
    .map((v) => v.businessName)
    .sort();

describe("roster lookalike — the word match", () => {
  it("the Augusta pair shares 'lotion' and 'salve'; generic craft words never count", () => {
    const hits = rosterLookalikes(
      { name: "Tree of Life", products: ["Magnesium Lotion", "Salves"] },
      [
        { id: "rapha", businessName: "Rapha Salves and Craftings LLC", products: RAPHA_PRODUCTS },
        { id: "3b", businessName: "3Breeze Prints", products: ["3D Printed Toys"] },
      ]
    );
    expect(hits.map((h) => h.id)).toEqual(["rapha"]);
    expect(hits[0].shared.sort()).toEqual(["lotion", "salve"]);
    expect([...meaningfulTokens(["Handmade Gifts & Crafts", "Unique Home Decor"])]).toEqual([]);
  });

  it("no shared meaningful word → no hit (positive landmark: 2 roster rows examined)", () => {
    const roster = [
      { id: "rapha", businessName: "Rapha Salves and Craftings LLC", products: RAPHA_PRODUCTS },
      { id: "kw", businessName: "Kevin Wood Do It", products: ["wooden cutting boards"] },
    ];
    expect(roster).toHaveLength(2);
    expect(
      rosterLookalikes({ name: "Bluebird Pottery", products: ["mugs", "bowls"] }, roster)
    ).toEqual([]);
  });
});

// ─── Booths ────────────────────────────────────────────────────────────────
const boothEnv = (over: Record<string, unknown>): BoothPipelineEnv => ({
  AI: {
    run: async () => ({
      response: JSON.stringify({
        kind: "booth",
        name: "Tree of Life",
        website: null,
        products: ["Magnesium Lotion", "Salves"],
        confidence: 1,
        rationale: "sign",
        identifiable_minor: false,
        mounted_on: "vendor_table_or_tent",
        ...over,
      }),
    }),
  },
  VENDOR_ASSETS: {
    get: async () => ({ arrayBuffer: async () => new Uint8Array([1]).buffer }),
  } as unknown as R2Bucket,
  PHOTO_VISION_ENABLED: "true",
  PHOTO_AUTOWRITE_ENABLED: "true",
});
const boothPhotos = [{ key: "inbound-attachments/snap-3e49cebf/0.jpg", name: "0.jpg" }];
const runBooth = (over: Record<string, unknown> = {}) =>
  runBoothPipeline(boothEnv(over), db as unknown as Db, "snap-3e49cebf", "ev1", boothPhotos, {
    dryRun: false,
  });

describe("booth — a would-create that looks like a roster vendor stages", () => {
  it("the Tree of Life specimen: Rapha on the roster → staged, nothing created", async () => {
    seedVendor("rapha", "Rapha Salves and Craftings LLC", RAPHA_PRODUCTS);
    onRoster("rapha");
    const res = await runBooth();
    expect(res.autoWritten).toEqual([]);
    expect(vendorNames()).toEqual(["Rapha Salves and Craftings LLC"]);
    const [p] = payloadOf(BOOTH_PROPOSED_ACTION);
    expect(p.stage_kind).toBe("booth_new_vendor_roster_lookalike");
    expect(p.stage_reason).toMatch(/Rapha Salves and Craftings LLC/);
  });

  it("the same booth at a fair with NO lookalike on its roster still auto-writes", async () => {
    seedVendor("kw", "Kevin Wood Do It", ["wooden cutting boards"]);
    onRoster("kw");
    const res = await runBooth();
    expect(res.autoWritten.map((w) => w.businessName)).toEqual(["Tree of Life"]);
  });

  it("a lookalike that is NOT on this fair's roster does not hold the write", async () => {
    seedVendor("rapha", "Rapha Salves and Craftings LLC", RAPHA_PRODUCTS); // exists, not linked
    const res = await runBooth();
    expect(res.autoWritten.map((w) => w.businessName)).toEqual(["Tree of Life"]);
  });

  it("a staged booth whose name is exactly an existing vendor's shows that vendor", async () => {
    seedVendor("3breeze", "3Breeze Prints", ["3D Printed Toys"]);
    await runBooth({ name: "3Breeze Prints", products: ["Mini 3D Printers"], confidence: 0.9 });
    const [p] = payloadOf(BOOTH_PROPOSED_ACTION);
    expect(p.stage_kind).toBe("booth_below_threshold");
    expect(p.match_basis).toBe("name");
    expect(p.matched_vendor_id).toBe("3breeze");
    expect(p.matched_vendor_name).toBe("3Breeze Prints");
  });

  it("a staged booth with no exact-name vendor reports no match", async () => {
    seedVendor("3breeze", "3Breeze Prints");
    await runBooth({ name: "Kevin Wood Do It", products: ["cutting boards"], confidence: 0.8 });
    const [p] = payloadOf(BOOTH_PROPOSED_ACTION);
    expect(p.matched_vendor_id ?? null).toBeNull();
  });
});

// ─── Cards ─────────────────────────────────────────────────────────────────
const nullCard = {
  contact_name: f(null),
  phone: f(null),
  email: f(null),
  website: f(null),
  social: f([]),
  street: f(null),
  city: f(null),
  state: f(null),
  zip: f(null),
};
const cardEnv = (card: Record<string, unknown>): BoothPipelineEnv => ({
  AI: {
    run: async (_m: string, input: { prompt?: string }) =>
      input?.prompt?.includes("BUSINESS CARD")
        ? { response: { ...nullCard, ...card } }
        : {
            response: {
              kind: "business_card",
              name: "card",
              website: null,
              products: [],
              confidence: 1,
              rationale: "card",
              identifiable_minor: false,
            },
          },
  },
  VENDOR_ASSETS: {
    get: async () => ({
      arrayBuffer: async () => new Uint8Array([1]).buffer,
      httpMetadata: { contentType: "image/jpeg" },
    }),
  } as unknown as R2Bucket,
  PHOTO_VISION_ENABLED: "true",
  PHOTO_AUTOWRITE_ENABLED: "true",
});
const cardPhotos = [{ key: "inbound-attachments/snap-2ea79633/0-card.jpg", name: "0-card.jpg" }];
const runCard = (card: Record<string, unknown>) =>
  runBoothPipeline(cardEnv(card), db as unknown as Db, "snap-2ea79633", "ev1", cardPhotos, {
    cardIntent: { addAsVendor: true, metAtEventId: null },
  });

describe("card — 'Add as vendor' needs more than a name", () => {
  it("the Kuppa Jones specimen (name only @ 1.0) stages card_name_only, creates nothing", async () => {
    await runCard({ business_name: f("Kuppa Jones LLC") });
    expect(vendorNames()).toEqual([]);
    expect(payloadOf(CARD_APPLIED_ACTION)).toEqual([]);
    const [p] = payloadOf(CARD_PROPOSED_ACTION);
    expect(p.stage_kind).toBe("card_name_only");
  });

  it("a legible card with a website still creates (positive landmark)", async () => {
    await runCard({ business_name: f("Alder Brook Soaps"), website: f("alderbrooksoaps.com") });
    expect(vendorNames()).toEqual(["Alder Brook Soaps"]);
    expect(payloadOf(CARD_APPLIED_ACTION)).toHaveLength(1);
  });

  it("a card whose name shares words with a roster vendor stages card_roster_lookalike", async () => {
    seedVendor("ab", "Alder Brook Candles");
    onRoster("ab");
    await runCard({ business_name: f("Alder Brook Soaps"), phone: f("207-555-0123") });
    expect(vendorNames()).toEqual(["Alder Brook Candles"]);
    const [p] = payloadOf(CARD_PROPOSED_ACTION);
    expect(p.stage_kind).toBe("card_roster_lookalike");
    expect(p.stage_reason).toMatch(/Alder Brook Candles/);
  });
});
