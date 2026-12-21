/**
 * OPE-1860 — the post-deploy smoke test went red on a healthy deploy (#1963,
 * run 50705584364) because the GitHub runner landed on Amazon AS14618 and the
 * crawler-challenge WAF rule answered 403 + managed_challenge.
 *
 * This drives scripts/post-deploy-smoke.sh against a local server that plays
 * the WAF: 403 + `cf-mitigated: challenge` unless `X-Smoke-Token` matches. It
 * pins three things the ticket's acceptance asks for:
 *   - with the token, a "challenged" runner passes;
 *   - without it, the run still fails, and says it was a WAF challenge;
 *   - a REAL smoke failure (no event links, error UI, 500) still fails.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = join(process.cwd(), "scripts/post-deploy-smoke.sh");
const TOKEN = "test-smoke-token-9f3a";

type Mode = "healthy" | "no-links" | "error-ui" | "server-500";
let mode: Mode = "healthy";
let server: Server;
let base = "";

const EVENTS_OK = '<html><a href="/events/maine-craft-fair">x</a></html>';
const EVENTS_EMPTY = "<html><p>No events</p></html>";
const VENUE_OK = "<html><h1>Abbot Square</h1></html>";
const VENUE_ERR = "<html>Service temporarily unavailable</html>";

beforeAll(async () => {
  server = createServer((req, res) => {
    // The WAF: challenge anything without the right token.
    if (req.headers["x-smoke-token"] !== TOKEN) {
      res.writeHead(403, { "cf-mitigated": "challenge", "cf-ray": "abc123-IAD" });
      res.end("<html>Just a moment...</html>");
      return;
    }
    if (mode === "server-500") {
      res.writeHead(500);
      res.end("boom");
      return;
    }
    if (req.url === "/events") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(mode === "no-links" ? EVENTS_EMPTY : EVENTS_OK);
      return;
    }
    if (req.url === "/venues/abbot-square") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(mode === "error-ui" ? VENUE_ERR : VENUE_OK);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

function run(token: string | undefined): Promise<{ code: number; out: string }> {
  // Plain record: the app augments ProcessEnv with required keys this child must NOT get.
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    SMOKE_BASE_URL: base,
    SMOKE_TMP_DIR: mkdtempSync(join(tmpdir(), "smoke-")),
  };
  if (token !== undefined) env.SMOKE_BYPASS_TOKEN = token;
  return new Promise((resolve) => {
    execFile("bash", [SCRIPT], { env: env as NodeJS.ProcessEnv }, (err, stdout, stderr) => {
      const code = err ? ((err as { code?: number }).code ?? 1) : 0;
      resolve({ code, out: stdout + stderr });
    });
  });
}

describe("OPE-1860 — post-deploy smoke script", () => {
  it("passes a healthy site when the runner carries the bypass token", async () => {
    mode = "healthy";
    const r = await run(TOKEN);
    expect(r.out).toContain("Smoke passed.");
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(TOKEN); // the token is never printed
  });

  it("still fails when challenged without the token, and names the WAF", async () => {
    mode = "healthy";
    const r = await run(undefined);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(
      "FAIL: /events returned HTTP 403; cf-mitigated=challenge; cf-ray=abc123-IAD"
    );
    expect(r.out).toContain("Smoke test blocked by Cloudflare WAF");
    expect(r.out).toContain("SMOKE_BYPASS_TOKEN is empty");
    expect(r.out).not.toContain("Smoke passed.");
  });

  it("fails with a wrong token too (the skip is an exact match)", async () => {
    mode = "healthy";
    const r = await run("not-the-token");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("cf-mitigated=challenge");
  });

  it("a real failure still fails: /events with no event links", async () => {
    mode = "no-links";
    const r = await run(TOKEN);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("FAIL: /events rendered no event links");
  });

  it("a real failure still fails: the venue renders the error UI", async () => {
    mode = "error-ui";
    const r = await run(TOKEN);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("FAIL: /venues/abbot-square rendered the error UI");
  });

  it("a real failure still fails: HTTP 500, reported without a WAF label", async () => {
    mode = "server-500";
    const r = await run(TOKEN);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("FAIL: /events returned HTTP 500; cf-mitigated=none");
    expect(r.out).not.toContain("blocked by Cloudflare WAF");
  });
});

describe("OPE-1860 — deploy.yml wiring", () => {
  const yml = readFileSync(join(process.cwd(), ".github/workflows/deploy.yml"), "utf8");
  const start = yml.indexOf("- name: Post-deploy smoke test");
  const step = yml.slice(start, yml.indexOf("\n  deploy-mcp-server:", start));

  it("runs the script with the token from a GitHub secret, never a literal", () => {
    expect(start).toBeGreaterThan(0);
    expect(step).toContain("SMOKE_BYPASS_TOKEN: ${{ secrets.SMOKE_BYPASS_TOKEN }}");
    expect(step).toContain("run: bash scripts/post-deploy-smoke.sh");
    // The inline curl that the 403 hit is gone, so nothing bypasses the script.
    expect(step).not.toContain("curl ");
  });
});
