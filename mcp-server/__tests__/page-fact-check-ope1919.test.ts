/**
 * OPE-1919 — the extended page check proposes only what a fresh read of the
 * organizer's own page states, and holds everything else. Each "no write" case
 * the ticket's acceptance lists has its own test, and each test is paired with
 * a passing control so a hold can't come from a page that fails for some
 * other reason.
 */
import { describe, it, expect } from "vitest";
import {
  checkOrganizerPage,
  findRanges,
  isAggregatorUrl,
  pagesDisagree,
  type ListingFacts,
} from "../src/events/page-fact-check.js";

const html = (body: string) => `<html><head><title>Show</title></head><body>${body}</body></html>`;
// Stored dates are noon UTC, the live convention.
const APR17 = new Date("2027-04-17T12:00:00Z"); // a Saturday
const APR18 = new Date("2027-04-18T12:00:00Z");

const listing = (over: Partial<ListingFacts> = {}): ListingFacts => ({
  name: "Great New England Spring Craft & Artisan Show 2027",
  city: "Milford",
  venue: "Hampshire Hills Athletic Club",
  startDate: APR17,
  endDate: APR18,
  lifecycle: "TENTATIVE",
  datesConfirmed: false,
  dayRows: 0,
  dayRowsWithoutHours: 0,
  ticketPriceMinCents: null,
  vendorFeeMinCents: null,
  ...over,
});

const GOOD = html(
  `<h1>Great New England Spring Craft &amp; Artisan Show</h1>
   <p>April 17 &amp; 18, 2027 at Hampshire Hills Athletic Club, Milford, NH.</p>
   <p>Show hours: Saturday 10am - 5pm, Sunday 10am - 4pm.</p>
   <p>Admission: $5 adults, $4 seniors. Kids free.</p>
   <p>Booth fees: 10x10 space $175, 10x20 space $300.</p>`
);

const fields = (c: ReturnType<typeof checkOrganizerPage>) =>
  Object.fromEntries(c.proposals.map((p) => [p.field, p.value]));

