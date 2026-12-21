/**
 * OPE-1669 — every spec imports `test` / `expect` from HERE, not from
 * "@playwright/test" (enforced by src/lib/__tests__/e2e-fixture-import-ope1669.test.ts).
 *
 * Why: on a production build, React streams each Suspense boundary as a hidden
 * `<div hidden id="S:n">` after `</main>` and reveals it later ($RC queues a
 * throttled $RV, ≥300 ms). If the boundary gets an update before it hydrates,
 * React renders it on the client while that hidden segment is still in <body>,
 * so for a moment the page holds TWO copies of its content. Playwright's strict
 * mode counts hidden nodes, so any page-wide CSS/text locator can throw
 * "resolved to 2 elements". Three CI runs on PR #1828 hit it on five different
 * specs, one or two at a time.
 *
 * So `page.goto` / `page.reload` return only once the streamed segments have
 * drained. Those are the only document loads. A client-side navigation (link
 * click, router.push) streams RSC, not hidden segments, and is unaffected.
 *
 * A segment that never drains is a real defect (its content was never
 * revealed), so the wait THROWS rather than passing quietly.
 */
import { test as base, type APIRequestContext, type Page } from "@playwright/test";
import {
  SMOKE_TOKEN_HEADER,
  describeWafBlock,
  isProductionUrl,
  smokeBypassToken,
} from "./smoke-bypass";

export * from "@playwright/test";

export const STREAM_SEGMENT_SELECTOR = 'div[hidden][id^="S:"]';

/** Resolves once no streamed Suspense segment remains in the document. */
export async function waitForStreamedSegments(page: Page, timeout = 15_000): Promise<void> {
  try {
    await page.waitForFunction((sel) => !document.querySelector(sel), STREAM_SEGMENT_SELECTOR, {
      timeout,
    });
  } catch (err) {
    const left = await page
      .evaluate(
        (sel) => [...document.querySelectorAll(sel)].map((e) => e.id),
        STREAM_SEGMENT_SELECTOR
      )
      .catch(() => ["<page closed>"]);
    throw new Error(
      `OPE-1669: streamed Suspense segment(s) ${left.join(", ")} never revealed within ${timeout} ms on ${page.url()}`,
      { cause: err }
    );
  }
}

/**
 * OPE-1883 — a response Cloudflare's WAF challenged fails with a message that
 * names the WAF (status, cf-mitigated, cf-ray), not a bare "expected 200, got
 * 403", in the same words as scripts/post-deploy-smoke.sh. Never fires locally:
 * localhost has no WAF.
 */
function failOnWafBlock(url: string, status: number, headers: Record<string, string>): void {
  const msg = describeWafBlock(url, status, headers);
  if (msg) throw new Error(msg);
}

// OPE-1883 — set only by ci.yml's "Run smoke tests" step; empty until OPE-1860's
// secret exists. smokeBypassToken() also requires the base URL to be production.
const SMOKE_BYPASS_TOKEN = process.env.SMOKE_BYPASS_TOKEN;

export const test = base.extend<{ request: APIRequestContext }>({
  // OPE-1883 — the live-site smoke test sends X-Smoke-Token on its direct API
  // requests (sitemaps, robots.txt). A dedicated context carries the header only
  // when the base URL is production and the token is set; redirects are not
  // followed there, so the header cannot be carried to another host.
  request: async ({ request, playwright, baseURL }, runTest) => {
    const token = smokeBypassToken(baseURL, SMOKE_BYPASS_TOKEN);
    const ctx = token
      ? await playwright.request.newContext({
          baseURL,
          extraHTTPHeaders: { [SMOKE_TOKEN_HEADER]: token },
          maxRedirects: 0,
        })
      : request;
    const get = ctx.get.bind(ctx);
    ctx.get = async (...args: Parameters<APIRequestContext["get"]>) => {
      const res = await get(...args);
      failOnWafBlock(res.url(), res.status(), res.headers());
      return res;
    };
    await runTest(ctx);
    if (token) await ctx.dispose();
  },

  // `runTest` is Playwright's fixture `use` callback, renamed: react-hooks lint reads
  // a function named `use` as React's `use()`.
  page: async ({ page, baseURL }, runTest) => {
    // OPE-1883 — add X-Smoke-Token per request, and only to requests on the
    // production host. Config-level extraHTTPHeaders would send it to every
    // third-party host the page loads from. Nothing is routed when the token is
    // unset or the run is not against production (every local E2E run).
    const token = smokeBypassToken(baseURL, SMOKE_BYPASS_TOKEN);
    if (token) {
      await page.context().route("**/*", (route) => {
        const req = route.request();
        if (!isProductionUrl(req.url())) return route.continue();
        return route.continue({ headers: { ...req.headers(), [SMOKE_TOKEN_HEADER]: token } });
      });
    }
    const goto = page.goto.bind(page);
    const reload = page.reload.bind(page);
    page.goto = async (...args: Parameters<Page["goto"]>) => {
      const res = await goto(...args);
      if (res) failOnWafBlock(res.url(), res.status(), res.headers());
      const waitUntil = args[1]?.waitUntil;
      // Only a load that waited for the document can be settled; a "commit" /
      // "domcontentloaded" caller asked not to wait for the stream.
      if (waitUntil === undefined || waitUntil === "load" || waitUntil === "networkidle") {
        await waitForStreamedSegments(page);
      }
      return res;
    };
    page.reload = async (...args: Parameters<Page["reload"]>) => {
      const res = await reload(...args);
      const waitUntil = args[0]?.waitUntil;
      if (waitUntil === undefined || waitUntil === "load" || waitUntil === "networkidle") {
        await waitForStreamedSegments(page);
      }
      return res;
    };
    await runTest(page);
  },
});
