/**
 * Queue consumer handlers — drain email + IndexNow queues, do the actual
 * external-API work that the producer (main app or MCP tool) deferred.
 *
 * Why these live in the MCP Worker rather than a dedicated consumer Worker:
 * Cloudflare Pages projects can produce queue messages but cannot consume
 * them. The MCP server is our only "regular Worker," so it inherits the
 * consumer role for everything in this codebase.
 *
 * Message shapes are intentionally typed loosely — see the producer-side
 * canonical types at src/lib/queues/types.ts in the main app. We don't
 * import that file here because it would drag in main-app-only deps.
 */

import { eq, lt } from "drizzle-orm";
import { getDb, type Db } from "./db.js";
import { indexnowSubmissions, emailSendLedger, operatorOutboundDrafts } from "./schema.js";
import { loadJobAttachments, type JobAttachment } from "./email-attachments.js";
import { ledgerEmailSend, wasEmailSent } from "./mailer.js";
import { logError } from "./logger.js";
import {
  closeObligationsAnsweredBy,
  closeContactObligationsByAddress,
  closeNoteForDraftSend,
  recipientAddresses,
  shouldCloseByAddressOnSend,
  closeNoteForSend,
  shouldCloseOnSend,
} from "./support-obligations-close.js";
import { captureDiscrepancy, type FieldClass, type DetectedBy } from "./goodwill/capture.js";
import { formatRecipientsForLedger, maskEmails, normalizeRecipients } from "@takemetothefair/utils";
import {
  EmailJobBodyMissingError,
  deleteEmailJobBody,
  pruneEmailJobBodies,
  resolveEmailJobBody,
} from "@takemetothefair/db-schema/email-job-body";

const HOST = "meetmeatthefair.com";
const REPORT_API_BASE = "https://api.indexnow.org/IndexNow";

/**
 * How long a send is retained in the ledger. OPE-151 repurposed the ledger from
 * a short dedup table into an outbound-email AUDIT log, so retention is now a
 * year (dedup only needs minutes; the audit answer "did we email X 3 weeks ago?"
 * needs much longer). Volume is a few sends/day, so a year stays small.
 */
const EMAIL_LEDGER_TTL_MS = 365 * 24 * 60 * 60 * 1000;
/**
 * OPE-1719 — spilled bodies a crash or a permanent rejection left behind. Far
 * longer than a message can live in the queue (3 retries, ≤60s backoff) or sit
 * in the DLQ awaiting a manual replay, so an in-flight row is never reaped.
 */
const EMAIL_JOB_BODY_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** OPE-1719 — drop a spilled body once its ledger row holds the copy. Never fails the send. */
async function releaseSpilledBody(db: Db, env: ConsumerEnv, msg: EmailJobMessage): Promise<void> {
  if (!msg.bodyRef) return;
  try {
    await deleteEmailJobBody(db, msg.bodyRef);
  } catch (err) {
    await logError(env.DB, {
      level: "warn",
      source: "mcp:email-queue",
      message: "spilled email body delete failed; the 14-day prune will reap it",
      error: err,
      context: { bodyRef: msg.bodyRef },
    });
  }
}

// OPE-151 — the ledger choke point lives in ./mailer.js now. Re-exported here
// for the existing importers (email-idempotency.test.ts). wasEmailSent returns
// true only for a status='sent' row, so a 'failed' row never blocks a retry.
export { ledgerEmailSend, wasEmailSent };

/** Back-compat: a successful-send ledger write. New call sites use
 *  ledgerEmailSend directly with the full status/subject/inbound columns. */
export async function recordEmailSent(
  db: Db,
  entry: { messageId: string; recipient: string; source: string; providerMessageId: string }
): Promise<void> {
  await ledgerEmailSend(db, {
    messageId: entry.messageId,
    recipient: entry.recipient,
    source: entry.source,
    providerMessageId: entry.providerMessageId,
    status: "sent",
    provider: "cf-email",
  });
}

