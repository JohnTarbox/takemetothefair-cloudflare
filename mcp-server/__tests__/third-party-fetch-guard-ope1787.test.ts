/**
 * OPE-1787 — three more MCP Worker fetches of third-party URLs go through the
 * OPE-1370 guard: org-domain discovery (redirect probe + site-page read), the
 * submit@ secondary crawl's robots.txt read, and the syndication callback POST.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { probeRedirect, type FetchLike } from "../src/inbound/org-domain-discovery.js";

const src = (f: string) => readFileSync(`${__dirname}/../src/${f}`, "utf8");

afterEach(() => vi.unstubAllGlobals());

describe("org-domain discovery — redirect probe", () => {
  it("a redirect to an internal host is refused before that hop is requested", async () => {
    const fetched: string[] = [];
    const impl: FetchLike = async (url) => {
      fetched.push(url);
      if (url === "https://ohtm.org/")
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/" },
        });
      return new Response("internal", { status: 200 });
    };
    const p = await probeRedirect("ohtm.org", impl);
    expect(p.error).toMatch(/Blocked internal host/);
    expect(fetched).toEqual(["https://ohtm.org/"]);
  });

  it("landmark: a public-to-public redirect is still recorded hop by hop", async () => {
    const impl: FetchLike = async (url) =>
      url === "https://ohtm.org/"
        ? new Response(null, { status: 302, headers: { location: "https://owlshead.org/" } })
        : new Response("ok", { status: 200 });
    const p = await probeRedirect("ohtm.org", impl);
    expect(p.error).toBeNull();
    expect(p.chain).toEqual(["https://ohtm.org/", "https://owlshead.org/"]);
    expect(p.finalDomain).toBe("owlshead.org");
  });
});

describe("source landmarks — each site uses the guard, not a raw fetch", () => {
  it("org-domain-discovery: page read via guardedFetch with a prefix read; probe asserts every hop", () => {
    const s = src("inbound/org-domain-discovery.ts");
    expect(s).toMatch(/import \{[^}]*\bguardedFetch\b[^}]*\} from "@takemetothefair\/site-fetch"/);
    expect(s).toContain("assertFetchableUrl(new URL(url));");
    expect(s).toContain("await res.textPrefix(PAGE_READ_MAX_BYTES)");
    expect(s).not.toMatch(/await res\.text\(\)/);
  });

  it("inbound-email: robots.txt read via guardedFetch", () => {
    const s = src("workflows/inbound-email.ts");
    const i = s.indexOf("fetchRobots: async (robotsUrl: string) => {");
    expect(i).toBeGreaterThan(0);
    const body = s.slice(i, i + 900);
    expect(body).toContain("await guardedFetch(robotsUrl, {");
    expect(body).toContain("res.textPrefix(ROBOTS_MAX_BYTES)");
    expect(body).not.toMatch(/await fetch\(robotsUrl/);
  });

  it("syndication dispatch: callback POST via guardedFetch", () => {
    const s = src("syndication/dispatch.ts");
    expect(s).toContain("await guardedFetch(sub.callbackUrl, {");
    expect(s).not.toMatch(/await fetch\(sub\.callbackUrl/);
  });
});
