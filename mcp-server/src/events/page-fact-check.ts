/**
 * OPE-1919 — what a fresh read of the organizer's own page lets us PROPOSE for
 * a listing, without a person: confirm dates that already match, and promote a
 * `ready` TENTATIVE row to SCHEDULED.
 *
 * DATES ONLY (John, 2026-12-28, option A). Hours and prices were cut from this
 * module after review of #2029 found six ways the readers took the wrong text
 * (another year's hours, stage times, contest fees, member prices, a second
 * show's admission). They are not proposed at all, automatically or otherwise.
 *
 * This module only proposes. It is pure (no I/O, no D1) so the dry run and the
 * later live rule read pages through exactly the same code, and every hold
 * below is pinned by a test without a network. Nothing here writes, and the
 * live writer stays OFF until John approves it on OPE-1919.
 *
 * It extends OPE-1586's `pageAgreesWithStartDate` (start date + hedge words)
 * with the checks that rule never made:
 *
 *  - identity — the page names the event and its town, not just a date;
 *  - the END date too, including range forms ("April 17 & 18, 2027");
 *  - the two-dates rule — a second, different date for the same month on the
 *    page holds the row. The specimen is the Great New England Spring Craft &
 *    Artisan Show 2027: its calendar page says April 17 & 18 in one place and
 *    April 10/11 in a heading. A false hold costs one manual check; a false
 *    confirm advertises the wrong weekend.
 *
 * The asymmetry from OPE-1586 holds throughout: when in doubt, hold.
 */
import { dateSourceDisqualifier } from "@takemetothefair/utils";
import {
  newYorkDate,
  pageAgreesWithStartDate,
  pageText,
  type CalendarDate,
} from "./page-date-agreement.js";

export interface ListingFacts {
  name: string;
  city: string | null;
  /** Venue name — a page naming the venue identifies the place as well as the town does. */
  venue?: string | null;
  startDate: Date;
  endDate: Date | null;
  /** Lifecycle — only a TENTATIVE row can be proposed for promotion. */
  lifecycle: string | null;
  datesConfirmed: boolean;
}

export type HoldReason =
  | "no_text"
  | "identity_name"
  | "identity_town"
  | "start_absent"
  | "end_absent"
  | "year_mismatch"
  | "hedged"
  | "second_date"
  /** "Formerly …", "new location", "moves to", "new dates": a change for John's queue, never automatic. */
  | "change_language"
  /** "Cancelled", "postponed" or "called off" anywhere on the page (review of #2029, round 4). */
  | "cancelled_language"
  /** Our own row is CANCELLED/POSTPONED (or another non-TENTATIVE/SCHEDULED state): nothing to propose. */
  | "listing_lifecycle";

export interface Proposal {
  field: "dates_confirmed" | "lifecycle";
  value: string;
  /** The exact page text the value comes from. */
  quote: string;
}

export interface PageCheck {
  /** Did the page pass identity + both dates + no hedge + no second date? */
  datesAgree: boolean;
  hold?: { reason: HoldReason; detail?: string };
  /** The ranges the page shows for our month, for the cross-page check. */
  rangesSeen: string[];
  proposals: Proposal[];
}

const MONTH_NAMES = [
  "jan(?:uary)?",
  "feb(?:ruary)?",
  "mar(?:ch)?",
  "apr(?:il)?",
  "may",
  "june?",
  "july?",
  "aug(?:ust)?",
  "sep(?:t(?:ember)?)?",
  "oct(?:ober)?",
  "nov(?:ember)?",
  "dec(?:ember)?",
];
const MONTH_RE = MONTH_NAMES.join("|");
const WEEKDAY_RE =
  "(?:sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|sday|urday|rsday)?";
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?";
const sep = "\\s*(?:-|–|—|&|/|and|to|through|thru)\\s*";

function monthIndex(word: string): number {
  const w = word.toLowerCase();
  return MONTH_NAMES.findIndex((m) => new RegExp(`^(?:${m})$`).test(w.replace(/\.$/, "")));
}

