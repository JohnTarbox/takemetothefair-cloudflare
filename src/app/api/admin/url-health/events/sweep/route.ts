export const dynamic = "force-dynamic";
/**
 * OPE-436 — re-check the outbound links on live event pages: `ticket_url`,
 * `application_url` ("Get Tickets", "Apply as a Vendor") and — John's
 * 2026-09-23 ruling, carried over from OPE-483 — `source_url`.
 *
 * The specimens: a `ticket_url` typo'd as `marthasvinveyard…` sat dead on an
 * APPROVED page for ~7 months, and Westfield Fair 2026's `.org`-for-`.com`
 * typo was found only by a one-off baseline run. Nothing re-checked either.
 * `events.source_url` IS fetched daily by the drift sweep (OPE-860), but those
 * checks never reached the Site Health queue, so a dead one passed silently —
 * the gap the 09-23 ruling names.
 *
 * ## Built on the promoter/vendor sweeps, not beside them
 *
 * Same table (`url_health_checks`), same probe (url-probe.ts), same projection
 * into the Site Health queue (`projectUrlHealthVerdict`, source `URL_HEALTH`),
 * same daily driver (EventDateDriftWorkflow). What is event-specific lives in
 * event-link-health.ts: the OPE-436 taxonomy, OPE-424's HTTPS-then-HTTP rule,
 * and the repeat-failure gate.
 *
 * ## Sizing (prod, 2026-12-23)
 *
 * 259 live (APPROVED, unmerged, not yet ended) events → 44 distinct
 * ticket_urls, 63 application_urls, 192 source_urls: ~300 (field, url) pairs,
 * 6 chunks of 50. Chunk 50 is the promoter sweep's MEASURED bound for the
 * identical operation (one probe per URL, ≈30–45s per chunk).
 *
 * ## ⚠️ Rotation is spaced, on purpose
 *
 * Each call takes the pairs checked longest ago — but only those NOT checked in
 * the last `RECHECK_SPACING_HOURS`. Without that floor a daily run with spare
 * chunks would wrap around and re-probe a URL minutes after its first check,
 * and a single outage would count as "3 consecutive failures": the exact
 * first-blip alert the repeat rule exists to prevent
 * (`www.machiasblueberry.com` failed one pass and was fine on retry). So the
 * driver stops when a call examines fewer than a full chunk.
 *
 * ## ⚠️ This never writes to the event
 *
 * A dead link is queued for an operator. Rewriting a customer-facing URL is a
 * data change someone decides (OPE-436 08-17: the Westfield replacement was
 * verified, and still left for a person).
 */
import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { isAuthorized } from "@/lib/api-auth";
import { getCloudflareDb } from "@/lib/cloudflare";
import { urlHealthChecks } from "@/lib/db/schema";
import { bodyBytesOf } from "@/lib/goodwill/url-health";
import { probe, type Probe } from "@/lib/goodwill/url-probe";
import {
  consecutiveCount,
  EVENT_LINK_FIELDS,
  httpFormOf,
  linkVerdictOf,
  needsHttpFallback,
  PRIOR_CHECKS_NEEDED,
  queueActionFor,
} from "@/lib/events/event-link-health";
import type { LinkVerdict } from "@/lib/events/outbound-link-verdict";
import { projectUrlHealthVerdict } from "@/lib/url-health-issues";
import { upcomingEndPredicate } from "@/lib/event-dates";
import { logError } from "@/lib/logger";

const DEFAULT_CHUNK = 50;
const MAX_CHUNK = 100;
/** A pair checked more recently than this is not due (see "Rotation is spaced"). */
const RECHECK_SPACING_HOURS = 20;
const SOURCE = "api/admin/url-health/events/sweep";

