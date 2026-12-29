/**
 * OPE-1921 — a vendor asking for a directory listing stays in the vendor lane,
 * and a vendor based outside New England gets an obligation plus a draft for
 * John (no automatic ack) instead of the generic vendor reply.
 *
 * The three shapes mirror the specimens on the ticket with invented names:
 * an out-of-state bakery asking for a free directory listing, a Connecticut
 * maker, and an overseas wholesaler.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { createTestDb, type TestDb } from "./setup-db.js";
import {
  emailSendLedger,
  inboundEmails,
  operatorOutboundDrafts,
  supportObligations,
  events,
  venues,
  promoters,
  users,
} from "../src/schema.js";
import {
  composeOutOfRegionDraft,
  isSalesPitch,
  readSenderLocation,
  runOutOfRegionVendorLane,
} from "../src/inbound/out-of-region-vendor.js";
import { keepInVendorLane, isVendorDirectoryRequest } from "../src/inbound/vendor-conversation.js";
import type { IntentClassification } from "../src/intent-classifier.js";
import { ledgerSuppressedReply } from "../src/email-handlers/ack-suppression.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function ddlFor(table: Parameters<typeof getTableConfig>[0]): string {
  const cfg = getTableConfig(table);
  const cols = cfg.columns.map((c) => {
    const type = c.getSQLType().toUpperCase().includes("INT") ? "INTEGER" : "TEXT";
    const unique = (c as unknown as { isUnique?: boolean }).isUnique ? " UNIQUE" : "";
    const dflt =
      c.name === "status" ? " DEFAULT 'open'" : c.name === "kind" ? " DEFAULT 'support'" : "";
    return `  ${c.name} ${type}${c.primary ? " PRIMARY KEY" : ""}${unique}${dflt}`;
  });
  return `CREATE TABLE ${cfg.name} (\n${cols.join(",\n")}\n);`;
}

const T = new Date("2026-12-28T15:00:00Z");

const BAKERY = `Hello,

My name is Dana and I run a small family bakery. We bake breads, pies and seasonal cookies and sell at farmers markets and festivals.

We would love a free basic listing in your event and food vendor directory.

Business: Sunrise Hearth Bakery
Sunrise Hearth Bakery
12 Main Avenue, Riverton, NJ 07011

Thank you!`;

const BAKERY_WITH_SHOW = `Hello,

We are a family bakery based in Albany, New York. We sell at the Pinecrest Harvest Fair every fall and would love a vendor directory listing.

Business: Hudson Crumb Co.`;

const CT_MAKER = `Hi there,

I make hand-thrown pottery and would like to be listed in your vendor directory. I do shows all over the state.

Business: Clayworks by Pat
44 Elm Street, Plainfield, CT 06374`;

const WHOLESALER = `Dear Sir,

We are a leading exporter and wholesale supplier of dried fruits and nuts. We would like to be listed in your vendor directory and offer you our best purchasing prices.

Anatolia Foods Ltd.
Industrial Zone 4, 45030, Turkey`;

const TWO_PLACES = `Hello, we would like a vendor directory listing for our candle business.

Wick & Wax
3 Pond Road, Keene, NH 03431
18 River Street, Troy, NY 12180`;

let db: TestDb;
let raw: ReturnType<typeof createTestDb>["raw"];

function inbound(
  id: string,
  bodyText: string,
  over: Partial<typeof inboundEmails.$inferInsert> = {}
) {
  db.insert(inboundEmails)
    .values({
      id,
      receivedAt: T,
      createdAt: T,
      fromAddress: `${id}@example.test`,
      fromDisplayName: "Dana Baker",
      toAddress: "support@meetmeatthefair.com",
      subject: "Vendor directory listing",
      bodyText,
      intent: "vendor_inquiry",
      status: "received",
      classifiedIntent: "vendor_inquiry",
      classifiedConfidence: 0.9,
      threadId: `thread-${id}`,
      ...over,
    } as typeof inboundEmails.$inferInsert)
    .run();
}

const lane = (id: string, replyAlreadySuppressed = false) =>
  runOutOfRegionVendorLane(db as never, {
    messageRowId: id,
    replyKind: "vendor-inquiry-ack",
    replyAlreadySuppressed,
    now: T,
  });

const obligations = () => db.select().from(supportObligations).all();
const drafts = () => db.select().from(operatorOutboundDrafts).all();
const ledger = () => db.select().from(emailSendLedger).all();

beforeEach(() => {
  const t = createTestDb();
  db = t.db as unknown as TestDb;
  raw = t.raw;
  raw.exec(`DROP TABLE IF EXISTS support_obligations;\n${ddlFor(supportObligations)}`);
  raw.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_ob ON support_obligations(inbound_email_id);`);
  db.insert(users)
    .values({ id: "u1", email: "owner@example.net", createdAt: T, updatedAt: T } as never)
    .run();
});

const verdict = (intent: IntentClassification["intent"]): IntentClassification =>
  ({
    intent,
    subIntent: null,
    confidence: 0.96,
    rationale: "model",
    refUrl: null,
    refEventClue: null,
  }) as IntentClassification;

describe("routing: a directory request stays in the vendor lane", () => {
  it("moves a first-contact onboarding verdict back to vendor_inquiry", async () => {
    expect(isVendorDirectoryRequest(BAKERY)).toBe(true);
    const out = await keepInVendorLane(db as never, [verdict("promoter_onboarding")], {
      isReply: false,
      senderText: BAKERY,
      fromAddress: "bakery@example.test",
      before: T,
    });
    expect(out.map((c) => c.intent)).toEqual(["vendor_inquiry"]);
    expect(out[0].rationale).toContain("OPE-1921");
  });

  it.each([
    "Our church holds a craft fair every May. Could we get a business listing?",
    "The Grange hosts a holiday craft sale; please add a business listing.",
    "I'm the coordinator of the Town Farmers Market and want a business profile.",
    "We're a venue and want a business listing.",
    "I'm organizing a vendor fair on May 3 and would like to be in your vendor directory.",
    "Can we get our craft show into your vendor directory?",
  ])("an organizer's directory wording is not re-routed: %s", async (text) => {
    expect(isVendorDirectoryRequest(text)).toBe(false);
    const out = await keepInVendorLane(db as never, [verdict("promoter_onboarding")], {
      isReply: false,
      senderText: text,
      fromAddress: "org@example.test",
      before: T,
    });
    expect(out.map((c) => c.intent)).toEqual(["promoter_onboarding"]);
  });

  it("leaves a real organizer's onboarding ask alone", async () => {
    const organizer =
      "We run the Lakeside Craft Fair and would like to list our events on your site. Can we add our show to your event calendar?";
    const out = await keepInVendorLane(db as never, [verdict("promoter_onboarding")], {
      isReply: false,
      senderText: organizer,
      fromAddress: "org@example.test",
      before: T,
    });
    expect(out.map((c) => c.intent)).toEqual(["promoter_onboarding"]);
  });
});

describe("where the sender says they are", () => {
  it.each([
    ["an NJ address line", BAKERY, "elsewhere"],
    ["a CT address line", CT_MAKER, "new_england"],
    ["'based in Albany, New York'", BAKERY_WITH_SHOW, "elsewhere"],
    ["NH and NY addresses together", TWO_PLACES, "unclear"],
    ["no location at all", "Please list my business in your vendor directory.", "none"],
    [
      "a place named only in a sentence",
      "We sold at fairs in Hartford, New York and Boston.",
      "none",
    ],
  ])("%s → %s", (_n, text, region) => {
    expect(readSenderLocation(text).region).toBe(region);
  });

  it("spots a wholesale pitch", () => {
    expect(isSalesPitch(WHOLESALER)).toBe(true);
    expect(isSalesPitch(BAKERY)).toBe(false);
  });
});

describe("the lane", () => {
  it("out-of-state bakery: one obligation, one draft in John's words, no ack", async () => {
    inbound("bakery", BAKERY);
    const out = await lane("bakery");
    expect(out).toMatchObject({ fired: true, region: "elsewhere" });
    expect(obligations()).toHaveLength(1);
    const d = drafts();
    expect(d).toHaveLength(1);
    expect(d[0].status).toBe("pending");
    expect(d[0].composedBy).toBe("system:out-of-region-vendor");
    expect(d[0].bodyText).toContain("Do you sell at any New England fairs or events?");
    const l = ledger();
    expect(l).toHaveLength(1);
    expect(l[0].status).toBe("stubbed");
    expect(l[0].error).toMatch(/^suppressed: out-of-region vendor, draft queued/);
  });

  it("the workflow's reply-guard ledger step keeps the lane's reason (heartbeat evidence)", async () => {
    inbound("bakery", BAKERY);
    const out = await lane("bakery");
    // inbound-email.ts sets replySuppressedReason = region.ledgerReason, and its
    // reply-guard/ledger-suppression step then upserts the same reply-<id> row.
    await ledgerSuppressedReply(db as never, {
      messageRowId: "bakery",
      replyKind: "vendor-inquiry-ack",
      reason: out.ledgerReason ?? "handler-suppressed",
    });
    const l = ledger();
    expect(l).toHaveLength(1);
    expect(l[0].error).toMatch(/^suppressed: out-of-region vendor/);
  });

  it("the workflow wires the reason through and skips a closed conversation", () => {
    const wf = readFileSync(join(__dirname, "../src/workflows/inbound-email.ts"), "utf8");
    const at = wf.indexOf('"out-of-region-vendor",');
    expect(at).toBeGreaterThan(0);
    const before = wf.slice(at - 600, at);
    expect(before).toContain("!closedBySender &&");
    expect(wf.slice(at, at + 1200)).toContain("replySuppressedReason = region.ledgerReason;");
  });

  it("names a New England show the vendor mentioned", async () => {
    db.insert(promoters)
      .values({
        id: "p1",
        userId: "u1",
        companyName: "Pinecrest Ag Society",
        slug: "pinecrest-ag",
        createdAt: T,
        updatedAt: T,
      } as never)
      .run();
    db.insert(venues)
      .values({
        id: "v1",
        name: "Pinecrest Fairgrounds",
        slug: "pinecrest-fairgrounds",
        address: "1 Fair Road",
        city: "Pinecrest",
        zip: "01000",
        state: "MA",
        createdAt: T,
        updatedAt: T,
      } as never)
      .run();
    db.insert(events)
      .values({
        id: "e1",
        name: "Pinecrest Harvest Fair 2027",
        slug: "pinecrest-harvest-fair-2027",
        promoterId: "p1",
        venueId: "v1",
        startDate: new Date("2027-09-10T12:00:00Z"),
        endDate: new Date("2027-09-12T12:00:00Z"),
        status: "APPROVED",
        createdAt: T,
        updatedAt: T,
      } as never)
      .run();
    inbound("hudson", BAKERY_WITH_SHOW);
    const out = await lane("hudson");
    expect(out.region).toBe("elsewhere");
    const [d] = drafts();
    expect(d.bodyText).toContain("You mentioned Pinecrest Harvest Fair.");
    expect(d.bodyText).toContain("Which other New England fairs or events do you sell at?");
    expect(d.bodyText).not.toContain("Do you sell at any New England fairs");
  });

  it("a Connecticut maker gets the normal ack: no obligation, no draft, no ledger row", async () => {
    inbound("ct", CT_MAKER);
    const out = await lane("ct");
    expect(out).toMatchObject({ fired: false, skip: "new-england" });
    expect(obligations()).toHaveLength(0);
    expect(drafts()).toHaveLength(0);
    expect(ledger()).toHaveLength(0);
  });

  it("an overseas wholesale pitch gets no draft", async () => {
    inbound("wholesale", WHOLESALER);
    const out = await lane("wholesale");
    expect(out).toMatchObject({ fired: false, skip: "sales-pitch" });
    expect(drafts()).toHaveLength(0);
  });

  it("two conflicting locations: obligation for a person, no draft", async () => {
    inbound("candles", TWO_PLACES);
    const out = await lane("candles");
    expect(out).toMatchObject({ fired: true, region: "unclear" });
    expect(obligations()).toHaveLength(1);
    expect(drafts()).toHaveLength(0);
    expect(ledger()[0].error).toMatch(/^suppressed: vendor location unclear/);
  });

  it("does nothing when the reply was already withheld, or the intent is not vendor_inquiry", async () => {
    inbound("bakery", BAKERY);
    expect((await lane("bakery", true)).skip).toBe("already-suppressed");
    inbound("bakery2", BAKERY, { classifiedIntent: "promoter_onboarding" });
    expect((await lane("bakery2")).skip).toBe("not-vendor-inquiry");
    expect(drafts()).toHaveLength(0);
  });
});

describe("draft wording", () => {
  it("keeps John's approved paragraphs and greets by first name", () => {
    const d = composeOutOfRegionDraft({
      subject: "Listing",
      firstName: "Dana",
      business: "Sunrise Hearth Bakery",
      shows: [],
    });
    expect(d.subject).toMatch(/^Re: /);
    expect(d.bodyText).toMatch(/^Hello Dana,/);
    expect(d.bodyText).toContain(
      "A basic listing is free, with no subscription, paid promotion or link back required."
    );
    expect(d.bodyText).toContain("If you don't sell in New England now but plan to later");
  });
});
