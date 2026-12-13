/**
 * OPE-1786 — the enrichment-review "verify" read goes through the OPE-1370
 * guard. `source_url` is third-party-chosen, so a redirect must be re-checked
 * on every hop and the body read under a streamed cap. Both refusals are
 * "could not look" (`fetch_failed` with the guard's reason), never `not_found`.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { checkCandidateStructuredData } from "../src/enrichment/structured-data-check.js";

const PAGE = `<html><head><script type="application/ld+json">${JSON.stringify({
  "@type": "Organization",
  telephone: "+15088909640",
})}</script></head><body></body></html>`;

describe("OPE-1786 — guarded source_url read", () => {
  it("a redirect from an allowed host to a blocked host is fetch_failed with the guard reason", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).startsWith("https://organizer.example")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/admin" },
        });
      }
      return new Response(PAGE, { status: 200 });
    }) as unknown as typeof fetch;

    const r = await checkCandidateStructuredData(
      "https://organizer.example/about",
      "contact_phone",
      "(508) 890-9640",
      { fetchImpl }
    );

    expect(r.status).toBe("fetch_failed");
    expect(r.detail).toContain("blocked_host");
    // The blocked hop was never requested — the guard refused it before the call.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("a body larger than the cap is fetch_failed without reading the whole body", async () => {
    const CHUNK = new Uint8Array(1024).fill(0x61);
    const TOTAL_CHUNKS = 1000; // ~1 MB offered; cap is 8 KB
    let pulled = 0;
    const fetchImpl = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= TOTAL_CHUNKS) return controller.close();
          pulled++;
          controller.enqueue(CHUNK);
        },
      });
      // No Content-Length: the cap must hold on the streamed read itself.
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    const r = await checkCandidateStructuredData(
      "https://organizer.example/huge",
      "contact_phone",
      "(508) 890-9640",
      { fetchImpl, maxBytes: 8 * 1024 }
    );

    expect(r.status).toBe("fetch_failed");
    expect(r.detail).toContain("too_large");
    expect(pulled).toBeLessThan(TOTAL_CHUNKS);
  });

  it("landmark: an allowed redirect on a public host still reads the page and finds the value", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === "https://organizer.example/") {
        return new Response(null, {
          status: 301,
          headers: { location: "https://www.organizer.example/" },
        });
      }
      return new Response(PAGE, { status: 200 });
    }) as unknown as typeof fetch;

    const r = await checkCandidateStructuredData(
      "https://organizer.example/",
      "contact_phone",
      "(508) 890-9640",
      { fetchImpl }
    );
    expect(r.status).toBe("found");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("source: the function imports guardedFetch and no longer follows redirects itself", () => {
    const src = readFileSync(`${__dirname}/../src/enrichment/structured-data-check.ts`, "utf8");
    expect(src).toMatch(
      /import \{[^}]*\bguardedFetch\b[^}]*\} from "@takemetothefair\/site-fetch"/
    );
    expect(src).not.toContain('redirect: "follow"');
    expect(src).toContain("await guardedFetch(sourceUrl, {");
  });
});
