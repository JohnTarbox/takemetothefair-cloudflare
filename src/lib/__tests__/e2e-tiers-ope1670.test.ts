/**
 * OPE-1670 — e2e/tiers.json decides which E2E specs can block a deploy. A spec
 * nobody tiered must fail CI, never silently drop out of it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs script, no type declarations
import { checkTiers } from "../../../scripts/e2e-tiers.mjs";

const E2E = join(__dirname, "../../../e2e");

describe("e2e tiers (OPE-1670)", () => {
  it("every spec on disk is in exactly one tier, and the critical tier is not empty", () => {
    const tiers = JSON.parse(readFileSync(join(E2E, "tiers.json"), "utf8"));
    const specs = readdirSync(E2E).filter((f) => f.endsWith(".spec.ts"));
    expect(specs.length).toBeGreaterThan(10); // positive landmark: the folder was read
    expect(checkTiers(tiers, specs)).toEqual([]);
    expect(tiers.critical.length).toBeGreaterThan(0);
  });

  it("flags an untiered spec, a duplicate, and a listed-but-deleted spec", () => {
    const problems: string[] = checkTiers(
      { critical: ["a.spec.ts", "gone.spec.ts"], extended: ["a.spec.ts"], excluded: [] },
      ["a.spec.ts", "new.spec.ts"]
    );
    expect(problems.join("\n")).toMatch(/a\.spec\.ts is listed in both critical and extended/);
    expect(problems.join("\n")).toMatch(/gone\.spec\.ts is listed in critical but not in e2e/);
    expect(problems.join("\n")).toMatch(/new\.spec\.ts is in no tier/);
  });
});
