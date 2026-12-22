/**
 * OPE-254 Defect 2 + rescue — recover held `photo-intake-unresolved` batches.
 *   - threading parse + held-parent lookup
 *   - target-event resolution from a reply (URL / prose name)
 *   - attach + idempotency (resulting_event_id guard)
 *   - the reply→resolve orchestration + trust gate
 */
import { describe, it, expect } from "vitest";
import {
  parseThreadMessageIds,
  findHeldPhotoParents,
  resolveTargetEventFromReply,
  resolveHeldPhotoEmail,
  resolveHeldPhotosFromReply,
} from "../src/photo/resolve-held-photos.js";
import type { Db } from "../src/db.js";
import type { HandlerCtx } from "../src/email-handlers/types.js";
import type { InboundEmail } from "@takemetothefair/db-schema";
import { createTestDb, CapturingMcpServer } from "./setup-db.js";
import { registerResolveHeldPhotosTool } from "../src/tools/admin-resolve-held-photos.js";
import { events, promoters, inboundEmails } from "../src/schema.js";
import { eq } from "drizzle-orm";

const MSG_A = "<CAEv_qq=MjVUoEfkE52ObrxUUMALZGB@mail.gmail.com>";
const MSG_B = "<CAEv_qq_second_held_msg@mail.gmail.com>";
const SENDER = "jtarboxme@gmail.com";

/** Mock env: R2 returns bytes, main app accepts the upload. */
function mockAttachEnv(opts: { missingObject?: boolean; uploadFails?: boolean } = {}) {
  const uploads: string[] = [];
  return {
    env: {
      VENDOR_ASSETS: {
        get: async (_key: string) =>
          opts.missingObject
            ? null
            : {
                arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
                httpMetadata: { contentType: "image/jpeg" },
              },
      } as unknown as R2Bucket,
      MAIN_APP: {
        fetch: async (req: Request) => {
          uploads.push(req.url);
          return new Response("{}", { status: opts.uploadFails ? 500 : 200 });
        },
      },
      MAIN_APP_URL: "https://app.test",
      INTERNAL_API_KEY: "k",
    },
    uploads,
  };
}

const imageRefsJson = (keys: string[]) =>
  JSON.stringify(
    keys.map((k, i) => ({ key: k, name: `p${i}.jpg`, mimeType: "image/jpeg", size: 10 }))
  );

async function seedEvent(db: Db) {
  await db.insert(promoters).values({
    id: "p1",
    companyName: "Waterford Agricultural Society",
    slug: "waterford-ag" as never,
  } as never);
  await db.insert(events).values({
    id: "evt-waterford",
    name: "Waterford World's Fair",
    slug: "waterford-worlds-fair" as never,
    promoterId: "p1",
    status: "APPROVED",
    startDate: new Date("2026-07-17T00:00:00Z"),
    endDate: new Date("2026-07-19T00:00:00Z"),
  } as never);
}

/** Insert a held photo-intake-unresolved parent row. */
async function seedHeldParent(
  db: Db,
  over: Partial<Record<string, unknown>> = {}
): Promise<string> {
  const id = (over.id as string) ?? crypto.randomUUID();
  await db.insert(inboundEmails).values({
    id,
    receivedAt: new Date(),
    fromAddress: SENDER,
    toAddress: "photos@meetmeatthefair.com",
    intent: "photo_intake",
    status: "replied",
    replyKind: "photo-intake-unresolved",
    resultingEventId: null,
    messageId: MSG_A,
    attachmentRefs: imageRefsJson(["inbound-attachments/g1/a.jpg"]),
    attachmentCount: 1,
    createdAt: new Date(),
    ...over,
  } as never);
  return id;
}

describe("parseThreadMessageIds (OPE-254)", () => {
  it("pulls <ids> from In-Reply-To and References, deduped", () => {
    expect(parseThreadMessageIds(MSG_A, `${MSG_A} ${MSG_B}`)).toEqual([MSG_A, MSG_B]);
  });
  it("returns [] when both headers are null/empty", () => {
    expect(parseThreadMessageIds(null, null)).toEqual([]);
    expect(parseThreadMessageIds("no angle brackets here", "")).toEqual([]);
  });
});

