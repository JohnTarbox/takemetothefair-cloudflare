/**
 * OPE-1290 — two candidates pass ONLY when the top one is exactly the stored
 * address. Runs through the real Google-reply parser (fetch is stubbed), so a
 * component read from the wrong place fails here and not in production.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { geocodeAddressDetailed } from "../../google-maps";
import { judge, type VenueForGeocode } from "../geocode-decision";

afterEach(() => vi.unstubAllGlobals());

/** Shaped like `dd7c30cb`, the venue this rule exists for. */
const venue = (over: Partial<VenueForGeocode> = {}): VenueForGeocode => ({
  id: "dd7c30cb",
  name: "Hilton Garden Inn Freeport Downtown",
  address: "5 Park Street",
  city: "Freeport",
  state: "ME",
  zip: "04032",
  latitude: null,
  longitude: null,
  ...over,
});

interface TopHit {
  number?: string | null;
  route?: [string, string];
  zip?: string;
  partial?: boolean;
  locationType?: string;
  count?: number;
}

async function judged(v: VenueForGeocode, top: TopHit = {}) {
  const number = top.number === undefined ? "5" : top.number;
  const [long_name, short_name] = top.route ?? ["Park Street", "Park St"];
  const zip = top.zip ?? "04032";
  const hit = {
    geometry: {
      location: { lat: 43.8556, lng: -70.1026 },
      location_type: top.locationType ?? "ROOFTOP",
    },
    place_id: "ChIJtop",
    // Google can lead with a premise name; the rule must not read this string.
    formatted_address: `Hilton Garden Inn, ${number ?? ""} ${short_name}, Freeport, ME ${zip}, USA`,
    partial_match: top.partial,
    address_components: [
      ...(number ? [{ long_name: number, short_name: number, types: ["street_number"] }] : []),
      { long_name, short_name, types: ["route"] },
      { long_name: zip, short_name: zip, types: ["postal_code"] },
    ],
  };
  const other = { ...hit, place_id: "ChIJother" };
  const results = [hit, ...Array.from({ length: (top.count ?? 2) - 1 }, () => other)];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ status: "OK", results })))
  );
  const detail = await geocodeAddressDetailed("x", "Freeport", "ME", "04032", "key");
  expect(detail?.candidateCount).toBe(top.count ?? 2);
  return judge(v, detail);
}

describe("two candidates, top one is the stored address (OPE-1290)", () => {
  it("passes, with the top candidate's pin", async () => {
    const out = await judged(venue());
    expect(out.status).toBe("ok");
    expect(out.after).toEqual({ lat: 43.8556, lng: -70.1026, place_id: "ChIJtop" });
  });

  it.each([
    ["abbreviated street", { address: "5 Park St." }],
    ["whole address in one field", { address: "5 Park St, Freeport, ME 04032" }],
    ["ZIP+4", { zip: "04032-1234" }],
  ])("passes for %s", async (_label, over) => {
    expect((await judged(venue(over))).status).toBe("ok");
  });
});

describe("two candidates still refuse when any part differs (OPE-1290)", () => {
  it.each<[string, Partial<VenueForGeocode>, TopHit]>([
    ["a different number on the same street", {}, { number: "15" }],
    ["no street number at all", {}, { number: null }],
    ["a different street", {}, { route: ["Main Street", "Main St"] }],
    ["the same name, different street type", {}, { route: ["Park Avenue", "Park Ave"] }],
    ["a different ZIP", {}, { zip: "04033" }],
    ["no stored ZIP", { zip: null }, {}],
    ["no ZIP on either side", { zip: "" }, { zip: "" }],
  ])("%s", async (_label, over, top) => {
    const out = await judged(venue(over), top);
    expect(out.status).toBe("low-confidence");
    expect(out.error).toBe("2 candidates");
    expect(out.after.lat).toBeNull();
  });

  it("three candidates refuse even on an exact match — the approval was for two", async () => {
    expect((await judged(venue(), { count: 3 })).error).toBe("3 candidates");
  });

  it("any second objection still refuses, and both reasons are reported", async () => {
    expect((await judged(venue(), { partial: true })).error).toBe("2 candidates, partial match");
    expect((await judged(venue(), { locationType: "APPROXIMATE" })).error).toBe(
      "2 candidates, location_type=APPROXIMATE"
    );
  });
});
