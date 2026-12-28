/**
 * OPE-1924 — the Claude read-only Bearer token is retired (its secret was
 * removed from meetmeatthefair-app on 2026-12-27, OPE-1091). No Bearer header
 * authorizes anything any more, on any method — even if a value named
 * CLAUDE_READONLY_TOKEN were ever set on the Worker again.
 *
 * The mocking strategy mirrors api-token-auth.test.ts: a controlled env, and no
 * session, so the header is the only thing that could decide.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const envState: Record<string, string | undefined> = {};

vi.mock("@/lib/cloudflare", () => ({
  getCloudflareDb: vi.fn(),
  getCloudflareEnv: () => envState,
}));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => null),
}));

import * as apiAuth from "../api-auth";
import { isAuthorized, getAuthorizedSession, getRequestIdentity } from "../api-auth";

const TOKEN = "test-token-32-chars-long-enough-for";

beforeEach(() => {
  for (const k of Object.keys(envState)) delete envState[k];
  // Worst case: a stale secret with the old name is still bound.
  envState.CLAUDE_READONLY_TOKEN = TOKEN;
});

function reqWith(method: string, headers: Record<string, string>): Request {
  return new Request("https://example.com/api/admin/analytics", { method, headers });
}

describe("OPE-1924: a Bearer header never authorizes", () => {
  it("the bearer helpers are gone from the module", () => {
    expect("bearerTokenMatches" in apiAuth).toBe(false);
    expect("CLAUDE_READONLY_IDENTITY" in apiAuth).toBe(false);
  });

  for (const method of ["GET", "HEAD", "OPTIONS", "POST", "DELETE"]) {
    it(`isAuthorized refuses the old token on ${method}`, async () => {
      expect(await isAuthorized(reqWith(method, { authorization: `Bearer ${TOKEN}` }))).toBe(false);
    });
  }

  it("isAuthorized refuses a made-up Bearer", async () => {
    expect(await isAuthorized(reqWith("GET", { authorization: "Bearer made-up" }))).toBe(false);
  });

  it("getAuthorizedSession refuses the old token", async () => {
    const r = reqWith("GET", { authorization: `Bearer ${TOKEN}` });
    expect(await getAuthorizedSession(r)).toEqual({ authorized: false });
  });

  it("getRequestIdentity is null for a Bearer and for no auth", async () => {
    expect(
      await getRequestIdentity(reqWith("GET", { authorization: `Bearer ${TOKEN}` }))
    ).toBeNull();
    expect(await getRequestIdentity(reqWith("GET", {}))).toBeNull();
  });

  it("the internal key still authorizes (positive landmark)", async () => {
    envState.INTERNAL_API_KEY = "internal-key-for-test-0123456789";
    const r = reqWith("GET", { "x-internal-key": "internal-key-for-test-0123456789" });
    expect(await isAuthorized(r)).toBe(true);
  });
});
