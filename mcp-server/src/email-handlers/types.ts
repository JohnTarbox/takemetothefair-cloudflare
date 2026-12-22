/**
 * Shared types for per-intent inbound-email handlers.
 *
 * Each handler in `email-handlers/<intent>.ts` exports an async
 * `handle(env, ctx, row): Promise<HandlerResult>` function. The
 * `InboundEmailWorkflow`'s `dispatch` step calls the handler matching
 * the email's resolved intent (see ../email-intents.ts).
 *
 * Failure contract (post-PR May 2026):
 *   - Handlers MUST throw on failure. Plain `Error` triggers the workflow
 *     step's retry budget; `NonRetryableError` (from `cloudflare:workflows`)
 *     short-circuits retries for permanent failures (4xx, validation).
 *   - Handlers MAY swallow errors and still return a success-shaped result
 *     ONLY when the user's intent was satisfied another way (e.g., the
 *     entrypoint forwarded the message to admin's Gmail, so even if our
 *     internal logging/tracking failed, the human admin still sees it).
 *     This is the exception, not the default.
 *
 * The `submit` intent is special — it's not in this HandlerFn table
 * because the workflow orchestrates its 3 sub-steps (fetch / extract /
 * submit) directly, each as its own `step.do`. See workflows/inbound-email.ts
 * and email-handlers/submit.ts (which now exports 3 leg functions, not a
 * combined handle).
 */

import type { InboundEmail } from "@takemetothefair/db-schema";
import type { SenderTrustTier } from "../intent-classifier.js";
import type { EmailAuthVerdict } from "../email-auth.js";

/** Discriminated tag matched by buildReply in email-reply-builder.ts.
 *  null means "send no auto-reply" (used by `unknown` catch-all). */
