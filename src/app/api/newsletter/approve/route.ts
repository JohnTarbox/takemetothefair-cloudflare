export const dynamic = "force-dynamic";
/**
 * OPE-231 — one-tap "Approve & send to everyone" for the weekly newsletter.
 *
 * This endpoint performs a LIVE CUSTOMER BROADCAST of a previewed issue from a
 * tokenized link in John's inbox. Its safety rests on four things, all here:
 *
 *  1. POST only. There is deliberately NO GET handler — an inbox link
 *     pre-scanner (or John's mail client prefetching the URL) issues a GET, and
 *     a GET that broadcasts would fire the list on a machine fetch. The email
 *     button points at the /newsletter/approve PAGE (read-only), which renders a
 *     confirm form that POSTs here. A send needs a human's explicit click.
 *  2. Signed, TTL-bounded token (newsletter-approve-token.ts) — unguessable and
 *     self-expiring, bound to one issue slug.
 *  3. Single-use via a race-safe latch on `newsletter_issues.sent_at`: the
 *     broadcast is claimed with a conditional UPDATE ... WHERE sent_at IS NULL.
 *     A replayed token, a double-click, or two concurrent POSTs all lose the
 *     latch and send nothing.
 *  4. The OPE-6 gate `NEWSLETTER_SEND_ENABLED` — re-checked here, not just on
 *     the page, so the API can never broadcast while sending is disabled.
 *
 * Auth is the token itself (John has no session on his phone), exactly like the
 * public unsubscribe route. No admin wrapper.
 */
import { NextRequest, NextResponse } from "next/server";
import { and, eq, isNull } from "drizzle-orm";
import { getCloudflareDb, getCloudflareEnv } from "@/lib/cloudflare";
import { newsletterIssues } from "@/lib/db/schema";
import { logError } from "@/lib/logger";
import { getSiteUrl } from "@/lib/email/send";
import { resolveUnsubscribeSecret } from "@/lib/email/newsletter-unsubscribe-token";
import { approveVerifySecrets, verifyApproveTokenAny } from "@/lib/email/newsletter-approve-token";
import {
  enqueueNewsletterDigest,
  NewsletterEnqueueError,
  parseNewsletterList,
  selectBroadcastRecipients,
} from "@/lib/email/newsletter-broadcast";
import { recordNewsletterBroadcast } from "@/lib/audit/record-newsletter-broadcast";
import { newsletterNameForAudience } from "@/lib/newsletter-masthead";

/** All outcomes redirect to the confirm/result page with a status. Zero sends
 *  on every branch except the one that wins the latch. */
function redirect(status: string, extra: Record<string, string> = {}) {
  const qs = new URLSearchParams({ status, ...extra }).toString();
  return NextResponse.redirect(`${getSiteUrl()}/newsletter/approve?${qs}`, { status: 303 });
}

/** Read the token from an HTML form post (the confirm page) or a JSON body. */
async function readToken(request: NextRequest): Promise<string> {
  const contentType = request.headers.get("content-type") ?? "";
  try {
    if (contentType.includes("application/json")) {
      const body = (await request.json()) as { token?: unknown };
      return typeof body.token === "string" ? body.token : "";
    }
    const form = await request.formData();
    const token = form.get("token");
    return typeof token === "string" ? token : "";
  } catch {
    return "";
  }
}

