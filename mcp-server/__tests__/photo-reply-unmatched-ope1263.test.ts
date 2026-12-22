/**
 * OPE-1263 — a reply to a photo hold notice that names no fair we can match.
 *
 * Before: it fell through to `correction-ack`, which OPE-1240 withholds as a
 * reply to our own automatic reply, so the sender who did exactly what the hold
 * notice asked heard nothing. Now it gets `photo-intake-reply-unmatched` (copy
 * approved by John 2026-12-22), the photos stay held, and the correction row +
 * support obligation still reach a person.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildReply } from "../src/email-reply-builder.js";
import { ANSWERS_TO_OWN_AUTOMATIC_REPLY } from "../src/email-handlers/thread-reply-ack.js";
import { TEMPLATE_ASSERTIONS } from "../src/email-handlers/template-assertions.js";

const resolveHeldPhotosFromReply = vi.fn();
vi.mock("../src/photo/resolve-held-photos.js", () => ({
  resolveHeldPhotosFromReply: (...a: unknown[]) => resolveHeldPhotosFromReply(...a),
}));
const openObligationIfOwed = vi.fn();
vi.mock("../src/email-handlers/open-obligation.js", () => ({
  openObligationIfOwed: (...a: unknown[]) => openObligationIfOwed(...a),
}));
const inserted: Array<Record<string, unknown>> = [];
const chain = { from: () => chain, where: () => chain, limit: async () => [] };
vi.mock("../src/db.js", () => ({
  getDb: () => ({
    select: () => chain,
    insert: () => ({
      values: async (v: Record<string, unknown>) => {
        inserted.push(v);
      },
    }),
  }),
}));

const { handle, firstLineOf } = await import("../src/email-handlers/correction.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const CTX: any = { sessionId: "s-1", senderTrust: "trusted", emailAuth: "pass" };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ENV: any = { DB: {} };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ROW: any = {
  id: "reply-1",
  subject: "Re: Your photos",
  bodyTextExcerpt:
    "the one in Freeport\n\nOn Tue, Meet Me at the Fair wrote:\n> Thanks — we received 3 photos",
  fromAddress: "jtarboxme@gmail.com",
  inReplyTo: "<hold@meetmeatthefair.com>",
  receivedAt: 1797900000,
};

beforeEach(() => {
  resolveHeldPhotosFromReply.mockReset();
  openObligationIfOwed.mockReset();
  openObligationIfOwed.mockResolvedValue("obligation-1");
  inserted.length = 0;
});

describe("OPE-1263 — the correction handler", () => {
  it("ACCEPTANCE: an unmatched hold reply gets the new kind, now, with the held count", async () => {
    resolveHeldPhotosFromReply.mockResolvedValue({
      unmatched: true,
      parentCount: 1,
      heldPhotoCount: 3,
    });
    const out = await handle(ENV, CTX, ROW);
    expect(out.replyKind).toBe("photo-intake-reply-unmatched");
    expect(out.replyParams).toMatchObject({ photoCount: 3, replyFirstLine: "the one in Freeport" });
    expect(out.skipAdminDecision).toBe(true);
    expect(out.resultingEventId).toBeUndefined();
  });

  it("a person still sees it: the correction row and the obligation are written", async () => {
    resolveHeldPhotosFromReply.mockResolvedValue({
      unmatched: true,
      parentCount: 1,
      heldPhotoCount: 3,
    });
    const out = await handle(ENV, CTX, ROW);
    expect(inserted.map((v) => v.action)).toContain("email.correction_request");
    expect(openObligationIfOwed).toHaveBeenCalledTimes(1);
    expect(out.crossingDestinationRef).toBe("obligation-1");
  });

  it("LANDMARK: a non-hold correction is untouched (correction-ack, admin pause kept)", async () => {
    resolveHeldPhotosFromReply.mockResolvedValue(null);
    const out = await handle(ENV, CTX, ROW);
    expect(out.replyKind).toBe("correction-ack");
    expect(out.skipAdminDecision).toBeUndefined();
  });

  it("a matched reply still resolves as photo-intake-resolved", async () => {
    resolveHeldPhotosFromReply.mockResolvedValue({
      event: { id: "e-1", name: "Freeport Fair", slug: "freeport-fair" },
      parentCount: 1,
      siblingCount: 0,
      resolvedParents: 1,
      attached: 3,
      failed: 0,
    });
    expect((await handle(ENV, CTX, ROW)).replyKind).toBe("photo-intake-resolved");
  });

  it("firstLineOf caps at 80 characters", () => {
    expect(firstLineOf("\n\n  hello  \nworld")).toBe("hello");
    const long = firstLineOf("x".repeat(200));
    expect(long.length).toBe(80);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("OPE-1263 — the copy and its registrations", () => {
  it("renders the approved copy", () => {
    const msg = buildReply("photo-intake-reply-unmatched", "j@example.com", {
      subject: "Your photos",
      photoCount: 3,
      replyFirstLine: "the one in Freeport",
    });
    expect(msg.subject).toBe("Re: Your photos");
    expect(msg.text).toContain(
      'Thanks — we got your reply, but we couldn\'t match "the one in Freeport" to a fair we list, so your 3 photos are still held.'
    );
    expect(msg.text).toContain(
      "1. Reply with the link to the event's page on meetmeatthefair.com (e.g. https://meetmeatthefair.com/events/fryeburg-fair/2026), or"
    );
    expect(msg.text).toContain("2. Reply with the fair's full name as it appears on our site, or");
    expect(msg.text).toContain("3. Resend the photos to photos+<event-slug>@meetmeatthefair.com.");
    expect(msg.text).toContain(
      "If the fair isn't on our site yet, just say so and we'll add it and attach your photos by hand."
    );
  });

  it("one photo reads singular", () => {
    const msg = buildReply("photo-intake-reply-unmatched", "j@example.com", {
      photoCount: 1,
      replyFirstLine: "x",
    });
    expect(msg.text).toContain("your 1 photo is still held.");
  });

  it("is exempt from the reply-to-own-ack rule (it is the answer the hold asked for)", () => {
    expect(ANSWERS_TO_OWN_AUTOMATIC_REPLY).toContain("photo-intake-reply-unmatched");
  });

  it("registers its photo-count claim", () => {
    expect(TEMPLATE_ASSERTIONS["photo-intake-reply-unmatched"]?.length).toBe(1);
  });
});
