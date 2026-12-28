/**
 * OPE-1925 — follow-ups from the OPE-1912 review of `/for-vendors/shows`:
 *  1. stored `event_applications` routes fill blank application fields,
 *  2. `lookupTown` against a real (in-memory SQLite) fixture, plus a drift
 *     check between `normalizePlace` and the loader's copy,
 *  3. URL edge cases (sub-cent fee, page past the end, distance sort with no
 *     town, the invitation-only toggle),
 *  4. a village alias says it measures from its parent town's centre.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "@/lib/db/schema";
import {
  applicationHref,
  clampPage,
  effectiveSort,
  parseVendorShowsQuery,
  selectVendorShows,
  type VendorApplicationRoute,
  type VendorShowSource,
} from "@/lib/events/vendor-shows";
import { lookupTown, normalizePlace } from "@/lib/locations/lookup-town";

// Noon Eastern on 2027-03-10.
const NOW = new Date("2027-03-10T17:00:00Z");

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

const route = (over: Partial<VendorApplicationRoute>): VendorApplicationRoute => ({
  url: null,
  contactEmail: null,
  closesAt: null,
  ...over,
});

describe("OPE-1925 item 1: stored application routes", () => {
  it("fills a blank application link from the route", () => {
    const r = selectVendorShows(
      [ev({ id: "a" })],
      {},
      NOW,
      null,
      new Map([["a", route({ url: "https://fair.org/vendors" })]])
    );
    expect(r.rows[0].applyHref).toBe("https://fair.org/vendors");
  });

  it("keeps the event's own link when both exist", () => {
    expect(
      applicationHref("https://own.org/apply", route({ url: "https://route.org/apply" }))
    ).toBe("https://own.org/apply");
  });

  it("turns an email-only route into a mailto link, and refuses a junk one", () => {
    expect(applicationHref(null, route({ contactEmail: "vendors@fair.org" }))).toBe(
      "mailto:vendors@fair.org"
    );
    expect(applicationHref(null, route({ contactEmail: "not an email" }))).toBeNull();
    expect(applicationHref(null, route({ url: "javascript:alert(1)" }))).toBeNull();
  });

  it("a route marked FULL or CLOSED never supplies a link; WAITLIST still does", () => {
    const url = "https://fair.org/vendors";
    expect(applicationHref(null, route({ url, capacityStatus: "CLOSED" }))).toBeNull();
    expect(
      applicationHref(null, route({ contactEmail: "v@fair.org", capacityStatus: "FULL" }))
    ).toBeNull();
    expect(applicationHref(null, route({ url, capacityStatus: "WAITLIST" }))).toBe(url);
    expect(applicationHref(null, route({ url, capacityStatus: "UNKNOWN" }))).toBe(url);
    // The event's own link is the organizer's current word and is not hidden.
    expect(applicationHref("https://own.org/a", route({ capacityStatus: "CLOSED" }))).toBe(
      "https://own.org/a"
    );
  });

  it("uses the route's closes_at as the deadline, so a passed one reads closed", () => {
    const r = selectVendorShows(
      [ev({ id: "a", applicationUrl: "https://x.org/apply" })],
      { deadlineOpen: false },
      NOW,
      null,
      // 23:59:59 Eastern on 2027-03-01 (the stored closes_at convention).
      new Map([["a", route({ closesAt: "2027-03-02T04:59:59Z" })]])
    );
    expect(r.rows[0].deadlineStatus).toBe("closed");
    expect(r.rows[0].applyHref).toBeNull();
    expect(r.rows[0].deadline).toBe("2027-03-02T04:59:59.000Z");
  });

  it("without a route, the event's own deadline still decides", () => {
    const r = selectVendorShows(
      [ev({ id: "a", applicationDeadline: "2027-04-01T12:00:00Z" })],
      {},
      NOW
    );
    expect(r.rows[0].deadlineStatus).toBe("open");
  });
});

describe("OPE-1925 item 3: URL edge cases", () => {
  it("ignores a fee cap that rounds below one cent", () => {
    expect(parseVendorShowsQuery({ maxFee: "0.004" }).maxFeeCents).toBeUndefined();
    expect(parseVendorShowsQuery({ maxFee: "0" }).maxFeeCents).toBeUndefined();
    expect(parseVendorShowsQuery({ maxFee: "-5" }).maxFeeCents).toBeUndefined();
    expect(parseVendorShowsQuery({ maxFee: "abc" }).maxFeeCents).toBeUndefined();
    expect(parseVendorShowsQuery({ maxFee: "0.5" }).maxFeeCents).toBe(50);
    expect(parseVendorShowsQuery({ maxFee: "25" }).maxFeeCents).toBe(2500);
  });

  it("a sub-cent cap does not hide shows that publish a fee", () => {
    const q = parseVendorShowsQuery({ maxFee: "0.004" });
    const r = selectVendorShows(
      [ev({ id: "a", vendorFeeMinCents: 5000 })],
      { maxFeeCents: q.maxFeeCents },
      NOW
    );
    expect(r.rows).toHaveLength(1);
  });

  it("clamps a page past the end to the last page", () => {
    expect(clampPage(99, 120, 50)).toEqual({ page: 3, totalPages: 3 });
    expect(clampPage(2, 0, 50)).toEqual({ page: 1, totalPages: 1 });
    expect(clampPage(1, 120, 50)).toEqual({ page: 1, totalPages: 3 });
    expect(parseVendorShowsQuery({ page: "-3" }).page).toBe(1);
    expect(parseVendorShowsQuery({ page: "2.9" }).page).toBe(2);
    expect(parseVendorShowsQuery({ page: "x" }).page).toBe(1);
  });

  it("distance sort with no town falls back to date order", () => {
    expect(effectiveSort("distance", false)).toBe("date");
    expect(effectiveSort("distance", true)).toBe("distance");
    expect(effectiveSort("deadline", false)).toBe("deadline");
    const q = parseVendorShowsQuery({ sort: "distance" });
    const r = selectVendorShows(
      [
        ev({ id: "late", startDate: "2027-06-01T12:00:00Z" }),
        ev({ id: "early", startDate: "2027-04-01T12:00:00Z" }),
      ],
      { sort: effectiveSort(q.sort, false) },
      NOW
    );
    expect(r.rows.map((x) => x.id)).toEqual(["early", "late"]);
  });

  it("invitation-only shows are hidden by default and shown, labelled, on request", () => {
    const shows = [ev({ id: "inv", vendorEligibility: "INVITATION_ONLY" })];
    const hidden = selectVendorShows(shows, parseVendorShowsQuery({}), NOW);
    expect(hidden.rows).toHaveLength(0);
    expect(hidden.excluded.invitationOnly).toBe(1);
    const q = parseVendorShowsQuery({ invite: "1" });
    expect(q.includeInvitationOnly).toBe(true);
    const shown = selectVendorShows(shows, q, NOW);
    expect(shown.rows).toHaveLength(1);
    expect(shown.rows[0].eligibility).toBe("Invitation only");
  });

  it("parses the rest of the form and drops an unknown radius", () => {
    const q = parseVendorShowsQuery({
      town: " Augusta, ME ",
      radius: "37",
      state: "me",
      apply: "1",
      closed: "1",
      sort: "deadline",
    });
    expect(q).toMatchObject({
      town: "Augusta, ME",
      radiusMiles: undefined,
      state: "ME",
      hasApplication: true,
      deadlineOpen: false,
      sort: "deadline",
    });
    expect(parseVendorShowsQuery({ radius: "25" }).radiusMiles).toBe(25);
  });
});

// ── item 2 + 4: lookupTown against a fixture table ─────────────────────────

const SCHEMA_SQL = `
  CREATE TABLE locations (
    id TEXT PRIMARY KEY, state TEXT NOT NULL, county TEXT, county_note TEXT,
    county_vintage TEXT, name TEXT NOT NULL, type TEXT NOT NULL,
    is_denominator_eligible INTEGER NOT NULL DEFAULT 1, parent_location_id TEXT,
    population INTEGER, population_year INTEGER, latitude REAL, longitude REAL
  );
  CREATE TABLE location_aliases (
    id TEXT PRIMARY KEY, location_id TEXT NOT NULL, alias TEXT NOT NULL,
    state TEXT NOT NULL, alias_type TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX idx_location_aliases_unique ON location_aliases (state, alias);
`;

let raw: InstanceType<typeof Database>;
type LookupDb = Parameters<typeof lookupTown>[0];
let db: LookupDb;

function place(id: string, name: string, state: string, type: string, lat: number, lng: number) {
  raw
    .prepare(
      "INSERT INTO locations (id,state,name,type,is_denominator_eligible,latitude,longitude) VALUES (?,?,?,?,?,?,?)"
    )
    .run(id, state, name, type, type === "village_cdp" ? 0 : 1, lat, lng);
}
function alias(id: string, locationId: string, a: string, state: string, type: string) {
  raw
    .prepare(
      "INSERT INTO location_aliases (id,location_id,alias,state,alias_type,created_at) VALUES (?,?,?,?,?,0)"
    )
    .run(id, locationId, a, state, type);
}

describe("OPE-1925 item 2/4: lookupTown on a fixture", () => {
  beforeEach(() => {
    raw = new Database(":memory:");
    raw.exec(SCHEMA_SQL);
    db = drizzle(raw, { schema }) as unknown as LookupDb;
  });

  function seed() {
    place("aug", "Augusta", "ME", "city", 44.31, -69.78);
    alias("a1", "aug", "augusta", "ME", "postal");
    place("rang", "Rangeley", "ME", "town", 44.96, -70.64);
    alias("a2", "rang", "rangeley", "ME", "postal");
    // Hand-verified village alias (data/ne-location-aliases.tsv): no point of its own.
    alias("a3", "rang", "oquossoc", "ME", "village");
    // A Census village (CDP): its own row and point; its name is a "village" alias too.
    place("cdp", "St. Johnsbury Center", "VT", "village_cdp", 44.45, -72.0);
    alias("a4", "cdp", "st johnsbury center", "VT", "village");
    alias("a5", "cdp", "saint johnsbury center", "VT", "village");
    place("salb", "St. Albans", "VT", "city", 44.81, -73.08);
    alias("a6", "salb", "st albans", "VT", "postal");
    alias("a7", "salb", "saint albans", "VT", "abbreviation");
  }

  it("finds a town through its normalized alias", async () => {
    seed();
    await expect(lookupTown(db, "augusta,  me")).resolves.toMatchObject({
      status: "found",
      name: "Augusta",
      state: "ME",
      lat: 44.31,
      lng: -69.78,
      village: null,
    });
    await expect(lookupTown(db, "Saint Albans, VT")).resolves.toMatchObject({
      status: "found",
      name: "St. Albans",
      village: null,
    });
  });

  it("a village alias resolves to its parent town and says so", async () => {
    seed();
    await expect(lookupTown(db, "Oquossoc, ME")).resolves.toMatchObject({
      status: "found",
      name: "Rangeley",
      lat: 44.96,
      village: "Oquossoc",
    });
  });

  it("a Census village measures from its own point, so it is not flagged", async () => {
    seed();
    await expect(lookupTown(db, "Saint Johnsbury Center, VT")).resolves.toMatchObject({
      status: "found",
      name: "St. Johnsbury Center",
      lat: 44.45,
      village: null,
    });
  });

  it("tells 'no such town' apart from 'table not loaded'", async () => {
    await expect(lookupTown(db, "Augusta, ME")).resolves.toEqual({ status: "unavailable" });
    seed();
    await expect(lookupTown(db, "Gotham, ME")).resolves.toEqual({ status: "not_found" });
    // Right name, wrong state: aliases are per state.
    await expect(lookupTown(db, "Augusta, VT")).resolves.toEqual({ status: "not_found" });
    await expect(lookupTown(db, "Augusta")).resolves.toEqual({ status: "invalid" });
    await expect(lookupTown(db, "Augusta, NY")).resolves.toEqual({ status: "invalid" });
  });
});

describe("OPE-1925 item 2: normalizePlace matches the loader that wrote the aliases", () => {
  // The loader (scripts/load-locations.mjs) runs on import, so its function is
  // read from source and evaluated on its own. If the two ever disagree, every
  // lookup of an affected name silently misses.
  const src = readFileSync(resolve(__dirname, "../../../../scripts/load-locations.mjs"), "utf8");
  const m = src.match(/export function normalizePlace\(s\) \{[\s\S]*?\n\}/);

  it("finds the loader's function (positive landmark)", () => {
    expect(m, "normalizePlace not found in scripts/load-locations.mjs").not.toBeNull();
  });

  it("gives the same answer on every awkward spelling", () => {
    const body = m![0].replace(/^export function normalizePlace\(s\) /, "");
    const loaderNormalize = new Function("s", body) as (s: string) => string;
    const corpus = [
      "Augusta",
      "  St. Albans  ",
      "Saint  Albans",
      "Coeur d’Alene",
      "O'Brien's Corner",
      "Martha's   Vineyard",
      "MANCHESTER-BY-THE-SEA",
      "Ste. Agathe",
      "Montréal",
      "Washington\tDepot",
      "",
      "...",
    ];
    for (const s of corpus) {
      expect(normalizePlace(s), JSON.stringify(s)).toBe(loaderNormalize(s));
    }
  });
});
