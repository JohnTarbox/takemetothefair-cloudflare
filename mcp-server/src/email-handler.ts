/**
 * Inbound email entrypoint — receives every message Cloudflare Email
 * Routing forwards to this Worker, persists a row in `inbound_emails`,
 * and dispatches the heavy work into `InboundEmailWorkflow`.
 *
 * Routing semantics live in `email-intents.ts` (pure function map from
 * recipient address → intent). Per-intent handlers live in
 * `email-handlers/<intent>.ts`. The workflow lives in
 * `workflows/inbound-email.ts`. The auto-reply templates live in
 * `email-reply-builder.ts`.
 *
 * This file's job is the must-be-synchronous-in-the-email-handler work
 * only:
 *   1. PostalMime.parse the raw message
 *   2. Per-sender KV rate-limit (drops the message silently if hit —
 *      anti-reflection; replying to a rate-limited sender creates a
 *      spam vector)
 *   3. Resolve intent via the static map
 *   4. message.forward() to admin Gmail synchronously if the intent
 *      requires it (the ForwardableEmailMessage object dies the moment
 *      this handler returns; workflow steps cannot forward)
 *   5. INSERT a row in inbound_emails so the workflow has state to
 *      read from
 *   6. env.INBOUND_EMAIL.create() the workflow instance
 *   7. UPDATE the row's workflow_instance_id
 *
 * The full pipeline (URL fetch / AI extract / submit / auto-reply /
 * forwards for non-trivial intents) runs in the workflow's step.do
 * calls, with per-step retry budgets.
 *
 * Diagnostics: every step's sessionId is the workflow's instanceId;
 * filter /admin/logs by `source LIKE 'mcp:email-handler%'` to trace.
 */

import PostalMime, { type Email } from "postal-mime";
import { logError } from "./logger.js";
import { stripQuotedReply } from "./email-handlers/strip-quoted-reply.js";
import { storedMessageIdForms } from "./email-handlers/message-id-forms.js";
import { dropInferredClaimSibling, senderTextOfReply } from "./email-handlers/claim-ask.js";
import { classifyRetryReplyKind, shouldDeferClassification } from "./inbound/classify-retry.js";
import {
  analyzeForward,
  isRfc822Attachment,
  POSTAL_MIME_OPTIONS,
  type AttachmentDispositionToken,
  type ForwardAnalysis,
} from "./email-handlers/forwarded-message.js";
import { createDohResolver } from "./email-handlers/dkim-verify.js";
import { getDb, type Db } from "./db.js";
import { findHeldPhotoParents, parseThreadMessageIds } from "./photo/resolve-held-photos.js";
import {
  inboundEmails,
  inboundEmailSenders,
  users,
  adminActions,
  emailSendLedger,
  tunableThresholds,
} from "./schema.js";
import { desc, eq, inArray, sql } from "drizzle-orm";
import {
  htmlToPlainText,
  maskEmail,
  participantKey,
  normalizeThreadSubject,
  resolveThread,
  type ThreadBasis,
  identifyUnsupportedImageFormat,
} from "@takemetothefair/utils";
import {
  isPhotoOnlySubmission,
  resolveIntent,
  shouldForwardToAdmin,
  type EmailIntent,
} from "./email-intents.js";
import { mainAppFetch } from "./main-app-fetch.js";
import { routeToProject } from "./inbound/project-router.js";
import { handleNewsletterSubscribeEmail } from "./email-handlers/newsletter-subscribe.js";
import {
  classifyIntent,
  type AiBinding,
  type ClassifiedIntent,
  type ClassifiedSubIntent,
  type IntentClassification,
  type SenderTrustTier,
  CLASSIFIER_VERSION,
  DEFAULT_CONFIDENCE_THRESHOLD,
  shouldQuarantineAsSpam,
} from "./intent-classifier.js";
import {
  detectEventTriple,
  shouldRecoverSpamRow,
  type TripleResult,
} from "./email-handlers/spam-event-triple.js";
import { hasMultiIntentOrSpecialSignal } from "./intent-fastpath.js";
import { isReplyInOurConversation, keepInVendorLane } from "./inbound/vendor-conversation.js";
import { isDenylistedHost } from "./url-denylist.js";
import { resolveSenderIdentity } from "./inbound/resolve-sender-identity.js";
import { decideSolicitationHold } from "./email-handlers/solicitation-hold.js";
import {
  effectiveSenderTrust,
  parseEmailAuth,
  parseEmailAuthDetail,
  type EmailAuthVerdict,
  type SenderAuthVerdict,
} from "./email-auth.js";
import { isNonActionableSender } from "./email-handlers/audit-sender.js";
import { sniffAttachmentType } from "./attachment-sniff.js";
import {
  automationHeadersJson,
  BURST_THRESHOLD_KEYS,
  burstTripped,
  DEFAULT_BURST_THRESHOLDS,
  detectAutomatedMail,
  isBurstCrossing,
  type BurstThresholds,
} from "./email-handlers/automated-mail.js";
import { logAuditWriteFailure } from "./audit/log-audit-failure.js";

// ---------------------------------------------------------------------------
// Env shape required by this module
// ---------------------------------------------------------------------------
export interface EmailHandlerEnv {
  /** D1 binding — `inbound_emails` persistence + error_logs. */
  DB: D1Database;
  /**
   * OPE-803 — `"true"` routes a quarantined-spam row that names a specific
   * event to admin triage instead of terminating it.
   *
   * ⚠️ Ships **"false"**. Detection runs and is recorded either way; only the
   * routing change is gated. The STOP-gate on the ticket is explicit that the
   * recovery path must not go live until John has seen a dry-run — and it is
   * a plaintext `[vars]` entry, so it must be flipped in
   * `mcp-server/wrangler.toml` and deployed. A dashboard edit is reverted by
   * the next `wrangler deploy`, which replaces the whole block from the
   * committed file.
   */
  SPAM_EVENT_RECOVERY_ENABLED?: string;
  /** OAuth KV is reused with an "email-submit:" prefix for per-sender
   *  rate limiting. Intentional cross-use to avoid a dedicated binding. */
  OAUTH_KV: KVNamespace;
  /** Outbound auto-reply queue — drained by handleEmailBatch in
   *  queue-consumers.ts → env.EMAIL.send (CF Email Sending). */
  EMAIL_JOBS?: Queue<unknown>;
  /** Main app base URL — used by per-intent handlers' main-app calls. */
  MAIN_APP_URL: string;
  /** Shared secret for internal API calls — same convention as cron
   *  sweeps + workflow steps. */
  INTERNAL_API_KEY: string;
  /** Where the entrypoint forwards messages for non-`submit` intents.
   *  Must be a verified destination in Cloudflare Email Routing. */
  SUBMIT_ADMIN_FORWARD?: string;
  /** The InboundEmailWorkflow binding. Uses the global Workflow type
   *  from @cloudflare/workers-types so the retention / id options on
   *  .create() stay in sync with the platform's actual signature. */
  INBOUND_EMAIL: Workflow<{
    messageRowId: string;
    intent: EmailIntent;
    // OPE-202 — threaded to the per-intent handler via HandlerCtx.
    senderTrust?: SenderTrustTier;
    emailAuth?: EmailAuthVerdict;
  }>;
  /** Workers AI binding for the intent classifier. Optional so unit
   *  tests + non-AI environments can omit it; missing → classifier
   *  silently skipped, address-based routing only. */
  AI?: AiBinding;
  /** OPE-68 — shared vendor-assets R2 bucket. Used to persist inbound
   *  poster/PDF attachment bytes at receive-time (they're otherwise
   *  discarded — Email Workers only expose attachment bytes here, not in
   *  the Workflow). Optional so tests / non-R2 envs can omit it; when
   *  unbound, attachment capture no-ops and ingestion proceeds exactly as
   *  before. */
  VENDOR_ASSETS?: R2Bucket;
}

// ForwardableEmailMessage is global per @cloudflare/workers-types.
// OPE-906 — `ForwardableEmailMessage` is a GLOBAL in the generated runtime
// types, so it is re-exported from the ambient declaration rather than imported
// from a package this repo no longer depends on directly.
export type ForwardableEmailMessage = globalThis.ForwardableEmailMessage;

// Per-sender rate-limit tiers. Daily quota varies by sender's account
// state. The anonymous floor preserves anti-reflection behavior for
// senders who don't have a user row (random forged addresses, spammers).
// Verified users get more capacity scaled to their typical legitimate
// usage. Operators (ADMIN) effectively get unlimited for normal use.
// See resolveRateLimitForSender below for the lookup logic.
const ANONYMOUS_LIMIT = 5;
const ROLE_LIMITS: Record<string, number> = {
  USER: 10, // established verified consumer
  VENDOR: 20, // submits applications regularly
  PROMOTER: 30, // actively manages events
  ADMIN: 100, // operator; effectively unlimited for normal use
};
const PER_SENDER_WINDOW_SEC = 86_400;
const MAX_BODY_LEN = 50_000; // chars of body retained for URL extraction
const BODY_EXCERPT_LEN = 500; // chars stored for admin preview
// OPE-156 — cap on the full HTML body persisted to inbound_emails.body_html so
// a pathological newsletter can't approach D1's 2 MB row limit. Real inbound
// mail (raw ≤ ~70 KB incl. attachments) is far under this; the plain-text body
// is already bounded by MAX_BODY_LEN.
const BODY_STORE_MAX = 500_000;
const SOURCE = "mcp:email-handler";

// OPE-68 attachment-capture caps. Per-attachment size ceiling (skip larger)
// and a total-count ceiling (only the first N image/PDF attachments) so a
// pathological many-attachment message can't blow the receive-time budget.
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB per attachment
/**
 * Payload image/PDF attachments stored per email.
 *
 * OPE-760 (2026-09-16) — raised 5 → 8. The UMF Chester Greenwood packet
 * (inbound f8ef71e5) carried six real enclosures and lost the two a vendor has
 * to fill in: the application form and the mobile-vendor licence. Of 111 emails
 * with stored attachments, 4 ever hit this cap and that one lost real content;
 * the others lost only signature icons.
 *
 * The count does not bound BYTES: Email Routing rejects any inbound message over
 * 25 MiB (Cloudflare Email Routing limits page, read 2026-09-16), so this caps
 * R2 puts, not storage. And the OCR step that reads these is byte-budgeted
 * (OPE-954, `ocr-bounds.ts`), so more slots cannot reintroduce the 1 MiB
 * step-output kill.
 */
export const ATTACHMENT_MAX_COUNT = 8;
/**
 * OPE-1578 — the count above decides what gets READ, not what gets KEPT.
 *
 * It used to decide both, so a packet with many enclosures lost its last ones
 * for good, and those are often the forms. Past ATTACHMENT_MAX_COUNT a payload
 * is now stored with `ocrSkipped` and left unread. This ceiling is only a bound
 * on R2 puts per message: Email Routing already rejects anything over 25 MiB.
 */
export const ATTACHMENT_MAX_STORED = 40;
/**
 * OPE-760 — a forwarded message (`message/rfc822`) is a CONTAINER, not content:
 * its only consumer is the DKIM verifier, and OPE-944 hoists the documents
 * inside it as attachments of their own. On f8ef71e5 the 5 MB `.eml` took a
 * payload slot — the largest object, so size-ranking placed it FIRST — and
 * pushed the two smallest real documents out. Containers get their own quota
 * and never consume a payload slot.
 */
export const ATTACHMENT_MAX_CONTAINERS = 1;
/**
 * OPE-760 — separate, smaller quota for signature furniture.
 *
 * Furniture no longer competes with real files for the main cap. It keeps a
 * small allowance of its own so an admin viewing the message still sees the
 * sender's branding, without six social icons costing a poster its slot.
 *
 * ⚠️ NOT shared with OPE-459's URL cap. That was worth checking and the answer
 * is no: this file's `ATTACHMENT_MAX_COUNT` is the only definition, and the
 * URL-side cap OPE-459 describes lives elsewhere. Two coincidental fives, not
 * one constant — so fixing this one does not fix that one.
 */
const ATTACHMENT_MAX_FURNITURE = 2;

