/**
 * OPE-467 recheck (2026-12-23). The live `attachment_capture` block read 33
 * "unaccounted" attachments. Measured in prod, none of them was a live leak:
 *
 *   - 8 were on SPAM rows. Quarantine never runs capture, by policy, and wrote
 *     no skip either, so a policy decision read as a loss.
 *   - 27 were the 11 pre-capture rows the ticket was filed about (unrecoverable
 *     history, before skips were recorded on 2026-08-19).
 *   - and the reader double-counted 2 `ocr-skipped:` skips that describe files
 *     that WERE stored (OPE-1578), which is how 27 + 8 printed as 33.
 *
 * These tests pin the three corrections: the terminal rows record their skips,
 * the reader separates legacy from live, and a stored skip is not counted twice.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, type TestDb } from "./setup-db.js";
import { readAttachmentCapture } from "../src/tools/admin-data-health.js";
import { inboundEmails } from "../src/schema.js";
import {
  insertAuditNoopRow,
  insertSpamAuditRow,
  quarantinedAttachmentSkips,
} from "../src/email-handler.js";

let db: TestDb;
beforeEach(() => {
  ({ db } = createTestDb());
});

const ATTACHMENTS = [
  { filename: "Tender Request.pdf", mimeType: "application/pdf", content: new Uint8Array(1200) },
  { filename: null, mimeType: "", content: "hello" },
];

const signals = {
  authResultsRaw: null,
  spfResult: null,
  dkimResult: null,
  dmarcResult: null,
  senderAuth: "unknown" as const,
  fromDisplayName: null,
  replyTo: null,
  returnPath: null,
  sendingHost: null,
};

describe("quarantinedAttachmentSkips", () => {
  it("records one policy skip per attachment, indexed in arrival order", () => {
    const skips = JSON.parse(quarantinedAttachmentSkips(ATTACHMENTS)!);
    expect(skips).toEqual([
      {
        index: 0,
        name: "Tender-Request.pdf",
        mimeType: "application/pdf",
        size: 1200,
        reason: "not-captured:quarantined",
      },
      {
        index: 1,
        name: "attachment-1",
        mimeType: "application/octet-stream",
        size: 5,
        reason: "not-captured:quarantined",
      },
    ]);
  });

  it("is null when there is nothing to record", () => {
    expect(quarantinedAttachmentSkips([])).toBeNull();
  });
});

describe("terminal rows account for the attachments they did not capture", () => {
  it("a spam-quarantined row carries its skips", async () => {
    await insertSpamAuditRow(db as never, {
      env: { DB: {} } as never,
      sessionId: "s",
      fromAddr: "lucy@example.cn",
      toAddr: "hello@meetmeatthefair.com",
      subject: "Tender Request",
      bodyTextExcerpt: "x",
      bodyTextStored: "x",
      bodyHtmlStored: null,
      bodyCaptureMeta: null,
      senderSignals: signals,
      senderIdentity: {} as never,
      threadColumns: {} as never,
      message: { rawSize: 9000 } as never,
      parsed: { messageId: "<t@x>" } as never,
      attachmentCount: ATTACHMENTS.length,
      attachments: ATTACHMENTS,
      routing: { aggregateConfidence: 0.98, spamRationale: "trade spam" } as never,
    });
    const [row] = await db.select().from(inboundEmails);
    expect(row.attachmentRefs).toBeNull();
    const skips = JSON.parse(row.attachmentSkips!);
    expect(skips).toHaveLength(row.attachmentCount!);
    expect(skips.every((k: { reason: string }) => k.reason === "not-captured:quarantined")).toBe(
      true
    );
  });

  it("an audit-noop / held row carries its skips", async () => {
    await insertAuditNoopRow(db as never, {
      fromAddr: "noreply@example.com",
      toAddr: "submit@meetmeatthefair.com",
      subject: "Your receipt",
      bodyTextExcerpt: "x",
      bodyTextStored: "x",
      bodyHtmlStored: null,
      bodyCaptureMeta: null,
      senderSignals: signals,
      senderIdentity: {} as never,
      threadColumns: {} as never,
      attachmentCount: 1,
      attachments: ATTACHMENTS.slice(0, 1),
      rawSize: 1,
      messageId: "<r@x>",
      reason: "automated",
    });
    const [row] = await db.select().from(inboundEmails);
    expect(JSON.parse(row.attachmentSkips!)).toHaveLength(1);
  });
});

describe("attachment_capture separates legacy history from a live leak", () => {
  function seed(
    id: string,
    over: Partial<typeof inboundEmails.$inferInsert> & { receivedAt: Date; attachmentCount: number }
  ) {
    db.insert(inboundEmails)
      .values({
        id,
        fromAddress: "a@b.c",
        toAddress: "submit@meetmeatthefair.com",
        intent: "new_event",
        status: "replied",
        createdAt: over.receivedAt,
        ...over,
      } as never)
      .run();
  }
  const key = (i: number) => ({ key: `inbound-attachments/g/${i}-a.pdf` });

  const captureBlock = () => readAttachmentCapture(db as never);

  it("pre-capture loss is legacy, a spam row is quarantined, and live is 0", async () => {
    // 2026-06-29: six claimed, none stored, before capture existed.
    seed("legacy", { receivedAt: new Date("2026-06-29T12:00:00Z"), attachmentCount: 6 });
    // 2026-12-16: a spam row from before this fix — no refs, no skips.
    seed("spam", {
      receivedAt: new Date("2026-12-16T12:00:00Z"),
      attachmentCount: 2,
      intent: "spam",
      status: "forwarded",
    });
    // A live row with one stored-and-ocr-skipped file (OPE-1578): 2 claimed,
    // 2 stored, and the skip that describes a STORED file must not count again.
    seed("live", {
      receivedAt: new Date("2026-12-20T12:00:00Z"),
      attachmentCount: 2,
      attachmentRefs: JSON.stringify([key(0), key(1)]),
      attachmentSkips: JSON.stringify([{ index: 1, reason: "ocr-skipped:over-count-cap" }]),
    });
    const lane = (await captureBlock()).find((r) => r.lane === "submit@meetmeatthefair.com")!;
    expect(lane.unaccounted).toBe(6);
    expect(lane.unaccounted_live).toBe(0);
    expect(Number(lane.legacy_quarantined)).toBe(2);
  });

  it("a genuinely lost attachment on a live row still shows as live", async () => {
    seed("leak", {
      receivedAt: new Date("2026-12-20T12:00:00Z"),
      attachmentCount: 3,
      attachmentRefs: JSON.stringify([key(0)]),
      attachmentSkips: JSON.stringify([{ index: 1, reason: "too-large" }]),
    });
    const lane = (await captureBlock()).find((r) => r.lane === "submit@meetmeatthefair.com")!;
    expect(lane.unaccounted_live).toBe(1);
  });
});
