/**
 * OPE-1617 — polite fetching for organizer feeds.
 *
 * Every read of an organizer's server goes through here, so the courtesy rules
 * live in one place:
 *   - an identifying User-Agent with a contact URL;
 *   - a conditional GET (If-None-Match / If-Modified-Since from the last good
 *     read), so an unchanged feed costs the organizer a 304 and us no work;
 *   - a timeout and a body-size cap, so a slow or huge site cannot hold a run;
 *   - per-feed backoff on errors (`nextReadDelayMs`), applied by the scheduler;
 *   - at most ONE retry, after a short pause, when a registered feed answers a
 *     gateway-type 5xx (`guardedFetchOnceMore`, OPE-1809).
 *
 * OPE-1648 — and the OPE-1370 guard: the organizer controls both the content
 * and the redirects on their own domain, and this runs on a cron with nobody
 * watching. So the read goes through `guardedFetch`: every redirect hop is
 * re-checked against the SSRF host list, the body is STREAMED and aborted at
 * the cap (a chunked body with no Content-Length can no longer be read whole
 * first), and the timeout stays armed through the body read.
 */
import {
  guardedFetch,
  type GuardedFetchOptions,
  type GuardedResponse,
} from "@takemetothefair/site-fetch";

export const FEED_USER_AGENT = "MeetMeAtTheFair-FeedReader/1.0 (+https://meetmeatthefair.com)";
const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

/**
 * OPE-1809 — answers that usually mean "the origin was briefly unreachable".
 * 520-524 are Cloudflare's, for an organizer's site behind it. A plain 500 is
 * the site's own code failing, which a retry 3 seconds later does not fix.
 */
const TRANSIENT_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524]);
export const TRANSIENT_RETRY_DELAY_MS = 3_000;

/**
 * `guardedFetch`, tried once more after a pause if the first answer is a
 * transient 5xx. Each attempt is a full guarded fetch, with its own host checks,
 * byte cap and timeout. A thrown error (timeout, blocked host, oversize body) is
 * never retried, and neither is a response whose `Retry-After` asks for longer
 * than our pause.
 */
export async function guardedFetchOnceMore(
  url: string,
  opts: GuardedFetchOptions,
  delayMs: number = TRANSIENT_RETRY_DELAY_MS
): Promise<GuardedResponse> {
  const first = await guardedFetch(url, opts);
  if (!TRANSIENT_STATUSES.has(first.status)) return first;
  const retryAfter = first.headers.get("retry-after");
  if (retryAfter != null && !(Number(retryAfter) * 1000 <= delayMs)) return first;
  first.cancel();
  await new Promise((r) => setTimeout(r, delayMs));
  return guardedFetch(url, opts);
}

export type ConditionalResult =
  | { status: "not_modified"; etag: string | null; lastModified: string | null }
  | {
      status: "ok";
      body: string;
      etag: string | null;
      lastModified: string | null;
      contentType: string | null;
      finalUrl: string;
      /** OPE-1621 — the raw `Link` header, for WebSub hub discovery. */
      linkHeader: string | null;
    };

export async function fetchConditional(
  url: string,
  opts: {
    etag?: string | null;
    lastModified?: string | null;
    fetchImpl?: typeof fetch;
    accept?: string;
    /** OPE-1809 — retry a transient 5xx once. Registered-feed reads only. */
    retryTransient?: boolean;
  } = {}
): Promise<ConditionalResult> {
  const headers: Record<string, string> = {
    "User-Agent": FEED_USER_AGENT,
    Accept: opts.accept ?? "text/calendar, application/xml, text/html;q=0.9, */*;q=0.5",
  };
  if (opts.etag) headers["If-None-Match"] = opts.etag;
  if (opts.lastModified) headers["If-Modified-Since"] = opts.lastModified;
  const res = await (opts.retryTransient ? guardedFetchOnceMore : guardedFetch)(url, {
    headers,
    maxBytes: MAX_BYTES,
    timeoutMs: TIMEOUT_MS,
    fetchImpl: opts.fetchImpl,
  });
  const etag = res.headers.get("etag");
  const lastModified = res.headers.get("last-modified");
  if (res.status === 304) {
    res.cancel();
    return {
      status: "not_modified",
      etag: etag ?? opts.etag ?? null,
      lastModified: lastModified ?? opts.lastModified ?? null,
    };
  }
  if (!res.ok) {
    res.cancel();
    throw new Error(`HTTP ${res.status}`);
  }
  // Streams, and throws GuardedFetchError("too_large") the moment it passes the cap.
  const body = await res.text();
  return {
    status: "ok",
    body,
    etag,
    lastModified,
    contentType: res.headers.get("content-type"),
    finalUrl: res.url || url,
    linkHeader: res.headers.get("link"),
  };
}

/** Plain GET for secondary pages (JSON-LD event pages): no caching, same courtesy. */
export async function fetchText(url: string, fetchImpl?: typeof fetch): Promise<string> {
  const r = await fetchConditional(url, { fetchImpl, accept: "text/html, */*;q=0.5" });
  if (r.status !== "ok") throw new Error("unexpected 304 on an unconditional GET");
  return r.body;
}

export const DEFAULT_POLL_HOURS = 6;
const MAX_BACKOFF_MS = 7 * 86_400_000;

/**
 * When to read again: the feed's own interval after a good read; after N
 * consecutive errors, the interval doubled N times, capped at 7 days.
 */
export function nextReadDelayMs(pollIntervalHours: number, consecutiveErrors: number): number {
  const base = Math.max(1, pollIntervalHours) * 3_600_000;
  if (consecutiveErrors <= 0) return base;
  return Math.min(base * 2 ** Math.min(consecutiveErrors, 10), MAX_BACKOFF_MS);
}