describe("checkOrganizerPage — what a page may propose", () => {
  it("control: a page that states everything proposes every blank field", () => {
    const c = checkOrganizerPage(GOOD, listing());
    expect(c.hold).toBeUndefined();
    expect(fields(c)).toEqual({
      dates_confirmed: "true",
      lifecycle: "SCHEDULED",
      event_days: "2027-04-17 10:00–17:00; 2027-04-18 10:00–16:00",
      admission: "$4–$5",
      booth_fee: "$175–$300",
    });
    // Every proposal carries the page text it came from.
    for (const p of c.proposals) expect(p.quote.length).toBeGreaterThan(5);
  });

  it("never proposes a field that already has a value", () => {
    const c = checkOrganizerPage(
      GOOD,
      listing({
        datesConfirmed: true,
        lifecycle: "SCHEDULED",
        dayRows: 2,
        dayRowsWithoutHours: 0,
        ticketPriceMinCents: 800,
        vendorFeeMinCents: 15000,
      })
    );
    expect(c.datesAgree).toBe(true);
    expect(c.proposals).toEqual([]);
  });

  it("fills hours on a day row that has none, and only then", () => {
    const some = checkOrganizerPage(GOOD, listing({ dayRows: 2, dayRowsWithoutHours: 1 }));
    expect(fields(some).event_days).toBeDefined();
  });

  it("holds when the page shows a different date", () => {
    const c = checkOrganizerPage(
      GOOD.replace("April 17 &amp; 18, 2027", "April 24 &amp; 25, 2027"),
      listing()
    );
    expect(c.hold?.reason).toBe("start_absent");
    expect(c.proposals).toEqual([]);
  });

  it("holds the Great New England specimen: April 17 & 18 in the body, April 10/11 in a heading", () => {
    const c = checkOrganizerPage(
      GOOD.replace("<h1>", "<h2>Spring show April 10/11</h2><h1>"),
      listing()
    );
    expect(c.hold?.reason).toBe("second_date");
    expect(c.proposals).toEqual([]);
  });

  it("does not count a single day inside our range as a second date", () => {
    const c = checkOrganizerPage(
      GOOD.replace("</p>", " Kids' corner Saturday, April 17.</p>"),
      listing()
    );
    expect(c.hold).toBeUndefined();
  });

  it("holds when the end date is missing for a two-day listing", () => {
    const c = checkOrganizerPage(
      GOOD.replace("April 17 &amp; 18, 2027", "April 17, 2027"),
      listing()
    );
    expect(c.hold?.reason).toBe("end_absent");
  });

  it("holds a page for another year", () => {
    const c = checkOrganizerPage(
      GOOD.replace("April 17 &amp; 18, 2027", "April 17 &amp; 18, 2026"),
      listing()
    );
    expect(c.hold?.reason).toBe("year_mismatch");
    expect(c.proposals).toEqual([]);
  });

  it("holds a hedged date", () => {
    const c = checkOrganizerPage(GOOD.replace("2027 at", "2027 (tentative) at"), listing());
    expect(c.hold?.reason).toBe("hedged");
  });

  it("holds a page that does not name the event, or its town or venue", () => {
    expect(
      checkOrganizerPage(GOOD, listing({ name: "Lakes Region Quilt Show 2027" })).hold?.reason
    ).toBe("identity_name");
    expect(
      checkOrganizerPage(GOOD, listing({ city: "Nashua", venue: "Nashua Civic Center" })).hold
        ?.reason
    ).toBe("identity_town");
    // The venue alone identifies the place when the town is spelled differently.
    expect(checkOrganizerPage(GOOD, listing({ city: "Milford Village" })).hold).toBeUndefined();
  });

  it("never writes $0 from silence; only a written 'free' is free", () => {
    const silent = checkOrganizerPage(GOOD.replace(/<p>Admission[^<]*<\/p>/, ""), listing());
    expect(fields(silent).admission).toBeUndefined();
    expect(silent.fieldHolds).toContainEqual({ field: "admission", reason: "not_on_page" });
    const free = checkOrganizerPage(
      GOOD.replace(/<p>Admission[^<]*<\/p>/, "<p>Free admission and parking.</p>"),
      listing()
    );
    expect(fields(free).admission).toBe("free");
  });

  it("reads a one-per-line ticket list, so the minimum is the lowest ticket (RI Home Show shape)", () => {
    const c = checkOrganizerPage(
      GOOD.replace(
        /<p>Admission[^<]*<\/p>/,
        "<h3>Ticket Prices</h3><p>Adults – $12</p><p>Seniors – $10</p><p>Kids (15 and under) – FREE</p>"
      ),
      listing()
    );
    expect(fields(c).admission).toBe("$10–$12");
  });

  it("does not read a prize, a coupon or a photo booth as a price", () => {
    const c = checkOrganizerPage(
      GOOD.replace(
        /<p>Admission[^<]*<\/p>/,
        "<p>Win a 360 Photo Booth valued at $500! $10 off coupon for golf tickets.</p>"
      ).replace(/<p>Booth fees[^<]*<\/p>/, ""),
      listing()
    );
    expect(fields(c).booth_fee).toBeUndefined();
    expect(fields(c).admission).toBeUndefined();
  });

  it("reads weekday-labelled hours with no am/pm (Old Deerfield: 'Saturday 10 - 5 Sunday 10 - 4')", () => {
    const c = checkOrganizerPage(
      GOOD.replace(/<p>Show hours[^<]*<\/p>/, "<p>Saturday 10 - 5 Sunday 10 - 4</p>"),
      listing()
    );
    expect(fields(c).event_days).toBe("2027-04-17 10:00–17:00; 2027-04-18 10:00–16:00");
    // Control: the same bare numbers with no weekday label are not hours.
    const bare = checkOrganizerPage(
      GOOD.replace(/<p>Show hours[^<]*<\/p>/, "<p>Booths 10 - 5 deep.</p>"),
      listing()
    );
    expect(fields(bare).event_days).toBeUndefined();
  });

  it("does not take a stage slot or another day's calendar entry as gate hours", () => {
    const c = checkOrganizerPage(
      GOOD.replace(
        /<p>Show hours[^<]*<\/p>/,
        "<p>Special stage, skills &amp; fun 11:30 a.m.-2 p.m.</p><p>April 3 1:00 – 3:00 PM Princess Party</p>"
      ),
      listing()
    );
    expect(fields(c).event_days).toBeUndefined();
  });

  it("holds hours when the page gives different ranges and no day labels", () => {
    const c = checkOrganizerPage(
      GOOD.replace(/<p>Show hours[^<]*<\/p>/, "<p>Hours: 10am - 5pm. Late hours: 1pm - 8pm.</p>"),
      listing()
    );
    expect(c.fieldHolds).toContainEqual({ field: "event_days", reason: "hours_ambiguous" });
  });
});