export type ReplyKind =
  // Submit-intent reply kinds (workflow-orchestrated; not a handler)
  | "ok"
  // B3 confidence-aware variants of ok. The workflow picks one based on
  // the extractor's per-field confidence: HIGH=ok, MEDIUM=ok-medium,
  // LOW=ok-low. All three still create a PENDING event — only the
  // sender-facing message differs.
  | "ok-medium"
  | "ok-low"
  // OPE-185 — a PENDING event was DRAFTED purely from the email body prose
  // (URL-less forwarded submission, or a URL that couldn't be fetched, e.g.
  // share.google returning 429). Lower confidence than the URL/attachment
  // paths, so the reply says "we drafted this from your message; the team will
  // review before publishing" — distinct copy per the OPE-6 STOP-gate. Still a
  // PENDING event (never auto-published).
  | "ok-low-body-extract"
  // B1 multi-URL: classifier returned sub_intent='multi_url'. Workflow
  // ran fetch+extract+submit sequentially per URL and produced a single
  // combined reply listing all per-URL outcomes (created, dedup-hit,
  // failed-extract). One feedback widget for the batch — per-event
  // widgets are a follow-up.
  | "ok-multi"
  | "no-url"
  // OPE-453 — a URL WAS parsed and stored on the row; we just couldn't use it.
  // Distinct from `no-url`, which asserts the sender omitted a link. Sending
  // `no-url` here tells a contributor they forgot the link they demonstrably
  // sent, and puts the fault on them for a failure that is ours. The two are
  // different claims about WHOSE mistake it was, so they get different copy.
  | "unfetchable-url"
  // OPE-1316 (reply A) — the link the sender gave is, exactly, the stored
  // source_url of an event we list publicly. Chosen only on an exact-link match
  // (link-reply.ts), never on a text match.
  | "already-listed-link"
  // OPE-1591 — the sender's only link is a shared Google AI answer. Not fetched
  // and not a source, so "we couldn't open it" would be the wrong reason.
  | "ai-answer-link"
  // OPE-407 — the message arrived carrying nothing: no attachment, no
  // meaningful body, no usable subject. Distinct from `no-url`, which is a
  // claim about a body that contains no link; these have no body to inspect.
  // Six of them in 48 seconds on 2026-08-15 were six booth photos whose
  // attachment never left the phone, and each got a `no-url` reply that gave
  // the sender no reason to suspect anything had gone wrong on their end.
  | "empty-message"
  // OPE-985 — the "ask about this event" mailto sent untouched: the fence and
  // our event URL, no question. NEVER SENT. Recorded so the row is countable
  // and flagged for a human; the standard acknowledgement would have thanked
  // the sender for a question nobody can read.
  | "blank-question"
  // OPE-357 (Demux D-1b) — the project router could not place this email and the
  // OPE-327 guard allowed a question. We asked the sender WHICH project/fair they
  // meant rather than telling them we could not understand them. The row carrying
  // this kind IS the open hold: there is no separate holds table, and the
  // per-sender ceiling counts these within the 14-day expiry window.
  | "unrouted-hold-ask"
  // Fired when the submission had no real event URL but DID include
  // prose event details in the body, the B2 free-text extractor ran,
  // and the result didn't carry enough fields (name + start_date or
  // venue_name) to land as a PENDING event. Distinct from `no-url`
  // because the user already supplied details — asking them to "reply
  // with a URL" is dismissive. Distinct from `extract-failed` because
  // there was no URL to reference. Closes GH #244. drizzle/0079 covers
  // the inbound_emails persistence so the row still exists for admin
  // review even though the auto-reply was a soft fail.
  | "no-url-prose-failed"
  // OPE-1505 Ask 4 — a trusted sender is never asked for the fields back.
  | "trusted-listing-match"
  | "trusted-no-match"
  | "extract-failed"
  | "submit-failed"
  | "already-exists"
  // Cohort 2 (analyst, 2026-06-01) — MEDIUM-confidence dedup hit
  // (matchType=city_state_date or similar_name_date). Created a
  // PENDING event tagged with possible_duplicate_of, but the sender
  // is told it MAY be a duplicate of an existing listing and that an
  // operator will compare. Distinct from "already-exists" (HIGH-
  // confidence: workflow short-circuits) and from "ok-medium" (low
  // field confidence on a non-duplicate). Closes the K2-part-5
  // behavior gap deferred from PR #286.
  | "ok-medium-dup"
  // Terminal fail emitted by the stale-sweep when a row's
  // recovery_attempt_n exceeds the cap. Not produced by the workflow
  // itself — sent directly from inbound-email-stale-sweep.ts after
  // MAX_RECOVERY_ATTEMPTS deterministic failures, to break the recreate
  // loop the docblock warns about. See drizzle/0082.
  | "sweep-exceeded"
  // Post-review notification: fires when admin transitions a
  // submitter-attributed event from PENDING/TENTATIVE → APPROVED.
  // Not a handler reply — pushed onto EMAIL_JOBS by the approval-
  // notification helper, drained by queue-consumers.ts. See
  // src/lib/approval-notification.ts.
  | "submission-approved"
  // Generic per-intent acks (initial / timeout fallback)
  | "correction-ack"
  | "support-ack"
  // OPE-1615 — the support-ack wording, sent after every classifier retry
  // failed; a distinct kind so the fallback is countable.
  | "ack-after-classifier-failure"
  // OPE-1134 — intent-matched acks for the two intents the dispatch collapses
  // (vendor_inquiry → support, claim_request → correction). See ack-kind.ts.
  | "vendor-inquiry-ack"
  | "claim-request-ack"
  // OPE-706 — the reply-thread variant of the generic acks. Fires INSTEAD of
  // `support-ack` / `correction-ack` when the inbound's In-Reply-To or
  // References names one of our own message-ids, i.e. the sender is answering
  // something a person here wrote. See email-handlers/thread-reply-ack.ts.
  | "thread-reply-ack"
  | "press-ack"
  | "unsubscribe-ack"
  // OPE-466 — classified `unsubscribe`, but the sender's own text (quoted
  // transcript and our own footer removed) contains no request to be removed.
  // Nobody is unsubscribed on this path; the reply says we could not tell and
  // how to be certain. Distinct from `unsubscribe-ack` because the two make
  // OPPOSITE claims about whether a state change happened, and conflating them
  // is what let a classifier verdict alone remove a subscriber.
  | "unsubscribe-unclear"
  | "source-suggestion-ack"
  // OPE-202 photo-intake lane acks. `photo-intake-ack` — an authenticated,
  // trusted sender: "received N photos", eligible for downstream vendor
  // processing. `photo-intake-held` — auth-fail or untrusted sender: received +
  // held for review, NOT eligible for auto-write. Both include the operational
  // tip to send full-size attachments so EXIF (GPS + timestamp) survives.
  | "photo-intake-ack"
  | "photo-intake-held"
  // OPE-203 — photos arrived from an authenticated, trusted sender, but we
  // could not pin WHICH fair they came from (no GPS/date, no geocoded venue in
  // range, nothing running that day, or two fairs at once). Distinct from
  // `photo-intake-held`, which means the SENDER wasn't trusted. This one asks
  // John to name the fair; that one tells him the mail was quarantined.
  | "photo-intake-unresolved"
  // OPE-254 Defect 2 — a reply naming the fair resolved one or more held
  // `photo-intake-unresolved` batches: photos were attached to the event
  // gallery. Confirms the match + counts, so John knows the recovery worked
  // without re-sending. Sent by the correction handler, not the photo-intake
  // one, because the reply lands as intent=correction.
  | "photo-intake-resolved"
  // OPE-1263 — a reply to a hold notice that names no fair we can match.
  | "photo-intake-reply-unmatched"
  // OPE-1264 scope 6 — the reply to a forwarded organizer newsletter: one line
  // per dated item, from its recorded outcome (inbound/newsletter-reply.ts).
  | "newsletter-forward-ack"
  // OPE-325 — the image was a POSTER announcing an event, not a photo from
  // one. Asking "which fair?" about a flyer for a fair that doesn't exist yet
  // is unanswerable (the Maynard case), so this reply reports what the poster
  // says and tells the sender it's queued for review instead.
  | "photo-intake-poster"
  // UR1 Phase 1 (2026-06-04) — problem-report intake ack. Reassures the
  // sender that the report landed AND that operators get HIGH-priority
  // visibility when the report co-occurs with an active outage.
  | "problem-report-ack"
  // Admin-decision-tailored kinds (PR-D, waitForEvent flow)
  | "correction-applied"
  | "correction-rejected"
  | "correction-needs-info"
  | "press-handled"
  | "press-needs-info";

