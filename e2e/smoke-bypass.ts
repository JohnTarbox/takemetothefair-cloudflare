/**
 * OPE-1883 — the CI Playwright smoke test (`npm run test:smoke`, against the
 * LIVE site) sends the same `X-Smoke-Token` header as deploy.yml's post-deploy
 * smoke script (OPE-1860, scripts/post-deploy-smoke.sh).
 *
 * Why: the zone's crawler-challenge WAF rule (072dbdf1…, SG / MY / Amazon
 * AS14618) answers a GitHub runner that lands on Amazon's network with a 403
 * managed challenge, so a PR that changes nothing on the live site showed a red
 * Smoke Tests check (PR #1972, run 50868350029). Once OPE-1860's rule edit lands,
 * a request carrying the right token skips that rule; until then the secret is
 * unset and none of this does anything.
 *
 * Two rules the helpers below enforce, because the token is a secret:
 *   1. It is used only when the run's base URL IS the production site (https,
 *      apex or www). Local E2E runs against localhost never get it.
 *   2. It is attached only to requests whose URL is on that production host.
 *      Playwright's config-level `extraHTTPHeaders` would add it to EVERY request
 *      the page makes, third-party scripts and fonts included, so the fixture
 *      routes requests and adds the header per request instead.
 *
 * Pure functions only, so src/lib/__tests__/smoke-bypass-ope1883.test.ts can test
 * them without a browser.
 */

export const SMOKE_TOKEN_HEADER = "x-smoke-token";

const PRODUCTION_HOSTS = new Set(["meetmeatthefair.com", "www.meetmeatthefair.com"]);

/** True only for an https URL on the production apex or www host. */
export function isProductionUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && PRODUCTION_HOSTS.has(parsed.hostname) && !parsed.port;
}

/**
 * The token to send, or null. Non-null only when the token is non-empty AND the
 * run's base URL is the production site.
 */
export function smokeBypassToken(
  baseURL: string | undefined | null,
  token: string | undefined | null
): string | null {
  const t = token?.trim();
  if (!t) return null;
  return isProductionUrl(baseURL) ? t : null;
}

/**
 * When a response was blocked by Cloudflare's WAF (it carries `cf-mitigated`),
 * a message that says so, naming the status, `cf-mitigated` and `cf-ray`, the
 * same way scripts/post-deploy-smoke.sh does. Null for any other response.
 */
export function describeWafBlock(
  url: string,
  status: number,
  headers: Record<string, string>
): string | null {
  const mitigated = headers["cf-mitigated"];
  if (!mitigated) return null;
  const ray = headers["cf-ray"] || "none";
  return (
    `Smoke test blocked by Cloudflare WAF: ${url} got HTTP ${status} with ` +
    `cf-mitigated=${mitigated} (cf-ray ${ray}). The site may be fine: the runner was ` +
    `challenged. Check the firewall log for that ray, and that SMOKE_BYPASS_TOKEN ` +
    `matches the WAF rule's skip clause (OPE-1860 / OPE-1883).`
  );
}
