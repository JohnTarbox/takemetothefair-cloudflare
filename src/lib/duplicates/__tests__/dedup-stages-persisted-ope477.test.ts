// @vitest-environment node
/**
 * OPE-477 — `findDuplicate`'s `stagesSkipped` is stored on every event created
 * after a dedup check (`events.dedup_stages_skipped`, drizzle/0464).
 *
 * Before this, the list existed only in memory: once a duplicate slipped
 * through, nothing on the row said whether dedup had actually run its URL /
 * venue / town / name stages or skipped them for want of input. The column
 * answers that per row:
 *
 *   NULL  → no dedup check on record (a writer that does not run one, or a
 *           row created before 0464)
 *   "[]"  → every stage ran
 *   "[…]" → the stages that could not run, sorted
 *
 * The guards below are keyed on the DEDUP CALL, not on the fix: a writer that
 * inserts an event after calling dedup and never mentions the column fails,
 * whichever way it was written.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DEDUP_SKIPPED_STAGES, encodeDedupStagesSkipped } from "@takemetothefair/utils";
import type { SkippedStage } from "@/lib/duplicates/find-duplicate";

const ROOT = resolve(__dirname, "../../../..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === "node_modules" || name === "__tests__") continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

describe("encodeDedupStagesSkipped", () => {
  it("null/undefined → null (no check on record)", () => {
    expect(encodeDedupStagesSkipped(null)).toBeNull();
    expect(encodeDedupStagesSkipped(undefined)).toBeNull();
  });
  it("an empty list → '[]' (every stage ran) — distinct from null", () => {
    expect(encodeDedupStagesSkipped([])).toBe("[]");
  });
  it("sorts, de-duplicates, and drops unknown names", () => {
    expect(
      encodeDedupStagesSkipped([
        "venue_date:venue-unresolved",
        "exact_url:no-source-url",
        "venue_date:venue-unresolved",
        "<script>",
      ])
    ).toBe('["exact_url:no-source-url","venue_date:venue-unresolved"]');
  });
});

describe("the stored names are the ones findDuplicate emits", () => {
  it("SkippedStage and DEDUP_SKIPPED_STAGES are the same set (compile-time)", () => {
    type Stored = (typeof DEDUP_SKIPPED_STAGES)[number];
    // Each direction fails `tsc` if a name is added to one list only.
    const a: Stored[] = [] as SkippedStage[];
    const b: SkippedStage[] = [] as Stored[];
    expect([a, b]).toEqual([[], []]);
  });
  it("…and the same set at runtime, read from the type's source", () => {
    const src = read("src/lib/duplicates/find-duplicate.ts");
    const body = src.match(/export type SkippedStage =([\s\S]*?);/)![1];
    const names = [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    expect(names).toEqual([...DEDUP_SKIPPED_STAGES].sort());
  });
});

describe("every writer that inserts an event after a dedup check stores the stages", () => {
  const files = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "mcp-server/src"))];
  const writers = files.filter((f) => {
    const s = readFileSync(f, "utf8");
    return (
      /insert\((?:schema\.)?events\)/.test(s) &&
      /\b(?:findDuplicate|checkDuplicateViaMainApp|previewRows)\(/.test(s)
    );
  });

  it("finds the writers (the scan is not vacuous)", () => {
    const rel = writers.map((f) => relative(ROOT, f)).sort();
    expect(rel).toEqual(
      expect.arrayContaining(["mcp-server/src/tools/vendor.ts", "src/lib/promoter-import/run.ts"])
    );
  });

  it.each([...new Set(writers)].map((f) => [relative(ROOT, f)]))(
    "%s mentions dedupStagesSkipped",
    (rel) => {
      expect(read(rel)).toMatch(/dedupStagesSkipped/);
    }
  );

  it("the submit route stores what its caller relayed", () => {
    const route = read("src/app/api/suggest-event/submit/route.ts");
    expect(route).toMatch(
      /dedupStagesSkipped:\s*encodeDedupStagesSkipped\(data\.dedupStagesSkipped\)/
    );
    expect(read("src/app/api/suggest-event/submit/schema.ts")).toMatch(/dedupStagesSkipped:/);
  });

  it("each createEvent caller passes the preview's stages", () => {
    for (const rel of [
      "src/lib/promoter-import/run.ts",
      "src/lib/promoter-api/service.ts",
      "src/lib/feed-review/review.ts",
    ]) {
      const s = read(rel);
      const calls = [...s.matchAll(/await createEvent\(([^)]*)\)/g)].map((m) => m[1]);
      expect(calls.length, rel).toBeGreaterThan(0);
      for (const args of calls) expect(args.split(",").length, `${rel}: ${args}`).toBe(4);
      expect(s, rel).toMatch(/stagesSkippedOut:/);
    }
  });
});

describe("relays into the submit route", () => {
  it("every inbound-email / newsletter submit that records dedupWasBlind also relays the stages", () => {
    for (const rel of [
      "mcp-server/src/workflows/inbound-email.ts",
      "mcp-server/src/inbound/newsletter-candidates.ts",
      "mcp-server/src/email-handlers/photo-intake.ts",
    ]) {
      const s = read(rel);
      const blind = (s.match(/dedupWasBlind:/g) ?? []).length;
      const stages = (s.match(/dedupStagesSkipped:/g) ?? []).length;
      expect(blind, rel).toBeGreaterThan(0);
      expect(stages, rel).toBe(blind);
    }
    expect(read("mcp-server/src/email-handlers/submit.ts")).toMatch(/dedupStagesSkipped/);
  });

  it.each([
    ["src/app/suggest-event/page.tsx"],
    ["src/app/vendor/suggest-event/page.tsx"],
    ["src/app/list-your-event/list-event-form.tsx"],
  ])("%s reads stagesSkipped from the check and sends it with the submit", (rel) => {
    const s = read(rel);
    expect(s).toMatch(/\.stagesSkipped\b/);
    const submit = s.slice(s.indexOf('fetch("/api/suggest-event/submit"'));
    expect(submit.slice(0, 1200)).toMatch(/dedupStagesSkipped:/);
  });
});
