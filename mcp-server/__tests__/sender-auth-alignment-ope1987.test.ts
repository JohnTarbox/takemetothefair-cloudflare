/**
 * OPE-1987 (2027-Q1 audit MAIL1 + MAIL2).
 *
 * MAIL1 — the STORED `inbound_emails.sender_auth` verdict is read downstream as
 * "an aligned DMARC pass" (enrich auto-apply writes public event fields on it),
 * so it must apply the same From-alignment check the gate does.
 *
 * MAIL2 — `trust_status='trusted'` is keyed on a spoofable From, so it counts
 * only with an aligned auth pass. One helper, applied where the tier enters the
 * pipeline (handler + workflow), so every downstream trusted check agrees.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Email } from "postal-mime";
import {
  effectiveSenderTrust,
  parseEmailAuth,
  parseEmailAuthDetail,
  type EmailAuthVerdict,
} from "../src/email-auth.js";
import { extractSenderSignals } from "../src/email-handler.js";

/** SPF, DKIM and DMARC all pass — but DMARC judged header.from=gmail.com. */
const CF_ALL_PASS_GMAIL =
  "mx.cloudflare.net; dkim=pass header.d=gmail.com header.s=20251104; " +
  "dmarc=pass header.from=gmail.com policy.dmarc=none; " +
  "spf=pass (mx.cloudflare.net: domain of user.alder@gmail.com designates 192.0.2.1 as permitted sender) smtp.mailfrom=user.alder@gmail.com";

describe("MAIL1 — the record verdict is alignment-checked against the stored From", () => {
  it("all-pass AND aligned to the From → pass", () => {
    expect(parseEmailAuthDetail(CF_ALL_PASS_GMAIL, "user.alder@gmail.com").verdict).toBe("pass");
  });

  it("all-pass but DMARC judged a DIFFERENT domain than the stored From → partial", () => {
    // The spoof shape: the stored From is a trusted domain, Cloudflare's DMARC
    // pass is for the attacker's own (gmail.com) header.from.
    expect(parseEmailAuthDetail(CF_ALL_PASS_GMAIL, "trusted@ctdeep.example").verdict).toBe(
      "partial"
    );
  });

  it("a missing/empty stored From can never align → partial (fail-closed)", () => {
    expect(parseEmailAuthDetail(CF_ALL_PASS_GMAIL, null).verdict).toBe("partial");
    expect(parseEmailAuthDetail(CF_ALL_PASS_GMAIL, "").verdict).toBe("partial");
  });

  it("dmarc=pass with no header.from is never a record pass", () => {
    expect(
      parseEmailAuthDetail(
        "mx.cloudflare.net; dkim=pass header.d=x.test; dmarc=pass; spf=pass smtp.mailfrom=a@x.test",
        "a@x.test"
      ).verdict
    ).toBe("partial");
  });

  it("a record pass is never stronger than the gate verdict for the same From", () => {
    for (const from of ["user.alder@gmail.com", "a@ctdeep.example", ""]) {
      const rec = parseEmailAuthDetail(CF_ALL_PASS_GMAIL, from).verdict;
      if (rec === "pass") expect(parseEmailAuth(CF_ALL_PASS_GMAIL, from)).toBe("pass");
    }
  });

  it("extractSenderSignals records the ALIGNED verdict when given the stored From", () => {
    const headers = {
      get: (n: string) => (n === "Authentication-Results" ? CF_ALL_PASS_GMAIL : null),
    };
    const parsed = {
      headers: [],
      from: { address: "trusted@ctdeep.example", name: "" },
    } as unknown as Email;
    expect(extractSenderSignals(headers, parsed, "trusted@ctdeep.example").senderAuth).toBe(
      "partial"
    );
    expect(extractSenderSignals(headers, parsed, "user.alder@gmail.com").senderAuth).toBe("pass");
  });
});

describe("MAIL2 — effectiveSenderTrust honours `trusted` only with an auth pass", () => {
  const verdicts: EmailAuthVerdict[] = ["pass", "partial", "fail", "unknown"];

  it.each(verdicts)("trusted + %s", (auth) => {
    expect(effectiveSenderTrust("trusted", auth)).toBe(auth === "pass" ? "trusted" : "unknown");
  });

  it.each(["unknown", "watchlist", "blocked"] as const)(
    "%s passes through unchanged whatever the auth verdict",
    (tier) => {
      for (const auth of verdicts) expect(effectiveSenderTrust(tier, auth)).toBe(tier);
    }
  );
});

describe("MAIL2 wiring — every trusted check sees the effective tier (source-level)", () => {
  const read = (rel: string) =>
    readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), "utf8");
  const handler = read("email-handler.ts");
  const workflow = read("workflows/inbound-email.ts");

  it("the handler derives senderTrust through the helper, before its first use", () => {
    const derive = handler.indexOf(
      "const senderTrust = effectiveSenderTrust(storedSenderTrust, emailAuth);"
    );
    expect(derive).toBeGreaterThan(-1);
    // Landmarks: each downstream trusted check exists, and sits after the derivation.
    for (const use of [
      "const solicitation = decideSolicitationHold({",
      'senderTrust === "trusted" &&\n      isPhotoOnlySubmission(',
      "const instance = await env.INBOUND_EMAIL.create({",
    ]) {
      const at = handler.indexOf(use);
      expect(at, use).toBeGreaterThan(derive);
    }
    // The raw lookup is used ONLY for the mismatch log, never for a decision.
    const rawUses = handler
      .split("\n")
      .filter((l) => /\bstoredSenderTrust\b/.test(l) && !/^\s*(\/\/|\*)/.test(l));
    // declaration, helper arg, mismatch log — and nothing else.
    expect(rawUses).toHaveLength(3);
    expect(rawUses[2]).toContain('storedSenderTrust === "trusted" && emailAuth !== "pass"');
  });

  it("the workflow re-applies the helper to its params before any trusted check", () => {
    const derive = workflow.indexOf("const senderTrust: SenderTrustTier = effectiveSenderTrust(");
    expect(derive).toBeGreaterThan(-1);
    for (const use of [
      'const holdTrust = senderTrust === "trusted" ? "trusted" : "unknown";',
      "const newsletterLane = newsletterLaneOwns(newsletter, senderTrust);",
    ]) {
      const at = workflow.indexOf(use);
      expect(at, use).toBeGreaterThan(derive);
    }
    expect(workflow).not.toMatch(
      /const senderTrust: SenderTrustTier = event\.payload\.senderTrust/
    );
  });
});
