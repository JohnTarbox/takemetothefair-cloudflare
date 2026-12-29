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
  pageSourceRefusal,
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
  it("control: a page that states everything proposes the two date fields and NOTHING else", () => {
    // GOOD states hours, admission and booth fees. Dates only (John, option A):
    // none of them is proposed, however plainly the page states it.
    const c = checkOrganizerPage(GOOD, listing());
    expect(c.hold).toBeUndefined();
    expect(fields(c)).toEqual({
      dates_confirmed: "true",
      lifecycle: "SCHEDULED",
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
      })
    );
    expect(c.datesAgree).toBe(true);
    expect(c.proposals).toEqual([]);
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

  it("refuses social, ticketing and the shared rule's aggregator hosts; accepts an organizer's own site", () => {
    expect(pageSourceRefusal("https://www.eventbrite.com/e/stowe-wedding-show-tickets-1")).toBe(
      "social_or_ticketing"
    );
    expect(pageSourceRefusal("https://thecraftmap.com/x")).toBe("social_or_ticketing");
    expect(
      pageSourceRefusal("https://www.vtgatherings.com/winter-renaissance-faire.html")
    ).toBeNull();
    expect(pageSourceRefusal("not a url")).toBe("bad_url");
  });

  it("uses the shared aggregator rule: tourism hosts and map links are refused (review #2029, round 4)", () => {
    // Neither was on the checker's private list, so both could "confirm" a date.
    expect(pageSourceRefusal("https://www.lakesregion.org/events/craft-fair")).toBe("aggregator");
    expect(pageSourceRefusal("https://visitmaine.com/things-to-do/events/x")).toBe("aggregator");
    expect(pageSourceRefusal("https://www.google.com/maps/place/Augusta+Armory")).toBe(
      "non_source_url"
    );
  });

  it("an organizer's own page on an aggregator host is read (OPE-1231 promoter-host exception)", () => {
    const url = "https://www.visitfreeport.com/events/freeport-fall-festival";
    expect(pageSourceRefusal(url)).toBe("aggregator");
    expect(pageSourceRefusal(url, ["visitfreeport.com"])).toBeNull();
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

  it("a page with two events far apart confirms our dates and proposes nothing else", () => {
    const c = checkOrganizerPage(
      GOOD.replace("</body>", "<p>Fall show: October 9 &amp; 10, 2027. Admission $8.</p></body>"),
      listing()
    );
    expect(c.datesAgree).toBe(true);
    expect(Object.keys(fields(c)).sort()).toEqual(["dates_confirmed", "lifecycle"]);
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
});

describe("re-cut review findings (#2029 @82888407)", () => {
  const fall = (body: string, ld = "") =>
    `<html><head><title>Fall Sampler</title>${ld}</head><body><h1>Old Deerfield Fall Sampler</h1>${body}</body></html>`;
  const fallListing = listing({
    name: "Old Deerfield Fall Sampler 2027",
    city: "Deerfield",
    venue: null,
    startDate: new Date("2027-10-02T12:00:00Z"),
    endDate: new Date("2027-10-03T12:00:00Z"),
  });

  it("a second page that announces a move or rename holds the row, even when another page agrees", () => {
    const a = checkOrganizerPage(fall("<p>October 2 &amp; 3, 2027 in Deerfield.</p>"), fallListing);
    const b = checkOrganizerPage(
      fall(
        "<p>The show moves to Greenfield this year, formerly held in Deerfield. October 2 &amp; 3, 2027.</p>"
      ),
      fallListing
    );
    expect(a.datesAgree).toBe(true);
    expect(b.hold?.reason).toBe("change_language");
    expect(pagesDisagree([a, b])).toMatch(/change_language/);
    // Control: two agreeing pages do not hold.
    expect(pagesDisagree([a, a])).toBeNull();
  });

  it("a date confirmed only by JSON-LD holds when the visible text shows a different, year-less date", () => {
    const ld = `<script type="application/ld+json">{"@type":"Event","name":"Old Deerfield Fall Sampler","startDate":"2027-10-02"}</script>`;
    const one = listing({
      name: "Old Deerfield Fall Sampler 2027",
      city: "Deerfield",
      venue: null,
      startDate: new Date("2027-10-02T12:00:00Z"),
      endDate: new Date("2027-10-02T12:00:00Z"),
    });
    const c = checkOrganizerPage(
      fall("<p>Join us Saturday, October 9 in Deerfield for the fall show.</p>", ld),
      one
    );
    expect(c.datesAgree).toBe(false);
    expect(c.hold?.reason).toBe("second_date");
    expect(c.proposals).toEqual([]);
    // Control: the same JSON-LD with no conflicting visible date still agrees.
    const ok = checkOrganizerPage(
      fall("<p>Join us for the fall show in Deerfield. Details soon.</p>", ld),
      one
    );
    expect(ok.datesAgree).toBe(true);
  });
});

/**
 * Review of #2029 round 4 (head f837f8ce): a cancellation far from the date,
 * the private aggregator list (pinned above), and the cheap minors.
 */
describe("round-4 review findings (#2029 @f837f8ce)", () => {
  const withBody = (extra: string) => GOOD.replace("</body>", `${extra}</body>`);

  it("a cancellation banner far from the date holds the row", () => {
    const page = GOOD.replace(
      "<h1>",
      `<h1>THE 2027 SHOW HAS BEEN CANCELLED</h1><p>${"We thank all of our vendors and visitors for many wonderful years together. ".repeat(4)}</p><h1>`
    );
    const c = checkOrganizerPage(page, listing());
    expect(c.datesAgree).toBe(false);
    expect(c.hold?.reason).toBe("cancelled_language");
    expect(c.proposals).toEqual([]);
  });

  it.each([
    "postponed until further notice",
    "The show has been called off.",
    "Canceled due to weather",
  ])("holds on: %s", (line) => {
    expect(checkOrganizerPage(withBody(`<p>${line}</p>`), listing()).hold?.reason).toBe(
      "cancelled_language"
    );
  });

  it("a cancellation on another page of the organizer holds the row even when one page agrees", () => {
    const a = checkOrganizerPage(GOOD, listing());
    const b = checkOrganizerPage(withBody("<p>This event is cancelled.</p>"), listing());
    expect(a.datesAgree).toBe(true);
    expect(pagesDisagree([a, b])).toMatch(/cancelled_language/);
  });

  it.each(["Rain date: 4/10/27", "Save the date: 4-10-2027", "Next show 4-10-27 - 4-11-27"])(
    "a numeric second date with a 2-digit year or dashes holds: %s",
    (line) => {
      expect(checkOrganizerPage(withBody(`<p>${line}</p>`), listing()).hold?.reason).toBe(
        "second_date"
      );
    }
  );

  it("our own dates in numeric form do not count as a second date", () => {
    const c = checkOrganizerPage(withBody("<p>4/17/27 - 4/18/27</p>"), listing());
    expect(c.hold).toBeUndefined();
    expect(c.datesAgree).toBe(true);
  });

  it("a phone number is not read as a date", () => {
    const c = checkOrganizerPage(
      withBody("<p>Call 1-800-555-1234 or 207-555-0110.</p>"),
      listing()
    );
    expect(c.hold).toBeUndefined();
  });

  it.each(["CANCELLED", "POSTPONED", "RESCHEDULED"])(
    "a listing whose own lifecycle is %s proposes nothing",
    (lc) => {
      const c = checkOrganizerPage(GOOD, listing({ lifecycle: lc }));
      expect(c.hold?.reason).toBe("listing_lifecycle");
      expect(c.proposals).toEqual([]);
    }
  );

  it("SCHEDULED and unset lifecycles still confirm dates (control)", () => {
    expect(fields(checkOrganizerPage(GOOD, listing({ lifecycle: "SCHEDULED" })))).toEqual({
      dates_confirmed: "true",
    });
    expect(fields(checkOrganizerPage(GOOD, listing({ lifecycle: null })))).toEqual({
      dates_confirmed: "true",
    });
  });
});
