import { describe, it, expect } from "vitest";
import { isGoogleImageResult, pageBehindLandedUrl } from "./landed-url";

const FB = "https://www.facebook.com/events/31-park-st-gardner-ma/craft-fair/1055975506845276/";
// The shape inbound d2f05162's link (r7B856ux88SvzrIw6) lands on.
const IMGRES = `https://www.google.com/imgres?imgurl=https://lookaside.fbsbx.com/x&imgrefurl=${FB}&docid=F&w=1170`;

describe("pageBehindLandedUrl", () => {
  it("unwraps an image result to the page the image is on", () => {
    expect(pageBehindLandedUrl(IMGRES)).toBe(FB);
    expect(isGoogleImageResult(IMGRES)).toBe(true);
  });

  it("names no page for a Google hop that carries none", () => {
    for (const u of [
      "https://www.google.com/share.google?q=r7B856ux88SvzrIw6",
      "https://www.google.com/sorry/index?continue=x",
      "https://www.google.com/imgres?imgurl=https://x.example/a.jpg",
      "https://www.google.com/imgres?imgrefurl=javascript:alert(1)",
      undefined,
    ]) {
      expect(pageBehindLandedUrl(u)).toBeUndefined();
    }
  });

  it("leaves every other landing alone, lookalike hosts included", () => {
    for (const u of [
      "https://wgme.com/news/local/cumberland-fair",
      "https://sites.google.com/view/craft-fair",
      "https://google.com.example.org/imgres?imgrefurl=https://evil.example/",
    ]) {
      expect(pageBehindLandedUrl(u)).toBe(u);
      expect(isGoogleImageResult(u)).toBe(false);
    }
  });
});
