/**
 * OPE-1018 — a customer's answer to a question a PERSON asked is owed a person.
 *
 * ── The specimens ─────────────────────────────────────────────────────────
 *
 * Every hand-written vendor-inquiry reply ends with an offer: "reply and say so
 * and I'll set up a free listing." On 2026-09-14 two people accepted.
 *
 *   57c3a91d  Peter Fish   "Yes - please add us to the directory"
 *             → classified claim_request → parked on the 7-day admin-decision
 *   626d2c1c  Becky Berry  answered our "which fair?" with the fair and a phone
 *             → classified support → status 'replied'
 *
 * Each got `thread-reply-ack` ("it has gone to the person you've been
 * corresponding with") within seconds, and nothing else happened. Nothing sent
 * it to anyone. Both rows read as handled; both were found ~11 hours later only
 * because John asked how they had been handled.
 *
 * ── The rule ──────────────────────────────────────────────────────────────
 *
 * An inbound is OWED A HUMAN when:
 *   1. its headers name OUR message (`isReplyToOurThread` — the OPE-706 test,
 *      reused so the two can never disagree about what a reply-to-us is), AND
 *   2. the newest outbound we SENT on that thread BEFORE it arrived was a human
 *      send (`reply:manual*`).
 *
 * Clause 2 is "before it arrived", not "the latest on the thread". Measured on
 * both specimen threads, the row's own `thread-reply-ack` lands 4–7 s after
 * receipt and would otherwise be the latest send, making every specimen look
 * automated. And a reply to an AUTOMATED ack (thread badf050d position 2 —
 * answered 155 s after a `support-ack`) is correctly NOT owed: nobody asked it
 * anything.
 *
 * ── What it changes ───────────────────────────────────────────────────────
 *
 * The row ends `status='awaiting_human'` instead of 'replied'/'waiting', skips
 * the admin-decision pause (there is no decision to make — a person has to act),
 * and the operator gets one email promptly. That email is what makes the
 * approved `thread-reply-ack` copy true. The copy itself is unchanged.
 */
import { and, desc, eq, inArray, lt, ne } from "drizzle-orm";
import { emailSendLedger, inboundEmails } from "../schema.js";
import { isReplyToOurThread } from "../intent-fastpath.js";
import { storedMessageIdForms } from "./message-id-forms.js";
import type { Db } from "../db.js";

/**
 * OPE-1340 (John, 2026-12-22) — automated sends that ASK the recipient
 * something, so their reply is owed a person exactly like a reply to
 * `reply:manual`. The claim invite says "Reply with the show names and dates
 * and we'll add them to your page"; without this, that reply took the automated
 * path (classifier, dispatch, auto-ack) and nobody was told.
 *
 * A claim invite is a COLD send — no inbound row, so the thread join below
 * never finds it. These are matched instead by the reply's own In-Reply-To /
 * References against the ledger's `provider_message_id` (the OPE-1509 join).
 */
export const ANSWER_EXPECTED_SOURCES: ReadonlySet<string> = new Set(["email:claim-invite"]);

/** Previous-send sources whose reply is owed a person. */
export function expectsAnAnswer(source: string | null | undefined): boolean {
  return isHumanSendSource(source) || (!!source && ANSWER_EXPECTED_SOURCES.has(source));
}

/**
 * The newest answer-expecting cold send (today: a claim invite) that this
 * reply's headers name and that went out BEFORE it arrived. Null when the
 * headers name none. Bounded by `storedMessageIdForms` (≤80 binds).
 */
export async function findAnsweredColdSend(
  db: Db,
  input: { inReplyTo: string | null; emailReferences: string | null; receivedAt: Date }
): Promise<{ source: string; sentAt: Date; recipient: string | null } | null> {
  if (!isReplyToOurThread(input.inReplyTo, input.emailReferences)) return null;
  const ids = storedMessageIdForms(input.inReplyTo, input.emailReferences);
  if (ids.length === 0) return null;
  const [hit] = await db
    .select({
      source: emailSendLedger.source,
      sentAt: emailSendLedger.sentAt,
      recipient: emailSendLedger.recipient,
    })
    .from(emailSendLedger)
    .where(
      and(
        inArray(emailSendLedger.providerMessageId, ids),
        inArray(emailSendLedger.source, [...ANSWER_EXPECTED_SOURCES]),
        eq(emailSendLedger.status, "sent"),
        lt(emailSendLedger.sentAt, input.receivedAt)
      )
    )
    .orderBy(desc(emailSendLedger.sentAt))
    .limit(1);
  return hit && hit.source
    ? { source: hit.source, sentAt: hit.sentAt, recipient: hit.recipient }
    : null;
}

/** The status an owed-a-human row ends in. Free text column; filterable. */
export const OWED_HUMAN_STATUS = "awaiting_human";

/** `email_send_ledger.source` of the operator notice — also the probe's evidence. */
export const OWED_HUMAN_NOTICE_SOURCE = "operator-owed-human-notice";

/** A send a person wrote: `reply:manual` (MCP tool) and `reply:manual-gmail`. */
export function isHumanSendSource(source: string | null | undefined): boolean {
  return typeof source === "string" && source.startsWith("reply:manual");
}

export interface OwedHumanVerdict {
  owed: boolean;
  threadId: string | null;
  /** Source of the newest send on the thread before this row arrived. */
  previousSendSource: string | null;
  /** ISO string, not Date: a step.do return is JSON-serialized on replay. */
  previousSendAt: string | null;
  fromAddress: string | null;
  subject: string | null;
  excerpt: string | null;
  receivedAt: string | null;
}

