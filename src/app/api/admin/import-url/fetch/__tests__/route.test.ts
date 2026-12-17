/**
 * Tests for A5 Browser Rendering escalation in the URL-fetch route.
 *
 * Focus: the escalation decision tree. Each test mocks global fetch to
 * return a specific sequence (standard-path response → optional Browser
 * Rendering response) and asserts the route's `fetchMethod` field and
 * success/failure shape.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/cloudflare", () => ({
  getCloudflareDb: vi.fn(() => null),
  getCloudflareEnv: vi.fn(() => ({
    INTERNAL_API_KEY: "test-internal-key",
    CLOUDFLARE_ACCOUNT_ID: "test-account",
    CLOUDFLARE_BROWSER_RENDERING_TOKEN: "test-token",
  })),
}));

vi.mock("@/lib/logger", () => ({
  logError: vi.fn(),
}));

// OPE-972 — this route is now metered and fail-CLOSED: with no quota backend it
// refuses every call. These tests are about fetching, so give it one.
vi.mock("@opennextjs/cloudflare", () => {
  const store = new Map<string, string>();
  return {
    getCloudflareContext: () => ({
      env: {
        RATE_LIMIT_KV: {
          get: async (k: string) => store.get(k) ?? null,
          put: async (k: string, v: string) => void store.set(k, v),
        },
      },
    }),
  };
});

vi.mock("@/lib/url-import/html-parser", () => ({
  extractMetadata: vi.fn(() => ({
    title: "Test Page",
    description: null,
    ogImage: null,
    jsonLd: null,
  })),
  // OPE-537 — the stub's LENGTH is now load-bearing.
  //
  // This returned "extracted content" (17 chars). The route now treats a 200
  // whose extracted text is essentially empty as a FAILED fetch, because
  // returning `success: true` with an empty string is what handed /extract an
  // empty payload and got a 400 back several services later. A 17-character
  // stub sits below that bar and made three routing tests fail for a reason
  // that had nothing to do with routing.
  //
  // Long enough to represent a real page, which is what the stub always meant.
  extractTextFromHtml: vi.fn(
    () =>
      "Kingfield Craft Fair — Saturday October 4, 2026, 9am to 4pm at the " +
      "Kingfield Elementary School gym. Over 40 local makers, free admission."
  ),
  // OPE-837 — the route now also returns the page's anchors so the submit@
  // pipeline can discover the nav pages that carry price / roster fields.
  //
  // This mock must list it: a module mock REPLACES the module, so a newly
  // imported export is `undefined` here and the route throws into its own
  // catch and answers `success: false`. That is the same shape as the OPE-537
  // note above — four routing tests failing for a reason unrelated to routing.
  extractAnchors: vi.fn(() => [
    { url: "https://example.com/vendors", text: "Vendors" },
    { url: "https://someone-else.org/ad", text: "Sponsored" },
  ]),
}));

import { GET } from "../route";

function makeRequest(url: string): NextRequest {
  return new NextRequest(
    `http://localhost:3000/api/admin/import-url/fetch?url=${encodeURIComponent(url)}`,
    {
      headers: { "x-internal-key": "test-internal-key" },
    }
  );
}

// The route now exports a withAuthorized-wrapped handler whose Next-15 typed
// signature requires the second (context) argument. This static route has no
// dynamic params, so params resolves to {}.
const noParams = { params: Promise.resolve({} as Record<string, never>) };

describe("GET /api/admin/import-url/fetch — Browser Rendering escalation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // OPE-1370 (SSRF5) — this route takes email-supplied URLs. The first hop is
  // checked here; the redirect is what points inward, and it used to be
  // followed unchecked. It must be refused, and NOT handed to Browser Rendering.
  it("refuses a public URL that redirects to [::7f00:1], without escalating", async () => {
    const seen: string[] = [];
    global.fetch = vi.fn(async (input: Request | URL | string) => {
      const u = String(input instanceof Request ? input.url : input);
      seen.push(u);
      return u === "https://example.com/event"
        ? new Response(null, { status: 302, headers: { location: "http://[::7f00:1]/" } })
        : new Response("<html><body>internal</body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
    }) as unknown as typeof fetch;

    const res = await GET(makeRequest("https://example.com/event"), noParams);
    const body = (await res.json()) as { success: boolean; fetchMethod?: string };
    expect(body).toMatchObject({ success: false, fetchMethod: "failed" });
    expect(seen).toEqual(["https://example.com/event"]);
  });

  it("returns fetchMethod='standard' when initial fetch succeeds", async () => {
    global.fetch = vi.fn(
      async () =>
        new Response("<html><body>ok</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })
    );

    const res = await GET(makeRequest("https://example.com/ok"), noParams);
    const body = (await res.json()) as {
      success: boolean;
      fetchMethod?: string;
      error?: string;
    };

    expect(body.success).toBe(true);
    expect(body.fetchMethod).toBe("standard");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("escalates to Browser Rendering on 403 and returns fetchMethod='browser-rendering'", async () => {
    let callCount = 0;
    global.fetch = vi.fn(async (input: Request | URL | string) => {
      callCount += 1;
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (callCount === 1) {
        // Standard fetch — origin WAF returns 403.
        expect(urlStr).toBe("https://example.com/blocked");
        return new Response("forbidden", { status: 403 });
      }
      // Browser Rendering call — should hit api.cloudflare.com.
      expect(urlStr).toContain("api.cloudflare.com");
      expect(urlStr).toContain("/browser-rendering/content");
      return new Response(
        JSON.stringify({ success: true, result: "<html><body>rendered</body></html>" }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const res = await GET(makeRequest("https://example.com/blocked"), noParams);
    const body = (await res.json()) as {
      success: boolean;
      fetchMethod?: string;
      error?: string;
    };

    expect(body.success).toBe(true);
    expect(body.fetchMethod).toBe("browser-rendering");
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("escalates on 429 (rate-limited)", async () => {
    let callCount = 0;
    global.fetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return new Response("too many", { status: 429 });
      return new Response(JSON.stringify({ success: true, result: "<html></html>" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await GET(makeRequest("https://example.com/throttled"), noParams);
    const body = (await res.json()) as {
      success: boolean;
      fetchMethod?: string;
      error?: string;
    };

    expect(body.success).toBe(true);
    expect(body.fetchMethod).toBe("browser-rendering");
  });

  it("OPE-537: a 200 with no readable text escalates to Browser Rendering", async () => {
    // The case that got past everything: the status was fine, so shouldEscalate
    // said no, and an empty string was returned as `success: true`.
    const { extractTextFromHtml } = await import("@/lib/url-import/html-parser");
    vi.mocked(extractTextFromHtml)
      .mockReturnValueOnce("") // standard fetch — unreadable page
      .mockReturnValue(
        "Vermont Crafters Expo — November 7 and 8, 2026 at the Champlain Valley Expo."
      );

    let callCount = 0;
    global.fetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response("<html><body><div id=app></div></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(
        JSON.stringify({ success: true, result: "<html><body>rendered</body></html>" }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const res = await GET(makeRequest("https://example.com/js-only"), noParams);
    const body = (await res.json()) as { success: boolean; fetchMethod?: string };

    expect(body.success).toBe(true);
    expect(body.fetchMethod).toBe("browser-rendering");
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("OPE-537: fails with a NAMED reason when the rendered page is also empty", async () => {
    // The honest-bounce case. It must not return `success: true` with "" and
    // let a downstream validator invent a different explanation.
    const { extractTextFromHtml } = await import("@/lib/url-import/html-parser");
    vi.mocked(extractTextFromHtml).mockReturnValue("");

    global.fetch = vi.fn(
      async () =>
        new Response("<html><body></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })
    );

    const res = await GET(makeRequest("https://example.com/empty"), noParams);
    const body = (await res.json()) as { success: boolean; error?: string; fetchMethod?: string };

    expect(body.success).toBe(false);
    expect(body.fetchMethod).toBe("failed");
    expect(body.error).toMatch(/no readable text/i);
  });

  it("OPE-537: logs a SAMPLE of the body, not just its length", async () => {
    // The Vermont Crafters Expo re-submit (`f2b62b40`, 2026-08-24) logged
    // `htmlBytes: 219` — a 200 carrying 219 bytes, while the same URL served
    // 86,036 bytes to a request from outside Cloudflare with byte-identical
    // headers. A WAF stub, a meta-refresh, a JS challenge and an empty CMS
    // shell are all plausible at that size and indistinguishable by length,
    // so the diagnosis stalled on a number.
    const { extractTextFromHtml } = await import("@/lib/url-import/html-parser");
    vi.mocked(extractTextFromHtml).mockReturnValue("");
    const { logError } = await import("@/lib/logger");

    const stub = '<html><head><meta http-equiv="refresh" content="0;url=/blocked"></head></html>';
    global.fetch = vi.fn(
      async () => new Response(stub, { status: 200, headers: { "content-type": "text/html" } })
    );

    await GET(makeRequest("https://example.com/stub"), noParams);

    expect(logError).toHaveBeenCalled();
    const ctx = vi.mocked(logError).mock.calls.at(-1)?.[1]?.context as Record<string, unknown>;
    expect(ctx.htmlBytes).toBe(stub.length);
    // The actual bytes — the part that identifies WHICH kind of stub it is.
    expect(String(ctx.htmlPrefix)).toContain("http-equiv");
    expect(String(ctx.htmlPrefix)).toContain("/blocked");
  });

  it("OPE-537: caps and single-lines the logged sample", async () => {
    const { extractTextFromHtml } = await import("@/lib/url-import/html-parser");
    vi.mocked(extractTextFromHtml).mockReturnValue("");

    const { logError } = await import("@/lib/logger");
    // Pretty-printed markup: without whitespace collapsing, indentation alone
    // would push the informative part of the page past the cap.
    const huge = "<html>\n" + "        <div>padding</div>\n".repeat(400) + "</html>";
    global.fetch = vi.fn(
      async () => new Response(huge, { status: 200, headers: { "content-type": "text/html" } })
    );

    await GET(makeRequest("https://example.com/huge"), noParams);

    const ctx = vi.mocked(logError).mock.calls.at(-1)?.[1]?.context as Record<string, unknown>;
    const prefix = String(ctx.htmlPrefix);
    expect(prefix.length).toBeLessThanOrEqual(220);
    expect(prefix).not.toContain("\n");
    expect(prefix).not.toContain("        ");
  });

  it("does NOT escalate on 404 — surfaces fetchMethod='failed'", async () => {
    global.fetch = vi.fn(async () => new Response("not found", { status: 404 }));

    const res = await GET(makeRequest("https://example.com/gone"), noParams);
    const body = (await res.json()) as {
      success: boolean;
      fetchMethod?: string;
      error?: string;
    };

    expect(body.success).toBe(false);
    expect(body.fetchMethod).toBe("failed");
    expect(body.error).toContain("404");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("returns fetchMethod='failed' when both paths fail", async () => {
    let callCount = 0;
    global.fetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return new Response("blocked", { status: 403 });
      return new Response("server error", { status: 500 });
    });

    const res = await GET(makeRequest("https://example.com/hard-block"), noParams);
    const body = (await res.json()) as {
      success: boolean;
      fetchMethod?: string;
      error?: string;
    };

    expect(body.success).toBe(false);
    expect(body.fetchMethod).toBe("failed");
    expect(body.error).toContain("403");
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("returns fetchMethod='failed' when Browser Rendering envelope is malformed", async () => {
    let callCount = 0;
    global.fetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return new Response("blocked", { status: 403 });
      // Browser Rendering returns success=false envelope.
      return new Response(
        JSON.stringify({ success: false, errors: [{ message: "browser unavailable" }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const res = await GET(makeRequest("https://example.com/br-fail"), noParams);
    const body = (await res.json()) as {
      success: boolean;
      fetchMethod?: string;
      error?: string;
    };

    expect(body.success).toBe(false);
    expect(body.fetchMethod).toBe("failed");
  });

  // Analyst C2 Phase 1 (2026-05-29). PDF detection: surface a tailored
  // user message AND a distinct fetchMethod value so the workflow can
  // route to a PDF-specific email reply and the inbound_emails table
  // records the failure mode separately from generic both-paths-failed.
  // Browser Rendering escalation is suppressed because BR's /content
  // endpoint returns rendered HTML, not extracted PDF text — escalating
  // would burn billable browser-time on a path that can't recover.
  it("detects PDF by Content-Type and returns fetchMethod='pdf_unsupported'", async () => {
    global.fetch = vi.fn(
      async () =>
        new Response("%PDF-1.4\nbinary", {
          status: 200,
          headers: { "content-type": "application/pdf" },
        })
    );

    const res = await GET(makeRequest("https://example.com/event-flyer"), noParams);
    const body = (await res.json()) as {
      success: boolean;
      fetchMethod?: string;
      error?: string;
    };

    expect(body.success).toBe(false);
    expect(body.fetchMethod).toBe("pdf_unsupported");
    expect(body.error).toMatch(/PDF/i);
    // Critical: do NOT escalate to Browser Rendering on PDF — exactly
    // one fetch call. Burning BR minutes on a path that can't recover
    // would defeat the whole point of the early-detect.
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("detects PDF by .pdf URL extension when Content-Type is octet-stream", async () => {
    // Many town/rec servers return application/octet-stream for PDFs;
    // catch those too. The extension regex tolerates query strings and
    // fragments (?token=abc, #page=3).
    global.fetch = vi.fn(
      async () =>
        new Response("%PDF-1.4\nbinary", {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        })
    );

    const res = await GET(
      makeRequest("https://belgrademaine.gov/craft_fair_2026_application.pdf?download=1"),
      noParams
    );
    const body = (await res.json()) as {
      success: boolean;
      fetchMethod?: string;
      error?: string;
    };

    expect(body.success).toBe(false);
    expect(body.fetchMethod).toBe("pdf_unsupported");
    expect(body.error).toMatch(/PDF/i);
  });
});

/**
 * OPE-837 — the route is the only place the HTML still exists, so it is the
 * only place an anchor list can be produced. `content` is stripped text by the
 * time it leaves here, which is why the discovery input has to be built at
 * this layer rather than in the MCP worker that consumes it.
 */
