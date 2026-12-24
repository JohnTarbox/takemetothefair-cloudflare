/**
 * OPE-1894 — one disposition per source found in an inbound email.
 *
 * The OPE-459 losses were found only by diffing a sent body against its ack
 * by hand. These tests pin the record that replaces that diff: every link is
 * accounted for (including the ones past the cap and the denylisted ones), and
 * the fan-out's per-source outcome is written over `attempted`.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { extractAllUrls, scanAllBodyUrls } from "../src/email-handler.js";
import {
  applySourceOutcomes,
  buildSourceDispositions,
  phaseASourceOutcomes,
  safeParseArray,
  summarizeDispositions,
} from "../src/source-dispositions.js";

// The link-bearing lines of the stored "MV 1" body (inbound_emails 357d00e7…,
// 2026-08-17), verbatim. Nine distinct links, two of them repeated.
const MV1_BODY = `like the weekly *Vineyard Artisans Festivals* at the *Grange Hall* in *West
Tisbury* (Thursdays and Sundays through summer), the Martha's Vineyard
Agricultural Fair in August, and seasonal holiday markets. [1
<https://vineyardartisans.com/>, 2
<https://www.mvvacationrentals.com/vineyard-activities/fairs-and-markets>, 3
<https://www.facebook.com/vineyardartisans/>, 4
<https://www.marthasvisit.com/summer-events>, 5
<https://gomarthasvineyard.com/events-calendar>]
   jewelry, and weaving. [1
   <https://calendar.vineyardgazette.com/event/vineyard-artisans-summer-festival>,
   2 <https://www.facebook.com/vineyardartisans/>]
   campus in *Oak Bluffs*. [1
   <https://calendar.vineyardgazette.com/event/the_14th_annual_featherstone_flea_fine_arts_markets>
   ]
   <https://www.mvvacationrentals.com/vineyard-activities/fairs-and-markets>
   hosted by Vineyard Artisans in October and late November. [1
   <https://vineyardartisans.com/>, 2
   <https://www.marthasvisit.com/summer-events>, 3
   <https://gomarthasvineyard.com/events-calendar>, 4
   <https://www.mvacay.com/p/farmers-artisan-markets-on-marthas>, 5
   <https://www.fiestashows.com/fs/vineyard-fair/>]
`;

const base = {
  isFreeTextIntent: false,
  bodyUsed: true,
  attachmentRefs: [],
  attachmentSkips: [],
  ocrSourceNames: [],
};

function twelveLinks(): string {
  return Array.from({ length: 12 }, (_, i) => `see https://fair${i + 1}.example.org/show`).join(
    "\n"
  );
}

describe("OPE-1894 scanAllBodyUrls", () => {
  it("agrees with extractAllUrls on the first `cap` non-denylisted links", () => {
    for (const body of [MV1_BODY, twelveLinks()]) {
      const scanned = scanAllBodyUrls(body)
        .filter((s) => !s.denylisted)
        .map((s) => s.url);
      expect(scanned.slice(0, 10)).toEqual(extractAllUrls(body, "", 10));
    }
  });

  it("keeps denylisted links, marked, instead of dropping them", () => {
    const body = "https://list-manage.com/track/click?u=1 then https://fair.example.org/";
    const scanned = scanAllBodyUrls(body);
    expect(extractAllUrls(body, "", 10)).toEqual(["https://fair.example.org/"]);
    expect(scanned).toHaveLength(2);
    expect(scanned.find((s) => s.url.includes("list-manage"))?.denylisted).toBe(true);
  });
});

describe("OPE-1894 buildSourceDispositions", () => {
  it("an email with 12 links records 12 URL dispositions; the 2 past the cap are skipped:over-cap", () => {
    const d = buildSourceDispositions({ ...base, scanned: scanAllBodyUrls(twelveLinks()) });
    const urls = d.filter((x) => x.kind === "url");
    expect(urls).toHaveLength(12);
    expect(urls.filter((x) => x.disposition === "attempted")).toHaveLength(10);
    expect(urls.filter((x) => x.disposition === "skipped:over-cap").map((x) => x.ref)).toEqual([
      "https://fair11.example.org/show",
      "https://fair12.example.org/show",
    ]);
    expect(summarizeDispositions(d).urls_skipped_over_cap).toHaveLength(2);
  });

  it('the "MV 1" body records 9 attempted URL dispositions', () => {
    const d = buildSourceDispositions({ ...base, scanned: scanAllBodyUrls(MV1_BODY) });
    const urls = d.filter((x) => x.kind === "url");
    expect(urls).toHaveLength(9);
    expect(urls.every((x) => x.disposition === "attempted")).toBe(true);
    expect(summarizeDispositions(d)).toMatchObject({ urls_found: 9, urls_attempted: 9 });
  });

  it("a denylisted link does not consume a cap slot (mirrors extractAllUrls)", () => {
    const body = ["https://list-manage.com/track/click?u=1", twelveLinks()].join("\n");
    const d = buildSourceDispositions({ ...base, scanned: scanAllBodyUrls(body) });
    const urls = d.filter((x) => x.kind === "url");
    expect(urls).toHaveLength(13);
    expect(urls[0].disposition).toBe("skipped:denylisted");
    expect(urls.filter((x) => x.disposition === "attempted")).toHaveLength(10);
    expect(urls.filter((x) => x.disposition === "skipped:over-cap")).toHaveLength(2);
  });

  it("names AI-answer links and free-text-intent skips", () => {
    const body = "https://share.google/aimode/abc123 and https://fair.example.org/";
    const ai = buildSourceDispositions({ ...base, scanned: scanAllBodyUrls(body) });
    expect(ai.find((x) => x.ref.includes("share.google"))?.disposition).toBe("skipped:ai-answer");
    expect(ai.find((x) => x.ref.includes("fair.example"))?.disposition).toBe("attempted");

    const ft = buildSourceDispositions({
      ...base,
      isFreeTextIntent: true,
      scanned: scanAllBodyUrls("https://fair.example.org/"),
    });
    expect(ft.find((x) => x.kind === "url")?.disposition).toBe("skipped:free-text-intent");
  });

  it("records the body and every attachment, reusing the OPE-467 skip vocabulary", () => {
    const d = buildSourceDispositions({
      ...base,
      bodyUsed: false,
      scanned: [],
      attachmentRefs: [
        { name: "poster.jpg" },
        { name: "blank.png" },
        { name: "p9.jpg", ocrSkipped: true },
      ],
      attachmentSkips: [{ name: "roster.docx", reason: "unsupported-type" }],
      ocrSourceNames: ["poster.jpg"],
    });
    expect(d).toEqual([
      { kind: "body", ref: "body", disposition: "skipped:no-prose" },
      { kind: "attachment", ref: "poster.jpg", disposition: "attempted" },
      { kind: "attachment", ref: "blank.png", disposition: "failed:ocr-empty" },
      { kind: "attachment", ref: "p9.jpg", disposition: "skipped:ocr-skipped:over-count-cap" },
      { kind: "attachment", ref: "roster.docx", disposition: "skipped:unsupported-type" },
    ]);
  });
});

describe("OPE-1894 fan-out outcomes", () => {
  const a = { kind: "url" as const, url: "https://a.example.org/" };
  const b = { kind: "url" as const, url: "https://b.example.org/" };
  const c = { kind: "url" as const, url: "https://c.example.org/" };
  const body = { kind: "body" as const };

  it("maps Phase A results per source: extracted / failed:<why> / no-event", () => {
    const outcomes = phaseASourceOutcomes(
      [a, b, c, body],
      [{ source: a }],
      [{ url: b.url, kind: "extract-failed", reason: "zero-events" }]
    );
    expect(outcomes.map((o) => o.outcome)).toEqual([
      "extracted",
      "failed:extract-failed:zero-events",
      "no-event",
      "no-event",
    ]);
  });

  it("writes outcomes over `attempted` only — a skip stays a skip", () => {
    const initial = buildSourceDispositions({
      ...base,
      cap: 1,
      scanned: scanAllBodyUrls(`${a.url} ${b.url}`),
    });
    const next = applySourceOutcomes(initial, [
      { kind: "url", ref: a.url, outcome: "extracted" },
      { kind: "url", ref: b.url, outcome: "extracted" },
    ]);
    expect(next.find((x) => x.ref === a.url)?.disposition).toBe("extracted");
    expect(next.find((x) => x.ref === b.url)?.disposition).toBe("skipped:over-cap");
    // Input not mutated: the routing-time record stays what routing saw.
    expect(initial.find((x) => x.ref === a.url)?.disposition).toBe("attempted");
  });

  it("appends a source the fan-out ran that the scan never predicted", () => {
    const next = applySourceOutcomes(
      [],
      [{ kind: "attachment", ref: "late.pdf", outcome: "no-event" }]
    );
    expect(next).toEqual([{ kind: "attachment", ref: "late.pdf", disposition: "no-event" }]);
  });

  it("safeParseArray never throws", () => {
    expect(safeParseArray(null)).toEqual([]);
    expect(safeParseArray("{bad")).toEqual([]);
    expect(safeParseArray('{"a":1}')).toEqual([]);
    expect(safeParseArray('[{"name":"x"}]')).toEqual([{ name: "x" }]);
  });
});

// Source-level wiring, the house pattern for workflow routing (see
// fanout-gate-bare-url-ope537). Anchored on step names and call syntax, never
// on bare symbols, which would also match the import line.

const SRC = readFileSync(
  fileURLToPath(new URL("../src/workflows/inbound-email.ts", import.meta.url)),
  "utf8"
);

describe("OPE-1894 workflow wiring", () => {
  it("writes the record before the first routing branch can return", () => {
    const write = SRC.indexOf('"submit/record-source-dispositions"');
    const firstBranch = SRC.indexOf("if (attachmentSources.length > 0) {\n      const sources");
    expect(write).toBeGreaterThan(0);
    expect(firstBranch).toBeGreaterThan(0);
    expect(write).toBeLessThan(firstBranch);
  });

  it("scans the FULL body once, for both the routing pick and the record", () => {
    expect(SRC).toContain("const scannedBodyUrls = scanAllBodyUrls(bodyTextRaw);");
    expect(SRC).toContain("const linkSelection = selectLinks(scannedBodyUrls);");
    expect(SRC).toContain("const bodyUrls = linkSelection.read;");
    expect(SRC).toMatch(/buildSourceDispositions\(\{\n\s+scanned: scannedBodyUrls,/);
  });

  it("both fan-out calls hand the record to the pipeline", () => {
    const calls = SRC.match(/instanceId,\n\s+sourceDispositions\n\s+\);/g) ?? [];
    expect(calls).toHaveLength(2);
  });

  it("records Phase A outcomes after the source loop, before the A.7 crawl", () => {
    const outcomes = SRC.indexOf('"submit/record-source-outcomes"');
    const phaseA = SRC.indexOf("// ── Phase A: extract candidate events from every source.");
    const phaseA7 = SRC.indexOf("// ── Phase A.7 (OPE-837)");
    expect(outcomes).toBeGreaterThan(phaseA);
    expect(outcomes).toBeLessThan(phaseA7);
  });

  it("the dormant B1 branch no longer reads the 500-char preview", () => {
    expect(SRC).not.toContain("extractAllUrls(rowSnapshot.bodyTextExcerpt");
  });
});
