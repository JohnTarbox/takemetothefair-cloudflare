/**
 * OPE-1625 piece 3 — the `[TEST]` email route.
 *
 * An email to submit@ whose subject STARTS with `[TEST]` is read exactly the way
 * a real submission is (the same fetch, OCR and extract calls), judged by the
 * main app's dry-run engine (`POST /api/internal/test-submission/email`), and
 * answered with a report to the sender only. It creates no event, no citation,
 * no contact, no obligation: the workflow branches to it before any of those
 * steps run.
 *
 * Chosen over a new test@ address because it needs no DNS or routing change:
 * submit@ already reaches this Worker (the ticket's agent note asks for
 * whichever needs none).
 *
 * The report's words are the ones John approved on 2026-12-22 (OPE-1625,
 * comment `8b8e0128`, item 3), used word for word. Pure, so they are pinned by
 * a test.
 */

/** `[TEST]` at the very start of the subject (leading spaces allowed), any case. */
const TEST_TAG = /^\s*\[\s*test\s*\]/i;

export function isTestSubmissionSubject(subject: string | null | undefined): boolean {
  return TEST_TAG.test(subject ?? "");
}

export function stripTestTag(subject: string | null | undefined): string {
  return (subject ?? "").replace(TEST_TAG, "").trim();
}

/** True when one of the recipients is our submit@ address. */
export function isSubmitAddress(toAddress: string | null | undefined): boolean {
  return /(^|[\s<,;"'])submit@meetmeatthefair\.com\b/i.test(toAddress ?? "");
}

/**
 * Intents a `[TEST]` email still goes through normally. Spam (the solicitation
 * screen lands here too) gets no report, which is acceptance 5; an unsubscribe
 * must still unsubscribe; a multi-intent parent's children carry the real
 * intent; a list subscription is our own mail.
 */
const NOT_A_TEST = new Set(["spam", "unsubscribe", "multi", "list_subscription"]);

export function takesTestRoute(args: {
  intent: string;
  subject: string | null | undefined;
  toAddress: string | null | undefined;
}): boolean {
  return (
    !NOT_A_TEST.has(args.intent) &&
    isTestSubmissionSubject(args.subject) &&
    isSubmitAddress(args.toAddress)
  );
}

/** Reports per sender per rolling 24 hours; past it the test is read but not answered. */
export const TEST_REPORTS_PER_SENDER_PER_DAY = 5;

/** At most this many links in one test email are read (the real path reads up to 10). */
export const MAX_TEST_URLS = 3;

/** The ledger source for a report send; the rate limit counts these. */
export const TEST_REPORT_SOURCE = "reply:test-report";

// ---------------------------------------------------------------- the report

/** The parts of the engine's ItemReport the email uses (src/lib/test-submission/types.ts). */
export interface TestReportItem {
  title: string;
  read: Array<{ label: string; value: string | null; source: string | null }>;
  outcome:
    | { kind: "new"; summary: string }
    | { kind: "match"; summary: string; listing: { url: string | null; name: string | null } }
    | { kind: "skip"; summary: string; reason: string };
  problems: Array<{ message: string }>;
}

/** The engine's source labels, in the approved template's words: "(from your flyer | linked page | email)". */
function sourceWords(source: string | null): string | null {
  if (!source) return null;
  if (source === "from the linked page") return "from your linked page";
  return source;
}

/** "Skipped: the date has passed." → "the date has passed." */
function skipReason(summary: string): string {
  const rest = summary.replace(/^(Skipped|Not accepted as sent):\s*/i, "").trim();
  return rest ? rest.charAt(0).toLowerCase() + rest.slice(1) : "we couldn't read an event.";
}

function outcomeLine(o: TestReportItem["outcome"]): { text: string; url: string | null } {
  if (o.kind === "new") return { text: "New listing", url: null };
  if (o.kind === "match")
    return {
      text: o.listing.url
        ? `An update to your listing ${o.listing.url}`
        : "An update to your listing",
      url: o.listing.url,
    };
  return { text: `We'd skip it: ${skipReason(o.summary)}`, url: null };
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface TestReportEmail {
  subject: string;
  text: string;
  html: string;
}

/**
 * The report email. One block per event read; when nothing could be read, one
 * block saying it would be skipped. `emailSubject` names the test when there is
 * no single event name (none read, or several).
 */
export function buildTestReportEmail(
  items: ReadonlyArray<TestReportItem>,
  emailSubject: string | null | undefined
): TestReportEmail {
  const name =
    items.length === 1 && items[0].title.trim()
      ? items[0].title.trim()
      : stripTestTag(emailSubject) || "your test";
  const subject = `Test result for "${name}": nothing was published`;

  const blocks: Array<{
    title: string | null;
    outcome: { text: string; url: string | null };
    read: string[];
    problems: string[];
  }> =
    items.length === 0
      ? [
          {
            title: null,
            outcome: { text: "We'd skip it: no event we can read.", url: null },
            read: [],
            problems: [],
          },
        ]
      : items.map((it) => ({
          title: items.length > 1 ? it.title.trim() || null : null,
          outcome: outcomeLine(it.outcome),
          read: it.read
            .filter((r) => r.value !== null && r.value.trim() !== "")
            .map((r) => {
              const words = sourceWords(r.source);
              return `${r.label}: ${r.value}${words ? ` (${words})` : ""}`;
            }),
          problems: it.problems.map((p) => p.message).filter((m) => m.trim() !== ""),
        }));

  const footer =
    "If it looks right, send the same email to submit@meetmeatthefair.com without [TEST] and we'll review it for listing. Listing is free.";

  const text: string[] = ["Thanks for sending a test. Nothing from it has been published.", ""];
  const html: string[] = ["<p>Thanks for sending a test. Nothing from it has been published.</p>"];
  for (const b of blocks) {
    if (b.title) {
      text.push(b.title, "");
      html.push(`<h3>${esc(b.title)}</h3>`);
    }
    text.push("Here's what we'd do if you sent it for real:", b.outcome.text, "");
    const outcomeHtml = b.outcome.url
      ? esc(b.outcome.text).replace(
          esc(b.outcome.url),
          `<a href="${esc(b.outcome.url)}">${esc(b.outcome.url)}</a>`
        )
      : esc(b.outcome.text);
    html.push(
      `<p>Here's what we'd do if you sent it for real:<br><strong>${outcomeHtml}</strong></p>`
    );
    if (b.read.length) {
      text.push("What we read:", ...b.read.map((r) => `• ${r}`), "");
      html.push(`<p>What we read:</p><ul>${b.read.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>`);
    }
    if (b.problems.length) {
      text.push("Things to check:", ...b.problems.map((p) => `• ${p}`), "");
      html.push(
        `<p>Things to check:</p><ul>${b.problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>`
      );
    }
  }
  text.push(footer);
  html.push(
    `<p>If it looks right, send the same email to <a href="mailto:submit@meetmeatthefair.com">submit@meetmeatthefair.com</a> without [TEST] and we'll review it for listing. Listing is free.</p>`
  );
  return { subject, text: text.join("\n"), html: html.join("\n") };
}
