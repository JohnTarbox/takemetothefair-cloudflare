/**
 * OPE-1912 — the vendor view of upcoming shows (`/for-vendors/shows`).
 *
 * Pure selection over the cached upcoming-events set (OPE-1668), so the page
 * adds no listing scan of its own. Every label here is read from a stored
 * column; a blank column renders as "not published", never as a guess:
 *
 *  - fee      — `vendor_fee_min_cents` / `vendor_fee_max_cents` only.
 *  - deadline — `application_deadline`, compared as an Eastern calendar day.
 *               A passed deadline is CLOSED and is never shown as open.
 *  - apply    — `application_url`, only through `safeHref` (no javascript:).
 *  - commercial vendors — `commercial_vendors_allowed`; null reads "unknown".
 *  - eligibility — INVITATION_ONLY is excluded by default (no open
 *               application); MEMBERS_ONLY and JURIED are labelled.
 *
 * Distance uses the one shared helper (`src/lib/geo.ts`) that `/events` also
 * uses, so OPE-1915 can build its server-side filter on the same function.
 * Events whose venue has no coordinates stay in the list as "distance
 * unknown" unless a radius is set — a radius is a claim about distance, and an
 * unknown distance cannot satisfy it.
 */
import { safeHref } from "@takemetothefair/utils";
import { haversineDistance } from "@/lib/geo";
import { easternDateStr } from "@/lib/events/days-filter";
import { formatBoothFee } from "@/lib/events/vendor-call";
import { parseJsonArray } from "@/types";

/** The card fields this view reads — a subset of `EventsListingCard`. */
export interface VendorShowSource {
  id: string;
  name: string;
  slug: string;
  startDate: Date | string | null;
  endDate: Date | string | null;
  publicStartDate?: Date | string | null;
  publicEndDate?: Date | string | null;
  categories: string | null;
  stateCode?: string | null;
  applicationUrl: string | null;
  applicationDeadline: Date | string | null;
  vendorFeeMinCents: number | null;
  vendorFeeMaxCents: number | null;
  vendorEligibility: string | null;
  vendorEligibilityOrg: string | null;
  commercialVendorsAllowed: boolean | null;
  walkInsAllowed: boolean | null;
  venue: {
    name: string | null;
    city: string | null;
    state: string | null;
    latitude?: number | null;
    longitude?: number | null;
  } | null;
}

export type VendorShowSort = "date" | "deadline" | "distance";
export type DeadlineStatus = "open" | "closed" | "unpublished";
export type EligibilityLabel = "Members only" | "Juried" | null;

export interface VendorShowFilters {
  /** Only shows with an application link. */
  hasApplication?: boolean;
  /** Drop shows whose deadline has passed (unpublished deadlines stay). */
  deadlineOpen?: boolean;
  /** Two-letter state; matches the venue state, else the event's state code. */
  state?: string;
  /** Category, matched case-insensitively against the event's categories. */
  category?: string;
  /** Maximum booth fee in cents. A show with no published fee cannot satisfy it. */
  maxFeeCents?: number;
  /** Miles from `origin`. Ignored without an origin. */
  radiusMiles?: number;
  /** Include INVITATION_ONLY shows (excluded by default). */
  includeInvitationOnly?: boolean;
  sort?: VendorShowSort;
}

export interface VendorShowRow {
  id: string;
  name: string;
  slug: string;
  startDate: string | null;
  endDate: string | null;
  city: string | null;
  state: string | null;
  venueName: string | null;
  fee: string | null;
  deadline: string | null;
  deadlineStatus: DeadlineStatus;
  applyHref: string | null;
  eligibility: EligibilityLabel;
  eligibilityOrg: string | null;
  commercialVendors: "yes" | "no" | "unknown";
  walkIns: "yes" | "no" | "unknown";
  distanceMiles: number | null;
}

export interface VendorShowResult {
  rows: VendorShowRow[];
  /** How many shows each filter removed, so an empty list explains itself. */
  excluded: {
    invitationOnly: number;
    noApplication: number;
    deadlinePassed: number;
    noFeePublished: number;
    overMaxFee: number;
    unknownDistance: number;
    outsideRadius: number;
    state: number;
    category: number;
  };
  /** Size of the set the filters ran over (the positive landmark). */
  examined: number;
}