// ---------------------------------------------------------------------------
// Entry point — wired from src/index.ts default export
// ---------------------------------------------------------------------------
export async function handleInboundEmail(
  message: ForwardableEmailMessage,
  env: EmailHandlerEnv,
  ctx: ExecutionContext
): Promise<void> {
  // sessionId is used for entrypoint-time logs; the workflow then
  // creates its own instanceId for the workflow-step logs. Both end up
  // in /admin/logs filterable by source.
  const sessionId = crypto.randomUUID();
  const toAddr = message.to.toLowerCase().trim();

  // Outer try/catch — anything unhandled gets a row in error_logs and
  // an admin-forward attempt before re-throwing (CF Email Routing
  // surfaces it in their Activity view).
  try {
    // 1. Parse
    let parsed: Email;
    try {
      // OPE-976 — bounded inline rfc822 nesting; see POSTAL_MIME_OPTIONS.
      parsed = await PostalMime.parse(message.raw, POSTAL_MIME_OPTIONS);
    } catch (err) {
      await logError(env.DB, {
        source: SOURCE,
        message: "PostalMime parse failed",
        error: err,
        sessionId,
        context: { from: maskEmail(message.from), to: toAddr, rawSize: message.rawSize },
      });
      await forwardToAdminBestEffort(message, env, `parse-failed: ${errMsg(err)}`, sessionId);
      return;
    }

    const fromAddr = (parsed.from?.address || message.from || "").toLowerCase().trim();
    // OPE-976 — postal-mime 3.0.0 keeps the whitespace that header folding
    // introduced ("Fair -\r\n  Information" → "Fair -  Information"); 2.7.4
    // collapsed every run to one space. Collapse here so the stored subject is
    // unchanged by the upgrade.
    const subject = (parsed.subject || "").replace(/\s+/g, " ").trim().slice(0, 200);

    // ── OPE-944 — recover a "Forward as attachment", and say WHOSE auth we have.
    //
    // postal-mime already opens a `message/rfc822` part when it judges it
    // `inline`: it merges the submessage text into `.text` and hoists the
    // nested attachments into `.attachments`. It declines when the part carries
    // `Content-Disposition: attachment` — which is precisely the Gmail "Forward
    // as attachment" shape, and precisely the one that preserves the
    // organizer's DKIM signature. So we open that one ourselves, and mirror
    // what postal-mime does for the inline shape, so both forms reach the
    // extractor identically.
    //
    // Fail-soft: a forward we cannot analyse must never cost us the email.
    let forward: ForwardAnalysis | null = null;
    try {
      forward = await analyzeForward({
        attachments: parsed.attachments,
        bodyText: parsed.text,
        resolveTxt: createDohResolver(),
      });
    } catch (err) {
      await logError(env.DB, {
        level: "warn",
        source: SOURCE,
        message: "forward analysis failed; ingestion continues unaffected",
        error: err,
        sessionId,
      });
    }

    // The nested message's own attachments join the outer ones, so the existing
    // ocr-attachments → multi-source-fanout → roster-capture path sees a
    // forwarded roster PDF exactly as it would an attached one.
    const effectiveAttachments = forward?.nested
      ? [...(parsed.attachments ?? []), ...forward.nested.attachments]
      : (parsed.attachments ?? []);

    // Nested body APPENDED rather than substituted: the forwarder's covering
    // note ("here's the packet, deadline is Friday") is often the only place a
    // human says why they sent it, and dropping it to make room for the
    // organizer's prose would lose real information.
    const mergedText = forward?.nested?.text
      ? `${parsed.text ?? ""}\n\n${forward.nested.text}`.trim()
      : (parsed.text ?? "");
    // OPE-1504 — a message with NO text/plain part (Apple Mail sends HTML-only)
    // used to be stored with body_text NULL, so the classifier decided from the
    // subject alone and every reader showed it as empty. Derive the text from
    // the HTML here, before anything reads `bodyText`, so the classifier, the
    // excerpt, the stored row and the workflow all see the same body. Recorded
    // in `capture_meta` so a reader can tell the text was derived.
    const bodyTextFromHtml = !mergedText.trim() && parsed.html ? htmlToPlainText(parsed.html) : "";
    const bodyText = (bodyTextFromHtml || mergedText).slice(0, MAX_BODY_LEN);
    const bodyCaptureMeta = bodyTextFromHtml ? JSON.stringify({ body_text_source: "html" }) : null;
    const bodyHtml = parsed.html || "";
    const bodyTextExcerpt = bodyText.slice(0, BODY_EXCERPT_LEN);
    // OPE-156 — full body persisted for the admin viewer (list preview stays
    // the excerpt). null-coalesced to keep empty parts out of the row.
    const bodyTextStored = bodyText || null;
    const bodyHtmlStored = bodyHtml ? bodyHtml.slice(0, BODY_STORE_MAX) : null;
    // OPE-944 — counts the EFFECTIVE set, so the OPE-467 accounting invariant
    // (every attachment either stored or explained) still balances once a
    // forwarded message's nested parts are in play.
    const attachmentCount = effectiveAttachments.length;
    // OPE-763 — computed once here, spread into every insert below.
    const senderSignals = withForwardSignals(
      extractSenderSignals(message.headers, parsed, fromAddr),
      forward
    );
    // OPE-764 — likewise. Fail-soft: never takes a message down.
    const senderIdentity = await resolveSenderColumns(env, sessionId, fromAddr, bodyText);
    // OPE-1987 (audit MAIL2) — the stored tier is looked up by a spoofable
    // From, so it is honoured only with an aligned DMARC pass. The auth verdict
    // is computed here (it reads headers only) so that EVERY use of
    // `senderTrust` below — the OPE-768 forward thread-joining, the 1c hold,
    // the photo-only reroute, routing and the workflow params — sees the
    // effective tier. `storedSenderTrust` keeps the raw lookup for the mismatch
    // log in 3b-ii. Hoisted above thread resolution by OPE-2025: the resolver
    // used to look the tier up again on its own and trust a From that had not
    // authenticated. Fail-safe: any lookup error reads as `unknown`.
    const storedSenderTrust = await lookupSenderTrust(env.DB, fromAddr);
    const emailAuth = parseEmailAuth(message.headers?.get("Authentication-Results"), fromAddr);
    const senderTrust = effectiveSenderTrust(storedSenderTrust, emailAuth);
    // OPE-768 — likewise: computed once, spread into every insert below.
    const threadColumns = await resolveThreadColumns(env, sessionId, {
      fromAddr,
      toAddr,
      subject,
      inReplyTo: parsed.inReplyTo ?? null,
      emailReferences: parsed.references ?? null,
      forwardOriginalSender: forward?.originalSenderAddress ?? null,
      senderTrust,
    });

    if (!fromAddr) {
      await logError(env.DB, {
        level: "warn",
        source: SOURCE,
        message: "missing from-address; forwarding to admin",
        sessionId,
        context: { to: toAddr, subject, rawSize: message.rawSize },
      });
      await forwardToAdminBestEffort(message, env, "missing-from", sessionId);
      return;
    }

    // 1b. OPE-74 — never-actionable audit/system senders. Our own outbound
    //     notifier (notify@meetmeatthefair.com) loops sent copies back into
    //     inbound_emails as audit copies, and generic system addresses
    //     (noreply@ / postmaster@ / mailer-daemon@) are auto-generated mail a
    //     human can never act on. Left alone, the classifier misfires them into
    //     the human-triage `waiting` queue as pure noise (5 rows sat 4–5 days
    //     each). Short-circuit here — same detect → write-terminal-row → return
    //     shape as the spam-quarantine early return below — recording a TERMINAL
    //     `audit-noop` row for the audit trail BEFORE the intent classifier +
    //     workflow ever run. Best-effort: a failed insert logs and still returns
    //     (never bounces the message, never re-runs the pipeline).
    const nonActionable = isNonActionableSender(fromAddr);
    if (nonActionable.match) {
      try {
        await insertAuditNoopRow(getDb(env.DB), {
          fromAddr,
          toAddr,
          subject,
          bodyTextExcerpt,
          bodyTextStored,
          bodyHtmlStored,
          bodyCaptureMeta,
          senderSignals,
          senderIdentity,
          threadColumns,
          attachmentCount,
          attachments: effectiveAttachments,
          rawSize: message.rawSize,
          messageId: (parsed.messageId || "").trim() || null,
          reason: nonActionable.reason,
        });
        await logError(env.DB, {
          level: "info",
          source: SOURCE,
          message:
            "non-actionable audit/system sender; recorded audit-noop, skipped classifier + workflow",
          sessionId,
          context: { from: maskEmail(fromAddr), to: toAddr, reason: nonActionable.reason },
        }).catch(() => {});
      } catch (err) {
        await logError(env.DB, {
          source: SOURCE,
          message: "failed to insert audit-noop row for non-actionable sender",
          error: err,
          sessionId,
          context: { from: maskEmail(fromAddr), to: toAddr, reason: nonActionable.reason },
        }).catch(() => {});
      }
      return;
    }

    // 1c. OPE-1148 — machine mail is held, never acked, never turned into an
    //     event. Decided from HEADERS and the sender, before the classifier:
    //     on 2026-09-23 the classifier scored Google Calendar reminders 0.90
    //     `new_event`, so confidence cannot be the gate. Then the burst breaker,
    //     for a flood of human-looking mail the header rules cannot see.
    const heldTerminalArgs = {
      fromAddr,
      toAddr,
      subject,
      bodyTextExcerpt,
      bodyTextStored,
      bodyHtmlStored,
      bodyCaptureMeta,
      senderSignals,
      senderIdentity,
      threadColumns,
      attachmentCount,
      attachments: effectiveAttachments,
      rawSize: message.rawSize,
      messageId: (parsed.messageId || "").trim() || null,
    };
    // OPE-1265 — mail to lists@ IS automated bulk mail by design: every arrival
    // carries List-Unsubscribe / precedence:bulk. Holding it here as
    // `held-automated` would swallow every issue before it reached its lane. The
    // list lane is itself a no-reply hold, so it skips this hold and the burst
    // hold below (an ESP send is not a per-address burst).
    const isListAddress = resolveIntent(toAddr) === "list_subscription";
    const automated = isListAddress
      ? null
      : detectAutomatedMail({
          headers: message.headers,
          fromAddr,
          sendingHost: senderSignals.sendingHost,
        });
    if (automated) {
      const operatorRelevant = automated.kind !== "automated";
      try {
        await insertAuditNoopRow(getDb(env.DB), {
          ...heldTerminalArgs,
          reason: automated.reason,
          disposition: {
            intent: "held-automated",
            status: "held-automated",
            routingSource: `automated:${automated.kind}`,
            flagged: operatorRelevant ? 1 : 0,
          },
        });
      } catch (err) {
        await logError(env.DB, {
          source: SOURCE,
          message: "failed to insert held-automated row",
          error: err,
          sessionId,
          context: { from: maskEmail(fromAddr), to: toAddr, reason: automated.reason },
        }).catch(() => {});
      }
      if (automated.kind === "forwarding-confirmation") {
        // Confirming this request is what piped an inbox into submit@. It goes
        // to a human as an ALERT, and nothing here confirms or relays it.
        await forwardToAdminBestEffort(message, env, "forwarding-confirmation", sessionId);
      }
      await logError(env.DB, {
        level: automated.kind === "automated" ? "info" : "error",
        source: SOURCE,
        message:
          automated.kind === "forwarding-confirmation"
            ? `ALERT: someone asked to forward a mailbox into ${toAddr}. Confirming it pipes that inbox into auto-replies. Held; forwarded to the operator; NOT confirmed.`
            : automated.kind === "auto-forwarded"
              ? `auto-forwarded mailbox mail held (no reply, no event): ${automated.reason}`
              : `automated sender held (no reply, no event): ${automated.reason}`,
        sessionId,
        context: { from: maskEmail(fromAddr), to: toAddr, subject, reason: automated.reason },
      }).catch(() => {});
      return;
    }

    const burst = await checkInboundBurst(getDb(env.DB), toAddr, fromAddr);
    if (burst.tripped && !isListAddress) {
      try {
        await insertAuditNoopRow(getDb(env.DB), {
          ...heldTerminalArgs,
          reason: `burst:${burst.counts.messages}msgs/${burst.counts.senders}senders/${burst.thresholds.windowMinutes}m`,
          disposition: {
            intent: "held-automated",
            status: "held-automated",
            routingSource: "automated:burst",
            flagged: 1,
          },
        });
      } catch (err) {
        await logError(env.DB, {
          source: SOURCE,
          message: "failed to insert burst-held row",
          error: err,
          sessionId,
          context: { from: maskEmail(fromAddr), to: toAddr },
        }).catch(() => {});
      }
      if (burst.crossing) {
        await logError(env.DB, {
          level: "error",
          source: SOURCE,
          message: `ALERT: inbound burst on ${toAddr} — ${burst.counts.messages} messages from ${burst.counts.senders} senders in ${burst.thresholds.windowMinutes} min. Auto-replies and event creation paused for this address until the window drains; messages are held for review.`,
          sessionId,
          context: { to: toAddr, counts: burst.counts, thresholds: burst.thresholds },
        }).catch(() => {});
      }
      return;
    }

    // 1c. OPE-278 — an operator-BLOCKED sender, or an attendee-list broker by
    //     sender token / subject shape, is held here: no classifier, no
    //     workflow, no ack. Before this, `blocked` only suppressed the UNROUTED
    //     follow-up question, and a broker on a fresh address re-ran the whole
    //     gauntlet (one got a support-ack through a classifier timeout). The
    //     trust lookup is hoisted here and reused by the trusted fast-path below.
    //     (The lookup and the OPE-1987 effective tier are computed above, before
    //     thread resolution — see the note there.)
    const solicitation = decideSolicitationHold({
      senderTrust,
      subject,
      fromAddr,
      bodyText,
      // OPE-1812 — the body rule never holds an answer to our mail or a list issue.
      expected:
        isListAddress ||
        isReplyInOurConversation({
          inReplyTo: parsed.inReplyTo ?? null,
          references: parsed.references ?? null,
          subject,
          bodyText,
        }),
    });
    if (solicitation) {
      try {
        await insertAuditNoopRow(getDb(env.DB), {
          ...heldTerminalArgs,
          reason: solicitation.reason,
          disposition: {
            intent: "held-automated",
            status: "held-automated",
            routingSource: `solicitation:${solicitation.kind}`,
            // A pattern hold is reviewable in case the shape ever catches a
            // real organizer; an explicit block is the operator's own decision.
            flagged: solicitation.kind === "blocked-sender" ? 0 : 1,
          },
        });
      } catch (err) {
        await logError(env.DB, {
          source: SOURCE,
          message: "failed to insert solicitation-held row",
          error: err,
          sessionId,
          context: { from: maskEmail(fromAddr), to: toAddr, reason: solicitation.reason },
        }).catch(() => {});
      }
      await logError(env.DB, {
        level: "info",
        source: SOURCE,
        message: `solicitation held (no reply, no event): ${solicitation.reason}`,
        sessionId,
        context: { from: maskEmail(fromAddr), to: toAddr, subject, reason: solicitation.reason },
      }).catch(() => {});
      return;
    }

    // 2. Rate limit (silent drop on hit — anti-reflection)
    // Tiered: ADMIN/PROMOTER/VENDOR/USER verified senders get higher
    // daily allowances than the anonymous floor. See ROLE_LIMITS and
    // resolveRateLimitForSender for the lookup logic.
    const senderLimit = await resolveRateLimitForSender(env.DB, fromAddr);
    const allowed = await checkSenderRateLimit(env.OAUTH_KV, fromAddr, senderLimit);
    if (!allowed) {
      await logError(env.DB, {
        level: "warn",
        source: SOURCE,
        message: "rate-limited sender; dropped without reply or forward",
        sessionId,
        context: {
          from: maskEmail(fromAddr),
          subject,
          to: toAddr,
          limit: senderLimit,
          windowSec: PER_SENDER_WINDOW_SEC,
        },
      });
      return;
    }

    // 3. OPE-327 (D-1) — route to a PROJECT first, then to that project's
    //    intent classifier.
    //
    //    Today MMATF is the only tenant with live inbound, so its mail routes
    //    exactly as before and `resolveIntent` is unchanged — the regression
    //    clause. What changes is that the assumption "every email is MMATF's"
    //    is now written down and checked instead of implicit, so a second
    //    project's mail can never be silently handled by MMATF's classifier.
    //
    //    UNROUTED is deliberately not a failure: it falls through to the same
    //    `unknown` intent that already forwards to admin, so nothing is
    //    dropped. Turning UNROUTED into a hold-and-ask reply is the next
    //    increment; making the verdict VISIBLE is what this one buys.
    // NB: named projectRouting, not routing — `routing` is already the
    // intent-routing decision computed further down, and shadowing it here
    // silently broke that call site until tsc caught it.
    const projectRouting = routeToProject({
      toAddress: toAddr,
      fromAddress: fromAddr,
      subject,
    });
    await logError(env.DB, {
      level: "info",
      source: "email-handler:ope-327-router",
      message: `project routing: ${projectRouting.project} — ${projectRouting.reason}`,
      sessionId,
      context: { to: toAddr, project: projectRouting.project, basis: projectRouting.basis },
    });

    //    Resolve address-based intent (always computed — used as
    //    fallback when classifier confidence is below threshold).
    const addressIntent = resolveIntent(toAddr);

    // 3b. Look up sender trust tier (B6, drizzle/0075). Drives the
    //     trusted-sender fast-path decision below. Failure-safe: any
    //     lookup error treats the sender as 'unknown'.
    //     (Hoisted to step 1c — OPE-278 — and reused here.)

    // 3b-ii. WS3e (2026-06-11) — verify the message actually authenticated
    //     before the trusted fast-path honors a (spoofable) From address.
    //     Cloudflare Email Routing attaches an Authentication-Results header;
    //     parseEmailAuth reads ONLY Cloudflare's own (first) header and calls
    //     "pass" only an aligned DMARC pass for fromAddr's domain (OPE-1369).
    //     Anything else — partial, unknown, fail — does not honour the trusted
    //     tier. Trusted senders whose mail isn't a "pass" are logged.
    //     (OPE-1987: `emailAuth` is now computed with the trust lookup above,
    //     and `senderTrust` is already downgraded to `unknown` for this case.)

    // 3b-iii. OPE-315 — a photo-only mail is a photo submission whatever
    //     address it arrived at. John mailed two booth photos to submit@ with
    //     no body; the event-extraction lane tried to read prose that wasn't
    //     there, failed `no-url-prose-failed`, and replied "couldn't pull out
    //     key fields", while the photo-intake lane sat unused because it is
    //     keyed to photos@. Content shape beats recipient address here.
    //
    //     Gated on a trusted sender, per the ticket: photo intake writes to R2
    //     and can attach vendor evidence, so an untrusted stranger must not be
    //     able to reach it by sending an attachment to a public address. An
    //     untrusted photo-only mail keeps its address-based intent exactly as
    //     before.
    let effectiveAddressIntent = addressIntent;
    if (
      addressIntent !== "photo_intake" &&
      // OPE-1265 — a list issue stays in the list lane whatever it carries.
      addressIntent !== "list_subscription" &&
      senderTrust === "trusted" &&
      isPhotoOnlySubmission({ attachments: effectiveAttachments, bodyText })
    ) {
      effectiveAddressIntent = "photo_intake";
      await logError(env.DB, {
        level: "info",
        source: "email-handler:ope-315-photo-only",
        message: `photo-only mail to ${toAddr} rerouted from ${addressIntent} to photo_intake`,
        sessionId,
        context: { from: maskEmail(fromAddr), to: toAddr, addressIntent, attachmentCount },
      });
    }
    if (storedSenderTrust === "trusted" && emailAuth !== "pass") {
      await logError(env.DB, {
        level: emailAuth === "fail" ? "warn" : "info",
        message:
          emailAuth === "fail"
            ? "trusted sender failed email auth — fast-path downgraded (possible From spoof)"
            : emailAuth === "partial"
              ? "trusted sender has no aligned DMARC pass — fast-path not honoured"
              : "trusted sender email auth unverifiable (no Cloudflare Authentication-Results)",
        source: "email-handler:ws3e-auth-gate",
        context: { from: maskEmail(fromAddr), to: toAddr, emailAuth },
      });
    }

    // 3b-iv. OPE-311 (audit A1) — auto-ingest GSC click-milestone mail.
    //
    //     Google sends "Congrats on reaching NK clicks in 28 days" from
    //     sc-noreply@google.com. Those carry the only record we get of a
    //     milestone date, and until now each one was hand-entered as SQL (the
    //     7K milestone was ingested by hand at the retro). Forwarded copies
    //     arrive from a human address, so the subject shape is checked too.
    //
    //     The main-app endpoint owns the parse AND the idempotent upsert, so
    //     this deliberately does NOT re-implement the subject regex here — it
    //     hands over the raw subject/body and lets the single parser decide.
    //     A non-milestone subject is simply parsed to null and ignored, which
    //     is why ordinary sc-noreply mail still routes normally.
    //
    //     Fail-soft throughout: a milestone chart is not worth dropping an
    //     inbound email over, so any error is logged and ingestion continues.
    if (looksLikeGscMilestone(fromAddr, subject)) {
      try {
        const res = await mainAppFetch(env, "/api/admin/analytics/gsc-milestone-ingest", "fetch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            subject,
            body: bodyText,
            email_date: new Date().toISOString(),
            note: `auto-ingested from inbound email (OPE-311), from=${fromAddr}`,
          }),
        });
        await logError(env.DB, {
          level: res.ok ? "info" : "warn",
          source: "email-handler:ope-311-gsc-milestone",
          message: res.ok
            ? `GSC milestone email auto-ingested (status ${res.status})`
            : `GSC milestone auto-ingest returned ${res.status}`,
          sessionId,
          context: { from: maskEmail(fromAddr), subject },
        });

        // OPE-456 scope 1a — a successfully-ingested milestone is TERMINAL.
        //
        // This block already ran and then fell through to the classifier and
        // the submission workflow. One email, two consumers, one of them wrong:
        // the 12K milestone ingested correctly AND the submission lane answered
        // Google Search Console that it forgot to include a link to its event.
        //
        // Terminating here rather than adding a `gsc_milestone` intent to the
        // classifier taxonomy. The taxonomy has many consumers and widening it
        // is a change with reach; this email has no remaining work once the
        // milestone is stored, which is exactly the shape `subscribe@` already
        // uses two blocks below ("handled entirely here... nothing for the
        // classifier or the workflow to do").
        //
        // Gated on `res.ok`, and that is load-bearing: the endpoint returns
        // **400 not_a_milestone** when the subject matches neither shape, so an
        // ordinary sc-noreply email still routes normally. Terminating on the
        // pre-filter alone would swallow real mail.
        if (res.ok) {
          try {
            await insertAuditNoopRow(getDb(env.DB), {
              fromAddr,
              toAddr,
              subject,
              bodyTextExcerpt,
              bodyTextStored,
              bodyHtmlStored,
              bodyCaptureMeta,
              senderSignals,
              senderIdentity,
              threadColumns,
              attachmentCount,
              attachments: effectiveAttachments,
              rawSize: message.rawSize,
              messageId: (parsed.messageId || "").trim() || null,
              reason: "gsc-milestone-ingested",
            });
          } catch (err) {
            await logError(env.DB, {
              source: "email-handler:ope-311-gsc-milestone",
              message: "failed to record terminal row for ingested GSC milestone",
              error: err,
              sessionId,
              context: { from: maskEmail(fromAddr), subject },
            }).catch(() => {});
          }
          await logError(env.DB, {
            level: "info",
            source: "email-handler:ope-311-gsc-milestone",
            message:
              "GSC milestone ingested; skipped classifier + submission workflow (OPE-456 scope 1a)",
            sessionId,
            context: { from: maskEmail(fromAddr), subject },
          }).catch(() => {});
          return;
        }
      } catch (e) {
        await logError(env.DB, {
          level: "warn",
          source: "email-handler:ope-311-gsc-milestone",
          message: "GSC milestone auto-ingest failed (email still processed normally)",
          error: e,
          sessionId,
          context: { from: maskEmail(fromAddr), subject },
        });
      }
    }

    // 3b-v. OPE-317 — subscribe@ is handled entirely here. The sender gets the
    //     normal confirmation email from the main app's subscribe endpoint, so
    //     there is nothing for the classifier or the workflow to do, and
    //     nothing to forward to admin (shouldForwardToAdmin excludes it).
    //     Failsoft: a subscribe that doesn't reach the endpoint is logged and
    //     the email still records normally, rather than throwing away the row.
    if (effectiveAddressIntent === "newsletter_subscribe") {
      await handleNewsletterSubscribeEmail(env, fromAddr);
    }

    // 3c. Compute the routing decision: maybe run the classifier, maybe
    //     short-circuit via the trusted-sender fast-path, always end
    //     with a `routed` array of {intent, ...} for the INSERT loop.
    const routing = await computeRouting({
      env,
      sessionId,
      addressIntent: effectiveAddressIntent,
      senderTrust,
      emailAuth,
      toAddr,
      fromAddr,
      subject,
      bodyText,
      bodyHtml,
      inReplyTo: parsed.inReplyTo ?? null,
      references: parsed.references ?? null,
      attachmentCount,
      attachmentTypes: effectiveAttachments
        .map((a) => a.mimeType || "")
        .filter((t) => t.length > 0),
    });

    // OPE-1615 — the classifier ran and never answered. That is "we don't know
    // yet", so this row gets no verdict, no lane and no reply now: the workflow
    // re-classifies on CLASSIFY_RETRY_DELAYS_SEC before it dispatches anything.
    const deferClassification = shouldDeferClassification(routing);

    // 4. Spam quarantine (spec §C.6). When the classifier confidently
    //    flagged spam, we INSERT for audit then bail out — no forward,
    //    no workflow create, no auto-reply. Mirrors the rate-limit
    //    silent-drop pattern above.
    if (routing.spamQuarantine) {
      const spamRowId = await insertSpamAuditRow(getDb(env.DB), {
        env,
        sessionId,
        fromAddr,
        toAddr,
        subject,
        bodyTextExcerpt,
        bodyTextStored,
        bodyHtmlStored,
        bodyCaptureMeta,
        senderSignals,
        senderIdentity,
        threadColumns,
        message,
        parsed,
        attachmentCount,
        attachments: effectiveAttachments,
        routing,
      });
      // OPE-803 — record what the triple detector saw on this quarantined row.
      //
      // This runs while `SPAM_EVENT_RECOVERY_ENABLED` is "false", and that is
      // the point: a flag shipped dark with no telemetry gives John nothing to
      // decide on, and "we built it and turned it off" is indistinguishable
      // from "we built it and it never ran". These rows ARE the dry-run.
      //
      // Only the quarantine path needs this. A RECOVERED row marks itself —
      // `flagged_for_review = 1` and `routing_source = 'spam_event_recovery'`
      // sit on the inbound row — whereas a quarantined row leaves no trace at
      // all, which is the condition this ticket was filed about.
      //
      // Misses are recorded too, carrying `read`/`truncated`, because a miss on
      // a 500-char excerpt means "the body was discarded before OPE-762 landed
      // on 2026-09-02", not "there was no event in it".
      if (routing.eventTriple && spamRowId) {
        await recordSpamTripleObservation(getDb(env.DB), {
          inboundEmailId: spamRowId,
          triple: routing.eventTriple,
        });
      }
      return;
    }

    // 5. Forward to admin synchronously if applicable. Decision is
    //    based on the FIRST routed intent (parent of multi-intent rides
    //    its own forward decision via the catch-all path). Lifecycle:
    //    ForwardableEmailMessage cannot survive into a workflow step —
    //    this is the only chance.
    const primaryRouted = routing.routed[0];
    if (shouldForwardToAdmin(primaryRouted.intent)) {
      await forwardToAdminBestEffort(message, env, `intent:${primaryRouted.intent}`, sessionId);
    }

    // 6. Pick URL from body (used by `submit` / `new_event` intent
    //    only, but stored unconditionally so the row is self-contained
    //    for future intents).
    // OPE-452 — pick the URL from the sender's NEW text, not from the quoted
    // copy of our own outbound reply beneath it.
    //
    // Emma Welford's reply carried three organizer-confirmed dates and no URL
    // whatsoever, yet the row recorded
    // `https://meetmeatthefair.com/promoters/paradise-city-arts-festivals` —
    // a link that appears only inside the quote of what WE sent her. On any
    // reply, the more helpful our original message was, the more of our own
    // links there are to misattribute to the person answering us.
    //
    // Falls back to the full body when there is no quoted region, when the
    // quote belongs to a FORWARD (there the quoted text is the submission), or
    // when the sender bottom-posted — see stripQuotedReply.
    const newText = stripQuotedReply(bodyText);
    const quotedReplyStripped = newText !== bodyText;
    // When a quoted reply was removed, the HTML alternative still contains that
    // same quote and cannot be stripped as cheaply — so it is not consulted.
    // The honest result for a reply whose new text carries no link is NO url,
    // which is exactly Emma's case: she sent three dates and zero URLs.
    const parsedUrl = pickPrimaryUrl(newText, quotedReplyStripped ? "" : bodyHtml);

    // 6b. Capture Message-ID for dedup. RFC 5322 §3.6.4 guarantees a
    //     globally unique value when present; absence is a real signal
    //     (automated senders sometimes omit it) — those messages skip
    //     dedup and proceed with the legacy "always insert" behavior.
    const messageId = (parsed.messageId || "").trim() || null;

    // 6c. OPE-68 — capture poster/PDF attachment bytes to R2 at receive-time.
    //     Email Workers expose attachment content ONLY here (the Workflow
    //     can't re-fetch it), so this is the one chance to persist them. This
    //     is STRICTLY best-effort + additive: the whole block is try/caught so
    //     a storage/parse failure NEVER throws, blocks, or changes ingestion —
    //     on any failure we fall through to exactly today's behavior with
    //     attachmentRefsJson=null. Same posture as the best-effort analytics /
    //     email sends elsewhere. Runs AFTER the spam-quarantine early-return so
    //     junk attachments are never stored.
    let attachmentRefsJson: string | null = null;
    let attachmentSkipsJson: string | null = null;
    if (attachmentCount > 0) {
      try {
        // OPE-1364 — dedup on message_id BEFORE anything is written, then store
        // under a random per-delivery key. See captureDeliveryAttachments.
        const capture = await captureDeliveryAttachments(
          getDb(env.DB),
          env.VENDOR_ASSETS,
          messageId,
          effectiveAttachments
        );
        if (capture.duplicateOf !== null) {
          await logError(env.DB, {
            level: "warn",
            source: SOURCE,
            message:
              "duplicate inbound delivery (message_id seen); skipping before attachment capture",
            sessionId,
            context: {
              from: maskEmail(fromAddr),
              to: toAddr,
              subject,
              messageId,
              priorRowId: capture.duplicateOf,
            },
          }).catch(() => {});
          return;
        }
        const { refs, skipped } = capture;
        if (refs.length > 0) attachmentRefsJson = JSON.stringify(refs);
        if (skipped.length > 0) attachmentSkipsJson = JSON.stringify(skipped);

        // OPE-467 — the invariant. Every attachment we were handed is either
        // stored or explained; anything else means a part went missing between
        // `attachment_count` and both records, which is a genuine capture fault
        // rather than a policy decision.
        //
        // Warn-only by design. The alternative is failing ingestion over an
        // accounting discrepancy, which would throw away the email as well as
        // the attachment. `[[feedback_suppressing_alert_does_not_fix_state]]`
        // cuts the other way here: the state IS recorded now (in
        // attachment_skips), so this line is the alert, not a substitute for a
        // fix. The OPE-464 `extract.attachment_lost` emitter reads this shape.
        // OPE-1578 — a read-only skip is already counted in `refs`.
        const accountedFor = refs.length + skipped.filter((k) => !isStoredSkip(k)).length;
        if (accountedFor !== attachmentCount) {
          await logError(env.DB, {
            level: "warn",
            source: SOURCE,
            message: `attachment accounting mismatch: claimed ${attachmentCount}, stored ${refs.length}, skipped ${skipped.length}`,
            sessionId,
            context: {
              from: maskEmail(fromAddr),
              to: toAddr,
              attachmentCount,
              stored: refs.length,
              skipped: skipped.length,
              faultSignature: `extract.attachment_lost:${attachmentCount - accountedFor}`,
            },
          }).catch(() => {});
        }
      } catch (err) {
        await logError(env.DB, {
          level: "warn",
          source: SOURCE,
          message: "attachment capture failed; continuing without attachment_refs",
          error: err,
          sessionId,
          context: { from: maskEmail(fromAddr), to: toAddr, attachmentCount },
        }).catch(() => {});
      }
    }

    // 7. INSERT inbound_emails row(s). Single-intent → one row.
    //    Multi-intent → one parent row (intent='multi') + N child
    //    rows (parent_email_id → parent.id). Parent row dedups on
    //    message_id; children share the parent's message_id is fine
    //    because the partial UNIQUE doesn't cover children (their
    //    messageId is null — see the .map below). The first multi-
    //    intent INSERT also acts as the dedup gate for the whole
    //    family — if the parent INSERT no-ops on conflict, we skip
    //    children too (same delivery already being handled).
    //
    //    Why .onConflictDoNothing without a target: see the
    //    pre-classifier comment block below — same SQLite partial-
    //    index limitation, same workaround.
    const now = new Date();
    const db = getDb(env.DB);
    const isMulti = routing.routed.length > 1;

    let parentRowId: string | null = null;
    if (isMulti) {
      parentRowId = crypto.randomUUID();
      let parentInserted: { id: string }[];
      try {
        parentInserted = await db
          .insert(inboundEmails)
          .values({
            id: parentRowId,
            receivedAt: now,
            fromAddress: fromAddr,
            toAddress: toAddr,
            subject: subject || null,
            intent: "multi",
            status: "received",
            workflowInstanceId: null,
            bodyTextExcerpt: bodyTextExcerpt || null,
            bodyText: bodyTextStored,
            bodyHtml: bodyHtmlStored,
            captureMeta: bodyCaptureMeta,
            // OPE-763 / OPE-764 — report-only capture; nothing branches on these.
            ...senderSignals,
            ...senderIdentity,
            ...threadColumns,
            parsedUrl,
            attachmentCount,
            attachmentRefs: attachmentRefsJson,
            attachmentSkips: attachmentSkipsJson,
            rawSize: message.rawSize,
            error: null,
            messageId,
            classifiedIntent: "multi" as ClassifiedIntent,
            classifiedSubIntent: null,
            classifiedConfidence: routing.aggregateConfidence,
            classifiedRationale: routing.aggregateRationale,
            classifiedAt: now,
            classifierVersion: routing.classifierVersion,
            routingSource: routing.routingSource,
            routedToWorkflow: null,
            flaggedForReview: routing.flaggedForReview ? 1 : 0,
            parentEmailId: null,
            // OPE-254 — persist threading headers so a handler can match a
            // reply back to the inbound it answers (e.g. photo-intake resolve).
            inReplyTo: parsed.inReplyTo ?? null,
            emailReferences: parsed.references ?? null,
            createdAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: inboundEmails.id });
      } catch (err) {
        await logError(env.DB, {
          source: SOURCE,
          message: "failed to insert multi-intent parent row; aborting",
          error: err,
          sessionId,
          context: { from: maskEmail(fromAddr), to: toAddr, subject },
        });
        return;
      }
      if (parentInserted.length === 0) {
        await discardStoredAttachments(env.VENDOR_ASSETS, attachmentRefsJson);
        await logError(env.DB, {
          level: "warn",
          source: SOURCE,
          message: "duplicate inbound delivery (multi-intent); skipping",
          sessionId,
          context: { from: maskEmail(fromAddr), to: toAddr, subject, messageId },
        });
        return;
      }
    }

    // Insert one row per routed entry. For single-intent, this is the
    // sole row. For multi-intent, these are children of parentRowId.
    const childRowIds: string[] = [];
    for (let i = 0; i < routing.routed.length; i++) {
      const r = routing.routed[i];
      const rowId = crypto.randomUUID();
      let inserted: { id: string }[];
      try {
        inserted = await db
          .insert(inboundEmails)
          .values({
            id: rowId,
            receivedAt: now,
            fromAddress: fromAddr,
            toAddress: toAddr,
            subject: subject || null,
            intent: r.intent,
            status: "received",
            workflowInstanceId: null,
            bodyTextExcerpt: bodyTextExcerpt || null,
            bodyText: bodyTextStored,
            bodyHtml: bodyHtmlStored,
            captureMeta: bodyCaptureMeta,
            // OPE-763 / OPE-764 — report-only capture; nothing branches on these.
            ...senderSignals,
            ...senderIdentity,
            ...threadColumns,
            parsedUrl: r.refUrl ?? parsedUrl,
            attachmentCount,
            attachmentRefs: attachmentRefsJson,
            attachmentSkips: attachmentSkipsJson,
            rawSize: message.rawSize,
            error: null,
            // Single-intent rows carry messageId for dedup; child rows
            // get null so the partial-unique on message_id doesn't
            // collide across the family.
            messageId: parentRowId ? null : messageId,
            // OPE-1615 — a deferred row stores no intent and no confidence: it
            // must never read `unclear`/0 while a retry is pending. The
            // `classifier-error:` rationale stays as the evidence of why.
            classifiedIntent: deferClassification ? null : r.classifiedIntent,
            classifiedSubIntent: deferClassification ? null : r.classifiedSubIntent,
            classifiedConfidence: deferClassification ? null : r.confidence,
            classifiedRationale: r.rationale,
            classifiedAt: routing.classifierVersion && !deferClassification ? now : null,
            replyKind: deferClassification ? classifyRetryReplyKind(0) : null,
            classifierVersion: routing.classifierVersion,
            routingSource: r.routingSource,
            routedToWorkflow: null,
            flaggedForReview: r.flaggedForReview ? 1 : 0,
            parentEmailId: parentRowId,
            // OPE-254 — see multi-parent insert above. The correction reply
            // that names a held photo's fair lands here (single-intent path).
            inReplyTo: parsed.inReplyTo ?? null,
            emailReferences: parsed.references ?? null,
            createdAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: inboundEmails.id });
      } catch (err) {
        await logError(env.DB, {
          source: SOURCE,
          message: `failed to insert inbound_emails row [${i}]; aborting remaining`,
          error: err,
          sessionId,
          context: { from: maskEmail(fromAddr), to: toAddr, subject, intent: r.intent },
        });
        return;
      }
      if (inserted.length === 0) {
        // Should only happen for single-intent rows (messageId dedup).
        // Multi-intent children have null messageId; their parent INSERT
        // already handled the dedup gate.
        //
        // OPE-1364 — reached only by a concurrent duplicate that passed the
        // pre-capture check too. Its attachments went to fresh random keys
        // that no row references; delete them so a race leaves no orphans.
        // (Single-intent only: a multi-intent child can't conflict, and its
        // refs already belong to the parent row that did insert.)
        if (!parentRowId) {
          await discardStoredAttachments(env.VENDOR_ASSETS, attachmentRefsJson);
        }
        await logError(env.DB, {
          level: "warn",
          source: SOURCE,
          message: "duplicate inbound delivery; skipping workflow create",
          sessionId,
          context: { from: maskEmail(fromAddr), to: toAddr, subject, intent: r.intent, messageId },
        });
        return;
      }
      childRowIds.push(rowId);
    }

    // 8. Create workflow instance(s). One per child row. Spec §C.5
    //    caps multi-intent at 4 children; classifier already enforced
    //    this when building the routed array.
    const workflowInstanceIds: string[] = [];
    for (let i = 0; i < childRowIds.length; i++) {
      const rowId = childRowIds[i];
      const r = routing.routed[i];
      try {
        const instance = await env.INBOUND_EMAIL.create({
          // OPE-202 — thread the sender trust tier + email-auth verdict computed
          // above so the per-intent handler (e.g. photo_intake) can gate on
          // "authenticated + trusted" without re-deriving.
          params: {
            messageRowId: rowId,
            intent: r.intent,
            senderTrust,
            emailAuth,
            // OPE-1615 — the classifier inputs the retry needs; the body is
            // re-read from the row rather than carried in the params.
            ...(deferClassification
              ? {
                  classifyRetry: {
                    addressIntent: effectiveAddressIntent,
                    toAddress: toAddr,
                    fromAddress: fromAddr,
                    senderTrustTier: senderTrust,
                    isReplyToOurThread: isReplyInOurConversation({
                      inReplyTo: parsed.inReplyTo ?? null,
                      references: parsed.references ?? null,
                      subject,
                      bodyText,
                    }),
                    attachmentCount,
                    attachmentTypes: effectiveAttachments
                      .map((a) => a.mimeType || "")
                      .filter((t) => t.length > 0),
                  },
                }
              : {}),
          },
          retention: { successRetention: "7 days", errorRetention: "7 days" },
        });
        workflowInstanceIds.push(instance.id);
      } catch (err) {
        // Workflow creation failed — row is still in 'received' state;
        // the stale-row sweep (commit 10f0e2e) will retry it. Don't
        // abort siblings; each child's workflow is independent.
        workflowInstanceIds.push("");
        await logError(env.DB, {
          source: SOURCE,
          message: "INBOUND_EMAIL.create failed; row remains in 'received' state",
          error: err,
          sessionId,
          context: { messageRowId: rowId, intent: r.intent, from: maskEmail(fromAddr) },
        });
      }
    }

    ctx.waitUntil(
      (async () => {
        try {
          for (let i = 0; i < childRowIds.length; i++) {
            const id = workflowInstanceIds[i];
            if (!id) continue;
            await db
              .update(inboundEmails)
              .set({ workflowInstanceId: id })
              .where(eq(inboundEmails.id, childRowIds[i]));
          }
        } catch (err) {
          await logError(env.DB, {
            level: "warn",
            source: SOURCE,
            message: "failed to write workflow_instance_id back to row(s)",
            error: err,
            sessionId,
            context: { childRowIds, workflowInstanceIds },
          });
        }
      })()
    );
  } catch (err) {
    await logError(env.DB, {
      source: SOURCE,
      message: "unhandled exception in email entrypoint",
      error: err,
      sessionId,
      context: { from: maskEmail(message.from), to: toAddr, rawSize: message.rawSize },
    }).catch(() => {});
    throw err;
  }
}

