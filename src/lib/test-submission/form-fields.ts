/**
 * OPE-1625 phase 2, piece 1 — turn what a person has typed into the suggest
 * form or the promoter portal's event form into the `fields` that
 * `POST /api/v1/preview-event` takes (the OPE-1618 template keys).
 *
 * Pure. Blank values are left out, and every value is cut to the endpoint's own
 * per-field limit (500; description 5000), so a long form never earns a 422
 * that the person cannot see the reason for.
 */
import type { Cells } from "./engine";

const LIMIT = 500;
const DESCRIPTION_LIMIT = 5000;

function put(out: Cells, key: keyof Cells, value: string | number | null | undefined) {
  if (value === null || value === undefined) return;
  const s = String(value).trim();
  if (!s) return;
  out[key] = s.slice(0, key === "description" ? DESCRIPTION_LIMIT : LIMIT);
}

function hours(start: string | null | undefined, end: string | null | undefined) {
  return start && end ? `${start}-${end}` : null;
}

/** "$5", "$5–$10", "Free" — or null when no price was given. */
function admission(
  min: string | number | null | undefined,
  max: string | number | null | undefined
) {
  const lo = min === null || min === undefined || String(min).trim() === "" ? null : Number(min);
  const hi = max === null || max === undefined || String(max).trim() === "" ? null : Number(max);
  if (lo === null && hi === null) return null;
  if (lo !== null && Number.isNaN(lo)) return null;
  if (hi !== null && Number.isNaN(hi)) return null;
  if ((lo ?? 0) === 0 && (hi ?? 0) === 0) return "Free";
  if (lo !== null && hi !== null && lo !== hi) return `$${lo}–$${hi}`;
  return `$${lo ?? hi}`;
}

function categoryList(raw: string[] | string | null | undefined) {
  if (!raw) return null;
  return Array.isArray(raw) ? raw.join(", ") : raw;
}

/** The suggest form's reviewed fields (`ExtractedEventData`'s shape). */
export interface SuggestFormValues {
  name: string | null;
  description: string | null;
  startDate: string | null;
  endDate: string | null;
  startTime: string | null;
  endTime: string | null;
  venueName: string | null;
  venueAddress: string | null;
  venueCity: string | null;
  venueState: string | null;
  isStatewide: boolean;
  stateCode: string | null;
  ticketUrl: string | null;
  ticketPriceMin: number | null;
  ticketPriceMax: number | null;
  imageUrl: string | null;
  categories: string[] | null;
  vendorFeeMin: number | null;
  vendorFeeMax: number | null;
  applicationUrl: string | null;
}

export function suggestFormToFields(v: SuggestFormValues, sourceUrl?: string | null): Cells {
  const out: Cells = {};
  put(out, "name", v.name);
  put(out, "start_date", v.startDate);
  put(out, "end_date", v.endDate);
  put(out, "daily_hours", hours(v.startTime, v.endTime));
  if (v.isStatewide) {
    put(out, "state", v.stateCode);
  } else {
    put(out, "venue_name", v.venueName);
    put(out, "address", v.venueAddress);
    put(out, "city", v.venueCity);
    put(out, "state", v.venueState);
  }
  put(out, "description", v.description);
  put(out, "categories", categoryList(v.categories));
  put(out, "admission", admission(v.ticketPriceMin, v.ticketPriceMax));
  put(out, "vendor_application_url", v.applicationUrl);
  put(out, "booth_fee_min", v.vendorFeeMin);
  put(out, "booth_fee_max", v.vendorFeeMax);
  put(out, "event_url", v.ticketUrl ?? sourceUrl);
  put(out, "image_url", v.imageUrl);
  return out;
}

/** The promoter portal's event form (`FormState` in promoter/events/new). */
export interface PortalFormValues {
  name: string;
  description: string;
  isStatewide: boolean;
  stateCode: string;
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  categories: string;
  ticketUrl: string;
  ticketPriceMin: string;
  ticketPriceMax: string;
  imageUrl: string;
  vendorFeeMin: string;
  vendorFeeMax: string;
  applicationDeadline: string;
  applicationUrl: string;
}

export function portalFormToFields(
  f: PortalFormValues,
  venue: { name: string; city: string; state: string } | null
): Cells {
  const out: Cells = {};
  put(out, "name", f.name);
  put(out, "start_date", f.startDate);
  put(out, "end_date", f.endDate || f.startDate);
  put(out, "daily_hours", hours(f.startTime, f.endTime));
  if (f.isStatewide) {
    put(out, "state", f.stateCode);
  } else if (venue) {
    put(out, "venue_name", venue.name);
    put(out, "city", venue.city);
    put(out, "state", venue.state);
  }
  put(out, "description", f.description);
  put(out, "categories", f.categories);
  put(out, "admission", admission(f.ticketPriceMin, f.ticketPriceMax));
  put(out, "vendor_application_url", f.applicationUrl);
  put(out, "application_deadline", f.applicationDeadline);
  put(out, "booth_fee_min", f.vendorFeeMin);
  put(out, "booth_fee_max", f.vendorFeeMax);
  put(out, "event_url", f.ticketUrl);
  put(out, "image_url", f.imageUrl);
  return out;
}
