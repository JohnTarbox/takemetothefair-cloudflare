// OPE-482 — event-date fixtures are anchored at NOON UTC (12:00Z), the
// convention `normalizeEventDate` writes and 987 of 1,469 APPROVED rows hold.
// They were midnight UTC, which under the Eastern date rendering this ticket
// introduced resolves to the PREVIOUS calendar day. The fixtures moved, not the
// expectations: every assertion below still names the day the event happens on.
import { describe, it, expect, vi } from "vitest";
import {
  buildEventMetaDescription,
  buildEventTitle,
  buildStateTitle,
  buildVendorMetaDescription,
  buildVenueMetaDescription,
  isCleanDbDescription,
  stripRedundantLeadSentence,
  trimTrailingFunctionWord,
} from "../seo-utils";

// ─── HTML entity decoding (regression: PR #80 behavior preserved) ────

describe("buildEventMetaDescription — HTML entity decoding", () => {
  it("decodes &amp; in event name", () => {
    const out = buildEventMetaDescription({
      name: "Earth Expo &amp; Convention",
      description: null,
    });
    expect(out).toContain("Earth Expo & Convention");
    expect(out).not.toContain("&amp;");
  });

  it("produces a clean fallback (no raw entities) when a venue is present", () => {
    // OPE-42 — the event fallback keys off city/state, not the venue name, so
    // the venue name is no longer surfaced. This still guards that a venue with
    // entity-laden fields never leaks raw entities into the composed meta.
    const out = buildEventMetaDescription({
      name: "Spring Fair",
      description: null,
      venue: { name: "Smith &amp; Sons Park", city: "Boston", state: "MA" },
    });
    expect(out).toContain("Boston, MA");
    expect(out).not.toContain("&amp;");
  });

  it("decodes &#039; in description", () => {
    const out = buildEventMetaDescription({
      name: "Children's Festival",
      description:
        "Bring the kids — there&#039;s face painting, games, and food trucks all weekend long!",
    });
    expect(out).toContain("there's");
    expect(out).not.toContain("&#039;");
  });
});

describe("buildVendorMetaDescription — HTML entity decoding", () => {
  it("decodes &amp; in business name", () => {
    const out = buildVendorMetaDescription({
      businessName: "Smith &amp; Co. Bakery",
      vendorType: "Bakery",
    });
    expect(out).toContain("Smith & Co. Bakery");
    expect(out).not.toContain("&amp;");
  });

  it("decodes entities in description", () => {
    const out = buildVendorMetaDescription({
      businessName: "Test Vendor",
      description:
        "Hand-crafted goods made with care &mdash; we&#039;ve been at the fair for 20 years and counting.",
    });
    expect(out).toContain("we've been");
    expect(out).not.toContain("&#039;");
  });
});

describe("buildVenueMetaDescription — HTML entity decoding", () => {
  it("decodes &amp; in venue name", () => {
    const out = buildVenueMetaDescription({
      name: "Smith &amp; Sons Pavilion",
    });
    expect(out).toContain("Smith & Sons Pavilion");
    expect(out).not.toContain("&amp;");
  });
});

// ─── trimTrailingFunctionWord helper ─────────────────────────────────

describe("trimTrailingFunctionWord", () => {
  it("strips trailing 'and' with preceding comma", () => {
    expect(trimTrailingFunctionWord("locally grown produce, handmade crafts, and")).toBe(
      "locally grown produce, handmade crafts"
    );
  });

  it("strips trailing 'for'", () => {
    expect(trimTrailingFunctionWord("open their doors for")).toBe("open their doors");
  });

  it("strips trailing 'the'", () => {
    expect(trimTrailingFunctionWord("transforms historic Dock Square and the")).toBe(
      "transforms historic Dock Square"
    );
  });

  it("strips trailing 'of'", () => {
    expect(trimTrailingFunctionWord("celebration of")).toBe("celebration");
  });

  it("does not strip when text ends with content word", () => {
    expect(trimTrailingFunctionWord("locally grown produce")).toBe("locally grown produce");
  });

  it("does not strip middle-of-string function words", () => {
    expect(trimTrailingFunctionWord("the quick brown fox")).toBe("the quick brown fox");
  });

  it("strips multiple trailing function words", () => {
    expect(trimTrailingFunctionWord("artisan and small business and the")).toBe(
      "artisan and small business"
    );
  });

  it("strips trailing em-dash and function word", () => {
    expect(trimTrailingFunctionWord("food vendors — and")).toBe("food vendors");
  });

  it("preserves trailing periods (sentence completions)", () => {
    expect(trimTrailingFunctionWord("Locally grown produce.")).toBe("Locally grown produce.");
  });
});