describe("findHeldPhotoParents (OPE-254, real SQLite)", () => {
  it("matches only unresolved held rows from the same sender", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    const MSG_C = "<CAEv_qq_third@mail.gmail.com>";
    const held = await seedHeldParent(d, { id: "held-1", messageId: MSG_A });
    // In the thread but already resolved → excluded by resulting_event_id.
    await seedHeldParent(d, { id: "resolved", messageId: MSG_B, resultingEventId: "x" });
    // In the thread but a different sender → excluded by from_address.
    await seedHeldParent(d, { id: "other", messageId: MSG_C, fromAddress: "someone@else.com" });

    const rows = await findHeldPhotoParents(d, [MSG_A, MSG_B, MSG_C], SENDER);
    expect(rows.map((r) => r.id)).toEqual([held]);
  });
  it("returns [] for no message ids", async () => {
    const { db } = createTestDb();
    expect(await findHeldPhotoParents(db as unknown as Db, [], SENDER)).toEqual([]);
  });
});

describe("resolveTargetEventFromReply (OPE-254, real SQLite)", () => {
  it("resolves a pasted /events/<slug> URL in the body", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    await seedEvent(d);
    const ev = await resolveTargetEventFromReply(
      d,
      "Re: your message",
      "It's this one: https://meetmeatthefair.com/events/waterford-worlds-fair"
    );
    expect(ev?.id).toBe("evt-waterford");
  });
  it("resolves the fair NAMED in prose", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    await seedEvent(d);
    const ev = await resolveTargetEventFromReply(
      d,
      "Re: your message",
      "The fair is the Waterford Worlds Fair"
    );
    expect(ev?.id).toBe("evt-waterford");
  });
  it("returns null when nothing names a known fair", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    await seedEvent(d);
    expect(await resolveTargetEventFromReply(d, "Re: your message", "thanks!")).toBeNull();
  });
});

describe("resolveHeldPhotoEmail (OPE-254)", () => {
  it("attaches photos and marks the row resolved", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    const id = await seedHeldParent(d);
    const { env, uploads } = mockAttachEnv();
    const row = { id, attachmentRefs: imageRefsJson(["k1"]), resultingEventId: null };
    const res = await resolveHeldPhotoEmail(env, d, row, "evt-waterford");
    expect(res).toMatchObject({ attached: 1, failed: 0, skipped: false });
    expect(uploads).toHaveLength(1);
    const [after] = await d.select().from(inboundEmails).where(eq(inboundEmails.id, id));
    expect(after.resultingEventId).toBe("evt-waterford");
  });

  it("skips an already-resolved row (idempotent)", async () => {
    const { db } = createTestDb();
    const { env, uploads } = mockAttachEnv();
    const res = await resolveHeldPhotoEmail(
      env,
      db as unknown as Db,
      { id: "x", attachmentRefs: imageRefsJson(["k1"]), resultingEventId: "already" },
      "evt-waterford"
    );
    expect(res).toMatchObject({ skipped: true, reason: "already-resolved" });
    expect(uploads).toHaveLength(0);
  });

  it("skips a row with no image attachments without marking it resolved", async () => {
    const { db } = createTestDb();
    const { env } = mockAttachEnv();
    const res = await resolveHeldPhotoEmail(
      env,
      db as unknown as Db,
      { id: "x", attachmentRefs: null, resultingEventId: null },
      "evt-waterford"
    );
    expect(res).toMatchObject({ skipped: true, reason: "no-image-attachments" });
  });

  it("leaves the row UNRESOLVED when every attach fails (retryable)", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    const id = await seedHeldParent(d);
    const { env } = mockAttachEnv({ missingObject: true });
    const res = await resolveHeldPhotoEmail(
      env,
      d,
      { id, attachmentRefs: imageRefsJson(["k1"]), resultingEventId: null },
      "evt-waterford"
    );
    expect(res.attached).toBe(0);
    expect(res.skipped).toBe(false);
    const [after] = await d.select().from(inboundEmails).where(eq(inboundEmails.id, id));
    expect(after.resultingEventId).toBeNull();
  });
});

