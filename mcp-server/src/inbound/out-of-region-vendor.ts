/**
 * OPE-1921 — John's standing rule (2026-12-27): "when a vendor from outside NE
 * inquires, … tell them we are NE only and ask them if they do NE shows."
 *
 * For a `vendor_inquiry` whose automatic reply would be the generic
 * `vendor-inquiry-ack`:
 *   - the sender states a place OUTSIDE New England → no ack; one obligation and
 *     one operator draft in John's approved wording, naming any New England
 *     show they mention or are linked to in our directory;
 *   - the sender states places on BOTH sides, so we can't tell → no ack, no
 *     draft; one obligation whose note says the location is unclear, for a
 *     person to answer;
 *   - New England, or no place stated → today's behaviour, unchanged;
 *   - a sales pitch to us (a wholesaler asking who does the purchasing) → never
 *     this draft; it stays on the OPE-278 handling.
 *
 * Being based elsewhere is not a rejection, and the draft never promises a
 * listing. Nothing here sends: the draft reaches the sender only through
 * review_operator_draft, on John's approval (the contact-lane rule).
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { extractEmailAddress } from "@takemetothefair/utils";
import {
  eventVendors,
  events,
  inboundEmails,
  operatorOutboundDrafts,
  PENDING_REPLY_STATUS,
  venues,
} from "../schema.js";
import type { Db } from "../db.js";
import { ledgerEmailSend } from "../mailer.js";
import { stripQuotedReply } from "../email-handlers/strip-quoted-reply.js";
import type { ReplyKind } from "../email-handlers/types.js";
import { isEmailSuppressed } from "../tools/admin-send-vendor-email.js";
import { ref } from "./crossing-ledger.js";
import { contactObligationTarget } from "./business-days.js";
import { draftSubject, firstNameFrom, settleObligation } from "./contact-lane.js";

export const OUT_OF_REGION_COMPOSER = "system:out-of-region-vendor";
const SITE = "https://meetmeatthefair.com";

const NE_STATES: Record<string, string> = {
  me: "maine",
  nh: "new hampshire",
  vt: "vermont",
  ma: "massachusetts",
  ri: "rhode island",
  ct: "connecticut",
};

const OTHER_STATES: Record<string, string> = {
  al: "alabama",
  ak: "alaska",
  az: "arizona",
  ar: "arkansas",
  ca: "california",
  co: "colorado",
  de: "delaware",
  fl: "florida",
  ga: "georgia",
  hi: "hawaii",
  id: "idaho",
  il: "illinois",
  in: "indiana",
  ia: "iowa",
  ks: "kansas",
  ky: "kentucky",
  la: "louisiana",
  md: "maryland",
  mi: "michigan",
  mn: "minnesota",
  ms: "mississippi",
  mo: "missouri",
  mt: "montana",
  ne: "nebraska",
  nv: "nevada",
  nj: "new jersey",
  nm: "new mexico",
  ny: "new york",
  nc: "north carolina",
  nd: "north dakota",
  oh: "ohio",
  ok: "oklahoma",
  or: "oregon",
  pa: "pennsylvania",
  sc: "south carolina",
  sd: "south dakota",
  tn: "tennessee",
  tx: "texas",
  ut: "utah",
  va: "virginia",
  wa: "washington",
  wv: "west virginia",
  wi: "wisconsin",
  wy: "wyoming",
  dc: "district of columbia",
};

/** Countries named as where a business IS — "based in Turkey", "Izmir 35000, Turkey". */
const COUNTRIES = [
  "canada",
  "mexico",
  "united kingdom",
  "england",
  "scotland",
  "ireland",
  "france",
  "germany",
  "italy",
  "spain",
  "portugal",
  "netherlands",
  "turkey",
  "türkiye",
  "india",
  "pakistan",
  "china",
  "japan",
  "vietnam",
  "thailand",
  "indonesia",
  "philippines",
  "australia",
  "new zealand",
  "brazil",
  "colombia",
  "peru",
  "nigeria",
  "kenya",
  "egypt",
  "morocco",
  "israel",
  "ukraine",
  "poland",
  "greece",
];