// ─── isCleanDbDescription quality gate ────────────────────────────────

describe("isCleanDbDescription", () => {
  it("accepts a normal description", () => {
    expect(
      isCleanDbDescription(
        "Locally grown produce, handmade crafts, prepared food, live entertainment."
      )
    ).toBe(true);
  });

  it("rejects null and empty", () => {
    expect(isCleanDbDescription(null)).toBe(false);
    expect(isCleanDbDescription(undefined)).toBe(false);
    expect(isCleanDbDescription("")).toBe(false);
    expect(isCleanDbDescription("   ")).toBe(false);
  });

  it("rejects too short (<30 chars)", () => {
    expect(isCleanDbDescription("Too short")).toBe(false);
  });

  it("rejects too long (>5000 chars)", () => {
    expect(isCleanDbDescription("a".repeat(5001))).toBe(false);
  });

  it("rejects 'Contact:' prefix (import garbage)", () => {
    expect(isCleanDbDescription("Contact: Jane Doe at jane@example.com for details")).toBe(false);
  });

  it("rejects 'Imported from' prefix", () => {
    expect(isCleanDbDescription("Imported from oldsite.example.com - last updated 2019")).toBe(
      false
    );
  });

  it("rejects '[Name]' template placeholder", () => {
    expect(isCleanDbDescription("[Name] will be hosting an event this weekend")).toBe(false);
  });

  it("rejects SHOUTY ALL CAPS (>40% upper)", () => {
    expect(
      isCleanDbDescription("VENDORS WANTED FOR HUGE EVENT - APPLY NOW BY CALLING THE NUMBER ABOVE")
    ).toBe(false);
  });

  it("accepts mixed case description with proper nouns", () => {
    expect(
      isCleanDbDescription(
        "The Vermont Maple Sugar Makers' Association hosts this annual event each March."
      )
    ).toBe(true);
  });
});

// ─── stripRedundantLeadSentence heuristic ────────────────────────────

describe("stripRedundantLeadSentence", () => {
  it("strips a leading 'X will be held on DATE' sentence", () => {
    const out = stripRedundantLeadSentence(
      "Portland World Oddities Expo will be held on March 21-22, 2026. This is a celebration of all things weird.",
      "Portland World Oddities Expo"
    );
    expect(out).toBe("This is a celebration of all things weird.");
  });

  it("strips when event name has '20XX' prefix and DB content drops it", () => {
    const out = stripRedundantLeadSentence(
      "Brattleboro Area Indoor Farmers Market will be held on March 7th, 2026. Locally grown produce.",
      "2026 Brattleboro Area Indoor Farmers Market"
    );
    expect(out).toBe("Locally grown produce.");
  });

  it("leaves alone when first sentence has no event name", () => {
    const out = stripRedundantLeadSentence(
      "Locally grown produce and handmade crafts. Saturday hours 10am-2pm.",
      "Brattleboro Farmers Market"
    );
    expect(out).toBe("Locally grown produce and handmade crafts. Saturday hours 10am-2pm.");
  });

  it("leaves alone when first sentence has name but no date", () => {
    const out = stripRedundantLeadSentence(
      "Portland Golf Expo brings together the best clubs and gear. Open all weekend.",
      "Portland Golf Expo"
    );
    expect(out).toContain("Portland Golf Expo brings together");
  });

  it("leaves alone when first sentence is too long (>200 chars)", () => {
    const longFirst =
      "Portland Golf Expo will be held on March 21, 2026, and we expect record attendance based on early ticket sales, with vendors traveling from across New England plus a number of celebrity endorsers we're excited to announce shortly. The event runs all weekend.";
    const out = stripRedundantLeadSentence(longFirst, "Portland Golf Expo");
    expect(out).toContain("Portland Golf Expo will be held");
  });
});