describe("GET /api/admin/import-url/fetch — OPE-837 link discovery", () => {
  beforeEach(() => {
    // OPE-907 (vitest 2 → 4) — `vi.restoreAllMocks()` no longer resets `vi.fn()`
    // module-factory mocks (vitest 3 narrowed it to `vi.spyOn` spies only), so the
    // `extractTextFromHtml.mockReturnValue("")` from the escalation block above leaked
    // in and the route answered `success: false`. `vi.resetAllMocks()` is what restores
    // each `vi.fn(impl)` to its factory implementation now — the behaviour this relied on.
    vi.resetAllMocks();
  });

  it("returns same-site links and drops unrelated off-site ones", async () => {
    global.fetch = vi.fn(
      async () => new Response("<html><body>ok</body></html>", { status: 200 })
    ) as unknown as typeof fetch;

    const res = await GET(makeRequest("https://example.com/ok"), noParams);
    const body = (await res.json()) as {
      success: boolean;
      links: Array<{ url: string; text: string }>;
    };

    expect(body.success).toBe(true);
    // Positive landmark beside the negative assertion: the filter was given
    // two candidates and kept exactly the same-site one, so a filter that
    // started rejecting everything cannot pass this as "no off-site links".
    expect(body.links).toHaveLength(1);
    expect(body.links[0].url).toBe("https://example.com/vendors");
    expect(body.links.some((l) => l.url.includes("someone-else.org"))).toBe(false);
  });
});