export type SenderRegion = "new_england" | "elsewhere" | "unclear" | "none";

export interface LocationReading {
  region: SenderRegion;
  /** The words the reading rests on, for the draft's reason and the obligation note. */
  evidence: string[];
}

/**
 * Where the sender SAYS they are. Only stated forms count — an address line
 * ("Riverton, NJ 07011"), "based in / located in / from <place>", or a country on
 * an address line. A state named anywhere else ("we did a show in New York")
 * is not where they are, so it is not read.
 */
/**
 * A line that lists a show or event, or the line right after one: in a vendor's
 * email "Upcoming: Garlic Fest / Saugerties, New York" is a place they SELL,
 * not where they are, and reading it would send a New England vendor the
 * "New England only" draft. Dropping it can only lose a draft, never an ack.
 */
const SHOW_CUE =
  /\b(?:shows?|fairs?|festivals?|fests?|markets?|expos?|bazaars?|upcoming|next|schedule|events?|booth)\b/i;

function withoutShowListings(text: string): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let previousWasCue = false;
  for (const line of lines) {
    if (line.trim() === "") {
      kept.push(line);
      previousWasCue = false;
      continue;
    }
    const cue = SHOW_CUE.test(line);
    if (!cue && !previousWasCue) kept.push(line);
    previousWasCue = cue;
  }
  return kept.join("\n");
}

export function readSenderLocation(rawText: string): LocationReading {
  // The sender's own words only: a quoted reply is someone else's.
  const text = stripQuotedReply(rawText);
  // Address and "City, State" lines are read with show listings removed;
  // "based in …" is an explicit statement and is read from the whole text.
  const lineText = withoutShowListings(text);
  const ne = new Set<string>();
  const other = new Set<string>();
  const evidence: string[] = [];
  const note = (bucket: Set<string>, key: string, ev: string) => {
    bucket.add(key);
    if (!evidence.includes(ev)) evidence.push(ev);
  };
  const classify = (word: string, ev: string) => {
    const w = word.toLowerCase().replace(/\./g, "").trim();
    if (NE_STATES[w] || Object.values(NE_STATES).includes(w))
      return note(ne, NE_STATES[w] ?? w, ev);
    if (OTHER_STATES[w] || Object.values(OTHER_STATES).includes(w))
      return note(other, OTHER_STATES[w] ?? w, ev);
    if (COUNTRIES.includes(w)) return note(other, w, ev);
  };

  // Address line: "Riverton, NJ 07011" / "Plainfield, CT 06374" / "Izmir 35000, Turkey".
  for (const m of lineText.matchAll(/,\s*([A-Z]{2})\.?\s+\d{5}(?:-\d{4})?\b/g))
    classify(m[1], m[0].trim());
  for (const m of lineText.matchAll(/\b\d{4,6},?\s+([A-Z][a-zü]+(?:\s[A-Z][a-z]+)?)\s*$/gm))
    classify(m[1], m[0].trim());

  // "based in Izmir, Turkey" / "located in Riverton, New Jersey" / "Plainfield, Connecticut".
  const STATE_NAMES = [...Object.values(NE_STATES), ...Object.values(OTHER_STATES), ...COUNTRIES]
    .sort((a, b) => b.length - a.length)
    .map((s) => s.replace(/ /g, "\\s+"))
    .join("|");
  const placeRe = new RegExp(
    // The state must END the phrase: "located in Washington County, Maine"
    // must not stop at "Washington" (a state name) and read as elsewhere.
    `\\b(?:based|located|headquartered)\\s+(?:in|out\\s+of)\\s+(?:[\\w.'’-]+,?\\s*){0,4}?(${STATE_NAMES})(?=\\s*(?:[.,;:!?)]|$|\\s(?:and|where|since|with|for|but)\\b))`,
    "gim"
  );
  for (const m of text.matchAll(placeRe)) classify(m[1].replace(/\s+/g, " "), m[0].trim());
  // "we're a Maine farm", "an Ohio-based bakery".
  const descriptorRe = new RegExp(
    `\\b(?:a|an)\\s+(${STATE_NAMES})(?:-based)?\\s+(?:small\\s+|family(?:-run|-owned)?\\s+)?(?:farm|business|bakery|company|maker|artist|artisan|winery|brewery|distillery|shop|studio|vendor|crafter|potter|woodworker|creamery|apiary|candle\\s+company|soap\\s+company)s?\\b`,
    "gi"
  );
  for (const m of text.matchAll(descriptorRe)) classify(m[1].replace(/\s+/g, " "), m[0].trim());
  // "Albany, New York" only as a line of its own (a signature or address line):
  // in a sentence it is as likely a place they sold as where they are.
  const cityStateRe = new RegExp(
    `^[ \\t]*(?:[\\w.'’#-]+[ \\t]+){0,4}?[A-Z][a-z]+(?:[ \\t][A-Z][a-z]+)?,[ \\t]*(${STATE_NAMES})[ \\t]*$`,
    "gim"
  );
  for (const m of lineText.matchAll(cityStateRe)) classify(m[1].replace(/\s+/g, " "), m[0].trim());

  const region: SenderRegion =
    ne.size > 0 && other.size > 0
      ? "unclear"
      : other.size > 0
        ? "elsewhere"
        : ne.size > 0
          ? "new_england"
          : "none";
  return { region, evidence };
}