// ─── buildEventTitle ─────────────────────────────────────────────────

describe("buildEventTitle", () => {
  it("appends '· City, ST' when neither appears in name", () => {
    expect(
      buildEventTitle({
        name: "Spring Craft Fair",
        venue: { city: "Boston", state: "MA" },
      })
    ).toBe("Spring Craft Fair · Boston, MA");
  });

  it("skips city suffix when name already contains the city", () => {
    // Kennebunkport is in the name → drop city, keep state code
    expect(
      buildEventTitle({
        name: "45th Annual Kennebunkport Christmas Prelude",
        venue: { city: "Kennebunkport", state: "ME" },
      })
    ).toBe("45th Annual Kennebunkport Christmas Prelude · ME");
  });

  it("skips state suffix when name contains the full state name", () => {
    // "Vermont" in the name → no suffix at all
    expect(
      buildEventTitle({
        name: "Vermont Maple Open House Weekend 2027",
        venue: null,
        stateCode: "VT",
      })
    ).toBe("Vermont Maple Open House Weekend 2027");
  });

  it("uses 'Statewide ${StateName}' for is_statewide events", () => {
    expect(
      buildEventTitle({
        name: "207 Beer Week",
        isStatewide: true,
        stateCode: "ME",
      })
    ).toBe("207 Beer Week · Statewide Maine");
  });

  it("returns just the name when no venue and no stateCode", () => {
    expect(
      buildEventTitle({
        name: "Mystery Pop-Up",
      })
    ).toBe("Mystery Pop-Up");
  });

  it("decodes HTML entities in the name", () => {
    expect(
      buildEventTitle({
        name: "Earth Expo &amp; Convention",
        venue: { city: "Boston", state: "MA" },
      })
    ).toBe("Earth Expo & Convention · Boston, MA");
  });

  it("does NOT include the brand suffix", () => {
    const out = buildEventTitle({
      name: "Spring Fair",
      venue: { city: "Boston", state: "MA" },
    });
    expect(out).not.toContain("Meet Me at the Fair");
  });

  // OPE-266 — inject the event year so the SERP title matches "{event} {year}"
  // zero-click queries (Marshfield Fair 2026, Barnstable Fair 2026, …).
  it("injects the startDate year into the title (Marshfield Fair 2026)", () => {
    const out = buildEventTitle({
      name: "Marshfield Fair",
      startDate: new Date("2026-08-21T12:00:00Z"),
      venue: { city: "Marshfield", state: "MA" },
    });
    // City + "ma" both appear in the name → existing logic suppresses the
    // location suffix; the year is injected right after the name.
    expect(out).toBe("Marshfield Fair 2026");
  });

  it("injects the year AND keeps the location suffix (Barnstable County Fair 2026)", () => {
    const out = buildEventTitle({
      name: "Barnstable County Fair",
      startDate: new Date("2026-07-18T12:00:00Z"),
      venue: { city: "Falmouth", state: "MA" },
    });
    expect(out).toBe("Barnstable County Fair 2026 · Falmouth, MA");
  });

  it("does not double the year when the name already carries it", () => {
    const out = buildEventTitle({
      name: "Vermont Maple Open House Weekend 2027",
      startDate: new Date("2027-03-01T12:00:00Z"),
    });
    expect(out).toBe("Vermont Maple Open House Weekend 2027");
    expect(out).not.toContain("2027 2027");
  });

  it("does not append the start year when the name carries the year it welcomes", () => {
    const out = buildEventTitle({
      name: "First Night Boston 2027",
      startDate: new Date("2026-12-31T17:00:00Z"),
      venue: { city: "Boston", state: "MA" },
    });
    expect(out).toBe("First Night Boston 2027 · MA");
  });

  it("still appends the start year when the name carries an older year", () => {
    const out = buildEventTitle({
      name: "Founders 1826 Muster",
      startDate: new Date("2026-06-06T12:00:00Z"),
    });
    expect(out).toBe("Founders 1826 Muster 2026");
  });

  it("adds the year on a statewide event", () => {
    const out = buildEventTitle({
      name: "207 Beer Week",
      isStatewide: true,
      stateCode: "ME",
      startDate: new Date("2026-05-04T12:00:00Z"),
    });
    expect(out).toBe("207 Beer Week 2026 · Statewide Maine");
  });

  it("is unchanged when no startDate is provided (backward compatible)", () => {
    const out = buildEventTitle({
      name: "Spring Craft Fair",
      venue: { city: "Boston", state: "MA" },
    });
    expect(out).toBe("Spring Craft Fair · Boston, MA");
  });
});

