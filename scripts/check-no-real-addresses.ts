/**
 * OPE-1363 — no real person's email address in a tracked file.
 *
 * This repo is PUBLIC. Migration comments, code comments, a wrangler.toml
 * comment and dozens of test fixtures had been copied from real inbound mail
 * and real `users` rows, so real people's addresses at consumer mail
 * providers were published with the source. They were scrubbed to stand-ins;
 * this guard stops the next copy-paste from re-publishing one.
 *
 * Rule: any address at a consumer mail domain (gmail.com, yahoo.com,
 * aol.com, comcast.net and the like — see CONSUMER_DOMAINS) fails the build
 * unless its local part is an obvious fake (ALLOWED_LOCAL) or it is one of
 * John's own addresses (OWNER_ADDRESSES).
 *
 * Writing a fixture: keep the provider domain if the test depends on it
 * (free-mail handling, typo suggestions) and use a fake local part such as
 * `user.alder@gmail.com` or `test.vendor1@yahoo.com`. Otherwise use
 * example.com / example.org / example.net.
 *
 * Business-domain addresses (someone@somefair.org) cannot be judged
 * mechanically — a role address there is often public. Those stay a review
 * concern: never paste a person's address from a real email into a fixture.
 *
 * The output never prints the offending local part: the CI log of a public
 * repo is itself public.
 *
 * OPE-1990 — phone numbers and street addresses in TEST and FIXTURE files
 * (the OPE-1388 class: a real person's contact details pasted from an inbound
 * email into a fixture). Unlike a consumer email, a phone number or street
 * address can't be judged mechanically — fixtures legitimately carry a fair's
 * box-office number or a fairground's address. So this half is a RATCHET:
 *
 *   - obvious fakes always pass (a 555 exchange, 123-4567, one repeated digit;
 *     "123 Main St", any street named Example/Fake/Test/Sample);
 *   - every value present when the ratchet was set is in
 *     scripts/pii-fixture-baseline.json, stored as a truncated SHA-256 so the
 *     file doesn't list them in clear text. This is NOT secrecy: a 10-digit
 *     phone number can be brute-forced from its hash, so never baseline a
 *     value that must stay private — remove it from the fixture instead;
 *   - anything else — a NEW phone number or street address in a test or
 *     fixture file — fails the build.
 *
 * Writing a fixture: use 207-555-0142 or "123 Main St". If the value really is
 * a public business number/address the test depends on (an organizer page
 * saved as a fixture), add it with
 *   npx tsx scripts/check-no-real-addresses.ts --add-baseline
 * and say in the PR why it is public. Never add a person's details.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

/** Consumer / ISP mail domains. Lower-case, exact match on the domain. */
export const CONSUMER_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.ca",
  "yahoo.co.uk",
  "ymail.com",
  "rocketmail.com",
  "hotmail.com",
  "hotmail.co.uk",
  "outlook.com",
  "live.com",
  "live.ca",
  "msn.com",
  "aol.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "comcast.net",
  "verizon.net",
  "att.net",
  "sbcglobal.net",
  "bellsouth.net",
  "charter.net",
  "cox.net",
  "earthlink.net",
  "optonline.net",
  "protonmail.com",
  "proton.me",
  "pm.me",
  "gmx.com",
  "gmx.net",
  "mail.com",
  "email.com",
  "roadrunner.com",
  "rr.com",
  "maine.rr.com",
  "twc.com",
  "myfairpoint.net",
  "fairpoint.net",
  "metrocast.net",
  "tds.net",
  "gwi.net",
  "frontier.com",
  "frontiernet.net",
  "rogers.com",
  "shaw.ca",
  "juno.com",
  "netzero.net",
  "zoho.com",
  "yandex.com",
  "fastmail.com",
]);

/** Local parts that are obviously not a person. */
export const ALLOWED_LOCAL =
  /^(test|user|someone|example|fake|vendor|sender|noreply|no-reply|your)[\w.+-]*$/i;