describe("resolveHeldPhotosFromReply (OPE-254)", () => {
  const trusted: HandlerCtx = { sessionId: "wf", senderTrust: "trusted", emailAuth: "pass" };

  const replyRow = (over: Partial<Record<string, unknown>> = {}): InboundEmail =>
    ({
      id: "reply-1",
      fromAddress: SENDER,
      subject: "Re: your message",
      bodyTextExcerpt: "The fair is the Waterford Worlds Fair",
      inReplyTo: MSG_A,
      emailReferences: MSG_A,
      ...over,
    }) as unknown as InboundEmail;

  it("resolves the held batch a trusted reply threads to + names", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    await seedEvent(d);
    await seedHeldParent(d, { id: "held-1", messageId: MSG_A });
    const { env, uploads } = mockAttachEnv();

    const outcome = await resolveHeldPhotosFromReply(env, d, trusted, replyRow());
    expect(outcome).not.toBeNull();
    expect(outcome!.event.id).toBe("evt-waterford");
    expect(outcome!.resolvedParents).toBe(1);
    expect(outcome!.attached).toBe(1);
    expect(uploads).toHaveLength(1);
    const [after] = await d.select().from(inboundEmails).where(eq(inboundEmails.id, "held-1"));
    expect(after.resultingEventId).toBe("evt-waterford");
  });

  it("returns null for an untrusted sender (falls through to normal correction)", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    await seedEvent(d);
    await seedHeldParent(d, { id: "held-1", messageId: MSG_A });
    const { env } = mockAttachEnv();
    const untrusted: HandlerCtx = { sessionId: "wf", senderTrust: "unknown", emailAuth: "pass" };
    expect(await resolveHeldPhotosFromReply(env, d, untrusted, replyRow())).toBeNull();
  });

  it("returns null when the reply threads to no held parent", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    await seedEvent(d);
    const { env } = mockAttachEnv();
    expect(
      await resolveHeldPhotosFromReply(
        env,
        d,
        trusted,
        replyRow({ inReplyTo: MSG_B, emailReferences: MSG_B })
      )
    ).toBeNull();
  });

  it("OPE-1263: threaded but naming no known fair → `unmatched`, photos still held, nothing attached", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    await seedEvent(d);
    await seedHeldParent(d, { id: "held-1", messageId: MSG_A });
    const { env, uploads } = mockAttachEnv();
    const out = await resolveHeldPhotosFromReply(
      env,
      d,
      trusted,
      replyRow({ bodyTextExcerpt: "thanks!" })
    );
    expect(out).toEqual({ unmatched: true, parentCount: 1, heldPhotoCount: 1 });
    expect(uploads).toEqual([]);
  });
});

/**
 * OPE-254 — one reply answers the whole burst. Specimen 2026-10-01: six photos
 * held 15:15–15:17Z, one reply at 15:20Z, five left behind.
 */
describe("a reply also resolves the other holds from the same burst (OPE-254)", () => {
  const trusted: HandlerCtx = { sessionId: "wf", senderTrust: "trusted", emailAuth: "pass" };
  const at = (hms: string) => new Date(`2026-10-01T${hms}Z`);
  const reply = (over: Partial<Record<string, unknown>> = {}) =>
    ({
      id: "reply-1",
      fromAddress: SENDER,
      subject: "Re: your message",
      bodyTextExcerpt: "The fair is the Waterford Worlds Fair",
      inReplyTo: MSG_A,
      emailReferences: MSG_A,
      receivedAt: at("15:20:29"),
      ...over,
    }) as unknown as InboundEmail;
  const hold = (d: Db, id: string, hms: string, over: Partial<Record<string, unknown>> = {}) =>
    seedHeldParent(d, { id, messageId: `<${id}@mail>`, receivedAt: at(hms), ...over });
  const eventOf = async (d: Db, id: string) =>
    (await d.select().from(inboundEmails).where(eq(inboundEmails.id, id)))[0].resultingEventId;

  async function setup() {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    await seedEvent(d);
    await hold(d, "parent", "15:16:00", { messageId: MSG_A });
    return { d, ...mockAttachEnv() };
  }

  it("attaches all six photos of the specimen burst from one reply", async () => {
    const { d, env, uploads } = await setup();
    const siblings = ["15:15:02", "15:15:30", "15:16:20", "15:16:45", "15:17:10"];
    for (const [i, t] of siblings.entries()) await hold(d, `sib-${i}`, t);

    const out = await resolveHeldPhotosFromReply(env, d, trusted, reply());

    expect(out).toMatchObject({
      parentCount: 1,
      siblingCount: 5,
      resolvedParents: 6,
      attached: 6,
      failed: 0,
    });
    expect(uploads).toHaveLength(6);
    for (const i of siblings.keys()) expect(await eventOf(d, `sib-${i}`)).toBe("evt-waterford");
  });

  it("takes holds up to the window's edge and none past it, on both sides", async () => {
    const { d, env } = await setup();
    await hold(d, "early-in", "15:11:00");
    await hold(d, "late-in", "15:21:00");
    await hold(d, "early-out", "15:10:59");
    await hold(d, "late-out", "15:21:01");

    await resolveHeldPhotosFromReply(env, d, trusted, reply());

    expect(await eventOf(d, "early-in")).toBe("evt-waterford");
    expect(await eventOf(d, "late-in")).toBe("evt-waterford");
    expect(await eventOf(d, "early-out")).toBeNull();
    expect(await eventOf(d, "late-out")).toBeNull();
  });

  it("leaves other senders, other lanes and already-resolved holds alone", async () => {
    const { d, env, uploads } = await setup();
    await hold(d, "other-sender", "15:16:10", { fromAddress: "someone@else.com" });
    await hold(d, "other-lane", "15:16:10", { replyKind: "photo-intake-ack" });
    await hold(d, "done", "15:16:10", { resultingEventId: "evt-else", photosStored: 1 });

    const out = await resolveHeldPhotosFromReply(env, d, trusted, reply());

    expect(out).toMatchObject({ siblingCount: 0, attached: 1 });
    expect(uploads).toHaveLength(1);
    expect(await eventOf(d, "other-sender")).toBeNull();
    expect(await eventOf(d, "other-lane")).toBeNull();
    expect(await eventOf(d, "done")).toBe("evt-else");
  });

  it("with two threaded parents hours apart, skips a hold in the gap between them", async () => {
    const { d, env } = await setup();
    await hold(d, "parent-2", "18:00:00", { messageId: MSG_B });
    await hold(d, "gap", "16:30:00");
    await hold(d, "near-second", "18:02:00");

    const out = await resolveHeldPhotosFromReply(
      env,
      d,
      trusted,
      reply({ emailReferences: `${MSG_A} ${MSG_B}` })
    );

    expect(out).toMatchObject({ parentCount: 2, siblingCount: 1 });
    expect(await eventOf(d, "near-second")).toBe("evt-waterford");
    expect(await eventOf(d, "gap")).toBeNull();
  });

  it("a reply that threads to no hold resolves nothing, however close in time", async () => {
    const { d, env, uploads } = await setup();
    const out = await resolveHeldPhotosFromReply(
      env,
      d,
      trusted,
      reply({ inReplyTo: MSG_B, emailReferences: MSG_B })
    );
    expect(out).toBeNull();
    expect(uploads).toHaveLength(0);
  });
});

