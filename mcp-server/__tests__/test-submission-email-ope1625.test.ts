/**
 * OPE-1625 piece 3 — the `[TEST]` email route: when it applies, the report's
 * approved words (John, 2026-12-22, comment 8b8e0128 item 3), and that the
 * workflow branches to it before any step that writes for a real submission.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTestReportEmail,
  isSubmitAddress,
  isTestSubmissionSubject,
  stripTestTag,
  takesTestRoute,
  type TestReportItem,
} from "../src/email-handlers/test-submission.js";

describe("when the [TEST] route applies", () => {
  it("needs [TEST] at the very start of the subject", () => {
    expect(isTestSubmissionSubject("[TEST] Harvest Fair")).toBe(true);
    expect(isTestSubmissionSubject("  [test]Harvest Fair")).toBe(true);
    expect(isTestSubmissionSubject("[ Test ] Harvest Fair")).toBe(true);
    expect(isTestSubmissionSubject("Harvest Fair [TEST]")).toBe(false);
    expect(isTestSubmissionSubject("Re: [TEST] Harvest Fair")).toBe(false);
    expect(isTestSubmissionSubject("Testing our fair")).toBe(false);
    expect(isTestSubmissionSubject(null)).toBe(false);
    expect(stripTestTag("[TEST]  Harvest Fair")).toBe("Harvest Fair");
  });

  it("only on mail to submit@", () => {
    expect(isSubmitAddress("submit@meetmeatthefair.com")).toBe(true);
    expect(isSubmitAddress("MMATF <Submit@MeetMeAtTheFair.com>")).toBe(true);
    expect(isSubmitAddress("hello@meetmeatthefair.com, submit@meetmeatthefair.com")).toBe(true);
    expect(isSubmitAddress("support@meetmeatthefair.com")).toBe(false);
    expect(isSubmitAddress("resubmit@meetmeatthefair.com")).toBe(false);
    expect(isSubmitAddress(null)).toBe(false);
  });

  it("never for spam (the solicitation screen lands there), an unsubscribe or a multi parent", () => {
    const base = { subject: "[TEST] Fair", toAddress: "submit@meetmeatthefair.com" };
    for (const intent of ["submit", "new_event", "unclear", "correction", "event_question"])
      expect(takesTestRoute({ ...base, intent })).toBe(true);
    for (const intent of ["spam", "unsubscribe", "multi", "list_subscription"])
      expect(takesTestRoute({ ...base, intent })).toBe(false);
    expect(takesTestRoute({ ...base, intent: "submit", subject: "Fair" })).toBe(false);
  });
});

const read = (label: string, value: string | null, source: string | null) => ({
  label,
  value,
  source,
});

const newItem: TestReportItem = {
  title: "Harvest Craft Fair",
  read: [
    read("Event name", "Harvest Craft Fair", "from your flyer"),
    read("Starts", "2027-06-05 4:30 AM", "from your flyer"),
    read("Admission", null, null),
    read("Event page", "https://example.org/fair", "from the linked page"),
    read("Description", "Crafts & more", "from your email"),
  ],
  outcome: { kind: "new", summary: "New: this would go to our review queue." },
  problems: [{ message: "The hours say 04:30, did you mean 4:30 PM?" }],
};

describe("the report email — John's approved wording, word for word", () => {
  it("one event: subject, opening, outcome, what we read with sources, things to check, footer", () => {
    const m = buildTestReportEmail([newItem], "[TEST] our fair");
    expect(m.subject).toBe('Test result for "Harvest Craft Fair": nothing was published');
    expect(m.text).toBe(
      [
        "Thanks for sending a test. Nothing from it has been published.",
        "",
        "Here's what we'd do if you sent it for real:",
        "New listing",
        "",
        "What we read:",
        "• Event name: Harvest Craft Fair (from your flyer)",
        "• Starts: 2027-06-05 4:30 AM (from your flyer)",
        "• Event page: https://example.org/fair (from your linked page)",
        "• Description: Crafts & more (from your email)",
        "",
        "Things to check:",
        "• The hours say 04:30, did you mean 4:30 PM?",
        "",
        "If it looks right, send the same email to submit@meetmeatthefair.com without [TEST] and we'll review it for listing. Listing is free.",
      ].join("\n")
    );
    // HTML carries the same words, escaped.
    expect(m.html).toContain("Crafts &amp; more (from your email)");
    expect(m.html).toContain("<strong>New listing</strong>");
    expect(m.html).not.toContain("Admission");
  });

  it("a match links the public listing; a skip gives the engine's reason", () => {
    const match: TestReportItem = {
      ...newItem,
      problems: [],
      outcome: {
        kind: "match",
        summary: "",
        listing: { url: "https://meetmeatthefair.com/events/harvest", name: "Harvest" },
      },
    };
    const m = buildTestReportEmail([match], "[TEST] x");
    expect(m.text).toContain(
      "Here's what we'd do if you sent it for real:\nAn update to your listing https://meetmeatthefair.com/events/harvest\n"
    );
    expect(m.text).not.toContain("Things to check:");
    expect(m.html).toContain(
      '<a href="https://meetmeatthefair.com/events/harvest">https://meetmeatthefair.com/events/harvest</a>'
    );

    const skip: TestReportItem = {
      ...newItem,
      outcome: { kind: "skip", reason: "past_date", summary: "Skipped: the date has passed." },
    };
    expect(buildTestReportEmail([skip], "[TEST] x").text).toContain(
      "We'd skip it: the date has passed."
    );
  });

  it("several events: one block each, named; the subject names the email", () => {
    const m = buildTestReportEmail(
      [newItem, { ...newItem, title: "Winter Market" }],
      "[TEST] Our 2027 season"
    );
    expect(m.subject).toBe('Test result for "Our 2027 season": nothing was published');
    expect(m.text.match(/Here's what we'd do if you sent it for real:/g)).toHaveLength(2);
    expect(m.text).toContain("Winter Market\n\nHere's what we'd do");
  });

  it("nothing read: one skip block, still the approved frame", () => {
    const m = buildTestReportEmail([], "[TEST] Our fair");
    expect(m.subject).toBe('Test result for "Our fair": nothing was published');
    expect(m.text).toContain("We'd skip it: no event we can read.");
    expect(m.text).not.toContain("What we read:");
  });

  it("escapes what the sender sent", () => {
    const m = buildTestReportEmail(
      [{ ...newItem, title: "<script>x</script>" }, newItem],
      "[TEST] <b>"
    );
    expect(m.html).not.toContain("<script>");
    expect(m.html).toContain("&lt;script&gt;");
  });
});

describe("the workflow branches to the test route before anything writes", () => {
  const src = readFileSync(join(__dirname, "../src/workflows/inbound-email.ts"), "utf8");
  const at = (needle: string) => {
    const i = src.indexOf(needle);
    expect(i, needle).toBeGreaterThan(-1);
    return i;
  };

  it("detect + branch sit before dispatch, contact capture and outreach linking", () => {
    const branch = at("const t = await this.runTestSubmission(step, messageRowId, sessionId);");
    expect(at('"test-submission/detect",')).toBeLessThan(branch);
    expect(branch).toBeLessThan(at("result = await this.runSubmitPipeline(step, messageRowId"));
    expect(branch).toBeLessThan(at('"promoter-contacts/capture",'));
    expect(branch).toBeLessThan(at('"promoter-outreach/link-reply",'));
    expect(branch).toBeLessThan(at('"mark-done",'));
  });

  it("the test route itself calls no writer of the real pipeline", () => {
    const start = at("private async runTestSubmission(");
    const end = at("private async runSubmitPipeline(");
    const body = src.slice(start, end);
    for (const writer of [
      "submitEvent(",
      "submitCheckDuplicate(",
      "capturePromoterContacts(",
      "openObligationIfOwed(",
      "linkOutreachReplies(",
      ".insert(",
    ])
      expect(body, writer).not.toContain(writer);
    // Positive landmarks: it does read the way the real path reads.
    for (const reader of [
      "submitFetch(",
      "submitExtract(",
      "submitFreeTextExtract(",
      "this.ocrAttachments(",
    ])
      expect(body, reader).toContain(reader);
  });
});