/** Status to write back to inbound_emails.status when the workflow ends.
 *  Failed paths no longer return this — they throw, and the workflow's
 *  outer catch records status='failed' from the caught error. */
/**
 * OPE-985 B — `awaiting_human` (OPE-1018's value, reused) is for a row we DID
 * write to but that still owes the reader a person: the blank-question prompt
 * asks them to resend, so marking it `replied` would make a row nobody has
 * answered read as handled. Same column, same filter on /admin/inbound-emails.
 */
// OPE-1251 — `dismissed`: an operator ended a parked row; nothing was sent.
export type FinalStatus =
  | "replied"
  | "forwarded"
  | "awaiting_human"
  | "dismissed"
  // OPE-1265 — parked for a lane that will process it later (lists@ mail waits
  // for the OPE-1264 newsletter lane). Replayable; nothing was sent.
  | "held";

/**
 * Values that can appear in `HandlerResult.replyParams`. Restricted to
 * JSON-serializable primitives because the HandlerResult is the dispatch
 * step's output in InboundEmailWorkflow — CF Workflows enforces that
 * step.do() return types satisfy `Serializable<T>`, which excludes
 * arbitrary `unknown`.
 */
// string[] added for analyst D1 Phase 1 (additionalEventNames in the
// success reply). Arrays of primitives serialize cleanly through the
// Serializable<T> step boundary; arrays of objects don't.
export type ReplyParamValue = string | number | boolean | null | string[];
export type ReplyParams = Record<string, ReplyParamValue>;

/**
 * What a per-intent handler returns to the workflow on success.
 *
 * - `replyKind: null` skips the send-reply step entirely (e.g., unknown
 *   catch-all where we forwarded to admin but don't auto-ack the sender).
 * - `replyParams` is passed to buildReply() — primitive-only fields per
 *   the workflow serialization constraint above. Keys + meanings are
 *   documented in email-reply-builder.ts's renderText switch.
 */
export interface HandlerResult {
  replyKind: ReplyKind | null;
  replyParams?: ReplyParams;
  status: FinalStatus;
  /**
   * OPE-407 — record the outcome but send no mail.
   *
   * Distinct from `replyKind: null`, and the distinction is the whole point:
   * null means "there is no outcome worth naming", so `inbound_emails.reply_kind`
   * stays NULL and the row is invisible to any count. A suppressed row is fully
   * classified and countable — it just isn't the one that speaks. Used for the
   * followers of a content-free burst, where six messages are one mistake and
   * deserve one notice.
   */
  suppressReply?: boolean;
  /** Event this submission resolved against. Dual-purpose, keyed by
   *  replyKind: 'ok' → new event id; 'already-exists' → matched existing
   *  event id; anything else → null. Workflow writes this to
   *  inbound_emails.resulting_event_id at mark-done. */
  resultingEventId?: string | null;
  /**
   * OPE-254 — the handler already did the thing; do not park this for a human.
   *
   * `correction` normally hibernates on a 7-day `waitForEvent` admin decision
   * before it replies, because most corrections want a human's wording. A reply
   * naming the fair on a held-photo notification is not that: the photos are
   * already attached by the time the handler returns, and the outcome to report
   * is a fact, not a judgement.
   *
   * Without this flag the workflow overwrites the handler's result wholesale
   * after the gate — losing `replyKind: 'photo-intake-resolved'` and
   * `resultingEventId` — and the person who did exactly what we asked waits up
   * to a week for an acknowledgement of work that finished in seconds. That is
   * the same "we told the user to do X, they did X, nothing happened" shape this
   * ticket exists to close.
   */
  skipAdminDecision?: boolean;
  /**
   * OPE-366 — where this email's work actually LANDED, when that destination
   * is not an event.
   *
   * The workflow's crossing write derived its destination solely from
   * `resultingEventId`, which meant any handler whose output is a non-event
   * record (a support obligation, and anything similar later) was recorded as
   * having crossed into nothing. A handler that creates a durable destination
   * names it here; the workflow prefers it over the event fallback.
   */
  crossingDestinationRef?: string | null;
  /** Which fetch path produced the URL content. Only set for submit intent;
   *  null/undefined for other intents (no fetch happens). Persisted to
   *  inbound_emails.fetch_method at mark-done. See drizzle/0078. */
  fetchMethod?: "standard" | "browser-rendering" | "failed" | null;
  /** Which extraction strategy produced the event. Only set for submit
   *  intent; null/undefined for other intents (no extraction happens).
   *  Persisted to inbound_emails.extraction_method at mark-done. See
   *  drizzle/0083.
   *  'thin' added 2026-05-31 (K7 Tier 1): deterministic salvage path —
   *  triggers inbound_emails.flagged_for_review=1 at mark-done so the
   *  operator review queue picks it up. */
  extractionMethod?: "json-ld" | "ai" | "free-text" | "mixed" | "thin" | null;
  /** OPE-174 — categorical failure bucket for the no-URL / prose-failed salvage
   *  branches (`no-fetchable-url`, `prose-extract-failed`), persisted to
   *  inbound_emails.extract_fail_reason at mark-done. Previously these branches
   *  bounced without recording any reason, so URL-less submissions were invisible
   *  in the source-quality telemetry (unlike the extract-failed path, which has
   *  logged a reason since K7.4). mark-done writes it only when set, so it never
   *  clobbers the extract-failed path's own direct write. */
  extractFailReason?: string | null;
}

