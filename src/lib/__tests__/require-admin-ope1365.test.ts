/**
 * OPE-1365 — requireAdmin() behaviour: same rule as the admin layout
 * (an ADMIN session), redirect for everyone else. OPE-1924 retired the
 * read-only Bearer, so a Bearer header no longer admits anyone.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({
  authorization: null as string | null,
  session: null as null | { user: { id: string; role: string } },
}));

vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers(state.authorization ? { authorization: state.authorization } : {}),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
vi.mock("@/lib/auth", () => ({ auth: async () => state.session }));

import { requireAdmin, ADMIN_LOGIN_REDIRECT } from "@/lib/require-admin";

beforeEach(() => {
  state.authorization = null;
  state.session = null;
});

describe("requireAdmin", () => {
  it("redirects a signed-out request to /login", async () => {
    await expect(requireAdmin()).rejects.toThrow(`NEXT_REDIRECT:${ADMIN_LOGIN_REDIRECT}`);
  });

  it("redirects a signed-in non-admin", async () => {
    state.session = { user: { id: "u1", role: "VENDOR" } };
    await expect(requireAdmin()).rejects.toThrow("NEXT_REDIRECT");
  });

  it("returns the session for an ADMIN", async () => {
    state.session = { user: { id: "a1", role: "ADMIN" } };
    await expect(requireAdmin()).resolves.toEqual(state.session);
  });

  it("OPE-1924: a Bearer header without an admin session is redirected", async () => {
    state.authorization = "Bearer good";
    await expect(requireAdmin()).rejects.toThrow("NEXT_REDIRECT");
  });
});
