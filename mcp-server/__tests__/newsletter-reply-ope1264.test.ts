/**
 * OPE-1264 scope 6 — the reply to a forwarded organizer newsletter. Copy
 * approved by John 2026-12-22. Every line comes from its item's recorded
 * outcome; an outcome with no approved line withholds the whole reply.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./setup-db.js";
import {
  events,
  inboundEmails,
  inboundNewsletters,
  promoterListArrivals,
  promoters,
} from "../src/schema.js";
import {
  formatDateRange,
  notAddedList,
  planNewsletterReply,
  prepareNewsletterReply,
  type EventRef,
} from "../src/inbound/newsletter-reply.js";
import type { DisposedItem } from "../src/inbound/newsletter-dispose.js";
import { buildReply } from "../src/email-reply-builder.js";
import { unsafeSlug } from "@takemetothefair/utils";
import type { Db } from "../src/db.js";

const item = (name: string, start: string, end: string | null, disposition: unknown) =>
  ({
    name,
    startDate: start,
    endDate: end,
    venue: null,
    city: null,
    state: null,
    excerpt: "x",
    yearExplicit: true,
    disposition,
  }) as DisposedItem;

const MLF = item("80th Maine Lobster Festival", "2027-08-04", "2027-08-08", {
  kind: "matched",
  eventId: "ev-mlf",
  matchType: "venue_date",
  citedFields: [],
});
const SPRING = item("Spring Show 2027", "2027-04-11", "2027-04-12", {
  kind: "unmatched",
  promoterId: "p1",
  candidate: {
    outcome: "created",
    eventId: "new-1",
    routed: "created",
    possibleDuplicateOf: null,
    citedFields: [],
  },
});
const FALL = item("Fall Fest", "2026-10-18", null, {
  kind: "discrepancy",
  eventId: "ev-fall",
  matchType: "venue_date",
  stored: { start: "2026-10-25", end: null },
  newsletter: { start: "2026-10-18", end: null },
});
const skip = (n: string) =>
  item(n, "2026-01-01", null, { kind: "skipped", reason: "no-year" as const });

const listed = new Map<string, EventRef>([
  ["ev-mlf", { slug: "maine-lobster-festival-2027", status: "APPROVED" }],
]);

describe("formatting", () => {
  it.each([
    ["2027-08-04", "2027-08-08", true, "Aug 4–8, 2027"],
    ["2026-10-18", null, true, "Oct 18, 2026"],
    ["2026-10-25", null, false, "Oct 25"],
    ["2027-06-30", "2027-07-02", true, "Jun 30–Jul 2, 2027"],
    ["2026-12-31", "2027-01-01", true, "Dec 31, 2026–Jan 1, 2027"],
  ])("%s..%s → %s", (a, b, y, want) => expect(formatDateRange(a, b, y as boolean)).toBe(want));
  it("Not added names at most two, then 'and N more'", () => {
    expect(notAddedList(["A"])).toBe("A");
    expect(notAddedList(["A", "B"])).toBe("A and B");
    expect(notAddedList(["A", "B", "C", "D", "E"])).toBe("A, B, and 3 more");
  });
});

describe("ACCEPTANCE: the approved main reply, rendered", () => {
  it("one line per outcome, the Not added line, the support line and the sign-off", () => {
    const plan = planNewsletterReply(
      [
        MLF,
        SPRING,
        FALL,
        skip("Barn Board Pumpkins"),
        skip("Cold Process Soap Making"),
        skip("C"),
        skip("D"),
        skip("E"),
      ],
      listed,
      "Maine Lobster Festival"
    );
    expect(plan.send).toBe(true);
    if (!plan.send) return;
    const r = buildReply("newsletter-forward-ack", "fwd@example.com", {
      subject: "Fwd: Lobster news",
      newsletterPromoterName: plan.promoterName,
      newsletterLines: plan.lines,
      newsletterNotAdded: plan.notAdded,
      newsletterNoDatedEvents: plan.noDatedEvents,
    });
    expect(r.subject).toBe("Re: Fwd: Lobster news");
    expect(r.text).toBe(
      [
        "Thanks for forwarding the Maine Lobster Festival newsletter!",
        "We read it for dated events. Here's what we did with each one:",
        "• 80th Maine Lobster Festival — Aug 4–8, 2027: already listed on Meet Me at the Fair, and the newsletter matches our dates. https://meetmeatthefair.com/events/maine-lobster-festival-2027",
        "• Spring Show 2027 — Apr 11–12, 2027: new to us. We've added it for review.",
        "• Fall Fest — Oct 18, 2026: we list it, but with a different date (Oct 25). We've flagged it to check.",
        "Not added (no year given, or already past): Barn Board Pumpkins, Cold Process Soap Making, and 3 more.",
        "",
        "If you didn't mean to email us, you can ignore this message.",
        "",
        "— Meet Me at the Fair",
      ].join("\n")
    );
    expect(r.source).toBe("email:newsletter-forward-ack");
  });

  it("no organizer matched → 'this newsletter'; nothing dated → the approved variant", () => {
    const plan = planNewsletterReply([], new Map(), null);
    expect(plan).toMatchObject({ send: true, noDatedEvents: true });
    const r = buildReply("newsletter-forward-ack", "fwd@example.com", {
      subject: "x",
      newsletterNoDatedEvents: true,
    });
    expect(r.text).toBe(
      "Thanks for forwarding this newsletter!\nWe read it, but didn't find any dated events in it, so nothing was added or changed.\n\nIf you didn't mean to email us, you can ignore this message.\n\n— Meet Me at the Fair"
    );
  });

  it("a match on a TENTATIVE page is 'already listed' but carries no link (OPE-431)", () => {
    const plan = planNewsletterReply(
      [MLF],
      new Map([["ev-mlf", { slug: "s", status: "TENTATIVE" }]]),
      null
    );
    expect(plan.send && plan.lines[0]).toBe(
      "80th Maine Lobster Festival — Aug 4–8, 2027: already listed on Meet Me at the Fair, and the newsletter matches our dates."
    );
  });
});

describe("no approved line → no reply at all", () => {
  const unm = (candidate: unknown) =>
    item("X", "2027-05-01", null, { kind: "unmatched", promoterId: null, candidate });
  it.each([
    ["refused", unm({ outcome: "refused", reason: "floor" }), "uncovered-outcome:refused"],
    ["failed", unm({ outcome: "failed", error: "e" }), "uncovered-outcome:failed"],
    [
      "exists",
      unm({ outcome: "exists", eventId: null, matchType: "x" }),
      "uncovered-outcome:exists",
    ],
    ["never attempted (shadow mode)", unm(undefined), "uncovered-outcome:not-attempted"],
  ])("%s", (_n, it_, reason) => {
    expect(planNewsletterReply([MLF, it_], listed, null)).toEqual({ send: false, reason });
  });
  it("a match on a row that is not public", () => {
    expect(
      planNewsletterReply([MLF], new Map([["ev-mlf", { slug: "s", status: "PENDING" }]]), null)
    ).toEqual({ send: false, reason: "matched-row-not-public" });
  });
});

describe("prepareNewsletterReply (real db)", () => {
  let db: TestDb;
  beforeEach(() => {
    ({ db } = createTestDb());
    db.insert(promoters)
      .values({ id: "p1", companyName: "Maine Lobster Festival", slug: unsafeSlug("mlf") })
      .run();
    db.insert(events)
      .values({
        id: "ev-mlf",
        name: "Maine Lobster Festival 2027",
        slug: unsafeSlug("maine-lobster-festival-2027"),
        promoterId: "p1",
        status: "APPROVED",
        startDate: new Date("2027-08-04T12:00:00Z"),
        endDate: new Date("2027-08-08T12:00:00Z"),
        createdAt: new Date("2026-01-01"),
      })
      .run();
    db.insert(inboundEmails)
      .values({
        id: "ie-1",
        receivedAt: new Date("2026-12-22T00:00:00Z"),
        createdAt: new Date("2026-12-22T00:00:00Z"),
        fromAddress: "fwd@example.com",
        toAddress: "submit@meetmeatthefair.com",
        intent: "submit",
        status: "received",
        attachmentCount: 0,
      } as never)
      .run();
  });
  const nl = (over: Record<string, unknown> = {}) =>
    db
      .insert(inboundNewsletters)
      .values({
        inboundEmailId: "ie-1",
        markers: "esp:list-manage.com",
        promoterId: "p1",
        matchBasis: "sender-domain",
        createdAt: new Date(),
        itemsJson: JSON.stringify({ version: "v", proposed: 1, items: [MLF], dropped: [] }),
        ...over,
      } as never)
      .run();

  it("a forwarded newsletter: names the organizer and links the listed event", async () => {
    nl();
    const plan = await prepareNewsletterReply(db as unknown as Db, "ie-1");
    expect(plan).toMatchObject({ send: true, promoterName: "Maine Lobster Festival" });
    expect(plan.send && plan.lines[0]).toContain(
      "https://meetmeatthefair.com/events/maine-lobster-festival-2027"
    );
  });

  it("a direct lists+ subscription arrival never gets a reply", async () => {
    nl({ matchBasis: "subscription-address" });
    expect(await prepareNewsletterReply(db as unknown as Db, "ie-1")).toEqual({
      send: false,
      reason: "direct-subscription-arrival",
    });
  });

  it("an arrival row alone is enough to withhold it", async () => {
    nl();
    db.insert(promoterListArrivals)
      .values({
        inboundEmailId: "ie-1",
        matchBasis: "subscription-address",
        kind: "issue",
        createdAt: new Date(),
      } as never)
      .run();
    expect(await prepareNewsletterReply(db as unknown as Db, "ie-1")).toMatchObject({
      send: false,
      reason: "direct-subscription-arrival",
    });
  });

  it("not itemized yet → no reply", async () => {
    nl({ itemsJson: null });
    expect(await prepareNewsletterReply(db as unknown as Db, "ie-1")).toEqual({
      send: false,
      reason: "not-itemized",
    });
  });
});
