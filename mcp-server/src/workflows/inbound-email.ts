/**
 * Inbound email orchestrator — Cloudflare Workflow.
 *
 * The Worker's email() entrypoint does only the must-be-synchronous
 * work: PostalMime parse, KV rate-limit check, intent resolution,
 * message.forward() (lifecycle-bound), inbound_emails INSERT, then
 * creates an instance of this workflow.
 *
 * Everything heavy (URL fetch, AI extract, suggest-event submit,
 * outbound reply send, status update) lives in workflow steps — each
 * with its own retry budget and timeout, durable across Worker restarts,
 * and visible in the CF Workflows dashboard.
 *
 * Step structure depends on intent:
 *
 *   intent=submit  (orchestrated in run, not via HANDLERS):
 *     1. mark-processing
 *     2. submit/load-row        — D1 read of inbound_emails row
 *     3. submit/fetch-url       — external HTTP, retried 3× on 5xx
 *     4. submit/ai-extract      — Workers AI, NonRetryableError on fail
 *     5. submit/submit-event    — main-app POST, retried 3× on 5xx
 *     6. send-reply             — env.EMAIL.send direct, retried 3×
 *     7. mark-done
 *
 *   intent=correction | press  (human-in-the-loop):
 *     1. mark-processing
 *     2. dispatch               — calls HANDLERS[intent] (inserts admin row)
 *     3. mark-waiting           — status='waiting'
 *     4. waitForEvent           — admin-decision, 7-day timeout (durable
 *                                 pause; instance hibernates and resumes
 *                                 on event or timeout)
 *     5. send-reply             — tailored to decision (or generic on timeout)
 *     6. mark-done
 *
 *   other intents (support / unsubscribe / unknown):
 *     1. mark-processing
 *     2. dispatch               — calls HANDLERS[intent] (throws on fail)
 *     3. send-reply             — skipped if replyKind:null
 *     4. mark-done
 *
 * Failure contract: handlers and submit-leg functions THROW on failure.
 * Plain Error triggers the step's retry budget; NonRetryableError from
 * `cloudflare:workflows` short-circuits retries for permanent failures.
 * The workflow's outer try/catch wraps the dispatch / submit-pipeline
 * block, maps caught errors to a generic-failure reply kind, and writes
 * status='failed' + error message to inbound_emails in mark-done.
 *
 * Retention: 7 days. Long enough to debug a failure cluster, short
 * enough to keep instance storage costs flat as volume grows. Override
 * per-instance via the `.create({ retention })` call site if needed.
 *
 * Audit doc: docs/cloudflare-workflows-audit.md.
 */

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  classifyExtractFailure,
  isZeroEventsFailure,
  pipelineErrorMessage,
} from "./pipeline-error.js";
import { and, eq, gte, sql } from "drizzle-orm";
import { getDb } from "../db.js";
import { persistExtractContext } from "./extract-context.js";
import { ledgerEmailSend } from "../mailer.js";
import { isAutoReplyEnabled, AUTO_REPLY_HELD_REASON, type EmailGateEnv } from "../email-gates.js";
import {
  classifyRepliedToSend,
  shouldUseThreadReplyAck,
} from "../email-handlers/thread-reply-ack.js";
import {
  CLOSED_BY_SENDER_STATUS,
  decideThreadAckGuard,
  isConversationClosing,
  type ThreadAckSuppressReason,
} from "../email-handlers/thread-ack-suppression.js";
import { isReplyToOurThread } from "../intent-fastpath.js";
import {
  resolveOwedHuman,
  findAnsweredColdSend,
  buildOwedHumanNotice,
  OWED_HUMAN_STATUS,
  OWED_HUMAN_NOTICE_SOURCE,
  type OwedHumanVerdict,
} from "../email-handlers/owed-human.js";
import { openObligationIfOwed } from "../email-handlers/open-obligation.js";
import {
  chooseTrustedNoUrlReply,
  chooseTrustedVenueDateReply,
} from "../email-handlers/trusted-no-url-reply.js";
import { runContactLane } from "../inbound/contact-lane.js";
import { runOutOfRegionVendorLane } from "../inbound/out-of-region-vendor.js";
import { heldSendReason } from "../inbound/replies-suppressed.js";
import {
  ledgerSuppressedReply,
  suppressedAckOutcome,
  ZERO_CONFIDENCE_UNCLEAR_REASON,
} from "../email-handlers/ack-suppression.js";
import { isZeroConfidenceUnclear } from "../email-handlers/automated-mail.js";
import { inboundEmails, adminActions, events, emailSendLedger } from "../schema.js";
import { logError } from "../logger.js";
import {
  classifyDomainTier,
  isHigherTier,
  classifyDedupTier,
  isBlankAskAboutEventBody,
  yearlessDaySplitLosers,
  internalKeyToSend,
} from "@takemetothefair/utils";
import type { EmailIntent } from "../email-intents.js";
import type { SenderTrustTier } from "../intent-classifier.js";
import { effectiveSenderTrust, type EmailAuthVerdict } from "../email-auth.js";
import type { HandlerFn, HandlerResult, ReplyKind, ReplyParams } from "../email-handlers/types.js";
import {
  chooseNoUrlReplyKind,
  violatesNoUrlInvariant,
} from "../email-handlers/no-url-reply-kind.js";
import {
  decideLinkReply,
  findListedEventByExactLink,
  findPublicListedEventById,
  type LinkOutcome,
} from "../email-handlers/link-reply.js";
// OPE-431 — one definition of "may this event URL go in an email".
import {
  alreadyExistsBullet,
  publicEventUrlIfVisible,
} from "../email-handlers/public-event-url.js";
import { handle as handleCorrection } from "../email-handlers/correction.js";
import { handle as handleSupport } from "../email-handlers/support.js";
import { handle as handlePromoterOnboarding } from "../email-handlers/promoter-onboarding.js";
import { handle as handleProblemReport } from "../email-handlers/problem-report.js";
import { handle as handlePress } from "../email-handlers/press.js";
import { handle as handleUnsubscribe } from "../email-handlers/unsubscribe.js";
import { handle as handleUnknown } from "../email-handlers/unknown.js";
import { handle as handleSpam } from "../email-handlers/spam.js";
import { handle as handleNoop } from "../email-handlers/noop.js";
import { handle as handleGemba } from "../email-handlers/gemba.js";
import { handle as handleListSubscription } from "../email-handlers/list-subscription.js";
import { classifyAndRecordNewsletter } from "../inbound/newsletter-record.js";
import {
  captureNeedsWarning,
  capturePromoterContacts,
} from "../inbound/promoter-contact-capture.js";
import { linkOutreachReplies } from "../inbound/outreach-reply-link.js";
import { processNewsletter } from "../inbound/newsletter-process.js";
import { prepareNewsletterReply } from "../inbound/newsletter-reply.js";
import {
  createNewsletterCandidates,
  newsletterLaneOwns,
} from "../inbound/newsletter-candidates.js";
import { recordCrossing, ref } from "../inbound/crossing-ledger.js";
import { routeToProject } from "../inbound/project-router.js";
import {
  decideUnroutedHold,
  holdExpiryCutoff,
  UNROUTED_HOLD_REPLY_KIND,
  type HoldSuppressionReason,
} from "../inbound/unrouted-hold.js";
import { handle as handleSourceSuggestion } from "../email-handlers/source-suggestion.js";
import {
  handle as handlePhotoIntake,
  photoIntakeFailureReply,
} from "../email-handlers/photo-intake.js";
import {
  isContentFreeEmail,
  assessContentFreeBurst,
  countContentFreeBurst,
  BURST_DEBOUNCE_SECONDS,
} from "../email-handlers/empty-message.js";
import {
  readFanoutAckMentionMinConfidence,
  resolveFanoutReplyRole,
} from "../email-handlers/fanout-reply-leader.js";
import { scanAllBodyUrls, type AttachmentRef } from "../email-handler.js";
import { NO_LINKS, selectLinks, skippedLinkParams, type LinkSelection } from "../link-ranking.js";
import {
  applySourceOutcomes,
  buildSourceDispositions,
  phaseASourceOutcomes,
  safeParseArray,
  type SourceDisposition,
} from "../source-dispositions.js";
// OPE-837 — same-site nav crawl. The fan-out above enumerates URLs in the
// EMAIL; this enumerates pages on the fetched SITE, which is where price,
// roster and vendor-application fields actually live.
// OPE-847 — the two DB-integrity side-effects `createOrLinkVendor` requires
// each runtime to supply. Same functions the MCP tool adapter passes.
import { recomputeVendorCompleteness, logEnrichment } from "../helpers.js";
import {
  linkRosterBatch,
  planRosterBatches,
  rosterPageTiesToOccurrence,
  emptyRosterLinkOutcome,
  mergeRosterLinkOutcomes,
  ROSTER_LINK_MAX,
} from "../email-handlers/roster-link.js";
import { recordSelfAnnouncedExhibitor } from "../email-handlers/self-announcement.js";
import {
  crawlSecondaryPages,
  applyCrawlEnrichment,
  CRAWL_USER_AGENT,
  type CrawlFetchResult,
} from "../email-handlers/secondary-crawl.js";
import {
  submitFetch,
  submitExtract,
  submitFreeTextExtract,
  submitCheckDuplicate,
  submitEvent,
  refusalForCandidate,
  recordCandidateRefusal,
  type EmailCandidateRefusal,
  stripSignature,
  stripForwardedPreamble,
  MAX_FETCH_CONTENT_LEN,
  type SubmitFetchResult,
} from "../email-handlers/submit.js";
import { boundOcrSources, OCR_STEP_BUDGET_BYTES } from "../email-handlers/ocr-bounds.js";
import { recordSourceCitations } from "../email-handlers/pipeline-citations.js";
// OPE-832 — a bug described in an email becomes a reviewable candidate in the
// defect queue. Runs for every intent except problem_report (which already
// files its own) and spam.
import { recordDefectCandidate } from "../email-handlers/defect-candidate.js";
import { bodyHasProseSubstance } from "../email-handlers/body-prose-substance.js";
import { submissionProseText } from "../email-handlers/strip-quoted-reply.js";
import { listingCandidatesToDrop } from "../email-handlers/listing-page-title.js";
import { countOutcomes, collapseSameEventOutcomes } from "../email-handlers/outcome-counts.js";
import { clusterSubmissionCandidates } from "../email-handlers/cluster-candidates.js";
import { classifySourceStaleness, sourceDomainOf } from "../email-handlers/stale-source.js";
import { recordSourceStale } from "../goodwill/scoring.js";
import { stageEnrichOnMatch, type StageEnrichInput } from "../email-handlers/enrich-proposal.js";
import { matchEventFromText, type TextMatchResult } from "../inbound/text-event-match.js";
import { findVisitorFacts, isAiAnswerLink } from "@takemetothefair/utils";
import { detectRosterEntries, type RosterEntry } from "../email-handlers/roster-detect.js";
import { isShareRedirectHost, resolveShareRedirect } from "../email-handlers/share-redirect.js";
import { toMarkdownWithRetry } from "../email-handlers/ocr-retry.js";
import {
  OCR_DEFERRED_RETRY_DELAY,
  mergeOcrRecords,
  refsJsonForKeys,
  transientOcrKeys,
} from "../email-handlers/ocr-deferred.js";
import { detectRosterTells, hasRosterSuspicion } from "../email-handlers/roster-tells.js";
import { detectForwardedMachineNotification } from "../email-handlers/forwarded-machine-notification.js";
import { recordWorkflowStep } from "../workflow-run-log.js";
import { classifyIntent } from "../intent-classifier.js";
import { senderTextOfReply } from "../email-handlers/claim-ask.js";
import { keepInVendorLane } from "../inbound/vendor-conversation.js";
import {
  ACK_AFTER_CLASSIFIER_FAILURE,
  CLASSIFIER_UNAVAILABLE_FAULT,
  CLASSIFYING_STATUS,
  classifyRetryReplyKind,
  fallbackScreensOut,
  runClassifyRetries,
  type ClassifyRetryParams,
} from "../inbound/classify-retry.js";
import { buildReply } from "../email-reply-builder.js";
import { issueToken } from "../feedback-tokens.js";
import { issueCorrectionToken } from "../correction-tokens.js";
import { seedDiscoveryCandidate } from "../goodwill/seed-discovery.js";
import { sendEmailJob } from "../email-jobs.js";
import { guardedFetch } from "@takemetothefair/site-fetch";
import { mainAppFetchUrl } from "../main-app-fetch.js";
import {
  MAX_TEST_URLS,
  TEST_REPORTS_PER_SENDER_PER_DAY,
  TEST_REPORT_SOURCE,
  buildTestReportEmail,
  stripTestTag,
  takesTestRoute,
  type TestReportItem,
} from "../email-handlers/test-submission.js";

/** OPE-1787 — RFC 9309 §2.5: a crawler may parse only the first 500 KiB. */
const ROBOTS_MAX_BYTES = 500 * 1024;

export type InboundEmailParams = {
  messageRowId: string;
  intent: EmailIntent;
  // OPE-202 — sender trust tier + email-auth verdict, computed in the entrypoint
  // and threaded to the per-intent handler via HandlerCtx. Optional for
  // backward-compat with any in-flight instance created before this field
  // existed; the run() reader defaults them to "unknown".
  senderTrust?: SenderTrustTier;
  emailAuth?: EmailAuthVerdict;
  /** OPE-1615 — set when the entrypoint's classifier errored: re-classify first. */
  classifyRetry?: ClassifyRetryParams;
};

/** OPE-1615 — what the retry loop decided, before dispatch. */
type ClassifierRetryResolution =
  | { outcome: "recovered"; intent: EmailIntent; attempt: number }
  | { outcome: "exhausted"; screenedOut: boolean; obligationRef: string | null };

/**
 * OPE-55 Phase 1 — a single event-shaped SOURCE for the unified
 * multi-source fan-out. Either the email's body prose (`body`) or one
 * body-linked URL (`url`). The submit pipeline builds a list of these
 * (URLs first, body last — see runSubmitPipeline) and fans out over them
 * so an email carrying events across BOTH a URL and its body text yields
 * every distinct event, not just one branch's.
 */
type SubmitSource =
  | { kind: "body"; text: string }
  | { kind: "url"; url: string }
  // OPE-68 — an OCR'd poster/PDF attachment. `text` is the markdown produced
  // by env.AI.toMarkdown; `name` is the attachment filename (for the reply
  // bullet); `imageKey` is the R2 key of the stored poster when the source was
  // an image (used to set the created event's hero image). Treated like a
  // `body` source for extraction (submitFreeTextExtract over `text`).
  | { kind: "attachment"; text: string; name: string; imageKey?: string };

// OPE-626 — `& EmailGateEnv` gives the auto-reply gate a declared home here.
// The workflow is the highest-volume `reply:*` sender and, until this ticket,
// the flag governing it existed in neither this type nor mcp-server's own Env.
type Env = EmailGateEnv & {
  DB: D1Database;
  /** Cloudflare Email Service outbound binding. Replaces the prior
   *  EMAIL_JOBS queue hop for 1:1 auto-replies — Workflow steps already
   *  give the durability the queue intermediate was providing. */
  EMAIL?: SendEmail;
  MAIN_APP_URL: string;
  INTERNAL_API_KEY: string;
  /** OPE-68 — Workers AI binding. Used for env.AI.toMarkdown to OCR stored
   *  poster/PDF attachments into markdown text. Optional so tests / non-AI
   *  envs can omit it (OCR then contributes no attachment sources). */
  AI?: Ai;
  /** OPE-68 — shared vendor-assets R2 bucket. The email() entrypoint stored
   *  the attachment bytes here at receive-time; the OCR step reads them back.
   *  Optional so tests / non-R2 envs can omit it. */
  VENDOR_ASSETS?: R2Bucket;
  /**
   * OPE-357 — STOP-gate on asking an UNROUTED (unplaceable) sender which project
   * they meant.
   *
   * ⚠️ Load-bearing, and NOT redundant with EMAIL_REPLY_ENABLED. That flag is
   * enforced by the EMAIL_JOBS queue consumer on `reply:*` sources; this workflow
   * sends through `env.EMAIL` DIRECTLY and never touches that consumer, so it is
   * not covered by it. While this is not "true" the mail is still stored, queued
   * and forwarded to admin — only the outbound question is withheld.
   */
  UNROUTED_ASK_ENABLED?: string;
  /** OPE-1018 — the operator notice for a reply owed a human. Same Worker, same
   *  bindings as the canaries; optional so tests / unconfigured envs can omit it
   *  (the step then logs instead of sending). */
  EMAIL_JOBS?: Queue;
  ALERT_EMAIL_TECHNICAL?: string;
};

const SOURCE = "mcp:workflow:inbound-email";
const DEFAULT_FROM = "Meet Me at the Fair <notify@meetmeatthefair.com>";
// OPE-68 — minimum OCR markdown length (after trim) for an attachment to be
// worth treating as an extraction source. Below this it's almost certainly
// noise (a logo, a blank scan) rather than a flyer with event details.
const MIN_OCR_CHARS = 20;

// OPE-840 — cap on the roster name list stored in a citation `value`. The full
// list also lives in the `secondary-page-crawl` step record, so truncating here
// loses nothing; it keeps one TEXT column from growing without bound on a site
// that lists several hundred exhibitors.
const ROSTER_CITATION_MAX_CHARS = 2000;

// OPE-189 — how many times to attempt `toMarkdown` per attachment before giving
// up. The image→markdown vision model times out on the FIRST (cold-start) call
// and reads the poster fine on a warm retry, so a single transient miss must not
// strand the OCR. Non-transient errors fail fast (see isTransientAiError).
const MAX_OCR_ATTEMPTS = 3;

// OPE-1316 Ask 2 — a step that WAITS on /api/admin/import-url/extract must
// outlast the route's unattended AI limit (UNATTENDED_AI_EXTRACT_TIMEOUT_MS,
// 90 s, in src/lib/url-import/ai-extractor.ts) plus the page fetch and the
// round trip. At 30 s the step killed every slow-but-successful extraction the
// route had just been allowed to finish.
const EXTRACT_STEP_TIMEOUT = "120 seconds" as const;

// OPE-1057 rework — the B2 free-text extraction: one attempt, plus one more
// only when the first was a Workers AI timeout. Step names must be
// deterministic across replays, so each attempt has its own fixed label.
const FREE_TEXT_EXTRACT_STEP_LABELS = [
  "submit/free-text-extract",
  "submit/free-text-extract-retry",
] as const;

// `classifyExtractFailure` (the K7.4 extract_fail_reason buckets) lives in
// ./pipeline-error.ts with the step-boundary token reader it depends on (OPE-1316).

/**
 * OPE-1253 — the text a fan-out candidate's fields were read from. A URL
 * candidate has its fetched page; an attachment or body candidate has the
 * text it was extracted from. The OCR text was missing before: a poster's
 * date was grounded against the email body only, so it was usually dropped
 * as "unsupported" — and a dateless row is now refused, not written.
 */
function candidateSourceTexts(
  cand: { snapshot?: { text: string }; source: SubmitSource },
  emailBody: string | null | undefined
): string[] {
  const own = cand.snapshot?.text ?? (cand.source.kind === "url" ? "" : (cand.source.text ?? ""));
  return [own, emailBody ?? ""];
}

/** OPE-1253 — one reason for a set of refusals; a missing date is the floor that matters most. */
function refusedReason(refused: Array<{ reason: EmailCandidateRefusal }>): string {
  if (refused.some((r) => r.reason === "no-date")) return "no-date";
  // OPE-1332 — one year-less day expression split into two candidates.
  if (refused.some((r) => r.reason === "over-split-year")) return "over-split-year";
  return "non-event-name";
}

/** Dispatch table for non-submit, non-new_event intents. The submit
 *  pipeline (and its classifier alias `new_event`) is orchestrated
 *  directly in run() because its three external calls each need to
 *  be a separate checkpointed step.
 *
 *  Classifier-only intents (source_suggestion, claim_request,
 *  vendor_inquiry, spam, unclear, multi) are NOT in this table —
 *  toWorkflowIntent() in email-intents.ts collapses them to the
 *  legacy 6-value union the existing handlers know how to handle.
 *  source_suggestion and spam DO get their own dedicated handlers
 *  because their semantics differ enough from correction/unknown
 *  that mapping would lose information. */
const HANDLERS: Record<Exclude<EmailIntent, "submit" | "new_event">, HandlerFn> = {
  correction: handleCorrection,
  support: handleSupport,
  press: handlePress,
  unsubscribe: handleUnsubscribe,
  unknown: handleUnknown,
  // Classifier-introduced intents with dedicated handlers:
  source_suggestion: handleSourceSuggestion,
  spam: handleSpam,
  // Classifier-introduced intents that route through legacy handlers:
  claim_request: handleCorrection, // record in admin_actions; admin reviews
  promoter_onboarding: handlePromoterOnboarding,
  vendor_inquiry: handleSupport, // manual response via support template
  // OPE-1248 — a reader's question about one event. The support handler opens
  // the same-day obligation and sends the ruled `support-ack`; it is NOT in
  // `needsAdminDecision`, so it never parks in the 7-day waitForEvent.
  event_question: handleSupport,
  unclear: handleUnknown, // catch-all admin triage
  multi: handleUnknown, // parent row of a multi-intent split; children carry the real intent
  // UR1 Phase 1 (2026-06-04) — report@ / feedback@ → problem_reports table
  problem_report: handleProblemReport,
  // OPE-202 — photos@ intake lane (receive + auth/trust gate + ack; no writes).
  photo_intake: handlePhotoIntake,
  // OPE-317 — subscribe@ is fully handled at the email-handler entrypoint
  // (the sender already has their confirmation email by the time the
  // workflow runs), so there is nothing left to do and nothing to reply.
  // Declared explicitly rather than mapped to handleUnknown, which would
  // send the sender a "we couldn't understand this" reply after they had
  // just successfully signed up.
  newsletter_subscribe: handleNoop,
  // OPE-328 — gemba@: queue the observation for an agent to post; no reply.
  gemba_observation: handleGemba,
  // OPE-1265 — lists@: record + attribute + hold; never replies.
  list_subscription: handleListSubscription,
};

/** Map an error message thrown by a submit-leg or handler to a user-
 *  visible reply kind. Submit-specific kinds for submit-intent errors,
 *  null for everything else (admin already saw the forwarded message).
 *  `new_event` is the classifier's alias for `submit` and gets the same
 *  treatment. */
function errorToReplyKind(intent: EmailIntent, errMsg: string): ReplyKind | null {
  if (intent === "submit" || intent === "new_event") {
    if (pipelineErrorMessage(errMsg).startsWith("submit-")) return "submit-failed";
    return "extract-failed";
  }
  return null;
}

/** Map an admin decision to a tailored reply kind. Decision shape is
 *  sent from the admin UI via `instance.sendEvent({type:"admin-decision",
 *  payload})`. Null decision = waitForEvent timed out; fall back to the
 *  generic ack so the sender doesn't go forever without acknowledgement.
 *  claim_request rides on the correction reply set — same outcomes
 *  (applied/rejected/needs-more-info) and same downstream UX. */
function decisionToReplyKind(intent: EmailIntent, decision: AdminDecision | null): ReplyKind {
  const correctionLike = intent === "correction" || intent === "claim_request";
  if (decision === null) {
    // OPE-1134 — a claim_request's timeout ack is the claim ack, not "we've
    // recorded your correction request".
    if (intent === "claim_request") return "claim-request-ack";
    return correctionLike ? "correction-ack" : "press-ack";
  }
  if (correctionLike) {
    switch (decision.action) {
      case "applied":
        return "correction-applied";
      case "rejected":
        return "correction-rejected";
      case "needs-more-info":
        return "correction-needs-info";
      default:
        return "correction-ack";
    }
  }
  switch (decision.action) {
    case "applied":
      return "press-handled";
    case "needs-more-info":
      return "press-needs-info";
    default:
      return "press-ack";
  }
}

/** Shape of the payload sent via instance.sendEvent for correction/press
 *  intents. The MCP endpoint at /api/admin/inbound-emails/:id/decide
 *  produces this; the admin UI's action buttons drive it. */
export interface AdminDecision {
  // OPE-1251 — `dismissed`: an operator ended a parked row that should never
  // have waited (a mis-split demux child). Sends NOTHING; marks it dismissed.
  action: "applied" | "rejected" | "needs-more-info" | "dismissed";
  note?: string;
}

/**
 * OPE-1251 — what the workflow does once the admin-decision wait ends.
 *   timeout   → nothing (OPE-766: the arrival ack already went out)
 *   dismissed → nothing, and the row is marked `dismissed`
 *   reply     → the decision's tailored reply
 * Pulled out so "a dismissal never sends" is a tested guard, not a comment.
 */
export function decisionDisposition(
  decision: AdminDecision | null
): "timeout" | "dismissed" | "reply" {
  if (decision === null) return "timeout";
  if (decision.action === "dismissed") return "dismissed";
  return "reply";
}