// ─── buildEventMetaDescription — Option 3 with quality gate hybrid ───

describe("buildEventMetaDescription — clean DB description leads (no suffix, round-2 2026-05-11)", () => {
  it("Brattleboro Indoor Farmers Market: strips redundant lead sentence, returns cleaned desc verbatim (no date suffix)", () => {
    const out = buildEventMetaDescription({
      name: "2026 Brattleboro Area Indoor Farmers Market",
      description:
        "Brattleboro Area Indoor Farmers Market will be held on March 7th, 2026. This market will feature locally grown produce, handmade crafts, prepared food, live entertainment, and more. Hours: 10am-2pm",
      categories: '["Farmers Market"]',
      venue: { name: "Winston Prouty Center", city: "Brattleboro", state: "VT" },
      startDate: new Date("2026-03-07T12:00:00Z"),
      endDate: new Date("2026-03-07T12:00:00Z"),
    });
    expect(out).not.toContain("will be held on March 7th");
    expect(out).toContain("locally grown produce");
    // No date suffix anymore — title and rendered card cover the date.
    expect(out).not.toContain("Mar 7, 2026");
    // No venue suffix either.
    expect(out).not.toContain("Winston Prouty Center");
    expect(out.length).toBeLessThanOrEqual(160);
  });

  it("Vermont Maple: long DB description, truncates at first-sentence period (no date suffix)", () => {
    const out = buildEventMetaDescription({
      name: "Vermont Maple Open House Weekend 2027",
      description:
        "Free statewide weekend event hosted by the Vermont Maple Sugar Makers' Association. Over 80 sugarhouses across Vermont open their doors for tours, tastings, live music, and maple treats during peak sugaring season.",
      categories: '["Festival","Community Event"]',
      venue: null,
      startDate: new Date("2027-03-26T12:00:00Z"),
      endDate: new Date("2027-03-27T12:00:00Z"),
    });
    // Cut at clause boundary — second sentence is too long to include and the
    // first ends cleanly at "Association.". Pin the exact output to guard
    // against the multi-trailer regex bug that prod verification 2026-05-11
    // surfaced (was cutting at word boundary "...doors for" instead).
    // OPE-42 — boundary truncation now appends "…" (trailing sentence period
    // stripped first). Cut still lands cleanly after "Association".
    expect(out).toBe(
      "Free statewide weekend event hosted by the Vermont Maple Sugar Makers' Association…"
    );
  });

  it("Fryeburg-style multi-word trailer: cuts at the period, not the word boundary (regression)", () => {
    // 2026-05-11 prod bug: previously emitted "...annually. Eight days"
    // (word-boundary cut after the period) because the clause-boundary regex
    // only allowed one trailing word. With the linear-scan fix the output
    // ends cleanly at "...annually."
    const desc =
      "Maine's Blue Ribbon Classic Agricultural Fair since 1851 — the state's largest agricultural fair, drawing approximately 260,000 attendees annually. Eight days of farming traditions, livestock exhibits, harness racing, horse and ox pulls, Woodsmen's Field Day, Firemen's Muster, midway rides, and night shows.";
    const out = buildEventMetaDescription({
      name: "Fryeburg Fair 2026",
      description: desc,
      categories: '["Fair"]',
      venue: { name: "Fryeburg Fairgrounds", city: "Fryeburg", state: "ME" },
      startDate: new Date("2026-10-04T12:00:00Z"),
      endDate: new Date("2026-10-11T12:00:00Z"),
    });
    expect(out).toBe(
      "Maine's Blue Ribbon Classic Agricultural Fair since 1851 — the state's largest agricultural fair, drawing approximately 260,000 attendees annually…"
    );
  });

  it("Kennebunkport Christmas Prelude: no clause break within 160 chars, falls back to word boundary", () => {
    const desc =
      "The 45th Annual Kennebunkport Christmas Prelude transforms historic Dock Square and the Lower Village of Kennebunkport into an 11-day celebration of holiday traditions. Highlights include the official Tree Lighting Ceremony, Santa's arrival up the Kennebunk River on Sunday, Dec 6, strolling carolers, live music, food vendors, ice carving, fireworks";
    const out = buildEventMetaDescription({
      name: "45th Annual Kennebunkport Christmas Prelude",
      description: desc,
      categories: '["Festival","Holiday Market","Community Event"]',
      venue: {
        name: "Dock Square / Downtown Kennebunkport",
        city: "Kennebunkport",
        state: "ME",
      },
      startDate: new Date("2026-12-04T12:00:00Z"),
      endDate: new Date("2026-12-13T12:00:00Z"),
    });
    expect(out).toContain("Kennebunkport Christmas Prelude");
    // No date suffix.
    expect(out).not.toContain("Dec 4-13, 2026");
    // Output (minus the appended ellipsis) is a clean prefix of the
    // description — no garbage appended, no mid-word truncation.
    expect(out.endsWith("…")).toBe(true);
    expect(desc.startsWith(out.replace(/…$/, ""))).toBe(true);
    expect(out.length).toBeLessThanOrEqual(160);
  });

  it("Fryeburg-style: description fits in 160 chars, returned verbatim with no truncation", () => {
    // The audit's canonical example — 144 chars including em-dash. Should
    // pass through verbatim, no mid-word "drawing Oct 4-11" garbage.
    const out = buildEventMetaDescription({
      name: "Fryeburg Fair",
      description:
        "Maine's Blue Ribbon Classic Agricultural Fair since 1851 — the state's largest agricultural fair, drawing 260,000 attendees annually.",
      categories: '["Fair"]',
      venue: { name: "Fryeburg Fairgrounds", city: "Fryeburg", state: "ME" },
      startDate: new Date("2026-10-04T12:00:00Z"),
      endDate: new Date("2026-10-11T12:00:00Z"),
    });
    expect(out).toContain("260,000 attendees annually");
    expect(out).not.toContain("Oct 4-11");
    expect(out).not.toContain("Fryeburg Fairgrounds, Fryeburg ME");
    expect(out.length).toBeLessThanOrEqual(160);
  });

  it("description with semicolon clause break: cuts at the semicolon and strips it", () => {
    // 230 chars total; first ';' at ~95 chars. Should cut there and strip the ;.
    const out = buildEventMetaDescription({
      name: "Big Event",
      description:
        "Three days of fun events for the whole family with live music and great food for everyone; this also includes a children's area, vendor booths, beer garden, and a Sunday parade through downtown.",
      categories: null,
      venue: null,
      startDate: null,
      endDate: null,
    });
    expect(out).toContain("live music and great food");
    // The semicolon should be stripped (suggests continuation).
    expect(out).not.toMatch(/;\s*$/);
    expect(out.length).toBeLessThanOrEqual(160);
  });
});

