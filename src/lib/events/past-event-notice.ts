/**
 * OPE-1923 — a dated event page whose event is over says so at the top, and
 * points at the series' next edition when there is one.
 *
 * Found merging two Augusta listings: `/events/harvest-festival-of-crafts/2026`
 * had no link to its 2027 edition, and seven popular past pages checked the
 * same day had either no link or one buried ~90% down the HTML (the "More
 * Events at This Venue" carousel). 834 public past events sit in a series that
 * already has a public future edition.
 *
 * The decision is pure (`pastEventNotice`) so every case is unit-tested; the
 * loader (`loadNextEdition`) runs two small indexed reads by `series_id` (plus a
 * third when the next edition shares a year address), only on a page that is
 * already past.
 *
 * Rules (the ticket's):
 *  - "past" is the listing's own rule (`isPastEnd`, OPE-1375): end date (or
 *    start when there is none) plus the 24h end-of-day grace, so the notice
 *    never shows on an event's last day and a page can't disagree with the
 *    list it was reached from;
 *  - the next edition is found by `series_id`, never by name: the earliest
 *    public, unmerged, not-cancelled member that is still upcoming. On a
 *    multi-edition series (Brimfield May / July / September) the same edition
 *    key is preferred;
 *  - its dates are stated only when confirmed; otherwise the notice names the
 *    page, not a projected date (the OPE-740/1821 wording rule);
 *  - a cancelled, no-show, postponed or rescheduled event never reads "is over".
 */
import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import { isEditionKey, occurrencePath, occurrenceYear } from "@takemetothefair/utils";
import { events } from "@/lib/db/schema";
import { isPastEnd, upcomingEndPredicate } from "@/lib/event-dates";
import { isPublicEventStatus } from "@/lib/event-status";
import { isPastUnconfirmed } from "@/lib/events/past-unconfirmed";
import type { getCloudflareDb } from "@/lib/cloudflare";

type DateLike = Date | string | number | null | undefined;

/** Lifecycle values for which "this event is over" would be false or misleading. */
const NOT_OVER_LIFECYCLES = new Set(["CANCELLED", "NO_SHOW", "POSTPONED", "RESCHEDULED"]);
const PUBLIC_STATUSES = new Set(["APPROVED", "TENTATIVE"]);

export interface NoticeEvent {
  id: string;
  status: string | null;
  lifecycleStatus?: string | null;
  startDate: DateLike;
  endDate: DateLike;
  seriesId?: string | null;
  editionKey?: string | null;
  series?: { canonicalSlug: string; editionMode: string } | null;
  venue?: { slug: string; name: string } | null;
}

export interface EditionCandidate {
  id: string;
  startDate: DateLike;
  endDate: DateLike;
  editionKey: string | null;
  datesConfirmed: boolean | null;
  status: string | null;
  lifecycleStatus: string | null;
  mergedInto: string | null;
}

export type PastEventNotice =
  | {
      kind: "next-confirmed";
      lead: string;
      linkText: string;
      href: string;
    }
  | {
      kind: "next-projected";
      lead: string;
      linkText: string;
      href: string;
    }
  | {
      kind: "none";
      lead: string;
      linkText: string;
      href: string;
    };

/** Whether this page should carry the notice at all. */
export function showsPastNotice(e: NoticeEvent, now: Date): boolean {
  if (!PUBLIC_STATUSES.has(e.status ?? "")) return false;
  if (NOT_OVER_LIFECYCLES.has(e.lifecycleStatus ?? "")) return false;
  return isPastEnd(e, now);
}

/**
 * The series' next edition: same edition key first on a multi-edition series,
 * otherwise the earliest by start date. Candidates are re-filtered here so the
 * rule holds whatever the caller's query returned.
 */