/** John's own addresses, which appear in config and docs on purpose. */
export const OWNER_ADDRESSES = new Set(["jtarboxme@gmail.com"]);

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

export interface Finding {
  file: string;
  line: number;
  domain: string;
}

export function scanText(file: string, text: string): Finding[] {
  const out: Finding[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(EMAIL)) {
      const addr = m[0];
      const at = addr.lastIndexOf("@");
      const local = addr.slice(0, at);
      const domain = addr.slice(at + 1).toLowerCase();
      if (!CONSUMER_DOMAINS.has(domain)) continue;
      // A plus-tag is the same mailbox, so `owner+tag@…` is still John's own.
      if (OWNER_ADDRESSES.has(addr.toLowerCase().replace(/\+[^@]*@/, "@"))) continue;
      if (ALLOWED_LOCAL.test(local)) continue;
      out.push({ file, line: i + 1, domain });
    }
  }
  return out;
}

/** Test and fixture files — where contact details get pasted from real mail. */
export const CONTACT_SCOPE =
  /(^|\/)(__tests__|e2e|fixtures?)\/|^src\/test\/|^scripts\/seed[^/]*$|\.(test|spec)\.[cm]?[jt]sx?$/;

// Separated forms, with an optional +1 / 1- country prefix: 207-398-7714,
// (207) 398-7714, 207.398.7714, +1-207-398-7714.
const PHONE = /(?<!\d)(?:\+?1[-. ]?)?\(?([2-9]\d{2})\)?[-. ]?(\d{3})[-. ](\d{4})(?![\d-])/g;
// Unseparated runs, only where they are unambiguously a phone: tel: links and
// E.164 (+12073987714). A bare 10-digit run is too often an id or timestamp.
const PHONE_RUN = /(?:tel:|\+)1?[-. ]?([2-9]\d{2})(\d{3})(\d{4})(?!\d)/g;

const STREET_SUFFIX =
  "Street|St|Road|Rd|Avenue|Ave|Lane|Ln|Drive|Dr|Court|Ct|Boulevard|Blvd|Highway|Hwy|Way|Place|Pl|Circle|Cir|Terrace|Ter|Parkway|Pkwy|Turnpike|Tpke";
const ADDRESS = new RegExp(
  `\\b\\d{1,5}(?:-\\d{1,4})? (?:[NSEW]\\.? )?(?:[A-Z][a-zA-Z.']+ ){1,4}(?:${STREET_SUFFIX})\\b`,
  "g"
);

export function isFakePhone(area: string, exchange: string, line: string): boolean {
  if (exchange === "555" || area === "555") return true; // the NANP fiction exchange (555-01xx and the rest)
  const digits = area + exchange + line;
  if (new Set(digits).size <= 2) return true; // 800-000-0000, 222-222-2222
  const sub = exchange + line;
  return sub === "1234567" || sub === "0000000" || sub === "1111111";
}

export function isFakeAddress(addr: string): boolean {
  if (/\b(Example|Fake|Test|Sample|Nowhere|Anytown)\b/i.test(addr)) return true;
  return /^(1|12|123|1234|100) Main (St|Street)$/i.test(addr);
}

export function normalizeContact(kind: "phone" | "address", value: string): string {
  return kind === "phone"
    ? value.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "")
    : value.toLowerCase().replace(/\.$/, "").replace(/\s+/g, " ").trim();
}

/** Truncated SHA-256 — enough to ratchet on, without republishing the value. */
export function contactHash(kind: "phone" | "address", value: string): string {
  return createHash("sha256")
    .update(`${kind}:${normalizeContact(kind, value)}`)
    .digest("hex")
    .slice(0, 16);
}

export interface ContactFinding {
  file: string;
  line: number;
  kind: "phone" | "address";
  hash: string;
}

