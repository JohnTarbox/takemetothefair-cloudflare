import { test, expect } from "./fixtures";

/**
 * OPE-1920 — the desktop header did not fit its own contents. From 768 to
 * 1920 px the site name wrapped onto 2–5 lines and spilled out of the 64 px
 * bar, Sign In / Get Started wrapped, and at 768–1040 the page scrolled
 * sideways. Measured against production 2026-12-27.
 *
 * Layout can't be measured in jsdom, so this runs in a real browser at every
 * width the ticket lists.
 */
const WIDTHS = [700, 768, 800, 1000, 1024, 1040, 1200, 1280, 1400, 1500, 1920];

test.describe("Header fits on one line (OPE-1920)", () => {
  for (const width of WIDTHS) {
    test(`at ${width}px: name on one line, no sideways scroll, auth buttons unwrapped`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/about");

      const m = await page.evaluate(() => {
        const name = [...document.querySelectorAll("header a span")].find(
          (s) => s.textContent?.trim() === "Meet Me at the Fair"
        ) as HTMLElement | undefined;
        if (!name) return null;
        const lineHeight = parseFloat(getComputedStyle(name).lineHeight);
        const header = document.querySelector("header") as HTMLElement;
        const auth = [...document.querySelectorAll("header a")]
          .filter((a) => /^(Sign In|Get Started)$/.test(a.textContent?.trim() ?? ""))
          .filter((a) => (a as HTMLElement).offsetParent !== null)
          .map((a) => {
            const r = a.getBoundingClientRect();
            return { height: r.height, right: r.right };
          });
        return {
          nameLines: Math.round(name.getBoundingClientRect().height / lineHeight),
          sidewaysScroll: document.documentElement.scrollWidth - window.innerWidth,
          headerHeight: header.getBoundingClientRect().height,
          auth,
        };
      });

      expect(m, "site name not found in header").not.toBeNull();
      expect(m!.nameLines).toBe(1);
      expect(m!.sidewaysScroll).toBeLessThanOrEqual(0);
      expect(m!.headerHeight).toBeLessThanOrEqual(66);
      for (const a of m!.auth) {
        // One line of button text is ~36 px; a wrapped label was 56 px.
        expect(a.height).toBeLessThan(44);
        expect(a.right).toBeLessThanOrEqual(width);
      }
    });
  }

  test("below 1280px the menu button reaches every link and the free-listing CTA", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1040, height: 800 });
    await page.goto("/about");
    await page.getByRole("button", { name: "Open menu" }).click();
    for (const href of [
      "/events",
      "/venues",
      "/vendors",
      "/promoters",
      "/performers",
      "/blog",
      "/help",
    ]) {
      const visible = await page
        .locator(`header a[href="${href}"]`)
        .evaluateAll((els) => els.some((e) => (e as HTMLElement).offsetParent !== null));
      expect(visible, `${href} reachable from the menu`).toBe(true);
    }
    const cta = await page
      .locator("header a", { hasText: "List your event free" })
      .evaluateAll((els) => els.some((e) => (e as HTMLElement).offsetParent !== null));
    expect(cta).toBe(true);
  });
});
