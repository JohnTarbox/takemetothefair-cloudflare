/**
 * OPE-1812 — every email the onboarding lane had caught by 2026-12-15 was wrong:
 * three sales pitches and two vendor replies. The bodies are the stored ones with
 * names, addresses and links replaced; the wording the rules read is unchanged.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createTestDb, type TestDb } from "./setup-db.js";
import { decideSolicitationHold } from "../src/email-handlers/solicitation-hold.js";
import { detectDirectoryPitch } from "../src/email-handlers/directory-pitch.js";
import { senderTextOfReply } from "../src/email-handlers/claim-ask.js";
import {
  hasOnboardingAsk,
  isReplyInOurConversation,
  keepInVendorLane,
} from "../src/inbound/vendor-conversation.js";
import type { IntentClassification } from "../src/intent-classifier.js";

const read = (rel: string) => readFileSync(resolve(__dirname, "..", rel), "utf8");

const SOFTWARE_PITCH = `Hi Meet Me at the Fair team,

BuildHub is software for US contractors (roofers, HVAC, plumbers, remodelers). We're launching Directory Sync, which keeps our customers' business listings accurate across the directories that matter, and Meet Me at the Fair is one of the directories we'd like to work with directly.

Could you tell us:
1. How we can add and update listings for many businesses (an API, bulk upload or partner program) and what approval involves.
2. Your pricing per listing, plus any setup fee or minimum.

If this isn't something you handle, reply "stop" and we won't email you again.`;

const MEMBERSHIP_PITCH = `Hi,

Something new, and it launches with a Black Friday deal: memberships for show hosts.

PRO HOST: $199.99 a year (regular price $250)
Every show you host is Featured in its state on Card Directory, every date, all year. You also get the Verified host badge on every listing.

Featuring one show at a time is $9 a week. If you run shows most weekends, the membership costs less than half of that.

Card Directory. Reply STOP and we won't send you offers again.`;

const CONFIRM_LISTING = `Hi,

Your show is listed on Card Directory, the free national card show directory:

- The 207 Card & Collectibles Expo, Sun, Dec 6, Fairfield Community Center, Fairfield, ME

We now put a "Not confirmed by the host yet" notice on any listing the host has not checked.

If something is wrong, cancelled or moved, the same page lets you fix it, or just reply and we will fix it today. Not your show? Reply "remove" and it comes down.

Card Directory. Reply STOP and we won't email you again.`;

// The stored copy wraps mid-phrase ("Reply STOP and\nI won't").
const CONFIRM_FOLLOW_UP = `Hi,

Following up on my note from Tuesday. The 207 Card & Collectibles Expo (Dec
6, Fairfield, ME) still shows "Not confirmed by the host yet" on Card
Directory. If the details are right, one click removes that and adds the
Verified host mark.

- Featured: top of the ME page and the this-weekend page, $9 a week (new
hosts pay $5 for the first week):

Anything wrong, cancelled or moved? Reply and I will fix it the same day.

Card Directory. Reply STOP and
I won't email you again.`;

const PITCHES: Array<[string, string, string]> = [
  ["3ca4f652", "Listings partnership: BuildHub (software for US contractors)", SOFTWARE_PITCH],
  ["3ffcd9d0", "New for Black Friday: feature every show you run, all year", MEMBERSHIP_PITCH],
  ["862c98e0", "The 207 Card & Collectibles Expo: please confirm your listing", CONFIRM_LISTING],
  [
    "2a2f8d3b (parent of 30cea536 + 0a61cdef)",
    "The 207 Card & Collectibles Expo: quick follow-up",
    CONFIRM_FOLLOW_UP,
  ],
  [
    "dfb192e5",
    "Re: Listings partnership: BuildHub (software for US contractors)",
    `Hi,\n\nWe wanted to follow up on our email below.\n\n--- Our earlier email ---\n${SOFTWARE_PITCH}`,
  ],
];

const VENDOR = "winery@example.test";
const VENDOR_SUBJECT = "Re: Question about Holiday Market 2026";
const VENDOR_REPLY_1 = `Hi John,

Thank you so much for the information! I reached out to them and will let you know if we are able to get in.

That said, can we get on your list for shows? We would love to do more of these however we don’t often hear what is available.

Example Winery

On Dec 10, 2026, at 5:32 PM, Meet Me at the Fair <notify@meetmeatthefair.com> wrote:

Hi,

Meet Me at the Fair is a directory of shows. If you get in, let us know and we'll add your events to the show page.`;
const VENDOR_REPLY_2 = `Hi John,

Thank you again for this additional information!  I just created an account for us and cc’d my husband.

We are looking forward to participating in any upcoming events that work for our profile.

> On Dec 11, 2026, at 10:36 AM, Meet Me at the Fair <support@meetmeatthefair.com> wrote:
>
> Claim your free listing.`;
const OUR_ID = "<abc123@meetmeatthefair.com>";

/** 7f761f2a — the request the lane was built for. */
const ORGANIZER = `Hello,

I am reaching out on behalf of the Example Transportation Museum. We would love to be able to share our events on your platform. I didn't see our organization on your current list of promoters. Can you assist us in setting one up?

Are there different tiers of sharing information? EX: free, paid, boosted?`;

