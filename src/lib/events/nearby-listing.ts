/**
 * OPE-1915 — the `/events` "Within X mi" filter and "Nearest first" sort over
 * the WHOLE filtered list, not the 30 events on the current page.
 *
 * John's ruling (2026-12-27, option B): the visitor's location reaches the
 * server only in a POST body (`/api/events/nearby`), never in a URL, and is
 * neither logged nor stored. This module is the server half: build the same
 * filtered list the page would page through, unpaged, then filter by radius
 * and/or sort by distance, then page.
 *
 *  - Cacheable filters (the common case) run over the OPE-1668 cached set, so
 *    a distance request adds no D1 scan on a warm cache.
 *  - The live filters (free-text `query`, `myEvents`, `favorites`) run the live
 *    query unpaged. A short `query` can match nearly every upcoming event, so
 *    the route rate-limits this branch (`isLiveNearby`).
 *  - `includePast=true` is refused: unpaged, it is the whole events history.
 *
 * An event whose venue has no coordinates has no distance: a radius excludes
 * it, and "nearest" sorts it last (it is not dropped from an unbounded sort).
 */
import type { getCloudflareDb } from "@/lib/cloudflare";
import type { ReadThroughKv } from "@/lib/kv-read-through";
import { haversineDistance } from "@/lib/geo";
import {
  canServeEventsFromCache,
  loadEventsListingCached,
  loadEventsListingLive,
  type EventsListingCard,
  type EventsListingParams,
} from "@/lib/events/events-listing";
import { pageSlice } from "@/lib/events/state-listing-cache";

type ListingDb = ReturnType<typeof getCloudflareDb>;

/** The page size `/events` uses (`limit` in src/app/events/(listing)/page.tsx). */
export const NEARBY_PAGE_SIZE = 30;

export interface DistanceOrigin {
  lat: number;
  lng: number;
}

interface HasVenueCoords {
  id: string;
  venue?: { latitude?: number | null; longitude?: number | null } | null;
}

/**
 * Radius filter and/or nearest-first sort, in the list's existing order
 * otherwise. Pure; the ordering is stable, so equal distances keep the
 * listing's date/id order.
 */
export function applyDistance<T extends HasVenueCoords>(
  rows: readonly T[],
  origin: DistanceOrigin,
  opts: { radiusMiles?: number | null; nearest?: boolean }
): Array<T & { distanceMiles: number | null }> {
  const withDist = rows.map((r) => {
    const lat = r.venue?.latitude;
    const lng = r.venue?.longitude;
    const distanceMiles =
      lat != null && lng != null ? haversineDistance(origin.lat, origin.lng, lat, lng) : null;
    return { ...r, distanceMiles };
  });
  const radius = opts.radiusMiles && opts.radiusMiles > 0 ? opts.radiusMiles : null;
  const kept =
    radius == null
      ? withDist
      : withDist.filter((r) => r.distanceMiles != null && r.distanceMiles <= radius);
  if (!opts.nearest) return kept;
  return kept
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r.distanceMiles ?? Infinity) - (b.r.distanceMiles ?? Infinity) || a.i - b.i)
    .map(({ r }) => r);
}

export type NearbyResult =
  | {
      ok: true;
      events: Array<EventsListingCard & { distanceMiles: number | null }>;
      total: number;
      /** The page actually served — clamped, so a radius chosen on page 4 of
       *  the unfiltered list lands on the last real page, not an empty one. */
      page: number;
    }
  | { ok: false; reason: "include-past-unsupported" };

/** Whether a request takes the (costlier, rate-limited) live branch. */
export function isLiveNearby(params: EventsListingParams): boolean {
  const base = { ...params, sort: params.sort === "nearest" ? undefined : params.sort };
  return !canServeEventsFromCache(base, { isCalendarView: false });
}

export async function loadEventsNearby(
  db: ListingDb,
  kv: ReadThroughKv | null | undefined,
  params: EventsListingParams,
  opts: {
    origin: DistanceOrigin;
    radiusMiles?: number | null;
    nearest: boolean;
    page: number;
    limit: number;
    vendorId?: string;
    favoriteUserId?: string;
    now?: Date;
  }
): Promise<NearbyResult> {
  if (params.includePast === "true") return { ok: false, reason: "include-past-unsupported" };
  const now = opts.now ?? new Date();
  // "nearest" is not a listing sort; the base list stays in its default order.
  const base: EventsListingParams = {
    ...params,
    sort: params.sort === "nearest" ? undefined : params.sort,
  };

  let full: EventsListingCard[];
  if (canServeEventsFromCache(base, { isCalendarView: false })) {
    // isCalendarView = unpaged. No extra D1 on a warm cache.
    full = (
      await loadEventsListingCached(db, kv, base, { page: 1, limit: 0, isCalendarView: true, now })
    ).events;
  } else {
    full = (
      await loadEventsListingLive(db, base, {
        page: 1,
        limit: 0,
        isCalendarView: true,
        includeVendorDays: false,
        vendorId: opts.vendorId,
        favoriteUserId: opts.favoriteUserId,
        now,
      })
    ).events as EventsListingCard[];
  }
  // The card view never carried per-day hours; keep the payload as the page's.
  const cards = full.map((e) => {
    if (!("eventDayHours" in e)) return e;
    const { eventDayHours: _hours, ...rest } = e;
    return rest as EventsListingCard;
  });
  const filtered = applyDistance(cards, opts.origin, {
    radiusMiles: opts.radiusMiles,
    nearest: opts.nearest,
  });
  const lastPage = Math.max(1, Math.ceil(filtered.length / opts.limit));
  const page = Math.min(Math.max(1, opts.page), lastPage);
  return { ok: true, events: pageSlice(filtered, page, opts.limit), total: filtered.length, page };
}
