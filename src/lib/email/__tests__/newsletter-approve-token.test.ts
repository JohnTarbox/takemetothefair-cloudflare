import { describe, expect, it } from "vitest";
import {
  APPROVE_TOKEN_TTL_MS,
  approveVerifySecrets,
  resolveApproveSecret,
  signApproveToken,
  verifyApproveToken,
  verifyApproveTokenAny,
} from "../newsletter-approve-token";
import { signUnsubscribeToken } from "../newsletter-unsubscribe-token";

const SECRET = "test-secret-abc123";
const NOW = new Date("2026-07-21T00:00:00.000Z");

describe("newsletter approve token", () => {
  it("round-trips a slug and returns its claims", async () => {
    const token = await signApproveToken("weekend-fair-digest-2026-07-25", SECRET, NOW);
    const claims = await verifyApproveToken(token, SECRET, NOW);
    expect(claims?.slug).toBe("weekend-fair-digest-2026-07-25");
    expect(claims?.exp).toBe(NOW.getTime() + APPROVE_TOKEN_TTL_MS);
  });

  it("rejects a tampered payload", async () => {
    const token = await signApproveToken("issue-a", SECRET, NOW);
    const [payload, sig] = token.split(".");
    // Swap in a different slug's payload while keeping the original signature.
    const other = await signApproveToken("issue-b", SECRET, NOW);
    const forged = `${other.split(".")[0]}.${sig}`;
    expect(forged).not.toBe(token);
    expect(await verifyApproveToken(forged, SECRET, NOW)).toBeNull();
    expect(payload).toBeTruthy();
  });

  it("rejects a token signed with a different secret", async () => {
    const token = await signApproveToken("issue-a", SECRET, NOW);
    expect(await verifyApproveToken(token, "other-secret", NOW)).toBeNull();
  });

  it("rejects an expired token", async () => {
    const token = await signApproveToken("issue-a", SECRET, NOW);
    const afterExpiry = new Date(NOW.getTime() + APPROVE_TOKEN_TTL_MS + 1);
    expect(await verifyApproveToken(token, SECRET, afterExpiry)).toBeNull();
  });

  it("accepts a token right up to the expiry boundary", async () => {
    const token = await signApproveToken("issue-a", SECRET, NOW);
    const justBefore = new Date(NOW.getTime() + APPROVE_TOKEN_TTL_MS - 1);
    expect((await verifyApproveToken(token, SECRET, justBefore))?.slug).toBe("issue-a");
  });

  it("rejects malformed tokens without throwing", async () => {
    for (const bad of ["", "no-dot", ".", "a.", ".b", "not.base64.here"]) {
      expect(await verifyApproveToken(bad, SECRET, NOW)).toBeNull();
    }
  });

  it("does NOT accept an unsubscribe token (domain separation)", async () => {
    // Both schemes may share AUTH_SECRET; an unsubscribe token must never verify
    // as an approve token even under the same key.
    const unsub = await signUnsubscribeToken("someone@example.com", SECRET);
    expect(await verifyApproveToken(unsub, SECRET, NOW)).toBeNull();
  });

  it("resolveApproveSecret prefers the dedicated secret, then AUTH_SECRET", () => {
    expect(resolveApproveSecret({ NEWSLETTER_APPROVE_SECRET: "a", AUTH_SECRET: "b" })).toBe("a");
    expect(resolveApproveSecret({ AUTH_SECRET: "b" })).toBe("b");
    expect(resolveApproveSecret({ NEXTAUTH_SECRET: "c" })).toBe("c");
    expect(resolveApproveSecret({})).toBeUndefined();
  });
});

describe("approve links survive a key rotation (OPE-1758 leftover)", () => {
  it("a link signed with the old AUTH_SECRET still opens once that key moves to AUTH_SECRET_1", async () => {
    const before = { AUTH_SECRET: "old-key" };
    const token = await signApproveToken("issue-a", resolveApproveSecret(before)!, NOW);
    const during = { AUTH_SECRET: "new-key", AUTH_SECRET_1: "old-key" };
    expect((await verifyApproveTokenAny(token, approveVerifySecrets(during), NOW))?.slug).toBe(
      "issue-a"
    );
    // A key that signed nothing still opens nothing.
    expect(
      await verifyApproveTokenAny(token, approveVerifySecrets({ AUTH_SECRET: "x" }), NOW)
    ).toBeNull();
  });

  it("a dedicated NEWSLETTER_APPROVE_SECRET signs, and its _PREVIOUS still verifies", async () => {
    const token = await signApproveToken("issue-b", "approve-old", NOW);
    const env = {
      NEWSLETTER_APPROVE_SECRET: "approve-new",
      NEWSLETTER_APPROVE_SECRET_PREVIOUS: "approve-old",
      AUTH_SECRET: "auth",
    };
    expect(resolveApproveSecret(env)).toBe("approve-new");
    expect((await verifyApproveTokenAny(token, approveVerifySecrets(env), NOW))?.slug).toBe(
      "issue-b"
    );
  });

  it("lists present keys newest first, without blanks or repeats; an expired link stays expired", async () => {
    expect(
      approveVerifySecrets({
        NEWSLETTER_APPROVE_SECRET: "a",
        AUTH_SECRET: "a",
        AUTH_SECRET_1: "",
        NEXTAUTH_SECRET: "c",
      })
    ).toEqual(["a", "c"]);
    const token = await signApproveToken("issue-c", "k", NOW);
    const later = new Date(NOW.getTime() + APPROVE_TOKEN_TTL_MS + 1);
    expect(await verifyApproveTokenAny(token, ["other", "k"], later)).toBeNull();
  });
});