/**
 * Subset of env that handlers need. Narrower than the full Worker Env —
 * handlers shouldn't reach into Workflow bindings, queues, etc. that
 * aren't theirs.
 */
export interface HandlerEnv {
  DB: D1Database;
  MAIN_APP_URL: string;
  INTERNAL_API_KEY: string;
  // Optional alert-dispatch surface — extended for UR1 C2 (2026-06-04).
  // Read by `problem-report` handler when it needs to push HIGH-severity
  // reports to the technical channel. Other handlers ignore. Optional
  // here because they're optional in the full Env too (no-op when unset).
  SLACK_WEBHOOK_URL_TECHNICAL?: string;
  ALERT_EMAIL_TECHNICAL?: string;
  EMAIL_JOBS?: Queue;
  /**
   * OPE-203 — R2 bucket holding the inbound attachments captured at receive
   * time (`inbound-attachments/<group>/...`, written by
   * email-handler.ts:captureAttachments). Read by `photo-intake` to pull EXIF
   * GPS + DateTimeOriginal off the ORIGINAL bytes.
   *
   * This binding was already present at runtime before being declared here:
   * the workflow's dispatch step passes `this.env` wholesale, and the workflow
   * Env has always carried VENDOR_ASSETS. HandlerEnv is a narrower view, so
   * the object was reachable but invisible to the type — same as
   * EMAIL_JOBS/SLACK_WEBHOOK_URL_TECHNICAL. Declaring it changes nothing at
   * runtime. Optional to match the workflow Env.
   */
  VENDOR_ASSETS?: R2Bucket;
  /**
   * OPE-204 — Workers AI binding, used by `photo-intake` to vision-identify
   * booths. Same story as VENDOR_ASSETS: already present at runtime (the
   * workflow Env declares `AI?: Ai`), merely undeclared on this narrower view.
   */
  AI?: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
  /**
   * OPE-204 / OPE-6 gate. Booth identification runs ONLY when this equals
   * "true". Default OFF: it spends Workers AI on every inbound photo and stages
   * rows for review. Enable per John's go, after he's seen the model's accuracy
   * on real booth photos.
   */
  PHOTO_VISION_ENABLED?: string;
}

/**
 * Per-call context passed by the workflow. The sessionId is the
 * workflow instanceId — same one used by logError calls in the
 * surrounding workflow steps, so admin can correlate handler logs
 * with the workflow's step traces.
 */
export interface HandlerCtx {
  sessionId: string;
  /** OPE-202 — the sender's trust tier + email-auth verdict, computed once in
   *  the entrypoint (email-handler.ts) and threaded through the workflow so a
   *  handler can gate on "authenticated + trusted" without re-deriving. Default
   *  "unknown"/"unknown" for handlers/paths that don't set them. */
  senderTrust: SenderTrustTier;
  emailAuth: EmailAuthVerdict;
}

/** Standardized signature for every handler. Throws on failure;
 *  the workflow's outer try/catch records the error and maps it
 *  to inbound_emails.status='failed'. */
export type HandlerFn = (
  env: HandlerEnv,
  ctx: HandlerCtx,
  row: InboundEmail
) => Promise<HandlerResult>;