export function pickNextEdition(
  current: NoticeEvent,
  candidates: EditionCandidate[],
  now: Date
): EditionCandidate | null {
  const usable = candidates
    .filter(
      (c) =>
        c.id !== current.id &&
        c.mergedInto == null &&
        PUBLIC_STATUSES.has(c.status ?? "") &&
        !NOT_OVER_LIFECYCLES.has(c.lifecycleStatus ?? "") &&
        !isPastEnd(c, now)
    )
    .sort((a, b) => epoch(a.startDate) - epoch(b.startDate));
  if (usable.length === 0) return null;
  // Edition keys are year-scoped ("2026-09", "2027-05-xli"), so "the same
  // edition" is the same slot after the year: September → next September.
  const slot = editionSlot(current.editionKey);
  if (current.series?.editionMode === "multi" && slot) {
    const same = usable.find((c) => editionSlot(c.editionKey) === slot);
    if (same) return same;
  }
  return usable[0];
}

function editionSlot(key: string | null | undefined): string | null {
  if (!key || !isEditionKey(key)) return null;
  return key.slice(5);
}

const DAY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "long",
  day: "numeric",
});

function parts(d: Date): { y: string; m: string; day: string } {
  const p = Object.fromEntries(DAY.formatToParts(d).map((x) => [x.type, x.value]));
  return { y: p.year, m: p.month, day: p.day };
}

/**
 * "October 23–24, 2027", "October 30 – November 1, 2027", "October 23, 2027",
 * in Eastern time like every other date on the site (OPE-482).
 */
export function formatNoticeDates(start: Date, end: Date | null): string {
  const a = parts(start);
  const b = end ? parts(end) : a;
  if (a.y === b.y && a.m === b.m && a.day === b.day) return `${a.m} ${a.day}, ${a.y}`;
  if (a.y === b.y && a.m === b.m) return `${a.m} ${a.day}–${b.day}, ${a.y}`;
  if (a.y === b.y) return `${a.m} ${a.day} – ${b.m} ${b.day}, ${a.y}`;
  return `${a.m} ${a.day}, ${a.y} – ${b.m} ${b.day}, ${b.y}`;
}

