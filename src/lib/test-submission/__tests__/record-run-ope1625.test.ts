/**
 * OPE-1625 piece 4 — what a test run records, and the three measures computed
 * from stored rows (tests per channel, 7-day follow-up, common problems).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeTestSubmissionMetrics, type TestRunRow } from "@takemetothefair/utils";
import { dryRunItems, sourceDomainOf, summarizeItems, MAX_NAME_KEYS } from "../record-run";
import type { ItemReport } from "../types";

const item = (title: string, kind: "new" | "match" | "skip", codes: string[] = []): ItemReport =>
  ({
    title,
    external_id: null,
    read: [],
    outcome:
      kind === "skip"
        ? { kind, summary: "", reason: "past_date" }
        : kind === "match"
          ? { kind, summary: "", listing: { url: null, name: null, public: false }, changes: [] }
          : { kind, summary: "" },
    problems: codes.map((code) => ({ code, severity: "warning", field: null, message: "" })),
  }) as ItemReport;

describe("summarizeItems", () => {
  it("counts outcomes and problem codes, and keys names by normalizeName", () => {
    const s = summarizeItems([
      item("38th Annual Harvest Craft Fair 2027", "new", ["am_pm_slip", "past_date"]),
      item("Spring Show", "match", ["am_pm_slip"]),
      item("Old Show", "skip"),
    ]);
    expect(s).toMatchObject({ items: 3, outcomeNew: 1, outcomeMatch: 1, outcomeSkip: 1 });
    expect(s.problemCodes).toEqual({ am_pm_slip: 2, past_date: 1 });
    // Ordinal, "Annual" and the year are stripped, so a real submission of the
    // same fair under next year's name still matches.
    expect(s.nameKeys[0]).toBe("harvest craft fair");
  });

  it(`keeps at most ${MAX_NAME_KEYS} names`, () => {
    const many = Array.from({ length: 50 }, (_, i) => item(`Show number ${i} xyz`, "new"));
    expect(summarizeItems(many).nameKeys.length).toBe(MAX_NAME_KEYS);
  });
});

describe("dryRunItems — only dry-run responses count as tests", () => {
  it("reads the promoter API's { dry_run, report } shape", () => {
    const r = item("A", "new");
    expect(dryRunItems({ dry_run: true, report: r })).toEqual([r]);
    expect(dryRunItems({ dry_run: true, item: r })).toEqual([r]);
    expect(dryRunItems({ dry_run: true, items: [r, { junk: 1 }] })).toEqual([r]);
  });
  it("returns null for a real (live) response, so a publish is never counted", () => {
    expect(dryRunItems({ id: "evt_1", status: "pending" })).toBeNull();
    expect(dryRunItems({ dry_run: false, report: item("A", "new") })).toBeNull();
    expect(dryRunItems(null)).toBeNull();
  });
});

describe("sourceDomainOf", () => {
  it("lowercases and drops www.", () => {
    expect(sourceDomainOf("https://WWW.Example.org/cal.ics")).toBe("example.org");
    expect(sourceDomainOf("not a url")).toBeNull();
  });
});

describe("computeTestSubmissionMetrics", () => {
  const now = new Date("2026-12-31T00:00:00Z");
  const since = new Date("2026-12-01T00:00:00Z");
  const day = 86_400_000;
  const run = (o: Partial<TestRunRow> & { at: number }): TestRunRow => ({
    channel: "preview_form",
    createdAt: new Date(since.getTime() + o.at * day),
    promoterId: null,
    sourceDomain: null,
    problemCodes: "{}",
    nameKeys: "[]",
    items: 1,
    ...o,
  });

  it("counts a follow-up by promoter, by domain, and by name, within 7 days only", () => {
    const runs = [
      run({ channel: "api_dry_run", at: 1, promoterId: "p1" }),
      run({ channel: "check_calendar", at: 2, sourceDomain: "fair.org" }),
      run({ at: 3, nameKeys: JSON.stringify(["harvest craft fair"]) }),
      run({ at: 4, nameKeys: JSON.stringify(["never sent"]) }), // no follow-up
      run({ channel: "api_dry_run", at: 5, promoterId: "p2" }), // follow-up too late
      run({ at: 28, nameKeys: JSON.stringify(["harvest craft fair"]) }), // < 7d old: pending
    ];
    const events = [
      {
        createdAt: new Date(since.getTime() + 3 * day),
        name: "x",
        promoterId: "p1",
        sourceDomain: null,
      },
      {
        createdAt: new Date(since.getTime() + 4 * day),
        name: "y",
        promoterId: null,
        sourceDomain: "www.fair.org",
      },
      {
        createdAt: new Date(since.getTime() + 5 * day),
        name: "Harvest Craft Fair 2027",
        promoterId: null,
        sourceDomain: null,
      },
      {
        createdAt: new Date(since.getTime() + 13 * day),
        name: "z",
        promoterId: "p2",
        sourceDomain: null,
      },
      // Created BEFORE the test: not a follow-up.
      {
        createdAt: new Date(since.getTime() + 0.5 * day),
        name: "never sent",
        promoterId: null,
        sourceDomain: null,
      },
    ];
    const m = computeTestSubmissionMetrics(runs, events, since, now);
    const by = Object.fromEntries(m.channels.map((c) => [c.channel, c]));
    expect(m.total_tests).toBe(6);
    expect(by.api_dry_run).toMatchObject({
      tests: 2,
      follow_up_eligible: 2,
      followed_by_real_submission: 1,
      follow_up_rate: 0.5,
    });
    expect(by.check_calendar).toMatchObject({
      tests: 1,
      followed_by_real_submission: 1,
      follow_up_rate: 1,
    });
    expect(by.preview_form).toMatchObject({
      tests: 3,
      follow_up_eligible: 2,
      followed_by_real_submission: 1,
      follow_up_pending: 1,
    });
  });

  it("ranks the most common problems across runs", () => {
    const m = computeTestSubmissionMetrics(
      [
        run({ at: 1, problemCodes: JSON.stringify({ am_pm_slip: 2, past_date: 1 }) }),
        run({ at: 2, problemCodes: JSON.stringify({ am_pm_slip: 1, missing_required: 3 }) }),
        run({ at: 3, problemCodes: "not json" }),
      ],
      [],
      since,
      now
    );
    expect(m.top_problems).toEqual([
      { code: "am_pm_slip", count: 3 },
      { code: "missing_required", count: 3 },
      { code: "past_date", count: 1 },
    ]);
  });

  it("reports a null rate, not 0, when no test is old enough", () => {
    const m = computeTestSubmissionMetrics([run({ at: 29 })], [], since, now);
    expect(m.channels[0].follow_up_rate).toBeNull();
    expect(m.channels[0].follow_up_pending).toBe(1);
  });
});

describe("every live test channel records its run with the REAL database", () => {
  const ROOT = join(__dirname, "..", "..", "..", "..");
  for (const [file, channel] of [
    ["src/app/api/v1/preview-event/route.ts", "preview_form"],
    ["src/app/api/v1/check-calendar/route.ts", "check_calendar"],
    ["src/lib/promoter-api/handler.ts", "api_dry_run"],
  ] as const) {
    it(`${file} → ${channel}`, () => {
      const src = readFileSync(join(ROOT, file), "utf8");
      // Call syntax, so the import line cannot satisfy it; first arg is the
      // plain `db`, never the readOnlyDb(...) wrapper (which would throw).
      expect(src).toMatch(new RegExp(`recordTestRun\\(db, "${channel}"`));
    });
  }
});