describe("the site-level and fetch rules", () => {
  it("two pages for the same event that disagree hold the row", () => {
    const a = checkOrganizerPage(GOOD, listing());
    const b = checkOrganizerPage(
      GOOD.replace("April 17 &amp; 18, 2027", "April 24 &amp; 25, 2027"),
      listing()
    );
    expect(a.datesAgree).toBe(true);
    expect(pagesDisagree([a, b])).toMatch(/start_absent/);
    // Control: two agreeing pages, or a page about something else, do not.
    expect(pagesDisagree([a, a])).toBeNull();
    const other = checkOrganizerPage(GOOD, listing({ name: "Lakes Region Quilt Show 2027" }));
    expect(pagesDisagree([a, other])).toBeNull();
  });

  it("a failed fetch leaves nothing to propose from", () => {
    // The runner only proposes from a page that was read; with no page read there is no agreeing check.
    expect(pagesDisagree([])).toBeNull();
  });

  it("holds aggregator and ticketing hosts", () => {
    expect(isAggregatorUrl("https://www.eventbrite.com/e/stowe-wedding-show-tickets-1")).toBe(true);
    expect(isAggregatorUrl("https://thecraftmap.com/x")).toBe(true);
    expect(isAggregatorUrl("https://www.vtgatherings.com/winter-renaissance-faire.html")).toBe(
      false
    );
    expect(isAggregatorUrl("not a url")).toBe(true);
  });

  it("reads range forms", () => {
    const r = findRanges(
      "April 17 & 18, 2027 · April 10/11 · May 2-3 · Sat, Oct 3 - Sun, Oct 4 · March 30 - April 2, 2027"
    );
    expect(
      r.map((x) => `${x.month}/${x.startDay}-${x.endMonth}/${x.endDay}:${x.year ?? ""}`)
    ).toEqual(["4/17-4/18:2027", "4/10-4/11:", "5/2-5/3:", "10/3-10/4:", "3/30-4/2:2027"]);
  });
});

/**
 * Independent review of #2029: each input the reviewer showed producing a
 * wrong proposal or a missed hold, pinned.
 */
describe("review findings (#2029)", () => {
  const noFees = GOOD.replace(/<p>Booth fees[^<]*<\/p>/, "").replace(/<p>Admission[^<]*<\/p>/, "");
  const withP = (p: string) => noFees.replace("</body>", `<p>${p}</p></body>`);

  it.each([
    ["Booth fee: 10x10 $175 plus $25 jury fee", "$175"],
    ["Booth fee $175 ($25 late fee after March 1)", "$175"],
    ["10x10 booth $175, $50 deposit due with application", "$175"],
    ["10x10 booth $175, electricity $50", "$175"],
  ])("an add-on fee is not the booth fee: %s", (line, want) => {
    expect(fields(checkOrganizerPage(withP(line), listing())).booth_fee).toBe(want);
  });

  it("a price under another year, or 'last year', is not this year's", () => {
    const c = checkOrganizerPage(
      withP(
        "2027 booth fees: $175</p><p>2026 booth fees: $150</p><p>Admission 2027: $8. Last year admission was $6"
      ),
      listing()
    );
    expect(fields(c).booth_fee).toBe("$175");
    expect(fields(c).admission).toBe("$8");
  });

  it("Fall and Holiday Sampler pages do not pass for each other", () => {
    const holiday = html(
      "<h1>Old Deerfield Holiday Sampler</h1><p>April 17 &amp; 18, 2027, West Springfield.</p>"
    );
    expect(
      checkOrganizerPage(
        holiday,
        listing({ name: "Old Deerfield Fall Sampler 2027", city: "West Springfield" })
      ).hold?.reason
    ).toBe("identity_name");
    // Control: the same page for the Holiday listing agrees.
    expect(
      checkOrganizerPage(
        holiday,
        listing({ name: "Old Deerfield Holiday Sampler 2027", city: "West Springfield" })
      ).datesAgree
    ).toBe(true);
  });

  it("a page naming only a word or two of the event does not identify it", () => {
    const c = checkOrganizerPage(
      html("<p>Great deals at the Spring Craft Show in Milford, April 17 &amp; 18, 2027!</p>"),
      listing()
    );
    expect(c.hold?.reason).toBe("identity_name");
  });

  it("a page with two events confirms dates but reads no hours or prices", () => {
    const c = checkOrganizerPage(
      GOOD.replace("</body>", "<p>Fall show: October 9 &amp; 10, 2027. Admission $8.</p></body>"),
      listing()
    );
    expect(c.datesAgree).toBe(true);
    expect(fields(c).admission).toBeUndefined();
    expect(fields(c).event_days).toBeUndefined();
    expect(c.fieldHolds).toContainEqual({ field: "admission", reason: "multi_event_page" });
  });

  it.each([
    "Save the date: 4/10/2027 - 4/11/2027",
    "Show dates: 10 April - 11 April 2027",
    "the 10th and 11th of April",
  ])("a second date in another written form holds: %s", (line) => {
    expect(checkOrganizerPage(withP(line), listing()).hold?.reason).toBe("second_date");
  });

  it("'new dates' or a move holds for John's queue, even when our dates are on the page", () => {
    expect(
      checkOrganizerPage(withP("New dates: November 6 &amp; 7, 2027"), listing()).hold?.reason
    ).toBe("change_language");
    expect(
      checkOrganizerPage(
        withP("Formerly the Old Deerfield show, it moves to Greenfield this year."),
        listing()
      ).hold?.reason
    ).toBe("change_language");
  });

  it("hours are proposed only for days that have none", () => {
    const c = checkOrganizerPage(
      GOOD,
      listing({ dayRows: 2, dayRowsWithoutHours: 1, daysWithHours: ["2027-04-17"] })
    );
    expect(fields(c).event_days).toBe("2027-04-18 10:00–16:00");
  });
});