export class InboundEmailWorkflow extends WorkflowEntrypoint<Env, InboundEmailParams> {
  async run(event: WorkflowEvent<InboundEmailParams>, step: WorkflowStep) {
    const { messageRowId } = event.payload;
    // OPE-202 — sender trust + email-auth verdict, threaded to the handler via
    // HandlerCtx. Default "unknown" for any instance created before these
    // params existed (backward-compat).
    const emailAuth: EmailAuthVerdict = event.payload.emailAuth ?? "unknown";
    // OPE-1987 (audit MAIL2) — `trusted` counts only with an aligned DMARC
    // pass. The email handler already passes the effective tier; applying it
    // again here covers any instance whose params carried the raw tier, so the
    // UNROUTED hold ceiling, newsletter lane and trusted no-URL reply cannot
    // honour an unauthenticated From.
    const senderTrust: SenderTrustTier = effectiveSenderTrust(
      event.payload.senderTrust ?? "unknown",
      emailAuth
    );
    const sessionId = event.instanceId;

    // ───── OPE-1615: classifier retries, ahead of everything ─────────
    // The entrypoint's classifier errored, so nothing is decided yet. Re-classify
    // on CLASSIFY_RETRY_DELAYS_SEC (+2 / +10 / +30 min) BEFORE mark-processing
    // and before any lane, reply, obligation or event: a send can only happen
    // after this loop ends, inside this one instance, so a retry cannot cause a
    // second one. The row reads `classifying` / `classify-retry:<n>` meanwhile.
    const classifierRetry = event.payload.classifyRetry
      ? await this.resolveClassifierRetry(
          step,
          messageRowId,
          sessionId,
          event.payload.classifyRetry
        )
      : null;
    const intent: EmailIntent =
      classifierRetry?.outcome === "recovered" ? classifierRetry.intent : event.payload.intent;

    // ───── Step 1: mark-processing ──────────────────────────────────
    // Cosmetic status update + workflow_instance_id back-link. The
    // submitter getting an auto-reply matters more than the admin UI
    // showing 'processing' vs 'received', so this step is fail-soft:
    // its UPDATE is wrapped in try/catch and logs a warning instead of
    // throwing. Without this guard a transient D1 hiccup on this
    // non-essential write kills the whole workflow and the submitter
    // gets no response — the actual incident on 2026-05-19 (workflow
    // da76901e-4fb7-4752-b0be-2bc76ae97893, inbound row c6992b79)
    // that drove this change. Bumped retries 1 → 3 with exponential
    // backoff and timeout 5s → 10s for additional resilience under
    // longer D1 hiccups before falling through to soft-failure.
    await step.do(
      "mark-processing",
      {
        retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
        timeout: "10 seconds",
      },
      async () => {
        try {
          const db = getDb(this.env.DB);
          await db
            .update(inboundEmails)
            .set({ status: "processing", workflowInstanceId: sessionId })
            .where(eq(inboundEmails.id, messageRowId));
        } catch (err) {
          await logError(this.env.DB, {
            level: "warn",
            source: SOURCE,
            message: "mark-processing UPDATE failed; continuing workflow",
            sessionId,
            context: {
              messageRowId,
              error: err instanceof Error ? err.message : String(err),
            },
          }).catch(() => {});
        }
      }
    );

    // ───── OPE-1625 piece 3: the `[TEST]` email route ─────────────────
    // `[TEST]` at the start of the subject on mail to submit@: read it the way
    // a real submission is read, answer with the dry-run report, and write
    // nothing else. It branches HERE, before dispatch, so none of the steps
    // that write for a real submission (events, citations, contact capture,
    // obligations, outreach links) runs. Spam and the solicitation screen land
    // on the `spam` intent and never reach this branch (acceptance 5).
    const isTest = await step.do(
      "test-submission/detect",
      { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
      async () => {
        const [r] = await getDb(this.env.DB)
          .select({ subject: inboundEmails.subject, toAddress: inboundEmails.toAddress })
          .from(inboundEmails)
          .where(eq(inboundEmails.id, messageRowId))
          .limit(1);
        return !!r && takesTestRoute({ intent, subject: r.subject, toAddress: r.toAddress });
      }
    );
    if (isTest) {
      const t = await this.runTestSubmission(step, messageRowId, sessionId);
      return {
        messageRowId,
        intent,
        finalStatus: "replied" as const,
        replyKind: t.sent ? "test-report" : null,
        error: null,
      };
    }

    // ───── Step 2: dispatch (per-intent) ────────────────────────────
    let result: HandlerResult;
    // OPE-1609 — why this row's reply was withheld, for the ledger row below.
    let replySuppressedReason: string | null = null;
    let caughtError: string | null = null;

    // OPE-174 — record which pipeline the classified row was dispatched to.
    // Previously `routed_to_workflow` was NEVER written (0/126 rows in prod), so
    // its NULL couldn't be read as "routing didn't happen." Derive it up front
    // from the resolved intent so mark-done can persist it on every path
    // (including a caught dispatch error, where the intended route is still known).
    let routedToWorkflow =
      intent === "submit" || intent === "new_event" ? "submit-pipeline" : `handler:${intent}`;

    // ───── OPE-407: content-free short-circuit, ahead of every intent ─────
    //
    // A message with no attachment, no body and no subject has nothing for any
    // handler to work with, and each lane was failing it in its own polite way:
    // submit@ answered `no-url` ("send us a link"), photos@ answered "we
    // received 0 photos". Both are true and neither tells the sender the thing
    // that matters — that the email left their device carrying nothing, so the
    // photos are still on the phone and can be re-sent right now.
    //
    // It sits BEFORE dispatch rather than inside the two handlers because the
    // fact is about the message, not the intent: any future lane inherits it,
    // and there is no second place to keep in sync.
    const contentFree = await step.do(
      "empty-message/detect",
      { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
      async () => {
        const db = getDb(this.env.DB);
        const rows = await db
          .select({
            fromAddress: inboundEmails.fromAddress,
            subject: inboundEmails.subject,
            bodyTextExcerpt: inboundEmails.bodyTextExcerpt,
            attachmentCount: inboundEmails.attachmentCount,
            receivedAt: inboundEmails.receivedAt,
            rawSize: inboundEmails.rawSize,
          })
          .from(inboundEmails)
          .where(eq(inboundEmails.id, messageRowId))
          .limit(1);
        const row = rows[0];
        if (
          !row ||
          !isContentFreeEmail({
            bodyText: row.bodyTextExcerpt,
            subject: row.subject,
            attachmentCount: row.attachmentCount,
            rawSize: row.rawSize,
          })
        ) {
          return null;
        }
        const { isLeader } = await assessContentFreeBurst(db, {
          id: messageRowId,
          fromAddress: row.fromAddress,
          receivedAt: row.receivedAt,
        });
        // Milliseconds, not a Date: a step's return value crosses the
        // Serializable<T> boundary.
        return { isLeader, fromAddress: row.fromAddress, receivedAtMs: row.receivedAt.getTime() };
      }
    );

    // ───── OPE-330 (Demux D-4): ledger the route→lane crossing ─────
    //
    // `route_to_lane` was the one crossing type in the enum with NO WRITER.
    // Live data on 2026-08-28: email_to_ticket 76, email_to_hold 18,
    // review_to_rework 13, hold_to_resolve 0 (writer exists, never fired),
    // route_to_lane 0 — because nothing recorded it.
    //
    // That is the FIRST hop of every inbound email, so "what happened to this
    // email?" was missing its opening line: the ledger could say an email
    // became a ticket, but not which lane decided so, and an email routed to
    // the wrong project left no trace of the decision at all.
    //
    // A step of its own, deliberately: `recordCrossing` mints a fresh UUID per
    // call and is not idempotent, and workflow steps memoize on success — so
    // putting it inside the hold step below would re-write the row every time
    // that step retried for an unrelated reason.
    //
    // UNROUTED is recorded too. It is a real routing outcome, and the case
    // where knowing what we decided matters most.
    await step.do(
      "crossing/route-to-lane",
      { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
      async () => {
        const db = getDb(this.env.DB);
        const [row] = await db
          .select({
            fromAddress: inboundEmails.fromAddress,
            toAddress: inboundEmails.toAddress,
            subject: inboundEmails.subject,
          })
          .from(inboundEmails)
          .where(eq(inboundEmails.id, messageRowId))
          .limit(1);
        if (!row) return null;
        const routed = routeToProject({
          toAddress: row.toAddress ?? "",
          fromAddress: row.fromAddress,
          subject: row.subject ?? "",
        });
        await recordCrossing(db, {
          sourceRef: ref.inboundEmail(messageRowId),
          destinationRef: `lane:${routed.project}`,
          crossingType: "route_to_lane",
          actor: "system",
          notes: routed.reason ?? null,
        });
        return null;
      }
    );

    // ───── OPE-357 (Demux D-1b): hold-and-ask on the UNROUTED path ─────
    //
    // OPE-327 shipped the DECISION (per-sender ceiling + 14-day expiry) and
    // wired it to nothing — `decideUnroutedHold` had full test coverage and
    // zero production callers. This is the wiring.
    //
    // The rule it enforces, from OPE-327: when we cannot place an email, the
    // answer must be a QUESTION, never a terminal "we could not understand your
    // message". OPE-315 and OPE-325 each fixed that one lane at a time; doing it
    // at the router makes the dead end structurally unavailable.
    //
    // `routeToProject` is recomputed here rather than threaded down from the
    // entrypoint: it is pure over (to, from, subject), all three of which are on
    // the row, so recomputing costs nothing and avoids carrying handler state
    // through a durable workflow boundary where it would need serializing.
    const unrouted = await step.do(
      "unrouted/decide-hold",
      { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
      async () => {
        const db = getDb(this.env.DB);
        const rows = await db
          .select({
            fromAddress: inboundEmails.fromAddress,
            toAddress: inboundEmails.toAddress,
            subject: inboundEmails.subject,
          })
          .from(inboundEmails)
          .where(eq(inboundEmails.id, messageRowId))
          .limit(1);
        const row = rows[0];
        if (!row) return null;
        const projectRouting = routeToProject({
          toAddress: row.toAddress ?? "",
          fromAddress: row.fromAddress,
          subject: row.subject ?? "",
        });
        if (projectRouting.project !== "UNROUTED") return null;

        // Open holds = rows we already asked about, still inside the expiry
        // window. Expired ones are excluded HERE, in the query, exactly as
        // unrouted-hold.ts requires — counting them would silence a sender who
        // was noisy a month ago, forever.
        const cutoff = holdExpiryCutoff(new Date());
        const [held] = await db
          .select({ n: sql<number>`count(*)` })
          .from(inboundEmails)
          .where(
            and(
              eq(inboundEmails.fromAddress, row.fromAddress),
              eq(inboundEmails.replyKind, UNROUTED_HOLD_REPLY_KIND),
              gte(inboundEmails.receivedAt, cutoff)
            )
          );
        const openHoldCount = Number(held?.n ?? 0);
        // A BLOCKED sender is never asked anything. The hold module has no tier
        // for them — its three tiers are about how much benefit of the doubt to
        // give, and "none" is not on that scale. Mapping them onto `unknown`
        // would mail someone we have explicitly decided not to correspond with.
        if (senderTrust === "blocked") {
          await logError(this.env.DB, {
            level: "info",
            source: "mcp:unrouted-hold",
            message: "UNROUTED hold decision: blocked-sender (no question sent)",
            sessionId,
            context: { messageRowId, from: row.fromAddress },
          });
          return { ask: false, suppression: "blocked-sender" as const };
        }
        // `watchlist` maps to the UNKNOWN ceiling (2), never the trusted one
        // (10) — the cautious direction. Defaulting the other way would hand the
        // largest allowance to the senders we trust least.
        const holdTrust = senderTrust === "trusted" ? "trusted" : "unknown";
        const decision = decideUnroutedHold({ senderTrust: holdTrust, openHoldCount });
        const flagOn = this.env.UNROUTED_ASK_ENABLED === "true";
        const suppression: HoldSuppressionReason | null =
          decision.action === "suppress" ? "rate-limit" : flagOn ? null : "flag-off";

        await logError(this.env.DB, {
          level: "info",
          source: "mcp:unrouted-hold",
          message: `UNROUTED hold decision: ${suppression ?? "ask"}`,
          sessionId,
          context: {
            messageRowId,
            from: row.fromAddress,
            senderTrust,
            openHoldCount,
            limit: decision.limit,
            reason: decision.reason,
            suppression,
          },
        });
        return { ask: suppression === null, suppression };
      }
    );

    // ───── OPE-985: the ask-about-event mailto sent with no question ─────
    //
    // Before dispatch, beside the content-free check and for the same reason:
    // the fact is about the MESSAGE, not the intent. The subject alone classifies
    // (Nancy Lasson's classified `correction` at 0.9), so every lane would
    // otherwise send its standard acknowledgement for a question we do not have.
    // Nothing is sent. The row is flagged for review so a person writes back,
    // and `extract_fail_reason` says why it carried nothing to act on.
    const blankQuestion = await step.do(
      "blank-question/detect",
      { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
      async () => {
        const db = getDb(this.env.DB);
        const [row] = await db
          .select()
          .from(inboundEmails)
          .where(eq(inboundEmails.id, messageRowId))
          .limit(1);
        if (
          !row ||
          (row.attachmentCount ?? 0) > 0 ||
          !isBlankAskAboutEventBody(row.bodyText ?? row.bodyTextExcerpt)
        ) {
          return null;
        }
        await db
          .update(inboundEmails)
          .set({ flaggedForReview: 1, extractFailReason: "blank-question" })
          .where(eq(inboundEmails.id, messageRowId));
        // OPE-985 B condition 2 (John, 2026-09-20) — the prompt is an
        // invitation to resend, not an answer, so something must still chase
        // this reader. `forceOwed`: the classifier's guess (0.9 `correction` on
        // one specimen) must not decide whether anyone is owed, because the
        // message it read was our own template.
        const obligationRef = await openObligationIfOwed(
          this.env,
          db,
          row,
          "mcp:inbound-blank-question",
          { forceOwed: true }
        );
        await logError(this.env.DB, {
          level: "warn",
          source: "mcp:inbound-blank-question",
          message: obligationRef
            ? "ask-about-event mailto arrived with no question — sending the resend prompt"
            : "ask-about-event mailto arrived with no question — prompt sent, NO obligation opened",
          sessionId,
          context: { messageRowId, intent, obligationRef },
        });
        return { obligationRef };
      }
    );

    // OPE-1340 (John, 2026-12-22) — a reply to a CLAIM INVITE is an answer to
    // our question ("Reply with the show names and dates and we'll add them to
    // your page"), so it must reach a person, not the submit pipeline: read as
    // a submission, "I'll be at the Fryeburg Fair in October" would become a
    // PENDING event, and the shows a vendor names belong in the self-reported
    // store, never in CONFIRMED event_vendors. Matched by the reply's own
    // In-Reply-To/References against the invite's provider Message-ID (a claim
    // invite is a cold send with no inbound row, so the thread join cannot see
    // it). Fails OPEN to "not a claim-invite reply" — today's path.
    let claimInviteReply = false;
    try {
      claimInviteReply = await step.do(
        "claim-invite-reply/detect",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () => {
          const db = getDb(this.env.DB);
          const [row] = await db
            .select({
              inReplyTo: inboundEmails.inReplyTo,
              emailReferences: inboundEmails.emailReferences,
              receivedAt: inboundEmails.receivedAt,
            })
            .from(inboundEmails)
            .where(eq(inboundEmails.id, messageRowId))
            .limit(1);
          if (!row?.receivedAt) return false;
          const hit = await findAnsweredColdSend(db, {
            inReplyTo: row.inReplyTo,
            emailReferences: row.emailReferences,
            receivedAt: row.receivedAt,
          });
          return hit?.source === "email:claim-invite";
        }
      );
    } catch (err) {
      await logError(this.env.DB, {
        source: SOURCE,
        message:
          "claim-invite-reply/detect failed; treating as not a claim-invite reply (OPE-1340)",
        sessionId,
        error: err,
        context: { messageRowId },
      });
    }

    // OPE-1264 / OPE-1286 — recognise a promoter newsletter and record whose it
    // is. Runs for EVERY email (cheap: string markers + one promoter read only
    // when it IS a newsletter) and records its step every time, which is the
    // heartbeat's evidence. It runs BEFORE dispatch since OPE-1286, because its
    // verdict now decides whether the submit pipeline runs at all: a newsletter
    // the lane owns (`newsletterLaneOwns`) is itemized and its unmatched items
    // become PENDING candidates, instead of being read as one event submission.
    // Fails OPEN to "not a newsletter": ahead of dispatch, an unguarded failure
    // here would stop every email before the submit pipeline, which is the
    // path it took before this step existed.
    let newsletter: Awaited<ReturnType<typeof classifyAndRecordNewsletter>> = {
      isNewsletter: false,
      basis: null,
      promoterId: null,
    };
    try {
      newsletter = await step.do(
        "newsletter/classify",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () => classifyAndRecordNewsletter(getDb(this.env.DB), messageRowId, sessionId)
      );
    } catch (err) {
      await logError(this.env.DB, {
        source: SOURCE,
        message: "newsletter/classify failed; treating as not a newsletter (OPE-1286)",
        sessionId,
        error: err,
        context: { messageRowId },
      });
    }
    const newsletterLane = newsletterLaneOwns(newsletter, senderTrust);

    if (classifierRetry?.outcome === "exhausted") {
      // OPE-1615 item 4 — every retry failed. No lane decides this message:
      // the solicitation screen ran on its own, and either nothing is sent
      // (screened out) or the neutral support-ack wording goes out with an
      // obligation, so a person picks it up.
      if (classifierRetry.screenedOut) {
        routedToWorkflow = "short-circuit:screened-after-classifier-failure";
        result = { replyKind: null, status: "forwarded" };
      } else {
        routedToWorkflow = "short-circuit:ack-after-classifier-failure";
        result = {
          replyKind: ACK_AFTER_CLASSIFIER_FAILURE,
          status: "replied",
          skipAdminDecision: true,
          crossingDestinationRef: classifierRetry.obligationRef ?? undefined,
        };
      }
    } else if (blankQuestion) {
      routedToWorkflow = "short-circuit:blank-question";
      // OPE-985 Ask B (ruled 2026-09-20). Two conditions ride here:
      //  1. NOT `replied`. The row owes the reader a person until they resend
      //     or someone writes; `awaiting_human` says that and stays filterable.
      //     `flagged_for_review` is never cleared — mark-done only ever sets it.
      //  2. an obligation was opened above, so something chases the row; the
      //     flag alone did not, which is what changed John's mind on B.
      result = {
        replyKind: "blank-question",
        status: OWED_HUMAN_STATUS,
        skipAdminDecision: true,
        extractFailReason: "blank-question",
        crossingDestinationRef: blankQuestion.obligationRef ?? undefined,
      };
    } else if (claimInviteReply) {
      // OPE-1340 — no dispatch, no automated reply: the person answered John's
      // invite, so John answers. `thread/owed-human` (below) resolves this row
      // as owed via the same Message-ID match and sends the operator notice.
      routedToWorkflow = "short-circuit:claim-invite-reply";
      result = { replyKind: null, status: OWED_HUMAN_STATUS, skipAdminDecision: true };
    } else if (unrouted?.ask) {
      // The row carrying this reply_kind IS the open hold — it is what the
      // ceiling counts next time this sender writes.
      routedToWorkflow = "short-circuit:unrouted-hold-ask";
      result = { replyKind: UNROUTED_HOLD_REPLY_KIND, status: "replied" };
    } else if (contentFree) {
      routedToWorkflow = "short-circuit:empty-message";
      if (contentFree.isLeader) {
        // Wait out the burst before speaking for it. The alternative — reply
        // immediately — means telling the sender "one email arrived empty"
        // while five more are still in flight.
        await step.sleep("empty-message/debounce", `${BURST_DEBOUNCE_SECONDS} seconds`);
        const emptyCount = await step.do(
          "empty-message/count",
          { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
          async () =>
            countContentFreeBurst(getDb(this.env.DB), {
              fromAddress: contentFree.fromAddress,
              receivedAt: new Date(contentFree.receivedAtMs),
            })
        );
        result = { replyKind: "empty-message", replyParams: { emptyCount }, status: "replied" };
      } else {
        // A follower: classified and countable, but silent. `status='replied'`
        // is deliberate — the BURST was replied to, and the number of mails we
        // actually sent is answerable from email_send_ledger, which is the
        // source of truth for sends. Inventing a terminal status here would
        // widen an enum read across the inbound sweeps for a cosmetic gain.
        result = { replyKind: "empty-message", status: "replied", suppressReply: true };
        replySuppressedReason = "empty-message-burst-follower";
      }
    } else if (newsletterLane && (intent === "submit" || intent === "new_event")) {
      // OPE-1286 — the switch-over. The submit pipeline reads one event out of
      // a newsletter (or none, and answers `no-url`); the lane below itemizes
      // every dated mention instead. No reply here: the lane's own reply
      // (OPE-1264 scope 6) is planned after the lane finishes, below.
      routedToWorkflow = "newsletter-lane";
      result = { replyKind: null, status: "replied" };
    } else {
      try {
        if (intent === "submit" || intent === "new_event") {
          result = await this.runSubmitPipeline(step, messageRowId, sessionId, senderTrust);
        } else {
          result = await step.do(
            "dispatch",
            {
              retries: { limit: 2, delay: "10 seconds", backoff: "constant" },
              // OPE-1262 — photo_intake gets room for its bounded OCR call
              // (POSTER_CLASSIFY_BUDGET_MS = 60s, observed 26–54s). At 30s the
              // step timed out mid-OCR, and the retry re-ran it from scratch.
              timeout: intent === "photo_intake" ? "120 seconds" : "30 seconds",
            },
            async (stepCtx) => {
              // OPE-1262 — a retry re-runs the whole handler, including any slow
              // optional call inside it, and nothing recorded that it happened:
              // three OCR calls for one photo were only reconstructable from
              // timestamps. Name every repeat, so "more than one call" always
              // comes with its reason.
              const attempt = stepCtx?.attempt ?? 1;
              if (attempt > 1) {
                await logError(this.env.DB, {
                  level: "warn",
                  source: SOURCE,
                  message: `dispatch retry: attempt ${attempt} for intent=${intent} re-runs the handler`,
                  sessionId,
                  context: { messageRowId, intent, attempt },
                });
              }
              const db = getDb(this.env.DB);
              const rows = await db
                .select()
                .from(inboundEmails)
                .where(eq(inboundEmails.id, messageRowId))
                .limit(1);
              if (rows.length === 0) {
                throw new NonRetryableError(`inbound_emails row not found: ${messageRowId}`);
              }
              // intent is narrowed away from submit | new_event here, so
              // HANDLERS key lookup is safe.
              return await HANDLERS[intent as Exclude<EmailIntent, "submit" | "new_event">](
                this.env,
                { sessionId, senderTrust, emailAuth },
                rows[0]
              );
            }
          );
        }
      } catch (err) {
        caughtError = err instanceof Error ? err.message : String(err);
        result = {
          replyKind: errorToReplyKind(intent, caughtError),
          status: "replied",
        };
        await logError(this.env.DB, {
          source: SOURCE,
          message: `dispatch failed for intent=${intent}`,
          sessionId,
          context: { messageRowId, intent, error: caughtError },
        });
        // OPE-1262 — a photo we hold must still be answered, and must stay
        // recoverable. The hold notice does both: the sender learns how to name
        // the fair, and `reply_kind='photo-intake-unresolved'` makes the row a
        // held parent for the reply→resolve path. Its own step, so a replay
        // returns the cached params rather than re-reading the row.
        if (intent === "photo_intake") {
          try {
            const fallback = await step.do(
              "dispatch-failed/photo-hold",
              {
                retries: { limit: 2, delay: "5 seconds", backoff: "constant" },
                timeout: "10 seconds",
              },
              async () => {
                const [row] = await getDb(this.env.DB)
                  .select()
                  .from(inboundEmails)
                  .where(eq(inboundEmails.id, messageRowId))
                  .limit(1);
                return row ? photoIntakeFailureReply(row) : null;
              }
            );
            if (fallback) result = { ...fallback, status: "replied" };
          } catch (fallbackErr) {
            // Degrades to the old behaviour (no reply) — logged, never thrown.
            await logError(this.env.DB, {
              source: SOURCE,
              message: "photo dispatch failed and the hold-notice fallback failed too",
              error: fallbackErr,
              sessionId,
              context: { messageRowId, intent },
            });
          }
        }
      }

      // OPE-832 — defect-candidate detection.
      //
      // Placed at the DISPATCH SITE rather than inside `support.ts`, and
      // outside the dispatch try/catch. Two reasons, both load-bearing:
      //
      //  * Coverage. `support` and `vendor_inquiry` share handleSupport, while
      //    `unclear`/`unknown`/`multi` share handleUnknown. Wiring this into
      //    the support handler would have covered two of five intents and
      //    looked complete — the one-of-two-parallel-paths defect. Here it is
      //    keyed on the ACT (an email was dispatched), so a NEW intent added
      //    later is covered by construction rather than by remembering.
      //
      //  * Failsoft. It runs even when dispatch threw: a customer whose email
      //    broke the handler is exactly the one most likely to be describing a
      //    defect. Its own failure can never affect the reply — the sender has
      //    already been handled by this point.
      //
      // The step record is written on EVERY outcome, not just creation. A
      // detector that only logs its hits is silent when it stops running, and
      // "no candidates" then reads identically to "not executing" — the OPE-540
      // lesson, and the signal the heartbeat probe depends on.
      await step
        .do(
          "defect-candidate",
          { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
          async () => {
            const db = getDb(this.env.DB);
            const [row] = await db
              .select()
              .from(inboundEmails)
              .where(eq(inboundEmails.id, messageRowId))
              .limit(1);
            if (!row) return { status: "row-missing" as const };
            const outcome = await recordDefectCandidate(db, {
              inboundEmailId: messageRowId,
              intent,
              subject: row.subject ?? null,
              // body_text is the full text; the excerpt is the fallback for
              // rows where only the preview survived.
              bodyText: row.bodyText ?? row.bodyTextExcerpt ?? null,
              fromAddress: row.fromAddress ?? null,
            });
            await recordWorkflowStep(db, {
              instanceId: sessionId,
              workflowName: "inbound-email",
              inboundEmailId: messageRowId,
              stepName: "defect-candidate",
              status: outcome.status === "created" ? "ok" : "skipped",
              detail: {
                intent,
                outcome: outcome.status,
                matched: outcome.status === "created" ? outcome.matched : [],
                report_id: outcome.status === "created" ? outcome.reportId : null,
              },
            }).catch(() => {
              // Observability write is cosmetic-failsoft, like every other one
              // here: losing the record must not cost the candidate.
            });
            return outcome;
          }
        )
        .catch(async (err) => {
          await logError(this.env.DB, {
            level: "warn",
            source: SOURCE,
            message: "defect-candidate detection failed; reply unaffected",
            sessionId,
            error: err,
          }).catch(() => {});
        });
    }

    // ───── Optional: human-in-the-loop pause (correction/press) ─────
    // Only runs when dispatch succeeded (no caughtError) — a failed
    // dispatch means we never recorded the admin_actions row, so there's
    // nothing for admin to decide on. The waitForEvent is durable; the
    // workflow hibernates here and resumes when sendEvent fires or the
    // 7-day timeout elapses, whichever comes first.
    // The waitForEvent admin-decision pause runs for intents that need
    // human review before the sender's final auto-reply. `claim_request`
    // (classifier-introduced) joins correction + press in this set
    // because it also benefits from admin tailoring (decisionToReplyKind
    // collapses it onto correction's decision shape).
    // OPE-254 — a handler may decline the pause. The correction handler does
    // when the reply named a fair and its held photos are already attached:
    // there is no judgement left to make, and the block below would overwrite
    // the handler's replyKind and resultingEventId with a generic ack.
    // OPE-1018 — is this someone answering a question a PERSON asked them?
    //
    // Resolved before the admin-decision gate because it changes that gate: a
    // reply to our own offer ("yes, please add us") has no decision to make, it
    // needs someone to act. Failure resolves to NOT owed — today's behaviour —
    // and is logged, so a broken lookup degrades to the status quo rather than
    // to a wrong status or a silent skip of the pause.
    let owedHuman: OwedHumanVerdict | null = null;
    try {
      owedHuman = await step.do(
        "thread/owed-human",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () => resolveOwedHuman(getDb(this.env.DB), messageRowId)
      );
    } catch (err) {
      await logError(this.env.DB, {
        source: SOURCE,
        message: "owed-human lookup failed; treating as not owed",
        sessionId,
        error: err,
        context: { messageRowId, intent },
      });
    }
    // OPE-1163 — a reply to our thread that only says thanks ends the
    // conversation: no ack, no "waiting on you" status, no operator notice, no
    // decision pause. The test abstains hard (see thread-ack-suppression.ts);
    // a failed read resolves to NOT closing, which is today's behaviour.
    let closedBySender = false;
    try {
      closedBySender = await step.do(
        "thread/closed-by-sender",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () => {
          const [r] = await getDb(this.env.DB)
            .select({
              bodyText: inboundEmails.bodyText,
              inReplyTo: inboundEmails.inReplyTo,
              emailReferences: inboundEmails.emailReferences,
            })
            .from(inboundEmails)
            .where(eq(inboundEmails.id, messageRowId))
            .limit(1);
          if (!r || !isReplyToOurThread(r.inReplyTo, r.emailReferences)) return false;
          return isConversationClosing(r.bodyText);
        }
      );
    } catch (err) {
      await logError(this.env.DB, {
        source: SOURCE,
        message: "closed-by-sender check failed; treating as not closing",
        sessionId,
        error: err,
        context: { messageRowId },
      });
    }
    const isOwedHuman = owedHuman?.owed === true && !closedBySender;

    const needsAdminDecision =
      (intent === "correction" || intent === "press" || intent === "claim_request") &&
      !result.skipAdminDecision &&
      !isOwedHuman &&
      !closedBySender;

    // ⚠️ OPE-766 — THE PAUSE NO LONGER RUNS HERE. It moved to AFTER send-reply.
    //
    // It used to sit between dispatch and the reply, and that ordering was the
    // whole defect: the handler had already chosen `correction-ack` /
    // `press-ack`, and this block overwrote it with the SAME kind seven days
    // later. Measured over the entire history of `email_send_ledger`: ten
    // automated acks on these three lanes, every one at a gap of 7.0001 days.
    // Not one prompt acknowledgement has ever been sent.
    //
    // The copy makes the point by itself — "our team will review it shortly"
    // and "a team member will follow up shortly" are written for a message
    // that arrives in minutes. Delivered a week after silence they read as an
    // insult. Sending them promptly is closer to what they always meant.
    //
    // John approved this directly, 2026-09-02: prompt ack on all three lanes,
    // keeping the 7-day decision window. See the block below `send-reply`.

    // ───── Step 3: send-reply (skipped if replyKind null) ───────────
    // Wrapped in try/catch so a send-reply failure (exhausted retries)
    // doesn't error the whole workflow before mark-done can record
    // status='failed'. Without this wrapper the workflow exits at the
    // throw and the row sits in status='processing' forever, outside
    // the stale-row sweep's selection criteria. Root-caused 2026-05-20
    // (the "Boxboro" stuck row): CF Email Sending rejected the custom
    // Message-ID header from commit 0121d6d, send-reply exhausted its
    // 3 retries, workflow errored without reaching mark-done. The
    // Message-ID is now CF-auto-generated (see below) but the wrapper
    // stays as defense-in-depth for any future env.EMAIL.send rejection.
    // OPE-407 — `suppressReply` is NOT the same as `replyKind: null`. A
    // suppressed row keeps its reply_kind (so it stays countable) and simply
    // isn't the message that speaks for its burst.
    // ───── OPE-720: one reply per RECEIVED MESSAGE, not per routed child ─────
    //
    // A multi-intent email is fanned out into one child row per intent, each
    // with its own workflow, and each child was sending its own acknowledgement.
    // Emma Welford got two `correction-ack`s for one message on 2026-08-17.
    //
    // The children are a routing artefact; the person sent one email. Exactly
    // one child — the highest-ranked intent in the family, see
    // FANOUT_REPLY_RANK — speaks for it, and its reply names the other topics.
    //
    // Placed AFTER dispatch on purpose: every child still runs its handler, so
    // the unsubscribe still flips the row and the claim is still recorded. Only
    // the outbound reply is coalesced. Losers keep their `reply_kind` (OPE-407's
    // burst-follower convention) so they stay countable.
    //
    // Returns null for a row with no parent, which is every ordinary inbound —
    // that path is byte-for-byte unchanged.
    const fanoutRole = await step.do(
      "fanout-reply/role",
      { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
      async () => {
        const db = getDb(this.env.DB);
        return resolveFanoutReplyRole(
          db,
          messageRowId,
          await readFanoutAckMentionMinConfidence(db)
        );
      }
    );
    if (fanoutRole && !fanoutRole.isLeader) {
      await logError(this.env.DB, {
        level: "info",
        source: SOURCE,
        message: `fan-out reply coalesced: another child of this message is answering`,
        sessionId,
        context: { messageRowId, replyKind: result.replyKind, intent },
      });
      result = { ...result, suppressReply: true };
      replySuppressedReason = "fan-out-coalesced";
    } else if (fanoutRole && fanoutRole.otherIntents.length > 0) {
      result = {
        ...result,
        replyParams: {
          ...(result.replyParams ?? {}),
          fanoutOtherIntents: fanoutRole.otherIntents,
        },
      };
    }

    // OPE-1330 — record a promoter contact when the sender IS a promoter's
    // contact_email, is replying to mail we sent that promoter, or writes from
    // that promoter's own website domain. Builds the record only: nothing
    // sends, blocks or routes on it, so a failure here is logged and never
    // touches the email's own handling. Records its step for every email (the
    // heartbeat's evidence). A promoter match that captured nothing for a
    // reason that is not by design is logged as a warning (the 10-14 shape).
    try {
      const capture = await step.do(
        "promoter-contacts/capture",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () => capturePromoterContacts(getDb(this.env.DB), messageRowId, sessionId)
      );
      if (captureNeedsWarning(capture)) {
        await logError(this.env.DB, {
          level: "warn",
          source: SOURCE,
          message: "promoter-contacts/capture: matched a promoter but captured no contact",
          sessionId,
          context: { messageRowId, outcome: capture.outcome, notCaptured: capture.notCaptured },
        });
      }
    } catch (err) {
      await logError(this.env.DB, {
        source: SOURCE,
        message: "promoter-contacts/capture failed; no contact recorded",
        sessionId,
        error: err,
        context: { messageRowId },
      });
    }

    // OPE-1509 — an organizer's answer to an outreach ask moves the ask to
    // `replied` here, without anyone calling link_promoter_reply. Same matcher
    // as the tool; never confirms, never writes an event, never sends. Its own
    // failure is logged and never touches the email's handling.
    try {
      await step.do(
        "promoter-outreach/link-reply",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () => {
          const r = await linkOutreachReplies(getDb(this.env.DB), {
            inboundEmailId: messageRowId,
            apply: true,
            actorUserId: null,
            via: "capture",
          });
          return {
            linked: r.linked,
            verdict: (r.results[0]?.verdict as string | undefined) ?? null,
          };
        }
      );
    } catch (err) {
      await logError(this.env.DB, {
        source: SOURCE,
        message: "promoter-outreach/link-reply failed; ask left as it was",
        sessionId,
        error: err,
        context: { messageRowId },
      });
    }

    // OPE-1264 — a newsletter never draws a single-event ack. Classified BEFORE
    // dispatch now (OPE-1286, see `newsletter/classify` above); for a newsletter
    // the lane does not own, the submit pipeline still ran, and this keeps its
    // `no-url` / `unfetchable-url` / `ok-*` from going out. Its own reply copy
    // is gated on John (OPE-1264 STOP), so until then: no reply rather than a
    // wrong one.
    if (newsletter.isNewsletter && result.replyKind !== null && !result.suppressReply) {
      await logError(this.env.DB, {
        level: "info",
        source: SOURCE,
        message: `reply suppressed: promoter newsletter (OPE-1264), was ${result.replyKind}`,
        sessionId,
        context: { messageRowId, replyKind: result.replyKind, basis: newsletter.basis },
      });
      result = { ...result, suppressReply: true };
      replySuppressedReason = "promoter-newsletter";
    }
    // OPE-1285 — itemize the newsletter and dispose of each dated item against
    // our events: corroborating citations, date discrepancies, and a recorded
    // list. Additive only (no event is edited or created), so it runs beside
    // the submit pipeline in shadow mode. Its own failure costs the itemizing,
    // never the email — the step records it and the workflow carries on.
    if (newsletter.isNewsletter) {
      let itemized: "ok" | "skipped" | "failed" = "failed";
      try {
        const itemize = await step.do(
          "newsletter/itemize",
          { retries: { limit: 1, delay: "10 seconds", backoff: "constant" }, timeout: "3 minutes" },
          async () => processNewsletter(getDb(this.env.DB), this.env, messageRowId, sessionId)
        );
        itemized = itemize.status;
      } catch (err) {
        await logError(this.env.DB, {
          source: SOURCE,
          message: "newsletter/itemize step failed (OPE-1285)",
          sessionId,
          error: err,
          context: { messageRowId },
        });
      }
      // OPE-1286 — once the lane owns the email, its unmatched items become
      // PENDING candidates. Its own step, after the item list is persisted, and
      // idempotent per item, so a retry never creates twice. A `skipped`
      // itemize (already itemized: a replay) still runs it, which is how a
      // replay of a partly-processed email finishes the job.
      // `laneDone` is the candidates step's own verdict, so an itemize that
      // skipped for want of a body or a model reads as NOT done, not as done.
      let laneDone = false;
      if (newsletterLane && itemized !== "failed") {
        try {
          const made = await step.do(
            "newsletter/candidates",
            {
              retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
              timeout: "5 minutes",
            },
            async () =>
              createNewsletterCandidates(getDb(this.env.DB), this.env, messageRowId, sessionId)
          );
          laneDone = made.status === "ok" && !made.counts.failed;
        } catch (err) {
          await logError(this.env.DB, {
            source: SOURCE,
            message: "newsletter/candidates step failed (OPE-1286)",
            sessionId,
            error: err,
            context: { messageRowId },
          });
        }
      }
      if (newsletterLane) {
        if (!laneDone) {
          // The submit pipeline did not run on this email, so an incomplete
          // lane must not be a silent drop: flag it for a person. Its
          // items_json stays NULL, or the failed items carry their outcome, so
          // the row says what is missing.
          await step.do(
            "newsletter/lane-failed-flag",
            {
              retries: { limit: 2, delay: "5 seconds", backoff: "constant" },
              timeout: "10 seconds",
            },
            async () => {
              await getDb(this.env.DB)
                .update(inboundEmails)
                .set({ flaggedForReview: 1 })
                .where(eq(inboundEmails.id, messageRowId));
            }
          );
        } else if (result.status === "held") {
          // OPE-1265 parked lists@ issues for this lane. It has run: no longer held.
          result = { ...result, status: "replied" };
        }
      }
      // OPE-1264 scope 6 — answer the person who forwarded it (copy approved
      // 2026-12-22). Only when the lane owned the email outright and finished,
      // and only when every item has an approved line; otherwise no reply, as
      // before. The plan is a step so a replay sends the same thing.
      if (
        laneDone &&
        routedToWorkflow === "newsletter-lane" &&
        result.replyKind === null &&
        !result.suppressReply
      ) {
        try {
          const plan = await step.do(
            "newsletter/reply-plan",
            {
              retries: { limit: 2, delay: "5 seconds", backoff: "constant" },
              timeout: "20 seconds",
            },
            async () => prepareNewsletterReply(getDb(this.env.DB), messageRowId)
          );
          if (plan.send) {
            result = {
              ...result,
              replyKind: "newsletter-forward-ack",
              replyParams: {
                ...(result.replyParams ?? {}),
                newsletterPromoterName: plan.promoterName,
                newsletterLines: plan.lines,
                newsletterNotAdded: plan.notAdded,
                newsletterNoDatedEvents: plan.noDatedEvents,
              },
            };
          } else {
            await logError(this.env.DB, {
              level: "info",
              source: SOURCE,
              message: `newsletter reply withheld: ${plan.reason} (OPE-1264)`,
              sessionId,
              context: { messageRowId, reason: plan.reason },
            });
          }
        } catch (err) {
          await logError(this.env.DB, {
            source: SOURCE,
            message: "newsletter/reply-plan failed; no reply sent (OPE-1264)",
            sessionId,
            error: err,
            context: { messageRowId },
          });
        }
      }
    }

    // OPE-1148 item 6 — no ack for a zero-confidence `unclear`. Read from the
    // row (the routed `intent` here is the ADDRESS route, not the classifier's
    // verdict), and in a step so a replay reuses the decision.
    if (result.replyKind !== null && !result.suppressReply) {
      const zeroConfidenceUnclear = await step.do(
        "reply-guard/zero-confidence-unclear",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () => {
          const [r] = await getDb(this.env.DB)
            .select({
              ci: inboundEmails.classifiedIntent,
              cc: inboundEmails.classifiedConfidence,
              cr: inboundEmails.classifiedRationale,
            })
            .from(inboundEmails)
            .where(eq(inboundEmails.id, messageRowId))
            .limit(1);
          // OPE-1615 item 5 — the rationale tells a classifier that judged the
          // mail worthless from one that never answered.
          return isZeroConfidenceUnclear(r?.ci, r?.cc, r?.cr);
        }
      );
      if (zeroConfidenceUnclear) {
        await logError(this.env.DB, {
          level: "info",
          source: SOURCE,
          message: "reply suppressed: classifier said unclear at zero confidence (OPE-1148)",
          sessionId,
          context: { messageRowId, replyKind: result.replyKind, intent },
        });
        result = { ...result, suppressReply: true };
        replySuppressedReason = ZERO_CONFIDENCE_UNCLEAR_REASON;
      }
    }

    // OPE-1510 — a known contact never gets a generic ack. It gets an obligation
    // and a draft for John to approve; nothing automatic goes in the ack's place.
    // After promoter-contacts/capture, which is what makes a first-time reply to
    // our outreach a contact. A failure here leaves today's behaviour and is
    // logged at error level, so a broken lane cannot silently drop the reply.
    let contactLaneFired = false;
    try {
      const laneReplyKind = result.replyKind;
      const laneAlreadySuppressed = !!result.suppressReply;
      const laneIsNewsletter = newsletter.isNewsletter;
      const lane = await step.do(
        "contact-lane",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "20 seconds" },
        async () =>
          runContactLane(getDb(this.env.DB), {
            messageRowId,
            replyKind: laneReplyKind,
            replyAlreadySuppressed: laneAlreadySuppressed,
            closedBySender,
            isNewsletter: laneIsNewsletter,
          })
      );
      if (lane.fired) {
        contactLaneFired = true;
        await logError(this.env.DB, {
          level: "info",
          source: SOURCE,
          message: `known contact (${lane.basis}): ack withheld, obligation and draft queued (OPE-1510)`,
          sessionId,
          context: { messageRowId, replyKind: laneReplyKind, draftId: lane.draftId },
        });
        result = {
          ...result,
          suppressReply: true,
          status: OWED_HUMAN_STATUS as typeof result.status,
          ...(lane.obligationRef ? { crossingDestinationRef: lane.obligationRef } : {}),
        };
      }
    } catch (err) {
      await logError(this.env.DB, {
        source: SOURCE,
        message: "contact-lane failed; reply handled as for an unknown sender (OPE-1510)",
        sessionId,
        error: err,
        context: { messageRowId, replyKind: result.replyKind },
      });
    }

    // OPE-1921 — a vendor based outside New England gets John's "New England
    // only — which shows do you do?" draft instead of the generic vendor ack;
    // one whose location is unclear goes to a person. Same failure rule as the
    // contact lane: a broken lane leaves today's ack and logs at error level.
    // Not when the sender has closed the conversation ("thanks, all set"): the
    // thread-ack guard below withholds every reply then, and nobody is owed.
    if (
      !contactLaneFired &&
      !closedBySender &&
      result.replyKind === "vendor-inquiry-ack" &&
      !result.suppressReply
    ) {
      try {
        const regionReplyKind = result.replyKind;
        const region = await step.do(
          "out-of-region-vendor",
          { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "20 seconds" },
          async () =>
            runOutOfRegionVendorLane(getDb(this.env.DB), {
              messageRowId,
              replyKind: regionReplyKind,
              replyAlreadySuppressed: false,
            })
        );
        if (region.fired) {
          replySuppressedReason = region.ledgerReason;
          await logError(this.env.DB, {
            level: "info",
            source: SOURCE,
            message: `vendor location ${region.region}: ack withheld, obligation${region.draftId ? " and draft" : ""} queued (OPE-1921)`,
            sessionId,
            context: { messageRowId, draftId: region.draftId },
          });
          result = {
            ...result,
            suppressReply: true,
            status: OWED_HUMAN_STATUS as typeof result.status,
            ...(region.obligationRef ? { crossingDestinationRef: region.obligationRef } : {}),
          };
        }
      } catch (err) {
        await logError(this.env.DB, {
          source: SOURCE,
          message: "out-of-region-vendor lane failed; the generic vendor ack is sent (OPE-1921)",
          sessionId,
          error: err,
          context: { messageRowId },
        });
      }
    }

    // OPE-1163 — no `thread-reply-ack` into a live human conversation. Decided
    // in its own step (a replay reuses it) BEFORE send-reply, and ledgered as
    // 'stubbed' with the reason so every suppression is auditable next to the
    // sends it replaced. The operator notice (OPE-1018) is unaffected: the
    // person is still owed — and still gets — a human.
    let threadAckSuppressed: ThreadAckSuppressReason | null = null;
    if (result.replyKind !== null && !result.suppressReply) {
      const replyKindBefore = result.replyKind;
      const guard = await step.do(
        "reply-guard/thread-ack",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () =>
          decideThreadAckGuard(getDb(this.env.DB), {
            messageRowId,
            replyKind: replyKindBefore,
            closedBySender,
          })
      );
      if (guard.reason) {
        threadAckSuppressed = guard.reason;
        await logError(this.env.DB, {
          level: "info",
          source: SOURCE,
          message: `thread ack suppressed: ${guard.reason} (OPE-1163)`,
          sessionId,
          context: { messageRowId, replyKind: guard.kind, detail: guard.detail },
        });
        result = {
          ...result,
          replyKind: guard.kind as typeof result.replyKind,
          suppressReply: true,
        };
      }
    }

    // OPE-1609 — every withheld reply leaves a `stubbed` ledger row naming why.
    // The thread-ack guard above already wrote its own, with more detail.
    if (result.replyKind !== null && result.suppressReply && !threadAckSuppressed) {
      const suppressed = {
        messageRowId,
        replyKind: result.replyKind as string,
        reason: replySuppressedReason ?? "handler-suppressed",
      };
      await step.do(
        "reply-guard/ledger-suppression",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () => ledgerSuppressedReply(getDb(this.env.DB), suppressed)
      );
    }

    // OPE-1816 — set only from what the send step returned, so the operator notice
    // never reports an ack that was withheld, held, failed or never chosen.
    let ackSent: string | null = null;
    if (result.replyKind !== null && !result.suppressReply) {
      // OPE-453 — `let`, not `const`: the invariant guard immediately before the
      // send may downgrade `no-url` to `unfetchable-url` when parsed_url is set.
      let replyKind = result.replyKind;
      const replyParams = result.replyParams ?? {};
      try {
        // OPE-1143 — the step RETURNS the kind it sent. The guards below swap
        // `replyKind` (thread-reply-ack, unfetchable-url) inside the closure,
        // but mark-done wrote the PRE-swap `result.replyKind`, so 6 rows sent
        // as thread-reply-ack were stored as correction-ack. A reassigned local
        // would also be lost on a workflow replay; a step's return is cached.
        const sentKind = await step.do(
          "send-reply",
          {
            retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
            timeout: "10 seconds",
          },
          async () => {
            if (!this.env.EMAIL) {
              // No binding in this env (dev / unconfigured). Log + skip
              // rather than throw — losing an auto-reply isn't worth
              // marking the whole workflow failed.
              await logError(this.env.DB, {
                level: "warn",
                source: SOURCE,
                message: "EMAIL binding unbound; auto-reply skipped",
                sessionId,
                context: { messageRowId, intent, replyKind },
              });
              return;
            }
            const db = getDb(this.env.DB);
            const rows = await db
              .select({
                fromAddress: inboundEmails.fromAddress,
                subject: inboundEmails.subject,
                messageId: inboundEmails.messageId,
                // OPE-453 — needed by the reply-kind invariant guard below.
                parsedUrl: inboundEmails.parsedUrl,
                // OPE-456 — needed by the forwarded-machine-notification guard.
                // The FULL body, not bodyTextExcerpt: the forwarded `From:`
                // header often sits past the 500-char preview, so the excerpt
                // would silently never match (the same trap OPE-459 hit).
                bodyText: inboundEmails.bodyText,
                // OPE-706 — needed by the thread-reply guard below. Both
                // headers, because the sender's client may thread on either.
                inReplyTo: inboundEmails.inReplyTo,
                emailReferences: inboundEmails.emailReferences,
                // OPE-954 — a replayed row sends nothing (heldSendReason).
                repliesSuppressedReason: inboundEmails.repliesSuppressedReason,
              })
              .from(inboundEmails)
              .where(eq(inboundEmails.id, messageRowId))
              .limit(1);
            if (rows.length === 0) {
              throw new NonRetryableError(
                `inbound_emails row not found for reply: ${messageRowId}`
              );
            }
            // OPE-706 — a generic ack must not tell someone their message
            // "hasn't been read by a person yet" when they are replying to a
            // person who read it. Same shape as the `no-url` invariant below
            // (OPE-453), one template over: a reply template asserting a fact
            // about the inbound, checked against the field that falsifies it.
            //
            // Placed HERE rather than beside that guard, deliberately. The
            // receipt-widget and correction-form branches immediately below
            // both switch on `replyKind`, and overriding after them would leave
            // a widget attached to copy that is approved verbatim and does not
            // mention one. Everything downstream now sees the final kind.
            //
            // Reword, not suppress (ruled 2026-08-31): the specimen sat 30 days
            // with an obligation open and the ack was the only thing that ever
            // reached her, so silence is the worse failure.
            // OPE-1214 — and only when the parent is something a PERSON sent.
            // A reply to an automated notice (content-links-sync, digests,
            // featured notices) keeps its own ack: nobody has been
            // "corresponding" with them. Read inside this step, so a replay
            // reuses the same answer.
            const repliedTo = isReplyToOurThread(rows[0].inReplyTo, rows[0].emailReferences)
              ? await classifyRepliedToSend(db, rows[0].inReplyTo, rows[0].emailReferences)
              : undefined;
            if (
              shouldUseThreadReplyAck(
                replyKind,
                rows[0].inReplyTo,
                rows[0].emailReferences,
                repliedTo ?? "unknown"
              )
            ) {
              await logError(this.env.DB, {
                level: "info",
                source: SOURCE,
                message: `reply is on a thread we started — '${replyKind}' replaced with 'thread-reply-ack'`,
                sessionId,
                context: { messageRowId, replyKind, inReplyTo: rows[0].inReplyTo },
              });
              replyKind = "thread-reply-ack";
            }

            // Use replyParams.subject if the handler provided one (e.g.,
            // submit pipeline's success path); otherwise fall back to the
            // row's subject (covers the dispatch-failed synthetic-result
            // path, where the handler threw before populating params).
            const paramsWithSubject =
              "subject" in replyParams
                ? replyParams
                : { ...replyParams, subject: rows[0].subject ?? "" };

            // Phase D.3: issue a receipt-moment feedback token for reply
            // kinds where "was this what you wanted?" makes sense. Skip
            // tailored kinds (correction-applied / press-handled / etc.)
            // — those are admin-driven and already have their own UX.
            // Best-effort: any failure leaves the widget out of the email
            // rather than blocking the reply.
            const RECEIPT_WIDGET_KINDS: ReplyKind[] = [
              "ok",
              // PR-E B3 confidence-aware variants of ok — both deserve the
              // widget the same way "ok" does. Missing from the original
              // PR-E patch (caught in prod 2026-05-21 16:18 UTC when an
              // ok-medium reply went out without voting links).
              "ok-medium",
              "ok-low",
              // Cohort 2 (2026-06-01) — MEDIUM-confidence dedup reply.
              // Sender benefits from the widget the same way ok-medium
              // does (was-this-what-you-wanted feedback). Per
              // [[feedback_receipt_widget_allowlist_when_adding_reply_kinds]].
              "ok-medium-dup",
              // PR-M B1 multi-URL — one widget for the batch (per-event
              // widgets are a follow-up needing schema for per-URL child
              // rows).
              "ok-multi",
              "no-url",
              // GH #244 — distinct from "no-url" because the user did
              // include prose; both still benefit from the "was this what
              // you wanted?" feedback widget. Per memory feedback note on
              // RECEIPT_WIDGET_KINDS missing from PR-E.
              "no-url-prose-failed",
              // OPE-1505 NOTE — the two trusted-sender replies are deliberately
              // NOT here: John approved their copy without a widget.
              // OPE-453 — `unfetchable-url` IS here, deliberately: it is the
              // direct replacement for `no-url` on rows that carry a parsed URL,
              // so omitting it would silently strip the widget from the very
              // population this ticket is about. The widget's question stays
              // coherent — "I meant something else" and "cancel" are both real
              // answers when we tried a link and got nowhere.
              "unfetchable-url",
              "already-exists",
              "extract-failed",
              "submit-failed",
              // OPE-407 NOTE — "empty-message" is deliberately NOT here, and
              // was considered rather than forgotten (per
              // [[feedback_receipt_widget_allowlist_when_adding_reply_kinds]]).
              // The widget asks "was this what you wanted?", which is
              // incoherent when we are telling someone their message arrived
              // empty: the answer is always no, and it is not about us.
              // OPE-325 NOTE — "photo-intake-poster" is deliberately NOT here.
              // No photo-lane reply kind carries the widget (ack / held /
              // unresolved / resolved are all absent), and adding one of them
              // alone would be an inconsistent behaviour change beyond the
              // ticket. Recorded rather than left silent, because
              // [[feedback_receipt_widget_allowlist_when_adding_reply_kinds]]
              // exists precisely because new kinds get missed here by accident
              // — this one was considered and declined.
            ];
            let params = paramsWithSubject;
            if (RECEIPT_WIDGET_KINDS.includes(replyKind)) {
              try {
                const token = await issueToken(db, {
                  inboundEmailId: messageRowId,
                  feedbackMoment: "receipt",
                  resultingEventId: result.resultingEventId ?? null,
                });
                const base = `https://meetmeatthefair.com/feedback/${encodeURIComponent(token)}`;
                params = {
                  ...paramsWithSubject,
                  feedbackCorrectUrl: `${base}?v=correct`,
                  feedbackWrongIntentUrl: `${base}?v=wrong_intent`,
                  feedbackCancelUrl: `${base}?v=cancel`,
                };
              } catch (err) {
                await logError(this.env.DB, {
                  level: "warn",
                  source: SOURCE,
                  message: "failed to issue receipt feedback token; widget omitted",
                  error: err,
                  sessionId,
                  context: { messageRowId, replyKind },
                });
              }
            }

            // B4 (PR-N): for confidence-uncertain replies that resolved
            // to a real PENDING event, issue a correction token and embed
            // its form URL in the reply. Better UX than asking the
            // sender to write corrections in prose. Only ok-medium and
            // ok-low get this — ok (HIGH) doesn't need it, the negative-
            // outcome kinds (no-url / extract-failed / submit-failed)
            // don't have an event to correct.
            const NEEDS_CORRECTION_FORM: ReplyKind[] = ["ok-medium", "ok-low"];
            if (NEEDS_CORRECTION_FORM.includes(replyKind) && result.resultingEventId) {
              try {
                const correctionToken = await issueCorrectionToken(db, {
                  eventId: result.resultingEventId,
                  inboundEmailId: messageRowId,
                });
                params = {
                  ...params,
                  correctionFormUrl: `https://meetmeatthefair.com/submit-event/${encodeURIComponent(correctionToken)}`,
                };
              } catch (err) {
                // Best-effort: failing to issue the token shouldn't block
                // the reply. Sender just won't see the form link in the
                // email; they can still reply with corrections.
                await logError(this.env.DB, {
                  level: "warn",
                  source: SOURCE,
                  message: "failed to issue correction token; form link omitted",
                  error: err,
                  sessionId,
                  context: { messageRowId, replyKind },
                });
              }
            }

            // OPE-453 — last line of defence on the reply-kind invariant.
            //
            // The chooser (chooseNoUrlReplyKind) makes this state unreachable
            // from the two branches that select the no-URL family. This catches
            // a THIRD path added later that hand-rolls a kind — which is exactly
            // how the defect arose the first time. Checked here, immediately
            // before the send, because that is the last moment the pairing can
            // still be stopped.
            //
            // Downgrade, don't drop: `unfetchable-url` is true whenever a URL is
            // on the row, so the sender still gets an accurate reply rather than
            // silence. Sending nothing would trade a wrong answer for no answer.
            // OPE-456 scope 1b — never auto-answer a machine-generated
            // notification that arrived inside a forward.
            //
            // `isNonActionableSender` runs at the door on the ENVELOPE sender.
            // A human forwarding a robot's mail defeats it: the envelope is the
            // human. That is how Google Search Console was told it forgot to
            // include a link to its event.
            //
            // Checked HERE, at the same last-moment position as the invariant
            // below, because the message must still be PROCESSED — this
            // specimen's milestone ingested correctly, and dropping it at the
            // door would trade a wrong reply for a lost signal. Only the reply
            // is suppressed. The original sender is a no-reply robot and the
            // forwarder already knows what they sent, so silence is right.
            const machineFwd = detectForwardedMachineNotification(rows[0].bodyText);
            if (machineFwd.isMachine) {
              await logError(this.env.DB, {
                level: "info",
                source: SOURCE,
                message: `suppressed auto-reply: forwarded machine notification from ${machineFwd.originalSender}`,
                sessionId,
                context: {
                  messageRowId,
                  replyKind,
                  originalSender: machineFwd.originalSender,
                },
              });
              return;
            }

            if (violatesNoUrlInvariant(replyKind, rows[0].parsedUrl)) {
              await logError(this.env.DB, {
                level: "error",
                source: SOURCE,
                message: `reply-kind invariant violated: '${replyKind}' chosen while parsed_url is set — downgraded to 'unfetchable-url'`,
                sessionId,
                context: { messageRowId, replyKind, parsedUrl: rows[0].parsedUrl },
              });
              replyKind = "unfetchable-url";
              if (rows[0].parsedUrl) params = { ...params, attemptedUrl: rows[0].parsedUrl };
            }

            // OPE-1316 — before telling anyone we couldn't use their link, check
            // whether that exact link is an event we already list (reply A), and
            // otherwise say what actually happened to it (B or C). Placed after
            // the downgrade above so a downgraded row is resolved the same way.
            if (replyKind === "unfetchable-url") {
              const link =
                (typeof params.attemptedUrl === "string" ? params.attemptedUrl : null) ??
                rows[0].parsedUrl ??
                null;
              const listed = await findListedEventByExactLink(db, link);
              const textMatched = await findPublicListedEventById(
                db,
                typeof params.textMatchedEventId === "string" ? params.textMatchedEventId : null
              );
              const decision = decideLinkReply({
                link,
                linkOutcome: params.linkOutcome as LinkOutcome | undefined,
                listed,
                textMatched,
                params,
              });
              replyKind = decision.kind;
              params = decision.params;
              if (decision.flagForReview) {
                // SET only — never clears an operator's own flag. B's "a person
                // will take a look" is true only because of this write.
                await db
                  .update(inboundEmails)
                  .set({ flaggedForReview: 1 })
                  .where(eq(inboundEmails.id, messageRowId));
              }
            }

            const msg = buildReply(replyKind, rows[0].fromAddress, params);

            // RFC 5322 threading headers so Gmail / Apple Mail / etc. nest
            // the reply under the user's original message. CF Email Sending
            // auto-generates Message-ID and REJECTS any custom value for it
            // (error: "custom header 'Message-ID' is not allowed"). Only
            // In-Reply-To and References are accepted from the threading
            // triplet — those are enough for Gmail's threading heuristic.
            // Root-caused 2026-05-20 from a stuck Boxboro row; the previous
            // implementation (commit 0121d6d) set Message-ID and killed
            // every auto-reply. See feedback_cf_email_send_header_allowlist
            // memory.
            const headers: Record<string, string> = {};
            if (rows[0].messageId) {
              headers["In-Reply-To"] = rows[0].messageId;
              headers["References"] = rows[0].messageId;
            }

            // OPE-626 — the gate this path never had.
            //
            // `EMAIL_REPLY_ENABLED` is enforced only in the EMAIL_JOBS consumer,
            // and this send never goes near it, so 106 customer `reply:*` mails
            // in 30 days across 19 sources went out ungated. `AUTO_REPLY_ENABLED`
            // is that gate, and it defaults to ENABLED when unset — suppressing
            // legitimate acks is the failure being avoided here, not the one
            // being introduced.
            //
            // Held mail is LEDGERED as 'stubbed', not dropped, mirroring what
            // the queue consumer does for the operator flag. An ack that
            // vanished with no row is indistinguishable from one that was never
            // composed, and this whole ticket exists because a send path was
            // invisible.
            // OPE-954 — the same gate also holds a row whose replies are
            // suppressed (a replay); the ledger names whichever reason applies.
            const heldReason = heldSendReason(
              rows[0],
              isAutoReplyEnabled(this.env),
              AUTO_REPLY_HELD_REASON
            );
            if (heldReason) {
              await ledgerEmailSend(db, {
                messageId: `reply-${messageRowId}`,
                recipient: msg.to,
                source: `reply:${replyKind}`,
                subject: msg.subject,
                status: "stubbed",
                provider: "stub",
                error: heldReason,
                inboundEmailId: messageRowId,
                bodyHtml: msg.html,
                bodyText: msg.text,
              });
              console.warn(
                `[workflow:send-reply] auto-reply held (${heldReason}) inbound=${messageRowId} kind=${replyKind}`
              );
              return;
            }

            const sendRes = await this.env.EMAIL.send({
              from: msg.from ?? DEFAULT_FROM,
              to: msg.to,
              subject: msg.subject,
              html: msg.html,
              text: msg.text,
              headers,
            });
            // OPE-151 — ledger the auto-reply. This path sends via env.EMAIL
            // DIRECTLY (bypassing the queue consumer), so it was previously
            // unrecorded — the exact gap that made Carol's reply un-auditable.
            await ledgerEmailSend(db, {
              messageId: `reply-${messageRowId}`,
              recipient: msg.to,
              source: `reply:${replyKind}`,
              subject: msg.subject,
              status: "sent",
              provider: "cf-email",
              providerMessageId: sendRes?.messageId ?? null,
              inboundEmailId: messageRowId,
              bodyHtml: msg.html,
              bodyText: msg.text,
            });
            return replyKind;
          }
        );
        if (typeof sentKind === "string") ackSent = sentKind;
        if (typeof sentKind === "string" && sentKind !== result.replyKind) {
          result = { ...result, replyKind: sentKind };
        }
      } catch (err) {
        // send-reply exhausted retries (or threw NonRetryableError).
        // Log + continue to mark-done so the row records the failure
        // instead of staying stuck in status='processing'. The sender
        // doesn't get the auto-reply, but admin sees the failure in
        // /admin/inbound-emails and can decide what to do.
        const sendReplyErr = err instanceof Error ? err.message : String(err);
        await logError(this.env.DB, {
          source: SOURCE,
          message: "send-reply step failed after retries; continuing to mark-done",
          error: err,
          sessionId,
          context: { messageRowId, intent, replyKind, sendReplyError: sendReplyErr },
        });
        // OPE-151 — ledger the failed auto-reply so a silent drop is visible.
        await ledgerEmailSend(getDb(this.env.DB), {
          messageId: `reply-${messageRowId}`,
          recipient: null,
          source: `reply:${replyKind}`,
          status: "failed",
          provider: "cf-email",
          error: sendReplyErr,
          inboundEmailId: messageRowId,
        });
        // Promote to caughtError so mark-done writes status='failed'
        // (rather than 'replied') and the error is visible in the
        // /admin/inbound-emails UI.
        caughtError = caughtError ?? `send-reply: ${sendReplyErr}`;
      }
    }

    // ───── OPE-766: the human-in-the-loop pause, now AFTER the ack ─────
    //
    // Same 7-day `waitForEvent`, same durable hibernation, same admin-decision
    // event — only the ORDER changed. The sender has already been acknowledged
    // by the block above, so this window is now what it always claimed to be:
    // time for a human to decide the substance, not time before we say hello.
    //
    // Only runs when dispatch succeeded (no caughtError) — a failed dispatch
    // means we never recorded the admin_actions row, so there is nothing to
    // decide on. `claim_request` joins correction + press because
    // `decisionToReplyKind` collapses it onto correction's decision shape.
    // OPE-254 — a handler may decline the pause via `skipAdminDecision`.
    // OPE-1510 — the decision pause ends in an automatic reply, and nothing
    // automatic may reach a known contact. John's draft is the reply.
    if (!caughtError && needsAdminDecision && !contactLaneFired) {
      await step.do(
        "mark-waiting",
        { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "5 seconds" },
        async () => {
          const db = getDb(this.env.DB);
          await db
            .update(inboundEmails)
            .set({ status: "waiting" })
            .where(eq(inboundEmails.id, messageRowId));
        }
      );

      let decision: AdminDecision | null = null;
      try {
        const evt = await step.waitForEvent<AdminDecision>("admin-decision", {
          type: "admin-decision",
          timeout: "7 days",
        });
        decision = evt.payload as AdminDecision;
      } catch {
        decision = null;
      }

      // ⚠️ ON TIMEOUT WE NOW SEND NOTHING, and that is the point.
      //
      // `decisionToReplyKind(intent, null)` returns the generic ack, and its
      // own docblock says why: "fall back to the generic ack so the sender
      // doesn't go forever without acknowledgement." That fallback existed
      // ONLY because nothing acknowledged on arrival. Now something does, so
      // firing it here would deliver a second, identical email a week later —
      // which is precisely the OPE-720 defect (Emma Welford received two
      // `correction-ack`s for one message).
      //
      // A real decision still produces its tailored reply, which is the entire
      // reason the pause exists.
      const disposition = decisionDisposition(decision);
      if (disposition === "dismissed") {
        // OPE-1251 — the operator dismissed it: no reply, an honest status.
        // The dismiss tool wrote the audit row before delivering the event.
        result = { ...result, status: "dismissed" };
      } else if (decision !== null) {
        const decisionKind = decisionToReplyKind(intent, decision);
        try {
          await step.do(
            "send-decision-reply",
            {
              retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
              timeout: "10 seconds",
            },
            async () => {
              if (!this.env.EMAIL) {
                await logError(this.env.DB, {
                  level: "warn",
                  source: SOURCE,
                  message: "EMAIL binding unbound; decision reply skipped",
                  sessionId,
                  context: { messageRowId, intent, replyKind: decisionKind },
                });
                return;
              }
              const db = getDb(this.env.DB);
              const rows = await db
                .select({
                  fromAddress: inboundEmails.fromAddress,
                  subject: inboundEmails.subject,
                  messageId: inboundEmails.messageId,
                  // OPE-954 — a replayed row sends nothing (heldSendReason).
                  repliesSuppressedReason: inboundEmails.repliesSuppressedReason,
                })
                .from(inboundEmails)
                .where(eq(inboundEmails.id, messageRowId))
                .limit(1);
              if (rows.length === 0) {
                throw new NonRetryableError(
                  `inbound_emails row not found for decision reply: ${messageRowId}`
                );
              }

              const params: ReplyParams = {
                subject: rows[0].subject ?? "",
                ...(decision?.note ? { note: decision.note } : {}),
              };
              const msg = buildReply(decisionKind, rows[0].fromAddress, params);

              // Threading headers only — CF Email Sending rejects a custom
              // Message-ID (see the send-reply block above).
              const headers: Record<string, string> = {};
              if (rows[0].messageId) {
                headers["In-Reply-To"] = rows[0].messageId;
                headers["References"] = rows[0].messageId;
              }

              // ⚠️ A DISTINCT ledger key. The ack above uses
              // `reply-${messageRowId}`; reusing it here would make the two
              // sends collide on the idempotency key, and the decision reply —
              // the one carrying an actual answer — would be the one dropped.
              const ledgerKey = `decision-${messageRowId}`;

              // Same gate as the ack path (OPE-626), and held mail is
              // LEDGERED rather than dropped for the same reason.
              const decisionHeld = heldSendReason(
                rows[0],
                isAutoReplyEnabled(this.env),
                AUTO_REPLY_HELD_REASON
              );
              if (decisionHeld) {
                await ledgerEmailSend(db, {
                  messageId: ledgerKey,
                  recipient: msg.to,
                  source: `reply:${decisionKind}`,
                  subject: msg.subject,
                  status: "stubbed",
                  provider: "stub",
                  error: decisionHeld,
                  inboundEmailId: messageRowId,
                  bodyHtml: msg.html,
                  bodyText: msg.text,
                });
                return;
              }

              await this.env.EMAIL.send({
                from: msg.from ?? DEFAULT_FROM,
                to: msg.to,
                subject: msg.subject,
                text: msg.text,
                html: msg.html,
                headers,
              });
              await ledgerEmailSend(db, {
                messageId: ledgerKey,
                recipient: msg.to,
                source: `reply:${decisionKind}`,
                subject: msg.subject,
                status: "sent",
                provider: "cf-email",
                inboundEmailId: messageRowId,
                bodyHtml: msg.html,
                bodyText: msg.text,
              });
            }
          );
          result = { ...result, replyKind: decisionKind, status: "replied" };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await logError(this.env.DB, {
            source: SOURCE,
            message: "decision reply failed",
            error: err,
            sessionId,
            context: { messageRowId, intent, replyKind: decisionKind },
          });
          caughtError = caughtError ?? `send-decision-reply: ${msg}`;
        }
      }
    }

    // ───── Step 4: mark-done ────────────────────────────────────────
    // Persist final status + reply attribution (reply_kind +
    // resulting_event_id, drizzle/0076) + fetch path (fetch_method,
    // drizzle/0078) so /admin/inbound-emails and the sender-quality
    // summary can attribute dedup hits separately from no-URL fallbacks,
    // and so post-deploy analytics can measure Browser Rendering hit rate.
    //
    // fetchMethod nuance: only set when the submit pipeline reached the
    // dedup or final-ok branches (both attach fetched.fetchMethod). When
    // the fetch step itself failed and the outer catch fired, result
    // doesn't carry fetchMethod — we infer 'failed' from the error
    // prefix so the analytics query still counts the both-paths-failed
    // cohort. Other failure modes (extract/submit) leave fetch_method
    // NULL because we don't know which fetch path got us here.
    // PDF detection at the fetch route emits `fetch-pdf: <message>`
    // (analyst C2 Phase 1, 2026-05-29). Surface as its own fetch_method
    // value so /admin/source-quality + analyst's planned A5/F1 dashboard
    // can count PDF-rejected submissions separately from generic
    // both-paths-failed cohort. Phase 2 will replace this with actual
    // PDF text extraction.
    let inferredFetchMethod: "standard" | "browser-rendering" | "failed" | "pdf_unsupported" | null;
    const caughtToken = caughtError ? pipelineErrorMessage(caughtError) : null;
    if (caughtToken && caughtToken.startsWith("fetch-pdf:")) {
      inferredFetchMethod = "pdf_unsupported";
    } else if (caughtToken && caughtToken.startsWith("fetch-")) {
      inferredFetchMethod = "failed";
    } else {
      inferredFetchMethod = result.fetchMethod ?? null;
    }
    // OPE-1609 — only the zero-confidence withhold is rewritten. See
    // ack-suppression.ts for why burst followers and fan-out losers are not.
    const recorded =
      result.replyKind !== null && replySuppressedReason === ZERO_CONFIDENCE_UNCLEAR_REASON
        ? suppressedAckOutcome({
            replyKind: result.replyKind,
            status: result.status,
            crossingDestinationRef: result.crossingDestinationRef,
            reason: ZERO_CONFIDENCE_UNCLEAR_REASON,
          })
        : { replyKind: result.replyKind, status: result.status };
    await step.do(
      "mark-done",
      { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "5 seconds" },
      async () => {
        const db = getDb(this.env.DB);

        // OPE-330 (D-4) — record the crossing this email just made. One row per
        // transition turns "what happened to this email?" into a single indexed
        // query, and makes a MISSING crossing detectable via the heartbeat probe
        // (which joins inbound_emails against the ledger, rather than hunting
        // for an absence).
        //
        // A held row records destination NULL deliberately: the absent
        // destination IS the signal that work stopped at a membrane, which is
        // the shape of every one of this summer's seven silent-boundary defects.
        const isHold =
          !caughtError &&
          (result.replyKind === "photo-intake-unresolved" ||
            result.replyKind === "photo-intake-held");
        // OPE-366 — a handler that produced a NON-event destination names it
        // itself. Before this, the destination was derived solely from
        // `resultingEventId`, so a support email that R1 correctly handed off
        // to a `support_obligations` row still recorded NULL — a sensor gap
        // that reads identically to a dead-end.
        await recordCrossing(db, {
          sourceRef: ref.inboundEmail(messageRowId),
          destinationRef:
            result.crossingDestinationRef ??
            (result.resultingEventId ? ref.event(result.resultingEventId) : null),
          crossingType: isHold ? "email_to_hold" : "email_to_ticket",
          actor: "system",
          notes: caughtError
            ? `failed: ${caughtError.slice(0, 120)}`
            : (result.replyKind ?? "no-reply"),
        });

        await db
          .update(inboundEmails)
          .set({
            // OPE-1018 — the thread-reply-ack must not be what marks a waiting
            // customer as handled.
            status: caughtError
              ? "failed"
              : closedBySender
                ? CLOSED_BY_SENDER_STATUS
                : isOwedHuman
                  ? OWED_HUMAN_STATUS
                  : recorded.status,
            error: caughtError ?? null,
            replyKind: recorded.replyKind ?? null,
            resultingEventId: result.resultingEventId ?? null,
            fetchMethod: inferredFetchMethod,
            // extraction_method tracking (drizzle/0083). Only populated on
            // submit-intent successful extracts (json-ld / ai / thin). On
            // failure paths or non-submit intents the field stays null —
            // matches pre-PR-B rows and keeps "did extraction even run?"
            // queryable.
            extractionMethod: result.extractionMethod ?? null,
            // OPE-174 — record which pipeline handled this row (was never
            // written before). Always set; queryable as "did routing happen?".
            routedToWorkflow,
            // OPE-174 — persist the no-URL / prose-failed salvage reason when the
            // handler set one. CONDITIONAL spread (not `?? null`) so we never
            // overwrite the extract-failed path's own direct write at
            // submit/persist-extract-fail-reason, which runs before mark-done.
            ...(result.extractFailReason ? { extractFailReason: result.extractFailReason } : {}),
            // K7 Tier 1 (analyst, 2026-05-31): thin extractions (AI silent
            // but deterministic salvage produced a partial event) flip
            // flagged_for_review so /admin/inbound-emails surfaces them as
            // a review queue. We only SET the flag here — never clear it —
            // so an operator-set flag on a non-thin row survives.
            ...(result.extractionMethod === "thin" ? { flaggedForReview: 1 } : {}),
          })
          .where(eq(inboundEmails.id, messageRowId));
      }
    );

    // ───── OPE-1018: tell the operator, promptly ─────
    //
    // Regardless of caughtError: a failed ack does not make the person any less
    // owed an answer. This notice is what makes the approved `thread-reply-ack`
    // copy ("it has gone to the person you've been corresponding with") true.
    // Internal mail to ALERT_EMAIL_TECHNICAL on a non-`reply:` source, so the
    // EMAIL_REPLY_ENABLED gate (which holds only customer `reply:*` mail) does
    // not apply.
    if (isOwedHuman && owedHuman) {
      const verdict = owedHuman;
      try {
        await step.do(
          "notify/owed-human",
          {
            retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
            timeout: "10 seconds",
          },
          async () => {
            // OPE-954 — a replay emails no one, operator included: the
            // "a person is owed a reply" alarm would be about a message that
            // was already handled the first time round.
            const [flag] = await getDb(this.env.DB)
              .select({ repliesSuppressedReason: inboundEmails.repliesSuppressedReason })
              .from(inboundEmails)
              .where(eq(inboundEmails.id, messageRowId))
              .limit(1);
            if (heldSendReason(flag, true, "")) return;
            const to = this.env.ALERT_EMAIL_TECHNICAL;
            if (!to || !this.env.EMAIL_JOBS) {
              await logError(this.env.DB, {
                source: SOURCE,
                message: `owed-human reply from ${verdict.fromAddress} and no ALERT_EMAIL_TECHNICAL/EMAIL_JOBS to notify`,
                sessionId,
                context: { messageRowId, threadId: verdict.threadId },
              });
              return;
            }
            const notice = buildOwedHumanNotice(messageRowId, intent, verdict, {
              sent: ackSent,
              suppressed: threadAckSuppressed,
            });
            await sendEmailJob(this.env.EMAIL_JOBS, this.env.DB, {
              to,
              subject: notice.subject,
              text: notice.text,
              html: notice.html,
              source: OWED_HUMAN_NOTICE_SOURCE,
            });
          }
        );
      } catch (err) {
        await logError(this.env.DB, {
          source: SOURCE,
          message: "owed-human operator notice failed after retries",
          sessionId,
          error: err,
          context: { messageRowId },
        });
      }
    }

    return {
      messageRowId,
      intent,
      finalStatus: caughtError ? ("failed" as const) : recorded.status,
      replyKind: result.replyKind,
      error: caughtError,
    };
  }

  /**
   * Submit-intent pipeline: three external calls as three checkpointed
   * steps. Each leg throws Error (retryable) or NonRetryableError
   * (permanent). The caller's try/catch handles the throw.
   *
   * Missing-URL case is handled here (early return with "no-url" reply)
   * rather than throwing, because there's nothing to retry — the sender
   * just didn't include a link.
   */
  /**
   * OPE-1615 — re-classify a message whose first classification errored.
   * Every side effect sits in its own step, so a replay reuses the attempt it
   * already made instead of calling the model again.
   */
  private async resolveClassifierRetry(
    step: WorkflowStep,
    messageRowId: string,
    sessionId: string,
    params: ClassifyRetryParams
  ): Promise<ClassifierRetryResolution> {
    const stepOpts = {
      retries: { limit: 2, delay: "5 seconds" as const, backoff: "constant" as const },
      timeout: "30 seconds" as const,
    };
    await step.do("classify-retry/mark-classifying", stepOpts, async () => {
      await getDb(this.env.DB)
        .update(inboundEmails)
        .set({ status: CLASSIFYING_STATUS, workflowInstanceId: sessionId })
        .where(eq(inboundEmails.id, messageRowId));
    });

    const outcome = await runClassifyRetries({
      addressIntent: params.addressIntent,
      sleep: (attempt, seconds) =>
        step.sleep(`classify-retry/wait-${attempt}`, `${seconds} seconds`),
      classify: (attempt) =>
        step.do(`classify-retry/attempt-${attempt}`, stepOpts, async () => {
          const [row] = await getDb(this.env.DB)
            .select({
              subject: inboundEmails.subject,
              bodyText: inboundEmails.bodyText,
              receivedAt: inboundEmails.receivedAt,
            })
            .from(inboundEmails)
            .where(eq(inboundEmails.id, messageRowId))
            .limit(1);
          const body = row?.bodyText ?? "";
          if (!this.env.AI) {
            // No binding: an error verdict, so the loop waits and the fallback
            // answers rather than a lane guessing.
            const now = Date.now();
            return {
              intents: [
                {
                  intent: "unclear" as const,
                  subIntent: null,
                  confidence: 0,
                  rationale: "classifier-error: no AI binding",
                  refUrl: null,
                  refEventClue: null,
                },
              ],
              version: "none",
              fromAi: false,
              startedAt: now,
              finishedAt: now,
              attempts: 0,
            };
          }
          const senderText = params.isReplyToOurThread ? senderTextOfReply(body) : body;
          const verdict = await classifyIntent(this.env.AI, {
            toAddress: params.toAddress,
            fromAddress: params.fromAddress,
            senderTrustTier: params.senderTrustTier,
            isReplyToOurThread: params.isReplyToOurThread,
            attachmentCount: params.attachmentCount,
            attachmentTypes: params.attachmentTypes,
            subject: row?.subject ?? "",
            bodyText: senderText,
          });
          // OPE-1812 — the same guard the entrypoint applies to a first-time verdict.
          const intents = await keepInVendorLane(getDb(this.env.DB), verdict.intents, {
            isReply: params.isReplyToOurThread,
            senderText,
            fromAddress: params.fromAddress,
            before: row?.receivedAt ?? new Date(),
          });
          return { ...verdict, intents };
        }),
      onAttempt: (attempt, route) =>
        step.do(`classify-retry/record-${attempt}`, stepOpts, async () => {
          const db = getDb(this.env.DB);
          await db
            .update(inboundEmails)
            .set(
              route.kind === "routed"
                ? {
                    intent: route.intent,
                    classifiedIntent: route.classifiedIntent,
                    classifiedSubIntent: route.classifiedSubIntent,
                    classifiedConfidence: route.confidence,
                    classifiedRationale: route.rationale,
                    classifiedAt: new Date(),
                    routingSource: route.routingSource,
                    ...(route.flaggedForReview ? { flaggedForReview: 1 } : {}),
                    replyKind: classifyRetryReplyKind(attempt),
                  }
                : { replyKind: classifyRetryReplyKind(attempt) }
            )
            .where(eq(inboundEmails.id, messageRowId));
          // Item 6 — one row per attempt, recovered or not, so recoveries per
          // attempt and the delay to a verdict are a query, not a reconstruction.
          await recordWorkflowStep(db, {
            instanceId: sessionId,
            workflowName: "inbound-email",
            inboundEmailId: messageRowId,
            stepName: "classify-retry/attempt",
            status: route.kind === "routed" ? "ok" : "skipped",
            detail: {
              attempt,
              outcome: route.kind === "routed" ? "recovered" : "classifier-error",
              intent: route.kind === "routed" ? route.intent : null,
              multi_intent_collapsed: route.kind === "routed" ? route.multiIntentCollapsed : false,
            },
          }).catch(() => {});
        }),
    });

    if (outcome.outcome === "recovered") {
      return { outcome: "recovered", intent: outcome.route.intent, attempt: outcome.attempt };
    }

    return step.do("classify-retry/fallback", stepOpts, async () => {
      const db = getDb(this.env.DB);
      const [row] = await db
        .select()
        .from(inboundEmails)
        .where(eq(inboundEmails.id, messageRowId))
        .limit(1);
      const screenedOut = row
        ? fallbackScreensOut({ subject: row.subject ?? "", bodyText: row.bodyText ?? "" })
        : false;
      let obligationRef: string | null = null;
      if (row && !screenedOut) {
        await db
          .update(inboundEmails)
          .set({ flaggedForReview: 1 })
          .where(eq(inboundEmails.id, messageRowId));
        obligationRef = await openObligationIfOwed(this.env, db, row, SOURCE, {
          forceOwed: true,
        });
      }
      // Item 4 — a fault either way, so CPI sees the classifier being down
      // (FAM-CLASSIFIER-UNAVAILABLE matches this prefix).
      await logError(this.env.DB, {
        level: "error",
        source: SOURCE,
        message: `${CLASSIFIER_UNAVAILABLE_FAULT} ${outcome.attempts} retries failed; ${
          screenedOut ? "screened out, nothing sent" : "neutral ack + obligation"
        }`,
        sessionId,
        context: { messageRowId, attempts: outcome.attempts, screenedOut, obligationRef },
      }).catch(() => {});
      await recordWorkflowStep(db, {
        instanceId: sessionId,
        workflowName: "inbound-email",
        inboundEmailId: messageRowId,
        stepName: "classify-retry/fallback",
        status: "ok",
        detail: {
          attempts: outcome.attempts,
          screened_out: screenedOut,
          obligation_ref: obligationRef,
        },
      }).catch(() => {});
      return { outcome: "exhausted" as const, screenedOut, obligationRef };
    });
  }

  /**
   * OPE-1625 piece 3 — a `[TEST]` email to submit@. Reads the links, the
   * flyers and the body with the real pipeline's own calls (submitFetch,
   * submitExtract, ocrAttachments, submitFreeTextExtract), sends the events
   * read to the main app's dry-run engine, and emails the report to the sender
   * only, in the wording John approved on 2026-12-22. Writes no event,
   * citation, contact or obligation; the inbound row is marked done, the send
   * is ledgered, and the main app records one `test_submission_runs` note.
   *
   * Rate limit: TEST_REPORTS_PER_SENDER_PER_DAY reports per sender per 24h,
   * counted from the send ledger. Past it the test is not answered.
   */
  private async runTestSubmission(
    step: WorkflowStep,
    messageRowId: string,
    sessionId: string
  ): Promise<{ sent: boolean; outcome: string }> {
    const row = await step.do(
      "test-submission/load-row",
      { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
      async () => {
        const db = getDb(this.env.DB);
        const [r] = await db
          .select({
            fromAddress: inboundEmails.fromAddress,
            subject: inboundEmails.subject,
            messageId: inboundEmails.messageId,
            bodyText: inboundEmails.bodyText,
            bodyTextExcerpt: inboundEmails.bodyTextExcerpt,
            attachmentCount: inboundEmails.attachmentCount,
            attachmentRefs: inboundEmails.attachmentRefs,
            repliesSuppressedReason: inboundEmails.repliesSuppressedReason,
          })
          .from(inboundEmails)
          .where(eq(inboundEmails.id, messageRowId))
          .limit(1);
        if (!r) throw new NonRetryableError(`inbound_emails row not found: ${messageRowId}`);
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const [c] = await db
          .select({ n: sql<number>`count(*)` })
          .from(emailSendLedger)
          .where(
            and(
              eq(emailSendLedger.recipient, r.fromAddress),
              eq(emailSendLedger.source, TEST_REPORT_SOURCE),
              gte(emailSendLedger.sentAt, since)
            )
          );
        return { ...r, recentReports: Number(c?.n ?? 0) };
      }
    );

    const finish = async (sent: boolean, outcome: string) => {
      await step.do(
        "test-submission/mark-done",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () => {
          await getDb(this.env.DB)
            .update(inboundEmails)
            .set({
              status: "replied",
              replyKind: sent ? "test-report" : null,
              routedToWorkflow: "test-submission",
              error: null,
            })
            .where(eq(inboundEmails.id, messageRowId));
        }
      );
      await logError(this.env.DB, {
        level: "info",
        source: SOURCE,
        message: `test submission (OPE-1625): ${outcome}`,
        sessionId,
        context: { messageRowId, outcome },
      }).catch(() => {});
      return { sent, outcome };
    };

    if (row.recentReports >= TEST_REPORTS_PER_SENDER_PER_DAY)
      return finish(false, `rate-limited (${row.recentReports} reports in 24h)`);

    type TestEvent = {
      kind: "flyer" | "page" | "email";
      sourceUrl: string | null;
      event: Record<string, unknown>;
    };
    const found: TestEvent[] = [];
    const keep = (kind: TestEvent["kind"], sourceUrl: string | null, evs: unknown[]) => {
      for (const ev of evs as Array<Record<string, unknown>>) {
        // The real pipeline's minimum-fields gate: a name plus a date or a venue.
        if (!ev?.name || !(ev.startDate || ev.venueName)) continue;
        if (found.length < 10) found.push({ kind, sourceUrl, event: ev });
      }
    };

    const bodyRaw = row.bodyText ?? row.bodyTextExcerpt ?? "";
    // The same pick the real pipeline makes (OPE-1894), cut to the test's limit.
    const urls = selectLinks(scanAllBodyUrls(bodyRaw)).read.slice(0, MAX_TEST_URLS);
    for (let i = 0; i < urls.length; i++) {
      try {
        const fetched = await step.do(
          `test-submission/url[${i}]/fetch`,
          { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "30 seconds" },
          () => submitFetch(this.env, urls[i], { sender: row.fromAddress })
        );
        // OPE-1408 — what the extractor saw, as on every URL path (first URL, like the fan-outs).
        if (i === 0)
          await this.persistExtractContextStep(
            step,
            "test-submission/persist-extract-context",
            fetched.content,
            messageRowId
          );
        const extracted = await step.do(
          `test-submission/url[${i}]/extract`,
          {
            retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
            timeout: EXTRACT_STEP_TIMEOUT,
          },
          () => submitExtract(this.env, fetched, "")
        );
        keep("page", extracted.url || urls[i], extracted.events);
      } catch {
        // A link we can't read adds nothing to the report, as on the real path.
      }
    }

    if (row.attachmentCount > 0 && row.attachmentRefs) {
      const refs = row.attachmentRefs;
      let flyers: SubmitSource[] = [];
      try {
        flyers = await step.do(
          "test-submission/ocr-attachments",
          {
            retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
            timeout: "200 seconds",
          },
          () => this.ocrAttachments(refs, messageRowId)
        );
      } catch {
        flyers = [];
      }
      for (let i = 0; i < flyers.length; i++) {
        const f = flyers[i];
        if (f.kind !== "attachment") continue;
        try {
          const extracted = await step.do(
            `test-submission/attachment[${i}]/extract`,
            {
              retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
              timeout: EXTRACT_STEP_TIMEOUT,
            },
            () => submitFreeTextExtract(this.env, f.text)
          );
          keep("flyer", null, extracted.events);
        } catch {
          // An unreadable flyer adds nothing.
        }
      }
    }

    // The body is read only when no link or flyer gave an event: a body that
    // says "here's our fair" beside a link would otherwise report it twice.
    const prose = submissionProseText(bodyRaw, stripTestTag(row.subject));
    if (found.length === 0 && bodyHasProseSubstance(stripSignature(prose))) {
      try {
        const extracted = await step.do(
          "test-submission/body/extract",
          {
            retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
            timeout: EXTRACT_STEP_TIMEOUT,
          },
          () => submitFreeTextExtract(this.env, prose)
        );
        keep("email", null, extracted.events);
      } catch {
        // No event in the prose.
      }
    }

    let items: TestReportItem[] = [];
    if (found.length > 0) {
      try {
        items = await step.do(
          "test-submission/assess",
          {
            retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
            timeout: "60 seconds",
          },
          async () => {
            const res = await mainAppFetchUrl(
              this.env,
              `${this.env.MAIN_APP_URL}/api/internal/test-submission/email`,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Internal-Key": internalKeyToSend(this.env, this.env.INTERNAL_API_KEY),
                },
                body: JSON.stringify({ events: found }),
              }
            );
            if (!res.ok) throw new Error(`test-submission assess ${res.status}`);
            const body = (await res.json()) as { items?: TestReportItem[] };
            return body.items ?? [];
          }
        );
      } catch (err) {
        // Without the engine's judgment there is no honest report to send.
        await logError(this.env.DB, {
          source: SOURCE,
          message: "test submission (OPE-1625): assess failed; no report sent",
          sessionId,
          error: err,
          context: { messageRowId, events: found.length },
        }).catch(() => {});
        return finish(false, "assess-failed");
      }
    }

    const sent = await step.do(
      "test-submission/send-report",
      { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" }, timeout: "30 seconds" },
      async () => {
        const db = getDb(this.env.DB);
        const msg = buildTestReportEmail(items, row.subject);
        const ledgerId = `test-report-${messageRowId}`;
        // A retried step must not send twice: the ledger row is written after the send.
        const [prior] = await db
          .select({ status: emailSendLedger.status })
          .from(emailSendLedger)
          .where(eq(emailSendLedger.messageId, ledgerId))
          .limit(1);
        if (prior?.status === "sent") return true;
        const held = heldSendReason(row, isAutoReplyEnabled(this.env), AUTO_REPLY_HELD_REASON);
        if (held || !this.env.EMAIL) {
          await ledgerEmailSend(db, {
            messageId: ledgerId,
            recipient: row.fromAddress,
            source: TEST_REPORT_SOURCE,
            subject: msg.subject,
            status: "stubbed",
            provider: "stub",
            error: held ?? "no EMAIL binding",
            inboundEmailId: messageRowId,
            bodyHtml: msg.html,
            bodyText: msg.text,
          });
          return false;
        }
        const headers: Record<string, string> = {};
        if (row.messageId) {
          headers["In-Reply-To"] = row.messageId;
          headers["References"] = row.messageId;
        }
        const sendRes = await this.env.EMAIL.send({
          from: DEFAULT_FROM,
          to: row.fromAddress,
          subject: msg.subject,
          html: msg.html,
          text: msg.text,
          headers,
        });
        await ledgerEmailSend(db, {
          messageId: ledgerId,
          recipient: row.fromAddress,
          source: TEST_REPORT_SOURCE,
          subject: msg.subject,
          status: "sent",
          provider: "cf-email",
          providerMessageId: sendRes?.messageId ?? null,
          inboundEmailId: messageRowId,
          bodyHtml: msg.html,
          bodyText: msg.text,
        });
        return true;
      }
    );
    return finish(sent, sent ? `report sent (${items.length} event(s))` : "report held");
  }

  private async runSubmitPipeline(
    step: WorkflowStep,
    messageRowId: string,
    instanceId: string,
    /** OPE-1505 Ask 4 — the same verdict the handlers receive via HandlerCtx. */
    senderTrust: SenderTrustTier = "unknown"
  ): Promise<HandlerResult> {
    const rowSnapshot = await step.do(
      "submit/load-row",
      { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "5 seconds" },
      async () => {
        const db = getDb(this.env.DB);
        const rows = await db
          .select({
            parsedUrl: inboundEmails.parsedUrl,
            fromAddress: inboundEmails.fromAddress,
            subject: inboundEmails.subject,
            attachmentCount: inboundEmails.attachmentCount,
            // OPE-68: JSON array of stored poster/PDF attachment refs (or
            // null). Read here so the ocr-attachments step can fetch bytes +
            // OCR them into extra submit sources.
            attachmentRefs: inboundEmails.attachmentRefs,
            // OPE-1894 — attachments refused at capture, so the per-source
            // disposition record can name them as skipped (OPE-467 vocabulary).
            attachmentSkips: inboundEmails.attachmentSkips,
            // B2: read the classifier sub-intent + body excerpt so we can
            // branch into the free-text extraction path when the sender
            // sent prose without a URL.
            classifiedSubIntent: inboundEmails.classifiedSubIntent,
            bodyTextExcerpt: inboundEmails.bodyTextExcerpt,
            // OPE-174 #2 — full body (≤50k) for free-text extraction. The excerpt
            // is only a 500-char preview; a forwarded submission's real event
            // details often fall outside it, so free-text extract must see the
            // whole body (forwarded-header-stripped inside submitFreeTextExtract).
            bodyText: inboundEmails.bodyText,
            // OPE-944 — who really wrote this content, when it was forwarded.
            // Read here so citations can record the ORIGINAL sender rather than
            // attributing an organizer's packet to whoever passed it along.
            originalSenderAddress: inboundEmails.originalSenderAddress,
            originalSenderAuth: inboundEmails.originalSenderAuth,
            // OPE-1505 — arrival time anchors the text match's "upcoming". Raw
            // unix SECONDS, not a Date: a step result must survive replay
            // serialization as the same value.
            receivedAtSec: sql<number>`${inboundEmails.receivedAt}`,
          })
          .from(inboundEmails)
          .where(eq(inboundEmails.id, messageRowId))
          .limit(1);
        if (rows.length === 0) {
          throw new NonRetryableError(`inbound_emails row not found: ${messageRowId}`);
        }
        return rows[0];
      }
    );

    const subject = rowSnapshot.subject ?? "";

    // OPE-176 roster capture MOVED (OPE-405) — it now runs after `ocr-attachments`
    // below, so it can read a roster that arrived as a PDF instead of body prose.
    // See the `submit/roster-capture` step further down.

    // ───── OPE-55 Phase 1: unified multi-source fan-out ─────────────
    // Historically the three branches below were MUTUALLY EXCLUSIVE:
    // a URL present dropped the body text; multi_url dropped free-text;
    // no-URL dropped any link. So an email carrying the same/related
    // events across a URL AND its body only ever surfaced one branch's
    // events. Generalize: extract every event-shaped signal from the
    // body prose AND every body-linked URL, dedup across them, and create
    // all surviving unique events.
    //
    // Sources = every URL from extractAllUrls (ordered first) + an
    // optional body-text pseudo-source (ordered LAST). URL-first ordering
    // is deliberate: the richer, provenance-carrying URL event is created
    // first so an identical body-prose candidate collapses against it via
    // the DB-backed dedup round-trip (cross-source dedup for free) — and
    // the surviving row keeps its sourceUrl rather than the body's url:"".
    //
    // We engage the unified path ONLY when there are >= 2 sources (body
    // WITH >= 1 URL) AND the classifier did NOT flag free_text. The
    // free_text override (GH #244) is preserved: when the classifier said
    // "prose only," trust it over a stray signature href and let the
    // body-only B2 path below run. Pure single-source cases (exactly one
    // URL, or body only) fall through to the EXISTING fast paths so their
    // behavior/replies/tests are byte-for-byte unchanged.
    // OPE-459 — read the FULL body, not the 500-char preview.
    //
    // This one line caused both halves of that ticket. `bodyTextExcerpt` is a
    // 500-character admin preview (BODY_EXCERPT_LEN); `bodyText` is the real
    // body, already capped at 50k by the handler. Multi-source URL extraction
    // ran on the preview, so for email "MV 1":
    //
    //   • the 5th link was cut mid-string at char 500 — `https://gomarthas…`
    //     became the literal text `https://go`, which `new URL()` happily
    //     parses as host `go`, producing the reported `https://go/`. There is
    //     no regex mangling a `go`-prefixed host; the string was simply
    //     truncated.
    //   • the four links that followed were never seen at all, which read as a
    //     "silent cap at 5 URLs". There is no URL cap at 5 — `extractAllUrls`
    //     is called with cap 10. They were just past character 500.
    //
    // The row snapshot has selected `bodyText` since OPE-174 for exactly this
    // reason, and the comment on that select already warns the excerpt is "only
    // a 500-char preview" — the free-text path used it, this path did not.
    const bodyTextRaw = rowSnapshot.bodyText ?? rowSnapshot.bodyTextExcerpt ?? "";
    const isFreeTextIntent = rowSnapshot.classifiedSubIntent === "free_text";
    // OPE-457 — measure PROSE, not raw length. `"https://vineyardartisans.com/"`
    // is 29 chars and used to clear this bar, so a body that was nothing but a
    // URL was handed to the LLM as an independent prose source. It invented
    // three festivals with 2024 dates, and the citation layer faithfully
    // recorded them as coming from the email body — which they did.
    //
    // The URL is already its own `kind: "url"` source in the same list, so
    // body-extracting it can contribute nothing that source does not. Cutting
    // it removes hallucination surface without trading away any recall.
    // OPE-1123 — the prose we EXTRACT from: a reply's quoted transcript is
    // prior correspondence, not a source (see `submissionProseText` for the
    // guards that keep a forward's payload). URL discovery below still reads the
    // whole body — a link is a link wherever it sits.
    const bodyProseText = submissionProseText(bodyTextRaw, subject);
    const bodyHasSubstance = bodyHasProseSubstance(stripSignature(bodyProseText));
    // OPE-1894 — every link in the body, then the ones we open: all of them up
    // to the cap, the likeliest event pages first beyond it.
    const scannedBodyUrls = scanAllBodyUrls(bodyTextRaw);
    const linkSelection = selectLinks(scannedBodyUrls);
    // OPE-1591 — a shared Google AI answer is not a source and is never fetched.
    // Left out by selectLinks, before any path can pick it up. When it was the only link,
    // the row routes as a no-URL submission: the text match and any body prose
    // still get their chance, and the reply is chosen at send (decideLinkReply).
    const bodyUrls = linkSelection.read;
    const routingParsedUrl = isAiAnswerLink(rowSnapshot.parsedUrl) ? null : rowSnapshot.parsedUrl;
    const aiAnswerLink = isAiAnswerLink(rowSnapshot.parsedUrl)
      ? rowSnapshot.parsedUrl
      : (scannedBodyUrls.find((s) => isAiAnswerLink(s.url))?.url ?? null);
    const aiAnswerLinkOnly =
      aiAnswerLink !== null && bodyUrls.length === 0 && routingParsedUrl === null;

    // ───── OPE-68: OCR poster/PDF attachments into extra submit sources ─────
    // When the receive-time capture stored image/PDF attachments (attachmentRefs
    // present), OCR each via env.AI.toMarkdown and turn any non-trivial markdown
    // into an `attachment` source. When there's at least one such source we route
    // EVERYTHING (body prose + body URLs + attachments) through the unified
    // multi-source fan-out so the poster's event dedups against any body/URL
    // event and all uniques get created. GRACEFUL: the OCR step never throws (it
    // returns [] on any failure), so an OCR/R2/AI miss falls straight through to
    // the pre-OPE-68 branches below. Only runs when attachments were actually
    // stored, so existing no-attachment flows are byte-for-byte unchanged.
    let attachmentSources: SubmitSource[] = [];
    if (rowSnapshot.attachmentCount > 0 && rowSnapshot.attachmentRefs) {
      const refsJson = rowSnapshot.attachmentRefs;
      const ocrStartedAt = Date.now();
      // OPE-954 — attachments are ENRICHMENT. If this step fails for any reason
      // (the 1 MiB step-result cap was the first; `ocrAttachments` now bounds its
      // result so it should not recur), the run continues with the body and URL
      // sources rather than dying with extract-failed. Losing a whole submission
      // to an image-OCR problem was the wrong failure mode.
      let ocrError: string | null = null;
      try {
        attachmentSources = await step.do(
          "ocr-attachments",
          // OPE-189 — the old 60s step timeout EQUALLED the AI binding's own 60s
          // timeout, so a single cold-start toMarkdown timeout consumed the whole
          // step budget and the (successful) warm retry was stranded. ocrAttachments
          // now retries transient failures in-place (MAX_OCR_ATTEMPTS), so the step
          // budget must cover several ~60s attempts; step-level retry stays as an
          // outer backstop.
          {
            retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
            timeout: "200 seconds",
          },
          () => this.ocrAttachments(refsJson, messageRowId)
        );
      } catch (err) {
        ocrError = err instanceof Error ? err.message : String(err);
        attachmentSources = [];
        await logError(getDb(this.env.DB), {
          level: "error",
          source: "mcp:workflow:ocr-attachments",
          message: `ocr-attachments step failed; continuing without attachment sources: ${ocrError}`,
          error: err,
        }).catch(() => {});
      }
      // OPE-501 — the step that could not be answered for. "Ran and produced
      // nothing" and "never ran" are different defects with different fixes, and
      // the output row cannot tell them apart.
      //
      // OPE-954 — plus the bytes it carried, so a run approaching the step-result
      // cap is visible BEFORE it is fatal.
      const textBytesOut = new TextEncoder().encode(JSON.stringify(attachmentSources)).length;
      await recordWorkflowStep(getDb(this.env.DB), {
        instanceId,
        workflowName: "inbound-email",
        inboundEmailId: messageRowId,
        stepName: "ocr-attachments",
        status: ocrError ? "failed" : "ok",
        detail: {
          attachments_claimed: rowSnapshot.attachmentCount,
          sources_produced: attachmentSources.length,
          text_bytes_out: textBytesOut,
          budget_bytes: OCR_STEP_BUDGET_BYTES,
          ...(ocrError ? { error: ocrError.slice(0, 300) } : {}),
        },
        durationMs: Date.now() - ocrStartedAt,
      });
      if (ocrError) {
        // OPE-1954 review — the whole step failed (e.g. two attachments each
        // timing out past the step budget), so no per-attachment record was
        // stored and the deferred retry cannot select anything. Flag the email
        // so a human can salvage the stored attachments instead.
        try {
          await step.do(
            "ocr-attachments/failed-flag",
            { retries: { limit: 2, delay: "5 seconds", backoff: "constant" } },
            async () => {
              // SET only — never clears an operator's own flag.
              await getDb(this.env.DB)
                .update(inboundEmails)
                .set({ flaggedForReview: 1 })
                .where(eq(inboundEmails.id, messageRowId));
              return { flagged: true };
            }
          );
        } catch {
          // The step failure is already logged above; the flag is best-effort.
        }
      } else {
        attachmentSources = [
          ...attachmentSources,
          ...(await this.deferredOcrRetry(step, instanceId, messageRowId, refsJson)),
        ];
      }
    } else {
      // The other half of the same question, and the reason this table exists:
      // a SKIP recorded as deliberately as a run.
      await recordWorkflowStep(getDb(this.env.DB), {
        instanceId,
        workflowName: "inbound-email",
        inboundEmailId: messageRowId,
        stepName: "ocr-attachments",
        status: "skipped",
        detail: {
          reason:
            rowSnapshot.attachmentCount === 0
              ? "no attachments on the email"
              : "attachment_count > 0 but attachment_refs is empty — nothing was stored at receive time (see OPE-467)",
          attachments_claimed: rowSnapshot.attachmentCount,
        },
      });
    }

    // ───── OPE-176 roster capture, now attachment-aware (OPE-405) ──────────
    //
    // STAGE FOR REVIEW ONLY (John's call 2026-07-13): no vendor is created or
    // linked here. An operator applies the roster by hand from
    // /admin/inbound-emails. Fail-soft; never blocks the pipeline.
    //
    // Moved below `ocr-attachments` deliberately. It used to run earlier and read
    // ONLY `body_text`, so a roster that arrived as a PDF was invisible — while
    // the OCR'd text of that very PDF was being computed a few lines later and
    // used solely for EVENT extraction. The chamber's 34-spot Winthrop artist
    // list sat unread for 12 days that way, with the event showing 0 vendors.
    //
    // It also returned silently on zero, which is why nobody noticed. Now every
    // outcome is logged with what was examined and why it was empty — OPE-189's
    // lesson that an unlogged no-op survives indefinitely.
    await step.do(
      "submit/roster-capture",
      { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
      async () => {
        const db = getDb(this.env.DB);
        try {
          const [row] = await db
            .select({ bodyText: inboundEmails.bodyText })
            .from(inboundEmails)
            .where(eq(inboundEmails.id, messageRowId))
            .limit(1);

          // Body first (the OPE-176 shape), then each OCR'd attachment. First
          // source with a confident roster wins; a placement PDF and a body list
          // are the same roster twice, not two rosters.
          const candidates: Array<{ source: string; text: string }> = [
            { source: "body", text: row?.bodyText ?? "" },
            ...attachmentSources.map((s, i) => ({
              source: `attachment:${i}`,
              text: s.kind === "attachment" ? s.text : "",
            })),
          ];

          let found: { source: string; entries: RosterEntry[] } | null = null;
          for (const c of candidates) {
            const entries = detectRosterEntries(c.text);
            if (entries.length > 0) {
              found = { source: c.source, entries };
              break;
            }
          }

          // Logged on BOTH outcomes. "0 names from 2 attachments" is the line
          // that would have surfaced this in a day instead of twelve.
          await logError(db, {
            level: "info",
            source: "mcp:workflow:roster-capture",
            message: found
              ? `roster detected: ${found.entries.length} entries from ${found.source}`
              : `no roster detected across ${candidates.length} source(s)`,
            context: {
              messageRowId,
              attachmentCount: rowSnapshot.attachmentCount,
              ocrSources: attachmentSources.length,
              bodyChars: (row?.bodyText ?? "").length,
              matchedSource: found?.source ?? null,
              entryCount: found?.entries.length ?? 0,
            },
          });

          // OPE-405 item 2 — no roster captured, but did the PROSE say there
          // was one? `34b06089` was scored `new_event` @0.90 carrying three
          // tells at once and nothing recorded that they fired, so the miss was
          // invisible. Flag + log rather than reroute: this makes the gap
          // countable, which is the precondition for changing routing.
          if (!found) {
            const tells = detectRosterTells(subject, row?.bodyText ?? "", rowSnapshot.fromAddress);
            if (hasRosterSuspicion(tells)) {
              await logError(db, {
                level: "warn",
                source: "mcp:workflow:roster-capture",
                message: `roster SUSPECTED but none captured: ${tells.matched.join(", ")}`,
                context: {
                  messageRowId,
                  tells: tells.matched,
                  addressCount: tells.addressCount,
                  attachmentCount: rowSnapshot.attachmentCount,
                  ocrSources: attachmentSources.length,
                },
              });
              await db
                .update(inboundEmails)
                .set({ flaggedForReview: 1 })
                .where(eq(inboundEmails.id, messageRowId));
            }
            return;
          }

          await db.insert(adminActions).values({
            action: "roster.detected",
            actorUserId: null,
            targetType: "inbound_email",
            targetId: messageRowId,
            payloadJson: JSON.stringify({
              count: found.entries.length,
              source: found.source,
              // `names` kept for the existing operator view; `entries` carries the
              // booth number + craft, which is what makes a personal-name roster
              // reconcilable against the map later.
              names: found.entries.map((e) => e.name),
              entries: found.entries,
              fromAddress: rowSnapshot.fromAddress,
            }),
            createdAt: new Date(),
          });
          await db
            .update(inboundEmails)
            .set({ flaggedForReview: 1 })
            .where(eq(inboundEmails.id, messageRowId));
        } catch (err) {
          await logError(db, {
            source: "mcp:workflow:roster-capture",
            message: "roster capture failed",
            error: err,
            context: { messageRowId },
          });
        }
      }
    );

    // OPE-1894 — one disposition per source, written BEFORE any branch returns,
    // so every routed email has the record whichever path it takes. The
    // multi-source fan-out overwrites the `attempted` entries with outcomes.
    const sourceDispositions = buildSourceDispositions({
      scanned: scannedBodyUrls,
      isFreeTextIntent,
      bodyUsed: isFreeTextIntent || bodyHasSubstance,
      attachmentRefs: safeParseArray<{ name: string; ocrSkipped?: boolean }>(
        rowSnapshot.attachmentRefs
      ),
      attachmentSkips: safeParseArray<{ name: string; reason: string }>(
        rowSnapshot.attachmentSkips
      ),
      ocrSourceNames: attachmentSources.flatMap((s) => (s.kind === "attachment" ? [s.name] : [])),
    });
    await this.persistSourceDispositions(
      step,
      "submit/record-source-dispositions",
      messageRowId,
      sourceDispositions
    );

    // OPE-537 — the attachment branch below returns, so it never reaches the
    // decline record. Captured here so that record cannot misreport a run
    // that DID fan out as a skip.
    const hasAttachmentSources = attachmentSources.length > 0;

    if (attachmentSources.length > 0) {
      const sources: SubmitSource[] = [];
      // Body-linked URLs first (URL-first ordering — richer provenance wins the
      // dedup collapse), unless the classifier said "prose only".
      if (!isFreeTextIntent) {
        sources.push(...bodyUrls.map((url): SubmitSource => ({ kind: "url", url })));
      }
      // Then the body prose pseudo-source when it carries substance.
      if (bodyHasSubstance) sources.push({ kind: "body", text: bodyProseText });
      // Then the OCR'd attachments (ordered last, same as the body pseudo-source
      // rationale — provenance-carrying URL/body events created first).
      sources.push(...attachmentSources);
      // A prose-only email opened none of its links, so the cap skipped none.
      const links = isFreeTextIntent ? NO_LINKS : linkSelection;
      return await this.runMultiSourcePipeline(
        step,
        sources,
        subject,
        rowSnapshot.fromAddress,
        true, // hasAttachments — attachments were present + OCR'd
        links,
        bodyProseText,
        messageRowId,
        instanceId,
        sourceDispositions
      );
    }

    // OPE-537 — record the DECLINE, the way ocr-attachments does.
    //
    // This branch has three conditions and used to record nothing when it
    // declined, so from the outside "no fanout because the body carried no
    // prose" and "fanout ran and crashed" were the same observation: an
    // absent step row. `recordWorkflowStep({stepName:"multi-source-fanout"})`
    // lives INSIDE runMultiSourcePipeline, so the record exists if and only
    // if the method is called — the skip had nowhere to be written.
    //
    // That is why the Vermont Crafters Expo failure took a ticket to
    // diagnose rather than a glance: the one artifact that would have named
    // the cause was structurally incapable of existing.
    // OPE-537 fix 2 — a URL is a source ON ITS OWN.
    //
    // The gate below used to read `!isFreeTextIntent && bodyHasSubstance &&
    // bodyUrls.length >= 1`, which made body prose a precondition for fanning
    // out over URLS. An email whose entire body is one bare URL therefore
    // declined the fanout and fell through to the single-URL submit path —
    // the Vermont Crafters Expo failure. The prose requirement belongs to the
    // body PSEUDO-SOURCE, not to the decision to fan out at all.
    //
    // The attachment branch above (`attachmentSources.length > 0`) already had
    // this shape: it pushes URL sources on `!isFreeTextIntent`, and pushes the
    // body source only `if (bodyHasSubstance)`. The two branches disagreed;
    // this makes the no-attachment branch match the one that was right.
    //
    // ⚠️ Kept as ONE const deliberately. The decline record and the execution
    // branch must be exact complements — computed separately they can drift,
    // and the failure mode of drift is a run that records a skip, or a skip
    // that records nothing, which is the class of bug this whole ticket is.
    const shouldFanOut = !isFreeTextIntent && bodyUrls.length >= 1;

    if (!shouldFanOut && !hasAttachmentSources) {
      await recordWorkflowStep(getDb(this.env.DB), {
        instanceId,
        workflowName: "inbound-email",
        inboundEmailId: messageRowId,
        stepName: "multi-source-fanout",
        status: "skipped",
        detail: {
          // Each condition reported separately: the caller needs to know WHICH
          // one declined, not merely that one did.
          free_text_intent: isFreeTextIntent,
          body_has_prose_substance: bodyHasSubstance,
          body_url_count: bodyUrls.length,
          body_chars: bodyTextRaw.length,
        },
      }).catch(() => {
        // Cosmetic-failsoft, like every other observability write in this
        // workflow: losing the record must not cost the submission.
      });
    }

    if (shouldFanOut) {
      const sources: SubmitSource[] = [
        ...bodyUrls.map((url): SubmitSource => ({ kind: "url", url })),
      ];
      // The body pseudo-source joins only when it actually carries prose.
      // A bare-URL body contributes nothing but the URL already in `sources`;
      // adding it as a "body" source would hand the extractor a copy of the
      // URL string as if it were page content — which is how the fabricated
      // description got written in the first place.
      if (bodyHasSubstance) sources.push({ kind: "body", text: bodyProseText });
      return await this.runMultiSourcePipeline(
        step,
        sources,
        subject,
        rowSnapshot.fromAddress,
        rowSnapshot.attachmentCount > 0,
        linkSelection,
        bodyProseText,
        messageRowId,
        instanceId,
        sourceDispositions
      );
    }

    // B1 multi-URL branch — classifier flagged the email as containing
    // multiple distinct event URLs. Fan out sequentially: each URL runs
    // through fetch+extract+dedup+submit independently, results combine
    // into a single 'ok-multi' reply at the end. Falls back to normal
    // single-URL path if multi-URL extraction yields zero or one URL
    // (e.g. classifier mislabeled or all candidates failed cleanUrl).
    // OPE-1894 — read the FULL body, never the 500-char preview (the OPE-459
    // truncation). This branch is unreachable today — `shouldFanOut` has
    // already returned for any non-free-text body carrying a URL — but if a
    // routing change ever revives it, it must not come back on the preview.
    if (rowSnapshot.classifiedSubIntent === "multi_url" && bodyTextRaw) {
      if (bodyUrls.length >= 2) {
        return await this.runMultiUrlPipeline(
          step,
          bodyUrls,
          subject,
          rowSnapshot.fromAddress,
          rowSnapshot.attachmentCount > 0,
          linkSelection,
          messageRowId,
          bodyTextRaw
        );
      }
    }

    // B2 free-text branch — fires when there's no real event URL but the
    // classifier identified the body as a usable prose event description.
    //
    // Classifier override (GH #244, 2026-05-26): treat as no-URL even when
    // pickPrimaryUrl found a URL, IF the classifier flagged the email as
    // free_text. pickPrimaryUrl can latch onto signature/footer hrefs in
    // HTML bodies — when classifier said "no event URL here," trust it
    // over the regex. The analyst's case: full event prose in body, a
    // signature link in the HTML → workflow used to route through the
    // URL-fetch path and reply with the "couldn't extract from the page
    // you linked" template even though the user pasted full details.
    const isFreeText = rowSnapshot.classifiedSubIntent === "free_text";
    // OPE-537 — the THIRD raw-length prose bar, found by the test written for
    // the other two. `> 20` characters is cleared by any bare URL, and this
    // flag gates `submitFreeTextExtract` on the B2 free-text branch — so a
    // URL-only body classified `free_text` would be handed to the extractor as
    // prose exactly as the Vermont Crafters Expo body was on the fetch-failure
    // branch. Same defect, one branch over; fixed here rather than left for a
    // fourth ticket to find.
    //
    // Note this reads `bodyTextExcerpt` (a 500-char preview) while the
    // extraction below deliberately uses the full `bodyText` (OPE-174 #2). The
    // gate stays on the excerpt: it only decides whether prose EXISTS, and the
    // first 500 characters answer that.
    const hasBodyText = bodyHasProseSubstance(
      stripSignature(stripForwardedPreamble(rowSnapshot.bodyTextExcerpt ?? ""))
    );
    const noUrlOrFreeText = !routingParsedUrl || isFreeText;
    // OPE-1057 — a NULL sub-intent means the classifier never ran, not that it
    // ruled the body out. The trusted fast path skips the classifier, so on
    // that path `isFreeText` was false for every message and a trusted sender's
    // body-only event ("This Saturday, Sep 19 is the Alexander Hamfest at …")
    // was dropped with a "please send a link" reply that an unknown sender with
    // the same body would not have received.
    //
    // Only NULL is widened. A classifier that RAN and chose another sub-intent
    // is still honoured, and the prose-substance gate below is unchanged, so a
    // signature-only or bare-URL body still gets `no-url` (OPE-457/OPE-537).
    const classifierSkipped = rowSnapshot.classifiedSubIntent == null;
    if (noUrlOrFreeText) {
      // OPE-1505 — which listed event is this email about, read from its text
      // alone? Runs on EVERY no-URL submission, before and independent of the
      // AI extraction, and records its candidates either way (Ask 5). On
      // 01ad5525 the extraction timed out and no match was ever attempted.
      const textMatch = await this.textMatchStep(step, instanceId, messageRowId, rowSnapshot);
      // OPE-1505 Ask 4 — what the enrich step did, for the trusted-sender reply.
      let textMatchEnrich: { applied: string[]; staged: boolean } | null = null;
      // Track whether we actually attempted prose extraction so the
      // fallback reply distinguishes "tried, didn't extract enough" from
      // "nothing to try." Drives `no-url-prose-failed` vs `no-url` below.
      let attemptedProse = false;
      // OPE-1591 — prose beside an AI answer link used to reach the extractor
      // through the fan-out, which that link no longer enters.
      if ((isFreeText || classifierSkipped || aiAnswerLinkOnly) && hasBodyText) {
        attemptedProse = true;
        if (!isFreeText) {
          // Countable: this attempt exists only because no classifier ran, or
          // because an AI answer link was the only link.
          await recordWorkflowStep(getDb(this.env.DB), {
            instanceId,
            workflowName: "inbound-email",
            inboundEmailId: messageRowId,
            stepName: "submit/free-text-gate",
            status: "ok",
            detail: {
              reason: classifierSkipped ? "classifier_skipped" : "ai_answer_link_only",
              classified_sub_intent: rowSnapshot.classifiedSubIntent,
            },
          }).catch(() => {});
        }
        // Best-effort: if extraction fails to produce a viable event, we
        // fall back to the prose-failed reply rather than send a confusing
        // partial result. The minimum-fields gate inside the workflow
        // (name + (startDate OR venueName)) catches near-empty outputs.
        //
        // OPE-1057 rework — this branch used to swallow its failure in a bare
        // `catch {}` and write nothing, so "ran and failed" was indistinguishable
        // from "never ran". Inbound 01ad5525 (2026-10-14, a forwarded Grange
        // craft fair, classifier `free_text` 0.9) DID reach this step: the
        // extract route logged a 20000 ms Workers AI timeout for its 1,470-char
        // prose, the deterministic salvage found no name, the route failed
        // closed, and the reply was `no-url-prose-failed` — with no record of
        // why. Every attempt now writes one `submit/free-text-extract` row
        // carrying the outcome and the failure token.
        //
        // A Workers AI TIMEOUT gets exactly one more attempt. In prod (2026-10-
        // 03 → 10-15) the same ~1,000-char content took 8.4 s on one call and
        // timed out at 20 s on the call before it: the timeout is tail latency,
        // not a content problem, so a second draw usually answers. Any other
        // failure (zero events, 4xx, network) is not retried — a retry cannot
        // change it. `submitFreeTextExtract` throws NonRetryableError, so the
        // step's own `retries` never fires; the retry is a separately named,
        // deterministic step.
        const proseForExtract = submissionProseText(
          rowSnapshot.bodyText ?? rowSnapshot.bodyTextExcerpt ?? "",
          subject
        );
        const extractStepOpts = {
          retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
          timeout: EXTRACT_STEP_TIMEOUT,
        } as const;
        let extracted: import("../email-handlers/submit.js").SubmitExtractResult | null = null;
        let extractError: unknown = null;
        let attempts = 0;
        for (const label of FREE_TEXT_EXTRACT_STEP_LABELS) {
          attempts++;
          try {
            // OPE-174 #2 — full body (not the 500-char excerpt) so a forwarded
            // submission's event details below the fold are extractable.
            extracted = await step.do(label, extractStepOpts, () =>
              submitFreeTextExtract(this.env, proseForExtract)
            );
            extractError = null;
            break;
          } catch (e) {
            extractError = e;
            if (classifyExtractFailure(e) !== "ai-timeout") break;
          }
        }
        const hasMinFields =
          !!extracted &&
          !!extracted.event.name &&
          (!!extracted.event.startDate || !!extracted.event.venueName);
        await recordWorkflowStep(getDb(this.env.DB), {
          instanceId,
          workflowName: "inbound-email",
          inboundEmailId: messageRowId,
          stepName: "submit/free-text-extract",
          status: hasMinFields ? "ok" : "failed",
          detail: {
            gate: isFreeText
              ? "classifier_free_text"
              : classifierSkipped
                ? "classifier_skipped"
                : "ai_answer_link_only",
            outcome: hasMinFields
              ? "drafted"
              : extracted
                ? "insufficient-fields"
                : "extract-failed",
            attempts,
            prose_chars: proseForExtract.length,
            ...(extracted
              ? {
                  events_returned: extracted.totalEventsDetected ?? 1,
                  has_name: !!extracted.event.name,
                  has_start_date: !!extracted.event.startDate,
                  has_venue: !!extracted.event.venueName,
                }
              : {
                  fail_reason: classifyExtractFailure(extractError),
                  error: pipelineErrorMessage(extractError).slice(0, 300),
                }),
          },
        }).catch(() => {});
        if (extracted && hasMinFields) {
          const res = await this.submitExtractedEvent(
            step,
            extracted,
            subject,
            rowSnapshot.fromAddress,
            rowSnapshot.attachmentCount > 0,
            null, // no fetch happened on free-text path
            messageRowId,
            true, // OPE-185 — drafted from body prose → ok-low-body-extract reply
            // OPE-465 — the body IS the source on this path.
            [rowSnapshot.bodyText ?? rowSnapshot.bodyTextExcerpt ?? ""],
            senderTrust
          );
          return await this.provenanceAfterSubmit(
            step,
            "submit/free-text",
            instanceId,
            messageRowId,
            extracted,
            res,
            bodyProseText,
            {
              source: { kind: "body", text: proseForExtract },
              fromAddress: rowSnapshot.fromAddress,
            }
          );
        }
        // Not enough to draft — fall through to the prose-failed reply (closes
        // GH #244's wrong-template path). The row stays for /admin triage.
        //
        // OPE-1505 — but if the TEXT named an event we list, the email is about
        // that listing, and its content is not lost: hand the match to
        // enrich-on-match (staging only, never writes `events`) and flag the row
        // so a human sees an organizer email the extractor could not read.
        if (textMatch?.outcome === "matched" && textMatch.matched) {
          // OPE-1506 — the extraction failed, so the only fields this email
          // can contribute are the organizer's own visitor sentences, read
          // deterministically (verbatim by construction) from the body.
          const textMatchEvent: Record<string, unknown> = {
            ...((extracted?.event ?? {}) as unknown as Record<string, unknown>),
          };
          if (!textMatchEvent.visitorFacts) {
            textMatchEvent.visitorFacts = findVisitorFacts(proseForExtract);
          }
          textMatchEnrich = await this.stageEnrichBestEffort(step, "submit/text-match-enrich", {
            existingEventId: textMatch.matched.id,
            url: null,
            event: textMatchEvent,
            matchType: "text_match",
            path: "text-match",
            inboundEmailId: messageRowId,
            fromAddress: rowSnapshot.fromAddress,
          });
          try {
            await step.do(
              "submit/text-match-flag",
              { retries: { limit: 2, delay: "5 seconds", backoff: "constant" } },
              async () => {
                // SET only — never clears an operator's own flag.
                await getDb(this.env.DB)
                  .update(inboundEmails)
                  .set({ flaggedForReview: 1 })
                  .where(eq(inboundEmails.id, messageRowId));
                return { flagged: true };
              }
            );
          } catch (e) {
            // Fail-soft, like the staging above: a flag hiccup must not cost
            // the sender their reply.
            await logError(getDb(this.env.DB), {
              source: "mcp:workflow:text-match-flag",
              message: "text-match review flag failed",
              error: e,
            }).catch(() => {});
          }
        }
      } else {
        // The decline is recorded too, under the same step name, so every run
        // that enters this branch leaves exactly one row — the heartbeat probe
        // `free-text-extract-record` counts on it (a skip is evidence, OPE-501).
        await recordWorkflowStep(getDb(this.env.DB), {
          instanceId,
          workflowName: "inbound-email",
          inboundEmailId: messageRowId,
          stepName: "submit/free-text-extract",
          status: "skipped",
          detail: {
            reason: !hasBodyText ? "no_prose_substance" : "classifier_chose_other",
            classified_sub_intent: rowSnapshot.classifiedSubIntent,
          },
        }).catch(() => {});
      }
      // OPE-453 — this branch is reached when there is no URL **or** when the
      // classifier said `free_text` (the GH #244 override, which deliberately
      // ignores a signature/footer link for ROUTING). That override is right,
      // but the reply copy then asserted the link did not exist. When
      // `parsed_url` is populated, "we couldn't find a link" is simply false —
      // and false in the direction that blames the sender for our failure.
      const linkForReply = rowSnapshot.parsedUrl ?? aiAnswerLink;
      const noUrlKind: ReplyKind = chooseNoUrlReplyKind({
        parsedUrl: linkForReply,
        attemptedProse,
      });
      // OPE-1505 Ask 4 — a trusted sender is never asked for the fields back.
      const trustedReply = chooseTrustedNoUrlReply({
        replyKind: noUrlKind,
        trusted: senderTrust === "trusted",
        matched: textMatch?.outcome === "matched" && textMatch.matched ? textMatch.matched : null,
        applied: textMatchEnrich?.applied ?? [],
        staged: textMatchEnrich?.staged ?? false,
      });
      return {
        replyKind: trustedReply?.replyKind ?? noUrlKind,
        replyParams: {
          subject,
          hasAttachments: rowSnapshot.attachmentCount > 0,
          ...(linkForReply ? { attemptedUrl: linkForReply } : {}),
          // OPE-1591 — an id, not a name: the send step decides whether this
          // event's page is public before the copy may link to it.
          ...(aiAnswerLinkOnly && textMatch?.outcome === "matched" && textMatch.matched
            ? { textMatchedEventId: textMatch.matched.id }
            : {}),
          ...trustedReply?.replyParams,
        },
        status: "replied",
        // OPE-174 — record why we bounced so URL-less submissions are visible in
        // source-quality telemetry (was NULL on this branch before).
        extractFailReason: attemptedProse ? "prose-extract-failed" : "no-fetchable-url",
      };
    }

    // Control-flow guarantee: the noUrlOrFreeText if-block above returns
    // when parsedUrl is null. TS doesn't narrow through the derived
    // boolean, so assert here. Closes a typecheck regression from PR #253
    // (the classifier-override change made the narrowing less direct).
    const url = routingParsedUrl as string;

    let fetched: SubmitFetchResult;
    try {
      fetched = await step.do(
        "submit/fetch-url",
        // 30s timeout (was 20s before A5) — Browser Rendering's managed
        // headless Chrome can take 5–15s on first-cold-Chrome on top of the
        // standard fetch's own 15s budget. drizzle/0078 tracks which path won.
        {
          retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
          timeout: "30 seconds",
        },
        () => submitFetch(this.env, url, { sender: rowSnapshot.fromAddress })
      );
    } catch (fetchErr) {
      // OPE-193 — before bouncing to body-extract, for a known share/redirect
      // host (share.google / g.co / youtu.be / fb.me) the initial fetch 429s
      // because the host rate-limits server-side fetchers before redirecting.
      // Try ONE manual-redirect hop with a browser UA to the real target page
      // and, if it fetches, hand it back to the normal URL path below (richer +
      // higher-confidence than the forwarded body prose). Strictly additive:
      // any failure leaves `recovered` null and we fall through to OPE-185.
      let recovered: SubmitFetchResult | null = null;
      if (isShareRedirectHost(url)) {
        try {
          const resolvedUrl = await step.do(
            "submit/resolve-share-redirect",
            {
              retries: { limit: 1, delay: "5 seconds", backoff: "constant" },
              timeout: "20 seconds",
            },
            () => resolveShareRedirect(url)
          );
          if (resolvedUrl) {
            recovered = await step.do(
              "submit/fetch-resolved-url",
              {
                retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
                timeout: "30 seconds",
              },
              () => submitFetch(this.env, resolvedUrl, { sender: rowSnapshot.fromAddress })
            );
          }
        } catch {
          // Redirect resolve or resolved-URL fetch failed — fall through below.
          recovered = null;
        }
      }

      if (!recovered) {
        // OPE-185 — the URL couldn't be fetched (e.g. share.google / short-links
        // return HTTP 429 to server-side fetchers). If the body carries substantive
        // prose, DRAFT the event from it (PENDING, ok-low-body-extract reply) instead
        // of bouncing. Falls through to the original bounce when there's no usable
        // prose. Failsoft: any hiccup in the fallback re-throws the original error.
        const rawBody = submissionProseText(
          rowSnapshot.bodyText ?? rowSnapshot.bodyTextExcerpt ?? "",
          subject
        );
        // OPE-537 — measure PROSE, not raw characters.
        //
        // This was `stripSignature(stripForwardedPreamble(rawBody)).trim().length > 40`,
        // and that is the exact bar OPE-457 already removed one gate over. Its
        // comment at the `bodyHasSubstance` definition says so in as many
        // words: "measure PROSE, not raw length. `https://vineyardartisans.com/`
        // is 29 chars and used to clear this bar, so a body that was nothing
        // but a URL was handed to the LLM as an independent prose source. It
        // invented three festivals with 2024 dates."
        //
        // OPE-457 converted the definition at :1193 and left this call site on
        // raw length, so the two gates disagreed about the same string:
        //
        //     body = "https://…/vermont-crafters-expo/2026-11-07/\n\n"  (76 chars)
        //     bodyHasProseSubstance -> false   (blocks multi-source-fanout)
        //     raw length 74 > 40    -> true    (admits THIS path)
        //
        // So a bare-URL email whose fetch 403'd fell through to here, the URL
        // was handed to the extractor as prose, and it produced an event
        // invented entirely from the URL string — name from the slug, date
        // from the path segment, and a fluent description that stated the
        // OPPOSITE of what the page said. Stored PENDING, replied to as a
        // success, no citations, no source_url.
        //
        // Sharing one definition is the fix. A body with no prose now bounces
        // as a fetch failure, which is recoverable; a fabricated description
        // that survives a human skim at approval is not.
        if (bodyHasProseSubstance(stripSignature(stripForwardedPreamble(rawBody)))) {
          try {
            const extracted = await step.do(
              "submit/fetch-fail-body-extract",
              {
                retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
                timeout: EXTRACT_STEP_TIMEOUT,
              },
              () => submitFreeTextExtract(this.env, rawBody)
            );
            const hasMinFields =
              !!extracted.event.name &&
              (!!extracted.event.startDate || !!extracted.event.venueName);
            if (hasMinFields) {
              const res = await this.submitExtractedEvent(
                step,
                extracted,
                subject,
                rowSnapshot.fromAddress,
                rowSnapshot.attachmentCount > 0,
                null, // no successful fetch — this is a body-prose draft
                messageRowId,
                true, // OPE-185 — drafted from body prose → ok-low-body-extract reply
                [rawBody], // OPE-465 — the body IS the source on this path
                senderTrust
              );
              return await this.provenanceAfterSubmit(
                step,
                "submit/fetch-fail-body",
                instanceId,
                messageRowId,
                extracted,
                res,
                bodyProseText,
                { source: { kind: "body", text: rawBody }, fromAddress: rowSnapshot.fromAddress }
              );
            }
            // Prose present but not enough to draft — record the reason, then bounce.
            await this.recordExtractFailReason(messageRowId, "prose-insufficient");
          } catch {
            // Body extract itself failed — fall through to the original fetch bounce.
          }
        }
        throw fetchErr;
      }

      // Share-redirect recovery succeeded — continue the normal URL path with
      // the real page in place of the un-fetchable share link.
      fetched = recovered;
    }

    // K7.4 (analyst, 2026-05-31): persist what we're about to send to the
    // AI extractor BEFORE the AI call, so we can tell what the AI saw even
    // when extraction fails. OPE-1408 — shared with both fan-outs via
    // persistExtractContextStep; this path alone owning the writer is why it
    // went silent once OPE-537 routed bare-URL email into the fan-out.
    await this.persistExtractContextStep(
      step,
      "submit/persist-extract-context",
      fetched.content,
      messageRowId
    );

    // K1 (analyst, 2026-05-29 PM): when AI extraction on the fetched URL
    // returns zero events, fall back to extracting from the email body
    // itself rather than replying extract-failed. Catches the case where
    // the parsedUrl was a tracking redirect or registration page that
    // slipped the host denylist (url-denylist.ts). The fallback is
    // step-scoped so its retry budget is independent of the failed URL-
    // extract step; the existing mark-done logic records
    // extraction_method='free-text' on the inbound_emails row, which
    // distinguishes the fallback path from a clean URL extract for the
    // /admin/source-quality dashboard.
    //
    // D1 (analyst, 2026-05-29 PM): the primary path passes bodyTextExcerpt
    // through to submitExtract so the AI can prefer body dates over the
    // linked page's (e.g. jotform vendor-application's season-start
    // template date). bodyTextExcerpt can be null on some intent paths
    // — coerce to empty string for older-deploy-compat.
    let extracted;
    // OPE-1952 — set when the zero-events fallback read the body instead.
    let fallbackBodyText: string | null = null;
    try {
      extracted = await step.do(
        "submit/ai-extract",
        // limit:1 — audit doc found Workers AI load-timeouts don't recover
        // on tight retries; submitExtract throws NonRetryableError anyway.
        {
          retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
          timeout: EXTRACT_STEP_TIMEOUT,
        },
        () => submitExtract(this.env, fetched, rowSnapshot.bodyTextExcerpt ?? "")
      );
    } catch (e) {
      // K7.4 (analyst, 2026-05-31): classify the failure into a small
      // bucket and persist to inbound_emails.extract_fail_reason so
      // /admin/source-quality can show the failure-mode distribution
      // separately from raw error strings (which are long, varied, and
      // hard to GROUP BY). Best-effort write — if D1 hiccups here we
      // still proceed to body fallback / rethrow.
      const failReason = classifyExtractFailure(e);
      await step.do(
        "submit/persist-extract-fail-reason",
        { retries: { limit: 1, delay: "2 seconds", backoff: "constant" }, timeout: "5 seconds" },
        async () => {
          try {
            const db = getDb(this.env.DB);
            await db
              .update(inboundEmails)
              .set({ extractFailReason: failReason })
              .where(eq(inboundEmails.id, messageRowId));
          } catch (writeErr) {
            await logError(getDb(this.env.DB), {
              source: "mcp:workflow:persist-extract-fail-reason",
              message: "extract-fail-reason persist failed",
              error: writeErr,
            });
          }
        }
      );

      // OPE-1316 — not `instanceof NonRetryableError` + `startsWith`: neither
      // survives the step boundary, so this fallback never fired.
      const isZeroEvents = isZeroEventsFailure(e);
      const bodyText = rowSnapshot.bodyTextExcerpt;
      if (!isZeroEvents || !bodyText || bodyText.trim().length === 0) throw e;
      extracted = await step.do(
        "submit/free-text-fallback",
        {
          retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
          timeout: EXTRACT_STEP_TIMEOUT,
        },
        () => submitFreeTextExtract(this.env, bodyText)
      );
      fallbackBodyText = bodyText;
    }

    await this.flagIfInsecureTransport(
      step,
      fetched,
      messageRowId,
      "submit/flag-insecure-transport"
    );

    const res = await this.submitExtractedEvent(
      step,
      extracted,
      subject,
      rowSnapshot.fromAddress,
      rowSnapshot.attachmentCount > 0,
      fetched.fetchMethod,
      messageRowId,
      false,
      // OPE-465 — the page we fetched AND the email body. Both are sources the
      // extractor was given, so a value stated in either is grounded.
      [fetched.content, rowSnapshot.bodyText ?? rowSnapshot.bodyTextExcerpt ?? ""],
      senderTrust
    );
    return await this.provenanceAfterSubmit(
      step,
      "submit/url-single",
      instanceId,
      messageRowId,
      extracted,
      res,
      bodyProseText,
      // OPE-1952 — the body fallback read the body, not the page: cite that.
      fallbackBodyText !== null
        ? { source: { kind: "body", text: fallbackBodyText }, fromAddress: rowSnapshot.fromAddress }
        : {
            source: { kind: "url", url },
            fromAddress: rowSnapshot.fromAddress,
            snapshot: { title: fetched.title, text: fetched.content, fetchedAt: new Date() },
          }
    );
  }

  /**
   * OPE-424 — a page read over plain HTTP is LOWER-CONFIDENCE (John's ruling
   * 2026-09-30). The fetcher now tries HTTPS first and falls back to HTTP only
   * when the origin has no working TLS — which is common on volunteer-run
   * organizer sites. The transport is unauthenticated, so whatever was
   * extracted from it goes to the operator review queue rather than being
   * trusted like a TLS fetch. Only ever SETS the flag, same rule as the
   * `thin` extraction path in mark-done.
   */
  private async flagIfInsecureTransport(
    step: WorkflowStep,
    fetched: SubmitFetchResult | null | undefined,
    messageRowId: string,
    label: string
  ): Promise<void> {
    if (fetched?.transport !== "http") return;
    await step.do(
      label,
      { retries: { limit: 2, delay: "5 seconds", backoff: "constant" } },
      async () => {
        const db = getDb(this.env.DB);
        await db
          .update(inboundEmails)
          .set({ flaggedForReview: 1 })
          .where(eq(inboundEmails.id, messageRowId));
        return { flagged: true, url: fetched.url };
      }
    );
  }

  /**
   * Shared tail-end of the submit pipeline: dedup-check → submit-event →
   * confidence-tiered reply (B3). Called from both the URL fetch path
   * and the B2 free-text path; the only difference between the two is
   * how `extracted` was produced (fetched HTML+AI vs body-text-only AI).
   *
   * Reply tier (HIGH/MEDIUM/LOW) is derived from min field confidence
   * over the critical event fields (name, startDate, venueName). HIGH
   * gets the polished "your event X is pending review" template; MEDIUM
   * acknowledges the capture but asks the sender to confirm
   * dates/venue; LOW asks for more details outright. All three create
   * the PENDING event — only the reply differs.
   */
  private async submitExtractedEvent(
    step: WorkflowStep,
    extracted: import("../email-handlers/submit.js").SubmitExtractResult,
    subject: string,
    fromAddress: string,
    hasAttachments: boolean,
    fetchMethod: "standard" | "browser-rendering" | null,
    // K12 (2026-06-02). Threaded from runSubmitPipeline so the new
    // submit/seed-discovery step can FK the email_source_suggestions
    // row back to the triggering inbound_emails row for audit trace.
    messageRowId: string,
    // OPE-185 — TRUE only when the event was drafted purely from the email BODY
    // prose (the free-text branch or the fetch-fail fallback). Routes a fresh
    // create to the distinct `ok-low-body-extract` reply. FALSE for URL /
    // attachment / multi-source callers (they keep the HIGH/MEDIUM/LOW tiers and,
    // for posters, the OPE-68 poster-hero flow).
    bodyExtractDraft = false,
    // OPE-465 — the exact text the fields were read from. Empty means "no
    // source captured", which grounds everything as supported and drops
    // nothing, so an unwired caller behaves exactly as it does today.
    sourceTexts: string[] = [],
    /** OPE-1506 — the same verdict the handlers receive via HandlerCtx. */
    senderTrust: SenderTrustTier = "unknown"
  ): Promise<HandlerResult> {
    // C1 Phase 2 (analyst, 2026-05-30): multi-event landing pages
    // (e.g. https://downtownfarmington.com/farmers-markets/ listing 3
    // markets). Phase 1 (PR #267) surfaced the count + first-3 names in
    // the reply but only ingested events[0]. This branch fans out to
    // N PENDING events — one per detected entry — using the ok-multi
    // reply template (same shape as B1 multi-URL).
    if (extracted.events.length > 1) {
      return await this.runMultiEventFanOut(
        step,
        extracted,
        subject,
        fromAddress,
        hasAttachments,
        fetchMethod,
        messageRowId,
        sourceTexts
      );
    }
    // OPE-1253 — the email lane's floor, checked BEFORE dedup: a dateless
    // candidate cannot be deduped, and a link label is not an event.
    const refusal = refusalForCandidate(extracted, sourceTexts);
    if (refusal) {
      await recordCandidateRefusal(this.env, extracted, sourceTexts, messageRowId, refusal);
      return await this.refusedCandidatesResult(
        subject,
        extracted.url || null,
        hasAttachments,
        [{ name: extracted.event.name ?? "", reason: refusal }],
        messageRowId
      );
    }
    // Duplicate-check before insert. Two-stage (exact source_url, then
    // name+date similarity ≥0.85 within ±7d) — sender of an already-
    // listed event gets the tailored "already-exists" reply pointing at
    // our existing listing instead of producing a redundant PENDING row.
    // Fails open: on transient dedup-endpoint failures the step retries
    // twice then falls through to submit (same risk profile as the
    // pre-2026-05-18 behavior).
    const dedup = await step.do(
      "submit/check-duplicate",
      { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
      () => submitCheckDuplicate(this.env, extracted)
    );

    // K12 (analyst, 2026-06-02). Submission-seeded discovery — enqueue
    // the submitter's organizer domain so the daily-discovery cron
    // picks up the org's OTHER upcoming events. Fires AFTER dedup
    // (regardless of outcome) so even already-existing submissions
    // benefit when the organizer has more on their /events page than
    // we know about. Failsoft inside the step body per
    // [[feedback_workflow_cosmetic_steps_failsoft]] — the helper
    // itself never throws, but the step wrapper provides one retry
    // for transient infrastructure hiccups.
    await step.do(
      "submit/seed-discovery",
      { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
      async () => {
        try {
          await seedDiscoveryCandidate(getDb(this.env.DB), {
            sourceUrl: extracted.url,
            fromAddress,
            inboundEmailId: messageRowId,
          });
        } catch (err) {
          // The helper catches its own errors; this layer exists for
          // the truly-unexpected case (e.g. import-resolution failure
          // on a stale deploy). Never propagate — discovery seeding
          // is purely additive.
          await logError(getDb(this.env.DB), {
            source: "mcp:workflow:seed-discovery",
            message: "seedDiscoveryCandidate threw despite internal catch",
            error: err,
          });
        }
      }
    );

    if (dedup.isDuplicate && dedup.existingEventSlug) {
      // Cohort 2 (analyst, 2026-06-01). K2-part-5 behavior wiring. The
      // dedup matchType comes from findDuplicate (src/lib/duplicates/
      // find-duplicate.ts) and is bucketed:
      //   HIGH   — exact_url, venue_date          → already-exists reply (existing)
      //   MEDIUM — city_state_date, similar_name_date → fall through to
      //            submit-event with possible_duplicate_of tagged; reply
      //            ok-medium-dup so the sender knows it's queued for
      //            operator triage. /admin/events PENDING queue surfaces
      //            the candidate inline with a merge button.
      //
      // Falsy matchType (older deploy or unexpected return shape) defaults
      // to MEDIUM via classifyDedupTier's safer-default branch — keeps the
      // pre-fix behavior of NOT silently dropping the submission. Even
      // safer for ambiguous cases.
      const dedupTier = classifyDedupTier(dedup.matchType ?? "");

      if (dedupTier === "high") {
        // HIGH path — existing behavior unchanged. B5 Phase 1 dedup-tier
        // audit (log-only, when incoming source out-ranks existing).
        // Wrapped in its own step.do so a transient D1 hiccup on the
        // audit write doesn't fail the already-exists reply.
        await step.do(
          "submit/dedup-tier-audit",
          { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "5 seconds" },
          async () => {
            try {
              const fromDomain = fromAddress.includes("@")
                ? (fromAddress.split("@")[1]?.toLowerCase() ?? null)
                : null;
              const candidateTier = classifyDomainTier(extracted.url, {
                contactEmailDomain: fromDomain,
              });
              const existingTier = classifyDomainTier(dedup.existingEventSourceUrl ?? null);
              if (
                dedup.existingEventId &&
                isHigherTier(candidateTier, existingTier) &&
                extracted.url
              ) {
                const db = getDb(this.env.DB);
                await db.insert(adminActions).values({
                  action: "dedup.would_enrich",
                  actorUserId: null,
                  targetType: "event",
                  targetId: dedup.existingEventId,
                  payloadJson: JSON.stringify({
                    matchType: dedup.matchType ?? "exact_url",
                    existingSourceUrl: dedup.existingEventSourceUrl ?? null,
                    existingTier,
                    newSourceUrl: extracted.url,
                    newTier: candidateTier,
                    fromAddress,
                  }),
                  createdAt: new Date(),
                });
              }
            } catch (err) {
              // Non-fatal — Phase 1 is observation only. A failed audit
              // write must not block the already-exists reply.
              await logError(getDb(this.env.DB), {
                source: "mcp:workflow:dedup-tier-audit",
                message: "dedup.would_enrich audit write failed",
                error: err,
              });
            }
          }
        );

        // OPE-175 — enrich-on-match, STAGED FOR REVIEW (John's call 2026-07-13:
        // fill-empty only, land PENDING). Never mutates the live (usually
        // APPROVED) event; the operator applies fills by hand from
        // /admin/inbound-emails. Distinct from the tier-audit's
        // `dedup.would_enrich` observation above. OPE-1152 widened the scope and
        // made a stage-nothing match record itself (enrich-proposal.ts). Failsoft
        // — a hiccup here must not block the already-exists reply.
        let highEnrich: { applied: string[]; staged: boolean } | null = null;
        if (dedup.existingEventId) {
          highEnrich = await this.stageEnrichBestEffort(step, "submit/enrich-proposal", {
            existingEventId: dedup.existingEventId,
            url: extracted.url,
            event: extracted.event as unknown as Record<string, unknown>,
            matchType: dedup.matchType ?? "exact_url",
            path: "single-high",
            inboundEmailId: messageRowId,
            fromAddress,
          });
        }

        // OPE-1506 — John, 2026-11-10: on this path a trusted sender gets the
        // approved "matched a listing" reply. It needs a link we may send, so a
        // listing that is not public keeps `already-exists`.
        const trustedHighReply = chooseTrustedVenueDateReply({
          senderTrust,
          matchType: dedup.matchType ?? null,
          listingUrl: publicEventUrlIfVisible(dedup.existingEventSlug, dedup.existingEventStatus),
          name: dedup.existingEventName ?? extracted.event.name ?? "",
          applied: highEnrich?.applied ?? [],
          staged: highEnrich?.staged ?? false,
        });
        if (trustedHighReply) {
          return {
            replyKind: trustedHighReply.replyKind,
            replyParams: { subject, ...trustedHighReply.replyParams },
            status: "replied",
            resultingEventId: dedup.existingEventId ?? null,
            fetchMethod,
            extractionMethod: extracted.extractionMethod,
          };
        }

        return {
          replyKind: "already-exists",
          replyParams: {
            subject,
            eventName: dedup.existingEventName ?? extracted.event.name,
            // OPE-431 — the template already gates this on status, but building
            // a URL you may not be allowed to send is the fragile half of that
            // arrangement: it only stays safe while every reader remembers to
            // re-check. Gate it at construction too, so the unusable value is
            // never in the params at all.
            eventUrl:
              publicEventUrlIfVisible(dedup.existingEventSlug, dedup.existingEventStatus) ?? "",
            matchType: dedup.matchType ?? "exact_url",
            existingEventStatus: dedup.existingEventStatus ?? "",
          },
          status: "replied",
          resultingEventId: dedup.existingEventId ?? null,
          fetchMethod,
          extractionMethod: extracted.extractionMethod,
        };
      }

      // MEDIUM path. Fall through to submit-event with the
      // possible_duplicate_of tag set; reply ok-medium-dup so the
      // sender knows we noticed the possible overlap. Operator sees
      // both rows side-by-side on /admin/events and decides.
      //
      // No B5 audit on this path — the audit covers "would have
      // enriched" (HIGH-source-tier promotion of an existing row),
      // which is orthogonal to MEDIUM dedup. If a future enrich-on-
      // MEDIUM lands, it gets its own audit row.
      const submittedMedium = await step.do(
        "submit/submit-event",
        {
          retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
          timeout: "15 seconds",
        },
        () =>
          submitEvent(this.env, extracted, fromAddress, {
            inboundEmailId: messageRowId,
            dedupWasBlind: dedup.dedupWasBlind === true,
            dedupStagesSkipped: dedup.stagesSkipped ?? null,
            possibleDuplicateOf: dedup.existingEventId ?? null,
            sourceTexts,
          })
      );

      return {
        replyKind: "ok-medium-dup",
        replyParams: {
          subject,
          eventName: submittedMedium.eventName,
          eventSlug: submittedMedium.slug,
          candidateName: dedup.existingEventName ?? "an existing event",
          // OPE-431 — a FOURTH unguarded link, found while fixing the other
          // three: this template renders candidateUrl unconditionally, so a
          // PENDING match produced a 404 here too. The template already
          // degrades to name-only on an empty string.
          candidateUrl:
            publicEventUrlIfVisible(dedup.existingEventSlug, dedup.existingEventStatus) ?? "",
          matchType: dedup.matchType ?? "",
        },
        status: "replied",
        resultingEventId: submittedMedium.id,
        fetchMethod,
        extractionMethod: extracted.extractionMethod,
      };
    }

    const submitted = await step.do(
      "submit/submit-event",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "15 seconds" },
      () =>
        submitEvent(this.env, extracted, fromAddress, {
          inboundEmailId: messageRowId,
          dedupWasBlind: dedup.dedupWasBlind === true,
          dedupStagesSkipped: dedup.stagesSkipped ?? null,
          sourceTexts,
        })
    );

    // B3 confidence-aware reply. Pick HIGH/MEDIUM/LOW based on min
    // confidence across the fields a submitter most needs to verify
    // (name + date + venue). When the extract endpoint didn't return
    // confidence (older deploy / edge cases) default to HIGH — fall
    // back to current behavior rather than over-asking the sender.
    // OPE-185 — an event drafted purely from body prose gets the distinct
    // low-confidence `ok-low-body-extract` reply ("we drafted this from your
    // message; the team will review before publishing") per the OPE-6 STOP-gate,
    // regardless of per-field confidence. URL/attachment/multi-source callers pass
    // bodyExtractDraft=false and keep the existing HIGH/MEDIUM/LOW tiers.
    const confidenceTier = computeReplyTier(extracted.fieldConfidence);
    const replyKind: ReplyKind = bodyExtractDraft
      ? "ok-low-body-extract"
      : confidenceTier === "high"
        ? "ok"
        : confidenceTier === "medium"
          ? "ok-medium"
          : "ok-low";

    return {
      replyKind,
      replyParams: {
        subject,
        eventName: submitted.eventName,
        eventSlug: submitted.slug,
        hasAttachments,
        // Surface which fields the extractor was unsure about so the
        // MEDIUM/LOW templates can name them.
        unsureFields: summarizeUnsureFields(extracted.fieldConfidence),
        // Multi-event landing page (analyst D1 Phase 1, 2026-05-29):
        // when the extractor pulled multiple events off the same
        // page, tell the sender we noticed them and offer the manual
        // path. Phase 2 (separate PR) will fan out into N PENDING
        // events automatically.
        additionalEventsDetected:
          extracted.totalEventsDetected > 1 ? extracted.totalEventsDetected - 1 : 0,
        additionalEventNames: extracted.additionalEventNames,
      },
      status: "replied",
      resultingEventId: submitted.id,
      fetchMethod,
      extractionMethod: extracted.extractionMethod,
    };
  }

  /**
   * C1 Phase 2 multi-event fan-out. Called from submitExtractedEvent when
   * a SINGLE URL (or B2 free-text body) produced >1 events. Distinct from
   * runMultiUrlPipeline — that one handles N URLs from the body, this
   * handles N events extracted from one source. Same outcome-aggregation
   * shape feeding the same ok-multi reply template.
   *
   * Per-event: rebuild a single-event-shaped extracted struct
   * (`{...extracted, event: events[i]}`) and run the standard
   * dedup-then-submit pair as their own step.do checkpoints. Each event
   * gets its own duplicate-check (different name/date → no spurious
   * collisions across events on the same page). Skips the B5 Phase 1
   * dedup-tier audit per-event — same posture as runMultiUrlPipeline,
   * since the multi-event dedup-hit case is rare and the existing log
   * write isn't worth the added per-iteration overhead.
   *
   * resulting_event_id on the parent inbound_emails row is set to the
   * FIRST created event id, mirroring the multi-URL behavior so admin
   * has a useful jump-link. Parent/child inbound_emails lineage (one
   * row per child event) is a separate follow-up — analyst noted as
   * deferred. fetchMethod is forwarded so /admin/source-quality keeps
   * accurate path attribution across the fanned-out events.
   */
  /**
   * OPE-1253 — every candidate this message produced was refused by the email
   * lane's floor (no start_date after grounding, or a platform link label as
   * its name). No row is created; the disposition is recorded on the inbound
   * row (`extract_fail_reason`) and logged, so it is never a silent drop. The
   * reply is the existing no-URL-family copy — no new wording.
   */
  /**
   * OPE-1505 — the deterministic text match for a no-URL submission, as one
   * workflow step plus one `submit/text-match` step row naming the outcome,
   * the searched words and the top three candidates with their scores. The
   * row is written whatever the outcome, so "matched", "ambiguous" and "never
   * ran" are three different facts in the record.
   *
   * Fail-soft: a matcher error is recorded and returns null — matching is an
   * aid, and must never cost a submission its reply.
   */
  private async textMatchStep(
    step: WorkflowStep,
    instanceId: string,
    messageRowId: string,
    row: {
      subject: string | null;
      bodyText: string | null;
      bodyTextExcerpt: string | null;
      receivedAtSec?: number | null;
    }
  ): Promise<TextMatchResult | null> {
    let result: TextMatchResult | null = null;
    let error: string | null = null;
    try {
      result = await step.do(
        "submit/text-match",
        { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "20 seconds" },
        async () =>
          await matchEventFromText(getDb(this.env.DB), {
            subject: row.subject,
            bodyText: row.bodyText ?? row.bodyTextExcerpt ?? null,
            receivedAt: row.receivedAtSec ?? Math.floor(Date.now() / 1000),
          })
      );
    } catch (e) {
      error = pipelineErrorMessage(e).slice(0, 300);
    }
    await recordWorkflowStep(getDb(this.env.DB), {
      instanceId,
      workflowName: "inbound-email",
      inboundEmailId: messageRowId,
      stepName: "submit/text-match",
      // `ok` = the matcher RAN; whether it matched is `detail.outcome`. A no-match
      // is a healthy run, and a probe counting runs must not read it as silence.
      status: error ? "failed" : "ok",
      detail: result
        ? {
            outcome: result.outcome,
            matched_event_id: result.matched?.id ?? null,
            searched: result.searched,
            candidates: result.candidates.map((c) => ({
              id: c.id,
              name: c.name,
              start: c.startDate,
              score: c.score,
              eligible: c.eligible,
              reasons: c.reasons,
            })),
          }
        : { outcome: "error", error },
    }).catch(() => {});
    return result;
  }

  /**
   * OPE-1152 — enrich-on-match for ONE matched submission, from ANY match
   * branch. Before this, the stager was reachable only from the single-event
   * HIGH branch: the fan-out, multi-source and multi-URL dedup hits pushed an
   * `already-exists` bullet and moved on, so organizer content arriving on
   * those paths was discarded with no record. Every dedup-hit site now routes
   * through here. Staging only — `stageEnrichOnMatch` never writes `events`.
   * Fail-soft: a staging failure is logged and never fails the submission.
   */
  private async stageEnrichBestEffort(
    step: WorkflowStep,
    label: string,
    input: StageEnrichInput
  ): Promise<{ applied: string[]; staged: boolean } | null> {
    return await step.do(
      label,
      { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
      async () => {
        try {
          const r = await stageEnrichOnMatch(getDb(this.env.DB), input);
          return {
            applied: r.outcome === "event-missing" ? [] : (r.applied ?? []),
            staged: r.outcome === "proposed",
          };
        } catch (err) {
          await logError(getDb(this.env.DB), {
            source: "mcp:workflow:enrich-proposal",
            message: "dedup enrich-proposal capture failed",
            error: err,
            context: { path: input.path, existingEventId: input.existingEventId },
          });
          return null;
        }
      }
    );
  }

  private async refusedCandidatesResult(
    subject: string,
    url: string | null,
    hasAttachments: boolean,
    refused: Array<{ name: string; reason: EmailCandidateRefusal }>,
    messageRowId: string
  ): Promise<HandlerResult> {
    await logError(getDb(this.env.DB), {
      level: "warn",
      source: "mcp:workflow:candidate-refused",
      message: `email produced no event: ${refused.length} candidate(s) refused`,
      context: { messageRowId, refused },
    });
    return {
      replyKind: chooseNoUrlReplyKind({ parsedUrl: url, attemptedProse: !url || hasAttachments }),
      replyParams: {
        subject,
        hasAttachments,
        // OPE-1316 — a refused candidate was extracted from a page that opened.
        ...(url
          ? { attemptedUrl: url, linkOutcome: "fetched-no-event" satisfies LinkOutcome }
          : {}),
      },
      status: "replied",
      extractFailReason: refusedReason(refused),
    };
  }

  private async runMultiEventFanOut(
    step: WorkflowStep,
    extracted: import("../email-handlers/submit.js").SubmitExtractResult,
    subject: string,
    fromAddress: string,
    hasAttachments: boolean,
    fetchMethod: "standard" | "browser-rendering" | null,
    // OPE-804 — threaded so a blind dedup on any fanned-out child can flag the
    // inbound row it came from. Two of the four creation pipelines could not
    // name their own source row before this, which is why "flag the email for
    // review" was never available to them.
    messageRowId: string,
    /** OPE-465 — the source text each child's fields were read from. */
    sourceTexts: string[] = []
  ): Promise<HandlerResult> {
    interface EventOutcome {
      eventName: string;
      kind: "created" | "already-exists" | "submit-failed";
      eventSlug?: string;
      /** OPE-431 — matched row's status. Required before the bullet may link
       *  the public URL; a PENDING/REJECTED slug 404s. */
      eventStatus?: string;
      eventId?: string;
    }
    const outcomes: EventOutcome[] = [];
    let firstCreatedEventId: string | null = null;
    // OPE-1253 — candidates the floor refused; never rows.
    const refused: Array<{ name: string; reason: EmailCandidateRefusal }> = [];

    // OPE-1332 — one year-less day expression cannot be two dates. Inbound
    // 64b2e93f ("our 2027 Lilac Festival … planning meeting on October 15th")
    // fanned out to 2026-10-15 AND an invented 2027-10-15. Refuse the twin whose
    // year is not the one the phrase implies, through the same refusal channel
    // as OPE-1253 (fault + admin_actions + inbound flagged), never silently.
    const splitLosers = new Set(yearlessDaySplitLosers(extracted.events, sourceTexts, new Date()));

    for (let i = 0; i < extracted.events.length; i++) {
      const childEvent = extracted.events[i];
      // Build a single-event-shaped struct so the existing submitCheck-
      // Duplicate / submitEvent functions can reuse their current paths.
      // url/fieldConfidence/extractionMethod are shared across all events
      // from one source page so we carry them through verbatim.
      const perEvent: import("../email-handlers/submit.js").SubmitExtractResult = {
        ...extracted,
        event: childEvent,
      };
      const labelPrefix = `submit/fanout[${i}]`;
      const childRefusal: EmailCandidateRefusal | null = splitLosers.has(i)
        ? "over-split-year"
        : refusalForCandidate(perEvent, sourceTexts);
      if (childRefusal) {
        await recordCandidateRefusal(this.env, perEvent, sourceTexts, messageRowId, childRefusal);
        refused.push({ name: childEvent.name ?? "", reason: childRefusal });
        continue;
      }
      try {
        const dedup = await step.do(
          `${labelPrefix}/check-duplicate`,
          { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
          () => submitCheckDuplicate(this.env, perEvent)
        );
        if (dedup.isDuplicate && dedup.existingEventSlug) {
          outcomes.push({
            eventName: dedup.existingEventName ?? childEvent.name,
            kind: "already-exists",
            eventSlug: dedup.existingEventSlug,
            eventStatus: dedup.existingEventStatus,
            eventId: dedup.existingEventId,
          });
          // OPE-1152 — this branch used to drop the child's content silently.
          if (dedup.existingEventId) {
            await this.stageEnrichBestEffort(step, `${labelPrefix}/enrich-proposal`, {
              existingEventId: dedup.existingEventId,
              url: perEvent.url,
              event: childEvent as unknown as Record<string, unknown>,
              matchType: dedup.matchType ?? null,
              path: "fanout",
              inboundEmailId: messageRowId,
              fromAddress,
            });
          }
          continue;
        }
        const submitted = await step.do(
          `${labelPrefix}/submit-event`,
          {
            retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
            timeout: "15 seconds",
          },
          () =>
            submitEvent(this.env, perEvent, fromAddress, {
              inboundEmailId: messageRowId,
              dedupWasBlind: dedup.dedupWasBlind === true,
              dedupStagesSkipped: dedup.stagesSkipped ?? null,
              sourceTexts,
            })
        );
        outcomes.push({
          eventName: submitted.eventName,
          kind: "created",
          eventSlug: submitted.slug,
          eventId: submitted.id,
        });
        if (!firstCreatedEventId) firstCreatedEventId = submitted.id;
      } catch (err) {
        // Per-event failures degrade gracefully — other events still run.
        // Unlike multi-URL there's no fetch-failed / extract-failed branch
        // here; the extractor already returned all events successfully,
        // so any failure during fan-out is a submit-side issue.
        const msg = err instanceof Error ? err.message : String(err);
        outcomes.push({
          eventName: childEvent.name || `Event ${i + 1}`,
          kind: "submit-failed",
        });
        // Log so /admin/diagnostics surfaces the failure pattern.
        await logError(getDb(this.env.DB), {
          source: "mcp:workflow:multi-event-fanout",
          message: `submit failed for event ${i + 1}/${extracted.events.length}: ${msg}`,
          error: err,
        });
      }
    }

    if (outcomes.length === 0 && refused.length > 0) {
      return await this.refusedCandidatesResult(
        subject,
        extracted.url || null,
        hasAttachments,
        refused,
        messageRowId
      );
    }

    // Reuse the ok-multi template's bullet shape. Each event becomes one
    // line — no URLs in the rendered text because every event shares the
    // same source URL on a multi-event landing page.
    // OPE-1731 — one event row is one line (and one count) in the reply.
    outcomes.splice(0, outcomes.length, ...collapseSameEventOutcomes(outcomes));
    const resultsText = outcomes
      .map((o) => {
        switch (o.kind) {
          case "created":
            return `✅ "${o.eventName}" — pending review`;
          case "already-exists":
            // OPE-431 — links only when the matched row is actually public.
            return alreadyExistsBullet(o.eventName, o.eventSlug, o.eventStatus);
          case "submit-failed":
            return `❌ Couldn't save "${o.eventName}" — our team will follow up`;
        }
      })
      .join("\n");

    return {
      replyKind: "ok-multi",
      replyParams: {
        subject,
        // OPE-460 — count EVENTS, not attempts. `outcomes` mixes created /
        // already-exists with three failure kinds, so this headline used to
        // include every failed fetch — the reply said "6 events" directly above
        // five ❌ lines explaining that five of them did not work.
        eventCount: countOutcomes(outcomes).landed,
        resultsText,
        hasAttachments,
      },
      status: "replied",
      resultingEventId: firstCreatedEventId,
      fetchMethod,
      extractionMethod: extracted.extractionMethod,
    };
  }

  /**
   * OPE-55 Phase 1 — unified multi-source fan-out. Generalizes
   * runMultiUrlPipeline (N URLs) to a HETEROGENEOUS source list: the
   * email body prose PLUS every body-linked URL. Called from
   * runSubmitPipeline when there are >= 2 sources (body + >= 1 URL) and
   * the classifier didn't flag free_text.
   *
   * Two phases:
   *
   *   Phase A — extraction. Walk the sources SEQUENTIALLY, each leg its
   *   own step.do checkpoint (URL: `submit/multi[i]/fetch-url` +
   *   `.../ai-extract`; body: `submit/bodytext/extract`). A URL's fetch
   *   or extract failure is recorded and surfaced to the sender (a linked
   *   page we couldn't use is worth mentioning). The body pseudo-source
   *   failing (or extracting no event — a polite one-liner accompanying a
   *   link) is SWALLOWED: it simply contributes zero candidates, so the
   *   common "here's my link, thanks!" email still resolves to the single
   *   URL reply below. Body candidates additionally pass the B2 min-field
   *   gate (name + startDate|venueName) so prose noise doesn't create thin
   *   events; URL candidates are trusted as in the existing URL paths. A
   *   source that extracts >1 events contributes one candidate per event.
   *
   *   Phase B — N=1 collapse. When the sources produced exactly ONE
   *   candidate and no URL source failed, route it through the existing
   *   single-event tail (submitExtractedEvent) so the rich reply tiers
   *   (HIGH/MEDIUM/LOW confidence, already-exists, ok-medium-dup,
   *   correction-form widget, seed-discovery) are identical to a plain
   *   single-source submission. This keeps the ubiquitous "one URL + a
   *   sentence of body" shape on the exact reply it gets today.
   *
   *   Phase C — fan out. Process every candidate SEQUENTIALLY through the
   *   dedup-then-submit pair (each its own step.do). Sequential order +
   *   the DB-backed submitCheckDuplicate gives cross-source dedup for
   *   free: once URL₁'s event is created, an identical body candidate
   *   dedups against the now-existing row. Per-item step isolation means a
   *   failing candidate drops only itself. Aggregated into the existing
   *   ok-multi reply. resulting_event_id = first created event id (mirrors
   *   the other fan-outs' admin jump-link behavior).
   */
  /**
   * OPE-68 — OCR stored poster/PDF attachments into `attachment` submit
   * sources. Runs as the body of the best-effort `ocr-attachments` step.
   *
   * Reads the JSON attachment_refs, fetches each object's bytes from the
   * shared vendor-assets R2 bucket, and runs env.AI.toMarkdown (converts
   * images AND PDFs → markdown in one call). Any ref whose markdown is
   * non-trivial (>= MIN_OCR_CHARS after trim) becomes an `attachment` source
   * carrying that text (for extraction) plus the R2 key when the attachment
   * is an image (so a resulting CREATED event can take the poster as its
   * hero).
   *
   * GRACEFUL by contract — never throws. A missing AI/R2 binding, a malformed
   * refs blob, a missing object, or a per-attachment toMarkdown error each
   * skip that attachment (or all) and contribute no source. Worst case: [].
   */
  /**
   * OPE-1954 — one deferred retry for attachments whose OCR failed on a
   * TRANSIENT Workers AI error. The in-place retries run back to back, so a
   * capacity blip lasting minutes beat all three (inbound f67a2509, 12-23).
   * The attachments are still in R2: wait (a durable `step.sleep`, no CPU
   * held), read just those again, and if any still yields nothing, flag the
   * email for review so a human can salvage it (`replay_inbound_attachment`).
   *
   * Only the rare transient case waits; every other email pays one D1 read.
   * Writes a `ocr-attachments/deferred-check` row on every evaluation and a
   * `ocr-attachments/deferred-retry` row whenever it retries — the heartbeat
   * probe `ocr-deferred-retry` holds the second to the first.
   */
  private async deferredOcrRetry(
    step: WorkflowStep,
    instanceId: string,
    messageRowId: string,
    refsJson: string
  ): Promise<SubmitSource[]> {
    let keys: string[] = [];
    try {
      keys = await step.do(
        "ocr-attachments/deferred-check",
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () => {
          const [row] = await getDb(this.env.DB)
            .select({ ocr: inboundEmails.attachmentOcr })
            .from(inboundEmails)
            .where(eq(inboundEmails.id, messageRowId))
            .limit(1);
          return transientOcrKeys(row?.ocr ?? null);
        }
      );
    } catch (err) {
      await logError(getDb(this.env.DB), {
        level: "warn",
        source: "mcp:workflow:ocr-attachments",
        message: "deferred OCR check failed; continuing without it",
        error: err,
      }).catch(() => {});
    }
    await recordWorkflowStep(getDb(this.env.DB), {
      instanceId,
      workflowName: "inbound-email",
      inboundEmailId: messageRowId,
      stepName: "ocr-attachments/deferred-check",
      status: keys.length > 0 ? "ok" : "skipped",
      detail: { transient_keys: keys.length },
    }).catch(() => {});
    if (keys.length === 0) return [];

    await step.sleep("ocr-attachments/deferred-wait", OCR_DEFERRED_RETRY_DELAY);
    let recovered: SubmitSource[] = [];
    let retryError: string | null = null;
    try {
      recovered = await step.do(
        "ocr-attachments/deferred-retry",
        { retries: { limit: 1, delay: "10 seconds", backoff: "constant" }, timeout: "200 seconds" },
        () =>
          this.ocrAttachments(refsJsonForKeys(refsJson, keys), messageRowId, {
            mergeRecords: true,
          })
      );
    } catch (err) {
      retryError = err instanceof Error ? err.message : String(err);
    }
    const unread = Math.max(0, keys.length - recovered.length);
    let flagged = false;
    if (unread > 0) {
      try {
        await step.do(
          "ocr-attachments/deferred-flag",
          { retries: { limit: 2, delay: "5 seconds", backoff: "constant" } },
          async () => {
            // SET only — never clears an operator's own flag.
            await getDb(this.env.DB)
              .update(inboundEmails)
              .set({ flaggedForReview: 1 })
              .where(eq(inboundEmails.id, messageRowId));
            return { flagged: true };
          }
        );
        flagged = true;
      } catch (err) {
        await logError(getDb(this.env.DB), {
          source: "mcp:workflow:ocr-attachments",
          message: "deferred OCR review flag failed",
          error: err,
        }).catch(() => {});
      }
    }
    await recordWorkflowStep(getDb(this.env.DB), {
      instanceId,
      workflowName: "inbound-email",
      inboundEmailId: messageRowId,
      stepName: "ocr-attachments/deferred-retry",
      status: retryError ? "failed" : recovered.length > 0 ? "ok" : "skipped",
      detail: {
        retried: keys.length,
        recovered: recovered.length,
        unread,
        flagged_for_review: flagged,
        ...(retryError ? { error: retryError.slice(0, 300) } : {}),
      },
    }).catch(() => {});
    return recovered;
  }

  private async ocrAttachments(
    refsJson: string,
    emailId: string,
    // OPE-1954 — the deferred retry reads a SUBSET of the attachments, so it
    // must swap its records into the stored list rather than overwrite it.
    opts: { mergeRecords?: boolean } = {}
  ): Promise<SubmitSource[]> {
    const bucket = this.env.VENDOR_ASSETS;
    const ai = this.env.AI;
    if (!bucket || !ai) {
      // OPE-189 — this used to be a SILENT [] (0 events, 0 logs). Log the missing
      // binding so an OCR no-op can never again hide as "attachment not usable".
      await logError(getDb(this.env.DB), {
        level: "warn",
        source: "mcp:workflow:ocr-attachments",
        message: `ocr skipped — binding missing (bucket=${!!bucket}, ai=${!!ai})`,
      }).catch(() => {});
      return [];
    }
    let refs: AttachmentRef[];
    try {
      const parsed = JSON.parse(refsJson);
      if (!Array.isArray(parsed)) return [];
      refs = parsed as AttachmentRef[];
    } catch {
      return [];
    }
    const sources: Array<Extract<SubmitSource, { kind: "attachment" }>> = [];
    // OPE-499 — keep what we read, not just what we used. One entry per
    // attachment INCLUDING the ones that yielded nothing, so "the flyer said
    // nothing useful" is distinguishable from "we never read the flyer".
    const ocrRecords: Array<{
      key: string;
      name: string;
      chars: number;
      outcome: string;
      markdown: string | null;
    }> = [];
    for (const ref of refs) {
      if (!ref || typeof ref.key !== "string") continue;
      // OPE-1578 — stored past the count cap: fetchable, but not read.
      if (ref.ocrSkipped) continue;
      // OPE-189 — record a concrete per-attachment outcome for EVERY path so a
      // 0-source OCR run is diagnosable from error_logs (was invisible: the
      // toMarkdown `format:"error"` variant and the under-threshold drop both fell
      // through to [] with no trace).
      let outcome = "unknown";
      let markdownForRecord: string | null = null;
      try {
        const obj = await bucket.get(ref.key);
        if (!obj) {
          outcome = "object-not-found";
        } else {
          const blob = await obj.blob();
          const ocrAttemptLogs: Promise<void>[] = [];
          // OPE-189 — retry a transient (cold-start timeout / capacity) failure in
          // place so a first-call miss doesn't strand a poster a warm retry reads
          // fine. Every attempt is logged (incl. the attempt-1 timeout) so a
          // recovered OCR still leaves a trace of what it took.
          const result = await toMarkdownWithRetry(
            ai,
            { name: ref.name || ref.key, blob },
            MAX_OCR_ATTEMPTS,
            (attempt, attemptOutcome) => {
              // OPE-994 — collected and awaited once the retries finish, so the
              // step does not complete (and memoize) ahead of its own attempt log.
              ocrAttemptLogs.push(
                logError(getDb(this.env.DB), {
                  level: attemptOutcome.startsWith("ok:") ? "info" : "warn",
                  source: "mcp:workflow:ocr-attachments",
                  message: `attachment "${ref.name || ref.key}" attempt ${attempt}/${MAX_OCR_ATTEMPTS}: ${attemptOutcome}`,
                }).catch(() => {})
              );
            }
          );
          await Promise.all(ocrAttemptLogs.splice(0));
          markdownForRecord = result.text;
          if (result.text !== null) {
            const len = result.text.trim().length;
            if (len >= MIN_OCR_CHARS) {
              const mime = (ref.mimeType || "").toLowerCase();
              sources.push({
                kind: "attachment",
                text: result.text,
                name: ref.name || "attachment",
                imageKey: mime.startsWith("image/") ? ref.key : undefined,
              });
              outcome = `ok:${len}chars(attempts=${result.attempts})`;
            } else {
              outcome = `under-threshold:${len}chars(min=${MIN_OCR_CHARS})`;
            }
          } else {
            // All attempts exhausted without markdown — surface the terminal cause.
            outcome = `${result.outcome}(attempts=${result.attempts})`;
          }
        }
      } catch (err) {
        outcome = "threw";
        await logError(getDb(this.env.DB), {
          level: "warn",
          source: "mcp:workflow:ocr-attachments",
          message: "R2 get threw for attachment; skipping",
          error: err,
        }).catch(() => {});
      }
      await logError(getDb(this.env.DB), {
        level: outcome.startsWith("ok:") ? "info" : "warn",
        source: "mcp:workflow:ocr-attachments",
        message: `attachment "${ref.name || ref.key}" (${ref.mimeType || "?"}, ${ref.size ?? "?"}B): ${outcome}`,
      }).catch(() => {});
      ocrRecords.push({
        key: ref.key,
        name: ref.name || "attachment",
        chars: markdownForRecord ? markdownForRecord.trim().length : 0,
        outcome,
        markdown: markdownForRecord,
      });
    }

    // OPE-954 — this array IS the step's result, and a step result over 1 MiB
    // kills the run. Bound it: each source to what the extractor can read at
    // all, the total to a byte budget under the cap. Every cut is logged and
    // stamped on the attachment's OCR record below.
    const bounded = boundOcrSources(sources, {
      perSourceMaxChars: MAX_FETCH_CONTENT_LEN,
      budgetBytes: OCR_STEP_BUDGET_BYTES,
      minChars: MIN_OCR_CHARS,
    });
    for (const t of bounded.truncations) {
      const src = sources[t.index];
      const rec = ocrRecords.find((r) => r.name === src.name);
      if (rec) rec.outcome += `,${t.reason}:${t.originalChars}->${t.keptChars}chars`;
      await logError(getDb(this.env.DB), {
        level: "warn",
        source: "mcp:workflow:ocr-attachments",
        message: `attachment source ${t.index} ${t.reason}: ${t.originalChars} -> ${t.keptChars} chars (step result ${bounded.bytes}B, budget ${OCR_STEP_BUDGET_BYTES}B)`,
      }).catch(() => {});
    }

    // OPE-499 — persist what we read. Best-effort by the same contract as the
    // rest of this method: a failure here must never cost us the extraction that
    // already succeeded, so it logs and moves on rather than throwing.
    //
    // OPE-954 — the stored markdown is capped per attachment too. A D1 value
    // has its own size ceiling, and the untruncated markdown of four large
    // images is exactly what broke the step result.
    for (const r of ocrRecords) {
      if (r.markdown && r.markdown.length > MAX_FETCH_CONTENT_LEN) {
        r.markdown = r.markdown.slice(0, MAX_FETCH_CONTENT_LEN);
        if (!r.outcome.includes("per-source-cap")) r.outcome += ",record-truncated";
      }
    }
    if (ocrRecords.length > 0) {
      try {
        let toStore: unknown[] = ocrRecords;
        if (opts.mergeRecords) {
          const [cur] = await getDb(this.env.DB)
            .select({ ocr: inboundEmails.attachmentOcr })
            .from(inboundEmails)
            .where(eq(inboundEmails.id, emailId))
            .limit(1);
          toStore = mergeOcrRecords(cur?.ocr ?? null, ocrRecords);
        }
        await getDb(this.env.DB)
          .update(inboundEmails)
          .set({ attachmentOcr: JSON.stringify(toStore) })
          .where(eq(inboundEmails.id, emailId));
      } catch (err) {
        await logError(getDb(this.env.DB), {
          level: "warn",
          source: "mcp:workflow:ocr-attachments",
          message: "failed to persist attachment OCR; extraction unaffected",
          error: err,
        }).catch(() => {});
      }
    }
    return bounded.sources;
  }

  /**
   * OPE-68 (poster-as-hero, best-effort) — set a created event's hero image
   * from the stored poster. Fetches the poster bytes from R2 and POSTs them
   * through the main-app upload-image-bytes endpoint (same canonical path
   * upload_image_bytes uses: EXIF strip → resize → WebP → events.image_url →
   * events/{id}/… CDN key).
   *
   * Wrapped best-effort: a hero-image failure (missing binding, upload error,
   * unsupported content type) must NOT fail event creation, so the whole step
   * swallows errors. The acceptance criteria don't require the hero image.
   */
  private async setEventHeroFromPoster(
    step: WorkflowStep,
    label: string,
    eventId: string,
    imageKey: string
  ): Promise<void> {
    try {
      await step.do(
        label,
        { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "20 seconds" },
        async () => {
          const bucket = this.env.VENDOR_ASSETS;
          if (!bucket) return;
          const obj = await bucket.get(imageKey);
          if (!obj) return;
          const bytes = new Uint8Array(await obj.arrayBuffer());
          const contentType = obj.httpMetadata?.contentType || "image/jpeg";
          const form = new FormData();
          form.append("file", new Blob([bytes], { type: contentType }), "poster");
          form.append("target_type", "event");
          form.append("target_id", eventId);
          const res = await mainAppFetchUrl(
            this.env,
            `${this.env.MAIN_APP_URL}/api/admin/upload-image-bytes`,
            {
              method: "POST",
              headers: { "X-Internal-Key": internalKeyToSend(this.env, this.env.INTERNAL_API_KEY) },
              body: form,
            }
          );
          if (!res.ok) {
            await logError(getDb(this.env.DB), {
              level: "warn",
              source: "mcp:workflow:poster-hero",
              message: `upload-image-bytes returned ${res.status}; hero image skipped`,
            }).catch(() => {});
          }
        }
      );
    } catch (err) {
      // Never propagate — poster-as-hero is purely additive.
      await logError(getDb(this.env.DB), {
        level: "warn",
        source: "mcp:workflow:poster-hero",
        message: "poster-as-hero step failed; event still created",
        error: err,
      }).catch(() => {});
    }
  }

  /**
   * OPE-69 — best-effort per-source provenance write. Records
   * event_data_citations rows for the given event, attributed to `source`.
   * A citation failure must NEVER fail event creation or the pipeline (the
   * event already exists; provenance is polish), so the whole thing is wrapped
   * step.do + try/catch and swallows errors after logging.
   *
   * OPE-69 follow-up: the per-source citation count is now queryable from
   * event_data_citations — a "N sources agreed" admin surface (OPE-55 Phase 3
   * item 3) is intentionally out of scope for this ticket.
   */
  /**
   * OPE-185/OPE-174 — failsoft direct write of a categorical extract_fail_reason
   * on a path that bounces BEFORE mark-done can carry the reason (mirrors the
   * extract-failed path's own direct write). mark-done's conditional spread only
   * writes extract_fail_reason when the result carries one, so it never clobbers
   * this value.
   */
  /**
   * K7.4 / OPE-1408 — write content_length_chars + content_sha256_first16 for
   * the page about to go to `submitExtract`. Every URL fetch that feeds
   * `submitExtract` in this file calls this (pinned by
   * __tests__/extract-context-wiring-ope1408.test.ts).
   *
   * Wrapped in try/catch INSIDE the step body so a transient D1 hiccup on the
   * audit write doesn't fail the pipeline — telemetry is not load-bearing.
   * Per [[feedback_workflow_cosmetic_steps_failsoft]].
   */
  /**
   * OPE-1894 — write the per-source disposition record. Observability, so it
   * fails soft like every other record in this workflow: losing it must not
   * cost the submission. A failed write is logged, which is what the
   * `source-dispositions` heartbeat probe backs up.
   */
  private async persistSourceDispositions(
    step: WorkflowStep,
    stepName: string,
    messageRowId: string,
    dispositions: SourceDisposition[]
  ): Promise<void> {
    await step.do(
      stepName,
      { retries: { limit: 1, delay: "2 seconds", backoff: "constant" }, timeout: "5 seconds" },
      async () => {
        try {
          await getDb(this.env.DB)
            .update(inboundEmails)
            .set({
              sourceDispositions: JSON.stringify(dispositions),
              sourceDispositionsAt: new Date(),
            })
            .where(eq(inboundEmails.id, messageRowId));
        } catch (err) {
          await logError(getDb(this.env.DB), {
            source: "mcp:workflow:source-dispositions",
            message: "source dispositions persist failed",
            error: err,
            context: { messageRowId, stepName },
          });
        }
      }
    );
  }

  private async persistExtractContextStep(
    step: WorkflowStep,
    stepName: string,
    content: string,
    messageRowId: string
  ): Promise<void> {
    await step.do(
      stepName,
      { retries: { limit: 1, delay: "2 seconds", backoff: "constant" }, timeout: "5 seconds" },
      async () => {
        try {
          await persistExtractContext(getDb(this.env.DB), messageRowId, content);
        } catch (err) {
          await logError(getDb(this.env.DB), {
            source: "mcp:workflow:persist-extract-context",
            message: "extract-context persist failed",
            error: err,
            context: { messageRowId, stepName },
          });
        }
      }
    );
  }

  private async recordExtractFailReason(messageRowId: string, reason: string): Promise<void> {
    try {
      await getDb(this.env.DB)
        .update(inboundEmails)
        .set({ extractFailReason: reason })
        .where(eq(inboundEmails.id, messageRowId));
    } catch (err) {
      await logError(getDb(this.env.DB), {
        source: "mcp:workflow:record-extract-fail-reason",
        message: "extract_fail_reason direct write failed",
        error: err,
      });
    }
  }

  /**
   * OPE-847 — link the crawled roster to the event.
   *
   * Approved by John in session 2026-09-07 ("yes, do option (a)"). This is the
   * only place in this pipeline that creates PUBLIC vendor profiles, so it is
   * deliberately the most heavily guarded: `strict` dedup, a per-submission
   * cap, a write-boundary name gate, per-name isolation, and an outcome record
   * whether or not anything was written.
   *
   * Best-effort throughout. The event already exists by the time this runs;
   * roster enrichment failing must never undo a successful submission.
   */
  private async linkRosterBestEffort(
    step: WorkflowStep,
    labelPrefix: string,
    instanceId: string,
    messageRowId: string,
    eventId: string,
    rosterNames: readonly string[],
    rosterSource: import("../email-handlers/secondary-crawl.js").CrawlFieldSource
  ): Promise<void> {
    const rosterSourceUrl = rosterSource.url;
    const batches = planRosterBatches(rosterNames);
    // No roster → no steps at all, rather than one step that does nothing.
    if (batches.length === 0) return;

    // OPE-1731 scope 3 — link as CONFIRMED exhibitors of THIS occurrence only
    // when the roster's page ties the list to it (its year or one of its
    // dates). A list on an organizer's general site says who belongs to the
    // group, not who is at this sale. The roster stays in its `vendor_roster`
    // citation either way, so a declined link is recoverable by a human.
    // Fail-closed: an unreadable event row declines too.
    let tied = false;
    try {
      const [occ] = await getDb(this.env.DB)
        .select({ startDate: events.startDate, endDate: events.endDate })
        .from(events)
        .where(eq(events.id, eventId))
        .limit(1);
      tied =
        !!occ?.startDate &&
        rosterPageTiesToOccurrence(
          { title: rosterSource.title, text: rosterSource.text },
          { startDate: occ.startDate, endDate: occ.endDate ?? null }
        );
    } catch {
      tied = false;
    }
    if (!tied) {
      await recordWorkflowStep(getDb(this.env.DB), {
        instanceId,
        workflowName: "inbound-email",
        inboundEmailId: messageRowId,
        stepName: "roster-vendor-link",
        status: "skipped",
        detail: {
          event_id: eventId,
          source_url: rosterSourceUrl,
          roster_names: rosterNames.length,
          reason: "roster-page-not-tied-to-occurrence",
          created: 0,
          linked: 0,
        },
      }).catch(() => {
        // Cosmetic-failsoft, like every other observability write here.
      });
      return;
    }

    let outcome = emptyRosterLinkOutcome();
    try {
      for (let i = 0; i < batches.length; i++) {
        const batch = batches[i];
        const batchOutcome = await step.do(
          `${labelPrefix}/roster-link[${i}]`,
          {
            retries: { limit: 1, delay: "5 seconds", backoff: "constant" },
            timeout: "60 seconds",
          },
          () =>
            linkRosterBatch(
              getDb(this.env.DB),
              { eventId, names: batch, sourceUrl: rosterSourceUrl },
              {
                // A system write — there is no acting admin behind a crawl.
                actorUserId: null,
                recomputeVendorCompleteness,
                logEnrichment,
              }
            )
        );
        outcome = mergeRosterLinkOutcomes(outcome, batchOutcome);
      }
    } catch (err) {
      await logError(getDb(this.env.DB), {
        message: "roster vendor linking failed; event unaffected",
        error: err,
        source: SOURCE,
        context: { eventId, rosterSourceUrl },
      });
    }

    // Recorded whether or not anything was written. A roster that linked zero
    // vendors and a linking step that never ran must not look the same — the
    // OPE-501 problem, and the reason every other stage here writes its own
    // decline.
    await recordWorkflowStep(getDb(this.env.DB), {
      instanceId,
      workflowName: "inbound-email",
      inboundEmailId: messageRowId,
      stepName: "roster-vendor-link",
      status: outcome.created + outcome.linked + outcome.alreadyLinked > 0 ? "ok" : "skipped",
      detail: {
        event_id: eventId,
        source_url: rosterSourceUrl,
        roster_names: rosterNames.length,
        capped: rosterNames.length > ROSTER_LINK_MAX,
        batches: batches.length,
        created: outcome.created,
        linked: outcome.linked,
        already_linked: outcome.alreadyLinked,
        rejected: outcome.rejected,
        failed: outcome.failed,
        failure_sample: outcome.failures,
        dedup_strategy: "strict",
      },
    }).catch(() => {
      // Cosmetic-failsoft, like every other observability write here.
    });
  }

  /**
   * OPE-1951 / OPE-1952 — per-source provenance (the OPE-540 citation writer)
   * and the self-announcement lane for the `runSubmitPipeline` callers
   * of `submitExtractedEvent` that the fan-out does not cover: the free-text
   * body draft, the fetch-fail body draft and the single-URL tail. OPE-1139
   * wired the lane only into the multi-source fan-out, so a body-only
   * submission ("visit us at Booth 12", no link) created its event and the
   * lane never ran: email f67a2509 (2026-12-23) created event 9caa41d1 with
   * no `self-announced-exhibitor` row.
   *
   * The citation writer had the same gap: these paths wrote no `citations` step
   * row, so the OPE-540 probe sat red from 12-15 (OPE-1952).
   *
   * Same rule as the fan-out's single-candidate site: any resulting event,
   * created or deduped. A multi-event draft is skipped, because a booth
   * announcement cannot be pinned to one of several events.
   */
  private async provenanceAfterSubmit(
    step: WorkflowStep,
    labelPrefix: string,
    instanceId: string,
    messageRowId: string,
    extracted: import("../email-handlers/submit.js").SubmitExtractResult,
    result: HandlerResult,
    emailBody: string | null,
    // OPE-1952 — the source the fields were read from, cited the same way the
    // fan-out's N=1 collapse cites its candidate (`submit/single/cite`).
    cite: {
      source: SubmitSource;
      fromAddress: string;
      snapshot?: import("../email-handlers/pipeline-citations.js").SourceSnapshot;
    }
  ): Promise<HandlerResult> {
    if (result.resultingEventId && extracted.events.length <= 1) {
      await this.recordCitationsBestEffort(
        step,
        `${labelPrefix}/cite`,
        instanceId,
        messageRowId,
        result.resultingEventId,
        extracted,
        cite.source,
        cite.fromAddress,
        emailBody ?? undefined,
        cite.snapshot
      );
      await this.recordSelfAnnouncementBestEffort(
        step,
        labelPrefix,
        instanceId,
        messageRowId,
        result.resultingEventId,
        emailBody
      );
    }
    return result;
  }

  /**
   * OPE-1139 — an exhibitor announcing ITSELF ("visit us at Booth 510"). Runs
   * beside every roster-link call site: created, keeper and fan-out. An existing
   * vendor matched exactly is linked live; anyone else is staged in
   * `exhibitor_proposals` (John, option A). Never creates a vendor.
   *
   * Best-effort like the roster lane: the event already exists. The step record
   * is written on every evaluation, declines included, so "the lane ran and
   * declined" and "the lane never ran" stay distinguishable.
   */
  private async recordSelfAnnouncementBestEffort(
    step: WorkflowStep,
    labelPrefix: string,
    instanceId: string,
    messageRowId: string,
    eventId: string,
    emailBody: string | null
  ): Promise<void> {
    let outcome: Awaited<ReturnType<typeof recordSelfAnnouncedExhibitor>> | { kind: "error" };
    try {
      outcome = await step.do(
        `${labelPrefix}/self-announcement`,
        { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "30 seconds" },
        async () => {
          const [fwd] = await getDb(this.env.DB)
            .select({
              address: inboundEmails.originalSenderAddress,
              auth: inboundEmails.originalSenderAuth,
              aligned: inboundEmails.originalSenderDomainAligned,
            })
            .from(inboundEmails)
            .where(eq(inboundEmails.id, messageRowId))
            .limit(1);
          return recordSelfAnnouncedExhibitor(
            getDb(this.env.DB),
            {
              eventId,
              inboundEmailId: messageRowId,
              originalSenderAddress: fwd?.address ?? null,
              originalSenderAuth: fwd?.auth ?? null,
              originalSenderDomainAligned: fwd?.aligned ?? null,
              body: emailBody,
            },
            { actorUserId: null, recomputeVendorCompleteness, logEnrichment }
          );
        }
      );
    } catch (err) {
      outcome = { kind: "error" };
      await logError(getDb(this.env.DB), {
        message: "self-announced exhibitor step failed; event unaffected",
        error: err,
        source: SOURCE,
        context: { eventId, messageRowId },
      });
    }
    await recordWorkflowStep(getDb(this.env.DB), {
      instanceId,
      workflowName: "inbound-email",
      inboundEmailId: messageRowId,
      stepName: "self-announced-exhibitor",
      status:
        outcome.kind === "linked" ||
        outcome.kind === "already_linked" ||
        outcome.kind === "proposed"
          ? "ok"
          : outcome.kind === "error"
            ? "failed"
            : "skipped",
      detail: { event_id: eventId, ...outcome },
    }).catch(() => {
      // Cosmetic-failsoft, like every other observability write here.
    });
  }

  private async recordCitationsBestEffort(
    step: WorkflowStep,
    label: string,
    // OPE-540 — needed to write the step record. Passed explicitly rather
    // than held as instance state: this class handles one run, but a field
    // that is only *usually* right is how observability starts lying.
    instanceId: string,
    messageRowId: string,
    eventId: string,
    extracted: import("../email-handlers/submit.js").SubmitExtractResult,
    source: SubmitSource,
    fromAddress: string,
    // OPE-457 — the text a body/attachment citation rests on, for the
    // contradiction guard. Only meaningful for non-url sources.
    supportingText?: string,
    // OPE-838 — the fetched page, for the snapshot columns. Only meaningful
    // for url sources; the writer ignores it for the others.
    snapshot?: import("../email-handlers/pipeline-citations.js").SourceSnapshot,
    // OPE-837 — fields the same-site crawl filled from a DIFFERENT page than
    // the one that produced the event. They are withheld from the primary
    // write and cited against their own page instead, because a citation that
    // names the wrong page is worse than no citation: it is checkable, and it
    // is false.
    crawl?: {
      filledFields: readonly string[];
      priceSource: import("../email-handlers/secondary-crawl.js").CrawlFieldSource | null;
      // OPE-840 — the roster and the page it was read from. A separate source
      // from the price: on the specimen the roster is on the organizer's own
      // `?page_id=` pages while the price is on a third-party ticketing host.
      rosterNames?: readonly string[];
      rosterSource?: import("../email-handlers/secondary-crawl.js").CrawlFieldSource | null;
    }
  ): Promise<void> {
    try {
      await step.do(
        label,
        { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
        async () => {
          // OPE-944 — read the forward verdict here rather than threading it
          // through four positional call sites across three methods, none of
          // which holds the row. One indexed PK lookup inside a step that is
          // already best-effort, and it cannot be wired into some paths and not
          // others — which is the `[[feedback_fix_wired_into_one_of_two_parallel_paths]]`
          // failure this codebase keeps re-learning.
          let originalSender:
            import("../email-handlers/pipeline-citations.js").OriginalSenderContext | undefined;
          try {
            const [fwd] = await getDb(this.env.DB)
              .select({
                address: inboundEmails.originalSenderAddress,
                auth: inboundEmails.originalSenderAuth,
              })
              .from(inboundEmails)
              .where(eq(inboundEmails.id, messageRowId))
              .limit(1);
            if (fwd?.auth) originalSender = { address: fwd.address, auth: fwd.auth };
          } catch {
            // Provenance detail is an enrichment of the citation, never a
            // precondition for writing one. Losing it must not lose the row.
          }

          const result = await recordSourceCitations(getDb(this.env.DB), {
            eventId,
            extracted,
            source,
            fromAddress,
            supportingText,
            snapshot,
            excludeConfKeys: crawl?.filledFields,
            originalSender,
          });

          // OPE-837 — the crawl-derived fields, attributed to the page they
          // were actually read from. On the specimen that page is on a
          // different registrable domain than the submitted URL, so this is
          // the only write that can honestly carry the price.
          let crawlInserted = 0;
          if (crawl?.priceSource && crawl.filledFields.length > 0) {
            const priceFields = crawl.filledFields.filter((f) =>
              ["ticketPriceMin", "ticketPriceMax"].includes(f)
            );
            if (priceFields.length > 0) {
              const crawlResult = await recordSourceCitations(getDb(this.env.DB), {
                eventId,
                extracted: {
                  url: crawl.priceSource.url,
                  event: {
                    ticketPriceMin: priceFields.includes("ticketPriceMin")
                      ? (extracted.event as unknown as { ticketPriceMin?: number | null })
                          .ticketPriceMin
                      : null,
                    ticketPriceMax: priceFields.includes("ticketPriceMax")
                      ? (extracted.event as unknown as { ticketPriceMax?: number | null })
                          .ticketPriceMax
                      : null,
                  },
                },
                source: { kind: "url", url: crawl.priceSource.url },
                fromAddress,
                snapshot: {
                  title: crawl.priceSource.title,
                  text: crawl.priceSource.text,
                  fetchedAt: new Date(crawl.priceSource.fetchedAt),
                },
              });
              crawlInserted = crawlResult.inserted;
            }
          }

          // OPE-840 — the roster, cited against the page that listed it.
          //
          // This is the artifact an operator produced BY HAND on this exact
          // event: a `vendor_roster` citation whose source_url is the roster
          // page (`?page_id=21`), not the submitted homepage. It records what
          // a page said and creates NO public data — no vendor rows, no
          // `event_vendors` links, no `vendor_roster_status`. Turning these
          // names into actual vendor links is a separate, customer-facing
          // decision and stays behind John's approval.
          if (crawl?.rosterSource && (crawl.rosterNames?.length ?? 0) > 0) {
            const names = crawl.rosterNames as readonly string[];
            const joined = names.join(", ");
            const value =
              `${names.length} exhibitors listed: ` +
              (joined.length > ROSTER_CITATION_MAX_CHARS
                ? `${joined.slice(0, ROSTER_CITATION_MAX_CHARS)}… (${names.length} total; full list in the secondary-page-crawl step)`
                : joined);
            const rosterResult = await recordSourceCitations(getDb(this.env.DB), {
              eventId,
              extracted: { url: crawl.rosterSource.url, event: {} },
              source: { kind: "url", url: crawl.rosterSource.url },
              fromAddress,
              snapshot: {
                title: crawl.rosterSource.title,
                text: crawl.rosterSource.text,
                fetchedAt: new Date(crawl.rosterSource.fetchedAt),
              },
              extraFields: [{ fieldName: "vendor_roster", value }],
            });
            crawlInserted += rosterResult.inserted;
          }
          // OPE-540 — record the OUTCOME, not just the throw.
          //
          // Until now this step wrote to `workflow_run_steps` only when it
          // FAILED. So a run that wrote no citations and a run where this
          // method was never reached left byte-identical evidence: nothing.
          // Every email-submitted event on 2026-08-24 had zero citations and
          // the cause could not be determined from prod at all — five
          // candidate branches, one observable.
          //
          // `multi-source-fanout` got this right (OPE-537) and it is why that
          // one was diagnosable in a glance. Same treatment here.
          await recordWorkflowStep(getDb(this.env.DB), {
            instanceId,
            workflowName: "inbound-email",
            inboundEmailId: messageRowId,
            stepName: "citations",
            status: result.inserted > 0 ? "ok" : "skipped",
            detail: {
              label,
              event_id: eventId,
              inserted: result.inserted,
              // Null on success; otherwise names WHICH zero-branch fired.
              reason: result.reason,
              // OPE-838 — did this write carry the page snapshot? A citation
              // row with a null source_excerpt is indistinguishable from one
              // written before this shipped, so the step record is where the
              // difference stays visible.
              snapshot: snapshot ? "captured" : "absent",
              // OPE-837 — separated from `inserted` deliberately: a crawl
              // citation and a primary citation are evidence about different
              // pages, and collapsing them into one count would hide which
              // page carried the price.
              crawl_inserted: crawlInserted,
              crawl_source_url: crawl?.priceSource?.url ?? null,
              source_kind: source.kind,
              source_ref:
                source.kind === "url"
                  ? source.url
                  : source.kind === "attachment"
                    ? source.name
                    : "body",
            },
          }).catch(() => {
            // Cosmetic-failsoft, like every other observability write here:
            // losing the record must not cost the citations we just wrote.
          });
          return { inserted: result.inserted, reason: result.reason, crawlInserted };
        }
      );
    } catch (err) {
      // Never propagate — provenance is additive; the event is already created.
      await logError(getDb(this.env.DB), {
        level: "warn",
        source: "mcp:workflow:pipeline-citations",
        message: "recordSourceCitations failed; event unaffected",
        error: err,
      }).catch(() => {});
    }
  }

  /**
   * OPE-378 / OPE-458 — record provenance for the sources Phase A.9 folded away.
   *
   * A collapsed sibling created no event, but it was a real, independent source
   * that asserted these values. Its citation rows belong on the survivor's
   * event: that coexistence is exactly the "N sources agreed on this date"
   * signal, and it is the only thing that survives the collapse.
   *
   * Best-effort throughout, like every other citation write here — the event
   * exists whether or not provenance lands.
   */
  private async recordMergedSiblingCitations(
    step: WorkflowStep,
    labelPrefix: string,
    instanceId: string,
    messageRowId: string,
    eventId: string,
    siblings: ReadonlyArray<{
      source: SubmitSource;
      extracted: import("../email-handlers/submit.js").SubmitExtractResult;
      snapshot?: import("../email-handlers/pipeline-citations.js").SourceSnapshot;
    }>,
    fromAddress: string,
    emailBody: string
  ): Promise<void> {
    for (let i = 0; i < siblings.length; i++) {
      await this.recordCitationsBestEffort(
        step,
        `${labelPrefix}/cite-merged[${i}]`,
        instanceId,
        messageRowId,
        eventId,
        siblings[i].extracted,
        siblings[i].source,
        fromAddress,
        emailBody,
        siblings[i].snapshot
      );
    }
  }

  private async runMultiSourcePipeline(
    step: WorkflowStep,
    sources: SubmitSource[],
    subject: string,
    fromAddress: string,
    hasAttachments: boolean,
    links: LinkSelection,
    // Passed to each URL source's submitExtract so the AI's two-section
    // prompt can prefer body dates over the linked page's (analyst D1).
    emailBody: string,
    messageRowId: string,
    instanceId: string,
    // OPE-1894 — the routing-time record; Phase A writes outcomes over it.
    sourceDispositions: SourceDisposition[]
  ): Promise<HandlerResult> {
    // OPE-501 item 2 — the source list, recorded BEFORE the fan-out.
    //
    // `reply_kind='ok-multi'` with one resulting event is a normal output of
    // this method. Whether that reflects correct dedup or the over-collapse of
    // OPE-459 defect 3 depends entirely on what the source list held — which
    // nothing returned, because it only ever existed in memory. Writing it down
    // is what makes "N sources in, M events out" attributable afterwards.
    await recordWorkflowStep(getDb(this.env.DB), {
      instanceId,
      workflowName: "inbound-email",
      inboundEmailId: messageRowId,
      stepName: "multi-source-fanout",
      status: "ok",
      detail: {
        source_count: sources.length,
        links_skipped_over_cap: links.skipped.length,
        sources: sources.map((src) => ({
          kind: src.kind,
          // Identifier per kind: the url for a url source, the filename for an
          // attachment, "body" for prose. Enough to line a source up against the
          // citations the run produced.
          ref: src.kind === "url" ? src.url : src.kind === "attachment" ? src.name : "body",
          text_chars: "text" in src && typeof src.text === "string" ? src.text.length : null,
        })),
      },
    });

    interface SourceCandidate {
      // Single-event-shaped (events = [event]); url carries provenance
      // ("" for body-sourced events → submitEvent omits sourceUrl).
      extracted: import("../email-handlers/submit.js").SubmitExtractResult;
      fetchMethod: "standard" | "browser-rendering" | null;
      // OPE-68 — this candidate came from an OCR'd attachment (drives the
      // attachmentEventsCreated reply signal). `imageKey` is set only when the
      // attachment was an image (drives the poster-as-hero best-effort set).
      fromAttachment: boolean;
      imageKey?: string;
      // OPE-69 — the originating source, threaded into Phase C so per-source
      // event_data_citations rows can be attributed (url / body / attachment).
      source: SubmitSource;
      // OPE-838 scope 3/4 — what the fetched page SAID, captured here because
      // this is the only place that still holds it. `fetched` goes out of scope
      // at the end of Phase A; by Phase C there is an event id and no page. The
      // citation writer stores it as source_title / source_excerpt /
      // source_content_hash / source_fetched_at, which is what makes the
      // DERIVED `source_verifiable` true. Absent for body/attachment/subject
      // candidates, which were never fetched.
      snapshot?: import("../email-handlers/pipeline-citations.js").SourceSnapshot;
      // OPE-378 / OPE-458 — candidates Phase A.9 folded into THIS one. They no
      // longer produce their own event (that was the over-split defect), but
      // they were still independent sources that cited these fields, so their
      // provenance is recorded against the survivor's event. Dropping it would
      // trade the over-split defect for a silent loss of the "N sources agreed"
      // signal OPE-69 exists to capture.
      // OPE-837 — what the same-site nav crawl contributed to THIS candidate.
      // Carried so the reply and the citation writer can attribute a field to
      // the secondary page it actually came from, rather than to the primary
      // page that never mentioned it.
      crawlFilledFields?: string[];
      crawlRosterNames?: string[];
      crawlPriceSource?: import("../email-handlers/secondary-crawl.js").CrawlFieldSource | null;
      crawlRosterSource?: import("../email-handlers/secondary-crawl.js").CrawlFieldSource | null;
      mergedSiblings?: Array<{
        source: SubmitSource;
        extracted: import("../email-handlers/submit.js").SubmitExtractResult;
        // OPE-838 — the folded sibling's OWN page, not the survivor's. A
        // sibling is a genuinely independent source; citing it against the
        // survivor's snapshot would attribute the wrong page's text.
        snapshot?: import("../email-handlers/pipeline-citations.js").SourceSnapshot;
      }>;
    }
    interface SourceFailure {
      url: string;
      kind: "fetch-failed" | "extract-failed";
      /** OPE-1249 — extract-failed only: why, in the extract_fail_reason vocabulary. */
      reason?: string;
    }
    const candidates: SourceCandidate[] = [];
    const sourceFailures: SourceFailure[] = [];
    // OPE-837 — the first URL source that actually produced an event. Its nav
    // is what Phase A.7 crawls. Only one page per submission is crawled: the
    // page the submitter pointed at is the authority, and crawling every URL
    // in a multi-link email would multiply the fetch budget by the link count.
    let primaryPage: CrawlFetchResult | null = null;
    // OPE-1408 — see the persist-extract-context call in Phase A.
    let extractContextPersisted = false;

    // ── Phase A: extract candidate events from every source. ──────────
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i];
      // Body prose AND OPE-68 OCR'd attachments both extract via the free-text
      // path (submitFreeTextExtract over their text) and share the same
      // minimum-fields gate. The only difference is provenance tagging.
      if (source.kind === "body" || source.kind === "attachment") {
        const isAttachment = source.kind === "attachment";
        const stepLabel = isAttachment
          ? `submit/attachment[${i}]/extract`
          : "submit/bodytext/extract";
        try {
          const extracted = await step.do(
            stepLabel,
            {
              retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
              timeout: EXTRACT_STEP_TIMEOUT,
            },
            () => submitFreeTextExtract(this.env, source.text)
          );
          for (const ev of extracted.events) {
            // Same minimum-fields gate the B2 free-text path applies, so a
            // body/poster that extracts a near-empty event (name only)
            // contributes nothing rather than a thin PENDING row.
            const hasMinFields = !!ev.name && (!!ev.startDate || !!ev.venueName);
            if (!hasMinFields) continue;
            candidates.push({
              extracted: { ...extracted, event: ev, events: [ev] },
              fetchMethod: null,
              fromAttachment: isAttachment,
              imageKey: isAttachment ? source.imageKey : undefined,
              source,
            });
          }
        } catch {
          // No usable event in the prose/poster — expected for accompanying
          // text or an unreadable flyer. Swallowed by design (Phase A docblock).
        }
        continue;
      }
      // URL source: fetch then AI-extract, each its own checkpoint.
      const labelPrefix = `submit/multi[${i}]`;
      let fetched: import("../email-handlers/submit.js").SubmitFetchResult;
      try {
        fetched = await step.do(
          `${labelPrefix}/fetch-url`,
          {
            retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
            timeout: "30 seconds",
          },
          () => submitFetch(this.env, source.url, { sender: fromAddress })
        );
      } catch {
        // OPE-277 — parity with the single-source path (OPE-193): the multi-source
        // fan-out never got the share-redirect recovery, so a share/redirect host
        // (share.google / g.co / youtu.be / fb.me) that 429s server-side fetchers
        // before emitting its `Location` died here as `fetch-failed`, losing real
        // submissions (two lost 2026-07-19/20). Try ONE manual redirect hop with a
        // browser UA and, if it resolves to a real page, fetch THAT instead.
        // Strictly additive: any miss falls through to the unchanged fetch-failed.
        let recovered: import("../email-handlers/submit.js").SubmitFetchResult | null = null;
        if (isShareRedirectHost(source.url)) {
          try {
            const resolvedUrl = await step.do(
              `${labelPrefix}/resolve-share-redirect`,
              {
                retries: { limit: 1, delay: "5 seconds", backoff: "constant" },
                timeout: "20 seconds",
              },
              () => resolveShareRedirect(source.url)
            );
            if (resolvedUrl) {
              recovered = await step.do(
                `${labelPrefix}/fetch-resolved-url`,
                {
                  retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
                  timeout: "30 seconds",
                },
                () => submitFetch(this.env, resolvedUrl, { sender: fromAddress })
              );
            }
          } catch {
            recovered = null;
          }
        }
        if (!recovered) {
          sourceFailures.push({ url: source.url, kind: "fetch-failed" });
          continue;
        }
        fetched = recovered;
      }
      // OPE-1408 — the row holds ONE extract context, so the first URL source
      // that fetched writes it (the page the submitter pointed at first).
      if (!extractContextPersisted) {
        extractContextPersisted = true;
        await this.persistExtractContextStep(
          step,
          `${labelPrefix}/persist-extract-context`,
          fetched.content,
          messageRowId
        );
      }
      try {
        const extracted = await step.do(
          `${labelPrefix}/ai-extract`,
          {
            retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
            timeout: EXTRACT_STEP_TIMEOUT,
          },
          () => submitExtract(this.env, fetched, emailBody)
        );
        // `new Date()` rather than a step-recorded timestamp: the fetch just
        // completed in this same Phase-A iteration, and Workflow step retries
        // re-run the fetch, so the wall clock here IS when the bytes arrived.
        await this.flagIfInsecureTransport(
          step,
          fetched,
          messageRowId,
          `${labelPrefix}/flag-insecure-transport`
        );
        const fetchedAt = new Date();
        if (!primaryPage && extracted.events.length > 0) {
          primaryPage = {
            url: fetched.url,
            content: fetched.content,
            title: fetched.title,
            // `links` is absent when the main app predates OPE-837; the crawl
            // then finds no targets and costs nothing, rather than throwing.
            links: fetched.links ?? [],
          };
        }
        for (const ev of extracted.events) {
          candidates.push({
            extracted: { ...extracted, event: ev, events: [ev] },
            fetchMethod: fetched.fetchMethod,
            fromAttachment: false,
            source,
            snapshot: { title: fetched.title, text: fetched.content, fetchedAt },
          });
        }
      } catch (err) {
        sourceFailures.push({
          url: source.url,
          kind: "extract-failed",
          reason: classifyExtractFailure(err),
        });
      }
    }

    // OPE-1894 — Phase A is the one place that knows, per source, whether it
    // produced a candidate, failed, or read cleanly and found nothing. Recorded
    // now, before A.7's crawl and A.9's collapse change what a candidate means.
    await this.persistSourceDispositions(
      step,
      "submit/record-source-outcomes",
      messageRowId,
      applySourceOutcomes(
        sourceDispositions,
        phaseASourceOutcomes(sources, candidates, sourceFailures)
      )
    );

    // ── Phase A.7 (OPE-837): crawl the SITE's own nav. ────────────────
    //
    // Phase A fanned out over the URLs in the EMAIL. That axis was never the
    // problem: a bare-URL submission has exactly one, the extractor read it
    // correctly, and the price, the 63-name exhibitor roster and the organizer
    // identity all sat one hop away on nav pages nothing ever opened. OPE-744,
    // OPE-526 and OPE-175 each ask for a field that lives on such a page, and
    // none of them can succeed while the extractor never opens it.
    //
    // Bounded on purpose: one primary page per submission, same registrable
    // domain, only links whose text or slug classifies to something carrying
    // event fields, robots.txt honoured, and fill-empty-only on the way back
    // in. A site with no such nav performs zero fetches.
    if (primaryPage) {
      let crawlStepSeq = 0;
      const crawlPage = primaryPage;
      try {
        const enrichment = await crawlSecondaryPages(crawlPage, {
          fetchPage: async (url: string) => {
            const seq = crawlStepSeq++;
            try {
              const page = await step.do(
                `submit/crawl[${seq}]/fetch`,
                {
                  retries: { limit: 1, delay: "5 seconds", backoff: "constant" },
                  timeout: "30 seconds",
                },
                () => submitFetch(this.env, url, { sender: fromAddress })
              );
              return {
                url: page.url,
                content: page.content,
                title: page.title,
                links: page.links ?? [],
              };
            } catch {
              // One secondary page failing is not a failed submission — the
              // primary event already exists. Recorded as `fetch-failed` in
              // the page record so a silent miss stays visible.
              return null;
            }
          },
          fetchRobots: async (robotsUrl: string) => {
            try {
              // OPE-1787 — the host came from an inbound email, so the read
              // goes through the OPE-1370 guard (each redirect hop checked,
              // body streamed). A prefix of ROBOTS_MAX_BYTES, never a failure:
              // RFC 9309 §2.5 lets a crawler parse only the first 500 KiB.
              const res = await guardedFetch(robotsUrl, {
                maxBytes: ROBOTS_MAX_BYTES,
                timeoutMs: 10_000,
                headers: { "user-agent": CRAWL_USER_AGENT },
              });
              return { status: res.status, body: await res.textPrefix(ROBOTS_MAX_BYTES) };
            } catch {
              return null;
            }
          },
          wait: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
          userAgent: CRAWL_USER_AGENT,
        });

        // Scope 5 — every page considered gets a record, INCLUDING the ones
        // that produced nothing. "Did the crawl run?" has to be answerable
        // from the workflow record alone, which is the OPE-501 problem this
        // would otherwise reproduce in a new place. A crawl that finds nothing
        // and a crawl that never ran must not look the same.
        await recordWorkflowStep(getDb(this.env.DB), {
          instanceId,
          workflowName: "inbound-email",
          inboundEmailId: messageRowId,
          stepName: "secondary-page-crawl",
          status: "ok",
          detail: {
            primary_url: crawlPage.url,
            links_seen: crawlPage.links.length,
            pages_considered: enrichment.pages.length,
            pages_fetched: enrichment.fetchCount,
            robots: enrichment.robots,
            elapsed_ms: enrichment.elapsedMs,
            text_chars_fetched: enrichment.textCharsFetched,
            roster_names: enrichment.rosterNames.length,
            // The NAMES, not only the count. Scope 3's write half (feeding
            // these to `create_or_link_vendor`) is deliberately NOT in this
            // change — see the ticket receipt — so this record is where the
            // roster durably lives meanwhile. Storing only a count would throw
            // away the one expensive thing the crawl produced and make the
            // follow-up re-fetch every page to get it back.
            roster: enrichment.rosterNames.slice(0, 200),
            ticket_price_min: enrichment.ticketPriceMin,
            ticket_price_max: enrichment.ticketPriceMax,
            ticket_url: enrichment.ticketUrl,
            pages: enrichment.pages.map((pg) => ({
              url: pg.url,
              anchor_text: pg.anchorText,
              hint_class: pg.hintClass,
              final_class: pg.finalClass,
              outcome: pg.outcome,
              produced_fields: pg.producedFields,
              roster_count: pg.rosterCount,
              text_chars: pg.textChars,
              off_site_ticket_hop: pg.offSiteTicketHop,
            })),
          },
        });

        // Fill-empty-only, and only onto candidates from the page we crawled.
        for (const candidate of candidates) {
          if (candidate.source.kind !== "url") continue;
          if (candidate.source.url !== crawlPage.url && candidate.extracted.url !== crawlPage.url) {
            continue;
          }
          const filled = applyCrawlEnrichment(
            candidate.extracted.event as unknown as {
              ticketUrl: string | null;
              ticketPriceMin: number | null;
              ticketPriceMax: number | null;
            },
            enrichment,
            crawlPage.url
          );
          if (filled.length > 0) {
            candidate.crawlFilledFields = filled;
            candidate.crawlPriceSource = enrichment.priceSource;
          }
          if (enrichment.rosterNames.length > 0) {
            candidate.crawlRosterNames = enrichment.rosterNames;
            candidate.crawlRosterSource = enrichment.rosterSources[0] ?? null;
          }
        }
      } catch (err) {
        // The crawl is enrichment. It must never cost the submission the event
        // the primary page already produced, so any unexpected failure is
        // recorded and swallowed rather than thrown.
        await recordWorkflowStep(getDb(this.env.DB), {
          instanceId,
          workflowName: "inbound-email",
          inboundEmailId: messageRowId,
          stepName: "secondary-page-crawl",
          status: "failed",
          detail: {
            primary_url: crawlPage.url,
            error: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }

    // ── Phase A.5 (OPE-277): subject line as a last-resort source. ────
    // When no source (URL fetch / body prose / attachment OCR) yielded an
    // extractable event — e.g. a share-link that 429'd plus a body that is just
    // that URL — the SUBJECT often still carries the event ("Maine Lobster
    // Festival - A Seafood Festival - Rockland, Maine"). Run it through the same
    // free-text extractor + minimum-fields gate as body prose. Gated on
    // candidates.length === 0 so well-formed submissions never pay the extra AI
    // call, and tagged as a body-provenance source (there is no distinct subject
    // provenance in the citation union).
    if (candidates.length === 0 && subject.trim().length > 0) {
      try {
        const extracted = await step.do(
          "submit/subject/extract",
          {
            retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
            timeout: EXTRACT_STEP_TIMEOUT,
          },
          () => submitFreeTextExtract(this.env, subject)
        );
        for (const ev of extracted.events) {
          const hasMinFields = !!ev.name && (!!ev.startDate || !!ev.venueName);
          if (!hasMinFields) continue;
          candidates.push({
            extracted: { ...extracted, event: ev, events: [ev] },
            fetchMethod: null,
            fromAttachment: false,
            source: { kind: "body", text: subject },
          });
        }
      } catch {
        // Subject carried nothing usable — fall through to the existing bounce.
      }
    }

    // ── Phase A.9 (OPE-378 / OPE-458): collapse in-flight siblings. ───
    //
    // Every phase above emits candidates independently — body prose, each URL,
    // each attachment, the subject — and nothing has yet asked whether two of
    // them are the same event. Phase C's dedup runs each candidate against the
    // CATALOG, never against its own batch, and cannot cover this even in
    // principle: `findDuplicate` bails on a candidate with no parseable start
    // date, so the Vineyard pair (one dated, one not, six seconds apart) was
    // mutually invisible and the second landed with a `-2` slug.
    //
    // Collapsing BEFORE Phase B is deliberate — a submission that clusters back
    // down to one candidate now takes the N=1 path and gets the rich
    // single-event reply, instead of a "we created 2 events" list that was
    // never true.
    // OPE-1123 — drop "events" named after a LISTING page before they can
    // cluster or be created (see listing-page-title.ts for the narrow rule).
    const listingDrops = listingCandidatesToDrop(
      candidates.map((c) => ({ name: c.extracted.event.name, kind: c.source.kind }))
    );
    if (listingDrops.length > 0) {
      console.warn(
        `[submit/listing-page] dropped ${listingDrops.length} listing-page candidate(s): ` +
          listingDrops.map((i) => `"${candidates[i].extracted.event.name}"`).join("; ")
      );
      const keep = candidates.filter((_, i) => !listingDrops.includes(i));
      candidates.length = 0;
      candidates.push(...keep);
    }

    const clusterInput = candidates.map((c, idx) => ({
      idx,
      name: c.extracted.event.name,
      startDate: c.extracted.event.startDate,
      endDate: c.extracted.event.endDate,
      venueName: c.extracted.event.venueName,
      description: c.extracted.event.description,
      imageKey: c.imageKey,
      url: c.extracted.url,
    }));
    const cluster = clusterSubmissionCandidates(clusterInput);
    if (cluster.collapsed.length > 0) {
      // Salvage what the loser carried and the winner does not. Without this,
      // a poster-sourced candidate can lose to a richer URL-sourced one and
      // take the flyer with it — which IS OPE-378 defect 5, just relocated.
      for (const c of cluster.collapsed) {
        const winner = candidates[cluster.kept[c.intoIndex].idx];
        const loser = candidates[c.candidate.idx];
        if (!winner.imageKey && loser.imageKey) {
          winner.imageKey = loser.imageKey;
          winner.fromAttachment = true;
        }
        // Gap-fill, never overwrite. The survivor won on richness, but a loser
        // routinely carries a field the winner lacks — the URL candidate has
        // `source_url`, the body candidate has the venue — and keeping only one
        // of them is how a merge quietly loses data. Same discipline
        // `merge_events` applies to its source-* fields.
        //
        // Safe for provenance: `sourceIdentity` derives a body/attachment
        // citation from the SENDER, not from `extracted.url`, so filling the
        // URL in cannot make a body-sourced citation claim it read a page.
        if (!winner.extracted.url && loser.extracted.url) {
          winner.extracted = { ...winner.extracted, url: loser.extracted.url };
        }
        const wEvent = winner.extracted.event as unknown as Record<string, unknown>;
        const lEvent = loser.extracted.event as unknown as Record<string, unknown>;
        for (const k of Object.keys(lEvent)) {
          const have = wEvent[k];
          const isEmpty = have === null || have === undefined || have === "";
          const incoming = lEvent[k];
          if (isEmpty && incoming !== null && incoming !== undefined && incoming !== "") {
            wEvent[k] = incoming;
          }
        }
        (winner.mergedSiblings ??= []).push({
          source: loser.source,
          extracted: loser.extracted,
          snapshot: loser.snapshot,
        });
      }
      // warn, not log: a collapse means the extractor emitted the same event
      // more than once, which is worth seeing in the tail even when the outcome
      // is correct. (Also the only console level this repo's lint allows.)
      console.warn(
        `[submit/cluster] ${candidates.length} candidates -> ${cluster.kept.length}: ` +
          cluster.collapsed.map((c) => `"${c.candidate.name}" -> "${c.intoName}"`).join("; ")
      );
      const survivors = cluster.kept.map((k) => candidates[k.idx]);
      candidates.length = 0;
      candidates.push(...survivors);
    }

    // ── Phase A.95 (OPE-458 scope 2): is the SOURCE stale, not the events? ──
    //
    // The per-event past-date guard (scope 1) already refuses to file a
    // 26-month-old candidate as current. But told one at a time, "this event is
    // in the past" is a fact about the event. Told about EVERY candidate a page
    // produced, the same fact is about the PAGE — and that is the one the
    // submitter can actually act on. They cannot un-hold a past event; they can
    // tell us the organizer's page has not been touched since 2024.
    //
    // Runs after clustering so a collapsed duplicate is not counted twice as
    // evidence, and before Phase B so the single-event path gets the note too.
    const staleDomains: string[] = [];
    {
      const byUrl = new Map<string, typeof candidates>();
      for (const c of candidates) {
        if (c.source.kind !== "url") continue;
        const url = c.extracted.url || c.source.url;
        if (!url) continue;
        const bucket = byUrl.get(url);
        if (bucket) bucket.push(c);
        else byUrl.set(url, [c]);
      }
      for (const [url, group] of byUrl) {
        const verdict = classifySourceStaleness(
          group.map((c) => ({ startDate: c.extracted.event.startDate })),
          Date.now()
        );
        if (!verdict.stale) continue;
        const domain = sourceDomainOf(url);
        console.warn(
          `[submit/stale-source] ${domain ?? url}: ${verdict.reason} (row ${messageRowId})`
        );
        if (domain && !staleDomains.includes(domain)) staleDomains.push(domain);
      }
    }
    if (staleDomains.length > 0) {
      // Reaches the REVIEWER. Flag rather than block: the events may still be
      // real, they are simply the wrong year, and a human deciding that is a
      // better outcome than either publishing or discarding them silently.
      //
      // Best-effort, like every other telemetry write in this workflow. A
      // review flag and a reliability counter must never be able to fail a
      // submission that otherwise succeeded — the submitter's events matter
      // more than our bookkeeping about them, and the note still reaches them
      // either way because it rides on `staleDomains`, not on this write.
      try {
        await step.do(
          "submit/stale-source/mark",
          { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
          async () => {
            const db = getDb(this.env.DB);
            await db
              .update(inboundEmails)
              .set({ flaggedForReview: 1 })
              .where(eq(inboundEmails.id, messageRowId));
            // Marks the DOMAIN, so a source that does this repeatedly becomes
            // visible as a pattern rather than as N unrelated submissions.
            // `source_reliability.n_stale` has existed since GW1 and nothing
            // has ever written it; this is its first writer.
            let marked = 0;
            for (const d of staleDomains) {
              if (await recordSourceStale(db, d)) marked++;
            }
            return { flagged: true, domains: staleDomains, marked };
          }
        );
      } catch (err) {
        await logError(getDb(this.env.DB), {
          level: "warn",
          source: "mcp:workflow:stale-source",
          message: "stale-source marking failed; submission unaffected",
          error: err,
          context: { messageRowId, staleDomains },
        }).catch(() => {});
      }
    }

    // ── Phase B: N=1 collapse → existing single-event rich reply. ─────
    if (candidates.length === 1 && sourceFailures.length === 0) {
      const only = candidates[0];
      const res = await this.submitExtractedEvent(
        step,
        only.extracted,
        subject,
        fromAddress,
        hasAttachments,
        only.fetchMethod,
        messageRowId,
        false,
        // OPE-465 — this candidate's own captured page text, plus the email
        // body. The snapshot is page-level, which is all the grounding check
        // needs: it asks whether the text SAYS the value, not where in it.
        candidateSourceTexts(only, emailBody)
      );
      // OPE-68 — when this lone candidate came from a poster/PDF and a NEW
      // event was created (ok / ok-medium / ok-low), set the poster as its
      // hero (image attachments only) and thread the outcome-aware signal so
      // the reply says "we read your poster" instead of the old "we don't
      // process attachments" copy.
      // OPE-378 / OPE-458 — this lone candidate may BE a cluster: if Phase A.9
      // folded siblings into it, their provenance still belongs on the event
      // (whether it was created here or matched an existing row).
      // OPE-540 — cite the lone candidate's OWN source.
      //
      // THE defect. This N=1 collapse branch delegates to
      // `submitExtractedEvent`, which creates events and writes no citation at
      // all, and the only citation call here was the one below — which fires
      // exclusively for siblings Phase A.9 FOLDED IN. So the candidate's own
      // source, the one that actually produced the event, was never recorded.
      //
      // It reads as a rare edge case and is the opposite: `source_count` is 1
      // on every fanout run in `workflow_run_steps`, so the N=1 collapse is the
      // ordinary shape and the per-source loop below it is the exception. That
      // is why `event_data_citations` holds 108 pipeline rows in four months
      // against 1,140 written by hand, and why the pipeline's last write was
      // 2026-08-23 01:47:31 — the last time two sources survived to the loop.
      //
      // The consequence is not cosmetic. OPE-537 named "zero citations + null
      // source_url" as the signature for finding fabricated rows; while the
      // most common path emits no citations, that signature matches almost
      // every honest event too and identifies nothing.
      //
      // Best-effort and idempotent per (event, field, source_url), so a retry
      // or a redelivery cannot duplicate, and citing a DEDUPED event is
      // deliberate — "another source also asserted this field" is the signal.
      if (res.resultingEventId) {
        await this.recordCitationsBestEffort(
          step,
          "submit/single/cite",
          instanceId,
          messageRowId,
          res.resultingEventId,
          only.extracted,
          only.source,
          fromAddress,
          emailBody,
          only.snapshot,
          // OPE-837 — this N=1 collapse is the DOMINANT path, not an edge
          // case: `source_count` is 1 on every fanout run in
          // `workflow_run_steps`, and a bare-URL submission — the exact shape
          // this ticket is about — always lands here. Omitting the crawl
          // context on this branch alone would have wired the provenance fix
          // into two of three parallel paths and left the specimen itself
          // mis-attributing its price to the homepage.
          only.crawlFilledFields || only.crawlRosterNames
            ? {
                filledFields: only.crawlFilledFields ?? [],
                priceSource: only.crawlPriceSource ?? null,
                rosterNames: only.crawlRosterNames,
                rosterSource: only.crawlRosterSource ?? null,
              }
            : undefined
        );
        // OPE-847 — link the roster. Same three call sites as the citation
        // above, deliberately: the previous ticket's provenance fix reached
        // two of them and missed this one, which is the dominant path.
        if (only.crawlRosterNames?.length && only.crawlRosterSource) {
          await this.linkRosterBestEffort(
            step,
            "submit/single",
            instanceId,
            messageRowId,
            res.resultingEventId,
            only.crawlRosterNames,
            only.crawlRosterSource
          );
        }
        // OPE-1139 — the sender announcing itself as an exhibitor. Every site
        // that links a roster also runs this (OPE-847's three-site discipline).
        await this.recordSelfAnnouncementBestEffort(
          step,
          "submit/single",
          instanceId,
          messageRowId,
          res.resultingEventId,
          emailBody
        );
      }
      if (only.mergedSiblings?.length && res.resultingEventId) {
        await this.recordMergedSiblingCitations(
          step,
          "submit/single",
          instanceId,
          messageRowId,
          res.resultingEventId,
          only.mergedSiblings,
          fromAddress,
          emailBody
        );
      }
      const created =
        !!res.resultingEventId &&
        (res.replyKind === "ok" || res.replyKind === "ok-medium" || res.replyKind === "ok-low");
      if (only.fromAttachment && created) {
        if (only.imageKey && res.resultingEventId) {
          await this.setEventHeroFromPoster(
            step,
            "submit/poster-hero",
            res.resultingEventId,
            only.imageKey
          );
        }
        return {
          ...res,
          replyParams: {
            ...(res.replyParams ?? {}),
            attachmentsRead: true,
            attachmentEventsCreated: 1,
            ...(staleDomains.length > 0 ? { staleSourceDomains: staleDomains } : {}),
          },
        };
      }
      // OPE-458 scope 2 — reaches the SUBMITTER. Threaded here rather than at
      // each reply kind, because the note is about the source they sent, not
      // about which outcome we reached.
      if (staleDomains.length > 0) {
        return {
          ...res,
          replyParams: { ...(res.replyParams ?? {}), staleSourceDomains: staleDomains },
        };
      }
      return res;
    }

    // ── Phase C: fan out over every candidate, dedup-then-submit. ─────
    interface SourceOutcome {
      kind: "created" | "already-exists" | "submit-failed" | "extract-failed" | "fetch-failed";
      eventName?: string;
      eventSlug?: string;
      /** OPE-431 — matched row's status. Required before the bullet may link
       *  the public URL; a PENDING/REJECTED slug 404s. */
      eventStatus?: string;
      url?: string;
      /** OPE-1731 — the row this outcome landed on, so one row is one line. */
      eventId?: string | null;
    }
    const outcomes: SourceOutcome[] = [];
    let firstCreatedEventId: string | null = null;
    // OPE-68 — how many CREATED events came from an OCR'd attachment. Threaded
    // into the reply so copy can reflect "we read your poster/PDF".
    let attachmentEventsCreated = 0;
    // OPE-1253 — candidates the floor refused; never rows.
    const refusedCandidates: Array<{
      name: string;
      reason: EmailCandidateRefusal;
      url?: string;
    }> = [];

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const { extracted } = cand;
      const sourceUrl = extracted.url; // "" for body-sourced events
      const labelPrefix = `submit/source-event[${i}]`;
      const candTexts = candidateSourceTexts(cand, emailBody);
      const candRefusal = refusalForCandidate(extracted, candTexts);
      if (candRefusal) {
        await recordCandidateRefusal(this.env, extracted, candTexts, messageRowId, candRefusal);
        refusedCandidates.push({
          name: extracted.event.name ?? "",
          reason: candRefusal,
          url: sourceUrl || undefined,
        });
        continue;
      }
      try {
        const dedup = await step.do(
          `${labelPrefix}/check-duplicate`,
          { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
          () => submitCheckDuplicate(this.env, extracted)
        );
        if (dedup.isDuplicate && dedup.existingEventSlug) {
          outcomes.push({
            kind: "already-exists",
            eventName: dedup.existingEventName ?? extracted.event.name,
            eventSlug: dedup.existingEventSlug,
            eventStatus: dedup.existingEventStatus,
            url: sourceUrl || undefined,
            eventId: dedup.existingEventId,
          });
          // OPE-69 — the candidate deduped into an existing event: attach THIS
          // source's provenance to the keeper before dropping the candidate, so
          // "another source also cited these fields" is preserved. Best-effort.
          if (dedup.existingEventId) {
            // OPE-1152 — stage what the candidate carried that the keeper lacks.
            await this.stageEnrichBestEffort(step, `${labelPrefix}/enrich-proposal`, {
              existingEventId: dedup.existingEventId,
              url: sourceUrl,
              event: extracted.event as unknown as Record<string, unknown>,
              matchType: dedup.matchType ?? null,
              path: "multi-source",
              inboundEmailId: messageRowId,
              fromAddress,
            });
            await this.recordCitationsBestEffort(
              step,
              `${labelPrefix}/cite-keeper`,
              instanceId,
              messageRowId,
              dedup.existingEventId,
              extracted,
              cand.source,
              fromAddress,
              emailBody,
              cand.snapshot,
              cand.crawlFilledFields || cand.crawlRosterNames
                ? {
                    filledFields: cand.crawlFilledFields ?? [],
                    priceSource: cand.crawlPriceSource ?? null,
                    rosterNames: cand.crawlRosterNames,
                    rosterSource: cand.crawlRosterSource ?? null,
                  }
                : undefined
            );
            // OPE-847 — the keeper branch is deliberately included: OPE-175
            // ("inbound dedup should enrich with roster") is one of the three
            // tickets this work exists to unblock, and excluding it would
            // leave that ask unaddressed. Higher blast radius, same guards.
            if (cand.crawlRosterNames?.length && cand.crawlRosterSource) {
              await this.linkRosterBestEffort(
                step,
                `${labelPrefix}/keeper`,
                instanceId,
                messageRowId,
                dedup.existingEventId,
                cand.crawlRosterNames,
                cand.crawlRosterSource
              );
            }
            await this.recordSelfAnnouncementBestEffort(
              step,
              `${labelPrefix}/keeper`,
              instanceId,
              messageRowId,
              dedup.existingEventId,
              emailBody
            );
            if (cand.mergedSiblings?.length) {
              await this.recordMergedSiblingCitations(
                step,
                `${labelPrefix}/keeper`,
                instanceId,
                messageRowId,
                dedup.existingEventId,
                cand.mergedSiblings,
                fromAddress,
                emailBody
              );
            }
          }
          continue;
        }
        const submitted = await step.do(
          `${labelPrefix}/submit-event`,
          {
            retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
            timeout: "15 seconds",
          },
          () =>
            submitEvent(this.env, extracted, fromAddress, {
              inboundEmailId: messageRowId,
              dedupWasBlind: dedup.dedupWasBlind === true,
              dedupStagesSkipped: dedup.stagesSkipped ?? null,
              // OPE-465 — this candidate's own text (its page, or its poster's
              // OCR text — OPE-1253), plus the email body.
              sourceTexts: candidateSourceTexts(cand, emailBody),
            })
        );
        outcomes.push({
          kind: "created",
          eventName: submitted.eventName,
          eventSlug: submitted.slug,
          url: sourceUrl || undefined,
          eventId: submitted.id,
        });
        if (!firstCreatedEventId) firstCreatedEventId = submitted.id;
        // OPE-69 — record this source's provenance on the newly-created event.
        // Best-effort: never fails the pipeline (the event already exists).
        await this.recordCitationsBestEffort(
          step,
          `${labelPrefix}/cite`,
          instanceId,
          messageRowId,
          submitted.id,
          extracted,
          cand.source,
          fromAddress,
          emailBody,
          cand.snapshot,
          // OPE-840 — gated on EITHER signal. Gating on `crawlFilledFields`
          // alone would drop the roster citation on any site that publishes an
          // exhibitor list but no price, which is the majority shape.
          cand.crawlFilledFields || cand.crawlRosterNames
            ? {
                filledFields: cand.crawlFilledFields ?? [],
                priceSource: cand.crawlPriceSource ?? null,
                rosterNames: cand.crawlRosterNames,
                rosterSource: cand.crawlRosterSource ?? null,
              }
            : undefined
        );
        if (cand.crawlRosterNames?.length && cand.crawlRosterSource) {
          await this.linkRosterBestEffort(
            step,
            labelPrefix,
            instanceId,
            messageRowId,
            submitted.id,
            cand.crawlRosterNames,
            cand.crawlRosterSource
          );
        }
        await this.recordSelfAnnouncementBestEffort(
          step,
          labelPrefix,
          instanceId,
          messageRowId,
          submitted.id,
          emailBody
        );
        if (cand.mergedSiblings?.length) {
          await this.recordMergedSiblingCitations(
            step,
            labelPrefix,
            instanceId,
            messageRowId,
            submitted.id,
            cand.mergedSiblings,
            fromAddress,
            emailBody
          );
        }
        // OPE-68 — attachment-sourced created event: count it + (image only)
        // set the stored poster as the event hero, best-effort.
        if (cand.fromAttachment) {
          attachmentEventsCreated++;
          if (cand.imageKey) {
            await this.setEventHeroFromPoster(
              step,
              `${labelPrefix}/poster-hero`,
              submitted.id,
              cand.imageKey
            );
          }
        }
      } catch (err) {
        // Per-candidate failure degrades gracefully — the others still run.
        const msg = err instanceof Error ? err.message : String(err);
        outcomes.push({
          kind: pipelineErrorMessage(err).startsWith("submit-")
            ? "submit-failed"
            : "extract-failed",
          eventName: extracted.event.name || `Event ${i + 1}`,
          url: sourceUrl || undefined,
        });
        await logError(getDb(this.env.DB), {
          source: "mcp:workflow:multi-source-fanout",
          message: `submit failed for source-event ${i + 1}/${candidates.length}: ${msg}`,
          error: err,
        });
      }
    }

    // OPE-68 — nothing extractable from ANY source (e.g. a bare "see attached"
    // body plus a poster that OCR'd to noise). Previously unreachable here (the
    // pre-OPE-68 callers always pass >= 1 URL source, which always yields an
    // outcome), so this guard is inert for them. With attachments in the mix it
    // prevents a nonsensical "Thanks for submitting 0 events" reply — fall back
    // to the soft prose/no-url ask instead.
    if (outcomes.length === 0) {
      // OPE-1249 — this guard is ALSO reached when URL sources were tried and
      // every one failed (their failures are folded into `outcomes` only below).
      // It used to answer as if no URL existed: `no-url` (downgraded at send by
      // the OPE-453 invariant, log ce709c3e) and `no-fetchable-url`, even when
      // the page fetched fine and only the AI extraction timed out
      // (c8f9d623, Harvest on the Harbor). Now:
      //   - a URL was tried → `unfetchable-url`, chosen here rather than by the
      //     downgrade (same copy, same attemptedUrl line);
      //   - it fetched and extraction failed → that failure's own reason
      //     (`ai-timeout`, `zero-events`, …), never `no-fetchable-url`;
      //   - it never fetched → `no-fetchable-url`, as before.
      // OPE-1253 — a refused URL candidate was tried too (46d46ee0's tracker).
      const triedUrl = sourceFailures[0]?.url ?? refusedCandidates.find((r) => r.url)?.url ?? null;
      const extractFailure = sourceFailures.find((f) => f.kind === "extract-failed");
      return {
        replyKind: chooseNoUrlReplyKind({
          parsedUrl: triedUrl,
          attemptedProse: hasAttachments,
        }),
        replyParams: {
          subject,
          hasAttachments,
          ...(triedUrl ? { attemptedUrl: triedUrl } : {}),
          // OPE-1316 — what this branch OBSERVED about the link, so the reply
          // can say "we opened it" (B) or "we couldn't open it" (C) truthfully.
          ...(triedUrl
            ? refusedCandidates.length > 0 || extractFailure
              ? { linkOutcome: "fetched-no-event" satisfies LinkOutcome }
              : sourceFailures.some((f) => f.kind === "fetch-failed")
                ? { linkOutcome: "fetch-failed" satisfies LinkOutcome }
                : {}
            : {}),
        },
        status: "replied",
        // OPE-174 — same telemetry gap as the single-source no-URL branch: record
        // the bounce reason. `prose-extract-failed` covers the attachments-OCR'd-
        // to-noise case (the reply_kind already folds attachments into that bucket).
        // OPE-1253 first: a refused candidate is the most specific account —
        // its source fetched and extracted, and the floor declined the result.
        extractFailReason:
          refusedCandidates.length > 0
            ? refusedReason(refusedCandidates)
            : extractFailure
              ? (extractFailure.reason ?? "other")
              : triedUrl
                ? "no-fetchable-url"
                : hasAttachments
                  ? "prose-extract-failed"
                  : "no-fetchable-url",
      };
    }

    // Fold the URL source-level failures (fetch/extract) in as bullets so
    // the sender sees which linked pages we couldn't use.
    for (const f of sourceFailures) {
      outcomes.push({ kind: f.kind, url: f.url });
    }

    // Reuse the ok-multi template's bullet shape (same glyphs as the other
    // fan-outs — buildReply HTML-escapes them safely).
    // OPE-1731 — one event row is one line (and one count) in the reply.
    outcomes.splice(0, outcomes.length, ...collapseSameEventOutcomes(outcomes));
    const resultsText = outcomes
      .map((o) => {
        switch (o.kind) {
          case "created":
            return `✅ "${o.eventName}" — pending review`;
          case "already-exists":
            // OPE-431 — links only when the matched row is actually public.
            return alreadyExistsBullet(o.eventName, o.eventSlug, o.eventStatus);
          case "extract-failed":
            return o.url
              ? `❌ Couldn't extract event details from ${o.url}`
              : `❌ Couldn't save "${o.eventName}" — our team will follow up`;
          case "fetch-failed":
            return `❌ Couldn't fetch ${o.url}`;
          case "submit-failed":
            return o.url
              ? `❌ Extracted event from ${o.url} but couldn't save it — our team will follow up`
              : `❌ Couldn't save "${o.eventName}" — our team will follow up`;
        }
      })
      .join("\n");

    return {
      replyKind: "ok-multi",
      replyParams: {
        subject,
        // OPE-460 — count EVENTS, not attempts. `outcomes` mixes created /
        // already-exists with three failure kinds, so this headline used to
        // include every failed fetch — the reply said "6 events" directly above
        // five ❌ lines explaining that five of them did not work.
        eventCount: countOutcomes(outcomes).landed,
        resultsText,
        hasAttachments,
        ...skippedLinkParams(links),
        // OPE-68 — outcome-aware attachment signal for the reply builder.
        attachmentsRead: attachmentEventsCreated > 0,
        attachmentEventsCreated,
        // OPE-458 scope 2 — the note that distinguishes "your events are in the
        // past" from "the page you sent has not been updated".
        ...(staleDomains.length > 0 ? { staleSourceDomains: staleDomains } : {}),
      },
      status: "replied",
      resultingEventId: firstCreatedEventId,
      // Mixed body + URL sources may have used different fetch paths; leave
      // the parent row's fetch_method null (same posture as runMultiUrl-
      // Pipeline). Per-source paths are visible in the step-output trail.
      fetchMethod: null,
      extractionMethod: "ai",
    };
  }

  /**
   * B1 multi-URL pipeline. Called from runSubmitPipeline when classifier
   * flagged sub_intent='multi_url' AND >=2 URLs were extracted from the
   * body. Runs the standard fetch+extract+dedup+submit cycle SEQUENTIALLY
   * per URL — each leg is its own step.do so a transient failure on one
   * URL doesn't redo the others on retry.
   *
   * Result aggregation: builds a per-URL outcome list with simple bullet
   * lines and combines into a single 'ok-multi' reply via the existing
   * email-reply-builder template. resulting_event_id on the parent row
   * is set to the FIRST successfully-created event id so /admin/inbound-
   * emails still has a useful jump-link; other events are queryable via
   * source_url. Future improvement (separate PR): write actual child rows
   * with parent_email_id so admin sees one row per URL.
   *
   * Sequential, not parallel: simplicity > raw speed for a sub-10-URL
   * loop. CF Workflows allow long runs (we're well within budget) and
   * each step.do is independently retryable, so failures don't replay
   * the whole batch.
   */
  private async runMultiUrlPipeline(
    step: WorkflowStep,
    urls: string[],
    subject: string,
    fromAddress: string,
    hasAttachments: boolean,
    links: LinkSelection,
    // OPE-804 — see runMultiEventFanOut. Required, and placed BEFORE the
    // defaulted `emailBody` so it cannot be silently omitted.
    messageRowId: string,
    // D1 (analyst, 2026-05-29 PM): pass the email body in so the
    // per-URL submitExtract calls can prefer body dates over the
    // per-page form's dates. Empty string when no body.
    emailBody: string = ""
  ): Promise<HandlerResult> {
    interface UrlOutcome {
      url: string;
      kind: "created" | "already-exists" | "extract-failed" | "fetch-failed" | "submit-failed";
      eventName?: string;
      eventSlug?: string;
      /** OPE-431 — matched row's status. Required before the bullet may link
       *  the public URL; a PENDING/REJECTED slug 404s. */
      eventStatus?: string;
      eventId?: string;
    }
    const outcomes: UrlOutcome[] = [];
    let firstCreatedEventId: string | null = null;
    // OPE-1408 — see the persist-extract-context call in the loop.
    let extractContextPersisted = false;

    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      // Per-URL step labels include the index so the CF Workflows
      // dashboard can show which URL each step.do was for.
      const labelPrefix = `submit/multi[${i}]`;
      try {
        const fetched = await step.do(
          `${labelPrefix}/fetch-url`,
          {
            retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
            timeout: "30 seconds",
          },
          () => submitFetch(this.env, url, { sender: fromAddress })
        );
        await this.flagIfInsecureTransport(
          step,
          fetched,
          messageRowId,
          `${labelPrefix}/flag-insecure-transport`
        );
        // OPE-1408 — first URL that fetched writes the row's extract context.
        if (!extractContextPersisted) {
          extractContextPersisted = true;
          await this.persistExtractContextStep(
            step,
            `${labelPrefix}/persist-extract-context`,
            fetched.content,
            messageRowId
          );
        }
        const extracted = await step.do(
          `${labelPrefix}/ai-extract`,
          {
            retries: { limit: 1, delay: "10 seconds", backoff: "constant" },
            timeout: EXTRACT_STEP_TIMEOUT,
          },
          // D1 (analyst, 2026-05-29 PM): same body-priority pass-through
          // as the single-URL path. Email body is plumbed through as
          // the function arg.
          () => submitExtract(this.env, fetched, emailBody)
        );
        // OPE-1253 — a refused candidate is reported like an extraction that
        // yielded nothing usable (existing bullet copy), never written.
        const urlRefusal = refusalForCandidate(extracted, [fetched.content]);
        if (urlRefusal) {
          await recordCandidateRefusal(
            this.env,
            extracted,
            [fetched.content],
            messageRowId,
            urlRefusal
          );
          outcomes.push({ url, kind: "extract-failed" });
          await logError(getDb(this.env.DB), {
            level: "warn",
            source: "mcp:workflow:candidate-refused",
            message: `multi-url candidate refused: ${urlRefusal}`,
            context: { messageRowId, url, name: extracted.event.name ?? null },
          });
          continue;
        }
        const dedup = await step.do(
          `${labelPrefix}/check-duplicate`,
          { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "10 seconds" },
          () => submitCheckDuplicate(this.env, extracted)
        );
        if (dedup.isDuplicate && dedup.existingEventSlug) {
          outcomes.push({
            url,
            kind: "already-exists",
            eventName: dedup.existingEventName ?? extracted.event.name,
            eventSlug: dedup.existingEventSlug,
            eventStatus: dedup.existingEventStatus,
            eventId: dedup.existingEventId,
          });
          // OPE-1152 — this branch used to drop the page's content silently.
          if (dedup.existingEventId) {
            await this.stageEnrichBestEffort(step, `${labelPrefix}/enrich-proposal`, {
              existingEventId: dedup.existingEventId,
              url: extracted.url,
              event: extracted.event as unknown as Record<string, unknown>,
              matchType: dedup.matchType ?? null,
              path: "multi-url",
              inboundEmailId: messageRowId,
              fromAddress,
            });
          }
          continue;
        }
        const submitted = await step.do(
          `${labelPrefix}/submit-event`,
          {
            retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
            timeout: "15 seconds",
          },
          () =>
            submitEvent(this.env, extracted, fromAddress, {
              inboundEmailId: messageRowId,
              dedupWasBlind: dedup.dedupWasBlind === true,
              dedupStagesSkipped: dedup.stagesSkipped ?? null,
              // OPE-465 — the page fetched for THIS url in the multi-URL loop.
              sourceTexts: [fetched.content],
            })
        );
        outcomes.push({
          url,
          kind: "created",
          eventName: submitted.eventName,
          eventSlug: submitted.slug,
          eventId: submitted.id,
        });
        if (!firstCreatedEventId) firstCreatedEventId = submitted.id;
      } catch (err) {
        // Per-URL failures degrade gracefully — the other URLs still run.
        // Map common prefixes to outcome kinds; everything else is a
        // generic extract-failed for the sender-facing list.
        const msg = pipelineErrorMessage(err);
        const kind = msg.startsWith("fetch-")
          ? "fetch-failed"
          : msg.startsWith("submit-")
            ? "submit-failed"
            : "extract-failed";
        outcomes.push({ url, kind });
      }
    }

    // Format the results block for the ok-multi template. One bullet
    // per URL; uses plain ✅/❌ glyphs that buildReply's HTML-escape pass
    // converts safely to entities.
    // OPE-1731 — one event row is one line (and one count) in the reply.
    outcomes.splice(0, outcomes.length, ...collapseSameEventOutcomes(outcomes));
    const resultsText = outcomes
      .map((o) => {
        switch (o.kind) {
          case "created":
            return `✅ "${o.eventName}" — pending review`;
          case "already-exists":
            // OPE-431 — links only when the matched row is actually public.
            return alreadyExistsBullet(o.eventName, o.eventSlug, o.eventStatus);
          case "extract-failed":
            return `❌ Couldn't extract event details from ${o.url}`;
          case "fetch-failed":
            return `❌ Couldn't fetch ${o.url}`;
          case "submit-failed":
            return `❌ Extracted event from ${o.url} but couldn't save it — our team will follow up`;
        }
      })
      .join("\n");

    return {
      replyKind: "ok-multi",
      replyParams: {
        subject,
        // OPE-460 — count EVENTS, not attempts. `outcomes` mixes created /
        // already-exists with three failure kinds, so this headline used to
        // include every failed fetch — the reply said "6 events" directly above
        // five ❌ lines explaining that five of them did not work.
        eventCount: countOutcomes(outcomes).landed,
        resultsText,
        hasAttachments,
        ...skippedLinkParams(links),
      },
      status: "replied",
      resultingEventId: firstCreatedEventId,
      // No fetch_method on the parent row for multi-URL — different URLs
      // may have used different paths. The per-URL workflows handle their
      // own tracking via the step-output trail in the CF dashboard.
      fetchMethod: null,
      extractionMethod: "ai",
    };
  }
}

/**
 * Map per-field "high"/"medium"/"low" confidence to a reply tier.
 * Considers only the fields the submitter can confirm via a reply (name,
 * dates, venue) — `_extractId` and similar bookkeeping fields don't
 * factor in. Worst-case wins: any LOW-confidence critical field demotes
 * the whole reply to LOW.
 */
function computeReplyTier(
  fieldConfidence: Record<string, "high" | "medium" | "low"> | undefined
): "high" | "medium" | "low" {
  if (!fieldConfidence) return "high";
  const critical: Array<"name" | "startDate" | "venueName"> = ["name", "startDate", "venueName"];
  let worst: "high" | "medium" | "low" = "high";
  for (const field of critical) {
    const c = fieldConfidence[field];
    if (c === "low") return "low";
    if (c === "medium" && worst === "high") worst = "medium";
  }
  return worst;
}

/**
 * Comma-separated list of critical fields the extractor flagged
 * medium/low, for the MEDIUM/LOW reply templates to interpolate. Empty
 * string when nothing's uncertain (HIGH tier path).
 */
function summarizeUnsureFields(
  fieldConfidence: Record<string, "high" | "medium" | "low"> | undefined
): string {
  if (!fieldConfidence) return "";
  const labels: Array<[keyof typeof fieldConfidence, string]> = [
    ["name", "event name"],
    ["startDate", "date"],
    ["venueName", "venue"],
  ];
  const unsure = labels
    .filter(([f]) => {
      const c = fieldConfidence[f];
      return c === "medium" || c === "low";
    })
    .map(([, label]) => label);
  return unsure.join(", ");
}