/**
 * Drop ledger rows older than the dedup window so the table stays bounded.
 *
 * OPE-2017: this is also the only exit for a bounced auth email (`outranks()`
 * never downgrades a bounce). The `undelivered_auth_email` queue caps its depth
 * at `UNDELIVERED_AUTH_AGE_CAP_DAYS` (360, src/lib/analytics-overview/queue-drain.ts),
 * below this TTL, so a prune is never read as the queue draining. Lowering the
 * TTL to 360 days or less breaks that; the OPE-2017 test pins the order.
 */
export async function pruneEmailLedger(db: Db, ttlMs: number, now: number): Promise<void> {
  await db.delete(emailSendLedger).where(lt(emailSendLedger.sentAt, new Date(now - ttlMs)));
}

/**
 * Exponential backoff (seconds) for a queue retry, keyed off the message's
 * delivery `attempts` (1 on first delivery). Bare `m.retry()` re-delivers on the
 * queue's default schedule and can hot-loop a transient failure; an explicit
 * `delaySeconds` spaces retries out. Capped so a message still reaches the DLQ
 * within the retry budget rather than crawling.
 */
function backoffSeconds(attempts: number, baseSeconds: number, capSeconds: number): number {
  const a = Math.max(1, attempts);
  return Math.min(capSeconds, baseSeconds * 2 ** (a - 1));
}

/** Parse a `Retry-After` header (delta-seconds form) into a clamped delay, or null. */
function retryAfterSeconds(res: Response, capSeconds: number): number | null {
  const raw = res.headers.get("retry-after");
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, capSeconds) : null;
}

// Mirror types from main app's src/lib/queues/types.ts. Kept inline (not
// imported) because mcp-server is its own workspace package.
type EmailJobMessage = {
  to: string;
  subject: string;
  html: string;
  text: string;
  from?: string;
  source: string;
  /** OPE-151 — link back to the triggering inbound email, when there is one. */
  inboundEmailId?: string;
  /** OPE-163 — RFC 5322 threading. When replying to an inbound email, set both
   *  to the inbound's Message-ID so the recipient's client threads our reply and
   *  their next reply lands back correlated. */
  inReplyTo?: string;
  references?: string;
  /** OPE-1605 — the draft this send delivers; its sent_message_id is written here. */
  operatorDraftId?: string;
  /** OPE-1579 — references to stored files; the bytes are read at send time. */
  attachments?: JobAttachment[];
  /**
   * OPE-385 — RFC 8058 one-click unsubscribe headers.
   *
   * INERT UNTIL A PRODUCER SETS THEM. Shipped as plumbing first, deliberately:
   * whether CF Email Sending ACCEPTS these headers is an open empirical
   * question, and the failure mode is a hard send rejection, not a warning
   * (see the `Message-ID` note in sendViaBinding). Wiring them onto the
   * newsletter path before proving acceptance would risk the Monday vendor
   * go-live, so the first deploy carries the capability and no caller.
   */
  listUnsubscribe?: string;
  listUnsubscribePost?: string;
  /**
   * OPE-1719 — the body lives in `email_job_bodies` under this id because it
   * would have pushed the message past Queues' 128 KB limit; `html`/`text` are
   * empty in the message. Resolved before anything reads the body.
   */
  bodyRef?: string;
};

type IndexNowMessage = {
  urls: string[];
  source: string;
};

// GW1.1 (2026-06-03) — ingest_addverify discrepancy capture message.
// Mirrors src/lib/queues/types.ts:IngestDiscrepancyMessage in the main
// app. The consumer passes fields through to captureDiscrepancy
// verbatim — see goodwill/capture.ts for the 24-hour idempotence
// guard.
type IngestDiscrepancyMessage = {
  detectedBy: DetectedBy;
  eventId: string;
  fieldClass: FieldClass;
  authoritativeValue: string | null;
  authoritativeSourceKey: string | null;
  authoritativeSourceUrl: string | null;
  divergentValue: string | null;
  divergentSourceKey: string | null;
  divergentSourceUrl: string | null;
  confidence: number;
  notes: string;
};

