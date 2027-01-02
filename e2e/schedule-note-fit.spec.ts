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

type Day = { date: string; open: string | null; close: string | null; note: string };
const days = (rows: Day[]) =>
  rows.map((r, i) => ({
    id: String(i),
    date: r.date,
    openTime: r.open,
    closeTime: r.close,
    notes: r.note,
    closed: false,
    vendorOnly: false,
  }));

// Production rows (D1, 2027-01-01) from every page the OPE-1993 sweep found
// overflowing at 1024/1040/1100. `rows` and `mustShow` are the positive
// landmarks: a clean result has to be a measurement of the right markup.
const TRADE = "Trade only: qualified retail buyers";
const VIP = "VIP early access from 10 AM";
const OPENING = "Opening day. Daily hours for 2027 have not been published by the Festival yet.";
// 69 characters with no space: far past the ~38 that fills the card at text-sm.
const LONG_URL = "https://www.example.org/events/spring-craft-fair-2027/tickets-and-info";
// The per-day list (OPE-1993/2029) and the OPE-1063 single-day line.
const LIST_ROW = "#card .space-y-1 > div";
const SINGLE_DAY_ROW = "#card .flex-1 > div > p";
const SPECIMENS: {
  name: string;
  days: ReturnType<typeof days>;
  rowSelector?: string;
  rows: number;
  mustShow: string[];
}[] = [
  {
    name: "a three-day run with one note (new-england-made-spring-show-2027)",
    days: days([
      { date: "2027-03-13", open: "10:00", close: "16:00", note: TRADE },
      { date: "2027-03-14", open: "10:00", close: "16:00", note: TRADE },
      { date: "2027-03-15", open: "10:00", close: "16:00", note: TRADE },
    ]),
    rows: 1,
    mustShow: ["Mar 13 – Mon, Mar 15, 2027", TRADE],
  },
  {
    name: "a two-day run with one note (portland-world-oddities-expo-2027)",
    days: days([
      { date: "2027-03-20", open: "11:00", close: "19:00", note: VIP },
      { date: "2027-03-21", open: "11:00", close: "19:00", note: VIP },
    ]),
    rows: 1,
    mustShow: ["Mar 20 – Sun, Mar 21, 2027", VIP],
  },
  {
    name: "unknown hours with a note on every day (maine-lobster-festival-2027)",
    days: days([
      { date: "2027-08-04", open: null, close: null, note: OPENING },
      { date: "2027-08-05", open: null, close: null, note: "Full festival day." },
      { date: "2027-08-06", open: null, close: null, note: "Full festival day." },
      {
        date: "2027-08-07",
        open: null,
        close: null,
        note: "Full festival day — the Big Parade traditionally runs on the Saturday.",
      },
      { date: "2027-08-08", open: null, close: null, note: "Final day." },
    ]),
    rows: 4,
    mustShow: [OPENING, "Aug 5 – Fri, Aug 6, 2027"],
  },
  // OPE-2029 — the two shapes the OPE-1993 review found could still overflow.
  // Neither is on production today; both are synthetic and were red before the fix.
  {
    name: "a note that is one unbroken token, a long URL (OPE-2029)",
    days: days([
      { date: "2027-03-13", open: "10:00", close: "16:00", note: LONG_URL },
      { date: "2027-03-14", open: "10:00", close: "16:00", note: LONG_URL },
    ]),
    rows: 1,
    mustShow: ["Mar 13 – Sun, Mar 14, 2027", LONG_URL],
  },
  {
    name: "a run that crosses a year boundary (OPE-2029)",
    days: days([
      { date: "2026-12-31", open: "10:00", close: "16:00", note: "" },
      { date: "2027-01-01", open: "10:00", close: "16:00", note: "" },
      { date: "2027-01-02", open: "10:00", close: "16:00", note: "" },
      { date: "2027-01-03", open: "12:00", close: "16:00", note: "" },
    ]),
    rows: 2,
    mustShow: ["Thu, Dec 31, 2026 – Sat, Jan 2, 2027:", "Sun, Jan 3, 2027:"],
  },
  // OPE-2053 — the OPE-1063 single-day-with-note branch renders one
  // `<p class="flex …"><Clock/><span>…</span></p>` line, not the per-day list,
  // so the list selector never saw it. Synthetic; red before the fix.
  {
    name: "a single open day whose note is one unbroken token (OPE-2053)",
    days: days([{ date: "2027-03-13", open: "10:00", close: "16:00", note: LONG_URL }]),
    rowSelector: SINGLE_DAY_ROW,
    rows: 1,
    mustShow: ["Sat, Mar 13, 2027:", LONG_URL],
  },
];

// Mirrors src/app/events/[slug]/page.tsx: page container → 3-column grid →
// aside → Card → CardContent p-6 → flex row → flex-1 column.
const pageHtml = (scheduleHtml: string) => `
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
  for (const specimen of SPECIMENS) {
    const html = pageHtml(
      renderToStaticMarkup(
        createElement(DailyScheduleDisplay, {
          days: specimen.days as never,
          className: "mt-2",
        })
      )
    );
    for (const width of WIDTHS) {
      test(`at ${width}px: ${specimen.name}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto("/about");
        await page.evaluate((h) => {
          document.body.innerHTML = h;
        }, html);

        const m = await page.evaluate((rowSelector) => {
          // The CardContent box, inside its p-6 padding: text in the padding has
          // already left the card's content area.
          const body = document.getElementById("card")!.firstElementChild as HTMLElement;
          const edge =
            body.getBoundingClientRect().right - parseFloat(getComputedStyle(body).paddingRight);
          const rows = [...document.querySelectorAll(rowSelector)];
          // The row itself as well as its spans: the single-day line is one <p>
          // whose flex child span can push it past the edge.
          const cells = rows.flatMap((r) => [r, ...r.querySelectorAll("span")]);
          const worst = Math.max(0, ...cells.map((c) => c.getBoundingClientRect().right - edge));
          return {
            rows: rows.length,
            text: rows.map((r) => r.textContent).join(" | "),
            overflowPx: Math.round(worst),
          };
        }, specimen.rowSelector ?? LIST_ROW);

        expect(m.rows).toBe(specimen.rows);
        for (const t of specimen.mustShow) expect(m.text).toContain(t);
        expect(m.overflowPx).toBeLessThanOrEqual(0);
      });
    }
  }
});