/** Pure half — exported for tests. */
export function decideOwedHuman(input: {
  inReplyTo: string | null;
  emailReferences: string | null;
  threadId: string | null;
  previousSendSource: string | null;
}): boolean {
  if (!isReplyToOurThread(input.inReplyTo, input.emailReferences)) return false;
  // A cold send that asked a question (OPE-1340) is matched by Message-ID, not
  // by thread, so it needs no thread_id. A human send is still thread-matched.
  if (input.previousSendSource && ANSWER_EXPECTED_SOURCES.has(input.previousSendSource))
    return true;
  if (!input.threadId) return false;
  return isHumanSendSource(input.previousSendSource);
}

export async function resolveOwedHuman(db: Db, messageRowId: string): Promise<OwedHumanVerdict> {
  const [row] = await db
    .select({
      threadId: inboundEmails.threadId,
      inReplyTo: inboundEmails.inReplyTo,
      emailReferences: inboundEmails.emailReferences,
      receivedAt: inboundEmails.receivedAt,
      fromAddress: inboundEmails.fromAddress,
      subject: inboundEmails.subject,
      excerpt: inboundEmails.bodyTextExcerpt,
    })
    .from(inboundEmails)
    .where(eq(inboundEmails.id, messageRowId))
    .limit(1);

  const none: OwedHumanVerdict = {
    owed: false,
    threadId: row?.threadId ?? null,
    previousSendSource: null,
    previousSendAt: null,
    fromAddress: row?.fromAddress ?? null,
    subject: row?.subject ?? null,
    excerpt: row?.excerpt ?? null,
    receivedAt: row?.receivedAt ? row.receivedAt.toISOString() : null,
  };
  if (!row || !row.receivedAt) return none;
  // Cheap header test first — most inbound is not a reply to us at all.
  if (!isReplyToOurThread(row.inReplyTo, row.emailReferences)) return none;

  // OPE-1340 — the cold send this reply names (a claim invite), if any.
  const cold = await findAnsweredColdSend(db, {
    inReplyTo: row.inReplyTo,
    emailReferences: row.emailReferences,
    receivedAt: row.receivedAt,
  });
  if (!row.threadId) {
    if (!cold) return none;
    return {
      ...none,
      owed: true,
      previousSendSource: cold.source,
      previousSendAt: cold.sentAt.toISOString(),
    };
  }

  const [threadPrev] = await db
    .select({ source: emailSendLedger.source, sentAt: emailSendLedger.sentAt })
    .from(emailSendLedger)
    .innerJoin(inboundEmails, eq(inboundEmails.id, emailSendLedger.inboundEmailId))
    .where(
      and(
        eq(inboundEmails.threadId, row.threadId),
        ne(emailSendLedger.inboundEmailId, messageRowId),
        eq(emailSendLedger.status, "sent"),
        lt(emailSendLedger.sentAt, row.receivedAt)
      )
    )
    .orderBy(desc(emailSendLedger.sentAt))
    .limit(1);

  // The newer of the thread's last send and the named cold send wins.
  const prev =
    cold && (!threadPrev?.sentAt || cold.sentAt > threadPrev.sentAt)
      ? { source: cold.source, sentAt: cold.sentAt }
      : threadPrev;
  const previousSendSource = prev?.source ?? null;
  return {
    ...none,
    owed: decideOwedHuman({
      inReplyTo: row.inReplyTo,
      emailReferences: row.emailReferences,
      threadId: row.threadId,
      previousSendSource,
    }),
    previousSendSource,
    previousSendAt: prev?.sentAt ? prev.sentAt.toISOString() : null,
  };
}

function esc(s: string): string {
  return s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string
  );
}

/** The operator notice. Internal mail to ALERT_EMAIL_TECHNICAL, never a customer. */
export function buildOwedHumanNotice(
  messageRowId: string,
  intent: string | null,
  v: OwedHumanVerdict,
  /** OPE-1816 — the reply kind the send step really sent, or null. Required, so a
   *  caller cannot leave the notice to assume one went. */
  ack: { sent: string | null; suppressed: string | null }
): { subject: string; text: string; html: string } {
  const who = v.fromAddress ?? "(no sender)";
  const subject = `[MMATF] ${who} answered your email — waiting on you`;
  const lines = [
    `${who} replied on a thread where the last thing we sent was written by a person` +
      ` (${v.previousSendSource ?? "?"} at ${v.previousSendAt ?? "?"}).`,
    ack.sent
      ? `They got an automatic reply (${ack.sent}). No person has answered them yet.`
      : `They have received nothing: no automatic reply was sent${ack.suppressed ? ` (suppressed: ${ack.suppressed})` : ""}. This notice is the only thing that has happened.`,
    ``,
    `Subject: ${v.subject ?? "(no subject)"}`,
    `Received: ${v.receivedAt ?? "?"}`,
    `Classified as: ${intent ?? "(none)"} — status set to '${OWED_HUMAN_STATUS}', admin-decision pause skipped`,
    `Inbound id: ${messageRowId}`,
    `Thread: ${v.threadId ?? "?"}`,
    ``,
    `What they wrote (excerpt):`,
    v.excerpt ?? "(no text)",
    ``,
    `Answer with reply_to_inbound_email (inbound_email_id ${messageRowId}); that sets the row to 'replied'.`,
  ];
  const text = lines.join("\n");
  const html = `<pre style="white-space:pre-wrap;font-family:inherit">${esc(text)}</pre>`;
  return { subject, text, html };
}