/**
 * Stop words only. Season and event-kind words DO identify an event: "Old
 * Deerfield Fall Sampler" and "Old Deerfield Holiday Sampler" differ only in
 * "fall" / "holiday", and dropping those let one page pass for the other
 * (independent review of #2029).
 */
const GENERIC = new Set("the a an and of at in on for annual edition th st nd rd".split(" "));

function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z\d]+/g, " ")
    .trim();
}

/** The name's distinctive words: no year, no ordinal, no generic event words. */
export function distinctiveTokens(name: string): string[] {
  return norm(name)
    .split(" ")
    .filter(
      (t) => t.length > 1 && !/^\d+$/.test(t) && !/^\d+(st|nd|rd|th)$/.test(t) && !GENERIC.has(t)
    );
}

/**
 * The page names this event: at least 80% of the name's words (all of them
 * when there are only one or two). A name with no word left cannot be
 * identified from a page and holds.
 */
export function pageNamesEvent(text: string, name: string): boolean {
  const toks = distinctiveTokens(name);
  if (toks.length === 0) return false;
  const words = new Set(norm(text).split(" "));
  const hit = toks.filter((t) => words.has(t)).length;
  const need = toks.length <= 2 ? toks.length : Math.ceil(toks.length * 0.8);
  return hit >= need;
}

/** Every distinctive word of the venue name is on the page ("Augusta Armory", "Champlain Valley Expo"). */
export function pageNamesVenue(text: string, venue: string | null): boolean {
  if (!venue) return false;
  const toks = distinctiveTokens(venue).filter(
    (t) =>
      !["center", "centre", "hall", "hotel", "inn", "club", "park", "school", "church"].includes(t)
  );
  if (toks.length < 2) return false;
  const words = new Set(norm(text).split(" "));
  return toks.every((t) => words.has(t));
}

/**
 * Social and ticketing hosts. The organizer did not write the page around the
 * event's date, so it never confirms one. These sit ON TOP of the site's shared
 * rule (`dateSourceDisqualifier`, the same one the `dates_confirmed` gate uses),
 * which does not list them. Matched on the host and its subdomains.
 */
const SOCIAL_AND_TICKETING_HOSTS = [
  "eventbrite.com",
  "facebook.com",
  "fb.com",
  "instagram.com",
  "allevents.in",
  "thecraftmap.com",
  "craftlister.com",
  "festivalnet.com",
  "patch.com",
  "ticketmaster.com",
  "eventeny.com",
  "zapplication.org",
  "meetup.com",
];

/**
 * Why this URL may not be read as the organizer's own page, or null when it
 * may. Review of #2029 (round 4): the checker had its own 14-host list and
 * missed the shared one — regional tourism sites (lakesregion.org,
 * visitmaine.com), map and search links — and the promoter-host exception. So
 * the dry run could "confirm" a date from a tourism page. It now runs the
 * shared rule, with `organizerHosts` (the event's promoter's site, see
 * `organizerHostsFrom`) letting an organizer's own page on such a host through.
 */
export function pageSourceRefusal(
  url: string,
  organizerHosts: readonly string[] = []
):
  | "bad_url"
  | "social_or_ticketing"
  | NonNullable<ReturnType<typeof dateSourceDisqualifier>>
  | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "bad_url";
  }
  if (SOCIAL_AND_TICKETING_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
    return "social_or_ticketing";
  }
  // The checker only ever reads pages someone cited as the organizer's own.
  return dateSourceDisqualifier({ sourceUrl: url, sourceType: "official_website" }, organizerHosts);
}

export function pageNamesTown(text: string, city: string | null): boolean {
  if (!city) return false;
  const c = norm(city);
  return c.length > 0 && ` ${norm(text)} `.includes(` ${c} `);
}

interface RangeMention {
  index: number;
  text: string;
  month: number; // 1–12, of the first day
  startDay: number;
  endMonth: number;
  endDay: number;
  year: number | null;
}

/**
 * Every "Month D", "Month D-E", "Month D & E", "Month D/E", "Month D and E",
 * "Month D - Month E" and "Month D through E" on the page, with a year if one
 * is written right after it.
 */
