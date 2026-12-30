/**
 * OPE-1951 — the self-announcement lane (OPE-1139) must run on EVERY path that
 * resolves a submit@ email to one event, not only the multi-source fan-out.
 *
 * ## The bug this pins
 *
 * OPE-1139 wired `recordSelfAnnouncementBestEffort` beside the three
 * roster-link call sites, all inside the fan-out. The free-text body path
 * (`return await this.submitExtractedEvent(...)`) returned straight past it, so
 * a body-only "visit us at Booth 12" submission created its event and was
 * never checked. Prod 11-01 → 12-29: all 4 free-text emails that resolved an
 * event had 0 lane rows; every fan-out email had >= 1.
 *
 * ## Why source-level
 *
 * Same reason as crawl-citation-callsites-ope840: the recurring defect is a fix
 * wired into some call sites and not others, and a behavioural test exercises
 * one path. The rule pinned here: no caller may RETURN `submitExtractedEvent`'s
 * result directly; it goes through `provenanceAfterSubmit` or the fan-out's
 * own explicit call. Anchored on CALL syntax, with a positive landmark count.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(__dirname, "../src/workflows/inbound-email.ts"), "utf8");

describe("OPE-1951 self-announcement call sites", () => {
  const submitCalls = [...SRC.matchAll(/this\.submitExtractedEvent\(/g)];
  const afterCalls = [...SRC.matchAll(/this\.provenanceAfterSubmit\(/g)];
  const laneCalls = [...SRC.matchAll(/this\.recordSelfAnnouncementBestEffort\(/g)];

  it("landmark: four submitExtractedEvent callers (free-text, fetch-fail body, url-single, fan-out N=1)", () => {
    expect(submitCalls).toHaveLength(4);
  });

  it("no caller returns submitExtractedEvent's result past the lane", () => {
    expect(SRC).not.toMatch(/return await this\.submitExtractedEvent\(/);
  });

  it("the three runSubmitPipeline callers each hand their result to provenanceAfterSubmit", () => {
    expect(afterCalls).toHaveLength(3);
    for (const label of ["submit/free-text", "submit/fetch-fail-body", "submit/url-single"]) {
      expect(SRC).toMatch(
        new RegExp(`this\\.provenanceAfterSubmit\\(\\s*step,\\s*"${label.replace(/\//g, "\\/")}"`)
      );
    }
  });

  it("the lane runs at the three fan-out sites plus the shared helper", () => {
    expect(laneCalls).toHaveLength(4);
  });

  it("OPE-1952: the helper cites the source before the lane, and every site passes one", () => {
    expect(SRC).toMatch(
      /if \(result\.resultingEventId && extracted\.events\.length <= 1\) \{\s*await this\.recordCitationsBestEffort\(\s*step,\s*`\$\{labelPrefix\}\/cite`/
    );
    const sites = [...SRC.matchAll(/this\.provenanceAfterSubmit\([\s\S]*?\n\s*\);/g)];
    expect(sites).toHaveLength(3);
    for (const m of sites)
      expect(m[0]).toMatch(/source: (\{ kind: "(body|url)"|fallbackBodyText)|kind: "body"/);
  });

  it("the helper runs the lane on any resulting event of a single-event draft", () => {
    expect(SRC).toMatch(/cite\.snapshot\s*\);\s*await this\.recordSelfAnnouncementBestEffort\(/);
  });
});
