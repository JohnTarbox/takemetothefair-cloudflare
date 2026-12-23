/**
 * OPE-436 — mapping a Worker probe onto the outbound-link taxonomy, and the
 * repeat-failure gate. The status codes are the ones measured in prod
 * `url_health_checks` on 2026-12-23 (see event-link-health.ts).
 */
import { describe, expect, it } from "vitest";
import type { Probe } from "@/lib/goodwill/url-probe";
import {
  consecutiveCount,
  EVENT_LINK_SOURCE_FIELDS,
  linkVerdictOf,
  needsHttpFallback,
  PRIOR_CHECKS_NEEDED,
  queueActionFor,
} from "../event-link-health";

const got = (status: number | null): Probe => ({
  reachedOrigin: status !== null,
  status,
  html: status === null ? null : "<html></html>",
});

describe("OPE-436 — reading a Worker probe", () => {
  it("530 is a DNS failure (www.capitalquiltersguild.com: NXDOMAIN)", () => {
    expect(linkVerdictOf(got(530))).toBe("dns_failure");
  });

  it("520 is unverifiable, never a dead link (atlanticbrewing.com answers 301 outside)", () => {
    expect(linkVerdictOf(got(520))).toBe("unverifiable");
    expect(queueActionFor("unverifiable", 99)).toBe("hold");
  });

  it("OPE-424: a broken certificate with working HTTP is tls_error_http_ok, not dead", () => {
    // brooklynfair.org: 526 over HTTPS, 302 over HTTP.
    expect(linkVerdictOf(got(526), got(302))).toBe("tls_error_http_ok");
    expect(linkVerdictOf(got(525), got(200))).toBe("tls_error_http_ok");
    // …and with HTTP dead too, it is a real failure.
    expect(linkVerdictOf(got(526), got(null))).toBe("http_other");
  });

  it("an https URL that never connects but answers over http is the same OPE-424 case", () => {
    expect(linkVerdictOf(got(null), got(200))).toBe("tls_error_http_ok");
    expect(linkVerdictOf(got(null), got(null))).toBe("timeout");
    expect(linkVerdictOf(got(null))).toBe("timeout");
  });

  it("a stored http:// URL is never upgraded or retried", () => {
    expect(needsHttpFallback("http://islandartsassociation.com/", got(null))).toBe(false);
    expect(needsHttpFallback("https://brooklynfair.org", got(526))).toBe(true);
    expect(needsHttpFallback("https://x.org", got(null))).toBe(true);
    expect(needsHttpFallback("https://x.org", got(404))).toBe(false);
    expect(needsHttpFallback("https://x.org", got(520))).toBe(false);
  });

  it("ordinary statuses", () => {
    expect(linkVerdictOf(got(200))).toBe("ok");
    expect(linkVerdictOf(got(404))).toBe("http_404");
    expect(linkVerdictOf(got(410))).toBe("http_404");
    expect(linkVerdictOf(got(503))).toBe("http_5xx");
    expect(linkVerdictOf(got(522))).toBe("http_5xx");
  });
});

describe("OPE-436 — one failure raises nothing", () => {
  it("counts only the unbroken run ending with this check", () => {
    expect(consecutiveCount("timeout", [])).toBe(1);
    expect(consecutiveCount("timeout", ["timeout", "timeout"])).toBe(3);
    expect(consecutiveCount("timeout", ["ok", "timeout"])).toBe(1);
    expect(consecutiveCount("http_404", ["http_404", "ok", "http_404"])).toBe(2);
  });

  it("machiasblueberry: a single DNS blip is held, the second pass raises", () => {
    expect(queueActionFor("dns_failure", 1)).toBe("hold");
    expect(queueActionFor("dns_failure", 2)).toBe("raise");
  });

  it("5xx and timeouts need three passes", () => {
    expect(queueActionFor("http_5xx", 2)).toBe("hold");
    expect(queueActionFor("http_5xx", 3)).toBe("raise");
    expect(queueActionFor("timeout", 2)).toBe("hold");
    expect(queueActionFor("timeout", 3)).toBe("raise");
  });

  it("ok always resolves", () => {
    expect(queueActionFor("ok", 1)).toBe("resolve");
  });

  it("reads exactly enough history for the deepest threshold (3 → 2 prior)", () => {
    expect(PRIOR_CHECKS_NEEDED).toBe(2);
  });

  it("never shares the drift sweep's plain events.source_url field", () => {
    expect(EVENT_LINK_SOURCE_FIELDS).not.toContain("events.source_url");
    expect(EVENT_LINK_SOURCE_FIELDS).toHaveLength(3);
  });
});
