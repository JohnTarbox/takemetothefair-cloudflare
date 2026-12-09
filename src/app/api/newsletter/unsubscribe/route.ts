export const dynamic = "force-dynamic";
/**
 * OPE-169 — one-click newsletter unsubscribe. The unsubscribe link in every
 * broadcast points here as a GET (works from any mail client, no login). Flips
 * newsletter_subscribers.unsubscribed=1 for the signed email, then 303-redirects
 * to /newsletter/unsubscribed with a status the page renders.
 *
 * Token semantics: src/lib/email/newsletter-unsubscribe-token.ts (stateless
 * HMAC over the email — no per-row column). Idempotent: re-clicking, or an
 * address not on the list, both resolve to a benign "done" state (we never
 * reveal whether an address was subscribed).
 */
import { NextRequest, NextResponse } from "next/server";
import { getCloudflareDb, getCloudflareEnv } from "@/lib/cloudflare";
import { newsletterSubscribers } from "@/lib/db/schema";
import { applyGlobalOptOut } from "@/lib/email/unsubscribe-stores";
import {
  removeFromAllLists,
  removeFromList,
  hasAnyActiveList,
} from "@/lib/email/newsletter-list-membership";
import type { NewsletterList } from "@takemetothefair/db-schema";
import {
  verifyUnsubscribeTokenAny,
  newsletterUnsubscribeVerifySecrets,
} from "@/lib/email/newsletter-unsubscribe-token";
import { getSiteUrl } from "@/lib/email/send";
import { logError } from "@/lib/logger";
import { eq } from "drizzle-orm";

function redirectTo(status: string) {
  return NextResponse.redirect(`${getSiteUrl()}/newsletter/unsubscribed?status=${status}`, {
    status: 303,
  });
}

/**
 * The actual unsubscribe. Shared by GET (a human clicking the footer link) and
 * POST (RFC 8058 one-click, fired by the mail client with no human present),
 * so the two can never drift into disagreeing about what unsubscribing means.
 *
 * Returns the status string; each caller shapes its own response, because the
 * two protocols want very different ones — see POST below.
 */
async function performUnsubscribe(token: string): Promise<string> {
  if (!token) return "missing_token";

  const env = getCloudflareEnv();
  // OPE-1758 — every secret a delivered link may carry, not only today's signer.
  const secrets = newsletterUnsubscribeVerifySecrets(env);
  const db = getCloudflareDb();

  if (secrets.length === 0) {
    await logError(db, {
      message: "Newsletter unsubscribe: no signing secret configured",
      source: "api/newsletter/unsubscribe",
    });
    return "server_error";
  }

  try {
    const claims = await verifyUnsubscribeTokenAny(token, secrets);
    if (!claims) return "invalid";
    const { email, list } = claims;

    const [sub] = await db
      .select({ id: newsletterSubscribers.id })
      .from(newsletterSubscribers)
      .where(eq(newsletterSubscribers.email, email))
      .limit(1);

    // OPE-510 scope 2 — unsubscribing must reach the LIST table too.
    //
    // The broadcast selects from `newsletter_list_subscriptions`, so without
    // this the two tables disagree about who is subscribed. The sharp edge is
    // the resubscribe: a returning subscriber reads `unsubscribed=0`, the
    // canary counts them as balanced, and the broadcast still skips them
    // because their list row stays tombstoned. `addToList` clears the stamp on
    // re-confirm, and this is its counterpart.
    //
    // OPE-864 — but WHICH lists. See below.
    if (sub) {
      if (list) await removeFromList(db, sub.id, list as NewsletterList);
      else await removeFromAllLists(db, sub.id);
    }

    // OPE-864 — the global flag is now conditional, and this is the crux.
    //
    // `selectBroadcastRecipients` requires BOTH `unsubscribed = false` AND a
    // live row in `newsletter_list_subscriptions`. So the flag alone is a
    // kill-switch across every list. Setting it on a list-scoped unsubscribe
    // would remove the person from the other newsletter too — exactly the
    // defect this ticket exists to fix, reintroduced one line further down.
    //
    // So: set it when the token was LEGACY (no list — means everything), or
    // when this was the person's last remaining list. Leave it alone while they
    // are still subscribed to something, or we would be claiming they left when
    // they did not.
    const nowOffEverything = sub ? !(await hasAnyActiveList(db, sub.id)) : true;
    if (!list || nowOffEverything) {
      // OPE-869 — a GLOBAL opt-out writes every store a send path consults,
      // including `email_suppression_list`, which this route never touched.
      // Path B wrote only that table; this route wrote only the other two. Two
      // disjoint answers to "did this person unsubscribe?", decided by which
      // mail they happened to receive.
      //
      // ⚠️ Deliberately INSIDE this branch. Suppression is global by
      // construction — `selectBroadcastRecipients` drops a suppressed address
      // from every audience — so writing it on a LIST-SCOPED unsubscribe would
      // remove the person from the other newsletter too, reintroducing the
      // exact defect OPE-864 shipped to fix, through a different table. The
      // ticket's "make each path write both" would have done precisely that.
      await applyGlobalOptOut(db, email, { source: "newsletter-unsubscribe-link" });
    }
    return "ok";
  } catch (e) {
    await logError(db, {
      message: "Newsletter unsubscribe endpoint threw",
      error: e,
      source: "api/newsletter/unsubscribe",
    });
    return "server_error";
  }
}

export async function GET(request: NextRequest) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  return redirectTo(await performUnsubscribe(token));
}

/**
 * OPE-385 — RFC 8058 one-click unsubscribe.
 *
 * Gmail and Yahoo POST here directly when the user hits the "Unsubscribe"
 * affordance the mail client renders from our `List-Unsubscribe` header. The
 * body is `List-Unsubscribe=One-Click`.
 *
 * This route was GET-only until now. Advertising `List-Unsubscribe-Post`
 * against a GET-only handler would have made every one-click attempt 405 —
 * strictly worse than shipping no header, because the mail provider records
 * the failure against our sending reputation and the user's unsubscribe simply
 * does not happen.
 *
 * Three deliberate differences from GET:
 *
 *  - NO REDIRECT. There is no browser to follow a 303; RFC 8058 wants a plain
 *    2xx. The status is returned as a short body for log-readability only.
 *  - NO CONFIRMATION STEP, by design and by spec. "One-click" means the POST
 *    itself is the confirmation.
 *  - 200 EVEN ON A BAD TOKEN. A 4xx would make a mail provider retry or flag
 *    the endpoint as broken, and an expired/garbled token is not something the
 *    recipient can fix. The one case that DOES return 500 is `server_error`,
 *    because a missing signing secret is ours to fix and should be retried.
 */
export async function POST(request: NextRequest) {
  // Token travels in the query string — the URL we put in the header carries
  // it, and RFC 8058 reserves the POST BODY for `List-Unsubscribe=One-Click`.
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const status = await performUnsubscribe(token);

  return new NextResponse(status, {
    status: status === "server_error" ? 500 : 200,
    headers: { "Content-Type": "text/plain" },
  });
}
