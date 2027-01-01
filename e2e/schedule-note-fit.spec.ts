import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test, expect } from "./fixtures";
import { DailyScheduleDisplay } from "../src/components/events/DailyScheduleDisplay";

/**
 * OPE-1993 — a day note beside the hours ran past the event sidebar's edge at
 * 1024–1100px. An OPE-1898 run date ("Sat, Mar 13 – Mon, Mar 15, 2027:") never
 * wraps and took nearly the whole ~256px card, and the hours/note cell could not
 * shrink below its longest word. Reproduced on production 2027-01-01:
 * new-england-made-spring-show-2027 overflowed the card by 58px at 1024, 53px at
 * 1040 and 33px at 1100.
 *
 * Layout can't be measured in jsdom, and the CI seed has no event days. So the
 * real component is server-rendered here, with the production specimen's shape,
 * and placed inside the event page's own sidebar wrappers on a served page, so
 * the site's compiled CSS decides the layout.
 */
const WIDTHS = [1024, 1040, 1100, 1200, 1280, 1440];

const NOTE = "Trade only: qualified retail buyers";
const day = (id: string, date: string) => ({
  id,
  date,
  openTime: "10:00",
  closeTime: "16:00",
  notes: NOTE,
  closed: false,
  vendorOnly: false,
});

// Three consecutive days with the same hours and note merge into one run row.
// discontinuousDates keeps it off the one-line "Daily:" summary, as the note does.
const scheduleHtml = renderToStaticMarkup(
  createElement(DailyScheduleDisplay, {
    days: [day("a", "2027-03-13"), day("b", "2027-03-14"), day("c", "2027-03-15")] as never,
    discontinuousDates: true,
    className: "mt-2",
  })
);

// Mirrors src/app/events/[slug]/page.tsx: page container → 3-column grid →
// aside → Card → CardContent p-6 → flex row → flex-1 column.
const pageHtml = `
<div class="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-8">
  <div class="grid grid-cols-1 lg:grid-cols-3 gap-8">
    <main class="lg:col-span-2 space-y-6"><p>main</p></main>
    <aside class="space-y-6">
      <div id="card" class="rounded-lg border bg-card">
        <div class="p-6 space-y-4">
          <div class="flex items-start gap-3">
            <div class="flex-1">${scheduleHtml}</div>
          </div>
        </div>
      </div>
    </aside>
  </div>
</div>`;

test.describe("Event sidebar day notes stay inside the card (OPE-1993)", () => {
  for (const width of WIDTHS) {
    test(`at ${width}px a merged-run row with a note fits the sidebar card`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/about");
      await page.evaluate((html) => {
        document.body.innerHTML = html;
      }, pageHtml);

      const m = await page.evaluate(() => {
        // The CardContent box, inside its p-6 padding: text in the padding has
        // already left the card's content area.
        const body = document.getElementById("card")!.firstElementChild as HTMLElement;
        const edge =
          body.getBoundingClientRect().right - parseFloat(getComputedStyle(body).paddingRight);
        const rows = [...document.querySelectorAll("#card .space-y-1 > div")];
        const cells = rows.flatMap((r) => [...r.querySelectorAll("span")]);
        const worst = Math.max(0, ...cells.map((c) => c.getBoundingClientRect().right - edge));
        return {
          rows: rows.length,
          text: rows.map((r) => r.textContent).join(" | "),
          overflowPx: Math.round(worst),
        };
      });

      // Positive landmark: the merged row with its note actually rendered, so a
      // clean result is a measurement and not an empty selector.
      expect(m.rows).toBe(1);
      expect(m.text).toContain("Mar 13 – Mon, Mar 15, 2027");
      expect(m.text).toContain(NOTE);
      expect(m.overflowPx).toBeLessThanOrEqual(0);
    });
  }
});