/**
 * OPE-551 — resolving a held photo must leave the row's STATE honest, not just
 * its data.
 *
 * `resolveHeldPhotoEmail` wrote `resulting_event_id` and `photos_stored` and
 * left `status='failed'` in place, so an email whose photo had just been
 * delivered still counted as stuck. `oldest_failed_days` — described on its own
 * PR as "the number that says somebody has to act" — reported it as 16 days
 * overdue.
 *
 * The daily exception rail does eventually reconcile this (`failed` + a
 * resulting event → `salvaged`), so the reported PERMANENT wrong number was not
 * right. But "eventually" is up to 24 hours, and for that window the
 * purpose-built recovery tool leaves the ledger contradicting itself.
 *
 * The second test is the one that matters more: the flip must NOT fire on rows
 * that never failed.
 */
describe("resolveHeldPhotoEmail — status reconciliation (OPE-551)", () => {
  const REFS = imageRefsJson(["k1"]);
  const row = (id: string) => ({ id, attachmentRefs: REFS, resultingEventId: null });
  const statusOf = async (d: Db, id: string) =>
    (await d.select().from(inboundEmails).where(eq(inboundEmails.id, id)))[0];

  it("clears a FAILED status when the photo actually attaches", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    const id = await seedHeldParent(d, { status: "failed", error: "D1_ERROR: boom" });
    const { env } = mockAttachEnv();

    const res = await resolveHeldPhotoEmail(env, d, row(id), "evt-waterford");
    expect(res.attached).toBe(1);

    const after = await statusOf(d, id);
    expect(after.status).toBe("salvaged");
    expect(after.resultingEventId).toBe("evt-waterford");
  });

  it("does NOT overwrite a status that was never 'failed'", async () => {
    // The guard that keeps this from being a different lie. A photo held only
    // because the event was ambiguous sits at 'replied', and stamping
    // 'salvaged' over it would misreport a row that never failed.
    const { db } = createTestDb();
    const d = db as unknown as Db;
    const id = await seedHeldParent(d, { status: "replied" });
    const { env } = mockAttachEnv();

    await resolveHeldPhotoEmail(env, d, row(id), "evt-waterford");

    expect((await statusOf(d, id)).status).toBe("replied");
  });

  it("leaves a FAILED row alone when nothing attaches", async () => {
    // A total attach failure must stay visible for retry — clearing the status
    // here would hide a row that genuinely still needs work.
    const { db } = createTestDb();
    const d = db as unknown as Db;
    const id = await seedHeldParent(d, { status: "failed" });
    const { env } = mockAttachEnv({ missingObject: true });

    const res = await resolveHeldPhotoEmail(env, d, row(id), "evt-waterford");
    expect(res.attached).toBe(0);

    const after = await statusOf(d, id);
    expect(after.status).toBe("failed");
    expect(after.resultingEventId).toBeNull();
  });

  it("preserves `error` — the record of WHY it failed is not noise", async () => {
    // Deliberately not cleared, against the ticket's scope-3 suggestion. The
    // row genuinely did fail and was then salvaged: `status` is the state field
    // and is now correct, while `error` is the only surviving diagnostic of the
    // cause. OPE-404's investigation depended on exactly this text.
    const { db } = createTestDb();
    const d = db as unknown as Db;
    const id = await seedHeldParent(d, {
      status: "failed",
      error: "D1_ERROR: pattern too complex",
    });
    const { env } = mockAttachEnv();

    await resolveHeldPhotoEmail(env, d, row(id), "evt-waterford");

    expect((await statusOf(d, id)).error).toContain("pattern too complex");
  });
});

