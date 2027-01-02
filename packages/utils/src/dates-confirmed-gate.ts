/**
 * OPE-1200 — `events.dates_confirmed = 1` requires a live, non-aggregator
 * citation for the start date.
 *
 * OPE-433 diagnosed the flag as a free-floating boolean: nothing checked it
 * against `event_data_citations`, and 64% of upcoming confirmed rows (312 of
 * 489, prod 2026-09-28) carried no active start_date citation. The user-facing
 * cost arrived that day — four public listings sent visitors to the wrong day or
 * the wrong STATE while claiming confirmed dates (an Oregon show on a Maine
 * venue, a Tanger fair a week early, a show that did not exist).
 *
 * The rule, applied at every writer that can set the flag TRUE:
 *   TRUE is kept only when the event already has a QUALIFYING citation, or the
 *   caller passes one in the same call. Otherwise FALSE is written and the
 *   caller gets a warning saying why.
 *
 * A citation QUALIFIES when it is an `active` start_date citation whose source
 * is neither a community submission (`source_type = 'user_submitted'`) nor an
 * aggregator host (the same AGGREGATOR_HOSTS list `classifySource` uses — the
 * Tanger row's lakesregion.org source is exactly this case).
 *
 * Pure: callers load the citations; this decides. That keeps the one rule
 * shared by the main app and the MCP Worker, which write the same column.
 */
import { classifySource, normalizeHostname } from "./source-classification";
import { isNonSourceUrl } from "./non-source-url";
import { normalizeEventDate } from "./event-dates";
import { toIsoDateOnlyInVenueZone } from "@takemetothefair/datetime";

export interface DateCitationLike {
  fieldName: string;
  state: string | null;
  sourceType: string | null;
  sourceUrl: string | null;
  /** The cited value. Only the reschedule gate reads it (OPE-2024). */
  value?: string | null;
}

/** A source offered in the same call (e.g. `update_event`'s `citation` arg). */
export interface CallDateSource {
  sourceType?: string | null;
  sourceUrl?: string | null;
}

/**
 * OPE-1231 — the event's own organizer's hosts, from its promoter's website.
 *
 * AGGREGATOR_HOSTS lists regional tourism sites because MOST of the events they
 * list are other people's. But some of those bodies run festivals themselves:
 * Visit Freeport promotes the Freeport Fall Festival, and its page on
 * visitfreeport.com is the organizer's own page. Host-only classification
 * disqualified it, so `dates_confirmed` could never be set on that event, and
 * the warning blamed a missing citation that was sitting right there.
 *
 * A citation whose host is the event's PROMOTER's host is the organizer, even
 * when that host is also an aggregator.
 */
export function organizerHostsFrom(websites: ReadonlyArray<string | null | undefined>): string[] {
  return [
    ...new Set(
      websites.map((w) => (w ? normalizeHostname(w) : null)).filter((h): h is string => h !== null)
    ),
  ];
}

/** Why a citation or call source does not qualify, or null when it does. */
export function dateSourceDisqualifier(
  src: {
    sourceType?: string | null;
    sourceUrl?: string | null;
  },
  organizerHosts: readonly string[] = []
): "no_source_url" | "non_source_url" | "community_submission" | "aggregator" | null {
  const url = src.sourceUrl?.trim();
  if (!url) return "no_source_url";
  // OPE-1154 rework — a map/search link is a pointer, not a statement about
  // the event, so it can never confirm a date (it is not on AGGREGATOR_HOSTS,
  // and before this it QUALIFIED).
  if (isNonSourceUrl(url)) return "non_source_url";
  if (src.sourceType === "user_submitted") return "community_submission";
  if (classifySource(null, url).ingestionMethod === "aggregator_import") {
    const host = normalizeHostname(url);
    if (host && organizerHosts.includes(host)) return null;
    return "aggregator";
  }
  return null;
}

/** OPE-1205 — exported for its second caller, the sync-staleness sweep. */
export function isQualifyingDateCitation(
  c: DateCitationLike,
  organizerHosts: readonly string[] = []
): boolean {
  return (
    c.fieldName === "start_date" &&
    c.state === "active" &&
    dateSourceDisqualifier({ sourceType: c.sourceType, sourceUrl: c.sourceUrl }, organizerHosts) ===
      null
  );
}

export interface DatesConfirmedGateResult {
  /** The value to write. */
  value: boolean;
  /** True when the caller asked for TRUE and the gate wrote FALSE. */
  downgraded: boolean;
  /** Present exactly when `downgraded`; safe to show the caller verbatim. */
  warning?: string;
}