const hold = (subject: string, bodyText: string, over: Record<string, unknown> = {}) =>
  decideSolicitationHold({
    senderTrust: "unknown",
    fromAddr: "someone@example.test",
    subject,
    bodyText,
    expected: false,
    ...over,
  });

describe("OPE-1812 — pitches are held before the classifier", () => {
  it.each(PITCHES)("holds %s", (_id, subject, body) => {
    expect(hold(subject, body)?.kind).toBe("directory-pitch");
  });

  it("needs the opt-out AND a pitch: either alone goes on to a person", () => {
    for (const [, subject, body] of PITCHES) {
      const noOptOut = body.replace(/reply\s+"?(stop|remove)"?/gi, "write to us");
      expect(noOptOut).not.toBe(body);
      expect(detectDirectoryPitch({ subject, bodyText: noOptOut })).toBeNull();
    }
    expect(
      detectDirectoryPitch({
        subject: "Our fair",
        bodyText: "Fair is July 4. Reply STOP to opt out.",
      })
    ).toBeNull();
  });

  it.each([
    ["an organizer asking to be listed", "New Promotor Account", ORGANIZER],
    [
      "an organizer's own newsletter",
      "Museum news",
      "Membership is $45 a year. See our featured exhibits. Our events: July 4 fair. Reply STOP to opt out.",
    ],
    [
      "a question about OUR listing",
      "Listing",
      "I see your show is listed on Meet Me at the Fair but mine isn't. Reply stop if you can't help.",
    ],
  ])("does not hold %s", (_n, subject, body) => {
    expect(hold(subject, body)).toBeNull();
  });

  it("a forward, a trusted sender, and an answer to our mail are never held", () => {
    const [, subject, body] = PITCHES[2];
    expect(hold(subject, body)).not.toBeNull();
    expect(hold(`Fwd: ${subject}`, body)).toBeNull();
    expect(hold(subject, `---------- Forwarded message ---------\n${body}`)).toBeNull();
    expect(hold(subject, body, { senderTrust: "trusted" })).toBeNull();
    expect(hold(subject, body, { expected: true })).toBeNull();
  });
});