// ---------------------------------------------------------------------------
// URL extraction (pure)
// ---------------------------------------------------------------------------

/**
 * OPE-1086 — trailing characters that cannot belong to a URL in this position.
 *
 * Gmail renders a Mailchimp-bolded line as `*…*` in the `text/plain`
 * alternative, and the tokenizer (`[^\s<>"']+`) takes everything up to
 * whitespace — so a forwarded newsletter stored
 * `…/stephen-kings-79th-birthday-carnival/*` and replied `unfetchable-url`.
 * The same URL without the asterisk returns HTTP 200. One character dropped a
 * 60-vendor craft fair on the day it ran.
 *
 * `)`, `]` and `}` are stripped only when UNBALANCED: a path may legitimately
 * end in a closing bracket (Wikipedia-style `…/Foo_(bar)`), and stripping that
 * unconditionally — as this did before — breaks a working URL. Openers are
 * counted across the whole token, so `…/Foo_(bar)` keeps its parenthesis while
 * `(see …/foo)` loses the one it never opened.
 */
const TRAILING_NOISE = new Set([..."*_.,;:!?>\"'`", "”", "’", "»"]);
const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

export function stripUrlTrailingNoise(token: string): string {
  let out = token;
  // Repeated: a bolded sentence end leaves two ("…/path/*." → "…/path/").
  for (let guard = 0; guard < 8 && out.length > 0; guard++) {
    const last = out[out.length - 1];
    if (CLOSERS[last]) {
      const opens = out.split(CLOSERS[last]).length - 1;
      const closes = out.split(last).length - 1;
      if (closes <= opens) break; // balanced — part of the path
      out = out.slice(0, -1);
      continue;
    }
    if (!TRAILING_NOISE.has(last)) break;
    out = out.slice(0, -1);
  }
  return out;
}