/**
 * OPE-1079 side finding — `resolve_held_photos` does not flip `reply_kind`.
 *
 * After the 2026-09-18 rescue the four New Portland rows still read
 * `photo-intake-unresolved`; only `resulting_event_id` and `photos_stored=1`
 * changed. The question was whether a second run (or a later drain that
 * selects by reply_kind) would re-attach and duplicate gallery rows — which
 * nobody could test live, because gallery photos cannot be deleted over MCP.
 *
 * Proven here through the TOOL, end to end, on the row exactly as the first
 * run leaves it in the DB (not a hand-built row): the re-run uploads nothing,
 * even when it names a different event, and the reply→resolve lookup no
 * longer sees the row as a held parent. No code change was needed: the guard
 * is `alreadyAttached()` (photos_stored > 0) plus `findHeldPhotoParents`'
 * `resulting_event_id IS NULL`; reply_kind is never the idempotency key.
 */
describe("resolve_held_photos re-run on an already-resolved email is a no-op (OPE-1079)", () => {
  async function invokeTool(server: CapturingMcpServer, args: Record<string, unknown>) {
    const res = (await server.invoke("resolve_held_photos", args)) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(res.isError).toBeFalsy();
    return JSON.parse(res.content[0].text) as {
      totalAttached: number;
      results: Array<{ id: string; skipped?: boolean; reason?: string; attached?: number }>;
    };
  }

  it("second run attaches nothing, reply_kind unchanged, and the row is no longer a held parent", async () => {
    const { db } = createTestDb();
    const d = db as unknown as Db;
    await seedEvent(d);
    await d.insert(events).values({
      id: "evt-other",
      name: "Some Other Fair",
      slug: "some-other-fair" as never,
      promoterId: "p1",
      status: "APPROVED",
      startDate: new Date("2026-07-17T00:00:00Z"),
      endDate: new Date("2026-07-19T00:00:00Z"),
    } as never);
    const id = await seedHeldParent(d, {
      attachmentRefs: imageRefsJson([
        "inbound-attachments/g1/a.jpg",
        "inbound-attachments/g1/b.jpg",
      ]),
      attachmentCount: 2,
    });
    const { env, uploads } = mockAttachEnv();
    const server = new CapturingMcpServer();
    registerResolveHeldPhotosTool(server as never, d, { role: "ADMIN" } as never, env as never);

    const first = await invokeTool(server, { email_ids: [id], event_id: "evt-waterford" });
    expect(first.totalAttached).toBe(2);
    expect(uploads).toHaveLength(2);

    const [afterFirst] = await d.select().from(inboundEmails).where(eq(inboundEmails.id, id));
    expect(afterFirst).toMatchObject({
      replyKind: "photo-intake-unresolved", // the side finding — still not flipped
      resultingEventId: "evt-waterford",
      photosStored: 2,
    });

    const again = await invokeTool(server, { email_ids: [id], event_id: "evt-waterford" });
    expect(again.totalAttached).toBe(0);
    expect(again.results[0]).toMatchObject({ skipped: true, reason: "already-resolved" });

    // Naming a DIFFERENT event must not move or duplicate the photos either.
    const elsewhere = await invokeTool(server, { email_ids: [id], event_id: "evt-other" });
    expect(elsewhere.totalAttached).toBe(0);
    expect(elsewhere.results[0]).toMatchObject({ skipped: true, reason: "already-resolved" });

    expect(uploads).toHaveLength(2); // nothing after the first run

    const [afterAll] = await d.select().from(inboundEmails).where(eq(inboundEmails.id, id));
    expect(afterAll.resultingEventId).toBe("evt-waterford");
    expect(afterAll.photosStored).toBe(2);

    // A later reply threading to it finds no held parent → no re-attach path.
    expect(await findHeldPhotoParents(d, [MSG_A], SENDER)).toEqual([]);
  });
});