export function findRanges(text: string): RangeMention[] {
  const out: RangeMention[] = [];
  const re = new RegExp(
    `\\b(${MONTH_RE})\\.?\\s+${DAY}(?![0-9])(?:${sep}(?:${WEEKDAY_RE}\\.?,?\\s*)?(?:(${MONTH_RE})\\.?\\s+)?${DAY}(?![0-9:]))?(?:\\s*,?\\s*(20\\d{2})\\b)?`,
    "gi"
  );
  for (const m of text.matchAll(re)) {
    const month = monthIndex(m[1]) + 1;
    if (month === 0) continue;
    const startDay = Number(m[2]);
    const endMonth = m[3] ? monthIndex(m[3]) + 1 : month;
    const endDay = m[4] ? Number(m[4]) : startDay;
    if (startDay < 1 || startDay > 31 || endDay < 1 || endDay > 31) continue;
    // "April 17 - 4pm" style: an end "day" smaller than the start in the same month is not a range.
    if (endMonth === month && endDay < startDay) {
      out.push({
        index: m.index ?? 0,
        text: m[0],
        month,
        startDay,
        endMonth: month,
        endDay: startDay,
        year: m[5] ? Number(m[5]) : null,
      });
      continue;
    }
    out.push({
      index: m.index ?? 0,
      text: m[0],
      month,
      startDay,
      endMonth,
      endDay,
      year: m[5] ? Number(m[5]) : null,
    });
  }
  // "17 April", "10 April - 11 April 2027", "the 10th and 11th of April".
  const dm = new RegExp(
    `(?<![0-9/])${DAY}(?:${sep}${DAY})?\\s+(?:of\\s+)?(${MONTH_RE})\\b\\.?(?:\\s*(?:-|–|—|to|through)\\s*${DAY}\\s+(?:of\\s+)?(${MONTH_RE})\\b\\.?)?(?:\\s*,?\\s*(20\\d{2})\\b)?`,
    "gi"
  );
  for (const m of text.matchAll(dm)) {
    const month = monthIndex(m[3]) + 1;
    if (month === 0) continue;
    const startDay = Number(m[1]);
    const endMonth = m[5] ? monthIndex(m[5]) + 1 : month;
    const endDay = m[4] ? Number(m[4]) : m[2] ? Number(m[2]) : startDay;
    if (startDay < 1 || startDay > 31 || endDay < 1 || endDay > 31) continue;
    out.push({
      index: m.index ?? 0,
      text: m[0],
      month,
      startDay,
      endMonth,
      endDay,
      year: m[6] ? Number(m[6]) : null,
    });
  }
  // "4/10/2027", "4/10/2027 - 4/11/2027", "4-10-27", ISO "2027-04-10". A numeric
  // form must carry its year (OPE-1586's rule: a bare "4/10" is too often a
  // score). A 2-digit year and a dash separator count too (review of #2029,
  // round 4): "4/10/27" beside our date is a second date, not noise. The
  // separator must be the same within one date, so "4/10-27" is not read.
  const num =
    /(?<![0-9/\-])(\d{1,2})([/-])(\d{1,2})\2(20\d{2}|\d{2})(?:\s*(?:-|–|—|to)\s*(\d{1,2})([/-])(\d{1,2})\6(20\d{2}|\d{2}))?(?![0-9/\-])/g;
  const fullYear = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));
  for (const m of text.matchAll(num)) {
    const month = Number(m[1]);
    const startDay = Number(m[3]);
    if (month < 1 || month > 12 || startDay < 1 || startDay > 31) continue;
    out.push({
      index: m.index ?? 0,
      text: m[0],
      month,
      startDay,
      endMonth: m[5] ? Number(m[5]) : month,
      endDay: m[7] ? Number(m[7]) : startDay,
      year: fullYear(m[4]),
    });
  }
  for (const m of text.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) {
    out.push({
      index: m.index ?? 0,
      text: m[0],
      month: Number(m[2]),
      startDay: Number(m[3]),
      endMonth: Number(m[2]),
      endDay: Number(m[3]),
      year: Number(m[1]),
    });
  }
  return out.sort((a, b) => a.index - b.index);
}