type ConsumerEnv = {
  DB: D1Database;
  /** Cloudflare Email Service outbound binding (public beta).
   *  Bound via `[[send_email]]` in wrangler.toml. Optional only because
   *  TypeScript can't distinguish dev (where the binding may be absent)
   *  from prod — at runtime in prod it is always present. */
  EMAIL?: SendEmail;
  /** OPE-1579 — where a job's attachments are read from. */
  VENDOR_ASSETS?: R2Bucket;
  INDEXNOW_KEY?: string;
  /** OPE-163 — authoritative customer-facing reply gate. When not "true", any
   *  `reply:*`-source message is NOT sent (recorded as a visible 'stubbed'
   *  ledger row instead). The single hard stop, independent of which producer
   *  enqueued it. */
  EMAIL_REPLY_ENABLED?: string;
};

// ─── Email consumer ─────────────────────────────────────────────────────

const DEFAULT_FROM = "Meet Me at the Fair <notify@meetmeatthefair.com>";

/**
 * Exported for tests. OPE-261 made the recipient handling load-bearing (a
 * comma-separated `to` must reach the binding as an ARRAY, or the operator
 * alert silently goes to one malformed address), and testing that through
 * `handleEmailBatch` would require a full D1 mock for a three-line concern.
 */
export async function sendViaCfEmail(
  msg: EmailJobMessage,
  binding: SendEmail,
  bucket?: R2Bucket
): Promise<{ ok: true; messageId: string } | { ok: false; error: string }> {
  try {
    let attachments: EmailAttachment[] | undefined;
    if (msg.attachments?.length) {
      const loaded = await loadJobAttachments(bucket, msg.attachments);
      if (!loaded.ok) return loaded;
      attachments = loaded.files;
    }
    // OPE-163 — RFC 5322 threading headers when this is a reply to an inbound.
    const headers: Record<string, string> = {};
    if (msg.inReplyTo) headers["In-Reply-To"] = msg.inReplyTo;
    if (msg.references) headers["References"] = msg.references;
    // OPE-385 — RFC 8058 one-click unsubscribe.
    //
    // ⚠️ CF Email Sending enforces a HEADER ALLOWLIST and rejects a
    // non-allowlisted custom header outright — it auto-generates `Message-ID`
    // and errors with "custom header 'Message-ID' is not allowed" if you set
    // it. That once killed EVERY auto-reply (root-caused 2026-05-20, commit
    // 0121d6d). So a header that looks harmless can hard-fail the send.
    //
    // ✅ VERDICT (probe, 2026-08-15): CF Email Sending ACCEPTS both
    // `List-Unsubscribe` and `List-Unsubscribe-Post`. Established by a real
    // send with the headers attached — `email_send_ledger` recorded
    // status='sent', no error — NOT by reading docs. Recorded here next to the
    // Message-ID note so nobody re-derives it, and so the contrast is visible:
    // Message-ID is rejected, these two are not. The allowlist is per-header,
    // not a blanket ban on custom headers.
    //
    // Consequence: no Resend migration is needed for one-click unsubscribe.
    if (msg.listUnsubscribe) headers["List-Unsubscribe"] = msg.listUnsubscribe;
    if (msg.listUnsubscribePost) headers["List-Unsubscribe-Post"] = msg.listUnsubscribePost;
    // OPE-261 — `to` may name SEVERAL operators (e.g. ALERT_EMAIL_TECHNICAL =
    // "alert@…,jtarboxme@gmail.com"). The binding's builder overload takes
    // `string | EmailAddress | (string | EmailAddress)[]`; a comma-separated
    // STRING would be treated as one malformed address, so the split is
    // load-bearing, not cosmetic. Single-recipient sends are unaffected —
    // normalizeRecipients returns a 1-element array.
    const recipients = normalizeRecipients(msg.to);
    if (recipients.length === 0) {
      return { ok: false, error: "no valid recipient in `to`" };
    }
    const res = await binding.send({
      from: msg.from ?? DEFAULT_FROM,
      to: recipients,
      subject: msg.subject,
      html: msg.html,
      text: msg.text,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(attachments ? { attachments } : {}),
    });
    return { ok: true, messageId: res.messageId };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * OPE-1172 — send errors that can NEVER succeed on retry. An explicit
 * allow-list: anything not matched here keeps the retry-then-DLQ path, because
 * a transient failure misread as permanent is a dropped email, while the
 * reverse only costs three wasted attempts.
 *
 * Each pattern is the provider's (or our own) exact wording, read from the
 * stored `email_send_ledger.error` values, not reconstructed:
 *   - suppression   "Cannot send emails to this recipient. This email address
 *                    has been suppressed due to repeated bounces or because it
 *                    reported your emails as spam"   (2026-09-26, a7e640ff…)
 *   - bad address   "Invalid email address: Invalid email user"
 *                                                   (2026-08-26, OPE-835)
 *   - no recipient  our own `sendViaCfEmail` refusal above — the message is
 *                    malformed and will be malformed on every redelivery.
 *
 * Before this, all three were retried 3× (10/20/40s) and parked in
 * email-jobs-dlq: 4 sends, 4 provider rejection events, 4 error rows, for an
 * outcome that was decided on the first attempt.
 */
const PERMANENT_SEND_ERRORS: RegExp[] = [
  // OPE-1579 — our own refusal: the stored file is gone, and a retry can't help.
  /^attachment unavailable: /,
  /has been suppressed due to repeated bounces/i,
  /^Invalid email address\b/i,
  /^no valid recipient in `to`$/,
];

export function isPermanentSendError(error: string | null | undefined): boolean {
  const e = (error ?? "").trim();
  return e.length > 0 && PERMANENT_SEND_ERRORS.some((re) => re.test(e));
}

export async function handleEmailBatch(
  batch: MessageBatch<EmailJobMessage>,
  env: ConsumerEnv
): Promise<void> {
  // Single sessionId per batch — lets admin trace which messages were
  // siblings in the same Worker invocation.
  const sessionId = crypto.randomUUID();

  if (!env.EMAIL) {
    // No binding — skip silently. Each message ack so they don't pile up
    // in the queue waiting for infrastructure that may never arrive. The
    // binding is configured in wrangler.toml so absence here means a
    // misconfigured environment (e.g., local dev without remote bindings).
    await logError(env.DB, {
      level: "warn",
      source: "mcp:email-queue",
      message: "EMAIL binding missing; acking batch without sending",
      sessionId,
      context: { batchSize: batch.messages.length },
    });
    for (const m of batch.messages) m.ack();
    return;
  }

  const db = getDb(env.DB);

  // Bounded growth: drop ledger rows past the dedup window. Best-effort, once
  // per batch — a prune failure must never block delivery.
  try {
    await pruneEmailLedger(db, EMAIL_LEDGER_TTL_MS, Date.now());
  } catch {
    /* prune is non-critical */
  }
  try {
    await pruneEmailJobBodies(db, EMAIL_JOB_BODY_TTL_MS, Date.now());
  } catch {
    /* prune is non-critical */
  }

  for (const m of batch.messages) {
    // Idempotency (Cloudflare Queues are at-least-once): a redelivered message
    // carries the SAME `m.id`. If it's already recorded as sent, a prior attempt
    // succeeded but didn't ack — skip the re-send so the user isn't double-mailed.
    // Fail-open: a dedup-check error falls through to send (a duplicate is
    // recoverable; a dropped email is not).
    try {
      if (await wasEmailSent(db, m.id)) {
        m.ack();
        console.log(`[queue:email] dedup skip (already sent) id=${m.id} ${m.body.source}`);
        continue;
      }
    } catch (e) {
      await logError(env.DB, {
        level: "warn",
        source: "mcp:email-queue",
        message: "dedup check failed; proceeding to send",
        sessionId,
        context: { id: m.id, error: e instanceof Error ? e.message : String(e) },
      });
    }

    // OPE-1719 — a spilled body is read back BEFORE anything below touches
    // html/text (the reply-gate ledger row, the send, the sent/failed rows).
    // After the dedup check on purpose: a redelivery of an already-sent message
    // is skipped above, and its body row is already gone. A missing row is
    // retried and then DLQs — never sent as an empty email.
    if (m.body.bodyRef) {
      try {
        const resolved = await resolveEmailJobBody(db, m.body);
        m.body.html = resolved.html;
        m.body.text = resolved.text;
      } catch (e) {
        const delaySeconds = backoffSeconds(m.attempts, 10, 60);
        await logError(env.DB, {
          level: "error",
          source: "mcp:email-queue",
          message:
            e instanceof EmailJobBodyMissingError
              ? "spilled email body not found; will retry, then DLQ"
              : "spilled email body read failed; will retry, then DLQ",
          sessionId,
          error: e,
          context: {
            id: m.id,
            bodyRef: m.body.bodyRef,
            messageSource: m.body.source,
            attempts: m.attempts,
            delaySeconds,
          },
        });
        m.retry({ delaySeconds });
        continue;
      }
    }

    // OPE-163 — authoritative reply gate. A customer-facing reply (source
    // `reply:*`) is only delivered when EMAIL_REPLY_ENABLED === "true". While
    // off, record a visible 'stubbed' ledger row (so the operator sees it was
    // held, not silently dropped) and ack without sending. This is the single
    // hard stop, enforced no matter which producer enqueued the message.
    if (m.body.source?.startsWith("reply:") && env.EMAIL_REPLY_ENABLED !== "true") {
      await ledgerEmailSend(db, {
        messageId: m.id,
        // OPE-261 — record the FULL list, not just the first address; a ledger
        // that under-reports who was mailed is the same blindness class.
        recipient: formatRecipientsForLedger(m.body.to),
        source: m.body.source,
        subject: m.body.subject,
        status: "stubbed",
        provider: "stub",
        error: "reply-disabled (EMAIL_REPLY_ENABLED != 'true')",
        inboundEmailId: m.body.inboundEmailId ?? null,
        bodyHtml: m.body.html,
        bodyText: m.body.text,
        attachmentsJson: m.body.attachments?.length ? JSON.stringify(m.body.attachments) : null,
      });
      await releaseSpilledBody(db, env, m.body);
      m.ack();
      console.warn(`[queue:email] reply held (disabled) id=${m.id} → ${maskEmails(m.body.to)}`);
      continue;
    }

    const result = await sendViaCfEmail(m.body, env.EMAIL, env.VENDOR_ASSETS);
    if (result.ok) {
      // Record BEFORE ack so a crash in the send→ack window still leaves the
      // sent marker for the redelivery. Upsert (same id overwrites a prior
      // 'failed' attempt with 'sent'). ledgerEmailSend is best-effort.
      await ledgerEmailSend(db, {
        messageId: m.id,
        // OPE-261 — record the FULL list, not just the first address; a ledger
        // that under-reports who was mailed is the same blindness class.
        recipient: formatRecipientsForLedger(m.body.to),
        source: m.body.source,
        subject: m.body.subject,
        status: "sent",
        provider: "cf-email",
        providerMessageId: result.messageId,
        inboundEmailId: m.body.inboundEmailId ?? null,
        bodyHtml: m.body.html,
        bodyText: m.body.text,
        attachmentsJson: m.body.attachments?.length ? JSON.stringify(m.body.attachments) : null,
      });
      await releaseSpilledBody(db, env, m.body);
      // OPE-1605 — the draft records which ledger row delivered it. Never fails
      // the send: the mail has already gone.
      if (m.body.operatorDraftId) {
        try {
          await db
            .update(operatorOutboundDrafts)
            .set({ sentMessageId: m.id })
            .where(eq(operatorOutboundDrafts.id, m.body.operatorDraftId));
        } catch (err) {
          await logError(env.DB, {
            source: "mcp:email-queue",
            message: `sent_message_id write failed for draft ${m.body.operatorDraftId}`,
            sessionId,
            error: err,
            context: { id: m.id },
          });
        }
      }
      // OPE-1252 — a manual reply closes the person's obligation only now that
      // the provider accepted it and the `sent` row exists. Before the ack, so a
      // crash leaves the redelivery to close it (the close is idempotent: it
      // only touches rows still `open`). Never fails the send.
      if (shouldCloseOnSend(m.body)) {
        try {
          await closeObligationsAnsweredBy(
            db,
            m.body.inboundEmailId!,
            closeNoteForSend(m.id, result.messageId, m.body.source)
          );
        } catch (err) {
          await logError(env.DB, {
            source: "mcp:email-queue",
            message: `support obligation close-on-send failed for inbound ${m.body.inboundEmailId}`,
            sessionId,
            error: err,
            context: { id: m.id, inboundEmailId: m.body.inboundEmailId },
          });
        }
      }
      // OPE-1683 — a hand-composed draft has no inbound to close against; it
      // answers its recipient's open contact obligation instead. Same timing
      // and same never-fail rule as the block above.
      if (shouldCloseByAddressOnSend(m.body)) {
        try {
          await closeContactObligationsByAddress(
            db,
            recipientAddresses(m.body.to),
            new Date(),
            closeNoteForDraftSend(m.body.operatorDraftId!, m.id, result.messageId)
          );
        } catch (err) {
          await logError(env.DB, {
            source: "mcp:email-queue",
            message: `contact obligation close-by-address failed for draft ${m.body.operatorDraftId}`,
            sessionId,
            error: err,
            context: { id: m.id, operatorDraftId: m.body.operatorDraftId },
          });
        }
      }
      m.ack();
      console.log(
        `[queue:email] sent ${m.body.source} → ${maskEmails(m.body.to)} (id=${result.messageId})`
      );
    } else {
      // OPE-151 — record the failed attempt so a silent drop / DLQ park is
      // visible in the ledger. status='failed' does NOT block the retry (dedup
      // checks status='sent'); a later success upserts 'sent' over this row.
      await ledgerEmailSend(db, {
        messageId: m.id,
        // OPE-261 — record the FULL list, not just the first address; a ledger
        // that under-reports who was mailed is the same blindness class.
        recipient: formatRecipientsForLedger(m.body.to),
        source: m.body.source,
        subject: m.body.subject,
        status: "failed",
        provider: "cf-email",
        error: result.error,
        inboundEmailId: m.body.inboundEmailId ?? null,
        bodyHtml: m.body.html,
        bodyText: m.body.text,
        attachmentsJson: m.body.attachments?.length ? JSON.stringify(m.body.attachments) : null,
      });
      // OPE-1172 — a permanent rejection is decided on the first attempt.
      // Ack it (no retry, no DLQ) and say so once, at warn, instead of four
      // `error` rows that read like an outage.
      if (isPermanentSendError(result.error)) {
        await logError(env.DB, {
          level: "warn",
          source: "mcp:email-queue",
          message: "env.EMAIL.send rejected permanently; not retrying",
          sessionId,
          context: {
            permanent: true,
            to: maskEmails(m.body.to),
            subject: m.body.subject,
            messageSource: m.body.source,
            attempts: m.attempts,
            error: result.error,
          },
        });
        await releaseSpilledBody(db, env, m.body);
        m.ack();
        continue;
      }
      // Retry with a modest backoff; after max_retries=3 the message parks in
      // email-jobs-dlq (no longer dropped). Cap low so transactional mail stays
      // near-real-time on a transient blip.
      const delaySeconds = backoffSeconds(m.attempts, 10, 60); // 10, 20, 40 → cap 60
      await logError(env.DB, {
        source: "mcp:email-queue",
        message: "env.EMAIL.send failed; will retry via queue (max_retries=3, then DLQ)",
        sessionId,
        context: {
          to: maskEmails(m.body.to),
          subject: m.body.subject,
          messageSource: m.body.source,
          attempts: m.attempts,
          delaySeconds,
          error: result.error,
        },
      });
      m.retry({ delaySeconds });
    }
  }
}

// ─── IndexNow consumer ──────────────────────────────────────────────────

export async function handleIndexNowBatch(
  batch: MessageBatch<IndexNowMessage>,
  env: ConsumerEnv
): Promise<void> {
  // Aggregate URLs across all messages in the batch — one Bing API call
  // covers every queued ping. Track which messages contributed each URL so
  // we can audit them per-source.
  const allUrls = new Set<string>();
  const sources: Record<string, string[]> = {}; // source -> urls
  const messages = batch.messages;

  for (const m of messages) {
    const filtered = m.body.urls.filter((u) => u.startsWith(`https://${HOST}/`));
    for (const u of filtered) {
      allUrls.add(u);
      const arr = sources[m.body.source] ?? (sources[m.body.source] = []);
      if (!arr.includes(u)) arr.push(u);
    }
  }

  if (allUrls.size === 0) {
    for (const m of messages) m.ack();
    return;
  }

  if (!env.INDEXNOW_KEY) {
    await logError(env.DB, {
      level: "warn",
      source: "mcp:indexnow-queue",
      message: "INDEXNOW_KEY missing; acking batch without submitting",
      context: { batchSize: messages.length, urlCount: allUrls.size },
    });
    // Still record audit rows so the admin can see what would have been pinged.
    await recordAudit(env.DB, sources, "no_key", null, null);
    for (const m of messages) m.ack();
    return;
  }

  const urlList = Array.from(allUrls);
  const payload = {
    host: HOST,
    key: env.INDEXNOW_KEY,
    keyLocation: `https://${HOST}/${env.INDEXNOW_KEY}.txt`,
    urlList,
  };

  try {
    const res = await fetch(REPORT_API_BASE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const status = res.ok ? "success" : "failure";
    const errMsg = res.ok ? null : `HTTP ${res.status}`;
    await recordAudit(env.DB, sources, status, res.status, errMsg);

    if (res.ok) {
      for (const m of messages) m.ack();
      console.log(
        `[queue:indexnow] submitted ${urlList.length} URLs across ${messages.length} messages`
      );
    } else {
      // Bing returned non-2xx — retry the whole batch with backoff. Honor a
      // Retry-After on 429 (Bing throttling); otherwise exponential backoff
      // keyed off attempts. With max_concurrency=1 this serializes + spaces
      // retries instead of hammering Bing. 4xx burns through retries → DLQ.
      const bodyExcerpt = await res.text().catch(() => "<unreadable>");
      const maxAttempts = Math.max(...messages.map((m) => m.attempts), 1);
      const delaySeconds = retryAfterSeconds(res, 600) ?? backoffSeconds(maxAttempts, 30, 600); // 30,60,120…→cap 600
      await logError(env.DB, {
        source: "mcp:indexnow-queue",
        message: "Bing IndexNow API returned non-2xx; will retry batch (then DLQ)",
        statusCode: res.status,
        context: {
          batchSize: messages.length,
          urlCount: urlList.length,
          delaySeconds,
          bodyExcerpt: bodyExcerpt.slice(0, 500),
        },
      });
      for (const m of messages) m.retry({ delaySeconds });
    }
  } catch (error) {
    const errStr = error instanceof Error ? error.message : String(error);
    await logError(env.DB, {
      source: "mcp:indexnow-queue",
      message: "network error calling Bing IndexNow; will retry batch",
      error,
      context: { batchSize: messages.length, urlCount: allUrls.size },
    });
    await recordAudit(env.DB, sources, "failure", null, errStr);
    const maxAttempts = Math.max(...messages.map((m) => m.attempts), 1);
    const delaySeconds = backoffSeconds(maxAttempts, 30, 600);
    for (const m of messages) m.retry({ delaySeconds });
  }
}

async function recordAudit(
  database: D1Database,
  sources: Record<string, string[]>,
  status: "success" | "failure" | "no_key",
  httpStatus: number | null,
  errorMessage: string | null
): Promise<void> {
  const db = getDb(database);
  const now = new Date();
  // One audit row per source label — matches the existing per-call write
  // pattern, just batched into one transaction's worth of work.
  for (const [source, urls] of Object.entries(sources)) {
    try {
      await db.insert(indexnowSubmissions).values({
        id: crypto.randomUUID(),
        timestamp: now,
        source,
        urls: JSON.stringify(urls),
        urlCount: urls.length,
        status,
        httpStatus,
        errorMessage,
      });
    } catch (err) {
      await logError(database, {
        source: "mcp:indexnow-queue",
        message: "indexnow_submissions audit insert failed",
        error: err,
        context: { source, urlCount: urls.length, status },
      });
    }
  }
}

// ─── Discrepancy consumer ───────────────────────────────────────────────
//
// GW1.1 (2026-06-03) — drain event-discrepancies queue and write one
// event_discrepancies row per message via captureDiscrepancy.
//
// Idempotence: captureDiscrepancy has a 24-hour guard on
// (event_id, field_class, detected_by) — duplicate messages from queue
// retries write at most one row per (event, field, detected_by, day).
//
// Retry policy: max_retries=3 per the queue config. A bad-shape message
// is ack'd (not retried) so it doesn't loop forever — those are caught
// at the producer's validation step. Real D1 failures retry up to the
// queue's limit, then DLQ.
export async function handleDiscrepancyBatch(
  batch: MessageBatch<IngestDiscrepancyMessage>,
  env: ConsumerEnv
): Promise<void> {
  const db = getDb(env.DB);
  for (const m of batch.messages) {
    const msg = m.body;
    // Shape-guard: the enqueue endpoint already validates required
    // fields, but a defensive check here protects against future-
    // producer shape drift without DLQ'ing every message.
    if (
      !msg ||
      typeof msg.eventId !== "string" ||
      typeof msg.fieldClass !== "string" ||
      typeof msg.detectedBy !== "string" ||
      typeof msg.confidence !== "number"
    ) {
      await logError(env.DB, {
        level: "warn",
        source: "mcp:discrepancy-queue",
        message: "malformed message; acking without action",
        context: { attempts: m.attempts, body: msg },
      });
      m.ack();
      continue;
    }

    const id = await captureDiscrepancy(db, {
      eventId: msg.eventId,
      fieldClass: msg.fieldClass,
      detectedBy: msg.detectedBy,
      authoritativeValue: msg.authoritativeValue,
      authoritativeSourceKey: msg.authoritativeSourceKey,
      authoritativeSourceUrl: msg.authoritativeSourceUrl,
      divergentValue: msg.divergentValue,
      divergentSourceKey: msg.divergentSourceKey,
      divergentSourceUrl: msg.divergentSourceUrl,
      confidence: msg.confidence,
      notes: msg.notes,
    });

    // captureDiscrepancy returns null on idempotence skip OR on internal
    // failure (it already logged). Both are terminal for this message —
    // ack and move on. The internal-failure case will surface in
    // error_logs for monitoring; we don't want to retry-loop a poison
    // message into the DLQ when the underlying issue is e.g. an FK
    // constraint failure that won't resolve on retry.
    m.ack();
    if (id) {
      console.log(
        `[queue:discrepancy] ${msg.detectedBy} event=${msg.eventId} field=${msg.fieldClass} → ${id}`
      );
    }
  }
}