/**
 * Someone selling TO us, not asking to be listed: a wholesaler or exporter asking
 * who does the purchasing. OPE-278 handles those; they never get this
 * draft.
 */
export function isSalesPitch(text: string): boolean {
  return /\b(wholesale|purchasing|who handles (?:the )?(?:buying|purchasing)|exporter|supplier|distributor|bulk orders?|our (?:product )?catalog(?:ue)?|price list|minimum order)\b/i.test(
    text
  );
}

/** "Brimfield Antique Show", "Topsfield Fair" — names that end in an event word. */
export function showNamesIn(text: string): string[] {
  const out = new Set<string>();
  const re =
    /\b((?:[A-Z][\w'’.&-]*\s+){0,6}(?:Fair|Festival|Show|Market|Expo|Bazaar|Fest|Faire))\b/g;
  for (const m of text.matchAll(re)) {
    const name = m[1].replace(/^(?:The|At|In|Our|We|I)\s+/i, "").trim();
    if (name.split(/\s+/).length >= 2) out.add(name);
  }
  return [...out];
}

const NE_CODES = ["ME", "NH", "VT", "MA", "RI", "CT"];

/**
 * New England shows the sender names that we list, or that a vendor they match
 * in our directory is linked to. Event names come from OUR rows, so the draft
 * quotes our spelling and never invents a show.
 */
export async function newEnglandShowsFor(
  db: Db,
  input: { text: string; vendorIds: string[] }
): Promise<string[]> {
  const names = new Set<string>();
  for (const phrase of showNamesIn(input.text).slice(0, 8)) {
    const [hit] = await db
      .select({ name: events.name })
      .from(events)
      .innerJoin(venues, eq(events.venueId, venues.id))
      .where(
        and(
          sql`lower(${events.name}) LIKE ${`%${phrase.toLowerCase()}%`}`,
          inArray(venues.state, NE_CODES),
          sql`${events.mergedInto} IS NULL`
        )
      )
      .orderBy(sql`${events.startDate} DESC`)
      .limit(1);
    if (hit) names.add(phrase);
  }
  if (input.vendorIds.length > 0) {
    const linked = await db
      .select({ name: events.name })
      .from(eventVendors)
      .innerJoin(events, eq(eventVendors.eventId, events.id))
      .innerJoin(venues, eq(events.venueId, venues.id))
      .where(and(inArray(eventVendors.vendorId, input.vendorIds), inArray(venues.state, NE_CODES)))
      .orderBy(sql`${events.startDate} DESC`)
      .limit(3);
    for (const l of linked) names.add(l.name);
  }
  return [...names].slice(0, 3);
}

/** The business's own name, when the email states it plainly. */
export function businessNameFrom(text: string): string | null {
  const m = text.match(/^\s*(?:Business(?: name)?|Company)\s*:\s*(.{2,80})$/im);
  return m ? m[1].trim() : null;
}

/**
 * John's wording, approved and sent 2026-12-27 (OPE-1921), with the bracketed
 * name and business filled. `shows` adds one sentence — new wording, shown to
 * John for approval before this ships — when the sender already names a New
 * England show or is linked to one in our directory.
 */
export function composeOutOfRegionDraft(input: {
  subject: string | null | undefined;
  firstName: string | null;
  business: string | null;
  shows: string[];
}): { subject: string; bodyText: string } {
  const showList =
    input.shows.length <= 1
      ? (input.shows[0] ?? "")
      : `${input.shows.slice(0, -1).join(", ")} and ${input.shows[input.shows.length - 1]}`;
  const blocks = [
    input.firstName ? `Hello ${input.firstName},` : "Hello,",
    input.business
      ? `Thank you for writing and for telling us about ${input.business}.`
      : "Thank you for writing and for telling us about your business.",
    "Meet Me at the Fair covers New England only: Maine, New Hampshire, Vermont, Massachusetts, Rhode Island and Connecticut. Our vendor directory is for businesses that sell at fairs, festivals and craft shows in those states.",
    input.shows.length > 0
      ? `You mentioned ${showList}. Which other New England fairs or events do you sell at? Send me the names, and the dates if you have them, and we can look at adding you. A basic listing is free, with no subscription, paid promotion or link back required.`
      : "Do you sell at any New England fairs or events? If so, which ones? Send me the names, and the dates if you have them, and we can look at adding you. A basic listing is free, with no subscription, paid promotion or link back required.",
    "If you don't sell in New England now but plan to later, please write to us again then.",
    `John\n${SITE}`,
  ];
  return { subject: draftSubject(input.subject), bodyText: blocks.join("\n\n") };
}

export type OutOfRegionSkip =
  | "no-row"
  | "not-vendor-inquiry"
  | "not-the-vendor-ack"
  | "already-suppressed"
  | "sales-pitch"
  | "new-england"
  | "no-location"
  | "suppressed";

export interface OutOfRegionOutcome {
  fired: boolean;
  skip: OutOfRegionSkip | null;
  region: SenderRegion | null;
  obligationRef: string | null;
  draftId: string | null;
  /**
   * Why the ack was withheld, without the "suppressed: " prefix. The workflow
   * hands it to its own reply-guard ledger step, which re-writes the same
   * `reply-<id>` row; passing it keeps the reason (and the heartbeat probe's
   * evidence) instead of "handler-suppressed".
   */
  ledgerReason: string | null;
}

function parseVendorIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed
          .filter(
            (m): m is { entityType: string; entityId: string } =>
              !!m &&
              typeof m === "object" &&
              (m as { entityType?: unknown }).entityType === "vendor" &&
              typeof (m as { entityId?: unknown }).entityId === "string"
          )
          .map((m) => m.entityId)
      : [];
  } catch {
    return [];
  }
}

export async function runOutOfRegionVendorLane(
  db: Db,
  input: {
    messageRowId: string;
    replyKind: ReplyKind | null;
    /** Already withheld for another reason (contact lane, zero-confidence, …). */
    replyAlreadySuppressed: boolean;
    now?: Date;
  }
): Promise<OutOfRegionOutcome> {
  const skipped = (
    skip: OutOfRegionSkip,
    region: SenderRegion | null = null
  ): OutOfRegionOutcome => ({
    fired: false,
    skip,
    region,
    obligationRef: null,
    draftId: null,
    ledgerReason: null,
  });
  if (input.replyAlreadySuppressed) return skipped("already-suppressed");
  if (input.replyKind !== "vendor-inquiry-ack") return skipped("not-the-vendor-ack");
  const now = input.now ?? new Date();
  const [row] = await db
    .select({
      fromAddress: inboundEmails.fromAddress,
      fromDisplayName: inboundEmails.fromDisplayName,
      subject: inboundEmails.subject,
      bodyText: inboundEmails.bodyText,
      parentEmailId: inboundEmails.parentEmailId,
      threadId: inboundEmails.threadId,
      receivedAt: inboundEmails.receivedAt,
      classifiedIntent: inboundEmails.classifiedIntent,
      classifiedConfidence: inboundEmails.classifiedConfidence,
      matchedEntities: inboundEmails.matchedEntities,
    })
    .from(inboundEmails)
    .where(eq(inboundEmails.id, input.messageRowId))
    .limit(1);
  if (!row) return skipped("no-row");
  if (row.classifiedIntent !== "vendor_inquiry") return skipped("not-vendor-inquiry");
  const text = `${row.subject ?? ""}\n${row.bodyText ?? ""}`;
  if (isSalesPitch(text)) return skipped("sales-pitch");
  const loc = readSenderLocation(text);
  if (loc.region === "new_england") return skipped("new-england", loc.region);
  if (loc.region === "none") return skipped("no-location", loc.region);
  if (await isEmailSuppressed(db, row.fromAddress)) return skipped("suppressed", loc.region);

  const rootId = row.parentEmailId ?? input.messageRowId;
  const family = await db
    .select({ id: inboundEmails.id })
    .from(inboundEmails)
    .where(sql`${inboundEmails.id} = ${rootId} OR ${inboundEmails.parentEmailId} = ${rootId}`);
  const familyIds = [...new Set([rootId, input.messageRowId, ...family.map((f) => f.id)])];
  const received = row.receivedAt ?? now;
  const obligation = await settleObligation(db, {
    rootId,
    familyIds,
    threadId: row.threadId ?? null,
    fromAddress: row.fromAddress,
    subject: row.subject ?? null,
    classifiedConfidence: row.classifiedConfidence ?? null,
    openedAt: received,
    targetAt: contactObligationTarget(received),
  });

  let draftId: string | null = null;
  if (obligation && loc.region === "elsewhere") {
    const shows = await newEnglandShowsFor(db, {
      text: row.bodyText ?? "",
      vendorIds: parseVendorIds(row.matchedEntities),
    });
    const composed = composeOutOfRegionDraft({
      subject: row.subject,
      firstName: firstNameFrom(row.fromDisplayName),
      business: businessNameFrom(row.bodyText ?? ""),
      shows,
    });
    await db
      .insert(operatorOutboundDrafts)
      .values({
        id: crypto.randomUUID(),
        toAddress: extractEmailAddress(row.fromAddress),
        subject: composed.subject,
        bodyText: composed.bodyText,
        reason:
          `A vendor based outside New England (${loc.evidence.join("; ")}) asked about the ` +
          `directory, so no automatic ack went out (OPE-1921).` +
          (shows.length > 0 ? ` New England shows named or linked: ${shows.join(", ")}.` : ""),
        relatedEntityType: null,
        relatedEntityId: null,
        composedBy: OUT_OF_REGION_COMPOSER,
        composedAt: now,
        status: PENDING_REPLY_STATUS.PENDING,
        inboundEmailId: obligation.inboundEmailId,
      })
      .onConflictDoNothing();
    const [draft] = await db
      .select({ id: operatorOutboundDrafts.id })
      .from(operatorOutboundDrafts)
      .where(eq(operatorOutboundDrafts.inboundEmailId, obligation.inboundEmailId))
      .limit(1);
    draftId = draft?.id ?? null;
  }

  const ledgerReason =
    loc.region === "elsewhere"
      ? `out-of-region vendor, draft queued (${loc.evidence.join("; ")})`
      : `vendor location unclear, left to a person (${loc.evidence.join("; ")})`;
  await ledgerEmailSend(db, {
    messageId: `reply-${input.messageRowId}`,
    recipient: row.fromAddress,
    source: `reply:${input.replyKind}`,
    subject: row.subject ?? null,
    status: "stubbed",
    provider: "stub",
    error: `suppressed: ${ledgerReason}`,
    inboundEmailId: input.messageRowId,
  });

  return {
    fired: true,
    skip: null,
    region: loc.region,
    obligationRef: obligation ? ref.supportObligation(obligation.id) : null,
    draftId,
    ledgerReason,
  };
}
