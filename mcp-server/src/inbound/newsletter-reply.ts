/**
 * OPE-1264 scope 6 — the reply to someone who forwards an organizer's
 * newsletter. Copy approved by John 2026-12-22 (1:28 PM ET main reply, 2:18 PM
 * ET sign-off and both variants). The template lives in email-reply-builder.ts;
 * this module decides WHETHER to send and composes the per-event lines from
 * the newsletter's own recorded item list (`inbound_newsletters.items_json`).
 *
 * Every line is derived from the outcome recorded for its item, so the copy
 * cannot claim something the lane did not do:
 *
 *   matched (on a public row)  → "already listed …, and the newsletter matches our dates."
 *   discrepancy                → "we list it, but with a different date (…). We've flagged it to check."
 *   unmatched + candidate made → "new to us. We've added it for review."
 *   skipped (no year / past)   → the "Not added" line
 *
 * Anything else — a candidate that was refused, failed, or deduped onto an
 * existing row, an unmatched item the lane never reached, a match on a row that
 * is not public — has NO approved line. Rather than drop it silently under
 * "here's what we did with each one", or improvise wording, the whole reply is
 * withheld and the reason recorded (today's behaviour for every newsletter).
 *
 * Direct arrivals on a `lists+<slug>@` subscription address never get a reply
 * (John: "Bulk mail that arrives directly gets no reply"). Machine senders are
 * already held before the workflow runs (OPE-1148, automated-mail.ts).
 */
import { eq, inArray } from "drizzle-orm";
import { PUBLIC_EVENT_STATUSES } from "@takemetothefair/constants";
import type { Db } from "../db.js";
import { events, inboundNewsletters, promoterListArrivals, promoters } from "../schema.js";
import { publicEventUrlIfVisible } from "../email-handlers/public-event-url.js";
import type { DisposedItem } from "./newsletter-dispose.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function parts(ymd: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
}

/**
 * "Aug 4–8, 2027" · "Oct 18, 2026" · "Jun 30–Jul 2, 2027" · "Dec 31, 2026–Jan 1, 2027".
 * `withYear: false` drops the year when the range sits inside one year (the
 * approved copy's "(Oct 25)").
 */
export function formatDateRange(start: string, end: string | null, withYear = true): string {
  const a = parts(start);
  if (!a) return start;
  const b = end ? parts(end) : null;
  const one = (p: { m: number; d: number }) => `${MONTHS[p.m - 1]} ${p.d}`;
  const yr = (y: number) => (withYear ? `, ${y}` : "");
  if (!b || (b.y === a.y && b.m === a.m && b.d === a.d)) return `${one(a)}${yr(a.y)}`;
  if (b.y !== a.y) return `${one(a)}, ${a.y}–${one(b)}, ${b.y}`;
  if (b.m === a.m) return `${one(a)}–${b.d}${yr(a.y)}`;
  return `${one(a)}–${one(b)}${yr(a.y)}`;
}

