/**
 * OPE-1919 — what a fresh read of the organizer's own page lets us PROPOSE for
 * a listing, without a person: confirm dates that already match, promote a
 * `ready` TENTATIVE row, and fill BLANK hours, admission and booth fees.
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
 *  - hours only when the page states them for each of our days (or one range
 *    for the whole page), never interpolated;
 *  - prices only from a dollar figure next to the word for it, never $0 from
 *    silence ("free" must be written).
 *
 * The asymmetry from OPE-1586 holds throughout: when in doubt, hold.
 */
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
  /** Number of event_days rows, and how many have no open time. */
  dayRows: number;
  dayRowsWithoutHours: number;
  /** YYYY-MM-DD of event_days rows that already have hours — never proposed again. */
  daysWithHours?: string[];
  ticketPriceMinCents: number | null;
  vendorFeeMinCents: number | null;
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
  | "change_language";

export interface DayHours {
  /** YYYY-MM-DD in America/New_York. */
  date: string;
  open: string; // HH:MM
  close: string; // HH:MM
}

export interface Proposal {
  field: "dates_confirmed" | "lifecycle" | "event_days" | "admission" | "booth_fee";
  value: string;
  /** The exact page text the value comes from. */
  quote: string;
}

export interface FieldHold {
  field: "event_days" | "admission" | "booth_fee";
  reason: string;
}