describe("buildEventMetaDescription — fallback when DB description fails gate (natural-language, round-2 2026-05-11)", () => {
  it("Portland Golf Expo: empty description, full fallback form", () => {
    const out = buildEventMetaDescription({
      name: "Portland Golf Expo",
      description: null,
      categories: '["Trade Show"]',
      venue: {
        name: "Holiday Inn Portland-By The Bay",
        city: "Portland",
        state: "ME",
      },
      startDate: new Date("2026-01-28T13:00:00Z"),
      endDate: new Date("2026-01-29T13:00:00Z"),
    });
    // OPE-42 composed form: "{name} is a {category} in {city}, {state} on {date}. <brand tail>"
    expect(out).toBe(
      "Portland Golf Expo is a Trade Show in Portland, ME on Jan 28-29, 2026. Find hours, tickets, vendor applications, and directions on Meet Me at the Fair."
    );
    expect(out.length).toBeLessThanOrEqual(160);
  });

  it("177th Franklin County Fair: empty description, multi-day", () => {
    const out = buildEventMetaDescription({
      name: "177th Franklin County Fair",
      description: "",
      categories: '["Fair"]',
      venue: { name: "Franklin County Fairgrounds", city: "Greenfield", state: "MA" },
      startDate: new Date("2026-09-09T12:00:00Z"),
      endDate: new Date("2026-09-12T12:00:00Z"),
    });
    // OPE-42 composed form keys off city/state (not the venue name).
    expect(out).toContain("Greenfield, MA");
    expect(out).toContain("Fair");
    expect(out).toContain("on Sep 9-12, 2026");
    expect(out.length).toBeLessThanOrEqual(160);
  });

  it("Garbage 'Contact:' description triggers fallback even though length is OK", () => {
    const out = buildEventMetaDescription({
      name: "Test Event",
      description: "Contact: Jane Doe at jane@example.com for application details and pricing.",
      categories: '["Festival"]',
      venue: { name: "Test Venue", city: "Boston", state: "MA" },
      startDate: new Date("2026-06-15T12:00:00Z"),
      endDate: new Date("2026-06-15T12:00:00Z"),
    });
    expect(out).not.toContain("Contact: Jane");
    expect(out).toContain("Festival");
    expect(out).toContain("on Jun 15, 2026");
  });

  it("fallback gracefully omits the date clause when no dates", () => {
    const out = buildEventMetaDescription({
      name: "Test Event",
      description: null,
      categories: '["Festival"]',
      venue: { name: "Test Venue", city: "Boston", state: "MA" },
      startDate: null,
      endDate: null,
    });
    expect(out).toBe(
      "Test Event is a Festival in Boston, MA. Find hours, tickets, vendor applications, and directions on Meet Me at the Fair."
    );
  });

  it("fallback gracefully omits the location clause when no venue", () => {
    const out = buildEventMetaDescription({
      name: "Test Event",
      description: null,
      categories: '["Festival"]',
      venue: null,
      startDate: new Date("2026-06-15T12:00:00Z"),
      endDate: new Date("2026-06-15T12:00:00Z"),
    });
    expect(out).toBe(
      "Test Event is a Festival on Jun 15, 2026. Find hours, tickets, vendor applications, and directions on Meet Me at the Fair."
    );
  });
});

