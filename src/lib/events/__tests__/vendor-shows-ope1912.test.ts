import { describe, it, expect } from "vitest";
import {
  selectVendorShows,
  deadlineStatus,
  type VendorShowSource,
} from "@/lib/events/vendor-shows";
import { normalizePlace, parseTownInput } from "@/lib/locations/lookup-town";

// Noon Eastern on 2027-03-10.
const NOW = new Date("2027-03-10T17:00:00Z");
const AUGUSTA = { lat: 44.3106, lng: -69.7795 };

function ev(over: Partial<VendorShowSource> & { id: string }): VendorShowSource {
  return {
    name: over.id,
    slug: over.id,
    startDate: "2027-05-01T12:00:00Z",
    endDate: "2027-05-02T12:00:00Z",
    categories: '["Craft Fair"]',
    stateCode: null,
    applicationUrl: null,
    applicationDeadline: null,
    vendorFeeMinCents: null,
    vendorFeeMaxCents: null,
    vendorEligibility: "OPEN",
    vendorEligibilityOrg: null,
    commercialVendorsAllowed: null,
    walkInsAllowed: null,
    venue: { name: "Hall", city: "Augusta", state: "ME", latitude: 44.31, longitude: -69.78 },
    ...over,
  };
}

describe("OPE-1912 deadlineStatus", () => {
  it("is open through the whole Eastern deadline day and closed the day after", () => {
    // Stored as midnight UTC of Mar 10 = evening of Mar 9 Eastern → closed on Mar 10.
    expect(deadlineStatus("2027-03-10T00:00:00Z", NOW)).toBe("closed");
    expect(deadlineStatus("2027-03-10T12:00:00Z", NOW)).toBe("open");
    expect(deadlineStatus("2027-03-11T12:00:00Z", NOW)).toBe("open");
    expect(deadlineStatus("2027-03-09T12:00:00Z", NOW)).toBe("closed");
    expect(deadlineStatus(null, NOW)).toBe("unpublished");
  });
});

