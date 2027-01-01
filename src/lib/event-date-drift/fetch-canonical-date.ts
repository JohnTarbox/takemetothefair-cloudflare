import {
  guardedFetch,
  GUARDED_HTML_MAX_BYTES,
  type GuardedResponse,
} from "@takemetothefair/site-fetch";
import { SCRAPER_USER_AGENT } from "@takemetothefair/constants";
import { classifyUrlHealth, type UrlHealthResult } from "@/lib/goodwill/url-health";
import { parseJsonLd } from "@/lib/schema-org";

const FETCH_TIMEOUT_MS = 15_000;

/**
 * OPE-860 — this used to return `{null, null}` for FOUR different things: a
 * non-2xx, a 200 with no readable date, a DNS failure and a timeout. All four
 * then classified as `fetch-failed` and incremented one counter, which is why a
 * domain sold to a casino affiliate was, in our data, the same event as a
 * network blip. It now reports the health verdict alongside the date, so the
 * caller can tell those apart and persist the distinction.
 */
export async function fetchCanonicalDate(
  url: string,
  fetchImpl?: typeof fetch
): Promise<{
  canonicalStartDate: Date | null;
  htmlExcerpt: string | null;
  health: UrlHealthResult;
  httpStatus: number | null;
}> {
  let res: GuardedResponse | null = null;
  try {
    // OPE-1988 (SSRF2): `source_url` can come from the public suggest-event
    // form. The OPE-1370 guard re-checks every redirect hop against private /
    // internal hosts and caps the body; a page over the cap is read up to the
    // cap (a date in the head still parses) instead of whole.
    res = await guardedFetch(url, {
      maxBytes: GUARDED_HTML_MAX_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      headers: { "User-Agent": SCRAPER_USER_AGENT },
      fetchImpl,
    });
    if (!res.ok) {
      return {
        canonicalStartDate: null,
        htmlExcerpt: null,
        health: classifyUrlHealth({ reachedOrigin: true, status: res.status, html: null }),
        httpStatus: res.status,
      };
    }
    const html = await res.textPrefix();
    // Classified from the FULL body, once, before any date parsing — the health
    // question ("is this still an event page?") is independent of whether we
    // could read a date off it, and conflating them is the bug being fixed.
    const health = classifyUrlHealth({ reachedOrigin: true, status: res.status, html });
    // Strip to JSON-LD blocks first — schema.org parser is reliable.
    const ldMatches = html.match(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi);
    if (ldMatches) {
      for (const block of ldMatches) {
        const json = block.replace(/<script[^>]*>|<\/script>/gi, "").trim();
        try {
          const parsed = parseJsonLd(JSON.parse(json));
          if (parsed.data?.startDate) {
            // schema.org startDate is ISO 8601; new Date handles both date-
            // only and full timestamp variants.
            const d = new Date(parsed.data.startDate);
            if (!isNaN(d.getTime())) {
              return {
                canonicalStartDate: d,
                htmlExcerpt: block.slice(0, 500),
                health,
                httpStatus: res.status,
              };
            }
          }
        } catch {
          // Malformed JSON-LD — keep trying other blocks
        }
      }
    }
    // Fallback: look for a visible date in OG metadata or microdata. Skip
    // for v1; if drift detection misses these the admin can still manually
    // verify the source. Future enhancement: og:event:start_time, microdata.
    return { canonicalStartDate: null, htmlExcerpt: null, health, httpStatus: res.status };
  } catch {
    // Never reached the origin: DNS, TLS, timeout, abort — or the guard refused
    // the URL or a redirect hop (private/internal host, non-http scheme).
    return {
      canonicalStartDate: null,
      htmlExcerpt: null,
      health: classifyUrlHealth({ reachedOrigin: false, status: null, html: null }),
      httpStatus: null,
    };
  } finally {
    res?.cancel();
  }
}