/**
 * OPE-1250 — a share.google link redirects to the article. Its relative nav
 * must resolve against where the redirect LANDED (37da2bf5 fetched
 * `share.google/news/…`), and the route reports that URL so the pipeline can
 * store it as source_url.
 */
describe("GET /api/admin/import-url/fetch — OPE-1250 post-redirect page URL", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("resolves anchors against, and reports, the URL the redirect landed on", async () => {
    const landed = "https://wgme.com/news/local/cumberland-fair-returns";
    // OPE-1370 — redirects are followed manually (every hop SSRF-checked), so
    // the redirect is a real 301 here rather than a runtime-set `Response.url`.
    global.fetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input) === landed
        ? new Response("<html><body>ok</body></html>", { status: 200 })
        : new Response(null, { status: 301, headers: { location: landed } })
    ) as unknown as typeof fetch;
    const { extractAnchors } = await import("@/lib/url-import/html-parser");
    vi.mocked(extractAnchors).mockReturnValue([
      { url: "https://wgme.com/news/local", text: "Local" },
      { url: "https://share.google/news/local", text: "wrong base" },
    ]);

    const res = await GET(makeRequest("https://share.google/dep4eDy9xPosZHWTH"), noParams);
    const body = (await res.json()) as {
      success: boolean;
      finalUrl?: string;
      links: Array<{ url: string }>;
    };

    expect(body.success).toBe(true);
    expect(body.finalUrl).toBe(landed);
    expect(vi.mocked(extractAnchors).mock.calls[0][1]).toBe(landed);
    // Same-site is judged against the landed site, not share.google.
    expect(body.links.map((l) => l.url)).toEqual(["https://wgme.com/news/local"]);
  });

  it("control: no redirect → no finalUrl, anchors resolve against the requested URL", async () => {
    global.fetch = vi.fn(
      async () => new Response("<html><body>ok</body></html>", { status: 200 })
    ) as unknown as typeof fetch;
    const { extractAnchors } = await import("@/lib/url-import/html-parser");
    vi.mocked(extractAnchors).mockReturnValue([]);
    const res = await GET(makeRequest("https://example.com/ok"), noParams);
    const body = (await res.json()) as { finalUrl?: string };
    expect(body.finalUrl).toBeUndefined();
    expect(vi.mocked(extractAnchors).mock.calls[0][1]).toBe("https://example.com/ok");
  });

  /** share link → `landed`, which answers `direct`; Browser Rendering then succeeds. */
  function renderedAfterRedirect(landed: string, direct: () => Response) {
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes("/browser-rendering/content")) {
        return new Response(
          JSON.stringify({ success: true, result: "<html><body>rendered page</body></html>" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return u === landed
        ? direct()
        : new Response(null, { status: 302, headers: { location: landed } });
    }) as unknown as typeof fetch;
  }

  it("keeps the landed URL when the page had to be rendered (403 after the redirect)", async () => {
    const landed = "https://www.newscentermaine.com/article/common-ground-fair";
    renderedAfterRedirect(landed, () => new Response("denied", { status: 403 }));
    const { extractAnchors } = await import("@/lib/url-import/html-parser");
    vi.mocked(extractAnchors).mockReturnValue([]);
    const res = await GET(makeRequest("https://share.google/VrKqiWtBJb2ZuJLOc"), noParams);
    expect(await res.json()).toMatchObject({
      success: true,
      fetchMethod: "browser-rendering",
      finalUrl: landed,
    });
    expect(vi.mocked(extractAnchors).mock.calls.at(-1)?.[1]).toBe(landed);
  });

  it("a shared Google image result reports the page the image is on, and no related links", async () => {
    const source = "https://www.facebook.com/events/gardner-elks/1055975506845276/";
    const landed = `https://www.google.com/imgres?imgurl=https://x.example/a.jpg&imgrefurl=${source}&docid=F`;
    const { extractAnchors, extractTextFromHtml } = await import("@/lib/url-import/html-parser");
    vi.mocked(extractAnchors).mockReturnValue([
      { url: "https://www.google.com/goto?url=abc", text: "Springfield Craft Fair Tickets" },
    ]);
    vi.mocked(extractTextFromHtml).mockReturnValueOnce(""); // the plain fetch: a JS-only shell
    renderedAfterRedirect(
      landed,
      () => new Response("<html></html>", { headers: { "content-type": "text/html" } })
    );
    const res = await GET(makeRequest("https://share.google/r7B856ux88SvzrIw6"), noParams);
    expect(await res.json()).toMatchObject({
      success: true,
      fetchMethod: "browser-rendering",
      finalUrl: source,
      links: [],
    });
  });
});
