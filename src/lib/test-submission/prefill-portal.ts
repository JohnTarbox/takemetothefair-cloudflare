/**
 * OPE-1625 phase 2, piece 2 — what the "Start from a flyer or link" box read →
 * the promoter portal event form's fields.
 *
 * Pure. Only fields we actually read are returned, so a fill never blanks out
 * something the promoter already typed. The portal picks its venue from a list
 * (no free-text venue), so the venue is filled only on an exact name match
 * against that list; otherwise the name we read is returned as a note for the
 * person to pick or add.
 */
import type { ExtractedEventData } from "@/lib/url-import/types";

/** The portal form's text/boolean fields this mapper can fill. */
export type PortalPrefillField =
  | "name"
  | "description"
  | "venueId"
  | "isStatewide"
  | "stateCode"
  | "startDate"
  | "startTime"
  | "endDate"
  | "endTime"
  | "categories"
  | "ticketUrl"
  | "ticketPriceMin"
  | "ticketPriceMax"
  | "imageUrl"
  | "vendorFeeMin"
  | "vendorFeeMax"
  | "vendorFeeNotes"
  | "indoorOutdoor"
  | "estimatedAttendance"
  | "applicationDeadline"
  | "applicationUrl"
  | "applicationInstructions"
  | "walkInsAllowed";

export interface PortalVenueOption {
  id: string;
  name: string;
  city: string;
  state: string;
}

export interface PortalPrefill {
  patch: Partial<Record<PortalPrefillField, string | boolean>>;
  /** The fields in `patch`, in form order — the ones to tag and highlight. */
  filled: PortalPrefillField[];
  /** "Blue Hill Fairgrounds, Blue Hill, ME" when we read a venue we could not pick. */
  venueNote: string | null;
}

const key = (s: string | null | undefined) =>
  (s ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;

export function matchVenue(
  e: Pick<ExtractedEventData, "venueName" | "venueCity" | "venueState">,
  venues: ReadonlyArray<PortalVenueOption>
): PortalVenueOption | null {
  const name = key(e.venueName);
  if (!name) return null;
  const hits = venues.filter(
    (v) =>
      key(v.name) === name &&
      (!e.venueCity || key(v.city) === key(e.venueCity)) &&
      (!e.venueState || v.state.toUpperCase() === e.venueState.toUpperCase())
  );
  // Two venues with the same name in the same town: let the person choose.
  return hits.length === 1 ? hits[0] : null;
}

export function extractedToPortalPrefill(
  e: ExtractedEventData,
  venues: ReadonlyArray<PortalVenueOption>
): PortalPrefill {
  const patch: PortalPrefill["patch"] = {};
  const str = (f: PortalPrefillField, v: string | null | undefined, re?: RegExp) => {
    const t = v?.trim();
    if (t && (!re || re.test(t))) patch[f] = t;
  };
  const num = (f: PortalPrefillField, v: number | null | undefined) => {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) patch[f] = String(v);
  };

  str("name", e.name);
  str("description", e.description);
  let venueNote: string | null = null;
  if (e.isStatewide) {
    patch.isStatewide = true;
    str("stateCode", e.stateCode?.toUpperCase(), /^[A-Z]{2}$/);
  } else if (e.venueName?.trim()) {
    const v = matchVenue(e, venues);
    if (v) patch.venueId = v.id;
    else
      venueNote = [e.venueName, e.venueCity, e.venueState]
        .map((s) => s?.trim())
        .filter(Boolean)
        .join(", ");
  }
  str("startDate", e.startDate, DATE);
  str("startTime", e.startTime, TIME);
  str("endDate", e.endDate ?? e.startDate, DATE);
  str("endTime", e.endTime, TIME);
  if (e.categories?.length) patch.categories = e.categories.join(", ");
  str("ticketUrl", e.ticketUrl);
  num("ticketPriceMin", e.ticketPriceMin);
  num("ticketPriceMax", e.ticketPriceMax);
  str("imageUrl", e.imageUrl);
  num("vendorFeeMin", e.vendorFeeMin);
  num("vendorFeeMax", e.vendorFeeMax);
  str("vendorFeeNotes", e.vendorFeeNotes);
  if (e.indoorOutdoor) patch.indoorOutdoor = e.indoorOutdoor;
  num("estimatedAttendance", e.estimatedAttendance);
  str("applicationDeadline", e.applicationDeadline, DATE);
  str("applicationUrl", e.applicationUrl);
  str("applicationInstructions", e.applicationInstructions);
  if (e.walkInsAllowed === true) patch.walkInsAllowed = true;

  return { patch, filled: Object.keys(patch) as PortalPrefillField[], venueNote };
}