/** Phone numbers and street addresses in a test/fixture file that aren't fakes or baselined. */
export function scanContacts(
  file: string,
  text: string,
  baseline: ReadonlySet<string>
): ContactFinding[] {
  if (!CONTACT_SCOPE.test(file)) return [];
  const out: ContactFinding[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    // A quoted-printable space (=20) in a saved .eml would otherwise glue a
    // digit onto the front of the number.
    const line = lines[i].replace(/=20/g, " ");
    const phones = new Map<number, RegExpMatchArray>();
    for (const m of line.matchAll(PHONE)) phones.set(m.index!, m);
    for (const m of line.matchAll(PHONE_RUN)) if (!phones.has(m.index!)) phones.set(m.index!, m);
    for (const m of phones.values()) {
      if (isFakePhone(m[1], m[2], m[3])) continue;
      const hash = contactHash("phone", m[0]);
      if (!baseline.has(hash)) out.push({ file, line: i + 1, kind: "phone", hash });
    }
    for (const m of lines[i].matchAll(ADDRESS)) {
      if (isFakeAddress(m[0])) continue;
      const hash = contactHash("address", m[0]);
      if (!baseline.has(hash)) out.push({ file, line: i + 1, kind: "address", hash });
    }
  }
  return out;
}

const BASELINE_PATH = "scripts/pii-fixture-baseline.json";

function main(): void {
  const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
    .split("\0")
    .filter((f) => f && !f.startsWith("node_modules/") && f !== "package-lock.json");
  const findings: Finding[] = [];
  const baselineDoc = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as { hashes: string[] };
  const baseline = new Set(baselineDoc.hashes);
  const contacts: ContactFinding[] = [];
  let scoped = 0;
  for (const file of files) {
    let buf: Buffer;
    try {
      buf = readFileSync(file);
    } catch {
      continue; // deleted in the working tree, a submodule, etc.
    }
    if (buf.includes(0)) continue; // binary
    const text = buf.toString("utf8");
    findings.push(...scanText(file, text));
    if (CONTACT_SCOPE.test(file)) scoped++;
    contacts.push(...scanContacts(file, text, baseline));
  }
  if (process.argv.includes("--add-baseline")) {
    const next = [...new Set([...baselineDoc.hashes, ...contacts.map((c) => c.hash)])].sort();
    writeFileSync(BASELINE_PATH, JSON.stringify({ ...baselineDoc, hashes: next }, null, 2) + "\n");
    console.log(`check-no-real-addresses: baseline ${baselineDoc.hashes.length} → ${next.length}`);
    contacts.length = 0; // now baselined; the email findings below still fail
  }
  if (contacts.length > 0) {
    console.error(
      `check-no-real-addresses: ${contacts.length} phone number(s) / street address(es) in test or fixture files that are neither an obvious fake nor in the baseline.\n` +
        `Use 207-555-0142 or "123 Main St". See the header of scripts/check-no-real-addresses.ts.\n`
    );
    for (const c of contacts) console.error(`  ${c.file}:${c.line}  <redacted ${c.kind}>`);
  }
  if (findings.length === 0 && contacts.length === 0) {
    console.log(
      `check-no-real-addresses: OK (${files.length} tracked files scanned for emails; ` +
        `${scoped} test/fixture files scanned for phones and street addresses, ${baseline.size} baselined values)`
    );
    return;
  }
  if (findings.length === 0) process.exit(1);
  console.error(
    `check-no-real-addresses: ${findings.length} address(es) at a consumer mail domain with a non-fake local part.\n` +
      `This repo is public. Replace each with a stand-in (user.alder@gmail.com, someone@example.com) — see the header of scripts/check-no-real-addresses.ts.\n`
  );
  for (const f of findings) console.error(`  ${f.file}:${f.line}  <redacted>@${f.domain}`);
  process.exit(1);
}

if (process.argv[1] && /check-no-real-addresses\.ts$/.test(process.argv[1])) main();