function epoch(d: DateLike): number {
  if (d == null) return Number.POSITIVE_INFINITY;
  const t = (d instanceof Date ? d : new Date(d)).getTime();
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

function isConfirmed(c: EditionCandidate): boolean {
  return c.datesConfirmed === true && c.status === "APPROVED" && c.lifecycleStatus !== "TENTATIVE";
}

/**
 * The notice for a past page, or null when none should show.
 * `hasOtherEditions` — the series has another public edition (past or future),
 * so its hub is worth linking when there is no next one.
 */
export function pastEventNotice(input: {
  event: NoticeEvent;
  next: EditionCandidate | null;
  hasOtherEditions: boolean;
  /**
   * False when the next edition's URL would render a DIFFERENT member: a year
   * address (`/events/<series>/2027`) always shows the earliest member of that
   * year, so on an annual series with two dates in one year the later one has
   * no address of its own — linking it would land on the earlier page (often
   * the very page the visitor is on) under the later one's date.
   */
  nextAddressable?: boolean;
  now: Date;
}): PastEventNotice | null {
  const { event, hasOtherEditions, now } = input;
  const next = input.nextAddressable === false ? null : input.next;
  if (!showsPastNotice(event, now)) return null;
  // OPE-1098 — a TENTATIVE row whose date passed was never confirmed to have
  // taken place; "is over" would claim it did.
  const lead = isPastUnconfirmed(event, now)
    ? "This event's date has passed."
    : "This event is over.";
  const series = event.series;

  if (next && series) {
    const href = occurrencePath(series.canonicalSlug, next.startDate, {
      editionMode: series.editionMode,
      editionKey: next.editionKey,
    });
    if (href) {
      const start = toDate(next.startDate);
      if (isConfirmed(next) && start) {
        return {
          kind: "next-confirmed",
          lead,
          linkText: `The next one is ${formatNoticeDates(start, toDate(next.endDate))}.`,
          href,
        };
      }
      const year = occurrenceYear(next.startDate);
      return {
        kind: "next-projected",
        lead,
        linkText: year !== null ? `See the ${year} page.` : "See the next edition.",
        href,
      };
    }
  }

  if (series && input.next && input.nextAddressable === false) {
    return {
      kind: "none",
      lead,
      linkText: "See upcoming dates for this event.",
      href: `/events/${series.canonicalSlug}`,
    };
  }
  if (series && hasOtherEditions) {
    return {
      kind: "none",
      lead,
      linkText: "See every year of this event.",
      href: `/events/${series.canonicalSlug}`,
    };
  }
  if (event.venue) {
    return {
      kind: "none",
      lead,
      linkText: `See upcoming events at ${event.venue.name}.`,
      href: `/venues/${event.venue.slug}`,
    };
  }
  return { kind: "none", lead, linkText: "Browse upcoming events.", href: "/events" };
}

function toDate(d: DateLike): Date | null {
  if (d == null) return null;
  const v = d instanceof Date ? d : new Date(d);
  return Number.isNaN(v.getTime()) ? null : v;
}

type Db = ReturnType<typeof getCloudflareDb>;

/**
 * Two small reads, only for a past page in a series: the upcoming public members (a
 * small window, enough to find a same-key edition on a multi-edition series)
 * and whether any other public member exists. `series_id` is indexed.
 */
export async function loadNextEdition(
  db: Db,
  event: NoticeEvent,
  now: Date
): Promise<{ next: EditionCandidate | null; hasOtherEditions: boolean; nextAddressable: boolean }> {
  if (!event.seriesId) return { next: null, hasOtherEditions: false, nextAddressable: true };
  const base = and(
    eq(events.seriesId, event.seriesId),
    ne(events.id, event.id),
    isNull(events.mergedInto),
    isPublicEventStatus()
  );
  const [upcoming, other] = await Promise.all([
    db
      .select({
        id: events.id,
        startDate: events.startDate,
        endDate: events.endDate,
        editionKey: events.editionKey,
        datesConfirmed: events.datesConfirmed,
        status: events.status,
        lifecycleStatus: events.lifecycleStatus,
        mergedInto: events.mergedInto,
      })
      .from(events)
      .where(and(base, upcomingEndPredicate(now)))
      .orderBy(asc(events.startDate))
      .limit(12),
    db
      .select({ n: sql<number>`1` })
      .from(events)
      .where(base)
      .limit(1),
  ]);
  const next = pickNextEdition(event, upcoming as EditionCandidate[], now);
  let nextAddressable = true;
  if (next && !hasOwnEditionAddress(event, next)) {
    // Is `next` the member its year address resolves to (pickOccurrenceForYear:
    // earliest start in that UTC year, id as tiebreak)? Any public member of
    // the series starting earlier in the same year — including this past page —
    // would take the address instead.
    const year = occurrenceYear(next.startDate);
    const nextStart = toDate(next.startDate);
    if (year === null || nextStart === null) {
      nextAddressable = false;
    } else {
      const yearStartSec = Math.floor(Date.UTC(year, 0, 1) / 1000);
      const nextSec = Math.floor(nextStart.getTime() / 1000);
      const earlier = await db
        .select({ n: sql<number>`1` })
        .from(events)
        .where(
          and(
            eq(events.seriesId, event.seriesId),
            ne(events.id, next.id),
            isNull(events.mergedInto),
            isPublicEventStatus(),
            sql`${events.startDate} >= ${yearStartSec}`,
            sql`(${events.startDate} < ${nextSec} OR (${events.startDate} = ${nextSec} AND ${events.id} < ${next.id}))`
          )
        )
        .limit(1);
      nextAddressable = earlier.length === 0;
    }
  }
  return { next, hasOtherEditions: other.length > 0, nextAddressable };
}

/** A multi-edition member with a valid key is addressed by that key, uniquely. */
function hasOwnEditionAddress(event: NoticeEvent, next: EditionCandidate): boolean {
  return event.series?.editionMode === "multi" && isEditionKey(next.editionKey);
}
