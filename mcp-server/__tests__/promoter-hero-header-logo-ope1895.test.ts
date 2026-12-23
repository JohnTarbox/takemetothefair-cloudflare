/**
 * OPE-1895 — a wide site logo served as a Wix og:image must never be a
 * confident hero. Fixture: Ocean State Artisans' real page (og:image + its
 * <header>, verbatim, fetched 2026-12-23). OPE-1687's reproduction: measured at
 * 754×391 the shape rule alone said `hero`, `heroConfident: true`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extractPromoterSignals, pageLogoMediaIds } from "../src/enrichment/promoter-extract.js";
import { classifyPromoterImage, wixMediaId } from "../src/enrichment/promoter-image.js";

const OCEAN_STATE = readFileSync(
  join(__dirname, "fixtures/ope1895-oceanstateartisans.html"),
  "utf8"
);
const OG =
  "https://static.wixstatic.com/media/582a23_7f810427600b45dab2441c4db3af218b~mv2.png/v1/fill/w_754,h_391,al_c/582a23_7f810427600b45dab2441c4db3af218b~mv2.png";
const DIMS = { width: 754, height: 391 };

const classifyFrom = (html: string, url: string, dims = DIMS) => {
  const ex = extractPromoterSignals(html, "https://www.oceanstateartisans.com/");
  return classifyPromoterImage(url, dims, { logoMediaIds: new Set(ex.logoMediaIds ?? []) });
};

describe("OPE-1895 — the page's own logo is never a hero", () => {
  it("baseline (the defect): without the page, the shape rule calls it a confident hero", () => {
    expect(classifyPromoterImage(OG, DIMS)).toMatchObject({
      classification: "hero",
      heroConfident: true,
    });
  });

  it("ACCEPTANCE: Ocean State's og:image is in its <header>, so it is a logo", () => {
    const ex = extractPromoterSignals(OCEAN_STATE, "https://www.oceanstateartisans.com/");
    expect(ex.ogImage).toBe(OG);
    expect(ex.logoMediaIds).toContain("582a23_7f810427600b45dab2441c4db3af218b~mv2.png");
    expect(classifyFrom(OCEAN_STATE, OG)).toMatchObject({
      classification: "logo",
      heroConfident: false,
      width: 754,
      height: 391,
    });
    // Unmeasured as well.
    expect(
      classifyPromoterImage(OG, null, { logoMediaIds: new Set(ex.logoMediaIds) })
    ).toMatchObject({ classification: "logo", heroConfident: false });
  });

  it("a genuine wide banner that is NOT in the header still classifies as a confident hero", () => {
    const banner =
      "https://static.wixstatic.com/media/582a23_bannerbannerbannerbanner0000~mv2.jpg/v1/fill/w_1600,h_600/b.jpg";
    expect(classifyFrom(OCEAN_STATE, banner, { width: 1600, height: 600 })).toMatchObject({
      classification: "hero",
      heroConfident: true,
    });
  });

  it("an image inside <header> counts even with no 'logo' in any attribute", () => {
    // Ocean State is caught twice (its header image's alt is "New Logo_edited…"),
    // so the header rule needs its own case.
    const html = `<header id="SITE_HEADER"><img alt="Ocean State Artisans" src="https://static.wixstatic.com/media/dd_4~mv2.png/v1/fill/w_754,h_391/d.png"></header>`;
    expect(pageLogoMediaIds(html)).toEqual(["dd_4~mv2.png"]);
  });

  it("an <img alt='… logo'> outside any header counts", () => {
    const html = `<main><img alt="Ocean State Artisans Logo" src="https://static.wixstatic.com/media/aa_1~mv2.png/v1/fill/w_800,h_300/a.png"></main>`;
    expect(pageLogoMediaIds(html)).toEqual(["aa_1~mv2.png"]);
  });

  it("a site-logo wrapper element counts (Wix nests the image a few levels in)", () => {
    const html = `<div id="comp-x" data-testid="siteLogo"><a href="/"><wow-image><img src="https://static.wixstatic.com/media/bb_2~mv2.png/v1/fit/w_500,h_200/b.png"></wow-image></a></div>`;
    expect(pageLogoMediaIds(html)).toEqual(["bb_2~mv2.png"]);
  });

  it("images in an ordinary section are not collected", () => {
    const html = `<section><img alt="Fair crowd" src="https://static.wixstatic.com/media/cc_3~mv2.jpg/v1/fill/w_1600,h_600/c.jpg"></section>`;
    expect(pageLogoMediaIds(html)).toEqual([]);
  });

  it("the media id is shared by every transform of one upload, and null off Wix", () => {
    expect(wixMediaId(OG)).toBe("582a23_7f810427600b45dab2441c4db3af218b~mv2.png");
    expect(wixMediaId("https://example.com/media/x.png")).toBeNull();
  });
});