export interface PageCheck {
  /** Did the page pass identity + both dates + no hedge + no second date? */
  datesAgree: boolean;
  hold?: { reason: HoldReason; detail?: string };
  /** The ranges the page shows for our month, for the cross-page check. */
  rangesSeen: string[];
  proposals: Proposal[];
  fieldHolds: FieldHold[];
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
 * Hosts that list other people's events. The ticket's rule is "the organizer's
 * own page — no aggregators"; a ticketing page (Eventbrite) is held too, as
 * the organizer did not write the page around it. Matched on the registrable
 * host, so a subdomain does not slip through.
 */
const AGGREGATOR_HOSTS = [
  "eventbrite.com",
  "facebook.com",
  "fb.com",
  "instagram.com",
  "allevents.in",
  "thecraftmap.com",
  "craftlister.com",
  "festivalnet.com",
  "fairsandfestivals.net",
  "patch.com",
  "ticketmaster.com",
  "eventeny.com",
  "zapplication.org",
  "meetup.com",
];

export function isAggregatorUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return true;
  }
  return AGGREGATOR_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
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
  // "4/10/2027", "4/10/2027 - 4/11/2027", ISO "2027-04-10". A numeric form must
  // carry its year (OPE-1586's rule: a bare "4/10" is too often a score).
  const num =
    /(?<![0-9/])(\d{1,2})\/(\d{1,2})\/(20\d{2})(?:\s*(?:-|–|—|to)\s*(\d{1,2})\/(\d{1,2})\/(20\d{2}))?(?![0-9/])/g;
  for (const m of text.matchAll(num)) {
    const month = Number(m[1]);
    const startDay = Number(m[2]);
    if (month < 1 || month > 12 || startDay < 1 || startDay > 31) continue;
    out.push({
      index: m.index ?? 0,
      text: m[0],
      month,
      startDay,
      endMonth: m[4] ? Number(m[4]) : month,
      endDay: m[5] ? Number(m[5]) : startDay,
      year: Number(m[3]),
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

// ── hours ────────────────────────────────────────────────────────────────────

const TIME = "(\\d{1,2})(?::(\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?|noon)?";
const TIME_RANGE = new RegExp(`(?<![0-9:$])${TIME}\\s*(?:-|–|—|to|until|till)\\s*${TIME}`, "gi");

function to24(
  h: number,
  min: number,
  mer: string | undefined,
  fallback: "am" | "pm"
): string | null {
  const m = (mer ?? fallback).toLowerCase().replace(/\./g, "");
  if (m === "noon") return h === 12 && min === 0 ? "12:00" : null;
  if (h < 1 || h > 12 || min > 59) return null;
  let hh = h % 12;
  if (m === "pm") hh += 12;
  return `${String(hh).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

interface HoursMention {
  index: number;
  text: string;
  open: string;
  close: string;
  weekdays: number[] | null;
}

const WEEKDAY_WORDS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export function findHours(text: string): HoursMention[] {
  const out: HoursMention[] = [];
  for (const m of text.matchAll(TIME_RANGE)) {
    const [, h1, m1, mer1, h2, m2, mer2] = m;
    const idx = m.index ?? 0;
    const before = text.slice(Math.max(0, idx - 50), idx).toLowerCase();
    const run = before.match(
      new RegExp(
        `((?:\\b${WEEKDAY_RE}\\b\\.?\\s*(?:,|&|and|-|–|/)?\\s*)+)[^a-z0-9]*(?:${MONTH_RE})?[^a-z]*$`,
        "i"
      )
    );
    const weekdays = run
      ? [...run[1].matchAll(/(sun|mon|tue|wed|thu|fri|sat)/g)].map((d) =>
          WEEKDAY_WORDS.indexOf(d[1])
        )
      : null;
    const h1n = Number(h1);
    const h2n = Number(h2);
    let open: string | null;
    let close: string | null;
    if (mer2) {
      const closeMer = mer2.toLowerCase().replace(/\./g, "");
      close = to24(h2n, Number(m2 ?? 0), mer2, "pm");
      // An open with no meridiem: "10-4pm" is 10 am; "1-5pm" is 1 pm; "12-5pm" is noon.
      const openMer = mer1 ?? (closeMer !== "pm" ? "am" : h1n >= 7 && h1n <= 11 ? "am" : "pm");
      open = to24(h1n, Number(m1 ?? 0), openMer, "am");
    } else {
      // No am/pm at all: "10-4" alone is too often a score or a booth size. Read
      // it only under a weekday label, in the one shape a fair's day has —
      // morning open, afternoon/evening close ("Saturday 10 - 5", Old Deerfield).
      if (!weekdays || mer1 || m1 || m2 || h1n < 6 || h1n > 11 || h2n < 1 || h2n > 9) continue;
      open = to24(h1n, 0, "am", "am");
      close = to24(h2n, 0, "pm", "pm");
    }
    if (!open || !close || open >= close) continue;
    out.push({ index: idx, text: m[0], open, close, weekdays });
  }
  return out;
}

/** Words that say a time range is the show's opening hours, not a talk, a stage slot or a raffle. */
const HOURS_CUE = /\b(hours?|open(?:s|ing)?|doors|show times?|from)\b/i;

/**
 * Keep a time range only when it reads as THE SHOW'S hours: a weekday label,
 * one of our dates, or an hours word sits just before it, and no OTHER date
 * does ("Feb 16 1:00 – 3:00 PM Princess Party" on a festival calendar).
 */
function gateHourMentions(text: string, days: CalendarDate[]): HoursMention[] {
  const ours = new Set(days.map((d) => `${d.month}/${d.day}`));
  return findHours(text).filter((m) => {
    const ctx = text.slice(Math.max(0, m.index - 80), m.index);
    const dates = findRanges(ctx);
    const last = dates[dates.length - 1];
    if (last && !ours.has(`${last.month}/${last.startDay}`)) return false;
    return (
      (m.weekdays != null && m.weekdays.length > 0) ||
      last != null ||
      HOURS_CUE.test(ctx.slice(-40))
    );
  });
}

/** A uniform range is only copied across a short show; a long run of days needs per-day hours. */
const MAX_DAYS_FOR_ONE_RANGE = 4;

function proposeHours(
  text: string,
  days: CalendarDate[]
): { hours: DayHours[]; quote: string } | { hold: string } {
  const mentions = gateHourMentions(text, days);
  if (mentions.length === 0) return { hold: "no_hours_on_page" };
  const result: DayHours[] = [];
  const quotes: string[] = [];
  const labelled = mentions.filter((m) => m.weekdays && m.weekdays.length > 0);
  if (labelled.length > 0) {
    for (const d of days) {
      const forDay = labelled.filter((m) => m.weekdays!.includes(d.weekday));
      const distinct = new Set(forDay.map((m) => `${m.open}-${m.close}`));
      if (distinct.size !== 1) {
        return {
          hold: distinct.size === 0 ? "hours_missing_for_a_day" : "hours_conflict_for_a_day",
        };
      }
      result.push({ date: ymd(d), open: forDay[0].open, close: forDay[0].close });
      const q = quoteAround(text, forDay[0].index, forDay[0].text.length, 30);
      if (!quotes.includes(q)) quotes.push(q);
    }
    return { hours: result, quote: quotes.join(" … ") };
  }
  const distinct = new Set(mentions.map((m) => `${m.open}-${m.close}`));
  if (distinct.size !== 1) return { hold: "hours_ambiguous" };
  if (days.length > MAX_DAYS_FOR_ONE_RANGE) return { hold: "too_many_days_for_one_range" };
  for (const d of days)
    result.push({ date: ymd(d), open: mentions[0].open, close: mentions[0].close });
  return {
    hours: result,
    quote: quoteAround(text, mentions[0].index, mentions[0].text.length, 40),
  };
}

// ── prices ───────────────────────────────────────────────────────────────────

const MONEY = /\$\s?(\d{1,4}(?:,\d{3})?)(?:\.(\d{2}))?/g;

interface PriceHit {
  cents: number;
  index: number;
}

/** Another year, or "last year", near a price: that is not this year's price. */
const PAST_PRICE = /\b(?:last|previous|prior) (?:year|season)\b/i;

function pricesNear(
  text: string,
  keyword: RegExp,
  exclude: RegExp,
  year: number,
  window = 50
): PriceHit[] {
  const hits: PriceHit[] = [];
  for (const m of text.matchAll(MONEY)) {
    const idx = m.index ?? 0;
    // The clause the amount sits in: back to the last line break, bullet or
    // sentence end, forward to the next. A "Kids free." in the sentence before
    // must not veto "Booth fees: $175", nor a heading two lines up qualify it.
    const before = text.slice(Math.max(0, idx - window), idx);
    const cut = Math.max(
      ...[/\n/g, /•/g, /;/g, /[.!?]\s/g].map((re) => {
        let last = -1;
        for (const b of before.matchAll(re)) last = (b.index ?? 0) + b[0].length;
        return last;
      })
    );
    const after = text.slice(idx + m[0].length, idx + m[0].length + 25);
    const end = after.search(/\n|•|;|[.!?](?:\s|$)/);
    const clauseBefore = before.slice(Math.max(0, cut));
    const clauseAfter = end >= 0 ? after.slice(0, end) : after;
    const ctx = clauseBefore + m[0] + clauseAfter;
    if (!keyword.test(ctx)) continue;
    // The words that qualify THIS amount: back to the previous dollar figure,
    // forward to the next one. "Booth fee $175 plus $25 jury fee" keeps $175 and
    // drops $25; checking the whole clause dropped neither or both.
    const prevAmount = clauseBefore.lastIndexOf("$");
    const ownBefore = clauseBefore
      .slice(prevAmount >= 0 ? clauseBefore.indexOf(" ", prevAmount) + 1 : 0)
      .slice(-25);
    const nextAmount = clauseAfter.indexOf("$");
    const upToNext = nextAmount >= 0 ? clauseAfter.slice(0, nextAmount) : clauseAfter;
    const stop = upToNext.search(/[,(;]/);
    const ownAfter = (stop >= 0 ? upToNext.slice(0, stop) : upToNext).slice(0, 20);
    if (exclude.test(ownBefore + " " + ownAfter)) continue;
    // Tied to the year: no other year in the clause or the line above it, and no "last year".
    // The line above may be a heading ("2027 booth fees"), but not past the
    // previous dollar figure, which belongs to another price.
    const above = text.slice(Math.max(0, idx - 80), idx - clauseBefore.length);
    const scope = above.slice(above.lastIndexOf("$") + 1) + ctx;
    const years = [...scope.matchAll(/\b(20\d{2})\b/g)].map((y) => Number(y[1]));
    if (years.some((y) => y !== year) || PAST_PRICE.test(scope)) continue;
    const cents = Number(m[1].replace(/,/g, "")) * 100 + Number(m[2] ?? 0);
    hits.push({ cents, index: idx });
  }
  return hits;
}

/** Fees that sit next to a booth price but are not it. */
const ADD_ON_FEE =
  /\b(jury|jurying|application|late|deposit|electric(?:ity)?|power|corner|parking|cancell?ation|refund|processing|insurance)\b/i;

function rangeProposal(
  field: "admission" | "booth_fee",
  text: string,
  hits: PriceHit[],
  minCents: number
): Proposal | FieldHold {
  const usable = hits.filter((h) => h.cents >= minCents);
  if (usable.length === 0) return { field, reason: "not_on_page" };
  const values = [...new Set(usable.map((h) => h.cents))].sort((a, b) => a - b);
  if (values.length > 4) return { field, reason: "too_many_amounts" };
  const lo = values[0];
  const hi = values[values.length - 1];
  const first = usable[0];
  const fmt = (c: number) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`;
  return {
    field,
    value: lo === hi ? fmt(lo) : `${fmt(lo)}–${fmt(hi)}`,
    quote: quoteAround(text, first.index, 8, 50),
  };
}

const FREE_ADMISSION =
  /\b(?:free admission|admission(?: is)?\s*(?::|-|–)?\s*free|free (?:and open )?to the public|free entry)\b/i;

function proposeAdmission(text: string, year: number): Proposal | FieldHold {
  const hits = pricesNear(
    text,
    /\b(admission|tickets?|entry|entrance|adults?|general|seniors?|students?|military|children|kids|youth)\b/i,
    /\b(booth|vendor|exhibitor|space|parking|application|jury|deposit|table|shirt|t-shirt|add to cart|merch|bundle|vip|valued?|prize|raffle|gift|off|coupon|discount|special)\b/i,
    year
  );
  const free = text.match(FREE_ADMISSION);
  if (free && hits.length === 0) {
    return {
      field: "admission",
      value: "free",
      quote: quoteAround(text, free.index ?? 0, free[0].length, 50),
    };
  }
  if (free && hits.length > 0) return { field: "admission", reason: "free_and_priced" };
  return rangeProposal("admission", text, hits, 100);
}

function proposeBoothFee(text: string, year: number): Proposal | FieldHold {
  const hits = pricesNear(
    text,
    /\b(booth (?:fees?|space|spaces|rental|prices?|costs?|rates?)|booths? (?:are|is|start)|vendor fees?|exhibitor fees?|space fees?|table fees?|exhibit space|\d{1,2}\s?['′]?\s?x\s?\d{1,2}['′]?)(?![a-z])/i,
    new RegExp(
      `\\b(admission|tickets?|parking|adults?|seniors?|children|kids|valued?|prize|giveaway|gift|win|raffle|photo booth)\\b|${ADD_ON_FEE.source}`,
      "i"
    ),
    year
  );
  return rangeProposal("booth_fee", text, hits, 1000);
}

const CHANGE_LANGUAGE =
  /\b(formerly|previously (?:known|called)|now (?:called|known as)|new (?:name|location|venue|home|dates?)|(?:has |have |is |will be )?mov(?:ed|es|ing) to|relocat(?:ed|es|ing)|renamed)\b/i;

// ── the verdict ──────────────────────────────────────────────────────────────

function eventDays(start: CalendarDate, end: CalendarDate): CalendarDate[] {
  const out: CalendarDate[] = [];
  const s = Date.UTC(start.year, start.month - 1, start.day, 12);
  const e = Date.UTC(end.year, end.month - 1, end.day, 12);
  for (let t = s; t <= e && out.length < 14; t += 86400000) out.push(newYorkDate(new Date(t)));
  return out;
}

export function checkOrganizerPage(html: string, listing: ListingFacts): PageCheck {
  const text = pageText(html);
  const res: PageCheck = { datesAgree: false, rangesSeen: [], proposals: [], fieldHolds: [] };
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

  const start = newYorkDate(listing.startDate);
  const end = newYorkDate(listing.endDate ?? listing.startDate);
  const yearOnPage = new RegExp(`\\b${start.year}\\b`).test(text);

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

  // Ranges in our year (or year-less on a page that carries our year) near our month.
  const ranges = findRanges(text).filter((r) =>
    r.year == null ? yearOnPage : r.year === start.year
  );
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

  // Other dates in our year further out: the page covers more than one event
  // (a spring and a fall show). Dates may still confirm, but hours and prices
  // could belong to the other one, so they are not read from this page.
  // Only an EVENT-shaped date counts: a multi-day range, or a date with its
  // weekday ("Saturday, October 9"). "Apply by March 1" is a deadline.
  const eventShaped = (r: RangeMention) =>
    r.startDay !== r.endDay ||
    r.month !== r.endMonth ||
    new RegExp(`\\b${WEEKDAY_RE}\\b\\.?,?\\s*$`, "i").test(
      text.slice(Math.max(0, r.index - 14), r.index)
    );
  const multiEvent = ranges.some((r) => !isOurs(r) && !inside(r) && eventShaped(r));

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

  if (multiEvent) {
    if (listing.dayRows === 0 || listing.dayRowsWithoutHours > 0)
      res.fieldHolds.push({ field: "event_days", reason: "multi_event_page" });
    if (listing.ticketPriceMinCents == null)
      res.fieldHolds.push({ field: "admission", reason: "multi_event_page" });
    if (listing.vendorFeeMinCents == null)
      res.fieldHolds.push({ field: "booth_fee", reason: "multi_event_page" });
    return res;
  }

  // Blank fields only — never overwrite. Hours only for days that have none.
  const filled = new Set(listing.daysWithHours ?? []);
  const days = eventDays(start, end).filter((d) => !filled.has(ymd(d)));
  if (days.length > 0 && (listing.dayRows === 0 || listing.dayRowsWithoutHours > 0)) {
    const h = proposeHours(text, days);
    if ("hold" in h) res.fieldHolds.push({ field: "event_days", reason: h.hold });
    else
      res.proposals.push({
        field: "event_days",
        value: h.hours.map((d) => `${d.date} ${d.open}–${d.close}`).join("; "),
        quote: h.quote,
      });
  }
  if (listing.ticketPriceMinCents == null) {
    const a = proposeAdmission(text, start.year);
    if ("quote" in a) res.proposals.push(a);
    else res.fieldHolds.push(a);
  }
  if (listing.vendorFeeMinCents == null) {
    const b = proposeBoothFee(text, start.year);
    if ("quote" in b) res.proposals.push(b);
    else res.fieldHolds.push(b);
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
