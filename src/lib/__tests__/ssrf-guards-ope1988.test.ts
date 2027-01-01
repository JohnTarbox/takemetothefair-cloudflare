/**
 * OPE-1988 — the outbound fetches the 2027-Q1 audit found still skipping the
 * OPE-1370 guard (SSRF1–3). Each test hands the site a private/internal
 * target, directly or via a redirect from a public host, and asserts the
 * internal host is NEVER requested. On the pre-fix code every one of these
 * followed the redirect (or fetched the URL) and goes red.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyGoogleMapsUrl, resolveGoogleMapsUrl } from "../google-maps";
import { fetchCanonicalDate } from "../event-date-drift/fetch-canonical-date";
import { downloadImageBytes } from "../og-image";
import { probeImageUrl } from "../photo-coverage/rot";

const INTERNAL = "http://127.0.0.1/admin";

/**
 * A transport whose first URL redirects to `to`, recording every URL it is
 * asked for. Like real `fetch`, it FOLLOWS the redirect itself (requesting
 * `to`) unless the caller passed `redirect: "manual"` — without that, an
 * unguarded `redirect: "follow"` caller would look safe in the test.
 */
function redirectingFetch(to: string, final: () => Response = () => new Response("ok")) {
  const seen: string[] = [];
  const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push(url);
    if (url === to) return final();
    if (init?.redirect !== "manual") {
      seen.push(to);
      return final();
    }
    return new Response(null, { status: 302, headers: { location: to } });
  });
  return { f: f as unknown as typeof fetch, seen };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SSRF1 — google-url-resolve", () => {
  it("decides on the parsed hostname, not a substring", () => {
    expect(classifyGoogleMapsUrl("http://evil.test/?maps.app.goo.gl")).toBeNull();
    expect(classifyGoogleMapsUrl("http://169.254.169.254/share.google")).toBeNull();
    expect(classifyGoogleMapsUrl("https://maps.app.goo.gl.evil.test/x")).toBeNull();
    expect(classifyGoogleMapsUrl("javascript:alert('maps.google.com')")).toBeNull();
    expect(classifyGoogleMapsUrl("https://evil.test/maps?google.com/maps")).toBeNull();
  });

  it("still accepts the real Google Maps link shapes", () => {
    expect(classifyGoogleMapsUrl("https://maps.app.goo.gl/AbCdEf123")).toBe("short");
    expect(classifyGoogleMapsUrl("https://goo.gl/maps/AbCdEf123")).toBe("short");
    expect(classifyGoogleMapsUrl("https://share.google/xyz")).toBe("short");
    expect(classifyGoogleMapsUrl("https://www.google.com/maps/place/Fryeburg+Fair")).toBe("full");
    expect(classifyGoogleMapsUrl("https://maps.google.com/?q=Fryeburg")).toBe("full");
  });

  it("refuses a short link that redirects to an internal host", async () => {
    const { f, seen } = redirectingFetch(INTERNAL);
    vi.stubGlobal("fetch", f);
    const out = await resolveGoogleMapsUrl("https://maps.app.goo.gl/AbCdEf123", "key");
    expect(out.place).toBeNull();
    expect(seen).toEqual(["https://maps.app.goo.gl/AbCdEf123"]);
  });
});

describe("SSRF2 — event-date-drift sweep fetch", () => {
  it("never requests a private-IP source_url", async () => {
    const f = vi.fn(async () => new Response("<html></html>"));
    const out = await fetchCanonicalDate("http://10.0.0.5/event", f as unknown as typeof fetch);
    expect(f).not.toHaveBeenCalled();
    expect(out.httpStatus).toBeNull();
    expect(out.canonicalStartDate).toBeNull();
  });

  it("refuses a redirect from a public page to an internal host", async () => {
    const { f, seen } = redirectingFetch(INTERNAL);
    const out = await fetchCanonicalDate("https://fair.test/2027", f);
    expect(seen).toEqual(["https://fair.test/2027"]);
    expect(out.httpStatus).toBeNull();
  });

  it("still reads a JSON-LD startDate from a normal page (positive landmark)", async () => {
    const html =
      '<script type="application/ld+json">{"@type":"Event","name":"Fair","startDate":"2027-08-14"}</script>';
    const f = vi.fn(async () => new Response(html, { status: 200 }));
    const out = await fetchCanonicalDate("https://fair.test/2027", f as unknown as typeof fetch);
    expect(out.httpStatus).toBe(200);
    expect(out.canonicalStartDate?.toISOString().slice(0, 10)).toBe("2027-08-14");
  });
});

describe("SSRF3 — og-image apply + hero-proposals download (downloadImageBytes)", () => {
  it("never requests a private-IP image URL", async () => {
    const f = vi.fn(async () => new Response(new Uint8Array(10)));
    const out = await downloadImageBytes("http://192.168.1.1/a.jpg", {
      fetchImpl: f as unknown as typeof fetch,
    });
    expect(out).toEqual({ ok: false, reason: "blocked_host" });
    expect(f).not.toHaveBeenCalled();
  });

  it("refuses a redirect to an internal host", async () => {
    const { f, seen } = redirectingFetch(INTERNAL);
    const out = await downloadImageBytes("https://cdn.test/a.jpg", { fetchImpl: f });
    expect(out).toEqual({ ok: false, reason: "blocked_host" });
    expect(seen).toEqual(["https://cdn.test/a.jpg"]);
  });

  it("stops reading past the byte cap instead of reading the whole body first", async () => {
    const f = vi.fn(async () => new Response(new Uint8Array(2048)));
    const out = await downloadImageBytes("https://cdn.test/a.jpg", {
      maxBytes: 1024,
      fetchImpl: f as unknown as typeof fetch,
    });
    expect(out).toEqual({ ok: false, reason: "too_large" });
  });

  it("returns the bytes of a normal image (positive landmark)", async () => {
    const f = vi.fn(async () => new Response(new Uint8Array(512)));
    const out = await downloadImageBytes("https://cdn.test/a.jpg", {
      fetchImpl: f as unknown as typeof fetch,
    });
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.bytes.byteLength).toBe(512);
  });
});

describe("SSRF3 — photo rot probes", () => {
  it("does not follow a redirect to an internal host", async () => {
    const { f, seen } = redirectingFetch(INTERNAL);
    const out = await probeImageUrl("https://cdn.test/a.jpg", f);
    expect(out.ok).toBe(false);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((u) => u === "https://cdn.test/a.jpg")).toBe(true);
  });
});