/** "A" · "A and B" · "A, B, and 3 more" — at most two names (approved draft). */
export function notAddedList(names: string[]): string {
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]}, and ${names.length - 2} more`;
}

export interface EventRef {
  slug: string | null;
  status: string | null;
}

export type NewsletterReplyPlan =
  | {
      send: true;
      promoterName: string | null;
      lines: string[];
      notAdded: string | null;
      /** No dated item at all: the approved "didn't find any dated events" variant. */
      noDatedEvents: boolean;
    }
  | { send: false; reason: string };

const isPublic = (status: string | null) =>
  !!status && (PUBLIC_EVENT_STATUSES as readonly string[]).includes(status);

/** Pure: the reply for one item list, or why there is none. */
export function planNewsletterReply(
  items: DisposedItem[],
  eventsById: Map<string, EventRef>,
  promoterName: string | null
): NewsletterReplyPlan {
  if (items.length === 0) {
    return { send: true, promoterName, lines: [], notAdded: null, noDatedEvents: true };
  }
  const lines: string[] = [];
  const skipped: string[] = [];
  for (const item of items) {
    const d = item.disposition;
    const when = formatDateRange(item.startDate, item.endDate);
    if (d.kind === "skipped") {
      skipped.push(item.name);
    } else if (d.kind === "matched") {
      const ev = eventsById.get(d.eventId);
      if (!ev || !isPublic(ev.status)) return { send: false, reason: "matched-row-not-public" };
      const url = publicEventUrlIfVisible(ev.slug, ev.status);
      lines.push(
        `${item.name} — ${when}: already listed on Meet Me at the Fair, and the newsletter matches our dates.${url ? ` ${url}` : ""}`
      );
    } else if (d.kind === "discrepancy") {
      const ours = formatDateRange(
        d.stored.start,
        d.stored.end,
        parts(d.stored.start)?.y !== parts(item.startDate)?.y
      );
      lines.push(
        `${item.name} — ${when}: we list it, but with a different date (${ours}). We've flagged it to check.`
      );
    } else if (d.kind === "unmatched" && d.candidate?.outcome === "created") {
      lines.push(`${item.name} — ${when}: new to us. We've added it for review.`);
    } else {
      const why = d.kind === "unmatched" ? (d.candidate?.outcome ?? "not-attempted") : "unknown";
      return { send: false, reason: `uncovered-outcome:${why}` };
    }
  }
  return {
    send: true,
    promoterName,
    lines,
    notAdded: skipped.length ? notAddedList(skipped) : null,
    noDatedEvents: false,
  };
}

/** Reads the row and plans the reply. Never throws on data shape: no reply instead. */
export async function prepareNewsletterReply(
  db: Db,
  inboundEmailId: string
): Promise<NewsletterReplyPlan> {
  const [nl] = await db
    .select({
      promoterId: inboundNewsletters.promoterId,
      matchBasis: inboundNewsletters.matchBasis,
      itemsJson: inboundNewsletters.itemsJson,
    })
    .from(inboundNewsletters)
    .where(eq(inboundNewsletters.inboundEmailId, inboundEmailId))
    .limit(1);
  if (!nl) return { send: false, reason: "not-a-newsletter" };
  const [arrival] = await db
    .select({ id: promoterListArrivals.inboundEmailId })
    .from(promoterListArrivals)
    .where(eq(promoterListArrivals.inboundEmailId, inboundEmailId))
    .limit(1);
  if (arrival || nl.matchBasis === "subscription-address") {
    return { send: false, reason: "direct-subscription-arrival" };
  }
  if (!nl.itemsJson) return { send: false, reason: "not-itemized" };
  let items: DisposedItem[];
  try {
    const parsed = JSON.parse(nl.itemsJson) as { items?: unknown };
    if (!Array.isArray(parsed.items)) return { send: false, reason: "items-unreadable" };
    items = parsed.items as DisposedItem[];
  } catch {
    return { send: false, reason: "items-unreadable" };
  }

  const ids = [
    ...new Set(
      items.flatMap((i) => (i.disposition?.kind === "matched" ? [i.disposition.eventId] : []))
    ),
  ];
  const eventsById = new Map<string, EventRef>();
  if (ids.length) {
    // A newsletter carries a handful of items — far inside D1's bound-parameter cap.
    for (const r of await db
      .select({ id: events.id, slug: events.slug, status: events.status })
      .from(events)
      .where(inArray(events.id, ids.slice(0, 90)))) {
      eventsById.set(r.id, { slug: r.slug, status: r.status });
    }
  }
  let promoterName: string | null = null;
  if (nl.promoterId) {
    const [p] = await db
      .select({ name: promoters.companyName })
      .from(promoters)
      .where(eq(promoters.id, nl.promoterId))
      .limit(1);
    promoterName = p?.name?.trim() || null;
  }
  return planNewsletterReply(items, eventsById, promoterName);
}