describe("OPE-1812 — a vendor's conversation stays in the vendor lane", () => {
  let db: TestDb;
  let raw: ReturnType<typeof createTestDb>["raw"];
  const NOW = new Date(Date.UTC(2026, 11, 11, 12));
  const seed = (from: string, intent: string, at: Date) =>
    raw
      .prepare(
        `INSERT INTO inbound_emails (id, received_at, from_address, to_address, intent, status,
           created_at, classified_intent)
         VALUES (?, ?, ?, 'hello@meetmeatthefair.com', ?, 'replied', ?, ?)`
      )
      .run(crypto.randomUUID(), at.getTime() / 1000, from, intent, at.getTime() / 1000, intent);
  const verdict = (intent: string): IntentClassification =>
    ({
      intent,
      subIntent: null,
      confidence: 0.9,
      rationale: "model",
      refUrl: null,
      refEventClue: null,
    }) as IntentClassification;
  const run = (
    intents: IntentClassification[],
    body: string,
    headers: string | null,
    subject = VENDOR_SUBJECT
  ) => {
    const isReply = isReplyInOurConversation({
      inReplyTo: headers,
      references: headers,
      subject,
      bodyText: body,
    });
    return keepInVendorLane(db as never, intents, {
      isReply,
      senderText: isReply ? senderTextOfReply(body) : body,
      fromAddress: VENDOR,
      before: NOW,
    });
  };

  beforeEach(() => {
    ({ db, raw } = createTestDb());
  });

  it.each([
    ["ec9a8198, which has no reply headers", VENDOR_REPLY_1, null],
    ["ad7c2e25", VENDOR_REPLY_2, OUR_ID],
  ])("moves %s back to vendor_inquiry", async (_n, body, headers) => {
    seed("Winery@Example.test", "vendor_inquiry", new Date(Date.UTC(2026, 11, 6)));
    const out = await run([verdict("promoter_onboarding")], body, headers);
    expect(out.map((c) => c.intent)).toEqual(["vendor_inquiry"]);
    expect(out[0].rationale).toContain("kept in the vendor lane");
  });

  it("does not ask the vendor lane twice when the model split the email", async () => {
    seed(VENDOR, "vendor_inquiry", new Date(Date.UTC(2026, 11, 6)));
    const out = await run(
      [verdict("vendor_inquiry"), verdict("promoter_onboarding")],
      VENDOR_REPLY_2,
      OUR_ID
    );
    expect(out.map((c) => c.intent)).toEqual(["vendor_inquiry"]);
  });

  it("leaves the verdict alone without an earlier vendor email in the window", async () => {
    const before = [verdict("promoter_onboarding")];
    expect(await run(before, VENDOR_REPLY_2, OUR_ID)).toBe(before);
    seed(VENDOR, "support", new Date(Date.UTC(2026, 11, 6)));
    seed(VENDOR, "vendor_inquiry", new Date(Date.UTC(2026, 5, 1)));
    seed("other@example.test", "vendor_inquiry", new Date(Date.UTC(2026, 11, 6)));
    expect(await run(before, VENDOR_REPLY_2, OUR_ID)).toBe(before);
  });

  it("a genuine organizer keeps onboarding: first contact, or a vendor who also runs a show", async () => {
    seed(VENDOR, "vendor_inquiry", new Date(Date.UTC(2026, 11, 6)));
    const before = [verdict("promoter_onboarding")];
    expect(await run(before, ORGANIZER, null, "New Promotor Account")).toBe(before);
    expect(await run(before, "We also run a craft fair in May. How do we add it?", OUR_ID)).toBe(
      before
    );
    expect(await run(before, ORGANIZER, OUR_ID)).toBe(before);
  });

  it("the ask is read from the sender's words, not from our quoted reply", () => {
    expect(hasOnboardingAsk("How do we list our events?")).toBe(true);
    expect(hasOnboardingAsk("Can you set up a promoter account for us?")).toBe(true);
    expect(hasOnboardingAsk(senderTextOfReply(VENDOR_REPLY_1))).toBe(false);
    expect(hasOnboardingAsk(senderTextOfReply(VENDOR_REPLY_2))).toBe(false);
  });
});

describe("OPE-1812 — wiring", () => {
  const handler = read("src/email-handler.ts");
  const workflow = read("src/workflows/inbound-email.ts");

  it("the hold reads the body, and a pattern hold is flagged for review", () => {
    const at = handler.indexOf("const solicitation = decideSolicitationHold({");
    expect(at).toBeGreaterThan(-1);
    const block = handler.slice(at, handler.indexOf("// 2. Rate limit", at));
    expect(block).toMatch(/\n\s*bodyText,\n/);
    expect(block).toContain('flagged: solicitation.kind === "blocked-sender" ? 0 : 1');
  });

  it("the guard runs after the classifier and before routing, on both paths", () => {
    const classify = handler.indexOf("const rawResult = await classifyIntent(env.AI, {");
    const guard = handler.indexOf("intents = await keepInVendorLane(");
    const split = handler.indexOf("if (result.intents.length >= 2 && result.fromAi)");
    expect(classify).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(classify);
    expect(split).toBeGreaterThan(guard);

    const retry = workflow.indexOf("const verdict = await classifyIntent(this.env.AI, {");
    expect(retry).toBeGreaterThan(-1);
    expect(workflow.slice(retry, retry + 1200)).toContain("await keepInVendorLane(");
  });
});