function ymd(c: CalendarDate): string {
  return `${c.year}-${String(c.month).padStart(2, "0")}-${String(c.day).padStart(2, "0")}`;
}

function dayOfYear(month: number, day: number): number {
  return Math.floor((Date.UTC(2001, month - 1, day) - Date.UTC(2001, 0, 1)) / 86400000);
}

function quoteAround(text: string, index: number, len: number, pad = 60): string {
  return text
    .slice(Math.max(0, index - pad), Math.min(text.length, index + len + pad))
    .replace(/\s+/g, " ")
    .trim();
}

const CHANGE_LANGUAGE =
  /\b(formerly|previously (?:known|called)|now (?:called|known as)|new (?:name|location|venue|home|dates?)|(?:has |have |is |will be )?mov(?:ed|es|ing) to|relocat(?:ed|es|ing)|renamed)\b/i;

/**
 * A cancelled or postponed show, anywhere on the page. OPE-1586's hedge check
 * looks only within 120 characters of the date, so "THE 2027 SHOW HAS BEEN
 * CANCELLED" in a heading 200 characters above "April 17 & 18, 2027" confirmed
 * and promoted (review of #2029, round 4). This may hold a page for a refund
 * policy ("if the show is cancelled due to weather"); a false hold costs one
 * manual check, a false confirm advertises a show that will not happen.
 */
const CANCELLED_LANGUAGE = /\b(cancell?ed|postponed|called off)\b/i;

/** Lifecycles a page check may propose for. Anything else (CANCELLED, POSTPONED, …) proposes nothing. */
const PROPOSABLE_LIFECYCLES = new Set([null, "TENTATIVE", "SCHEDULED"]);

// ── the verdict ──────────────────────────────────────────────────────────────

