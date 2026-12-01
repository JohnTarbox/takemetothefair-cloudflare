/**
 * OPE-1731 — a blog post's bulleted list of SENTENCES was read as one inline
 * comma run, and 18 prose fragments became public vendors.
 *
 * The fixture is the real page text (see its `_note`). `prodRoster` is what
 * the parser returned in prod before this fix, so the first test is the
 * regression itself: the same input must now yield nothing.
 */
import { describe, expect, it } from "vitest";
import { extractInlineRoster, isProseFragment, splitRosterRun } from "../inline-roster";
import wakefield from "./fixtures/ope1731-wakefield-winter-artisan-sale.json";
import cheese from "./fixtures/ope837-mainecheesefestival.json";

describe("extractInlineRoster — the OPE-1731 specimen", () => {
  it("the fixture is the page prod parsed (positive landmark: cue + the 18 fragments are in it)", () => {
    expect(wakefield.text).toContain("Winter Artisan Sale will feature:");
    expect(wakefield.prodRoster).toHaveLength(18);
    for (const frag of [
      "glazed for food safety",
      "Lori Del Genis",
      "notecards and mixed media art",
    ]) {
      expect(wakefield.text).toContain(frag);
    }
  });

  it("returns NO names from the Wakefield blog post", () => {
    expect(extractInlineRoster(wakefield.text)).toEqual([]);
  });

  it("still reads all 63 names from the OPE-837 specimen (single-line runs)", () => {
    const all = new Set<string>();
    for (const key of ["artisan_21", "cheesemakers_57", "foodtrucks_61"] as const) {
      for (const n of extractInlineRoster(cheese.pages[key].text)) all.add(n.toLowerCase());
    }
    expect(all.size).toBe(63);
  });

  it("reads a run whose cue sits on its own line", () => {
    expect(
      extractInlineRoster("2026 Vendors:\nAlpha Farm, Beta Bakery, Gamma Goods\n\nFooter")
    ).toEqual(["Alpha Farm", "Beta Bakery", "Gamma Goods"]);
  });

  it("stops a run at the first newline (a bulleted list is not a comma run)", () => {
    const text =
      "Vendors: Alpha Farm, Beta Bakery, Gamma Goods\nDelta Pottery, Epsilon Soap, Zeta Wood";
    expect(extractInlineRoster(text)).toEqual(["Alpha Farm", "Beta Bakery", "Gamma Goods"]);
  });
});

describe("isProseFragment", () => {
  it("rejects every lowercase-led or predicate fragment prod minted", () => {
    const prose = wakefield.prodRoster.filter((n) => !/^[A-Z]/.test(n));
    // Positive landmark: the specimen holds the 11 prose rows the ticket lists.
    expect(prose).toHaveLength(11);
    for (const n of prose) expect(isProseFragment(n)).toBe(true);
  });

  it("rejects predicate phrases even when capitalised", () => {
    expect(isProseFragment("Will have a variety of landscape")).toBe(true);
    expect(isProseFragment("Made with stoneware clay")).toBe(true);
    expect(isProseFragment("Glazed for food safety")).toBe(true);
  });

  it("keeps real names, including ones a naive rule would catch", () => {
    for (const ok of [
      "27 North",
      "Barters Island Bees, Inc",
      "Will's Woodworking",
      "Made in Maine Market",
      "eBay Finds",
      "Lori Del Genis",
      "Maison de Chevre – Artisanal Creamery",
    ]) {
      expect(isProseFragment(ok), ok).toBe(false);
    }
  });

  it("splitRosterRun drops prose parts and keeps the names beside them", () => {
    expect(splitRosterRun("Alpha Farm, made with stoneware clay, Beta Bakery, paintings")).toEqual([
      "Alpha Farm",
      "Beta Bakery",
    ]);
  });
});