export async function POST(request: NextRequest) {
  const db = getCloudflareDb();
  try {
    const env = getCloudflareEnv();

    const token = await readToken(request);
    if (!token) return redirect("invalid");

    const approveSecrets = approveVerifySecrets(env);
    if (approveSecrets.length === 0) return redirect("server_error");

    const claims = await verifyApproveTokenAny(token, approveSecrets);
    if (!claims) return redirect("invalid"); // bad signature OR expired

    const slug = claims.slug;

    // Load the previewed issue. Its stored HTML is what gets broadcast — no
    // re-render, so subscribers receive exactly what John reviewed.
    const [issue] = await db
      .select({
        slug: newsletterIssues.slug,
        subject: newsletterIssues.subject,
        html: newsletterIssues.html,
        sentAt: newsletterIssues.sentAt,
        // OPE-795 — which list this issue belongs to. Read, never assumed: this
        // route used to broadcast every approved issue to 'weekend'.
        audience: newsletterIssues.audience,
      })
      .from(newsletterIssues)
      .where(eq(newsletterIssues.slug, slug))
      .limit(1);

    if (!issue) return redirect("not_found");
    if (issue.sentAt) return redirect("already_sent");

    // OPE-795 — resolve the issue's own audience, and refuse an unrecognised one.
    //
    // Checked HERE, above the sent_at latch, deliberately. The latch below is a
    // one-way claim: once it flips, `already_sent` is the answer forever. A
    // refusal placed after it would mark the issue broadcast while sending to
    // nobody, and the issue could never be re-approved.
    //
    // Refusing beats defaulting for the same reason parseNewsletterList returns
    // null: 'weekend' is the larger list, so guessing sends a vendor issue to 39
    // attendees. That is the OPE-795 defect, one path over.
    const audience = parseNewsletterList(issue.audience);
    // OPE-1204 — a named refusal, not "server_error": this is a bad issue row,
    // and the interstitial explains it rather than inviting a retry.
    if (!audience) return redirect("unknown_audience");

    // OPE-6 gate, re-checked server-side. The page shows a "disabled" state, but
    // the API must independently refuse so it can never broadcast while off.
    if (env.NEWSLETTER_SEND_ENABLED !== "true") return redirect("disabled");

    const secret = resolveUnsubscribeSecret(env);
    if (!secret) return redirect("server_error");

    // Single-use latch. Claim the issue by flipping sent_at only while it is
    // still NULL; RETURNING tells us whether THIS request won. A concurrent
    // second POST (or a replayed token) matches zero rows and sends nothing.
    const now = new Date();
    const claimed = await db
      .update(newsletterIssues)
      .set({ sentAt: now })
      .where(and(eq(newsletterIssues.slug, slug), isNull(newsletterIssues.sentAt)))
      .returning({ slug: newsletterIssues.slug });

    if (claimed.length === 0) return redirect("already_sent");

    // We own the latch — broadcast the stored issue. If enqueue throws partway,
    // sent_at is already set (the issue won't double-send); the partial failure
    // is logged, consistent with the existing broadcast path's best-effort send.
    const recipients = await selectBroadcastRecipients(db, audience);
    const siteUrl = getSiteUrl();
    // OPE-1722 — the audit row for this broadcast. Token-authenticated, so there
    // is no user id; `via: approve_token` is the "who". Written on the failure
    // branch too: a partial broadcast still mailed people.
    const audit = (queued: number, enqueueFailed: boolean) =>
      recordNewsletterBroadcast(db, {
        route: "approve",
        via: "approve_token",
        actorUserId: null,
        slug,
        audience,
        subject: issue.subject,
        total: recipients.length,
        queued,
        enqueueFailed,
        now,
      });
    let queued: number;
    try {
      queued = await enqueueNewsletterDigest({
        recipients,
        audience,
        subject: issue.subject,
        contentHtml: issue.html,
        viewInBrowserUrl: `${siteUrl}/newsletter/${slug}`,
        siteUrl,
        secret,
        mailingAddress: env.MAILING_ADDRESS,
        // No approveUrl — a broadcast never carries the approve button.
        // OPE-795 / OPE-711 §2 — masthead + footer follow the issue's audience.
        wordmark: newsletterNameForAudience(audience),
      });
    } catch (err) {
      await audit(err instanceof NewsletterEnqueueError ? err.queued : 0, true);
      throw err;
    }
    await audit(queued, false);

    return redirect("sent", { count: String(queued) });
  } catch (err) {
    await logError(db, {
      level: "error",
      source: "newsletter:approve",
      message: "approve broadcast failed",
      error: err,
    });
    return redirect("server_error");
  }
}
