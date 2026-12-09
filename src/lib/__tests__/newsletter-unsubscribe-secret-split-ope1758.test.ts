/**
 * OPE-1758 — newsletter unsubscribe links move off AUTH_SECRET onto UNSUBSCRIBE_SECRET,
 * so AUTH_SECRET can rotate. Links already delivered (signed under AUTH_SECRET) must keep
 * working until the operator retires AUTH_SECRET from verification (30+ days later).
 */
import { describe, it, expect } from "vitest";
import {
  newsletterUnsubscribeVerifySecrets,
  resolveUnsubscribeSecret,
  signLegacyUnsubscribeToken,
  signUnsubscribeToken,
  verifyUnsubscribeTokenAny,
} from "../email/newsletter-unsubscribe-token";
import { buildUnsubscribeUrl, SEALED_SEGMENT } from "@takemetothefair/utils";

const AUTH = "auth-secret-aaaaaaaaaaaaaaaa";
const UNSUB = "unsub-secret-bbbbbbbbbbbbbbbb";
const UNSUB_OLD = "unsub-secret-old-cccccccccccc";
const EMAIL = "reader@example.com";

async function verifies(
  token: string,
  env: Parameters<typeof newsletterUnsubscribeVerifySecrets>[0]
) {
  return (
    (await verifyUnsubscribeTokenAny(token, newsletterUnsubscribeVerifySecrets(env)))?.email ?? null
  );
}

describe("newsletter unsubscribe secret split (OPE-1758)", () => {
  it("before UNSUBSCRIBE_SECRET is set, nothing changes: signs and verifies under AUTH_SECRET", async () => {
    const env = { AUTH_SECRET: AUTH };
    expect(resolveUnsubscribeSecret(env)).toBe(AUTH);
    const t = await signUnsubscribeToken(EMAIL, resolveUnsubscribeSecret(env)!, "weekend");
    expect(await verifies(t, env)).toBe(EMAIL);
  });

  it("once UNSUBSCRIBE_SECRET is set, new links are signed with it, not AUTH_SECRET", async () => {
    const env = { AUTH_SECRET: AUTH, UNSUBSCRIBE_SECRET: UNSUB };
    const signer = resolveUnsubscribeSecret(env)!;
    expect(signer).not.toBe(AUTH);
    const t = await signUnsubscribeToken(EMAIL, signer, "weekend");
    expect(await verifies(t, env)).toBe(EMAIL);
    // and it does NOT verify under AUTH_SECRET alone
    expect(await verifyUnsubscribeTokenAny(t, [AUTH])).toBeNull();
  });

  it("an old link (sealed or legacy, signed under AUTH_SECRET) still verifies after the switch", async () => {
    const env = { AUTH_SECRET: AUTH, UNSUBSCRIBE_SECRET: UNSUB };
    const sealed = await signUnsubscribeToken(EMAIL, AUTH, "vendor");
    const legacy = await signLegacyUnsubscribeToken(EMAIL, AUTH);
    expect(await verifies(sealed, env)).toBe(EMAIL);
    expect(await verifies(legacy, env)).toBe(EMAIL);
  });

  it("after the retire flag (30+ days), an old AUTH_SECRET link is rejected and a new one still works", async () => {
    const env = {
      AUTH_SECRET: AUTH,
      UNSUBSCRIBE_SECRET: UNSUB,
      UNSUBSCRIBE_RETIRE_AUTH_SECRET: "1",
    };
    const old = await signUnsubscribeToken(EMAIL, AUTH, "vendor");
    const fresh = await signUnsubscribeToken(EMAIL, resolveUnsubscribeSecret(env)!, "vendor");
    expect(await verifies(old, env)).toBeNull();
    expect(await verifies(fresh, env)).toBe(EMAIL);
  });

  it("the retire flag is ignored while UNSUBSCRIBE_SECRET is unset (never leaves no verifier)", () => {
    expect(
      newsletterUnsubscribeVerifySecrets({ AUTH_SECRET: AUTH, UNSUBSCRIBE_RETIRE_AUTH_SECRET: "1" })
    ).toEqual([AUTH]);
  });

  it("a link signed with the previous UNSUBSCRIBE_SECRET verifies during overlap", async () => {
    const before = { UNSUBSCRIBE_SECRET: UNSUB_OLD };
    const t = await signUnsubscribeToken(EMAIL, resolveUnsubscribeSecret(before)!, "weekend");
    const during = { UNSUBSCRIBE_SECRET: UNSUB, UNSUBSCRIBE_SECRET_PREVIOUS: UNSUB_OLD };
    expect(await verifies(t, during)).toBe(EMAIL);
    expect(await verifies(t, { UNSUBSCRIBE_SECRET: UNSUB })).toBeNull();
  });

  it("an empty previous value never becomes a verifier", () => {
    const secrets = newsletterUnsubscribeVerifySecrets({
      UNSUBSCRIBE_SECRET: UNSUB,
      UNSUBSCRIBE_SECRET_PREVIOUS: "",
    });
    expect(secrets).toHaveLength(1);
    expect(secrets.every((s) => s.length > UNSUB.length)).toBe(true); // only the scoped current key
    expect(newsletterUnsubscribeVerifySecrets({})).toEqual([]);
  });

  it("a vendor-email footer link sealed with the same UNSUBSCRIBE_SECRET does not open as a newsletter token", async () => {
    const url = await buildUnsubscribeUrl("https://example.test", UNSUB, EMAIL);
    const sealed = url.split(`/unsubscribe/${SEALED_SEGMENT}/`)[1];
    expect(sealed).toBeTruthy(); // landmark: we really extracted the vendor seal
    expect(await verifies(`v2.${sealed}`, { UNSUBSCRIBE_SECRET: UNSUB })).toBeNull();
  });
});