function cleanUrl(raw: string): string | null {
  // Leading `<("'` only. A leading `*` or `_` is never IN the token — the
  // tokenizer starts matching at `https`, so the opening bold marker is already
  // outside it (OPE-1086 scope 2, confirmed by test, not by reading). Adding
  // them here was dead code: the mutation that removed them changed nothing.
  const u = stripUrlTrailingNoise(raw.trim().replace(/^[<("']+/, ""));
  try {
    const p = new URL(u);
    if (p.protocol !== "http:" && p.protocol !== "https:") return null;
    // OPE-459 — a dotless host is not a reachable public URL, and in practice
    // means the string was cut off mid-host. `https://gomarthasvineyard.com/…`
    // truncated at a body-length boundary becomes `https://go`, which `new URL`
    // parses perfectly happily as host `go` — so a real regional events
    // calendar was replaced by a fetch of `https://go/` that could only ever
    // fail, and did, silently.
    //
    // The root cause was fixed upstream (the caller now reads the full body,
    // not the 500-char preview). This stays as the cheap general guard: any
    // future truncation, anywhere, is rejected here rather than turned into a
    // plausible-looking request. `localhost` and intranet hosts are not valid
    // submission sources either, so nothing legitimate is lost.
    if (!p.hostname.includes(".")) return null;
    return p.toString();
  } catch {
    return null;
  }
}

export function pickPrimaryUrl(text: string, html: string): string | null {
  // Tracking/redirect hosts (Mailchimp click-trackers, URL shorteners,
  // ESP wrappers) are filtered via url-denylist.ts before they can
  // become `parsedUrl`. Forwarded marketing emails surface those
  // before the actual event link; treating one as the event URL
  // caused analyst K1 (2026-05-29 PM) — the AI extractor returned
  // zero events from a Mailchimp redirect page and the sender got an
  // `extract-failed` reply even though her body had name + date in
  // plain text. With the denylisted URL skipped, either the next
  // real URL wins OR (more commonly with forwards) parsedUrl ends up
  // null and the message routes to the free-text branch.
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    const cleaned = cleanUrl(m[0]);
    if (cleaned && !isDenylistedHost(cleaned)) return cleaned;
  }
  for (const m of html.matchAll(/href=["']([^"']+)["']/g)) {
    const cleaned = cleanUrl(m[1]);
    if (cleaned && !isDenylistedHost(cleaned)) return cleaned;
  }
  return null;
}

/**
 * Collect ALL distinct URLs from text + html body for B1 multi-URL
 * submission fan-out. Order preserved (text URLs in document order,
 * then html href URLs that weren't already seen in text). Deduplicates
 * on the cleaned-URL string after normalization via cleanUrl.
 *
 * `cap` bounds the result length — we hard-stop at the caller's cap
 * BEFORE returning, so admin-forward-on-overflow logic in the workflow
 * can detect "the email had more URLs than we processed" by comparing
 * the returned length to the cap.
 */
export function extractAllUrls(text: string, html: string, cap: number = 10): string[] {
  // Same denylist filter as pickPrimaryUrl — see that function's comment
  // block. Critical for multi-URL submissions too: B1 fan-out shouldn't
  // try to fetch a Mailchimp click-tracker as one of its N URLs.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    const cleaned = cleanUrl(m[0]);
    if (cleaned && !isDenylistedHost(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length >= cap) return out;
    }
  }
  for (const m of html.matchAll(/href=["']([^"']+)["']/g)) {
    const cleaned = cleanUrl(m[1]);
    if (cleaned && !isDenylistedHost(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length >= cap) return out;
    }
  }
  return out;
}

/**
 * OPE-1894 — every URL in a text body, in order, deduped, NOT capped, with the
 * denylisted ones kept and marked. extractAllUrls drops denylisted hosts and
 * stops at its cap, so neither group left any trace; this is the scan the
 * link pick (link-ranking.ts) and the per-source disposition record are built
 * from. Same regex and cleaning as extractAllUrls.
 *
 * `hardLimit` bounds a pathological body (a pasted link dump); 200 links is far
 * past any real submission and keeps the stored JSON small.
 */
export function scanAllBodyUrls(
  text: string,
  hardLimit: number = 200
): Array<{ url: string; denylisted: boolean }> {
  const seen = new Set<string>();
  const out: Array<{ url: string; denylisted: boolean }> = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    const cleaned = cleanUrl(m[0]);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push({ url: cleaned, denylisted: isDenylistedHost(cleaned) });
    if (out.length >= hardLimit) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// OPE-68 — attachment capture (best-effort; NEVER throws into the handler)
// ---------------------------------------------------------------------------

/** One persisted attachment. Serialized as a JSON array into
 *  inbound_emails.attachment_refs. `key` is the R2 object key in the
 *  mmatf-vendor-assets bucket. */
export interface AttachmentRef {
  key: string;
  name: string;
  mimeType: string;
  size: number;
  /** OPE-1578 — stored but past ATTACHMENT_MAX_COUNT, so OCR and the photo lane
   *  leave it alone. It can still be fetched. Absent means normal. */
  ocrSkipped?: boolean;
}

/** Minimal attachment shape captured — matches postal-mime's Attachment
 *  (subset). Kept local so the helper is unit-testable without postal-mime. */
interface CapturableAttachment {
  filename: string | null;
  mimeType: string;
  content: ArrayBuffer | Uint8Array | string;
  /**
   * OPE-760 — the signals that make the cap content-aware.
   *
   * These were the actual defect. PostalMime supplies `contentId`,
   * `disposition` and `related` on every attachment, and this interface threw
   * all three away — so `captureAttachments` COULD NOT tell a 600-byte
   * LinkedIn icon from a 900 KB poster even in principle, and fell back to
   * arrival order. The cap was not content-blind by choice; it was blind
   * because the type it operates on is.
   *
   * Optional so existing callers keep compiling; absent simply means "no
   * signal", which classifies as payload — the safe direction, since a
   * misclassified payload is merely stored, while a misclassified poster is
   * lost.
   */
  contentId?: string;
  disposition?: AttachmentDispositionToken | null;
  related?: boolean;
}

/**
 * Largest an inline, `cid:`-referenced image can be and still be assumed to be
 * signature furniture rather than a payload.
 *
 * 64 KB. The observed specimen (inbound `ce16f4a1`, pat.tamarack@ct.gov) is the
 * calibration: four social icons at 498–713 B, a LinkedIn icon at 1,083 B, and
 * a CT DEEP logo at 24,897 B — all six `cid:`-referenced Outlook signature
 * graphics. 64 KB clears the logo with room to spare.
 *
 * Deliberately generous, and the asymmetry is why: a poster misread as
 * furniture is only DEPRIORITISED, never discarded, because furniture has its
 * own quota below. A payload misread the other way costs a slot. So the
 * threshold errs toward calling small inline images furniture.
 */
const SIGNATURE_MAX_BYTES = 64 * 1024;

/**
 * Is this attachment signature furniture rather than something the sender
 * meant to send us?
 *
 * Two signals, BOTH required: it is referenced from the body (`cid:` /
 * `inline` / `related`) AND it is small. Either alone is wrong — a fair
 * routinely embeds its poster inline, and plenty of real files are small.
 *
 * Pure, and exported, so the classification can be tested against the real
 * specimen without a mailbox.
 */
export function isSignatureFurniture(
  a: Pick<CapturableAttachment, "mimeType" | "contentId" | "disposition" | "related">,
  sizeBytes: number
): boolean {
  const mime = (a.mimeType || "").toLowerCase();
  // A PDF is never signature furniture, whatever its disposition says.
  if (!mime.startsWith("image/")) return false;
  const embedded = !!a.contentId || a.disposition === "inline" || a.related === true;
  return embedded && sizeBytes > 0 && sizeBytes <= SIGNATURE_MAX_BYTES;
}

/**
 * OPE-1364 — has a delivery with this Message-ID already been recorded?
 * Returns the prior row id, or null (also for a null Message-ID: those skip
 * dedup, as they always have). Same column the INSERT's partial-unique index
 * covers, so this answers exactly the question the INSERT gate would.
 * Exported for unit tests.
 */
export async function findPriorDeliveryByMessageId(
  db: Db,
  messageId: string | null
): Promise<string | null> {
  if (!messageId) return null;
  const [row] = await db
    .select({ id: inboundEmails.id })
    .from(inboundEmails)
    .where(eq(inboundEmails.messageId, messageId))
    .limit(1);
  return row?.id ?? null;
}

/**
 * OPE-1364 — the receive-time attachment step for one delivery.
 *
 * 1. If a row with this Message-ID already exists, return `{ duplicateOf }`
 *    having written NOTHING. This used to be decided only at the row INSERT,
 *    after the bytes were stored under a key derived from the sender's
 *    Message-ID: a second email reusing a Message-ID (anyone on the thread has
 *    it) overwrote the original message's attachments, then had its own row
 *    skipped as a "duplicate", leaving the original row's attachment_refs
 *    (OCR, poster hero, photo intake) pointing at the attacker's file.
 * 2. Otherwise store under a RANDOM group id. The Message-ID lives only in
 *    the row. Readers take keys from attachment_refs and never rebuild them.
 *
 * Redelivery idempotency: a true redelivery stops at (1). Two concurrent
 * copies can both pass (1); the INSERT's partial-unique index still picks one,
 * and the loser deletes its own freshly-keyed objects
 * (discardStoredAttachments), so neither case leaves orphans or touches the
 * winner's bytes.
 *
 * The lookup is fail-open: an error there falls through to the INSERT gate,
 * which is the previous behaviour. Exported for unit tests.
 */
export async function captureDeliveryAttachments(
  db: Db,
  bucket: R2Bucket | undefined,
  messageId: string | null,
  attachments: CapturableAttachment[] | undefined
): Promise<{ duplicateOf: string } | ({ duplicateOf: null } & AttachmentCapture)> {
  const prior = await findPriorDeliveryByMessageId(db, messageId).catch(() => null);
  if (prior) return { duplicateOf: prior };
  const capture = await captureAttachments(bucket, crypto.randomUUID(), attachments);
  return { duplicateOf: null, ...capture };
}

/**
 * OPE-1364 — delete objects this delivery stored when its row lost the
 * message_id INSERT race. Best-effort; never throws. Only `inbound-attachments/`
 * keys are touched. Exported for unit tests.
 */
export async function discardStoredAttachments(
  bucket: R2Bucket | undefined,
  refsJson: string | null
): Promise<void> {
  if (!bucket || !refsJson) return;
  try {
    const refs = JSON.parse(refsJson) as AttachmentRef[];
    const keys = refs
      .map((r) => r?.key)
      .filter((k): k is string => typeof k === "string" && k.startsWith("inbound-attachments/"));
    if (keys.length > 0) await bucket.delete(keys);
  } catch {
    // An orphan is a storage cost, not a correctness fault.
  }
}

/** Filesystem-safe attachment name for the R2 key. Collapses anything that
 *  isn't a safe filename char to a dash, trims, and caps length. */
export function sanitizeAttachmentName(name: string | null, index: number): string {
  const base = (name || `attachment-${index}`).trim();
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : `attachment-${index}`;
}

/** Normalize postal-mime attachment content to bytes for sizing + R2 put.
 *  Binary attachments arrive as ArrayBuffer/Uint8Array; a string body (rare,
 *  e.g. utf8 text parts mislabeled) is UTF-8 encoded. Returns null when the
 *  content can't be turned into non-empty bytes. */
function attachmentBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array | null {
  let bytes: Uint8Array;
  if (typeof content === "string") {
    bytes = new TextEncoder().encode(content);
  } else if (content instanceof Uint8Array) {
    bytes = content;
  } else {
    bytes = new Uint8Array(content);
  }
  return bytes.byteLength > 0 ? bytes : null;
}

/**
 * Why an attachment we were handed did not end up in R2.
 *
 * OPE-467 — every one of these was previously a bare `continue`. The filters
 * are mostly CORRECT (we do not want a 40 MB .mov or a signature GIF), but an
 * unrecorded filter is indistinguishable from a bug: the defect sat live for
 * three months and was found by hand-diffing `attachment_count` against
 * `attachment_refs`.
 */
export type AttachmentSkipReason =
  /** Past a quota and NOT stored: furniture or container quota, or
   *  ATTACHMENT_MAX_STORED. */
  | "over-count-cap"
  /** OPE-1578 — stored and fetchable, but past ATTACHMENT_MAX_COUNT, so it was
   *  not read. Deliberately a different string: nothing is lost. */
  | "ocr-skipped:over-count-cap"
  /** Not image/* or application/pdf — a .docx roster, a calendar invite, a .eml. */
  | "unsupported-type"
  /** Over ATTACHMENT_MAX_BYTES. */
  | "too-large"
  /** Zero-length or undecodable content. */
  | "empty"
  /** OPE-1364 — declared as media, but the bytes are none of JPEG / PNG / GIF /
   *  WebP / HEIC / HEIF / PDF. Includes every SVG (refused by policy: it is an
   *  image type that executes script). */
  | "unrecognized-content"
  /** The R2 put threw. The only reason here that is unambiguously a fault. */
  | "put-failed"
  /** OPE-467 recheck — the message itself was quarantined or held without
   *  processing (spam, our own loopback, automated mail), so capture never ran
   *  BY POLICY. Recorded so the policy reads as a decision, not a loss: before
   *  this, every spam row with an attachment showed up as `unaccounted`. */
  | "not-captured:quarantined";

/** OPE-467 recheck — the skips for a message whose attachments are not
 *  captured at all (the spam-quarantine and audit-noop terminal rows). One
 *  entry per attachment, in arrival order, so the accounting invariant
 *  `attachment_count == stored + skipped` holds on those rows too. Returns
 *  null for no attachments, matching the main insert's "null when empty". */
export function quarantinedAttachmentSkips(
  attachments: ReadonlyArray<{
    filename: string | null;
    mimeType: string;
    content: ArrayBuffer | Uint8Array | string;
  }>
): string | null {
  if (attachments.length === 0) return null;
  const skips: AttachmentSkip[] = attachments.map((a, i) => ({
    index: i,
    name: sanitizeAttachmentName(a.filename, i),
    mimeType: a.mimeType || "application/octet-stream",
    size: attachmentBytes(a.content)?.byteLength ?? 0,
    reason: "not-captured:quarantined",
  }));
  return JSON.stringify(skips);
}

/** OPE-1578 — true when this skip describes a file we DID store. */
export function isStoredSkip(skip: Pick<AttachmentSkip, "reason">): boolean {
  return skip.reason === "ocr-skipped:over-count-cap";
}

export interface AttachmentSkip {
  /** Position in the ORIGINAL attachment list, so a skip can be lined up
   *  against the stored keys (which embed the same index). */
  index: number;
  name: string;
  mimeType: string;
  size: number;
  reason: AttachmentSkipReason;
  /**
   * OPE-1550 — on an `unrecognized-content` skip, the image format the bytes
   * actually are when we can name it (e.g. "image/jxl" for JPEG XL, "image/avif",
   * "image/tiff"). Absent when the bytes are nothing we recognise. Lets the
   * operator notice say "a JPEG XL was refused" instead of "something was".
   */
  detectedFormat?: string;
  /**
   * OPE-760 — was this skip signature furniture rather than something the
   * sender meant to send?
   *
   * Recorded at capture time rather than re-derived later, because the signals
   * that decide it (`contentId`, `disposition`, `related`) exist only on the
   * live MIME part and are gone by the time anything reads this column.
   *
   * It exists so a monitor can be silent about the ordinary case. With a
   * furniture quota of 2, a six-icon Outlook signature now skips four icons on
   * EVERY message from that sender — an alert that reported those would be
   * pure wallpaper within a week, and the one real dropped file would arrive
   * in a stream nobody reads. Absent means "classified before this field
   * existed", which is not the same as `false`.
   */
  furniture?: boolean;
}

export interface AttachmentCapture {
  refs: AttachmentRef[];
  skipped: AttachmentSkip[];
}

/**
 * Persist inbound image/PDF attachments to R2 and report what happened to
 * every one of them.
 *
 * Purely best-effort: every R2 put is individually try/caught so a single
 * failed attachment doesn't abort the rest, and a missing bucket binding
 * (tests / non-R2 envs) short-circuits. Callers wrap the whole thing in their
 * own try/catch too — this helper never throws.
 *
 * Candidates are parts DECLARED `image/*` / `application/pdf` (plus forwarded
 * messages); OPE-1364 then admits only those whose BYTES are JPEG, PNG, GIF,
 * WebP, HEIC/HEIF or PDF, stored under the sniffed type — within a
 * per-attachment size cap (ATTACHMENT_MAX_BYTES) and a total-count cap
 * (ATTACHMENT_MAX_COUNT).
 *
 * ── OPE-467: it returns the skips, and that is the point ─────────────────
 *
 * The filters did not change. What changed is that they now say so. The
 * function's contract is that `refs.length` plus the skips that were not
 * stored (see `isStoredSkip`) equals the number
 * of attachments handed in — so "we kept fewer than arrived" becomes a
 * checkable statement instead of a subtraction somebody has to think to do.
 *
 * Returning a bare `AttachmentRef[]` was the actual defect: it made discarding
 * the disposition the path of least resistance, which is exactly what every
 * caller did. Hence no convenience overload that throws the skips away.
 *
 * Exported for unit tests.
 */
export async function captureAttachments(
  bucket: R2Bucket | undefined,
  groupId: string,
  attachments: CapturableAttachment[] | undefined
): Promise<AttachmentCapture> {
  const refs: AttachmentRef[] = [];
  const skipped: AttachmentSkip[] = [];
  if (!attachments || attachments.length === 0) return { refs, skipped };

  // ── OPE-760: classify and RANK before the cap applies ───────────────────
  //
  // The cap used to fill in arrival order, so six Outlook signature icons
  // could exhaust it before the sender's actual poster was reached. Observed
  // on inbound `ce16f4a1` (pat.tamarack@ct.gov): five icons stored, the sixth
  // skipped `over-count-cap`, and every one of them decorative.
  //
  // Nothing of value was lost that time. The defect is that nothing about the
  // mechanism made that luck rather than design — any correspondent on a
  // corporate mail system with a branded signature hits it, which is most
  // organizers, chambers and agencies.
  //
  // Ordering, not filtering: furniture keeps its own quota and its own place in
  // the list, so a MISCLASSIFIED payload is merely later, never dropped. The
  // original arrival index travels with every ref and skip, so this reorder is
  // invisible to anything that keyed on it.
  const ordered = attachments
    .map((a, index) => {
      const bytes = attachmentBytes(a.content);
      const size = bytes?.byteLength ?? 0;
      const container = isRfc822Attachment({ filename: a.filename ?? null, mimeType: a.mimeType });
      return {
        a,
        index,
        bytes,
        size,
        container,
        furniture: !container && isSignatureFurniture(a, size),
      };
    })
    .sort((x, y) => {
      // Payload before furniture; then largest first, because between two
      // genuine attachments the bigger one is likelier to be the poster or the
      // roster rather than a second logo.
      if (x.furniture !== y.furniture) return x.furniture ? 1 : -1;
      if (y.size !== x.size) return y.size - x.size;
      return x.index - y.index;
    });

  let stored = 0;
  let storedFurniture = 0;
  let storedContainers = 0;
  for (const item of ordered) {
    const { a, index: i, bytes } = item;
    const mimeType = a.mimeType || "application/octet-stream";
    const name = sanitizeAttachmentName(a.filename, i);
    const note = (reason: AttachmentSkipReason) =>
      skipped.push({
        index: i,
        name,
        mimeType,
        size: bytes?.byteLength ?? 0,
        reason,
        furniture: item.furniture,
      });

    // No bucket binding (tests / non-R2 envs): nothing can be stored, but the
    // sender still sent these, so they are reported rather than vanishing.
    if (!bucket) {
      note("put-failed");
      continue;
    }
    // ⚠️ ORDER MATTERS, and it changed with OPE-760's reorder.
    //
    // The count cap now runs LAST of the filters, after type / empty / size.
    // Before the reorder it ran first and got away with it, because arrival
    // order happened to put a non-media part ahead of the media that filled
    // the cap. Ranking by size broke that coincidence: a 10-byte .ics sorted
    // to the end and came back `over-count-cap` instead of `unsupported-type`,
    // which is a worse diagnosis of the same event — it blames a quota for a
    // part that could never have been stored under any quota.
    //
    // Only a thing we would otherwise KEEP may consume or be refused a slot.
    // OPE-944 — a forwarded message is now a KEEPABLE type.
    //
    // Before this, the allow-list was image/* + application/pdf, so a Gmail
    // "Forward as attachment" arrived as `message/rfc822`, came back
    // `unsupported-type`, and was discarded ALONG WITH every PDF and image
    // nested inside it. Measured on D1 2026-09-11: all 118 attachments ever
    // stored are png, jpeg or pdf — so this path had never once run, and
    // nothing about the silence distinguished "never happened" from "broken".
    //
    // It is stored VERBATIM and never re-encoded: DKIM canonicalizes octets,
    // so a single byte of normalisation turns a genuine organizer signature
    // into a forgery verdict.
    const mime = mimeType.toLowerCase();
    const forwardedMessage = isRfc822Attachment({ filename: a.filename ?? null, mimeType });
    if (!mime.startsWith("image/") && mime !== "application/pdf" && !forwardedMessage) {
      note("unsupported-type");
      continue;
    }
    if (!bytes) {
      note("empty");
      continue;
    }
    if (bytes.byteLength > ATTACHMENT_MAX_BYTES) {
      note("too-large");
      continue;
    }
    // OPE-1364 — the declared type above only decides whether a part is a
    // CANDIDATE. What is stored, and under what Content-Type, is decided by
    // the bytes: an `image/svg+xml` part (script-capable) or a mislabelled
    // HTML file is refused here, and a PNG declared as anything is stored as
    // `image/png`. Forwarded-message containers keep their OPE-944 handling
    // (stored verbatim — DKIM needs the octets) under a fixed, inert type.
    const storedType = item.container ? "message/rfc822" : sniffAttachmentType(bytes);
    if (!storedType) {
      note("unrecognized-content");
      // OPE-1550 — name it when we can: JPEG XL (Chrome 155 / Firefox 158 open
      // .jxl natively now), AVIF, TIFF, BMP. Cloudflare's transform can't read
      // JXL, so this stays a refusal — but a named one.
      const known = identifyUnsupportedImageFormat(bytes);
      if (known) skipped[skipped.length - 1].detectedFormat = known.mime;
      continue;
    }
    // Two quotas, so furniture cannot consume a payload slot. This is the
    // whole fix: the acceptance case is "six icons plus one real poster stores
    // the poster", and it holds because the poster is not furniture and the
    // icons are not competing for its quota.
    // OPE-760 — three quotas: a forwarded-message container never takes a
    // payload slot either.
    const overQuota = item.container
      ? storedContainers >= ATTACHMENT_MAX_CONTAINERS
      : item.furniture
        ? storedFurniture >= ATTACHMENT_MAX_FURNITURE
        : stored >= ATTACHMENT_MAX_STORED;
    if (overQuota) {
      note("over-count-cap");
      continue;
    }
    const key = `inbound-attachments/${groupId}/${i}-${name}`;
    try {
      // OPE-1364 — never overwrite. The caller's group id is random per
      // delivery, so an existing object here means a collision, and the bytes
      // already stored belong to some other row's attachment_refs.
      if (await bucket.head(key)) throw new Error(`refusing to overwrite ${key}`);
      await bucket.put(key, bytes, {
        // `attachment`: a direct CDN navigation downloads rather than renders.
        // <img> loading ignores Content-Disposition, and the admin viewer
        // streams through its own route with its own headers
        // (src/lib/inbound-attachment-stream.ts), so nothing that displays
        // these is affected.
        httpMetadata: { contentType: storedType, contentDisposition: "attachment" },
      });
      // OPE-1578 — the count cap now only says whether this gets read.
      const ocrSkipped = !item.container && !item.furniture && stored >= ATTACHMENT_MAX_COUNT;
      refs.push({
        key,
        name,
        mimeType: storedType,
        size: bytes.byteLength,
        ...(ocrSkipped ? { ocrSkipped: true } : {}),
      });
      if (ocrSkipped) note("ocr-skipped:over-count-cap");
      if (item.container) storedContainers++;
      else if (item.furniture) storedFurniture++;
      else stored++;
    } catch {
      // A failed put for one attachment must not block the others or the
      // ingestion flow — but it is now recorded rather than swallowed.
      note("put-failed");
    }
  }
  return { refs, skipped };
}

// ---------------------------------------------------------------------------
// Per-sender rate limit (KV-backed)
// ---------------------------------------------------------------------------

/**
 * Pure policy function: given a sender's lookup result (or null for
 * anonymous), return the per-day rate limit. Exported for unit tests.
 *
 * Unverified senders get the anonymous floor regardless of role.
 * Prevents a "create user with role=ADMIN, never verify, send spam at
 * admin allowance" exploit if user creation ever becomes self-serve
 * at scale.
 */
export function computeRateLimit(
  lookup: { role: string; emailVerified: Date | null } | null
): number {
  if (!lookup) return ANONYMOUS_LIMIT;
  if (!lookup.emailVerified) return ANONYMOUS_LIMIT;
  return ROLE_LIMITS[lookup.role] ?? ANONYMOUS_LIMIT;
}

/**
 * Resolve the per-day rate limit for a sender based on their user record.
 * Anonymous (no user row) and unverified senders get the ANONYMOUS_LIMIT
 * floor. Verified users get the limit for their role.
 *
 * Fail-safe: on any DB error, returns the anonymous floor rather than
 * granting capacity we can't verify. The send still proceeds (subject
 * to the floor); we just don't unlock the tiered allowance.
 *
 * The KV counter itself (`email-submit:<addr>`) is unchanged and remains
 * keyed by from-address, not by user — so the same anti-reflection
 * protection works whether or not the sender has an account.
 */
export async function resolveRateLimitForSender(db: D1Database, fromAddr: string): Promise<number> {
  try {
    const drizzleDb = getDb(db);
    const rows = await drizzleDb
      .select({ role: users.role, emailVerified: users.emailVerified })
      .from(users)
      .where(sql`LOWER(${users.email}) = LOWER(${fromAddr})`)
      .limit(1);
    return computeRateLimit(rows[0] ?? null);
  } catch {
    return ANONYMOUS_LIMIT;
  }
}

/**
 * Increment-and-check the KV-backed per-sender counter. The `limit`
 * parameter defaults to ANONYMOUS_LIMIT so callers can omit it for the
 * anti-reflection-only case; the email entrypoint passes a per-sender
 * limit resolved via resolveRateLimitForSender.
 */
export async function checkSenderRateLimit(
  kv: KVNamespace,
  fromAddr: string,
  limit: number = ANONYMOUS_LIMIT
): Promise<boolean> {
  const key = `email-submit:${fromAddr}`;
  const raw = await kv.get(key);
  const count = raw ? Number.parseInt(raw, 10) || 0 : 0;
  if (count >= limit) return false;
  await kv.put(key, String(count + 1), { expirationTtl: PER_SENDER_WINDOW_SEC });
  return true;
}

// ---------------------------------------------------------------------------
// Admin forward (best-effort; never throws into the handler)
// ---------------------------------------------------------------------------

async function forwardToAdminBestEffort(
  message: ForwardableEmailMessage,
  env: EmailHandlerEnv,
  reason: string,
  sessionId: string
): Promise<void> {
  if (!env.SUBMIT_ADMIN_FORWARD) {
    await logError(env.DB, {
      level: "warn",
      source: SOURCE,
      message: "SUBMIT_ADMIN_FORWARD env not set; dropping forward attempt",
      sessionId,
      context: { reason, from: maskEmail(message.from), to: message.to },
    });
    return;
  }
  try {
    await message.forward(env.SUBMIT_ADMIN_FORWARD);
  } catch (err) {
    await logError(env.DB, {
      source: SOURCE,
      message: "message.forward to admin failed",
      error: err,
      sessionId,
      context: {
        reason,
        destination: maskEmail(env.SUBMIT_ADMIN_FORWARD),
        from: maskEmail(message.from),
        to: message.to,
      },
    });
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Classifier wiring (Phase C.1)
// ---------------------------------------------------------------------------

/** Per-routed-entry shape produced by computeRouting. One entry → one
 *  inbound_emails row + one workflow instance. Multi-intent rows produce
 *  N entries. */
interface RoutedEntry {
  intent: EmailIntent; // routed value written to inbound_emails.intent
  classifiedIntent: ClassifiedIntent | null;
  classifiedSubIntent: ClassifiedSubIntent;
  confidence: number | null;
  rationale: string;
  routingSource: string;
  flaggedForReview: boolean;
  refUrl: string | null;
}

interface RoutingDecision {
  routed: RoutedEntry[];
  classifierVersion: string | null;
  routingSource: string;
  aggregateConfidence: number | null;
  aggregateRationale: string;
  flaggedForReview: boolean;
  spamQuarantine: boolean;
  spamRationale: string;
  /**
   * OPE-803 — what the event-triple detector found on a row the classifier
   * called spam. Populated whenever the quarantine branch is reached, hit or
   * miss, so the miss is recorded too: a miss read off a 500-char excerpt is
   * not the same fact as a miss read off a full body.
   */
  eventTriple?: TripleResult;
  /**
   * True when a triple hit AND `SPAM_EVENT_RECOVERY_ENABLED` is on, so the row
   * was routed for review instead of terminating. Deliberately distinct from
   * `eventTriple.hit`, which says what was FOUND regardless of the flag —
   * keeping them separate is what lets the dark period accumulate evidence.
   */
  tripleRecovered?: boolean;
}

/** Map a classifier intent to the routed `intent` column value used by
 *  the workflow's dispatch table. `new_event` keeps its name (rather
 *  than collapsing to legacy `submit`) so the multi-section receipt
 *  template can distinguish classifier-routed rows in the future; the
 *  workflow accepts both as the submit pipeline alias. */
function classifierToRoutedIntent(c: ClassifiedIntent): EmailIntent {
  return c;
}

/** Look up sender trust from inbound_email_senders (B6). Failure-safe:
 *  any error returns 'unknown'. */
async function lookupSenderTrust(db: D1Database, fromAddr: string): Promise<SenderTrustTier> {
  try {
    const dbi = getDb(db);
    const rows = await dbi
      .select({ status: inboundEmailSenders.trustStatus })
      .from(inboundEmailSenders)
      .where(eq(inboundEmailSenders.email, fromAddr))
      .limit(1);
    const status = rows[0]?.status;
    if (status === "trusted" || status === "watchlist" || status === "blocked") return status;
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * OPE-254 — a reply threaded to a held photo goes to the held-photo resolver,
 * whatever its words look like.
 *
 * The hold notice says "reply to this email naming the fair", and the resolver
 * for that reply (`resolveHeldPhotosFromReply`) is reached only through the
 * `correction` handler. A reply only got there if the CLASSIFIER called it a
 * correction — and a bare fair name does not read like one. Since #990 shipped,
 * every real reply took another lane: "New Portland Lions Fair" (09-18,
 * `unknown`, forwarded) and "Senior Expo / Southern Maine Successful Aging Expo
 * 2026" (10-01 `a38d02bf`, `new_event`, prose extraction failed). The row had
 * recorded that it threaded to a held photo; routing ignored it.
 *
 * Thread parentage is a fact; the intent label is a guess. So this runs BEFORE
 * the classifier and the trusted fast-path, keyed on the same predicate the
 * resolver itself uses (`findHeldPhotoParents`: the parent's message-id is in
 * the reply's In-Reply-To/References, it is still `photo-intake-unresolved`
 * with no event, and it is from the same sender). One predicate, so a reply
 * routed here is exactly a reply the resolver will find parents for.
 *
 * Routing to `correction` rather than a new lane keeps the fall-through: a
 * reply that threads to a hold but names no resolvable fair continues as an
 * ordinary correction, which is what it was before #990.
 *
 * Fail-soft: a lookup error returns null and the classifier routes as before.
 */
export async function heldPhotoReplyRouting(
  dbOrD1: Db | D1Database,
  args: { fromAddr: string; inReplyTo: string | null; references: string | null; sessionId: string }
): Promise<RoutingDecision | null> {
  const ids = parseThreadMessageIds(args.inReplyTo, args.references);
  if (ids.length === 0) return null;
  let parents: { id: string }[];
  try {
    const db =
      typeof (dbOrD1 as { insert?: unknown }).insert === "function"
        ? (dbOrD1 as Db)
        : getDb(dbOrD1 as D1Database);
    parents = await findHeldPhotoParents(db, ids, args.fromAddr);
  } catch (err) {
    await logError(dbOrD1, {
      level: "warn",
      source: SOURCE,
      message: "held-photo reply lookup failed; routing by classifier",
      error: err,
      sessionId: args.sessionId,
    });
    return null;
  }
  if (parents.length === 0) return null;

  const rationale = `held-photo-reply: threads to ${parents.length} held photo email(s) (${parents
    .map((p) => p.id.slice(0, 8))
    .join(", ")})`;
  return {
    routed: [
      {
        intent: "correction",
        classifiedIntent: null,
        classifiedSubIntent: null,
        confidence: null,
        rationale,
        routingSource: "held_photo_reply",
        flaggedForReview: false,
        refUrl: null,
      },
    ],
    classifierVersion: null,
    routingSource: "held_photo_reply",
    aggregateConfidence: null,
    aggregateRationale: rationale,
    flaggedForReview: false,
    spamQuarantine: false,
    spamRationale: "",
  };
}

/** Drive the per-email routing decision. Single source of truth for the
 *  classifier ↔ address-fallback ↔ trusted-fastpath logic. Pure(ish) —
 *  reaches into env.AI for the classifier call but does not write to D1
 *  or touch the ForwardableEmailMessage. */
async function computeRouting(args: {
  env: EmailHandlerEnv;
  sessionId: string;
  addressIntent: EmailIntent;
  senderTrust: SenderTrustTier;
  /** WS3e / OPE-1369 — verdict from Cloudflare's Authentication-Results header. */
  emailAuth: EmailAuthVerdict;
  toAddr: string;
  fromAddr: string;
  subject: string;
  bodyText: string;
  bodyHtml: string;
  inReplyTo: string | null;
  references: string | null;
  attachmentCount: number;
  attachmentTypes: string[];
}): Promise<RoutingDecision> {
  const {
    env,
    sessionId,
    addressIntent,
    senderTrust,
    emailAuth,
    toAddr,
    fromAddr,
    subject,
    bodyText,
    bodyHtml,
    inReplyTo,
    references,
    attachmentCount,
    attachmentTypes,
  } = args;

  // Trusted-sender fast-path (spec §C.5): check cheap regex first.
  // Only short-circuit when sender is trusted AND no multi-intent /
  // correction / source-suggestion / claim / reply-chain signals fire.
  // WS3e — also require that the message didn't DEMONSTRABLY fail email auth
  // (SPF/DKIM/DMARC). On "fail" we skip the fast-path and fall through to the
  // full classifier, so a spoofed From of a trusted sender gets normal
  // scrutiny instead of a free pass. "unknown" still takes the fast-path.
  // OPE-1265 — lists@ is ADDRESS-BOUND. Its senders are promoters' email
  // service providers: untrusted by construction, so they would hit the
  // classifier, which can re-route a newsletter to the submit lane or
  // quarantine it as spam. What arrives at an address we subscribed ourselves
  // is a list issue by definition; the address is the fact.
  if (addressIntent === "list_subscription") {
    return {
      routed: [
        {
          intent: "list_subscription",
          classifiedIntent: null,
          classifiedSubIntent: null,
          confidence: null,
          rationale: "list-subscription address (OPE-1265): never classified",
          routingSource: "list_subscription_address",
          flaggedForReview: false,
          refUrl: null,
        },
      ],
      classifierVersion: null,
      routingSource: "list_subscription_address",
      aggregateConfidence: null,
      aggregateRationale: "list-subscription address (OPE-1265): never classified",
      flaggedForReview: false,
      spamQuarantine: false,
      spamRationale: "",
    };
  }

  // OPE-254 — before the fast-path AND the classifier: see heldPhotoReplyRouting.
  const heldPhotoReply = await heldPhotoReplyRouting(env.DB, {
    fromAddr,
    inReplyTo,
    references,
    sessionId,
  });
  if (heldPhotoReply) return heldPhotoReply;

  // OPE-1812 — some clients drop the reply headers; our quoted message still
  // shows it is a reply, and it must not reach the classifier as their words.
  const replyChainHeader = isReplyInOurConversation({ inReplyTo, references, subject, bodyText });
  // OPE-1369 — only an aligned DMARC pass honours the (spoofable) trusted From.
  // "partial"/"unknown" used to fail open here; they now take the classifier.
  if (senderTrust === "trusted" && emailAuth === "pass" && env.AI) {
    const fastpath = hasMultiIntentOrSpecialSignal({
      bodyText,
      bodyHtml,
      inReplyToHeader: inReplyTo,
      referencesHeader: references,
    });
    if (!fastpath.trigger) {
      return {
        routed: [
          {
            intent: addressIntent,
            classifiedIntent: null,
            classifiedSubIntent: null,
            confidence: null,
            rationale: `trusted-fastpath: ${fastpath.reason}`,
            routingSource: "trusted_fastpath",
            flaggedForReview: false,
            refUrl: null,
          },
        ],
        classifierVersion: null,
        routingSource: "trusted_fastpath",
        aggregateConfidence: null,
        aggregateRationale: `trusted-fastpath: ${fastpath.reason}`,
        flaggedForReview: false,
        spamQuarantine: false,
        spamRationale: "",
      };
    }
  }

  // No AI binding configured — pre-classifier behavior. Routes by
  // address only.
  if (!env.AI) {
    return {
      routed: [
        {
          intent: addressIntent,
          classifiedIntent: null,
          classifiedSubIntent: null,
          confidence: null,
          rationale: "no-ai-binding",
          routingSource: "address_only",
          flaggedForReview: false,
          refUrl: null,
        },
      ],
      classifierVersion: null,
      routingSource: "address_only",
      aggregateConfidence: null,
      aggregateRationale: "no-ai-binding",
      flaggedForReview: false,
      spamQuarantine: false,
      spamRationale: "",
    };
  }

  // Run the classifier. classifyIntent is fail-safe — never throws —
  // returns an `unclear` result on any error so this path can't bounce
  // the email.
  //
  // OPE-1214 — on a reply to OUR thread the quoted part is our own text, so
  // the classifier reads only what the sender wrote. Forwards are untouched:
  // `senderTextOfReply` never cuts at a forwarded delimiter.
  const classifierBody = replyChainHeader ? senderTextOfReply(bodyText) : bodyText;
  const rawResult = await classifyIntent(env.AI, {
    toAddress: toAddr,
    fromAddress: fromAddr,
    senderTrustTier: senderTrust,
    isReplyToOurThread: replyChainHeader,
    attachmentCount,
    attachmentTypes,
    subject,
    bodyText: classifierBody,
  });
  // OPE-1214 — a `claim_request` riding alongside another intent needs an
  // explicit ask in the sender's own words. Without one it was inferred from
  // context (a matched organizer, "your event" in our quoted notice), and
  // naming it in the ack tells the sender something they never said. Only a
  // SIBLING is dropped: a message that is solely a claim is left to the model.
  const claimCheck = dropInferredClaimSibling(rawResult.intents, classifierBody);
  const droppedInferredClaim = claimCheck.dropped;
  // OPE-1812 — a reply in a vendor's conversation is not an organizer asking to
  // be listed. A failed lookup leaves the classifier's verdict as it was.
  let intents = claimCheck.intents;
  try {
    intents = await keepInVendorLane(getDb(env.DB), intents, {
      isReply: replyChainHeader,
      senderText: classifierBody,
      fromAddress: fromAddr,
      before: new Date(),
    });
  } catch (err) {
    await logError(env.DB, {
      source: SOURCE,
      message: "vendor-conversation lookup failed; classifier verdict kept",
      error: err,
      sessionId,
      context: { from: maskEmail(fromAddr) },
    });
  }
  const result = intents === rawResult.intents ? rawResult : { ...rawResult, intents };
  if (droppedInferredClaim) {
    await logError(env.DB, {
      level: "info",
      source: SOURCE,
      message: "claim_request sibling dropped: no explicit claim ask in the sender's own text",
      sessionId,
      context: { from: maskEmail(fromAddr), intents: rawResult.intents.map((c) => c.intent) },
    });
  }

  await logError(env.DB, {
    level: "info",
    source: SOURCE,
    message: "classifier result",
    sessionId,
    context: {
      from: maskEmail(fromAddr),
      to: toAddr,
      addressIntent,
      classifierIntents: result.intents.map((c) => ({
        intent: c.intent,
        subIntent: c.subIntent,
        confidence: c.confidence,
      })),
      version: result.version,
      fromAi: result.fromAi,
      durationMs: result.finishedAt - result.startedAt,
      // OPE-1089 — 2 means the first call timed out and the retry ran. This is
      // the only place the retry's effect is observable: it lands in the same
      // `error_logs` rows whose durationMs measured the problem.
      attempts: result.attempts,
    },
  });

  // Spam quarantine — applies BEFORE confidence-gate fallback because
  // we'd rather not auto-reply / forward when classifier is highly
  // confident this is junk. Use the top result only for this check.
  const top = result.intents[0];
  if (shouldQuarantineAsSpam(result)) {
    // OPE-803 — does this message name a specific event?
    //
    // John's framing: sender credibility and message value are independent
    // axes. The classifier's spam call is NOT revisited here and `top.intent`
    // stays `spam` on the stored row — a broker stays a broker. The only
    // question asked is whether the message names something checkable.
    //
    // The detector runs on EVERY quarantined row, hit or miss, and its result
    // is carried out on the decision so the caller can record it. That is
    // deliberate: during the dark period the misses are the evidence base for
    // whether the flag is worth flipping, and a miss read off a truncated
    // excerpt is a different fact from a miss read off a full body.
    const eventTriple = detectEventTriple({
      bodyText,
      bodyTextExcerpt: bodyText ? bodyText.slice(0, 500) : null,
      subject,
    });
    const recover = shouldRecoverSpamRow(eventTriple, env.SPAM_EVENT_RECOVERY_ENABLED);

    if (!recover) {
      return {
        routed: [],
        classifierVersion: result.version,
        routingSource: "classifier",
        aggregateConfidence: top.confidence,
        aggregateRationale: top.rationale,
        flaggedForReview: false,
        spamQuarantine: true,
        spamRationale: top.rationale,
        eventTriple,
      };
    }

    // Recovered. Route to `unknown` — the admin triage disposition — rather
    // than to any creating lane.
    //
    // ⚠️ `unknown` is chosen because it does not reply to the sender
    // (`fanout-reply-leader.ts:57-58`, from source). That property is
    // load-bearing, not incidental: answering an attendee-list broker is the
    // entire purpose of their send, because it confirms the address is live.
    // Nothing downstream of `unknown` creates an event either — creation
    // happens only through the independent-confirmation gate, never from the
    // message.
    return {
      // `classifiedIntent` is left as `spam` by passing `top` through
      // untouched — the classifier's call stays on the row, auditable, exactly
      // as the acceptance criteria require. Only the ROUTED intent changes,
      // to `unclear`, which the workflow dispatch table maps to
      // `handleUnknown`. `spam` has its own dedicated handler and routing
      // there would land straight back in the terminal state this recovers
      // from.
      routed: [
        {
          ...buildRoutedEntry(top, addressIntent, "spam_event_recovery"),
          intent: "unclear" as EmailIntent,
          routingSource: "spam_event_recovery",
          flaggedForReview: true,
        },
      ],
      classifierVersion: result.version,
      routingSource: "spam_event_recovery",
      aggregateConfidence: top.confidence,
      aggregateRationale: top.rationale,
      // Surfaced in the admin review queue — the whole point of recovering it.
      flaggedForReview: true,
      spamQuarantine: false,
      spamRationale: top.rationale,
      eventTriple,
      tripleRecovered: true,
    };
  }

  // Multi-intent split: classifier returned 2+ children, all with
  // confidence ≥ threshold. Build N RoutedEntry's.
  if (result.intents.length >= 2 && result.fromAi) {
    const children = result.intents
      .filter((c) => c.confidence >= DEFAULT_CONFIDENCE_THRESHOLD)
      .slice(0, 4); // Spec §C.5 cap (also enforced upstream)
    if (children.length >= 2) {
      const routed = children.map((c) => buildRoutedEntry(c, addressIntent, "classifier_override"));
      const minConf = Math.min(...children.map((c) => c.confidence));
      return {
        routed,
        classifierVersion: result.version,
        routingSource: "classifier_override",
        aggregateConfidence: minConf,
        aggregateRationale: `multi-intent: ${children.length} children`,
        flaggedForReview: false,
        spamQuarantine: false,
        spamRationale: "",
      };
    }
    // Multi-intent but only one child crossed threshold — fall through
    // and treat the top child as single-intent below.
  }

  // Single-intent path.
  if (result.fromAi && top.confidence >= DEFAULT_CONFIDENCE_THRESHOLD) {
    const routedIntent = classifierToRoutedIntent(top.intent);
    const source =
      routedIntent === addressIntent || (routedIntent === "new_event" && addressIntent === "submit")
        ? "classifier"
        : "classifier_override";
    return {
      routed: [buildRoutedEntry(top, addressIntent, source)],
      classifierVersion: result.version,
      routingSource: source,
      aggregateConfidence: top.confidence,
      aggregateRationale: top.rationale,
      flaggedForReview: false,
      spamQuarantine: false,
      spamRationale: "",
    };
  }

  // Confidence below threshold OR classifier errored — fall back to
  // address-based routing + flag for admin review.
  return {
    routed: [
      {
        intent: addressIntent,
        classifiedIntent: top.intent,
        classifiedSubIntent: top.subIntent,
        confidence: top.confidence,
        rationale: top.rationale,
        routingSource: result.fromAi ? "fallback_low_confidence" : "address_only",
        flaggedForReview: true,
        refUrl: top.refUrl ?? null,
      },
    ],
    classifierVersion: result.version,
    routingSource: result.fromAi ? "fallback_low_confidence" : "address_only",
    aggregateConfidence: top.confidence,
    aggregateRationale: top.rationale,
    flaggedForReview: true,
    spamQuarantine: false,
    spamRationale: "",
  };
}

function buildRoutedEntry(
  c: IntentClassification,
  addressIntent: EmailIntent,
  routingSource: string
): RoutedEntry {
  // Map new_event → routes through the submit pipeline; keep classifier
  // value distinct so the audit trail preserves intent.
  const routedIntent = classifierToRoutedIntent(c.intent);
  const overrode = routedIntent !== addressIntent && routedIntent !== "submit";
  return {
    intent: routedIntent,
    classifiedIntent: c.intent,
    classifiedSubIntent: c.subIntent,
    confidence: c.confidence,
    rationale: c.rationale,
    routingSource: overrode ? routingSource : "classifier",
    flaggedForReview: false,
    refUrl: c.refUrl ?? null,
  };
}

/**
 * OPE-764 — the sender-identity columns, shaped for the insert.
 *
 * Same one-object-spread discipline as `SenderSignals`, and for the same
 * reason: four insert sites, and OPE-762 is the standing proof that hand-copied
 * fields diverge.
 */
export interface SenderIdentityColumns {
  matchedEntities: string | null;
  matchedEntityType: string | null;
  matchedEntityId: string | null;
  matchBasis: string;
  matchConfidence: number | null;
}

/** What we record when we looked and found nobody — distinct from NULL. */
export const NO_SENDER_MATCH: SenderIdentityColumns = {
  matchedEntities: "[]",
  matchedEntityType: null,
  matchedEntityId: null,
  matchBasis: "none",
  matchConfidence: null,
};

/**
 * Resolve the sender, FAIL-SOFT.
 *
 * This runs on the receive path, where the budget is tight and the stakes are
 * asymmetric: a missing identity costs an operator one lookup, and a thrown
 * exception costs the message. So every failure — a slow query, a schema
 * surprise, anything — degrades to `NO_SENDER_MATCH` and is logged, never
 * propagated.
 *
 * ⚠️ That means a total resolver outage looks exactly like "nobody matched",
 * which is the inert-guard problem. It is logged at `warn` with the sender, so
 * the difference is recoverable from `error_logs`; and `match_basis='none'`
 * with a NULL `matched_entities` would be the tell if it ever mattered, since
 * the success path always writes at least `[]`.
 */
/**
 * OPE-768 — assign the conversation this message belongs to.
 *
 * Spread into every insert below, exactly like `senderSignals` and
 * `senderIdentity`, because there are FOUR insert sites in this file and a
 * thread key applied to three of them would be worse than none: the queue would
 * count people correctly except on the paths nobody looks at.
 *
 * Fail-soft by the same contract as sender identity — threading is bookkeeping,
 * and it must never be the reason a real message fails to land. On error the
 * message still gets a thread: its own new one.
 */
interface ThreadColumns {
  threadId: string;
  threadPosition: number;
  threadBasis: ThreadBasis;
}

export { storedMessageIdForms } from "./email-handlers/message-id-forms.js";

/** Recent rows scanned for the weak (subject+participants) tier. */
const THREAD_CANDIDATE_WINDOW = 60;

export async function resolveThreadColumns(
  env: EmailHandlerEnv,
  sessionId: string,
  args: {
    fromAddr: string;
    toAddr: string;
    subject: string | null;
    inReplyTo: string | null;
    emailReferences: string | null;
    /** OPE-768 scope 3 — the nested `From:` of a forward, when there is one. */
    forwardOriginalSender?: string | null;
    /**
     * OPE-2025 — the forwarder's EFFECTIVE tier (`effectiveSenderTrust`: a
     * stored `trusted` counts only with an aligned DMARC pass). Supplied by the
     * handler, which has already looked it up; the resolver never looks it up
     * itself. Omitted → treated as not trusted.
     */
    senderTrust?: SenderTrustTier;
  }
): Promise<ThreadColumns> {
  const newThreadId = crypto.randomUUID();
  const participants = participantKey([args.fromAddr, args.toAddr]);
  try {
    const db = getDb(env.DB);
    // Bounded reads, not a table scan. The header tiers are exact lookups;
    // the weak tier only ever needs rows this person is already party to.
    const storedForms = storedMessageIdForms(args.inReplyTo, args.emailReferences);
    const byMessageId = storedForms.length
      ? await db
          .select({
            threadId: inboundEmails.threadId,
            messageId: inboundEmails.messageId,
            subject: inboundEmails.subject,
            fromAddress: inboundEmails.fromAddress,
            toAddress: inboundEmails.toAddress,
          })
          .from(inboundEmails)
          .where(inArray(inboundEmails.messageId, storedForms))
          .limit(storedForms.length)
      : [];

    const recent = await db
      .select({
        threadId: inboundEmails.threadId,
        messageId: inboundEmails.messageId,
        subject: inboundEmails.subject,
        fromAddress: inboundEmails.fromAddress,
        toAddress: inboundEmails.toAddress,
      })
      .from(inboundEmails)
      .where(eq(inboundEmails.fromAddress, args.fromAddr))
      .orderBy(desc(inboundEmails.receivedAt))
      .limit(THREAD_CANDIDATE_WINDOW);

    // OPE-768 — the header chain through OUR OWN mail. A customer replying to
    // an email we sent names OUR Message-ID, which is never an inbound row:
    // Celina's 09-01 reply named `<mSVuk…@meetmeatthefair.com>`, the send the
    // ledger ties to her inbound `8334796b`. Exact, like the tier it extends.
    const byOurMessageId = storedForms.length
      ? await db
          .select({
            threadId: inboundEmails.threadId,
            messageId: emailSendLedger.providerMessageId,
            subject: inboundEmails.subject,
            fromAddress: inboundEmails.fromAddress,
            toAddress: inboundEmails.toAddress,
          })
          .from(emailSendLedger)
          .innerJoin(inboundEmails, eq(inboundEmails.id, emailSendLedger.inboundEmailId))
          .where(inArray(emailSendLedger.providerMessageId, storedForms))
          .limit(storedForms.length)
      : [];

    // OPE-768 scope 3 — a TRUSTED sender forwarding someone else's message
    // joins that person's thread (subject must match too — see tier 1b). An
    // untrusted forwarder is itself the person waiting, so it gets no hint.
    // OPE-2025 — "trusted" is the handler's EFFECTIVE tier, so a trusted From
    // that did not authenticate (auth partial/fail/unknown) gets no hint either.
    const original = args.forwardOriginalSender?.trim().toLowerCase() || null;
    const forwardOf =
      original && original !== args.fromAddr.trim().toLowerCase() && args.senderTrust === "trusted"
        ? original
        : null;
    const originalsRows = forwardOf
      ? await db
          .select({
            threadId: inboundEmails.threadId,
            messageId: inboundEmails.messageId,
            subject: inboundEmails.subject,
            fromAddress: inboundEmails.fromAddress,
            toAddress: inboundEmails.toAddress,
          })
          .from(inboundEmails)
          .where(eq(inboundEmails.fromAddress, forwardOf))
          .orderBy(desc(inboundEmails.receivedAt))
          .limit(THREAD_CANDIDATE_WINDOW)
      : [];

    const candidates = [...byMessageId, ...byOurMessageId, ...recent, ...originalsRows].map(
      (r) => ({
        threadId: r.threadId,
        messageId: r.messageId,
        normalizedSubject: normalizeThreadSubject(r.subject),
        participants: participantKey([r.fromAddress, r.toAddress]),
        fromAddress: r.fromAddress,
      })
    );

    const { threadId, basis } = resolveThread(
      {
        inReplyTo: args.inReplyTo,
        emailReferences: args.emailReferences,
        subject: args.subject,
        participants,
        forwardOf,
      },
      candidates,
      newThreadId
    );

    const [existing] = await db
      .select({ n: sql<number>`count(*)` })
      .from(inboundEmails)
      .where(eq(inboundEmails.threadId, threadId));

    return {
      threadId,
      threadPosition: Number(existing?.n ?? 0) + 1,
      threadBasis: basis,
    };
  } catch (err) {
    await logError(env.DB, {
      level: "warn",
      source: SOURCE,
      message: "thread resolution failed; starting a new thread",
      error: err,
      sessionId,
    });
    return { threadId: newThreadId, threadPosition: 1, threadBasis: "new" };
  }
}

async function resolveSenderColumns(
  env: EmailHandlerEnv,
  sessionId: string,
  fromAddr: string,
  bodyText: string
): Promise<SenderIdentityColumns> {
  try {
    const identity = await resolveSenderIdentity(getDb(env.DB), {
      fromAddress: fromAddr,
      bodyText,
    });
    if (identity.matches.length === 0) return NO_SENDER_MATCH;
    return {
      matchedEntities: JSON.stringify(identity.matches),
      matchedEntityType: identity.best?.entityType ?? null,
      matchedEntityId: identity.best?.entityId ?? null,
      matchBasis: identity.best?.basis ?? "none",
      matchConfidence: identity.best?.confidence ?? null,
    };
  } catch (err) {
    await logError(env.DB, {
      level: "warn",
      source: SOURCE,
      message: "sender identity resolution failed; recording no-match",
      error: err,
      sessionId,
      context: { from: maskEmail(fromAddr) },
    }).catch(() => {});
    return { ...NO_SENDER_MATCH, matchedEntities: null };
  }
}

/**
 * OPE-763 — every sender-authenticity signal on the message, captured once.
 *
 * Returned as ONE object that is spread into every `inbound_emails` insert,
 * rather than nine fields threaded through four call sites. That shape is the
 * point: OPE-762 landed the same week because `body_text`/`body_html` were
 * added to the main insert and the two "mirror" inserts were not updated. Nine
 * more fields copied by hand into four places would have reproduced it at
 * scale. A spread cannot be half-applied.
 *
 * ⚠️ Nothing HERE branches, blocks, routes or sends — but the stored
 * `senderAuth` is read later as "an aligned DMARC pass" (enrich auto-apply,
 * contact-answer, promoter-contact capture), which is why OPE-1987 makes it
 * alignment-checked against `fromAddr`. The trusted-sender fast-path still
 * calls `parseEmailAuth` on its own — see the note on `parseEmailAuthDetail`.
 */
export interface SenderSignals {
  authResultsRaw: string | null;
  spfResult: string | null;
  dkimResult: string | null;
  dmarcResult: string | null;
  senderAuth: SenderAuthVerdict;
  fromDisplayName: string | null;
  replyTo: string | null;
  returnPath: string | null;
  sendingHost: string | null;
  /**
   * OPE-944 — who really wrote the content, when this is a forward.
   *
   * Carried on SenderSignals rather than passed separately so it inherits the
   * all-or-nothing spread this type exists for: every insert that records the
   * forwarder's authentication records the original sender's in the same
   * object, and neither can be half-applied.
   *
   * ⚠️ REPORT-ONLY, like every field above it.
   */
  originalSenderAddress: string | null;
  originalSenderAuth: string | null;
  /** SQLite integer boolean; null when no signature actually verified. */
  originalSenderDomainAligned: number | null;
  /**
   * OPE-1148 — Auto-Submitted / Precedence / List-Id / List-Unsubscribe /
   * X-Forwarded-For/-To, as JSON of the ones present (null when none). The
   * automated-mail gate reads these; storing them on every row is what lets
   * its false-positive rate be measured, which nothing could do before.
   */
  automationHeaders: string | null;
}

/** Cap on each captured header, so a pathological one cannot bloat the row. */
const HEADER_STORE_MAX = 2_000;

const clip = (v: string | null | undefined): string | null => {
  const t = (v ?? "").trim();
  return t ? t.slice(0, HEADER_STORE_MAX) : null;
};

export function extractSenderSignals(
  headers: { get(name: string): string | null } | undefined,
  parsed: Email,
  /**
   * OPE-1987 — the From address the row stores (`fromAddr`). When given, the
   * recorded `sender_auth` is `pass` only for a DMARC pass aligned to it.
   */
  fromAddr?: string | null
): SenderSignals {
  const auth = parseEmailAuthDetail(headers?.get("Authentication-Results"), fromAddr);

  // The LAST `Received` hop is the one closest to the origin in a header block
  // that reads newest-first, so `parsed.headers` order matters. Take the first
  // `from <host>` token: on the OPE-763 specimen that is
  // `PH0PR09MB11424.namprd09.prod.outlook.com`, which is checkable.
  let sendingHost: string | null = null;
  const received = parsed.headers?.filter((h) => h.key?.toLowerCase() === "received") ?? [];
  for (const h of received) {
    const m = /\bfrom\s+([A-Za-z0-9._-]+\.[A-Za-z]{2,})/i.exec(h.value ?? "");
    if (m) {
      sendingHost = m[1].toLowerCase();
      break;
    }
  }

  // `replyTo` is an array and each entry may be a group rather than a mailbox;
  // `address` is undefined on a group, so filter rather than assume.
  const replyTo =
    parsed.replyTo
      ?.map((a) => ("address" in a ? a.address : null))
      .filter((a): a is string => !!a)
      .join(", ") || null;

  return {
    authResultsRaw: clip(auth.raw),
    spfResult: auth.spf,
    dkimResult: auth.dkim,
    dmarcResult: auth.dmarc,
    senderAuth: auth.verdict,
    // Deliberately NOT lowercased and NOT defaulted to the address: a display
    // name that merely repeats the address is a real, different observation
    // from having none, and both differ from `"Jordan Sample" <userquince@gmail.com>`.
    fromDisplayName: clip(parsed.from && "name" in parsed.from ? parsed.from.name : null),
    replyTo: clip(replyTo),
    returnPath: clip(parsed.returnPath),
    sendingHost: clip(sendingHost),
    // NULL, not "not_forwarded". This function is PURE OVER HEADERS and never
    // sees the body, so it cannot know whether the message was forwarded —
    // stamping a verdict here would assert something it never measured.
    // `withForwardSignals` overlays the real value, including the
    // `not_forwarded` that ordinary mail gets. NULL therefore survives only on
    // rows predating capture, or where the analysis threw (which logs a warn,
    // so the two remain distinguishable).
    originalSenderAddress: null,
    originalSenderAuth: null,
    originalSenderDomainAligned: null,
    automationHeaders: automationHeadersJson(headers),
  };
}

/**
 * OPE-944 — overlay a forward analysis onto the sender signals.
 *
 * Separate from `extractSenderSignals` because that function is pure over
 * headers, while this needs an async DKIM check. Keeping them apart means the
 * header capture cannot be broken by a DNS failure.
 */
export function withForwardSignals(
  base: SenderSignals,
  forward: ForwardAnalysis | null
): SenderSignals {
  if (!forward) return base;
  return {
    ...base,
    originalSenderAddress: clip(forward.originalSenderAddress),
    originalSenderAuth: forward.originalSenderAuth,
    originalSenderDomainAligned:
      forward.originalSenderDomainAligned === null
        ? null
        : forward.originalSenderDomainAligned
          ? 1
          : 0,
  };
}

/** Persist the audit row for a spam-quarantined message. Mirrors the
 *  normal INSERT path but writes intent='spam', skips forward, skips
 *  workflow create. */
export async function insertSpamAuditRow(
  // OPE-762 — takes a `db` like its sibling `insertAuditNoopRow`, rather than
  // building one from `env.DB` internally. The docblock has always claimed the
  // two mirror each other; they did not, and the drift is why one of them grew
  // the body columns and the other did not. `env` stays for error logging only.
  db: Db,
  args: {
    env: EmailHandlerEnv;
    sessionId: string;
    fromAddr: string;
    toAddr: string;
    subject: string;
    bodyTextExcerpt: string;
    /**
     * OPE-762 — the full stored body, on the SPAM path too.
     *
     * These two were simply absent from this insert. The values are computed at
     * the top of `email()` and were already in scope at the call site; nobody
     * passed them. OPE-156 added `body_text`/`body_html` to the main insert and
     * the two terminal audit inserts that "mirror" it were not updated — the
     * divergence a mirror comment invites.
     *
     * Effect measured in prod 2026-09-02: 14 of 14 `intent='spam'` rows since
     * 2026-07-01 have NULL for both columns. 100%, not a sample. So a spam
     * misclassification destroys its own evidence in the same transaction as it
     * is made, and the classifier's accuracy is not merely unmeasured but
     * unmeasurable — the cases most worth reviewing are exactly the ones erased.
     */
    bodyTextStored: string | null;
    bodyHtmlStored: string | null;
    /** OPE-1504 — `{"body_text_source":"html"}` when body_text was derived from
     *  the HTML part, else null. REQUIRED for the OPE-762 reason above. */
    bodyCaptureMeta: string | null;
    /** OPE-763 — captured once by `extractSenderSignals`, spread into the row. */
    senderSignals: SenderSignals;
    /** OPE-764 — resolved once at ingest, spread into the row. */
    senderIdentity: SenderIdentityColumns;
    threadColumns: ThreadColumns;
    message: ForwardableEmailMessage;
    parsed: Email;
    attachmentCount: number;
    /** OPE-467 recheck — REQUIRED, the same list `attachmentCount` counts
     *  (outer + forwarded-nested), so each can be recorded as a policy skip. */
    attachments: Parameters<typeof quarantinedAttachmentSkips>[0];
    routing: RoutingDecision;
  }
  // OPE-803 — returns the id it generated, so the caller can attach the
  // triple observation to the row it just wrote. `null` on the catch path:
  // the audit insert is best-effort and always has been, and a failed insert
  // must not become a failed handler.
): Promise<string | null> {
  const {
    env,
    sessionId,
    fromAddr,
    toAddr,
    subject,
    bodyTextExcerpt,
    bodyTextStored,
    bodyHtmlStored,
    bodyCaptureMeta,
    senderSignals,
    senderIdentity,
    threadColumns,
    message,
    parsed,
    attachmentCount,
    attachments,
    routing,
  } = args;
  const now = new Date();
  const messageId = (parsed.messageId || "").trim() || null;
  const rowId = crypto.randomUUID();
  try {
    await db
      .insert(inboundEmails)
      .values({
        id: rowId,
        receivedAt: now,
        fromAddress: fromAddr,
        toAddress: toAddr,
        subject: subject || null,
        intent: "spam",
        status: "forwarded",
        workflowInstanceId: null,
        bodyTextExcerpt: bodyTextExcerpt || null,
        bodyText: bodyTextStored,
        bodyHtml: bodyHtmlStored,
        captureMeta: bodyCaptureMeta,
        ...senderSignals,
        ...senderIdentity,
        ...threadColumns,
        parsedUrl: null,
        attachmentCount,
        attachmentSkips: quarantinedAttachmentSkips(attachments),
        rawSize: message.rawSize,
        error: null,
        messageId,
        classifiedIntent: "spam",
        classifiedSubIntent: null,
        classifiedConfidence: routing.aggregateConfidence,
        classifiedRationale: routing.spamRationale,
        classifiedAt: now,
        classifierVersion: routing.classifierVersion,
        routingSource: "classifier",
        routedToWorkflow: null,
        flaggedForReview: 0,
        parentEmailId: null,
        createdAt: now,
      })
      .onConflictDoNothing();
    return rowId;
  } catch (err) {
    await logError(env.DB, {
      source: SOURCE,
      message: "failed to insert spam-quarantine audit row",
      error: err,
      sessionId,
      context: { from: maskEmail(fromAddr), to: toAddr, subject },
    });
    // No row, so nothing to attach an observation to.
    return null;
  }
}

/**
 * OPE-803 — record what the event-triple detector saw on a quarantined row.
 *
 * Written to `admin_actions`, alongside the `dedup.*` observations, rather than
 * to a new column: this is evidence for a decision John has not made yet, and
 * a decision that may be "no". A migration would outlive the question.
 *
 * ⚠️ Records MISSES as well as hits. A row that says
 * `{hit:false, read:"excerpt", truncated:true}` is saying "I could not see the
 * text", which is a different fact from "there was no event here" — and the
 * difference is the whole of OPE-804, one lane over. Without it, the dry-run
 * that gates the flag would count 18 discarded bodies as 18 clean negatives.
 *
 * Never throws. This is telemetry attached to a message that has already been
 * quarantined; failing the handler over it would turn an observation into an
 * outage.
 */
async function recordSpamTripleObservation(
  db: ReturnType<typeof getDb>,
  args: { inboundEmailId: string; triple: TripleResult }
): Promise<void> {
  try {
    await db.insert(adminActions).values({
      action: "spam.event_triple",
      actorUserId: null,
      targetType: "inbound_email",
      targetId: args.inboundEmailId,
      payloadJson: JSON.stringify({
        hit: args.triple.hit,
        // Verbatim spans, never parsed values. These are evidence that a claim
        // was MADE, never evidence that it is true — the sender is a broker and
        // nothing here is ever a citation.
        name: args.triple.name,
        dateText: args.triple.dateText,
        place: args.triple.place,
        read: args.triple.read,
        truncated: args.triple.truncated,
      }),
      createdAt: new Date(),
    });
  } catch (error) {
    // Never throws (see the note above) — but the lost observation is logged (OPE-1374).
    await logAuditWriteFailure(db, {
      source: "mcp:email-handler",
      action: "spam.event_triple",
      targetType: "inbound_email",
      targetId: args.inboundEmailId,
      error,
    });
  }
}

/**
 * OPE-74 — persist the TERMINAL audit-noop row for a never-actionable
 * audit/system sender. Deliberately mirrors insertSpamAuditRow's shape (single
 * INSERT, message_id dedup via onConflictDoNothing, no forward, no workflow
 * create) but writes:
 *   - status='audit-noop'      — a terminal state no queue counts
 *   - intent='audit-noop'      — never a salvage/waiting intent
 *   - flagged_for_review=0     — never surfaced for human review
 *   - extract_fail_reason=reason (the categorical audit tag)
 *   - all classifier columns NULL (proves the row bypassed classification)
 *
 * Takes an already-wrapped Drizzle Db so it's directly unit-testable against a
 * throwaway SQLite (same convention as reconcileInboundExceptions). Throws on a
 * DB error; the caller wraps it best-effort so ingestion never breaks. Exported
 * for unit tests.
 */
export async function insertAuditNoopRow(
  db: Db,
  args: {
    fromAddr: string;
    toAddr: string;
    subject: string;
    bodyTextExcerpt: string;
    /**
     * OPE-762 — scope 1 says "every inbound row regardless of classified
     * intent", and this terminal path is an inbound row. It carried the same
     * omission as the spam path for the same reason (both "mirror" the main
     * insert, which grew the columns later).
     *
     * REQUIRED, not optional. Both existing callers already have these values
     * in scope (computed near the top of `email()`), so requiring them costs
     * nothing today and makes the compiler — rather than a reviewer — the thing
     * that catches the third caller. An optional field with `?? null` would
     * have reproduced this ticket exactly: silently absent, indistinguishable
     * from a message that genuinely had no body.
     */
    bodyTextStored: string | null;
    bodyHtmlStored: string | null;
    /** OPE-1504 — `{"body_text_source":"html"}` when body_text was derived from
     *  the HTML part, else null. REQUIRED for the OPE-762 reason above. */
    bodyCaptureMeta: string | null;
    /** OPE-763 — same object, same reason: a spread cannot be half-applied. */
    senderSignals: SenderSignals;
    /** OPE-764 — likewise. */
    senderIdentity: SenderIdentityColumns;
    threadColumns: ThreadColumns;
    attachmentCount: number;
    /** OPE-467 recheck — REQUIRED for the same reason as the body columns
     *  above: an optional field would silently reproduce the gap. */
    attachments: Parameters<typeof quarantinedAttachmentSkips>[0];
    rawSize: number | null;
    messageId: string | null;
    reason: string;
    /**
     * OPE-1148 — the same terminal, no-workflow row, under a different name.
     * Automated mail is HELD rather than audit-noop'd: it is not our own
     * loopback, so a wrong verdict must be findable and salvageable.
     * `flagged` puts the operator-relevant kinds in front of a human.
     */
    disposition?: { intent: string; status: string; routingSource: string; flagged: 0 | 1 };
    now?: Date;
  }
): Promise<void> {
  const now = args.now ?? new Date();
  const d = args.disposition ?? {
    intent: "audit-noop",
    status: "audit-noop",
    routingSource: "audit_noop_sender",
    flagged: 0 as const,
  };
  await db
    .insert(inboundEmails)
    .values({
      id: crypto.randomUUID(),
      receivedAt: now,
      fromAddress: args.fromAddr,
      toAddress: args.toAddr,
      subject: args.subject || null,
      intent: d.intent,
      status: d.status,
      workflowInstanceId: null,
      bodyTextExcerpt: args.bodyTextExcerpt || null,
      bodyText: args.bodyTextStored,
      bodyHtml: args.bodyHtmlStored,
      captureMeta: args.bodyCaptureMeta,
      ...args.senderSignals,
      ...args.senderIdentity,
      ...args.threadColumns,
      parsedUrl: null,
      attachmentCount: args.attachmentCount,
      attachmentSkips: quarantinedAttachmentSkips(args.attachments),
      rawSize: args.rawSize,
      error: null,
      messageId: args.messageId,
      classifiedIntent: null,
      classifiedSubIntent: null,
      classifiedConfidence: null,
      classifiedRationale: null,
      classifiedAt: null,
      classifierVersion: null,
      routingSource: d.routingSource,
      routedToWorkflow: null,
      flaggedForReview: d.flagged,
      extractFailReason: args.reason,
      parentEmailId: null,
      createdAt: now,
    })
    .onConflictDoNothing();
}

/**
 * OPE-1148 — read the burst thresholds from `tunable_thresholds` so they can be
 * tuned without a deploy. Any missing or non-positive row falls back to the
 * measured default for that key alone.
 */
export async function readBurstThresholds(db: Db): Promise<BurstThresholds> {
  const keys = Object.values(BURST_THRESHOLD_KEYS);
  const rows = await db
    .select({ key: tunableThresholds.key, value: tunableThresholds.value })
    .from(tunableThresholds)
    .where(inArray(tunableThresholds.key, keys));
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const pick = (k: keyof BurstThresholds) => {
    const v = byKey.get(BURST_THRESHOLD_KEYS[k]);
    return typeof v === "number" && v > 0 ? v : DEFAULT_BURST_THRESHOLDS[k];
  };
  return {
    windowMinutes: pick("windowMinutes"),
    maxMessages: pick("maxMessages"),
    maxSenders: pick("maxSenders"),
  };
}

/**
 * Counts this address's inbound rows in the window — held and audit rows
 * included, because a flood is a flood whichever gate caught its first
 * messages — plus the message being decided. Fail-OPEN: if the read fails the
 * message proceeds normally; a DB hiccup must not silence real submissions.
 */
export async function checkInboundBurst(
  db: Db,
  toAddr: string,
  fromAddr: string,
  now: Date = new Date()
): Promise<{
  tripped: boolean;
  crossing: boolean;
  counts: { messages: number; senders: number };
  thresholds: BurstThresholds;
}> {
  let thresholds = DEFAULT_BURST_THRESHOLDS;
  try {
    thresholds = await readBurstThresholds(db);
    const since = new Date(now.getTime() - thresholds.windowMinutes * 60_000);
    const from = fromAddr.trim().toLowerCase();
    const [row] = await db
      .select({
        messages: sql<number>`count(*)`,
        senders: sql<number>`count(DISTINCT lower(${inboundEmails.fromAddress}))`,
        fromSeen: sql<number>`sum(lower(${inboundEmails.fromAddress}) = ${from})`,
      })
      .from(inboundEmails)
      .where(
        sql`${inboundEmails.toAddress} = ${toAddr} AND ${inboundEmails.receivedAt} >= ${Math.floor(since.getTime() / 1000)}`
      );
    const isNew = !(Number(row?.fromSeen ?? 0) > 0);
    const counts = {
      messages: Number(row?.messages ?? 0) + 1,
      senders: Number(row?.senders ?? 0) + (isNew ? 1 : 0),
    };
    return {
      tripped: burstTripped(counts, thresholds),
      crossing: isBurstCrossing(counts, isNew, thresholds),
      counts,
      thresholds,
    };
  } catch {
    return { tripped: false, crossing: false, counts: { messages: 0, senders: 0 }, thresholds };
  }
}

// Silence "imported but unused" for CLASSIFIER_VERSION — it's available
// for callers that want to log the version separately.
void CLASSIFIER_VERSION;

/**
 * OPE-311 — cheap pre-filter for GSC click-milestone mail.
 *
 * Two shapes, because the mail reaches us two ways: straight from Google, and
 * forwarded by a human (which rewrites the From but keeps the subject). Kept
 * loose on purpose — the authoritative parse lives in the main app's
 * parseGscMilestoneEmail, and a false positive here costs one no-op request,
 * whereas a false negative loses a milestone we cannot recover later.
 */
export function looksLikeGscMilestone(fromAddr: string, subject: string): boolean {
  if (fromAddr.toLowerCase().includes("sc-noreply@google.com")) return true;
  // Milestone congrats mail.
  if (/reaching\s+[\d.,]+\s*[km]?\s+(clicks|impressions)\s+in\s+\d+\s+days/i.test(subject)) {
    return true;
  }
  // OPE-344 — the monthly "Search performance" report, when a human forwards it
  // and the sender is therefore no longer sc-noreply. Mail direct from Google
  // already matched on the address above; this is only the forward path, which
  // is the OPE-311 lesson (forwarded copies lose the sender).
  return /Your\s+\w+\s+Search performance/i.test(subject);
}
