/**
 * OPE-436 — the runner half of the outbound-link checker: turn what the shared
 * `probe()` (url-probe.ts) saw into the OPE-436 taxonomy, and decide whether a
 * verdict has repeated enough to reach the Site Health queue.
 *
 * Pure. The sweep route (`/api/admin/url-health/events/sweep`) does the I/O.
 *
 * ## Reading a Worker fetch — measured, not assumed (2026-12-23)
 *
 * A fetch from a Worker does not throw on a dead host; Cloudflare's edge
 * answers with its own status. Against prod `url_health_checks` (7 days) and a
 * resolver/curl from outside Cloudflare:
 *
 * | status | meaning here                    | specimen check                                  |
 * |--------|---------------------------------|-------------------------------------------------|
 * | 530    | the hostname does not resolve   | www.capitalquiltersguild.com, www.nordrogfarms.com: NXDOMAIN |
 * | 525/526| TLS broken on :443              | brooklynfair.org: cert fails, HTTP answers 302  |
 * | 520    | edge could not relay the origin | atlanticbrewing.com, capecodbeer.com: 301 from outside |
 *
 * 520 is therefore `unverifiable` and never raised (1,355 checks a week would
 * otherwise read as dead links). 521–524 stay ordinary 5xx: they can be a real
 * outage, and the 3-consecutive rule absorbs the transient ones.
 *
 * ## OPE-424's policy (John, 2026-09-30): HTTPS first, fall back to HTTP
 *
 * A stored `http://` URL is fetched as stored — never upgraded, so the 12
 * organizer hosts that serve nothing on :443 are not condemned. A stored
 * `https://` URL that fails at TLS (or never connects) is retried over
 * `http://`; if that answers, the verdict is `tls_error_http_ok` — reachable,
 * lower confidence, INFO at most. That is the ruling's "mark HTTP results
 * lower-confidence", applied to a link rather than to an import.
 */
import type { Probe } from "@/lib/goodwill/url-probe";
import {
  classifyProbe,
  MIN_CONSECUTIVE_FAILURES,
  shouldRaise,
  type LinkVerdict,
  type ProbeOutcome,
} from "./outbound-link-verdict";

/** The event fields this sweep covers, and the source_field each is recorded under. */
export const EVENT_LINK_FIELDS = {
  ticket_url: "events.ticket_url",
  application_url: "events.application_url",
  /**
   * ⚠️ Suffixed: plain `events.source_url` is the drift sweep's (OPE-860) and
   * uses the organizer classifier. Sharing the name would mix two taxonomies in
   * one consecutive-count and let either sweep keep the other's probe green.
   */
  source_url: "events.source_url@link-liveness",
} as const;

export const EVENT_LINK_SOURCE_FIELDS: readonly string[] = Object.values(EVENT_LINK_FIELDS);

const TLS_STATUSES = new Set([525, 526]);

/** Does this probe call for OPE-424's HTTP retry? */
export function needsHttpFallback(url: string, p: Probe): boolean {
  if (!/^https:\/\//i.test(url)) return false;
  if (!p.reachedOrigin) return true;
  return p.status !== null && TLS_STATUSES.has(p.status);
}

export function httpFormOf(url: string): string {
  return url.replace(/^https:\/\//i, "http://");
}

/**
 * Map a probe (and, when one was made, its HTTP retry) to a ProbeOutcome.
 */
export function outcomeFromProbe(p: Probe, httpRetry: Probe | null = null): ProbeOutcome {
  const fallbackOk =
    httpRetry !== null &&
    httpRetry.status !== null &&
    httpRetry.status >= 200 &&
    httpRetry.status < 400;
  if (p.status === 530) return { status: p.status, dnsFailed: true };
  if (p.status === 520) return { status: p.status, unverifiable: true };
  if (p.status !== null && TLS_STATUSES.has(p.status)) {
    return { status: p.status, tlsFailed: true, httpFallbackOk: fallbackOk };
  }
  if (!p.reachedOrigin) {
    // Never connected over HTTPS but HTTP answers: the same OPE-424 case.
    if (fallbackOk) return { status: null, tlsFailed: true, httpFallbackOk: true };
    // The probe cannot tell a timeout from a refused connection; both are
    // "no answer", and the timeout rule (3 consecutive) is the cautious one.
    return { status: null, timedOut: true };
  }
  return { status: p.status, finalUrl: p.finalUrl ?? null };
}

export function linkVerdictOf(p: Probe, httpRetry: Probe | null = null): LinkVerdict {
  return classifyProbe(outcomeFromProbe(p, httpRetry));
}

/**
 * How many consecutive checks, ending with this one, read `current`.
 * `priorNewestFirst` are this (source_field, url)'s earlier verdicts.
 */
export function consecutiveCount(current: string, priorNewestFirst: readonly string[]): number {
  let n = 1;
  for (const v of priorNewestFirst) {
    if (v !== current) break;
    n++;
  }
  return n;
}

/** How many earlier verdicts the route must read to decide the deepest threshold. */
export const PRIOR_CHECKS_NEEDED =
  Math.max(...Object.values(MIN_CONSECUTIVE_FAILURES).filter(Number.isFinite)) - 1;

/**
 * What the sweep does with the queue for this check:
 *  - `resolve` — the link works; close any open row for it.
 *  - `raise`   — repeated enough; open/refresh its row (and supersede others).
 *  - `hold`    — not yet evidence either way; touch nothing. A single timeout
 *                must neither open a row nor close a standing DNS-failure row.
 */
export type QueueAction = "resolve" | "raise" | "hold";

export function queueActionFor(verdict: LinkVerdict, consecutive: number): QueueAction {
  if (verdict === "ok") return "resolve";
  return shouldRaise(verdict, consecutive) ? "raise" : "hold";
}
