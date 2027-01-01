/**
 * OPE-1705 slice 3 — cards away from a fair, "Add as vendor", "Met them at…".
 *
 * Driven two ways, on the real (sqlite) schema:
 *   - `runBoothPipeline` directly, for the write rules (create / link / stage);
 *   - the photo-intake HANDLER, for the routing: a "No fair" card is never
 *     held as "which fair?", a non-card under "No fair" falls back to the
 *     ordinary path, and a card on the hold path is handled instead of held.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./setup-db.js";

// The handler opens its own drizzle handle from env.DB; hand it the test db.
vi.mock("../src/db.js", () => ({ getDb: (d: unknown) => d }));

import {
  adminActions,
  eventDays,
  eventVendors,
  events,
  venues,
  inboundEmails,
  promoters,
  users,
  vendors,
  vendorEnrichmentCandidates,
} from "../src/schema.js";
import {
  CARD_APPLIED_ACTION,
  CARD_PROPOSED_ACTION,
  runBoothPipeline,
  type BoothPipelineEnv,
} from "../src/photo/booth-pipeline.js";
import {
  describePhotoStorage,
  handle,
  isRoutinePhotoOutcome,
} from "../src/email-handlers/photo-intake.js";
import { buildReply } from "../src/email-reply-builder.js";
import { SNAP_ROUTING_SOURCE, type CaptureMeta } from "../src/photo/snap-intake.js";
import type { Db } from "../src/db.js";

const f = (value: unknown, confidence = 1) => ({ value, confidence });

let db: TestDb;
function seedVendor(id: string, businessName: string, extra: Record<string, unknown> = {}) {
  db.insert(users)
    .values({ id: `u-${id}`, email: `${id}@example.test`, role: "VENDOR" } as never)
    .run();
  db.insert(vendors)
    .values({ id, userId: `u-${id}`, businessName, slug: id, ...extra } as never)
    .run();
}
beforeEach(() => {
  ({ db } = createTestDb());
  db.insert(promoters).values({ id: "p1", companyName: "P", slug: "p" }).run();
  db.insert(events)
    .values({ id: "ev1", name: "CMP Fair", slug: "cmp-fair", promoterId: "p1", status: "APPROVED" })
    .run();
});

const cardReply = (over: Record<string, unknown> = {}) => ({
  response: {
    business_name: f("Alder Brook Soaps"),
    contact_name: f("Jane Doe"),
    phone: f("207-555-0123"),
    email: f("jane@alderbrooksoaps.com"),
    website: f("alderbrooksoaps.com"),
    social: f([]),
    street: f(null),
    city: f("Gray"),
    state: f("ME"),
    zip: f(null),
    ...over,
  },
});
const classify = (kind: "business_card" | "booth") => ({
  response: {
    kind,
    name: kind === "booth" ? "Somebody's Booth" : "Alder Brook Soaps",
    website: null,
    products: [],
    confidence: 1,
    rationale: kind,
    identifiable_minor: false,
  },
});
const env = (
  card: unknown,
  opts: { autoWrite?: string; kind?: "business_card" | "booth" } = {}
): BoothPipelineEnv & { DB: unknown } => ({
  AI: {
    run: async (_m: string, input: { prompt?: string }) =>
      input?.prompt?.includes("BUSINESS CARD") ? card : classify(opts.kind ?? "business_card"),
  },
  VENDOR_ASSETS: {
    get: async () => ({
      arrayBuffer: async () => new Uint8Array([1]).buffer,
      httpMetadata: { contentType: "image/jpeg" },
    }),
  } as unknown as R2Bucket,
  PHOTO_VISION_ENABLED: "true",
  PHOTO_AUTOWRITE_ENABLED: opts.autoWrite ?? "true",
  DB: db,
});
const photos = [{ key: "inbound-attachments/snap-x/0-card.jpg", name: "0-card.jpg" }];
const actions = () => db.select().from(adminActions).all();
const payload = (a: { payloadJson: string | null }) => JSON.parse(a.payloadJson ?? "{}");
const vendorByName = (name: string) =>
  db.select().from(vendors).where(eq(vendors.businessName, name)).all();
const links = () => db.select().from(eventVendors).all();

// ─── The pipeline's write rules ─────────────────────────────────────────────

describe("runBoothPipeline — 'Add as vendor'", () => {
  it("ticked, at a pinned fair, unknown business: the vendor is created AND linked, contacts still staged, no image", async () => {
    const res = await runBoothPipeline(
      env(cardReply()),
      db as unknown as Db,
      "ie1",
      "ev1",
      photos,
      {
        cardIntent: { addAsVendor: true, metAtEventId: null },
      }
    );
    const [v] = vendorByName("Alder Brook Soaps");
    expect(v).toBeDefined();
    expect(v.website).toBe("https://alderbrooksoaps.com");
    expect([v.city, v.state]).toEqual(["Gray", "ME"]); // identity blank-fill, ruling (a)
    expect([v.contactEmail, v.contactPhone, v.contactName]).toEqual([null, null, null]);
    expect(v.logoUrl).toBeNull(); // the card never becomes a hero/logo
    expect(links().map((l) => [l.eventId, l.vendorId, l.status])).toEqual([
      ["ev1", v.id, "CONFIRMED"],
    ]);
    expect(
      db
        .select()
        .from(vendorEnrichmentCandidates)
        .all()
        .map((c) => c.proposedField)
    ).toEqual(["contact_email", "contact_phone", "contact_name"]);
    const a = actions().find((x) => x.action === CARD_APPLIED_ACTION)!;
    expect(payload(a)).toMatchObject({
      vendor_id: v.id,
      match_basis: "created",
      created: true,
      linked_event_id: "ev1",
      add_as_vendor: true,
    });
    expect(res.cards?.applied[0]).toMatchObject({ matchBasis: "created", linkedEventId: "ev1" });
    expect(res.cardsHandled).toBe(1);
  });

  it("unticked (the default): the same card creates NOTHING and is kept privately as card_unmatched", async () => {
    await runBoothPipeline(env(cardReply()), db as unknown as Db, "ie1", "ev1", photos);
    expect(vendorByName("Alder Brook Soaps")).toEqual([]);
    expect(links()).toEqual([]);
    const [a] = actions();
    expect(a.action).toBe(CARD_PROPOSED_ACTION);
    expect(payload(a)).toMatchObject({ stage_kind: "card_unmatched", add_as_vendor: false });
  });

  it("ticked but the name is unreadable: still staged — the box cannot fix a bad reading", async () => {
    await runBoothPipeline(
      env(cardReply({ business_name: f("Alder Brook Soaps", 0.6) })),
      db as unknown as Db,
      "ie1",
      "ev1",
      photos,
      { cardIntent: { addAsVendor: true, metAtEventId: null } }
    );
    expect(vendorByName("Alder Brook Soaps")).toEqual([]);
    expect(payload(actions()[0])).toMatchObject({
      stage_kind: "card_name_unreadable",
      add_as_vendor: true,
    });
  });

  it("ticked but a generic word is the 'name': still staged (OPE-1695)", async () => {
    await runBoothPipeline(
      env(cardReply({ business_name: f("Welcome"), website: f(null), email: f(null) })),
      db as unknown as Db,
      "ie1",
      "ev1",
      photos,
      { cardIntent: { addAsVendor: true, metAtEventId: null } }
    );
    expect(vendorByName("Welcome")).toEqual([]);
    expect(payload(actions()[0]).stage_kind).toBe("card_name_generic");
  });

  it("ticked with auto-write OFF: staged, and the reason says the box was ticked", async () => {
    await runBoothPipeline(
      env(cardReply(), { autoWrite: "false" }),
      db as unknown as Db,
      "ie1",
      "ev1",
      photos,
      { cardIntent: { addAsVendor: true, metAtEventId: null } }
    );
    expect(vendorByName("Alder Brook Soaps")).toEqual([]);
    const p = payload(actions()[0]);
    expect(p.stage_kind).toBe("card_unmatched");
    expect(p.stage_reason).toMatch(/Add as vendor" was ticked/);
  });

  it("ticked, held fair-guess (OPE-1697): staged, nothing created", async () => {
    await runBoothPipeline(env(cardReply()), db as unknown as Db, "ie1", "ev1", photos, {
      cardIntent: { addAsVendor: true, metAtEventId: null },
      holdAutoWriteReason: "two fairs nearby",
    });
    expect(vendorByName("Alder Brook Soaps")).toEqual([]);
  });

  it("a dry run creates nothing and names the vendor a live run would create", async () => {
    const res = await runBoothPipeline(
      env(cardReply()),
      db as unknown as Db,
      "ie1",
      "ev1",
      photos,
      {
        dryRun: true,
        cardIntent: { addAsVendor: true, metAtEventId: null },
      }
    );
    expect(vendorByName("Alder Brook Soaps")).toEqual([]);
    expect(actions()).toEqual([]);
    expect(res.cards?.wouldCreate).toEqual(["Alder Brook Soaps"]);
  });

  it("ticked, but an existing vendor matches: it is filled, never duplicated", async () => {
    seedVendor("v1", "Alder Brook Soaps", { website: "https://alderbrooksoaps.com" });
    await runBoothPipeline(env(cardReply()), db as unknown as Db, "ie1", "ev1", photos, {
      cardIntent: { addAsVendor: true, metAtEventId: null },
    });
    expect(vendorByName("Alder Brook Soaps").map((v) => v.id)).toEqual(["v1"]);
    expect(payload(actions()[0])).toMatchObject({ vendor_id: "v1", match_basis: "domain" });
  });
});

describe("runBoothPipeline — with NO event", () => {
  it("ticked, no event: a standalone vendor, no event link", async () => {
    await runBoothPipeline(env(cardReply()), db as unknown as Db, "ie1", null, photos, {
      cardIntent: { addAsVendor: true, metAtEventId: null },
    });
    const [v] = vendorByName("Alder Brook Soaps");
    expect(v).toBeDefined();
    expect(links()).toEqual([]);
    expect(payload(actions()[0])).toMatchObject({ event_id: null, linked_event_id: null });
    // The placeholder owner is an INGESTION row, like every other create (OPE-292).
    const [u] = db.select().from(users).where(eq(users.id, v.userId)).all();
    expect(u.origin).toBe("ingestion");
  });

  it("'Met them at…' on a MATCHED card links that vendor to the past event", async () => {
    seedVendor("v1", "Alder Brook Soaps", { website: "https://alderbrooksoaps.com" });
    const res = await runBoothPipeline(env(cardReply()), db as unknown as Db, "ie1", null, photos, {
      cardIntent: { addAsVendor: false, metAtEventId: "ev1" },
    });
    expect(links().map((l) => [l.eventId, l.vendorId, l.status])).toEqual([
      ["ev1", "v1", "CONFIRMED"],
    ]);
    const card = actions().find((a) => a.action === CARD_APPLIED_ACTION)!;
    expect(payload(card)).toMatchObject({
      met_at_event_id: "ev1",
      linked_event_id: "ev1",
    });
    expect(res.cards?.applied[0].linkedEventId).toBe("ev1");
  });

  it("'Met them at…' + ticked on an UNKNOWN card: created and linked to that event", async () => {
    await runBoothPipeline(env(cardReply()), db as unknown as Db, "ie1", null, photos, {
      cardIntent: { addAsVendor: true, metAtEventId: "ev1" },
    });
    const [v] = vendorByName("Alder Brook Soaps");
    expect(links().map((l) => [l.eventId, l.vendorId])).toEqual([["ev1", v.id]]);
  });

  it("'Met them at…' is ignored when the run HAS an event (only an event-less card carries one)", async () => {
    db.insert(events)
      .values({ id: "ev2", name: "Other", slug: "other", promoterId: "p1", status: "APPROVED" })
      .run();
    seedVendor("v1", "Alder Brook Soaps", { website: "https://alderbrooksoaps.com" });
    await runBoothPipeline(env(cardReply()), db as unknown as Db, "ie1", "ev1", photos, {
      cardIntent: { addAsVendor: false, metAtEventId: "ev2" },
    });
    expect(links()).toEqual([]);
  });

  it("a NON-card photo writes nothing and reports notCards, so the caller resolves a fair", async () => {
    const res = await runBoothPipeline(
      env(cardReply(), { kind: "booth" }),
      db as unknown as Db,
      "ie1",
      null,
      photos,
      { cardIntent: { addAsVendor: true, metAtEventId: null } }
    );
    expect(res.notCards).toBe(1);
    expect(res.examined).toBe(1); // landmark: the photo WAS looked at
    expect(actions()).toEqual([]);
    expect(db.select().from(vendors).all()).toEqual([]);
  });
});

describe("describePhotoStorage — a card is a deliberate outcome", () => {
  it("a lone card at a fair is NOT 'landed nowhere' (else the OPE-403 sweep re-tries it)", async () => {
    const res = await runBoothPipeline(env(cardReply()), db as unknown as Db, "ie1", "ev1", photos);
    expect(res.galleryAttached).toBe(0);
    expect(describePhotoStorage(1, res).blockedReason).toBeNull();
    // Landmark: without the card count the same result WOULD be blocked.
    expect(describePhotoStorage(1, { ...res, cardsHandled: 0 }).blockedReason).not.toBeNull();
  });
});

// ─── The handler's routing ──────────────────────────────────────────────────

const ROW = "snap-11111111-2222-3333-4444-555555555555";
function seedRow(meta: Partial<CaptureMeta> | null, over: Record<string, unknown> = {}) {
  const captureMeta: CaptureMeta | null = meta
    ? {
        client_id: "11111111-2222-3333-4444-555555555555",
        captured_at: "2026-11-23T15:00:00Z",
        location: null,
        location_source: "none",
        taken_on_local_date: "2026-11-23",
        event_id: null,
        event_slug: null,
        note: null,
        actor: "admin@example.test",
        ...meta,
      }
    : null;
  db.insert(inboundEmails)
    .values({
      id: ROW,
      receivedAt: new Date("2026-11-23T15:00:01Z"),
      fromAddress: "admin@example.test",
      toAddress: "photos@meetmeatthefair.com",
      subject: null,
      intent: "photo_intake",
      status: "processing",
      attachmentCount: 1,
      attachmentRefs: JSON.stringify([
        { key: photos[0].key, name: photos[0].name, mimeType: "image/jpeg", size: 1 },
      ]),
      routingSource: meta ? SNAP_ROUTING_SOURCE : null,
      captureMeta: captureMeta ? JSON.stringify(captureMeta) : null,
      createdAt: new Date("2026-11-23T15:00:01Z"),
      ...over,
    } as never)
    .run();
  return db.select().from(inboundEmails).where(eq(inboundEmails.id, ROW)).get()!;
}
const ctx = { sessionId: "s", senderTrust: "trusted", emailAuth: "pass" } as never;
const run = (e: ReturnType<typeof env>, row: ReturnType<typeof seedRow>) =>
  handle(e as never, ctx, row as never);

describe("photo-intake handler — 'No fair: vendor card only'", () => {
  it("a ticked card shot at home: vendor created, no event link, NOT held as 'which fair?'", async () => {
    const res = await run(env(cardReply()), seedRow({ no_fair: true, add_as_vendor: true }));
    expect(res.replyKind).toBe("photo-intake-ack");
    expect(res.resultingEventId).toBeNull();
    expect(res.replyParams).toMatchObject({ cardsOnly: true, cardsCreated: 1, cardsMatched: 0 });
    expect(vendorByName("Alder Brook Soaps")).toHaveLength(1);
    expect(links()).toEqual([]);
  });

  it("unticked: nothing created, the card is kept as card_unmatched — and still not held", async () => {
    const res = await run(env(cardReply()), seedRow({ no_fair: true }));
    expect(res.replyKind).toBe("photo-intake-ack");
    expect(res.replyParams).toMatchObject({ cardsOnly: true, cardsProposed: 1 });
    expect(vendorByName("Alder Brook Soaps")).toEqual([]);
    expect(payload(actions()[0])).toMatchObject({ stage_kind: "card_unmatched", event_id: null });
  });

  it("an existing vendor: its blanks fill and 'Met them at…' links it", async () => {
    seedVendor("v1", "Alder Brook Soaps", { website: "https://alderbrooksoaps.com" });
    const res = await run(env(cardReply()), seedRow({ no_fair: true, met_at_event_id: "ev1" }));
    expect(res.replyParams).toMatchObject({ cardsMatched: 1 });
    const v = db.select().from(vendors).where(eq(vendors.id, "v1")).get()!;
    expect([v.city, v.state]).toEqual(["Gray", "ME"]);
    expect(
      db
        .select()
        .from(eventVendors)
        .where(and(eq(eventVendors.eventId, "ev1"), eq(eventVendors.vendorId, "v1")))
        .all()
    ).toHaveLength(1);
  });

  it("'No fair' wins over the GPS: a card shot AT a running fair is not pinned to it", async () => {
    // A fair running today, at the exact spot the phone is.
    const AT = { latitude: 43.9, longitude: -70.3 };
    db.insert(venues)
      .values({
        id: "vn1",
        name: "Fairgrounds",
        slug: "fairgrounds",
        address: "1 Fair Rd",
        city: "Gray",
        state: "ME",
        zip: "04039",
        ...AT,
      } as never)
      .run();
    db.update(events)
      .set({
        venueId: "vn1",
        startDate: new Date("2026-11-23T00:00:00Z"),
        endDate: new Date("2026-11-23T00:00:00Z"),
      } as never)
      .where(eq(events.id, "ev1"))
      .run();
    db.insert(eventDays)
      .values({ id: "d1", eventId: "ev1", date: "2026-11-23" } as never)
      .run();
    const located = {
      location: { ...AT, accuracy_m: 10 },
      location_source: "device" as const,
    };
    // Landmark: WITHOUT "No fair" the same shot resolves onto ev1.
    const pinned = await run(env(cardReply()), seedRow(located));
    expect(pinned.resultingEventId).toBe("ev1");
    db.delete(inboundEmails).run();
    db.delete(adminActions).run();

    const res = await run(env(cardReply()), seedRow({ ...located, no_fair: true }));
    expect(res.resultingEventId).toBeNull();
    expect(res.replyParams).toMatchObject({ cardsOnly: true });
  });

  it("'No fair' on a shot that is NOT a card falls back to the ordinary path (here: held, no location)", async () => {
    const res = await run(
      env(cardReply(), { kind: "booth" }),
      seedRow({ no_fair: true, add_as_vendor: true })
    );
    expect(res.replyKind).toBe("photo-intake-unresolved");
    expect(db.select().from(vendors).all()).toEqual([]);
  });
});

describe("photo-intake handler — the 'which fair?' hold does not apply to cards", () => {
  it("a card snap with no fair pinned and no location: handled as a card, not held", async () => {
    const res = await run(env(cardReply()), seedRow({}));
    expect(res.replyKind).toBe("photo-intake-ack");
    expect(res.replyParams).toMatchObject({ cardsOnly: true });
  });

  it("an EMAILED card with no fair: the unticked default — kept as card_unmatched, not held", async () => {
    const res = await run(env(cardReply()), seedRow(null));
    expect(res.replyKind).toBe("photo-intake-ack");
    expect(vendorByName("Alder Brook Soaps")).toEqual([]);
    expect(payload(actions()[0]).stage_kind).toBe("card_unmatched");
  });

  it("a booth photo with no fair is still held (landmark: the hold path is live)", async () => {
    const res = await run(env(cardReply(), { kind: "booth" }), seedRow({}));
    expect(res.replyKind).toBe("photo-intake-unresolved");
  });
});

// ─── OPE-2020 — no receipt to the operator when everything worked ───────────

describe("OPE-2020 — receipts for the operator's own photos", () => {
  const OPERATOR = { fromAddress: "jtarboxme@gmail.com" };
  const AT_FAIR = { toAddress: "photos+cmp-fair@meetmeatthefair.com" };

  it("withholds it on both paths: a card with no fair, and a photo matched to a fair", async () => {
    const card = await run(env(cardReply()), seedRow({}, OPERATOR));
    expect(card).toMatchObject({ replyKind: "photo-intake-ack", suppressReply: true });
    db.delete(inboundEmails).run();
    db.delete(adminActions).run();

    const fair = await run(env(cardReply()), seedRow({}, { ...OPERATOR, ...AT_FAIR }));
    expect(fair.resultingEventId).toBe("ev1");
    // The row still says what happened; only the mail is withheld.
    expect(fair).toMatchObject({ replyKind: "photo-intake-ack", suppressReply: true });
  });

  it("still answers anyone else", async () => {
    const res = await run(env(cardReply()), seedRow({}));
    expect(res.replyKind).toBe("photo-intake-ack");
    expect(res.suppressReply).toBeUndefined();
  });

  it("still tells him when the photos landed nowhere", async () => {
    const off = { ...env(cardReply()), PHOTO_VISION_ENABLED: "false" };
    const res = await run(off, seedRow({}, { ...OPERATOR, ...AT_FAIR }));
    expect(res.resultingEventId).toBe("ev1");
    expect(res.replyParams?.photosStorageBlocked).toBeTruthy();
    expect(res.suppressReply).toBeUndefined();
  });

  // Each of these used to be recorded only on the audit row, so the receipt was
  // withheld with the failure in it. Both paths: no fair, and matched to a fair.
  const both = async (
    e: () => BoothPipelineEnv,
    meta: Partial<CaptureMeta> = {},
    over: Record<string, unknown> = {}
  ) => {
    const noFair = await run(e(), seedRow(meta, { ...OPERATOR, ...over }));
    db.delete(inboundEmails).run();
    db.delete(adminActions).run();
    const atFair = await run(e(), seedRow(meta, { ...OPERATOR, ...over, ...AT_FAIR }));
    expect([noFair.resultingEventId, atFair.resultingEventId]).toEqual([null, "ev1"]);
    return [noFair, atFair];
  };
  const expectTold = (res: Awaited<ReturnType<typeof run>>, text: RegExp) => {
    expect(res.replyKind).toBe("photo-intake-ack");
    expect(res.suppressReply).toBeUndefined();
    expect(buildReply("photo-intake-ack", "x@example.test", res.replyParams ?? {}).text).toMatch(
      text
    );
  };

  it("still tells him when a card could not be read", async () => {
    for (const res of await both(() => env({ response: "garbage" })))
      expectTold(res, /What went wrong:\n• .*could not read it clearly/);
  });

  it("still tells him when a vendor write from a card failed", async () => {
    db.run(
      sql`CREATE TRIGGER no_create BEFORE INSERT ON vendors BEGIN SELECT RAISE(ABORT, 'boom'); END`
    );
    for (const res of await both(() => env(cardReply()), { add_as_vendor: true }))
      expectTold(res, /Alder Brook Soaps: adding this vendor from its card failed/);
  });

  it("still tells him when a matched vendor's details could not be saved", async () => {
    seedVendor("v-alder", "Alder Brook Soaps");
    db.run(
      sql`CREATE TRIGGER no_update BEFORE UPDATE ON vendors BEGIN SELECT RAISE(ABORT, 'boom'); END`
    );
    for (const res of await both(() => env(cardReply())))
      expectTold(res, /Alder Brook Soaps: the card's details were not saved/);
  });

  it("still tells him when some photos were never looked at", async () => {
    const refs = (n: number, skipFrom = n) =>
      JSON.stringify(
        Array.from({ length: n }, (_, i) => ({
          key: `inbound-attachments/x/${i}.jpg`,
          name: `${i}.jpg`,
          mimeType: "image/jpeg",
          size: 1,
          ...(i >= skipFrom ? { ocrSkipped: true } : {}),
        }))
      );
    for (const res of await both(() => env(cardReply()), {}, { attachmentRefs: refs(7) }))
      expectTold(res, /2 images were not looked at/);
    db.delete(inboundEmails).run();
    db.delete(adminActions).run();
    // Past the intake's own count cap: stored, but never handed to the pipeline.
    for (const res of await both(() => env(cardReply()), {}, { attachmentRefs: refs(5, 4) }))
      expectTold(res, /1 image was not looked at/);
  });

  it("still tells him when a photo was refused before it was stored", async () => {
    const skip = (over: object) =>
      JSON.stringify([
        {
          index: 1,
          name: "big.jpg",
          mimeType: "image/jpeg",
          size: 1,
          reason: "too-large",
          ...over,
        },
      ]);
    for (const res of await both(() => env(cardReply()), {}, { attachmentSkips: skip({}) }))
      expectTold(res, /big\.jpg: it was not saved/);
    db.delete(inboundEmails).run();
    db.delete(adminActions).run();
    db.delete(inboundEmails).run();
    db.delete(adminActions).run();
    const untyped = {
      name: "IMG_2.HEIC",
      mimeType: "application/octet-stream",
      reason: "unsupported-type",
    };
    for (const res of await both(() => env(cardReply()), {}, { attachmentSkips: skip(untyped) }))
      expectTold(res, /IMG_2\.HEIC: it was not saved/);
    db.delete(inboundEmails).run();
    db.delete(adminActions).run();
    // A signature icon is not a photo he sent.
    for (const res of await both(
      () => env(cardReply()),
      {},
      { attachmentSkips: skip({ furniture: true }) }
    ))
      expect(res.suppressReply).toBe(true);
  });

  it.each([
    ["booth", false],
    ["child", null],
  ])("still tells him when the %s check got no answer", async (_which, minor) => {
    const e = env(cardReply(), { kind: "booth" });
    let calls = 0;
    const ai = e.AI!;
    const name = {
      response: {
        kind: "booth",
        business_name: "Fern Hollow Soaps",
        confidence: 1,
        products: ["soap"],
        identifiable_minor: minor,
      },
    };
    e.AI = {
      run: async (m: string, i: { prompt?: string }) => {
        calls += 1;
        if (calls === 1) return name;
        if (/main subject/i.test(i?.prompt ?? "")) return { response: { subject: "booth" } };
        throw new Error("down");
      },
    } as typeof ai;
    const r = await runBoothPipeline(e, db as unknown as Db, "ie1", "ev1", photos);
    expect(r.visionFailures).toEqual([]);
    expect(r.problems?.[0]).toMatch(/a check failed on our side/);
  });

  it("does not add the failure list to anyone else's receipt", async () => {
    const res = await run(env({ response: "garbage" }), seedRow({}, AT_FAIR));
    expect(res.replyParams?.photoProblems).toEqual([]);
    db.delete(inboundEmails).run();
    db.delete(adminActions).run();
    const card = await run(env({ response: "garbage" }), seedRow({}));
    expect(card.replyParams?.photoProblems).toEqual([]);
  });

  it("counts any one failure in the batch as worth telling him", async () => {
    const clean = await runBoothPipeline(
      env(cardReply()),
      db as unknown as Db,
      "ie1",
      "ev1",
      photos
    );
    const routine = (over: object, hold: string | null = null) => {
      const r = { ...clean, ...over } as typeof clean;
      return isRoutinePhotoOutcome(1, r, hold);
    };
    expect(routine({})).toBe(true); // landmark: the base case is routine
    expect(routine({ staged: 1 })).toBe(true); // held for review is normal
    expect(routine({ problems: ["x"] })).toBe(false);
    expect(routine({ visionFailures: ["unreadable"] })).toBe(false);
    expect(routine({ galleryFailed: 1 })).toBe(false);
    expect(routine({ galleryHeld: 1 })).toBe(false);
    expect(routine({ autoWritten: [{ businessName: "A", error: "D1" }] })).toBe(false);
    expect(routine({ disabledReason: "vision off" })).toBe(false);
    expect(routine({}, "two fairs nearby")).toBe(false);
    expect(isRoutinePhotoOutcome(1, null)).toBe(false);
  });
});