describe("OPE-1912 selectVendorShows", () => {
  it("never shows a passed deadline as open, and drops its apply link", () => {
    const r = selectVendorShows(
      [
        ev({
          id: "past",
          applicationUrl: "https://x.org/apply",
          applicationDeadline: "2027-03-01T12:00:00Z",
        }),
      ],
      { deadlineOpen: false },
      NOW
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].deadlineStatus).toBe("closed");
    expect(r.rows[0].applyHref).toBeNull();
    // And with the default "hide closed" filter it is excluded and counted.
    const hidden = selectVendorShows(
      [ev({ id: "past", applicationDeadline: "2027-03-01T12:00:00Z" })],
      { deadlineOpen: true },
      NOW
    );
    expect(hidden.rows).toHaveLength(0);
    expect(hidden.excluded.deadlinePassed).toBe(1);
  });

  it("keeps an unpublished deadline under 'deadline not passed' (unknown is not closed)", () => {
    const r = selectVendorShows([ev({ id: "nodl" })], { deadlineOpen: true }, NOW);
    expect(r.rows.map((x) => x.deadlineStatus)).toEqual(["unpublished"]);
  });

  it("reports blank fields as null, never a guessed value", () => {
    const [row] = selectVendorShows([ev({ id: "blank" })], {}, NOW).rows;
    expect(row.fee).toBeNull();
    expect(row.deadline).toBeNull();
    expect(row.applyHref).toBeNull();
    expect(row.commercialVendors).toBe("unknown");
    expect(row.walkIns).toBe("unknown");
  });

  it("formats a stored fee range and treats commercial false as 'no'", () => {
    const [row] = selectVendorShows(
      [
        ev({
          id: "fee",
          vendorFeeMinCents: 7500,
          vendorFeeMaxCents: 12000,
          commercialVendorsAllowed: false,
        }),
      ],
      {},
      NOW
    ).rows;
    expect(row.fee).toBe("$75–$120");
    expect(row.commercialVendors).toBe("no");
  });

  it("max fee: an unpublished fee cannot satisfy it; the low end of a range is compared", () => {
    const r = selectVendorShows(
      [
        ev({ id: "none" }),
        ev({ id: "cheap", vendorFeeMinCents: 5000, vendorFeeMaxCents: 15000 }),
        ev({ id: "dear", vendorFeeMinCents: 20000 }),
      ],
      { maxFeeCents: 10000 },
      NOW
    );
    expect(r.rows.map((x) => x.id)).toEqual(["cheap"]);
    expect(r.excluded.noFeePublished).toBe(1);
    expect(r.excluded.overMaxFee).toBe(1);
  });

  it("excludes INVITATION_ONLY by default and labels MEMBERS_ONLY / JURIED", () => {
    const r = selectVendorShows(
      [
        ev({ id: "inv", vendorEligibility: "INVITATION_ONLY" }),
        ev({ id: "mem", vendorEligibility: "MEMBERS_ONLY", vendorEligibilityOrg: "Guild." }),
        ev({ id: "jur", vendorEligibility: "JURIED", vendorEligibilityOrg: "ignored" }),
      ],
      {},
      NOW
    );
    expect(r.rows.map((x) => [x.id, x.eligibility, x.eligibilityOrg])).toEqual(
      [
        ["jur", "Juried", null],
        ["mem", "Members only", "Guild."],
      ].sort()
    );
    expect(r.excluded.invitationOnly).toBe(1);
    expect(
      selectVendorShows(
        [ev({ id: "inv", vendorEligibility: "INVITATION_ONLY" })],
        { includeInvitationOnly: true },
        NOW
      ).rows
    ).toHaveLength(1);
  });

  it("refuses an unsafe application URL", () => {
    const [row] = selectVendorShows(
      [ev({ id: "js", applicationUrl: "javascript:alert(1)" })],
      {},
      NOW
    ).rows;
    expect(row.applyHref).toBeNull();
    expect(
      selectVendorShows(
        [ev({ id: "js", applicationUrl: "javascript:alert(1)" })],
        { hasApplication: true },
        NOW
      ).rows
    ).toHaveLength(0);
  });

  it("radius: unknown distance is listed without a radius but cannot satisfy one", () => {
    const events = [
      ev({ id: "near" }),
      ev({
        id: "far",
        venue: { name: "H", city: "Boston", state: "MA", latitude: 42.36, longitude: -71.06 },
      }),
      ev({
        id: "nopin",
        venue: { name: "H", city: "Union", state: "ME", latitude: null, longitude: null },
      }),
    ];
    const all = selectVendorShows(events, {}, NOW, AUGUSTA);
    expect(all.rows.map((r) => r.id).sort()).toEqual(["far", "near", "nopin"]);
    expect(all.rows.find((r) => r.id === "nopin")!.distanceMiles).toBeNull();

    const within = selectVendorShows(events, { radiusMiles: 25 }, NOW, AUGUSTA);
    expect(within.rows.map((r) => r.id)).toEqual(["near"]);
    expect(within.excluded.unknownDistance).toBe(1);
    expect(within.excluded.outsideRadius).toBe(1);

    // A radius without an origin filters nothing.
    expect(selectVendorShows(events, { radiusMiles: 25 }, NOW, null).rows).toHaveLength(3);
  });

  it("sorts by distance (unknown last), by deadline (open soonest, closed last), and by date", () => {
    const events = [
      ev({
        id: "a",
        startDate: "2027-06-01T12:00:00Z",
        applicationDeadline: "2027-04-01T12:00:00Z",
        venue: { name: "H", city: "Boston", state: "MA", latitude: 42.36, longitude: -71.06 },
      }),
      ev({
        id: "b",
        startDate: "2027-05-01T12:00:00Z",
        applicationDeadline: "2027-03-20T12:00:00Z",
      }),
      ev({
        id: "c",
        startDate: "2027-04-01T12:00:00Z",
        applicationDeadline: "2027-03-01T12:00:00Z",
        venue: { name: "H", city: "X", state: "ME", latitude: null, longitude: null },
      }),
      ev({ id: "d", startDate: "2027-07-01T12:00:00Z" }),
    ];
    expect(selectVendorShows(events, { sort: "date" }, NOW).rows.map((r) => r.id)).toEqual([
      "c",
      "b",
      "a",
      "d",
    ]);
    expect(selectVendorShows(events, { sort: "deadline" }, NOW).rows.map((r) => r.id)).toEqual([
      "b",
      "a",
      "d",
      "c",
    ]);
    expect(
      selectVendorShows(events, { sort: "distance" }, NOW, AUGUSTA).rows.map((r) => r.id)
    ).toEqual(["b", "d", "a", "c"]);
  });

  it("filters by state (venue first, then the event's state code) and by category", () => {
    const events = [
      ev({ id: "me" }),
      ev({ id: "statewide", venue: null, stateCode: "NH", categories: '["Farmers Market"]' }),
    ];
    expect(selectVendorShows(events, { state: "nh" }, NOW).rows.map((r) => r.id)).toEqual([
      "statewide",
    ]);
    expect(
      selectVendorShows(events, { category: "craft fair" }, NOW).rows.map((r) => r.id)
    ).toEqual(["me"]);
  });

  it("counts what it examined (positive landmark beside every exclusion count)", () => {
    expect(selectVendorShows([ev({ id: "x" }), ev({ id: "y" })], {}, NOW).examined).toBe(2);
  });
});

describe("OPE-1912 town input", () => {
  it("matches the loader's normalizePlace for the alias forms it writes", () => {
    expect(normalizePlace("St. Albans")).toBe("st albans");
    expect(normalizePlace("  Bar  Harbor ")).toBe("bar harbor");
    expect(normalizePlace("Lubec’s")).toBe("lubecs");
  });

  it("parses 'Town, ST' and 'Town ST'; rejects non-New-England or missing states", () => {
    expect(parseTownInput("Augusta, ME")).toEqual({ name: "Augusta", state: "ME" });
    expect(parseTownInput("bar harbor me")).toEqual({ name: "bar harbor", state: "ME" });
    expect(parseTownInput("Albany, NY")).toBeNull();
    expect(parseTownInput("Augusta")).toBeNull();
  });
});
