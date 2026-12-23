/**
 * OPE-1693 step 4 — `snapshot_organizer_page` uses Cloudflare's browser ONLY
 * when a plain read fails (John's option A, 2026-12-22). These pin both sides:
 * a good plain read never spends browser time, and each failure a browser can
 * fix does fall back to ONE /snapshot.
 */
import { describe, it, expect, vi } from "vitest";
import type { FetchOutcome, SnapshotOutcome } from "@takemetothefair/site-fetch";
import { readOrganizerPage, linksOf } from "../src/tools/admin-organizer-page";

const ENV = { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_BROWSER_RENDERING_TOKEN: "tok" };

const PAGE = `<html><head><title>Union Fair 2027</title></head><body>
<h1>Union Fair</h1><p>See you in 2027! August 4 - 8. Gates open at 8 AM daily.</p>
<a href="/tickets">Tickets</a> <a href="https://facebook.com/unionfair#top">FB</a>
<a href="mailto:info@unionfair.org">mail</a> <a href="#main">skip</a>
</body></html>`;

const SNAP_OK: SnapshotOutcome = {
  ok: true,
  formats: ["markdown", "links"],
  markdown: "# Union Fair\n\nSee you in 2027! August 4 - 8. Gates open at 8 AM daily.",
  links: ["https://www.unionfair.org/tickets", "/vendors", "javascript:void(0)"],
  finalUrl: "https://www.unionfair.org/",
  title: "Union Fair 2027",
  browserMsUsed: 3400,
};

function deps(standard: FetchOutcome, snap: SnapshotOutcome = SNAP_OK) {
  return {
    fetchStandard: vi.fn(async () => standard),
    snapshot: vi.fn(async () => snap),
  };
}

describe("readOrganizerPage", () => {
  it("a good plain read never spends browser time", async () => {
    const d = deps({ ok: true, html: PAGE, finalUrl: "https://www.unionfair.org/" });
    const out = await readOrganizerPage("https://unionfair.org", ENV, d);
    expect(d.snapshot).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      ok: true,
      method: "standard",
      final_url: "https://www.unionfair.org/",
      title: "Union Fair 2027",
      browser_ms_used: null,
      standard_error: null,
    });
    expect(out.text).toContain("August 4 - 8");
    expect(out.links).toEqual([
      "https://www.unionfair.org/tickets",
      "https://facebook.com/unionfair",
    ]);
  });

  it.each([
    ["a WAF refusal", { ok: false, status: 403, error: "http-403", userMessage: "x" }, "http-403"],
    ["a timeout", { ok: false, status: null, error: "timeout", userMessage: "x" }, "timeout"],
    [
      "a bot challenge",
      { ok: false, status: 503, error: "challenge-page:cloudflare", userMessage: "x" },
      "challenge-page:cloudflare",
    ],
    [
      "a 200 with no readable text",
      { ok: true, html: "<html><body><div id=app></div></body></html>" },
      "empty-extraction",
    ],
  ] as Array<[string, FetchOutcome, string]>)(
    "%s falls back to ONE browser snapshot",
    async (_l, standard, why) => {
      const d = deps(standard);
      const out = await readOrganizerPage("https://unionfair.org", ENV, d);
      expect(d.snapshot).toHaveBeenCalledTimes(1);
      expect(out).toMatchObject({
        ok: true,
        method: "browser",
        final_url: "https://www.unionfair.org/",
        title: "Union Fair 2027",
        browser_ms_used: 3400,
        standard_error: why,
      });
      // Relative links resolve against where the page landed; non-http links are dropped.
      expect(out.links).toEqual([
        "https://www.unionfair.org/tickets",
        "https://www.unionfair.org/vendors",
      ]);
    }
  );

  it("does not use the browser for a failure a browser cannot fix (404)", async () => {
    const d = deps({ ok: false, status: 404, error: "http-404", userMessage: "x" });
    const out = await readOrganizerPage("https://unionfair.org/old", ENV, d);
    expect(d.snapshot).not.toHaveBeenCalled();
    expect(out).toMatchObject({ ok: false, method: "failed", error: "http-404" });
  });

  it("reports the browser's error and its cost when the snapshot fails too", async () => {
    const d = deps(
      { ok: false, status: 403, error: "http-403", userMessage: "x" },
      {
        ok: false,
        status: 422,
        error: "browser-snapshot-http-422: nav",
        userMessage: "x",
        browserMsUsed: 900,
      }
    );
    const out = await readOrganizerPage("https://unionfair.org", ENV, d);
    expect(out).toMatchObject({
      ok: false,
      method: "failed",
      standard_error: "http-403",
      error: "browser-snapshot-http-422: nav",
      browser_ms_used: 900,
    });
  });

  it("refuses internal hosts before any fetch", async () => {
    for (const url of ["http://169.254.169.254/", "http://localhost:8787/", "file:///etc/passwd"]) {
      const d = deps({ ok: true, html: PAGE });
      const out = await readOrganizerPage(url, ENV, d);
      expect(out.ok).toBe(false);
      expect(d.fetchStandard).not.toHaveBeenCalled();
      expect(d.snapshot).not.toHaveBeenCalled();
    }
  });

  it("caps very long page text and says so", async () => {
    const long = `<html><body><p>${"Fair day. ".repeat(5000)}</p></body></html>`;
    const out = await readOrganizerPage(
      "https://unionfair.org",
      ENV,
      deps({ ok: true, html: long })
    );
    expect(out.text?.length).toBe(20_000);
    expect(out.text_truncated).toBe(true);
  });
});

describe("linksOf", () => {
  it("resolves, de-duplicates and keeps only http(s)", () => {
    const html = `<a href="/a">a</a><a href='/a#x'>a</a><a href=b.html>b</a><a href="tel:123">t</a>`;
    expect(linksOf(html, "https://x.org/dir/")).toEqual([
      "https://x.org/a",
      "https://x.org/dir/b.html",
    ]);
  });
});