describe("buildVendorMetaDescription — fallback templates (round-2 2026-05-11)", () => {
  it("empty description, vendorType + city/state: full fallback form", () => {
    const out = buildVendorMetaDescription({
      businessName: "Maine Cardworks",
      description: null,
      vendorType: "Trading Cards",
      city: "Portland",
      state: "ME",
    });
    expect(out).toBe(
      "Maine Cardworks is a Trading Cards vendor from Portland, ME exhibiting at New England fairs & festivals. See shows and booth info on Meet Me at the Fair."
    );
  });

  it("empty description, vendorType, no location (half of vendors)", () => {
    const out = buildVendorMetaDescription({
      businessName: "Vintage Jewelry",
      description: null,
      vendorType: "Antiques",
    });
    expect(out).toBe(
      "Vintage Jewelry is an Antiques vendor exhibiting at New England fairs & festivals. See shows and booth info on Meet Me at the Fair."
    );
  });

  it("empty description, no vendorType, no location: name + boilerplate", () => {
    const out = buildVendorMetaDescription({
      businessName: "Vendor Name Only",
      description: null,
    });
    expect(out).toBe(
      "Vendor Name Only is a vendor exhibiting at New England fairs & festivals. See shows and booth info on Meet Me at the Fair."
    );
  });
});

describe("buildVenueMetaDescription — fallback templates (round-2 2026-05-11)", () => {
  it("empty description, with city/state: full fallback form", () => {
    const out = buildVenueMetaDescription({
      name: "Cumberland County Fairgrounds",
      description: null,
      city: "Cumberland",
      state: "ME",
    });
    expect(out).toBe(
      "Cumberland County Fairgrounds in Cumberland, ME hosts fairs, festivals, and craft shows. Browse the full schedule and vendor info on Meet Me at the Fair."
    );
  });

  it("empty description, no location", () => {
    const out = buildVenueMetaDescription({
      name: "Mystery Pavilion",
      description: null,
    });
    expect(out).toBe(
      "Mystery Pavilion hosts fairs, festivals, and craft shows. Browse the full schedule and vendor info on Meet Me at the Fair."
    );
  });

  it("amenities are no longer pulled into the fallback (kept clean)", () => {
    const out = buildVenueMetaDescription({
      name: "Big Hall",
      description: null,
      city: "Boston",
      state: "MA",
      amenities: '["Parking","Restrooms","Wi-Fi"]',
    });
    expect(out).not.toContain("Parking");
    expect(out).not.toContain("Featuring");
    expect(out).toContain("hosts fairs, festivals, and craft shows");
  });
});