export function gateDatesConfirmed(args: {
  requested: boolean;
  /** The event's existing citations (any field/state — filtered here). An
   *  insert has none. */
  citations: readonly DateCitationLike[];
  /** A source the caller supplied alongside this write, if any. */
  callSource?: CallDateSource | null;
  /** OPE-1231 — the event's promoter's host(s); see `organizerHostsFrom`. */
  organizerHosts?: readonly string[];
}): DatesConfirmedGateResult {
  const hosts = args.organizerHosts ?? [];
  if (!args.requested) return { value: false, downgraded: false };
  if (args.citations.some((c) => isQualifyingDateCitation(c, hosts))) {
    return { value: true, downgraded: false };
  }
  if (args.callSource && dateSourceDisqualifier(args.callSource, hosts) === null) {
    return { value: true, downgraded: false };
  }

  // OPE-1231 — name the REAL blocking condition. "There is no citation" was
  // shown for an event whose active citation existed but came from an
  // aggregator host, so following the warning's advice changed nothing.
  const why = args.callSource ? dateSourceDisqualifier(args.callSource, hosts) : null;
  const activeStart = args.citations.filter(
    (c) => c.fieldName === "start_date" && c.state === "active"
  );
  const aggregatorHost = activeStart
    .map((c) =>
      dateSourceDisqualifier({ sourceType: c.sourceType, sourceUrl: c.sourceUrl }, hosts) ===
        "aggregator" && c.sourceUrl
        ? normalizeHostname(c.sourceUrl)
        : null
    )
    .find((h): h is string => h !== null);
  const nonSourceCited = activeStartNonSource(args.citations);
  const reason =
    why === "non_source_url"
      ? "the source supplied is a map or search link, which cannot confirm a date"
      : why === "aggregator"
        ? "the source supplied is an aggregator, not the organizer"
        : why === "community_submission"
          ? "the source supplied is a community submission"
          : aggregatorHost
            ? `the active start_date citation is from ${aggregatorHost}, an aggregator site, and that is not this event's promoter's website`
            : nonSourceCited
              ? "the active start_date citation is a map or search link, which cannot confirm a date"
              : activeStart.length > 0
                ? "the active start_date citation is a community submission or has no source URL"
                : "there is no active start_date citation from an organizer or primary source";
  return {
    value: false,
    downgraded: true,
    warning:
      `dates_confirmed was written as false: ${reason}. ` +
      "Add a start_date citation (update_event `citation`, or create_event_citation) " +
      "from the organizer's own page, then set dates_confirmed again.",
  };
}

/** OPE-1154 rework — is every active start_date citation a map/search link? */
function activeStartNonSource(citations: readonly DateCitationLike[]): boolean {
  const active = citations.filter((c) => c.fieldName === "start_date" && c.state === "active");
  return active.length > 0 && active.every((c) => isNonSourceUrl(c.sourceUrl));
}

/**
 * OPE-2024 — a lifecycle move to RESCHEDULED wrote `dates_confirmed = true`
 * unconditionally, on both the admin route and the MCP tool. Neither takes a
 * source, so a new date nobody had cited was published as confirmed.
 *
 * The event's existing start_date citations vouch for the date they cite, which
 * after a reschedule is usually the OLD one. So a citation counts here only when
 * its value is the new start date. The usual
 * route to TRUE is the OPE-1218 order: `update_event` with a `citation` for the
 * new dates first, then the lifecycle move.
 *
 * OPE-2030 — "is the new start date" is decided by calendar day as the site
 * renders it (America/New_York, OPE-482), with both sides parsed through
 * `normalizeEventDate`. Comparing the first 10 characters with the UTC day
 * missed a prose value written through `create_event_citation`
 * ("June 14, 2027"), and a new start with a late-evening negative offset
 * (`…T20:00-05:00`), which is the next UTC day. An unparseable value never
 * matches.
 */
export function gateRescheduledDatesConfirmed(args: {
  newStartDate: Date | null;
  citations: readonly DateCitationLike[];
  organizerHosts?: readonly string[];
}): DatesConfirmedGateResult {
  const day = renderedDay(args.newStartDate);
  const forNewDate = day
    ? args.citations.filter((c) => c.fieldName === "start_date" && renderedDay(c.value) === day)
    : [];
  const r = gateDatesConfirmed({
    requested: true,
    citations: forNewDate,
    organizerHosts: args.organizerHosts,
  });
  if (!r.downgraded) return r;
  return {
    ...r,
    warning:
      `Rescheduled to ${day ?? "an unknown date"}, but dates_confirmed was written as false: ` +
      `no qualifying start_date citation carries the new date. ` +
      "Cite the new dates with update_event `citation` (or create_event_citation) from the " +
      "organizer's own page, then set dates_confirmed again.",
  };
}

/** OPE-2030 — the calendar day a date value renders as, or null if it does not parse. */
function renderedDay(v: string | Date | null | undefined): string | null {
  const d = normalizeEventDate(v ?? null);
  return d ? toIsoDateOnlyInVenueZone(d) || null : null;
}
