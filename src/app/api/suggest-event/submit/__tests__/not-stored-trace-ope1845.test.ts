/**
 * OPE-1845 — a submission the route refuses leaves its reason in error_logs.
 * Drives the real handler; only its edges are stubbed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  logError: vi.fn(async (_db: unknown, _entry: Record<string, unknown>) => {}),
  allowed: true,
  turnstile: { success: true } as { success: boolean; errorCodes?: string[] },
  getDb: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({ logError: h.logError }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/api-auth", () => ({ internalKeyMatches: vi.fn(async () => false) }));
vi.mock("@/lib/cloudflare", () => ({
  getCloudflareDb: h.getDb,
  getCloudflareEnv: () => ({}),
}));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: h.allowed, isAuthenticated: false })),
  rateLimitResponse: () => new Response(JSON.stringify({ success: false }), { status: 429 }),
}));
vi.mock("@/lib/turnstile", () => ({
  verifyTurnstileToken: vi.fn(async () => h.turnstile),
  getTurnstileErrorMessage: () => "check failed",
}));

import { POST } from "../route";

const post = (body: unknown) =>
  POST(
    new NextRequest("https://example.com/api/suggest-event/submit", {
      method: "POST",
      body: JSON.stringify(body),
    })
  );
const entry = () => h.logError.mock.calls[0]?.[1];

beforeEach(() => {
  h.logError.mockClear();
  h.allowed = true;
  h.turnstile = { success: true };
  h.getDb.mockReset().mockReturnValue({
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [{ id: "community" }] }) }),
    }),
  });
});

describe("OPE-1845 — every refusal leaves a reason", () => {
  it("invalid body: the field, not its value", async () => {
    const res = await post({ name: "", suggesterEmail: "secret-not-an-email" });
    expect(res.status).toBe(400);
    expect(h.logError).toHaveBeenCalledTimes(1);
    expect(entry()).toMatchObject({
      level: "info",
      source: "api/suggest-event/submit:not-stored",
      context: { reason: "invalid-body", fields: expect.arrayContaining(["name"]) },
    });
    expect(JSON.stringify(entry()!.context)).not.toContain("secret");
  });

  it("turnstile refusal: the error codes", async () => {
    h.turnstile = { success: false, errorCodes: ["timeout-or-duplicate"] };
    const res = await post({ name: "Example Fair" });
    expect(res.status).toBe(400);
    expect(h.logError).toHaveBeenCalledTimes(1);
    expect(entry()).toMatchObject({
      level: "info",
      context: { reason: "turnstile", codes: ["timeout-or-duplicate"] },
    });
  });

  it("an unusable name", async () => {
    const res = await post({ name: "Facebook" });
    expect(res.status).toBe(400);
    expect(h.logError).toHaveBeenCalledTimes(1);
    expect(entry()).toMatchObject({ level: "info", context: { reason: "unusable-name" } });
  });

  it("a throttled request writes nothing, so a flood cannot drive D1 writes", async () => {
    h.allowed = false;
    expect((await post({ name: "Example Fair" })).status).toBe(429);
    expect(h.logError).not.toHaveBeenCalled();
    expect(h.getDb).not.toHaveBeenCalled();
  });

  it("an edition we already hold is logged before the early return", () => {
    const route = readFileSync(
      join(process.cwd(), "src/app/api/suggest-event/submit/route.ts"),
      "utf8"
    );
    const branch = route.indexOf('if (r.reason === "occurrence_exists") {');
    const log = route.indexOf('await logNotStored("occurrence-exists"');
    const ret = route.indexOf('routed: "occurrence_exists"');
    expect(branch).toBeGreaterThan(-1);
    expect(log).toBeGreaterThan(branch);
    expect(ret).toBeGreaterThan(log);
  });
});
