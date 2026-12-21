/**
 * OPE-1883 — CI's Playwright smoke test sends OPE-1860's X-Smoke-Token, but
 * only to the production host, and names a WAF challenge when it gets one.
 *
 * The helpers are pure (e2e/smoke-bypass.ts). The wiring (ci.yml passes the
 * secret, the fixture uses the helpers, the config does NOT use a blanket
 * extraHTTPHeaders) is pinned at source level, because a browser run against
 * the real WAF is the thing this ticket cannot do until OPE-1860 lands.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SMOKE_TOKEN_HEADER,
  describeWafBlock,
  isProductionUrl,
  smokeBypassToken,
} from "../../../e2e/smoke-bypass";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

describe("isProductionUrl", () => {
  it.each([
    "https://meetmeatthefair.com",
    "https://meetmeatthefair.com/events",
    "https://www.meetmeatthefair.com/sitemap.xml",
  ])("accepts %s", (u) => expect(isProductionUrl(u)).toBe(true));

  it.each([
    "http://localhost:3000",
    "http://meetmeatthefair.com/events", // not https
    "https://meetmeatthefair.com:8443/", // explicit port
    "https://cdn.meetmeatthefair.com/x.jpg", // another host on the zone
    "https://mcp.meetmeatthefair.com/version",
    "https://meetmeatthefair.com.evil.example/",
    "https://www.googletagmanager.com/gtag/js",
    "not a url",
    "",
    undefined,
    null,
  ])("rejects %s", (u) => expect(isProductionUrl(u as string)).toBe(false));
});

describe("smokeBypassToken", () => {
  it("returns the token for a production base URL", () => {
    expect(smokeBypassToken("https://meetmeatthefair.com", "tok")).toBe("tok");
  });
  it("is null for a localhost run even when the token is set", () => {
    expect(smokeBypassToken("http://localhost:3000", "tok")).toBeNull();
  });
  it("is null when no base URL is configured (local default)", () => {
    expect(smokeBypassToken(undefined, "tok")).toBeNull();
  });
  it.each(["", "   ", undefined, null])("is null for an unset token (%s)", (t) => {
    expect(smokeBypassToken("https://meetmeatthefair.com", t as string)).toBeNull();
  });
});

describe("describeWafBlock", () => {
  it("names the WAF, status, cf-mitigated and cf-ray on a challenge", () => {
    const msg = describeWafBlock("https://meetmeatthefair.com/events", 403, {
      "cf-mitigated": "challenge",
      "cf-ray": "abc123-IAD",
    });
    expect(msg).toContain("blocked by Cloudflare WAF");
    expect(msg).toContain("HTTP 403");
    expect(msg).toContain("cf-mitigated=challenge");
    expect(msg).toContain("abc123-IAD");
    expect(msg).toContain("SMOKE_BYPASS_TOKEN");
  });
  it("is null for an ordinary 403 or 500 with no cf-mitigated", () => {
    expect(describeWafBlock("u", 403, {})).toBeNull();
    expect(describeWafBlock("u", 500, { "cf-ray": "x" })).toBeNull();
  });
  it("is null for a 200", () => {
    expect(describeWafBlock("u", 200, { "cf-ray": "x" })).toBeNull();
  });
});

describe("wiring", () => {
  it("ci.yml passes the OPE-1860 secret to the Run smoke tests step", () => {
    const ci = read(".github/workflows/ci.yml");
    const step = ci.slice(ci.indexOf("- name: Run smoke tests"));
    const block = step.slice(0, step.indexOf("- name:", 10));
    expect(block).toContain("SMOKE_BYPASS_TOKEN: ${{ secrets.SMOKE_BYPASS_TOKEN }}");
    expect(block).toContain("run: npm run test:smoke");
  });

  it("the config does not send headers to every host", () => {
    expect(read("playwright.config.ts")).not.toContain("extraHTTPHeaders");
  });

  it("the fixture gates the header on smokeBypassToken and isProductionUrl", () => {
    const src = read("e2e/fixtures.ts");
    expect(src).toContain("smokeBypassToken(baseURL, SMOKE_BYPASS_TOKEN)");
    expect(src).toContain("if (!isProductionUrl(req.url())) return route.continue();");
    expect(src).toContain("failOnWafBlock(res.url(), res.status(), res.headers())");
    expect(SMOKE_TOKEN_HEADER).toBe("x-smoke-token");
  });
});