function toIso(d: Date | string | null | undefined): string | null {
  if (d == null) return null;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Open while the deadline's Eastern calendar day is today or later. */
export function deadlineStatus(
  deadline: Date | string | null | undefined,
  now: Date
): DeadlineStatus {
  const iso = toIso(deadline);
  if (!iso) return "unpublished";
  return easternDateStr(new Date(iso)) >= easternDateStr(now) ? "open" : "closed";
}

function triState(v: boolean | null | undefined): "yes" | "no" | "unknown" {
  if (v === true) return "yes";
  if (v === false) return "no";
  return "unknown";
}

function eligibilityLabel(v: string | null): EligibilityLabel {
  if (v === "MEMBERS_ONLY") return "Members only";
  if (v === "JURIED") return "Juried";
  return null;
}

export function selectVendorShows(
  events: readonly VendorShowSource[],
  filters: VendorShowFilters,
  now: Date,
  origin: { lat: number; lng: number } | null = null
): VendorShowResult {
  const excluded: VendorShowResult["excluded"] = {
    invitationOnly: 0,
    noApplication: 0,
    deadlinePassed: 0,
    noFeePublished: 0,
    overMaxFee: 0,
    unknownDistance: 0,
    outsideRadius: 0,
    state: 0,
    category: 0,
  };
  const wantState = filters.state?.trim().toUpperCase() || null;
  const wantCategory = filters.category?.trim().toLowerCase() || null;
  const radius =
    origin && filters.radiusMiles && filters.radiusMiles > 0 ? filters.radiusMiles : null;

  const rows: VendorShowRow[] = [];
  for (const e of events) {
    if (e.vendorEligibility === "INVITATION_ONLY" && !filters.includeInvitationOnly) {
      excluded.invitationOnly++;
      continue;
    }
    const state = (e.venue?.state || e.stateCode || "").toUpperCase() || null;
    if (wantState && state !== wantState) {
      excluded.state++;
      continue;
    }
    if (
      wantCategory &&
      !parseJsonArray(e.categories).some((c) => c.toLowerCase() === wantCategory)
    ) {
      excluded.category++;
      continue;
    }
    const applyHref = e.applicationUrl ? (safeHref(e.applicationUrl) ?? null) : null;
    if (filters.hasApplication && !applyHref) {
      excluded.noApplication++;
      continue;
    }
    const dStatus = deadlineStatus(e.applicationDeadline, now);
    if (filters.deadlineOpen && dStatus === "closed") {
      excluded.deadlinePassed++;
      continue;
    }
    if (filters.maxFeeCents != null) {
      const low = e.vendorFeeMinCents ?? e.vendorFeeMaxCents;
      if (low == null) {
        excluded.noFeePublished++;
        continue;
      }
      if (low > filters.maxFeeCents) {
        excluded.overMaxFee++;
        continue;
      }
    }
    let distanceMiles: number | null = null;
    const lat = e.venue?.latitude;
    const lng = e.venue?.longitude;
    if (origin && lat != null && lng != null) {
      distanceMiles = haversineDistance(origin.lat, origin.lng, lat, lng);
    }
    if (radius != null) {
      if (distanceMiles == null) {
        excluded.unknownDistance++;
        continue;
      }
      if (distanceMiles > radius) {
        excluded.outsideRadius++;
        continue;
      }
    }
    rows.push({
      id: e.id,
      name: e.name,
      slug: e.slug,
      startDate: toIso(e.publicStartDate ?? e.startDate),
      endDate: toIso(e.publicEndDate ?? e.endDate),
      city: e.venue?.city || null,
      state,
      venueName: e.venue?.name || null,
      fee: formatBoothFee(e.vendorFeeMinCents, e.vendorFeeMaxCents),
      deadline: toIso(e.applicationDeadline),
      deadlineStatus: dStatus,
      // A closed deadline keeps its link off: the row must not read as open.
      applyHref: dStatus === "closed" ? null : applyHref,
      eligibility: eligibilityLabel(e.vendorEligibility),
      eligibilityOrg:
        e.vendorEligibility === "MEMBERS_ONLY" ? e.vendorEligibilityOrg?.trim() || null : null,
      commercialVendors: triState(e.commercialVendorsAllowed),
      walkIns: triState(e.walkInsAllowed),
      distanceMiles,
    });
  }

  const sort = filters.sort ?? "date";
  const byDate = (a: VendorShowRow, b: VendorShowRow) =>
    (a.startDate ?? "9999").localeCompare(b.startDate ?? "9999") || a.id.localeCompare(b.id);
  if (sort === "deadline") {
    // Open deadlines soonest first; then unpublished; closed last.
    const rank = { open: 0, unpublished: 1, closed: 2 } as const;
    rows.sort(
      (a, b) =>
        rank[a.deadlineStatus] - rank[b.deadlineStatus] ||
        (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999") ||
        byDate(a, b)
    );
  } else if (sort === "distance" && origin) {
    rows.sort(
      (a, b) => (a.distanceMiles ?? Infinity) - (b.distanceMiles ?? Infinity) || byDate(a, b)
    );
  } else {
    rows.sort(byDate);
  }
  return { rows, excluded, examined: events.length };
}
