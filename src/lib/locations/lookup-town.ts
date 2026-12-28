/**
 * OPE-1912 — resolve a typed New England town to coordinates, from OPE-425's
 * Census-seeded `locations` table (John's decision 2-A, 2026-12-27).
 *
 * Exact match only, through `location_aliases` (which holds every canonical
 * name plus its Saint/St. variant and the hand-verified village names). The
 * input is normalized with the SAME transform the loader used to write the
 * aliases (`normalizePlace` in scripts/load-locations.mjs) — if the two
 * disagree, every lookup silently misses. No fuzzy matching: a wrong town
 * would put a wrong distance on every row, which is worse than asking the
 * visitor to pick a nearby town.
 *
 * One indexed read per lookup (`idx_location_aliases_unique` on state+alias).
 * When that finds nothing, one more single-row read tells "table not loaded
 * yet" apart from "no such town", so the page never claims a town doesn't
 * exist when the truth is that the table is empty.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { locations, locationAliases } from "@/lib/db/schema";
import type { getCloudflareDb } from "@/lib/cloudflare";

type Db = ReturnType<typeof getCloudflareDb>;

export const NEW_ENGLAND_STATES = ["CT", "MA", "ME", "NH", "RI", "VT"] as const;

/** Must stay identical to `normalizePlace` in scripts/load-locations.mjs. */
export function normalizePlace(s: string): string {
  return (s || "").toLowerCase().replace(/['’.]/g, "").replace(/\s+/g, " ").trim();
}

/** Same name once normalized, treating a leading "St " as "Saint ". */
function samePlaceName(a: string, b: string): boolean {
  const key = (x: string) => normalizePlace(x).replace(/^st /, "saint ");
  return key(a) === key(b);
}

/** "Augusta, ME" / "augusta me" → { name, state }; null if no state given. */
export function parseTownInput(input: string): { name: string; state: string } | null {
  const m = input.trim().match(/^(.+?)[,\s]+([A-Za-z]{2})$/);
  if (!m) return null;
  const state = m[2].toUpperCase();
  if (!(NEW_ENGLAND_STATES as readonly string[]).includes(state)) return null;
  const name = m[1].trim();
  return name ? { name, state } : null;
}

export type TownLookup =
  | {
      status: "found";
      name: string;
      state: string;
      lat: number;
      lng: number;
      /**
       * OPE-1925: set when the typed name is a VILLAGE alias of `name` (e.g.
       * Oquossoc → Rangeley). There is no village point in `locations`, so the
       * distance is from the parent town's centre and the page says so.
       */
      village: string | null;
    }
  | { status: "not_found" }
  | { status: "unavailable" }
  | { status: "invalid" };

export async function lookupTown(db: Db, input: string): Promise<TownLookup> {
  const parsed = parseTownInput(input);
  if (!parsed) return { status: "invalid" };
  const rows = await db
    .select({
      name: locations.name,
      state: locations.state,
      lat: locations.latitude,
      lng: locations.longitude,
      aliasType: locationAliases.aliasType,
    })
    .from(locationAliases)
    .innerJoin(locations, eq(locations.id, locationAliases.locationId))
    .where(
      and(
        eq(locationAliases.state, parsed.state),
        eq(locationAliases.alias, normalizePlace(parsed.name))
      )
    )
    // A municipality beats a same-named village inside it.
    .orderBy(desc(locations.isDenominatorEligible))
    .limit(1);
  const hit = rows[0];
  if (hit && hit.lat != null && hit.lng != null) {
    return {
      status: "found",
      name: hit.name,
      state: hit.state,
      lat: hit.lat,
      lng: hit.lng,
      // A Census village (CDP) is its OWN `locations` row with its own point,
      // and its own name is stored as a "village" alias too — that is not a
      // borrowed centre. Only a village alias naming a DIFFERENT place is.
      village:
        hit.aliasType === "village" && !samePlaceName(parsed.name, hit.name) ? parsed.name : null,
    };
  }
  const any = await db
    .select({ one: sql<number>`1` })
    .from(locations)
    .limit(1);
  return any.length === 0 ? { status: "unavailable" } : { status: "not_found" };
}
