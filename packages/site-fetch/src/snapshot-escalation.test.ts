/**
 * OPE-1693 step 2 — promoter enrichment's browser fallback as ONE `/snapshot`
 * load. The extraction reads the rendered HTML, so the call must ask for
 * `content` and must never retry without it.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  fetchViaBrowserSnapshot,
  snapshotViaBrowserRendering,
  SNAPSHOT_HTML_FORMATS,
  type SnapshotFormat,
} from "./snapshot";
import { fetchWithEscalation, type FetchOutcome } from "./browser-rendering";

const ENV = { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_BROWSER_RENDERING_TOKEN: "tok" };
const HTML = `<html><head><title>Fair</title></head><body><a href="mailto:a@b.org">a@b.org</a> The fair runs August 4-8.</body></html>`;

function scripted(responses: Array<() => Response>) {
  const calls: SnapshotFormat[][] = [];
  const impl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push((JSON.parse(String(init?.body)) as { formats: SnapshotFormat[] }).formats);
    const next = responses[calls.length - 1];
    if (!next) throw new Error(`unexpected call #${calls.length}`);
    return next();
  }) as typeof fetch;
  return { impl, calls };
}

const ok =
  (result: Record<string, unknown>, meta: Record<string, unknown> = {}) =>
  () =>
    new Response(JSON.stringify({ success: true, result, meta }), {
      status: 200,
      headers: { "Content-Type": "application/json", "X-Browser-Ms-Used": "900" },
    });
const fail = (status: number) => () =>
  new Response(JSON.stringify({ success: false, errors: [{ code: 7000, message: "boom" }] }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

describe("fetchViaBrowserSnapshot", () => {
  it("asks for the rendered HTML + links in one call and returns where the page landed", async () => {
    const { impl, calls } = scripted([
      ok(
        { content: HTML, links: ["https://fair.org/contact"] },
        { finalUrl: "https://www.fair.org/" }
      ),
    ]);
    const out = await fetchViaBrowserSnapshot("https://fair.org", ENV, { fetchImpl: impl });
    expect(calls).toEqual([["content", "links"]]);
    expect(out).toMatchObject({
      ok: true,
      html: HTML,
      finalUrl: "https://www.fair.org/",
      browserMsUsed: 900,
    });
  });

  it("never retries without the HTML: a failed call is one call and a failure", async () => {
    const { impl, calls } = scripted([fail(422)]);
    const out = await fetchViaBrowserSnapshot("https://fair.org", ENV, { fetchImpl: impl });
    expect(calls).toHaveLength(1);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toMatch(/^browser-snapshot-http-422/);
  });

  it("treats a success with no HTML as a failure, not an empty page", async () => {
    const { impl } = scripted([ok({ links: [] })]);
    const out = await fetchViaBrowserSnapshot("https://fair.org", ENV, { fetchImpl: impl });
    expect(out).toMatchObject({ ok: false, error: "browser-snapshot-no-content" });
  });
});

describe("snapshotViaBrowserRendering essentialFormats", () => {
  it("retries with the caller's essentials, keeping the HTML", async () => {
    const { impl, calls } = scripted([fail(422), ok({ content: HTML, links: [] })]);
    const out = await snapshotViaBrowserRendering(
      "https://fair.org",
      ENV,
      ["content", "links", "screenshot"],
      { fetchImpl: impl, essentialFormats: SNAPSHOT_HTML_FORMATS }
    );
    expect(calls).toEqual([
      ["content", "links", "screenshot"],
      ["content", "links"],
    ]);
    expect(out).toMatchObject({
      ok: true,
      content: HTML,
      degraded: { droppedFormats: ["screenshot"] },
    });
  });
});

describe("fetchWithEscalation escalate option", () => {
  afterEach(() => vi.unstubAllGlobals());

  function refuseStandard() {
    // The standard path goes through the global fetch; answer it with a WAF 403.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("denied", { status: 403, headers: { "Content-Type": "text/html" } })
      )
    );
  }

  it("uses the injected browser call when the plain fetch is refused, and keeps its finalUrl", async () => {
    refuseStandard();
    const escalate = vi.fn(async (): Promise<FetchOutcome> => ({
      ok: true,
      html: HTML,
      finalUrl: "https://www.fair.org/",
    }));
    const out = await fetchWithEscalation("https://fair.org/", ENV, { escalate });
    expect(escalate).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({
      html: HTML,
      fetchMethod: "browser-rendering",
      finalUrl: "https://www.fair.org/",
    });
  });

  it("does not call the browser when the plain fetch works", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(HTML, { status: 200, headers: { "Content-Type": "text/html" } })
      )
    );
    const escalate = vi.fn();
    const out = await fetchWithEscalation("https://fair.org/", ENV, { escalate });
    expect(escalate).not.toHaveBeenCalled();
    expect(out.fetchMethod).toBe("standard");
  });
});