export async function POST(request: Request): Promise<NextResponse> {
  if (!(await isAuthorized(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const chunk = Math.min(
    MAX_CHUNK,
    Math.max(1, Number(url.searchParams.get("chunk") ?? 0) || DEFAULT_CHUNK)
  );

  const db = getCloudflareDb();
  const now = new Date();
  const nowSec = Math.floor(now.getTime() / 1000);
  const notBefore = nowSec - RECHECK_SPACING_HOURS * 3600;

  try {
    const rows = await db.all<{ field: string; url: string; last: number | null }>(sql`
      WITH live AS (
        SELECT ticket_url, application_url, source_url FROM events
        WHERE status = 'APPROVED' AND merged_into IS NULL
          AND ${upcomingEndPredicate(now)}
      ),
      links AS (
        SELECT ${EVENT_LINK_FIELDS.ticket_url} AS field, TRIM(ticket_url) AS url FROM live
          WHERE ticket_url LIKE 'http%'
        UNION
        SELECT ${EVENT_LINK_FIELDS.application_url}, TRIM(application_url) FROM live
          WHERE application_url LIKE 'http%'
        UNION
        SELECT ${EVENT_LINK_FIELDS.source_url}, TRIM(source_url) FROM live
          WHERE source_url LIKE 'http%'
      )
      SELECT l.field AS field, l.url AS url, MAX(h.checked_at) AS last
      FROM links l
      LEFT JOIN url_health_checks h ON h.url = l.url AND h.source_field = l.field
        AND h.checked_at >= ${nowSec - 60 * 86400}
      GROUP BY l.field, l.url
      HAVING last IS NULL OR last < ${notBefore}
      ORDER BY last ASC, l.url ASC
      LIMIT ${chunk}
    `);

    const counts: Record<LinkVerdict, number> = {
      ok: 0,
      unverifiable: 0,
      permanent_redirect: 0,
      tls_error_http_ok: 0,
      http_404: 0,
      http_5xx: 0,
      http_other: 0,
      dns_failure: 0,
      timeout: 0,
    };
    const result = {
      success: true,
      chunk,
      /**
       * Positive landmark: a selector that silently stops matching reports zero
       * flagged and reads as a clean bill of health. `examined` is the tell —
       * and fewer than `chunk` means nothing else is due today.
       */
      examined: rows.length,
      never_checked_before: rows.filter((r) => r.last == null).length,
      ...counts,
      http_fallback_used: 0,
      raised: 0,
      held: 0,
      issues_opened: 0,
      issues_resolved: 0,
      issues_projection_failed: 0,
    };

    // One probe per URL per call, however many fields share it.
    const probed = new Map<string, { verdict: LinkVerdict; p: Probe; usedFallback: boolean }>();

    for (const r of rows) {
      const link = r.url;
      let seen = probed.get(link);
      if (!seen) {
        const p = await probe(link);
        const retry = needsHttpFallback(link, p) ? await probe(httpFormOf(link)) : null;
        seen = { verdict: linkVerdictOf(p, retry), p, usedFallback: retry !== null };
        probed.set(link, seen);
      }
      const { verdict, p } = seen;
      if (seen.usedFallback) result.http_fallback_used += 1;

      // Earlier verdicts for this pair, read BEFORE this check is written.
      const prior = await db.all<{ verdict: string }>(sql`
        SELECT verdict FROM url_health_checks
        WHERE source_field = ${r.field} AND url = ${link}
        ORDER BY checked_at DESC, rowid DESC
        LIMIT ${PRIOR_CHECKS_NEEDED}
      `);
      const consecutive = consecutiveCount(
        verdict,
        prior.map((x) => x.verdict)
      );

      await db.insert(urlHealthChecks).values({
        url: link,
        sourceField: r.field,
        verdict,
        httpStatus: p.status,
        signals: seen.usedFallback ? "http-fallback" : null,
        detail: `consecutive=${consecutive}`,
        bodyBytes: bodyBytesOf(p.html),
        checkedAt: now,
      });
      result[verdict] += 1;

      const action = queueActionFor(verdict, consecutive);
      if (action === "hold") {
        result.held += 1;
        continue;
      }
      if (action === "raise") result.raised += 1;
      try {
        const proj = await projectUrlHealthVerdict(db, {
          sourceField: r.field,
          url: link,
          verdict,
          httpStatus: p.status,
          checkedAt: now,
        });
        result.issues_opened += proj.opened + proj.reopened;
        result.issues_resolved += proj.resolved;
      } catch (projectErr) {
        result.issues_projection_failed += 1;
        await logError(db, {
          level: "warn",
          message: "event link-health → health_issues projection failed",
          error: projectErr,
          source: SOURCE,
          context: { url: link, field: r.field, verdict },
        });
      }
    }

    return NextResponse.json(result);
  } catch (error) {
    await logError(db, {
      message: "event link-health sweep threw",
      error,
      source: SOURCE,
      request,
    });
    return NextResponse.json({ error: "sweep_failed" }, { status: 500 });
  }
}