export function checkOrganizerPage(html: string, listing: ListingFacts): PageCheck {
  const text = pageText(html);
  const res: PageCheck = { datesAgree: false, rangesSeen: [], proposals: [] };
  if (!PROPOSABLE_LIFECYCLES.has(listing.lifecycle)) {
    res.hold = { reason: "listing_lifecycle", detail: listing.lifecycle ?? "" };
    return res;
  }
  if (text.replace(/\s+/g, "").length < 40) {
    res.hold = { reason: "no_text" };
    return res;
  }
  if (!pageNamesEvent(text, listing.name)) {
    res.hold = { reason: "identity_name", detail: distinctiveTokens(listing.name).join(" ") };
    return res;
  }
  if (!pageNamesTown(text, listing.city) && !pageNamesVenue(text, listing.venue ?? null)) {
    res.hold = { reason: "identity_town", detail: listing.city ?? "(no town)" };
    return res;
  }

  // A name change, a move or new dates on the page is the ticket's "queue for
  // John" class: never confirm or fill through it, even when our dates match
  // (the Fall Sampler's rename and move to Greenfield is the specimen).
  const change = text.match(CHANGE_LANGUAGE);
  if (change) {
    res.hold = {
      reason: "change_language",
      detail: quoteAround(text, change.index ?? 0, change[0].length, 30),
    };
    return res;
  }

  const cancelled = text.match(CANCELLED_LANGUAGE);
  if (cancelled) {
    res.hold = {
      reason: "cancelled_language",
      detail: quoteAround(text, cancelled.index ?? 0, cancelled[0].length, 30),
    };
    return res;
  }

  const start = newYorkDate(listing.startDate);
  const end = newYorkDate(listing.endDate ?? listing.startDate);

  // Start date + hedge words: OPE-1586's check, unchanged.
  const startV = pageAgreesWithStartDate(html, listing.startDate);
  if (!startV.agrees) {
    // A range form with another year attached ("April 17 & 18, 2026") is a stale
    // edition, which OPE-1586's single-date reader reports only as absent.
    const staleRange = findRanges(text).some(
      (r) =>
        r.month === start.month &&
        r.startDay === start.day &&
        r.year != null &&
        r.year !== start.year
    );
    const reason =
      startV.reason === "date_absent"
        ? staleRange
          ? "year_mismatch"
          : "start_absent"
        : startV.reason;
    res.hold = { reason, detail: startV.detail };
    return res;
  }

  // Ranges in our year, plus every year-less range. The start check passed, so a
  // year-less date on this page is about this edition. When the visible text
  // carries no year at all, the start may have agreed through JSON-LD alone, and
  // "Saturday, October 9" beside JSON-LD's October 2 is two dates for one event
  // (review of #2029). Counting it can only add holds, never a confirm.
  const ranges = findRanges(text).filter((r) => r.year == null || r.year === start.year);
  const ourStartDoy = dayOfYear(start.month, start.day);
  const near = ranges.filter((r) => Math.abs(dayOfYear(r.month, r.startDay) - ourStartDoy) <= 21);
  res.rangesSeen = [
    ...new Set(near.map((r) => `${r.month}/${r.startDay}-${r.endMonth}/${r.endDay}`)),
  ];

  const isOurs = (r: RangeMention) =>
    r.month === start.month &&
    r.startDay === start.day &&
    r.endMonth === end.month &&
    r.endDay === end.day;
  const ours = near.filter(isOurs);
  const singleDay = ymd(start) === ymd(end);
  if (ours.length === 0) {
    // A multi-day listing whose end date is nowhere on the page.
    const endV = singleDay
      ? startV
      : pageAgreesWithStartDate(html, listing.endDate ?? listing.startDate);
    if (!endV.agrees) {
      res.hold = { reason: "end_absent", detail: `${ymd(end)}` };
      return res;
    }
  }
  // The two-dates rule: any other range starting within 21 days of ours that is
  // not our range, and is not a single day INSIDE our range ("Saturday April 17").
  const inside = (r: RangeMention) =>
    r.startDay === r.endDay &&
    r.month === r.endMonth &&
    dayOfYear(r.month, r.startDay) >= ourStartDoy &&
    dayOfYear(r.month, r.startDay) <= dayOfYear(end.month, end.day);
  const other = near.find((r) => !isOurs(r) && !inside(r));
  if (other) {
    res.hold = { reason: "second_date", detail: `"${other.text.trim()}" besides ours` };
    return res;
  }

  res.datesAgree = true;
  const dateQuote = ours[0]
    ? quoteAround(text, ours[0].index, ours[0].text.length, 40)
    : startV.matched;
  if (!listing.datesConfirmed) {
    res.proposals.push({ field: "dates_confirmed", value: "true", quote: dateQuote });
  }
  if (listing.lifecycle === "TENTATIVE") {
    res.proposals.push({ field: "lifecycle", value: "SCHEDULED", quote: dateQuote });
  }

  return res;
}

/** Hold reasons that mean "this page, about this event, says something else about the date". */
const DATE_DISAGREEMENT: ReadonlySet<HoldReason> = new Set([
  "start_absent",
  "end_absent",
  "year_mismatch",
  "hedged",
  "second_date",
  // A move, rename or "new dates" on any of the organizer's pages is John's to
  // judge (the ticket's MUST QUEUE class), even when another page agrees.
  "change_language",
  // So is a cancellation or postponement on any of them.
  "cancelled_language",
]);

/**
 * The cross-page half of the two-dates rule: when an event has more than one
 * organizer page and one agrees, any OTHER page that names the same event and
 * town but disagrees on the date holds the row. A page about something else
 * (an identity hold) or one we could not read does not count either way.
 */
export function pagesDisagree(checks: PageCheck[]): string | null {
  if (!checks.some((c) => c.datesAgree)) return null;
  const against = checks.find((c) => c.hold && DATE_DISAGREEMENT.has(c.hold.reason));
  return against
    ? `another page: ${against.hold!.reason}${against.hold!.detail ? ` (${against.hold!.detail})` : ""}`
    : null;
}