describe("buildEventMetaDescription — null/missing dates and venues", () => {
  it("207 Beer Week: statewide, no venue, no dates, has DB description", () => {
    const out = buildEventMetaDescription({
      name: "207 Beer Week",
      description:
        "Annual week-long celebration of Maine's craft brewing industry, organized by the Maine Brewers' Guild. Distributed event with sub-events at participating breweries, beer bars, and beer-loving restaurants across Maine, from Kittery to Fort Kent.",
      categories: '["Festival"]',
      venue: null,
      startDate: null,
      endDate: null,
    });
    expect(out).toContain("Maine's craft brewing industry");
    // No date suffix when dates are NULL
    expect(out).not.toMatch(/\b202\d\b/);
    expect(out.length).toBeLessThanOrEqual(160);
  });

  it("event with no venue and no dates and no description: minimal fallback", () => {
    const out = buildEventMetaDescription({
      name: "Mystery Pop-Up",
      description: null,
      categories: null,
      venue: null,
      startDate: null,
      endDate: null,
    });
    expect(out).toContain("Mystery Pop-Up");
    expect(out.length).toBeLessThanOrEqual(160);
  });
});

/**
 * OPE-394 — the state page `<title>`.
 *
 * Two things are pinned here, and neither is provable by reading the template:
 * the exact approved copy, and that the year actually rolls.
 */
