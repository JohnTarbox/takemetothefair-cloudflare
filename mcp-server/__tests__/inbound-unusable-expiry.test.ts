/**
 * OPE-1903 — close unusable inbound emails after 60 days (John, 2026-12-22).
 *
 * Runs the REAL predicate and the REAL writes against real rows. The ticket's
 * acceptance 5 asks for exactly this drive: a 59-day row and an
 * `awaiting_human` row survive, a 61-day matching row closes.
 */
import { describe, expect, it, beforeEach } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./setup-db.js";
import {
  expireUnusableInbound,
  REOPEN_EXPIRED_INBOUND_SQL,
  MAX_EXPIRES_PER_RUN,
} from "../src/inbound/unusable-expiry.js";
import {
  salvageCandidateWhere,
  reconcileInboundExceptions,
} from "../src/inbound-exception-notice.js";
import { adminActions, inboundEmails } from "../src/schema.js";

const NOW = new Date("2026-12-25T06:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (d: number) => new Date(NOW.getTime() - d * DAY);

let db: TestDb;
let raw: ReturnType<typeof createTestDb>["raw"];
beforeEach(() => {
  ({ db, raw } = createTestDb());
});

let seq = 0;
async function insertRow(over: Partial<typeof inboundEmails.$inferInsert> = {}): Promise<string> {
  seq += 1;
  const id = `row-${seq}`;
  await db.insert(inboundEmails).values({
    id,
    fromAddress: "someone@example.com",
    toAddress: "submit@meetmeatthefair.com",
    subject: `subject ${seq}`,
    intent: "submit",
    status: "replied",
    replyKind: "no-url",
    resultingEventId: null,
    bodyText: `body ${seq}`,
    receivedAt: daysAgo(61),
    createdAt: daysAgo(61),
    ...over,
  } as typeof inboundEmails.$inferInsert);
  return id;
}

async function statusOf(id: string): Promise<string | undefined> {
  const [r] = await db
    .select({ status: inboundEmails.status })
    .from(inboundEmails)
    .where(eq(inboundEmails.id, id));
  return r?.status;
}

describe("the 60-day boundary (acceptance 5, driven to failure)", () => {
  it("closes a 61-day matching row and leaves a 59-day one", async () => {
    const old = await insertRow({ receivedAt: daysAgo(61) });
    const young = await insertRow({ receivedAt: daysAgo(59) });
    const r = await expireUnusableInbound(db, NOW);
    expect(r).toEqual({ candidates: 1, closed: 1, skippedMoved: 0 });
    expect(await statusOf(old)).toBe("expired");
    expect(await statusOf(young)).toBe("replied");
  });

  it("never touches awaiting_human, however old", async () => {
    const asked = await insertRow({ status: "awaiting_human", receivedAt: daysAgo(400) });
    const r = await expireUnusableInbound(db, NOW);
    expect(r.closed).toBe(0);
    expect(await statusOf(asked)).toBe("awaiting_human");
  });

  it("closes each of the four reply kinds, and only those", async () => {
    const ids = await Promise.all(
      ["no-url", "no-url-prose-failed", "unfetchable-url", "extract-failed"].map((k) =>
        insertRow({ replyKind: k })
      )
    );
    const other = await insertRow({ replyKind: "support-ack" });
    const photo = await insertRow({ replyKind: "photo-intake-unresolved" });
    const r = await expireUnusableInbound(db, NOW);
    expect(r.closed).toBe(4);
    for (const id of ids) expect(await statusOf(id)).toBe("expired");
    expect(await statusOf(other)).toBe("replied");
    expect(await statusOf(photo)).toBe("replied");
  });

  it("leaves a row that produced an event, and already-disposed / in-flight rows", async () => {
    const withEvent = await insertRow({ resultingEventId: "evt-1" });
    const rejected = await insertRow({ status: "rejected" });
    const processing = await insertRow({ status: "processing" });
    const failed = await insertRow({ status: "failed", replyKind: "extract-failed" });
    const r = await expireUnusableInbound(db, NOW);
    expect(r.closed).toBe(1);
    expect(await statusOf(withEvent)).toBe("replied");
    expect(await statusOf(rejected)).toBe("rejected");
    expect(await statusOf(processing)).toBe("processing");
    expect(await statusOf(failed)).toBe("expired");
  });
});

describe("logged reason and readability (acceptance 1)", () => {
  it("writes one audit row with the reason, the time and the previous status; the body stays", async () => {
    const id = await insertRow({ status: "failed", replyKind: "unfetchable-url" });
    await expireUnusableInbound(db, NOW);
    const audits = await db.select().from(adminActions).where(eq(adminActions.targetId, id));
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe("inbound.expired");
    expect(audits[0].targetType).toBe("inbound_email");
    expect(audits[0].createdAt.getTime()).toBe(NOW.getTime());
    const payload = JSON.parse(audits[0].payloadJson ?? "{}");
    expect(payload).toMatchObject({
      reason: "expired:60d-no-event",
      previousStatus: "failed",
      replyKind: "unfetchable-url",
      ruleDays: 60,
    });
    const [row] = await db.select().from(inboundEmails).where(eq(inboundEmails.id, id));
    expect(row.bodyText).toBe(`body ${seq}`);
    expect(row.replyKind).toBe("unfetchable-url");
  });

  it("is idempotent: a second run closes nothing and writes no second audit row", async () => {
    await insertRow();
    await expireUnusableInbound(db, NOW);
    const again = await expireUnusableInbound(db, NOW);
    expect(again).toEqual({ candidates: 0, closed: 0, skippedMoved: 0 });
    const [{ n }] = await db.select({ n: sql<number>`count(*)` }).from(adminActions);
    expect(n).toBe(1);
  });
});

describe("reversible (acceptance 2)", () => {
  it("the documented SQL restores the previous status, and the next pass does not re-close it", async () => {
    const id = await insertRow({ status: "failed", replyKind: "no-url-prose-failed" });
    await expireUnusableInbound(db, NOW);
    expect(await statusOf(id)).toBe("expired");

    const info = raw.prepare(REOPEN_EXPIRED_INBOUND_SQL).run(id);
    expect(info.changes).toBe(1);
    expect(await statusOf(id)).toBe("failed");

    const next = await expireUnusableInbound(db, NOW);
    expect(next.closed).toBe(0);
    expect(await statusOf(id)).toBe("failed");
  });
});

describe("the triage digest stops counting closed rows (acceptance 4)", () => {
  async function candidateCount(): Promise<number> {
    const rows = await db
      .select({ n: sql<number>`count(*)` })
      .from(inboundEmails)
      .where(salvageCandidateWhere);
    return rows[0]?.n ?? 0;
  }

  it("drops both shapes the digest counted: failed submit, and replied no-url-prose-failed", async () => {
    await insertRow({ status: "failed", intent: "submit", replyKind: "extract-failed" });
    await insertRow({ status: "replied", replyKind: "no-url-prose-failed" });
    expect(await candidateCount()).toBe(2);

    const r = await reconcileInboundExceptions(db as never, NOW, db as never);
    expect(r.autoExpired).toBe(2);
    expect(await candidateCount()).toBe(0);
  });

  it("still counts a qualifying-shape row younger than 60 days", async () => {
    await insertRow({
      status: "failed",
      intent: "submit",
      replyKind: "extract-failed",
      receivedAt: daysAgo(10),
    });
    await reconcileInboundExceptions(db as never, NOW, db as never);
    expect(await candidateCount()).toBe(1);
  });
});

describe("per-run cap", () => {
  it("is a sane bound above today's backlog", () => {
    expect(MAX_EXPIRES_PER_RUN).toBeGreaterThanOrEqual(100);
  });
});
