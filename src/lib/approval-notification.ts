/**
 * Idempotent "your submission was approved" email notification.
 *
 * Fires once per event when admin transitions a submitter-attributed
 * event from PENDING/TENTATIVE → APPROVED. Gated on:
 *   - events.suggester_email IS NOT NULL (we need somewhere to send)
 *   - events.status = 'APPROVED' (only on actual approval, not edits)
 *   - events.approval_notified_at IS NULL (idempotency — won't re-send
 *     if admin un-approves then re-approves to fix a typo)
 *
 * Pushes one EmailJobMessage onto EMAIL_JOBS; the MCP-worker consumer
 * drains and sends via env.EMAIL.send(). Sets approval_notified_at
 * AFTER the queue push so a queue-bound failure doesn't burn the
 * idempotency window.
 *
 * Call this AFTER you've already written the new status to D1.
 * Read-only with respect to the events.status column; only updates
 * approval_notified_at.
 */

import { eq, and, isNull } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import * as schema from "@/lib/db/schema";
import { events, inboundEmails } from "@/lib/db/schema";
import { isEmailSuppressed } from "@takemetothefair/db-schema/email-suppression";
import { recordWorkflowOutcome } from "@takemetothefair/db-schema/intent-feedback";
import { issueToken } from "@/lib/feedback-tokens";

type Db = DrizzleD1Database<typeof schema>;

interface EmailJobMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  from?: string;
  source: string;
}

const SUBJECT_PREFIX = "Your submission is live:";
const SIGN_OFF = "— Meet Me at the Fair";

/**
 * OPE-1938 Part 1 (wording approved by John, 2026-12-29): ask the organizer to
 * link to their listing. AI answers and search engines lean on mentions from
 * other sites, and an organizer's own page is the cheapest one we can earn.
 * Worded "If you run this event" because the submitter is not always the
 * organizer. Kept identical in the main-app and MCP copies of this file.
 */
export const ORGANIZER_LINK_ASK =
  'If you run this event: a link from your own website or event page to your listing helps people find it, and helps search engines and AI assistants point visitors your way. A line like "Find us on Meet Me at the Fair" with the link above is all it takes.';
const PUBLIC_HOST = "https://meetmeatthefair.com";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildText(
  eventName: string,
  eventUrl: string,
  feedback: { looksGoodUrl: string; needsFixingUrl: string } | null
): string {
  const base = `Good news — ${eventName} has been approved and is now live on Meet Me at the Fair.

See the live listing: ${eventUrl}

We've reviewed and approved your submission. Some details may have been adjusted during review; please check the listing and reply to this thread if anything needs correction.`;

  // Phase D.3 feedback widget. Two signed-token URLs added after the
  // main body so the email reads cleanly even if links are stripped.
  const widget = feedback
    ? `

Does this listing look right?
  ✅ Looks good: ${feedback.looksGoodUrl}
  ✏️ Something needs fixing: ${feedback.needsFixingUrl}`
    : "";

  return `${base}${widget}

${ORGANIZER_LINK_ASK}

Thanks for helping us keep the directory current.

${SIGN_OFF}`;
}

function buildHtml(
  eventName: string,
  eventUrl: string,
  feedback: { looksGoodUrl: string; needsFixingUrl: string } | null
): string {
  const text = buildText(eventName, eventUrl, feedback);
  // Escape user-controlled values; convert blank lines to <p> and single
  // newlines to <br>. Same pattern as email-reply-builder.ts.
  return `<p>${escapeHtml(text).replace(/\n\n/g, "</p><p>").replace(/\n/g, "<br>")}</p>`;
}

export interface NotifyApprovalEnv {
  EMAIL_JOBS?: Queue<unknown>;
}

export interface NotifyApprovalResult {
  /** "sent": queue push succeeded + approval_notified_at set.
   *  "skipped:<reason>": one of the gate conditions wasn't met.
   *  "error:queue-missing": EMAIL_JOBS binding absent (dev/misconfig). */
  outcome:
    | "sent"
    | "skipped:no-suggester-email"
    | "skipped:not-approved"
    | "skipped:already-notified"
    | "skipped:suppressed"
    | "skipped:not-found"
    | "error:queue-missing";
}

