/**
 * OPE-1990 — the phone / street-address ratchet for test and fixture files.
 * Values are assembled at runtime so this file's own text isn't a finding.
 * Every number and address here is invented.
 */
import { describe, expect, it } from "vitest";
import { contactHash, scanContacts, CONTACT_SCOPE } from "../../../scripts/check-no-real-addresses";

const phone = (a: string, b: string, c: string) => `${a}-${b}-${c}`;
const street = (n: string, name: string, sfx: string) => `${n} ${name} ${sfx}`;
const FIX = "src/lib/__tests__/fixtures/x.json";
const none = new Set<string>();

describe("OPE-1990 contact ratchet", () => {
  it("flags a new phone number and a new street address in a fixture", () => {
    const text = `call ${phone("207", "398", "7714")} at ${street("48", "Birchwood", "Road")}`;
    const f = scanContacts(FIX, text, none);
    expect(f.map((x) => x.kind).sort()).toEqual(["address", "phone"]);
    expect(f[0].line).toBe(1);
  });

  it("recognises the parenthesised and dotted phone forms", () => {
    expect(scanContacts(FIX, `(207) ${"398"}-7714`, none)).toHaveLength(1);
    expect(scanContacts(FIX, ["207", "398", "7714"].join("."), none)).toHaveLength(1);
  });

  it("recognises country-code, tel: and E.164 forms, and a quoted-printable space", () => {
    const d = ["207", "398", "7714"];
    for (const t of [
      `+1-${d.join("-")}`,
      `1-${d.join("-")}`,
      `+1${d.join("")}`,
      `tel:${d.join("")}`,
      `href="tel:+1${d.join("")}"`,
      `tel:+1${d[0]}-${d[1]}-${d[2]}`,
      `Call=20${d.join("-")}`,
    ]) {
      expect(scanContacts(FIX, t, none), t).toHaveLength(1);
    }
  });

  it("still reads a number straight after '=' in a 20x area code (QP decoding must not eat it)", () => {
    const n = ["207", "398", "7714"].join("-");
    for (const t of [`?phone=${n}`, `x=${n}`, `data-phone=${n}`]) {
      expect(scanContacts(FIX, t, none), t).toHaveLength(1);
    }
  });

  it("a +1 prefix is the same number for the baseline", () => {
    const base = new Set([contactHash("phone", ["207", "398", "7714"].join("-"))]);
    expect(scanContacts(FIX, `+1 ${["207", "398", "7714"].join("-")}`, base)).toEqual([]);
    expect(scanContacts(FIX, `tel:+1${["207", "398", "7714"].join("")}`, base)).toEqual([]);
  });

  it("does not read a bare 10-digit run as a phone", () => {
    expect(scanContacts(FIX, `id ${["207", "398", "7714"].join("")}`, none)).toEqual([]);
  });

  it("passes the fake forms", () => {
    for (const t of [
      phone("207", "555", "0142"),
      phone("800", "000", "0000"),
      `(555) ${"987"}-6543`,
      phone("603", "123", "4567"),
      street("123", "Main", "St"),
      street("1", "Main", "Street"),
      street("12", "Example", "Lane"),
      street("40", "Fake", "Road"),
    ]) {
      expect(scanContacts(FIX, t, none), t).toEqual([]);
    }
  });

  it("passes a baselined value in any spelling of it, and nothing else", () => {
    const base = new Set([contactHash("phone", phone("207", "398", "7714"))]);
    expect(scanContacts(FIX, `(207) ${"398"}.7714`, base)).toEqual([]);
    expect(scanContacts(FIX, phone("207", "398", "7715"), base)).toHaveLength(1);
  });

  it("does not read numbers that aren't phone-shaped", () => {
    for (const t of ["2026-10-15", "id 1700000000", "v1.2.3", "12345-6789", "ZIP 04101"]) {
      expect(scanContacts(FIX, t, none), t).toEqual([]);
    }
  });

  it("only scans test and fixture files", () => {
    const t = phone("207", "398", "7714");
    expect(scanContacts("src/lib/contact.ts", t, none)).toEqual([]);
    for (const f of [
      FIX,
      "e2e/a.spec.ts",
      "src/x.test.tsx",
      "mcp-server/__tests__/y.ts",
      "src/test/mocks/db.ts",
      "scripts/seed.ts",
    ]) {
      expect(CONTACT_SCOPE.test(f), f).toBe(true);
    }
  });
});