describe("buildStateTitle — OPE-394", () => {
  /**
   * Approximate rendered width in CSS pixels at Google's desktop SERP title
   * size (Arial ~20px). Character COUNT is a proxy for the real limit, which is
   * pixel width — the review asked for width, not a count, because
   * `Massachusetts` and `New Hampshire` are wide strings at the same length as
   * a narrow one.
   *
   * Advance widths are Arial's, in units per 1000em, for the character classes
   * these titles actually use. This is an estimate, not a browser render: it is
   * good to a few percent, which is enough to tell 500px from 700px and not
   * enough to adjudicate a title sitting exactly on the boundary.
   */
  function approxPixelWidth(text: string, fontPx = 20): number {
    const W: Record<string, number> = {
      " ": 278,
      "&": 667,
      "—": 1000,
      "·": 333,
      i: 222,
      j: 222,
      l: 222,
      f: 278,
      t: 278,
      r: 333,
      I: 278,
      J: 500,
      "1": 556,
    };
    let units = 0;
    for (const ch of text) {
      if (W[ch] !== undefined) units += W[ch];
      else if (ch >= "A" && ch <= "Z")
        units += 700; // caps average
      else if (ch >= "0" && ch <= "9") units += 556;
      else units += 528; // lowercase average
    }
    return (units / 1000) * fontPx;
  }

  /** Google truncates desktop titles around 600px. */
  const SERP_WIDTH_PX = 600;

  const APPROVED: Record<string, string> = {
    Massachusetts: "Massachusetts Fairs & Festivals 2026 — Full Calendar",
    "New Hampshire": "New Hampshire Fairs & Festivals 2026 — Full Calendar",
    Connecticut: "Connecticut Fairs & Festivals 2026 — Full Calendar",
    "Rhode Island": "Rhode Island Fairs & Festivals 2026 — Full Calendar",
    Vermont: "Vermont Fairs & Festivals 2026 — Full Calendar",
    Maine: "Maine Fairs & Festivals 2026 — Full Calendar",
  };

  for (const [state, expected] of Object.entries(APPROVED)) {
    it(`${state} renders the approved copy exactly`, () => {
      expect(buildStateTitle(state, "2026")).toBe(expected);
    });
  }

  it("never carries the 90-char tail that shipped", () => {
    // The specific deviation this ticket was sent back for.
    for (const state of Object.keys(APPROVED)) {
      const t = buildStateTitle(state, "2026");
      expect(t).not.toContain("Find Craft Fairs");
      expect(t).not.toContain("MMATF");
    }
  });

  it("fits SERP width in the OPE-598 TWO-YEAR form, which is 5 chars longer", () => {
    // The width case below pins the single-year form. OPE-598 introduced the
    // span form ("2026\u20132027"), and ALL SIX live pages rendered it on the day
    // it shipped \u2014 so the single-year assertion no longer covers what
    // production actually serves. Measured worst case is Massachusetts at
    // 442px against the 600px budget; this exists so a future copy change that
    // eats the remaining headroom fails here rather than in a SERP.
    for (const state of ["Massachusetts", "New Hampshire"]) {
      const t = buildStateTitle(state, "2026\u20132027");
      const px = approxPixelWidth(t);
      expect(px, `${state} at ${Math.round(px)}px`).toBeLessThan(SERP_WIDTH_PX);
      expect(t).toContain(`${state} Fairs & Festivals`);
      expect(t).toContain("2026\u20132027");
    }
  });

  it("fits SERP width on the two widest states, head term and year intact", () => {
    // Massachusetts and New Hampshire are the long cases at 52 characters.
    for (const state of ["Massachusetts", "New Hampshire"]) {
      const t = buildStateTitle(state, "2026");
      const px = approxPixelWidth(t);
      expect(px, `${state} at ${Math.round(px)}px`).toBeLessThan(SERP_WIDTH_PX);
      // The two things that must survive truncation even if the tail does not.
      expect(approxPixelWidth(`${state} Fairs & Festivals 2026`)).toBeLessThan(SERP_WIDTH_PX);
    }
  });

  it("the old 90-char title did NOT fit — the regression this reverses", () => {
    // Guards the test itself: if approxPixelWidth were broken and returned
    // something tiny, every assertion above would pass vacuously.
    const old =
      "Massachusetts Fairs & Festivals 2026 — Find Craft Fairs, Home Shows, Festivals · MMATF";
    expect(approxPixelWidth(old)).toBeGreaterThan(SERP_WIDTH_PX);
  });

  describe("the year rolls — the sole condition on the approval", () => {
    it("renders next year's title at a simulated 2027", () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2027-03-14T12:00:00Z"));
        // No `year` argument — this is the production call shape.
        expect(buildStateTitle("Massachusetts")).toBe(
          "Massachusetts Fairs & Festivals 2027 — Full Calendar"
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("still rolls years later, so it is not a two-value special case", () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2030-07-01T12:00:00Z"));
        expect(buildStateTitle("Maine")).toContain("2030");
      } finally {
        vi.useRealTimers();
      }
    });

    it("flips at the turn of the year, and flips on LOCAL time", () => {
      // Two things stated here rather than left implied.
      //
      // 1. Late December: the title advertises the CURRENT year right up to
      //    the turn, so for the last weeks it points at a nearly-spent
      //    calendar. Rolling early would invert the problem — promising 2027
      //    while the page lists 2026 events — so this is deliberate.
      //
      // 2. ⚠️ `getFullYear()` reads LOCAL time, and production Workers run
      //    UTC. So the live flip happens at UTC midnight, which is 7pm Eastern
      //    on 31 December: for ~5 hours the six state pages will say 2027
      //    while it is still 2026 in New England. Small, but real, and the
      //    same UTC-vs-local class as OPE-482. Recorded rather than fixed —
      //    pinning the title to an explicit zone is a content decision.
      //
      // Dates below are chosen to be unambiguous in ANY test-runner timezone;
      // an assertion written as `2027-01-01T00:01:00Z` passes in UTC and fails
      // in Eastern, which is how this behaviour surfaced.
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-12-20T12:00:00Z"));
        expect(buildStateTitle("Vermont")).toContain("2026");
        vi.setSystemTime(new Date("2027-01-02T12:00:00Z"));
        expect(buildStateTitle("Vermont")).toContain("2027");
      } finally {
        vi.useRealTimers();
      }
    });

    it("uses local-time year — documents the UTC/local seam", () => {
      // Pins the behaviour so a future change to an explicit timezone is a
      // deliberate edit against a failing test, not a silent shift.
      vi.useFakeTimers();
      try {
        const instant = new Date("2027-01-01T02:00:00Z");
        vi.setSystemTime(instant);
        expect(buildStateTitle("Maine")).toContain(String(instant.getFullYear()));
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
