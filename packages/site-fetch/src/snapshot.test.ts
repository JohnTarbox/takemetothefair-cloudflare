import { describe, it, expect } from "vitest";
import {
  snapshotViaBrowserRendering,
  normalizeSnapshotFormats,
  SNAPSHOT_ESSENTIAL_FORMATS,
  type SnapshotFormat,
} from "./snapshot";

const ENV = { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_BROWSER_RENDERING_TOKEN: "tok" };

interface Call {
  url: string;
  formats: SnapshotFormat[];
}

function okBody(result: Record<string, unknown>, meta: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ success: true, result, meta }), {
    status: 200,
    headers: { "Content-Type": "application/json", "X-Browser-Ms-Used": "1200" },
  });
}

function failBody(status: number, message: string) {
  return new Response(JSON.stringify({ success: false, errors: [{ code: 7000, message }] }), {
    status,
    headers: { "Content-Type": "application/json", "X-Browser-Ms-Used": "800" },
  });
}

/** A fake fetch that answers each call in turn and records what was asked. */
function scripted(responses: Array<(formats: SnapshotFormat[]) => Response>) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { formats: SnapshotFormat[] };
    calls.push({ url: String(input), formats: body.formats });
    const next = responses[calls.length - 1];
    if (!next) throw new Error(`unexpected call #${calls.length}`);
    return next(body.formats);
  }) as typeof fetch;
  return { impl, calls };
}

const PAGE_MD = "# Union Fair\n\nAugust 4 - 8, 2027. Gates open 8 AM.";

describe("normalizeSnapshotFormats", () => {
  it("pads a single format up to the API's two-format minimum", () => {
    expect(normalizeSnapshotFormats(["pdf"])).toEqual(["pdf", "markdown", "links"]);
  });
  it("de-duplicates and keeps order", () => {
    expect(normalizeSnapshotFormats(["links", "markdown", "links"])).toEqual(["links", "markdown"]);
  });
});

describe("snapshotViaBrowserRendering", () => {
  it("returns every format from one call, with meta and browser time", async () => {
    const { impl, calls } = scripted([
      () =>
        okBody(
          { markdown: PAGE_MD, links: ["https://unionfair.org/tickets", 5], pdf: "JVBERi0x" },
          { finalUrl: "https://www.unionfair.org/", status: 200, title: "Union Fair" }
        ),
    ]);
    const out = await snapshotViaBrowserRendering(
      "https://unionfair.org",
      ENV,
      ["markdown", "links", "pdf"],
      { fetchImpl: impl }
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct/browser-rendering/snapshot"
    );
    expect(calls[0].formats).toEqual(["markdown", "links", "pdf"]);
    expect(out).toMatchObject({
      ok: true,
      formats: ["markdown", "links", "pdf"],
      markdown: PAGE_MD,
      links: ["https://unionfair.org/tickets"], // the non-string is dropped
      pdf: "JVBERi0x",
      finalUrl: "https://www.unionfair.org/",
      title: "Union Fair",
      browserMsUsed: 1200,
    });
    expect(out.ok && out.degraded).toBeFalsy();
  });

  it("retries ONCE with markdown + links when a non-essential format fails, and says what it dropped", async () => {
    const { impl, calls } = scripted([
      () => failBody(422, "pdf capture failed"),
      () => okBody({ markdown: PAGE_MD, links: [] }),
    ]);
    const out = await snapshotViaBrowserRendering(
      "https://unionfair.org",
      ENV,
      ["markdown", "links", "screenshot", "pdf"],
      { fetchImpl: impl }
    );
    expect(calls.map((c) => c.formats)).toEqual([
      ["markdown", "links", "screenshot", "pdf"],
      [...SNAPSHOT_ESSENTIAL_FORMATS],
    ]);
    expect(out).toMatchObject({
      ok: true,
      formats: ["markdown", "links"],
      markdown: PAGE_MD,
      browserMsUsed: 2000, // 800 + 1200: both attempts are billed
      degraded: {
        droppedFormats: ["screenshot", "pdf"],
        firstError: "browser-snapshot-http-422: 7000 pdf capture failed",
      },
    });
  });

  it("does not retry when only the essentials were asked for", async () => {
    const { impl, calls } = scripted([() => failBody(422, "navigation failed")]);
    const out = await snapshotViaBrowserRendering(
      "https://unionfair.org",
      ENV,
      ["markdown", "links"],
      {
        fetchImpl: impl,
      }
    );
    expect(calls).toHaveLength(1);
    expect(out).toMatchObject({ ok: false, status: 422, browserMsUsed: 800 });
  });

  it("does not retry an auth or rate refusal: the retry would be refused too", async () => {
    for (const status of [401, 403, 429]) {
      const { impl, calls } = scripted([() => failBody(status, "no")]);
      const out = await snapshotViaBrowserRendering(
        "https://unionfair.org",
        ENV,
        ["markdown", "pdf"],
        {
          fetchImpl: impl,
        }
      );
      expect(calls).toHaveLength(1);
      expect(out.ok).toBe(false);
    }
  });

  it("reports both errors when the retry also fails", async () => {
    const { impl } = scripted([() => failBody(422, "pdf failed"), () => failBody(500, "down")]);
    const out = await snapshotViaBrowserRendering(
      "https://unionfair.org",
      ENV,
      ["markdown", "pdf"],
      {
        fetchImpl: impl,
      }
    );
    expect(out).toMatchObject({
      ok: false,
      status: 500,
      firstError: "browser-snapshot-http-422: 7000 pdf failed",
      browserMsUsed: 1600,
    });
  });

  it("treats a rendered challenge page as a failure, not a capture", async () => {
    const { impl, calls } = scripted([
      () =>
        okBody({
          content:
            "<html><head><title>Just a moment...</title></head><body>cf-chl-bypass challenge-platform</body></html>",
          markdown: "Just a moment...",
        }),
    ]);
    const out = await snapshotViaBrowserRendering(
      "https://unionfair.org",
      ENV,
      ["content", "markdown", "pdf"],
      {
        fetchImpl: impl,
      }
    );
    expect(calls).toHaveLength(1); // a challenge is not retried
    expect(out.ok).toBe(false);
    expect(!out.ok && out.error).toMatch(/^browser-snapshot-challenge-page:/);
  });

  it("refuses an internal host before spending a call", async () => {
    const { impl, calls } = scripted([]);
    for (const url of [
      "http://169.254.169.254/latest",
      "http://localhost/",
      "ftp://unionfair.org/",
    ]) {
      const out = await snapshotViaBrowserRendering(url, ENV, ["markdown", "links"], {
        fetchImpl: impl,
      });
      expect(out).toMatchObject({ ok: false, error: "blocked_host" });
    }
    expect(calls).toHaveLength(0);
  });

  it("is a clean no-op when the token is not configured", async () => {
    const { impl, calls } = scripted([]);
    const out = await snapshotViaBrowserRendering(
      "https://unionfair.org",
      {},
      ["markdown", "links"],
      {
        fetchImpl: impl,
      }
    );
    expect(out).toMatchObject({ ok: false, error: "browser-rendering-unconfigured" });
    expect(calls).toHaveLength(0);
  });
});
