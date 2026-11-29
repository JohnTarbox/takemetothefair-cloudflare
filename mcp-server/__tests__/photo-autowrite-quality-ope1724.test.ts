/**
 * OPE-1724 — Snap auto-write data quality (Christmas in New England, Augusta,
 * 2026-11-28). Three of the five defects are pinned here:
 *
 *   item 2 — a card's "City, ST" landed whole in `city` with `state` null;
 *   item 3 — banner slogans / truncated fragments were written as `products`;
 *   item 5 — a booth reading RBAGreaterMaine.com auto-linked the NATIONAL row.
 *
 * Items 1 (contact fields never auto-write — Ruling (a)) and 4 (card→booth
 * pairing match) are not in this file; see the ticket.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./setup-db.js";
import { eventVendors, events, promoters, users, vendors } from "../src/schema.js";
import { createOrLinkVendor, type VendorLinkDb } from "@takemetothefair/vendor-linking";
import { autoWriteBooths } from "../src/photo/auto-write.js";
import { matchedNationalVendor } from "../src/photo/booth-pipeline.js";
import {
  normalizeCardLocation,
  planCardFields,
  type CardReading,
  type VendorCardSnapshot,
} from "../src/photo/business-card.js";
import type { Db } from "../src/db.js";
import type { BoothIdentification } from "../src/photo/vision.js";

// CARD_FIELD_CONFIDENCE is 1.0 (business-card.ts:56): only a fully-confident read writes.
const f = (value: string, confidence = 1) => ({ value, confidence });
const EMPTY: VendorCardSnapshot = {
  website: null,
  socialLinks: null,
  address: null,
  city: null,
  state: null,
  zip: null,
  contactEmail: null,
  contactPhone: null,
  contactName: null,
};
const planOf = (card: Partial<CardReading>, vendor: Partial<VendorCardSnapshot> = {}) =>
  Object.fromEntries(
    planCardFields(card as CardReading, { ...EMPTY, ...vendor }, { autoWrite: true }).map((p) => [
      p.column,
      { value: p.value, action: p.action },
    ])
  );

describe("item 2 — card location is split before it reaches a vendor row", () => {
  it("the Zay Wood specimen: city 'Wilton, ME', state null → city Wilton, state ME, both written", () => {
    const plan = planOf({ city: f("Wilton, ME") });
    expect(plan.city).toEqual({ value: "Wilton", action: "write" });
    expect(plan.state).toEqual({ value: "ME", action: "write" });
  });

  it("a state the card DID read wins over the one inside city", () => {
    const card = normalizeCardLocation({ city: f("Wilton, ME"), state: f("NH") } as CardReading);
    expect(card.city?.value).toBe("Wilton");
    expect(card.state?.value).toBe("NH");
  });

  it("the Maine Pooch shape: a combined street string gives up city/state/zip", () => {
    const plan = planOf({ street: f("12 Main St, Farmington, ME 04938") });
    expect(plan.address?.value).toBe("12 Main St");
    expect(plan.city?.value).toBe("Farmington");
    expect(plan.state?.value).toBe("ME");
    expect(plan.zip?.value).toBe("04938");
  });

  it("'City, ST' alone in the street slot becomes city + state, no address", () => {
    const plan = planOf({ street: f("Augusta, ME") });
    expect(plan.address).toBeUndefined();
    expect(plan.city?.value).toBe("Augusta");
    expect(plan.state?.value).toBe("ME");
  });

  it("never writes a comma-joined city: an unsplittable one is dropped", () => {
    const plan = planOf({ city: f("Wilton, Franklin County") });
    expect(plan.city).toBeUndefined();
  });

  it("a vendor's existing state is never overwritten by a derived one (conflict, not write)", () => {
    const plan = planOf({ city: f("Wilton, ME") }, { state: "NH" });
    expect(plan.state.action).toBe("conflict");
  });

  it("landmark: a plain city passes through untouched", () => {
    const plan = planOf({ city: f("Wilton"), state: f("ME") });
    expect(plan.city).toEqual({ value: "Wilton", action: "write" });
    expect(plan.state).toEqual({ value: "ME", action: "write" });
  });
});

let db: TestDb;
const deps = {
  actorUserId: null,
  recomputeVendorCompleteness: async () => undefined,
  logEnrichment: async () => undefined,
};
function seedVendor(id: string, businessName: string, website: string | null, extra = {}) {
  db.insert(users)
    .values({ id: `u-${id}`, email: `${id}@example.test`, role: "VENDOR" } as never)
    .run();
  db.insert(vendors)
    .values({ id, userId: `u-${id}`, businessName, slug: id, website, ...extra } as never)
    .run();
}
const booth = (over: Partial<BoothIdentification> = {}): BoothIdentification => ({
  kind: "booth",
  businessName: "ABC Tallow",
  performerName: null,
  signText: null,
  website: null,
  products: ["Maine made small batch organic and all natural", "Double Sided Maze, Wo"],
  confidence: 1,
  rationale: "sign on the table",
  identifiableMinor: false,
  ...over,
});

beforeEach(() => {
  ({ db } = createTestDb());
  db.insert(promoters).values({ id: "p1", companyName: "P", slug: "p" }).run();
  db.insert(events)
    .values({
      id: "ev1",
      name: "Christmas in NE",
      slug: "cine",
      promoterId: "p1",
      status: "APPROVED",
    })
    .run();
});

describe("item 3 — sign text is never written as products", () => {
  it("a created vendor gets no products from the banner", async () => {
    const [o] = await autoWriteBooths({}, db as unknown as Db, "ie1", "ev1", [
      { photoKey: "k1", photoName: "a.jpg", id: booth({ website: "abctallow.com" }) },
    ]);
    expect(o.error).toBeUndefined();
    expect(o.wasCreated).toBe(true);
    const [v] = db
      .select()
      .from(vendors)
      .all()
      .filter((r) => r.id === o.vendorId);
    expect(v.businessName).toBe("ABC Tallow"); // landmark: the write happened
    expect(v.products === null || v.products === "[]").toBe(true);
  });
});

describe("item 5 — the NATIONAL umbrella row is never auto-linked", () => {
  beforeEach(() => {
    seedVendor("sys-vendor-rba-national", "RBA", "https://rba.com", { role: "NATIONAL" });
  });

  it("createOrLinkVendor refuses a NATIONAL match when asked, and writes nothing", async () => {
    const res = await createOrLinkVendor(
      db as unknown as VendorLinkDb,
      { eventId: "ev1", businessName: "RBA", status: "CONFIRMED", refuseNationalMatch: true },
      deps
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("national_row");
    expect(db.select().from(eventVendors).all()).toEqual([]);
  });

  it("control: without the flag the same call links it (the guard is what refuses)", async () => {
    const res = await createOrLinkVendor(
      db as unknown as VendorLinkDb,
      { eventId: "ev1", businessName: "RBA", status: "CONFIRMED" },
      deps
    );
    expect(res.ok && res.vendorId).toBe("sys-vendor-rba-national");
  });

  it("autoWriteBooths: the booth is not linked to the national row", async () => {
    const [o] = await autoWriteBooths({}, db as unknown as Db, "ie1", "ev1", [
      { photoKey: "k1", photoName: "r.jpg", id: booth({ businessName: "RBA", products: [] }) },
    ]);
    expect(o.vendorId).toBeNull();
    expect(o.error).toMatch(/NATIONAL/);
    expect(db.select().from(eventVendors).all()).toEqual([]);
  });

  it("a regional affiliate that owns the sign's domain is linked instead", async () => {
    seedVendor("4195736d", "RBA of Greater Maine", "https://rbagreatermaine.com", {
      role: "LOCAL_OFFICE",
    });
    const [o] = await autoWriteBooths({}, db as unknown as Db, "ie1", "ev1", [
      {
        photoKey: "k1",
        photoName: "r.jpg",
        id: booth({ businessName: "RBA", website: "RBAGreaterMaine.com", products: [] }),
      },
    ]);
    expect(o.vendorId).toBe("4195736d");
    expect(o.matchBasis).toBe("domain");
  });

  it("matchedNationalVendor: names the national row on a name match, null for an affiliate", async () => {
    expect(
      await matchedNationalVendor(db as unknown as Db, { businessName: "RBA" }, undefined)
    ).toBe("RBA");
    seedVendor("4195736d", "RBA of Greater Maine", "https://rbagreatermaine.com", {
      role: "LOCAL_OFFICE",
    });
    expect(
      await matchedNationalVendor(
        db as unknown as Db,
        { businessName: "RBA" },
        {
          kind: "one",
          vendorId: "4195736d",
        }
      )
    ).toBeNull();
  });
});
