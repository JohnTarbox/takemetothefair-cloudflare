/**
 * OPE-1605 gap 5 — has this draft's message already reached the person?
 *
 * `cfb242dd` sat approved for 74 days after the same subject was delivered to
 * the same address by `email:vendor-outreach`. Nothing on the draft said so, and
 * approving it would have sent the message a second time.
 *
 * Recipient + subject alone over-matches: every turn of a "Re:" conversation
 * shares both. So a reply counts only sends made AFTER it was composed, while a
 * new message counts any earlier send too. Automatic acks never count — they do
 * not say what the draft says.
 */
import { and, eq, or, sql } from "drizzle-orm";
import { emailSendLedger } from "./schema.js";
import type { Db } from "./db.js";
import { MANUAL_REPLY_SOURCE, recipientAddresses } from "./support-obligations-close.js";

/** One bound parameter per address, well under D1's 100-parameter cap. */
const ADDRESSES_PER_QUERY = 50;

const REPLY_PREFIX = /^\s*(?:(?:re|fwd?)\s*:\s*)+/i;

export interface DraftToCheck {
  id: string;
  toAddress: string;
  subject: string;
  composedAt: Date | null;
  inboundEmailId: string | null;
  sentMessageId: string | null;
}

export interface AlreadySent {
  ledger_message_id: string;
  source: string | null;
  subject: string | null;
  sent_at: string;
}

const subjectKey = (s: string | null | undefined) =>
  (s ?? "").replace(REPLY_PREFIX, "").replace(/\s+/g, " ").trim().toLowerCase();

/** `reply:*` is an automatic ack, except the one source a person writes. */
const isAutomaticAck = (source: string | null) =>
  !!source?.startsWith("reply:") && source !== MANUAL_REPLY_SOURCE;

/** Per draft id, the sends that already delivered its subject, newest first. */
export async function findAlreadySent(
  db: Db,
  drafts: DraftToCheck[]
): Promise<Map<string, AlreadySent[]>> {
  const found = new Map<string, AlreadySent[]>();
  const addresses = [...new Set(drafts.flatMap((d) => recipientAddresses(d.toAddress)))];

  const sends = [];
  for (let i = 0; i < addresses.length; i += ADDRESSES_PER_QUERY) {
    // instr, not LIKE: D1 caps a LIKE pattern at 50 bytes. The recipient may be
    // a list or "Name <addr>", so the exact match happens below.
    const chunk = addresses.slice(i, i + ADDRESSES_PER_QUERY);
    sends.push(
      ...(await db
        .select({
          messageId: emailSendLedger.messageId,
          sentAt: emailSendLedger.sentAt,
          recipient: emailSendLedger.recipient,
          source: emailSendLedger.source,
          subject: emailSendLedger.subject,
        })
        .from(emailSendLedger)
        .where(
          and(
            eq(emailSendLedger.status, "sent"),
            or(...chunk.map((a) => sql`instr(lower(${emailSendLedger.recipient}), ${a}) > 0`))
          )
        ))
    );
  }

  for (const d of drafts) {
    const key = subjectKey(d.subject);
    if (!key) continue;
    const to = new Set(recipientAddresses(d.toAddress));
    const isReply = !!d.inboundEmailId || REPLY_PREFIX.test(d.subject);
    const matches = new Map<string, (typeof sends)[number]>();
    for (const s of sends) {
      if (s.messageId === d.sentMessageId || isAutomaticAck(s.source)) continue;
      if (subjectKey(s.subject) !== key) continue;
      if (!recipientAddresses(s.recipient).some((a) => to.has(a))) continue;
      if (isReply && d.composedAt && s.sentAt < d.composedAt) continue;
      matches.set(s.messageId, s);
    }
    if (matches.size === 0) continue;
    found.set(
      d.id,
      [...matches.values()]
        .sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime())
        .map((s) => ({
          ledger_message_id: s.messageId,
          source: s.source,
          subject: s.subject,
          sent_at: s.sentAt.toISOString(),
        }))
    );
  }
  return found;
}