/**
 * Check conditions + enqueue the approval notification if applicable.
 *
 * Designed to be called from any approval-transition site (admin UI
 * PATCH, MCP tools, bulk endpoints) after the status update is
 * persisted. Returns an outcome string so callers can log without
 * inferring from side effects.
 */
export async function notifyApprovalIfNeeded(
  db: Db,
  env: NotifyApprovalEnv,
  eventId: string
): Promise<NotifyApprovalResult> {
  const rows = await db
    .select({
      id: events.id,
      name: events.name,
      slug: events.slug,
      status: events.status,
      suggesterEmail: events.suggesterEmail,
      approvalNotifiedAt: events.approvalNotifiedAt,
    })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);

  if (rows.length === 0) return { outcome: "skipped:not-found" };
  const e = rows[0];

  if (!e.suggesterEmail) return { outcome: "skipped:no-suggester-email" };
  if (e.status !== "APPROVED") return { outcome: "skipped:not-approved" };
  if (e.approvalNotifiedAt !== null) return { outcome: "skipped:already-notified" };
  // OPE-1396 (DUP8) — the receipt ack's suppression check, applied here too.
  // approval_notified_at stays NULL, so lifting the suppression re-opens it.
  if (await isEmailSuppressed(db, e.suggesterEmail)) {
    await recordApprovalOutcome(db, eventId);
    return { outcome: "skipped:suppressed" };
  }

  if (!env.EMAIL_JOBS) return { outcome: "error:queue-missing" };

  const eventUrl = `${PUBLIC_HOST}/events/${e.slug}`;

  // Phase D.3: issue an approval-moment feedback token if there's an
  // inbound_email this approval traces back to. Best-effort — any
  // failure leaves the widget out of the email rather than blocking
  // the approval flow.
  let feedback: { looksGoodUrl: string; needsFixingUrl: string } | null = null;
  try {
    const inboundRows = await db
      .select({ id: inboundEmails.id })
      .from(inboundEmails)
      .where(eq(inboundEmails.resultingEventId, eventId))
      .limit(1);
    if (inboundRows.length === 1) {
      const token = await issueToken(db, {
        inboundEmailId: inboundRows[0].id,
        feedbackMoment: "approval",
        resultingEventId: eventId,
      });
      const base = `${PUBLIC_HOST}/feedback/${encodeURIComponent(token)}`;
      feedback = {
        looksGoodUrl: `${base}?v=looks_good`,
        needsFixingUrl: `${base}?v=needs_fixing`,
      };
    }
  } catch {
    // Intentional swallow: see comment above.
  }

  const msg: EmailJobMessage = {
    to: e.suggesterEmail,
    subject: `${SUBJECT_PREFIX} ${e.name}`.slice(0, 200),
    text: buildText(e.name, eventUrl, feedback),
    html: buildHtml(e.name, eventUrl, feedback),
    source: "email:submission-approved",
  };

  await env.EMAIL_JOBS.send(msg);

  // Marker AFTER queue push so a queue failure doesn't burn the
  // idempotency window. Race window: if the queue push succeeds but the
  // UPDATE fails, a second approval transition could re-send. Both
  // operations are cheap and reliable; risk is acceptable.
  await db
    .update(events)
    .set({ approvalNotifiedAt: new Date() })
    .where(and(eq(events.id, eventId), isNull(events.approvalNotifiedAt)));

  await recordApprovalOutcome(db, eventId);

  return { outcome: "sent" };
}

/**
 * Phase D.2: record the implicit positive signal for the classifier that
 * originally routed this submission. Best-effort — any error is swallowed so
 * the approval flow stays clean (the feedback loop is observability, not
 * user-facing). Runs whether or not the email went out: a suppressed
 * submitter's event was still approved.
 */
async function recordApprovalOutcome(db: Db, eventId: string): Promise<void> {
  try {
    await recordWorkflowOutcome(db, { eventId, newStatus: "APPROVED" });
  } catch {
    // Intentional swallow — see comment above.
  }
}
