/**
 * OPE-1956 — read side of `email.candidate_refused`.
 *
 * `recordCandidateRefusal` (submit.ts) writes one `admin_actions` row per
 * candidate the email lane refused to create (e.g. OPE-1253 `no-date`: a
 * year-less recurring market). Until this, nothing read those rows back, so
 * the organizer's stated schedule, venue and hours — the part a reviewer needs
 * to place the event by hand — were visible only by a D1 query.
 *
 * Pure: `get_inbound_email` selects the rows and maps each through
 * `presentCandidateRefusal`. A malformed payload still lists (a refusal that
 * happened beats hiding it because its detail could not be parsed).
 */
export const CANDIDATE_REFUSED_ACTION = "email.candidate_refused";

export interface CandidateRefusalView {
  created_at: string | null;
  reason: string | null;
  name: string | null;
  extracted_start_date: string | null;
  schedule_text: string | null;
  venue: {
    name: string | null;
    address: string | null;
    city: string | null;
    state: string | null;
  } | null;
  start_time: string | null;
  end_time: string | null;
  source_url: string | null;
  dropped_fields: string[];
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

export function presentCandidateRefusal(
  payloadJson: string | null,
  createdAt: Date | number | string | null
): CandidateRefusalView {
  let p: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(payloadJson ?? "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      p = parsed as Record<string, unknown>;
    }
  } catch {
    p = {};
  }
  const venue = {
    name: str(p.venueName),
    address: str(p.venueAddress),
    city: str(p.venueCity),
    state: str(p.venueState),
  };
  const hasVenue = Object.values(venue).some((v) => v != null);
  return {
    created_at:
      createdAt instanceof Date
        ? createdAt.toISOString()
        : typeof createdAt === "number"
          ? new Date(createdAt * 1000).toISOString()
          : (createdAt ?? null),
    reason: str(p.reason),
    name: str(p.name),
    extracted_start_date: str(p.extractedStartDate),
    schedule_text: str(p.scheduleText),
    // Rows written before OPE-1956 carry no venue/time keys → null, not "".
    venue: hasVenue ? venue : null,
    start_time: str(p.startTime),
    end_time: str(p.endTime),
    source_url: str(p.sourceUrl),
    dropped_fields: Array.isArray(p.droppedFields)
      ? p.droppedFields.filter((x): x is string => typeof x === "string")
      : [],
  };
}
