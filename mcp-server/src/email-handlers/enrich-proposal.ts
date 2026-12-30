/**
 * OPE-175 — fill-empty-only enrichment proposals for dedup-on-match.
 *
 * When an inbound submission dedups to an EXISTING event, we don't mutate the
 * live (usually APPROVED) event. Instead we capture the subset of fields the
 * email could FILL that are currently empty, and stage them for operator review
 * (John's call 2026-07-13: fill-empty only, land PENDING). This module is the
 * pure decision — "which fields would we propose?" — so the fill-empty-only
 * invariant is unit-tested independently of the Durable-Object workflow.
 *
 * Invariant: a field is proposed ONLY when the existing value is empty AND the
 * incoming value is non-empty. A populated existing field is never proposed, so
 * curated data can never be overwritten by this path. NOTHING here writes to
 * `events` or `event_days` — the only writes are an `admin_actions` row and the
 * inbound row's `flagged_for_review` bit.
 *
 * OPE-1152 — the scope was `image_url` / `source_url` / `description` only, and
 * those are precisely the three fields that are always populated first on any
 * event mature enough to be matched against, so the writer staged ONE proposal
 * in its lifetime (prod, 2026-08-26). The scope now covers every field the
 * extractor (src/lib/url-import/types.ts `ExtractedEventData`) actually emits
 * that organizers send: hours, ticket url/prices, vendor fee terms, indoor/
 * outdoor, attendance, the application url/deadline/instructions, walk-ins and
 * categories. A match that stages nothing is no longer silent: it writes
 * `dedup.enrich_nothing_staged` naming what the email carried and why nothing
 * was staged, and flags the inbound row when content was dropped.
 *
 * NOT in scope because the extractor does not produce them (follow-up, not
 * invented here): `access_notes`, performers. The roster is linked on the
 * keeper by OPE-847 on the multi-source path only.
 *
 * OPE-1484 — `parking_notes`, `accessibility_notes` and `pet_friendly` are
 * staged from the extract route's deterministic `visitorFacts` (verbatim page
 * sentences, src/lib/url-import/visitor-facts.ts). Each proposal is
 * `{ value, excerpt }` — exactly the evidence `update_event` requires to apply
 * it (OPE-1061 / OPE-1481), with the payload's `source` as the source_url.
 */
import { and, eq, isNotNull } from "drizzle-orm";
import { adminActions, eventDays, events, inboundEmails, promoters } from "../schema.js";
import type { Db } from "../db.js";
import {
  AUTO_APPLY_FIELDS,
  OVERWRITE_FIELDS,
  applyEmptyFields,
  isTrustedVenueDatePath,
  isUnambiguousMatch,
  venueDateMatchIsSingle,
  recordEnrichApplied,
  resolveAutoApplyBasis,
  type AutoApplyBasis,
} from "./enrich-auto-apply.js";

export const ENRICH_PROPOSED_ACTION = "dedup.enrich_proposed";
/** OPE-1152 — a match that staged zero proposals. One row per match, always. */
export const ENRICH_NOTHING_STAGED_ACTION = "dedup.enrich_nothing_staged";

const isEmpty = (v: string | null | undefined): boolean => v == null || v.trim().length === 0;

const INDOOR_OUTDOOR = new Set(["INDOOR", "OUTDOOR", "MIXED"]);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Existing event's current values for the enrichable fields. Every field is
 *  optional so older callers that know only the original three still work. */
export interface ExistingEnrichFields {
  imageUrl?: string | null;
  sourceUrl?: string | null;
  description?: string | null;
  ticketUrl?: string | null;
  ticketPriceMinCents?: number | null;
  ticketPriceMaxCents?: number | null;
  vendorFeeMinCents?: number | null;
  vendorFeeMaxCents?: number | null;
  vendorFeeNotes?: string | null;
  indoorOutdoor?: string | null;
  estimatedAttendance?: number | null;
  applicationUrl?: string | null;
  applicationDeadline?: Date | number | null;
  applicationInstructions?: string | null;
  walkInsAllowed?: boolean | null;
  /** The raw JSON column (`"[]"` when empty). */
  categories?: string | null;
  /** True when any event_days row of the event already carries an open time. */
  hasDayHours?: boolean;
  /** OPE-1731 — the occurrence's dates, so staged weekday hours can be checked
   *  against them. Absent → no weekday filter (older callers). */
  startDate?: Date | null;
  endDate?: Date | null;
  /** OPE-1484 — the organizer-published visitor fields. */
  parkingNotes?: string | null;
  accessibilityNotes?: string | null;
  petFriendly?: string | null;
  /** OPE-1956 — the stored recurrence wording (`events.schedule_text`). */
  scheduleText?: string | null;
}

/** OPE-1484 — one verbatim page sentence, and (pets) the rule it states. */
export interface IncomingVisitorFact {
  value: string;
  excerpt: string;
}

/** Values carried by the inbound submission, in the EXTRACTOR's units
 *  (dollars, `YYYY-MM-DD`), as returned by /api/admin/import-url/extract. */
export interface IncomingEnrichFields {
  imageUrl?: string | null;
  sourceUrl?: string | null;
  description?: string | null;
  ticketUrl?: string | null;
  ticketPriceMin?: number | null;
  ticketPriceMax?: number | null;
  vendorFeeMin?: number | null;
  vendorFeeMax?: number | null;
  vendorFeeNotes?: string | null;
  indoorOutdoor?: string | null;
  estimatedAttendance?: number | null;
  applicationUrl?: string | null;
  applicationDeadline?: string | null;
  applicationInstructions?: string | null;
  walkInsAllowed?: boolean | null;
  categories?: string[] | null;
  startTime?: string | null;
  endTime?: string | null;
  hoursNotes?: string | null;
  dayHours?: unknown[] | null;
  parkingNotes?: IncomingVisitorFact | null;
  accessibilityNotes?: IncomingVisitorFact | null;
  petFriendly?: IncomingVisitorFact | null;
  /** OPE-1956 — the source's own recurrence wording ("Sundays June 14 – Sept 27"). */
  scheduleText?: string | null;
}

const toCents = (dollars: number | null | undefined): number | null =>
  typeof dollars === "number" && Number.isFinite(dollars) && dollars >= 0
    ? Math.round(dollars * 100)
    : null;

const nonNegInt = (n: number | null | undefined): number | null =>
  typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : null;

const parseCategories = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** Weekdays (0 = Sunday) an occurrence covers, in America/New_York; null when
 *  the range is unknown or spans a full week (every weekday is possible). */
export function occurrenceWeekdays(start: Date | null, end: Date | null): Set<number> | null {
  if (!start) return null;
  const last = end && end.getTime() >= start.getTime() ? end : start;
  if (last.getTime() - start.getTime() >= 6 * 86_400_000) return null;
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" });
  const idx: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const out = new Set<number>();
  for (let t = start.getTime(); t <= last.getTime(); t += 86_400_000) {
    const d = new Date(t);
    out.add(idx[fmt.format(d)]);
    // A date stored at midnight UTC reads as the PREVIOUS evening in Eastern;
    // admit the UTC weekday too so the storage convention cannot drop a day.
    out.add(d.getUTCDay());
  }
  return out;
}

/** OPE-1731 — keep only `dayHours` entries whose weekday the occurrence has.
 *  Entries without a numeric weekday pass through (nothing to check). */
export function filterDayHoursToOccurrence(
  dayHours: unknown[] | null | undefined,
  start: Date | null,
  end: Date | null
): unknown[] {
  if (!Array.isArray(dayHours)) return [];
  const allowed = occurrenceWeekdays(start, end);
  if (!allowed) return dayHours;
  return dayHours.filter((h) => {
    const wd = (h as { weekday?: unknown } | null)?.weekday;
    return typeof wd !== "number" || allowed.has(wd);
  });
}

const normText = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

/** One enrichable field: its column key, the existing value's emptiness, the
 *  normalized incoming value (null = the email carried nothing), and whether
 *  the existing value already says the same thing. */
interface FieldCheck {
  col: string;
  existingEmpty: boolean;
  incoming: unknown;
  sameAsExisting: boolean;
}

function fieldChecks(existing: ExistingEnrichFields, incoming: IncomingEnrichFields): FieldCheck[] {
  const text = (col: string, cur: string | null | undefined, next: string | null | undefined) => {
    const inc = isEmpty(next) ? null : (next as string).trim();
    return {
      col,
      existingEmpty: isEmpty(cur),
      incoming: inc,
      sameAsExisting:
        inc != null &&
        !isEmpty(cur) &&
        // A description that is already contained in the curated copy is not
        // dropped content — it is the same content.
        normText(cur as string).includes(normText(inc)),
    };
  };
  const num = (col: string, cur: number | null | undefined, next: number | null) => ({
    col,
    existingEmpty: cur == null,
    incoming: next,
    sameAsExisting: next != null && cur === next,
  });

  const out: FieldCheck[] = [
    text("image_url", existing.imageUrl, incoming.imageUrl),
    text("source_url", existing.sourceUrl, incoming.sourceUrl),
    text("description", existing.description, incoming.description),
    text("ticket_url", existing.ticketUrl, incoming.ticketUrl),
    num("ticket_price_min_cents", existing.ticketPriceMinCents, toCents(incoming.ticketPriceMin)),
    num("ticket_price_max_cents", existing.ticketPriceMaxCents, toCents(incoming.ticketPriceMax)),
    num("vendor_fee_min_cents", existing.vendorFeeMinCents, toCents(incoming.vendorFeeMin)),
    num("vendor_fee_max_cents", existing.vendorFeeMaxCents, toCents(incoming.vendorFeeMax)),
    text("vendor_fee_notes", existing.vendorFeeNotes, incoming.vendorFeeNotes),
    num(
      "estimated_attendance",
      existing.estimatedAttendance,
      nonNegInt(incoming.estimatedAttendance)
    ),
    text("application_url", existing.applicationUrl, incoming.applicationUrl),
    text(
      "application_instructions",
      existing.applicationInstructions,
      incoming.applicationInstructions
    ),
    // OPE-1956 — staged for a human like any other text field; deliberately NOT
    // in enrich-auto-apply's AUTO_APPLY_FIELDS. The wording is year-less, so a
    // human confirms it describes THIS edition before it lands on the page.
    text("schedule_text", existing.scheduleText, incoming.scheduleText),
  ];

  const io =
    typeof incoming.indoorOutdoor === "string" && INDOOR_OUTDOOR.has(incoming.indoorOutdoor)
      ? incoming.indoorOutdoor
      : null;
  out.push({
    col: "indoor_outdoor",
    existingEmpty: isEmpty(existing.indoorOutdoor),
    incoming: io,
    sameAsExisting: io != null && existing.indoorOutdoor === io,
  });

  const deadline =
    typeof incoming.applicationDeadline === "string" && ISO_DAY.test(incoming.applicationDeadline)
      ? incoming.applicationDeadline
      : null;
  out.push({
    col: "application_deadline",
    existingEmpty: existing.applicationDeadline == null,
    incoming: deadline,
    sameAsExisting: false,
  });

  const walkIns = typeof incoming.walkInsAllowed === "boolean" ? incoming.walkInsAllowed : null;
  out.push({
    col: "walk_ins_allowed",
    existingEmpty: existing.walkInsAllowed == null,
    incoming: walkIns,
    sameAsExisting: walkIns != null && existing.walkInsAllowed === walkIns,
  });

  const incCats = (incoming.categories ?? []).filter(
    (c): c is string => typeof c === "string" && c.trim().length > 0
  );
  const curCats = parseCategories(existing.categories);
  out.push({
    col: "categories",
    existingEmpty: curCats.length === 0,
    incoming: incCats.length > 0 ? incCats : null,
    sameAsExisting: incCats.length > 0 && incCats.every((c) => curCats.includes(c)),
  });

  // Hours are staged as ONE proposal against event_days, never written: they
  // are the field this project has been burned on (OPE-479 — the MDI incident),
  // and event_days carry no provenance yet (OPE-433).
  const hours: Record<string, unknown> = {};
  if (!isEmpty(incoming.startTime)) hours.startTime = (incoming.startTime as string).trim();
  if (!isEmpty(incoming.endTime)) hours.endTime = (incoming.endTime as string).trim();
  if (!isEmpty(incoming.hoursNotes)) hours.hoursNotes = (incoming.hoursNotes as string).trim();
  // OPE-1731 — drop weekday hours for a weekday the occurrence never has.
  // Specimen: a Dec 4–6 (Fri–Sun) sale was staged "Wednesday 19:00–20:00",
  // the organizer's monthly MEETING time, read off the same page.
  const dayHours = filterDayHoursToOccurrence(
    incoming.dayHours,
    existing.startDate ?? null,
    existing.endDate ?? null
  );
  if (dayHours.length > 0) hours.dayHours = dayHours;
  out.push({
    col: "event_days.hours",
    existingEmpty: existing.hasDayHours !== true,
    incoming: Object.keys(hours).length > 0 ? hours : null,
    sameAsExisting: false,
  });

  // OPE-1484 — visitor facts. Fill-empty like everything else; `pet_friendly`
  // is empty when UNSET (NOT_PUBLISHED is an answer: we looked, they're silent).
  const fact = (
    col: string,
    curEmpty: boolean,
    cur: string | null | undefined,
    next: IncomingVisitorFact | null | undefined
  ): FieldCheck => {
    const inc = next && !isEmpty(next.value) && !isEmpty(next.excerpt) ? next : null;
    return {
      col,
      existingEmpty: curEmpty,
      incoming: inc ? { value: inc.value.trim(), excerpt: inc.excerpt.trim() } : null,
      sameAsExisting: inc != null && !curEmpty && cur === inc.value.trim(),
    };
  };
  out.push(
    fact(
      "parking_notes",
      isEmpty(existing.parkingNotes),
      existing.parkingNotes,
      incoming.parkingNotes
    ),
    fact(
      "accessibility_notes",
      isEmpty(existing.accessibilityNotes),
      existing.accessibilityNotes,
      incoming.accessibilityNotes
    ),
    fact(
      "pet_friendly",
      existing.petFriendly == null || existing.petFriendly === "UNSET",
      existing.petFriendly,
      incoming.petFriendly
    )
  );

  return out;
}

export interface EnrichDisposition {
  /** Fill-empty proposals: existing empty AND incoming present. */
  proposals: Record<string, unknown>;
  /** Every field the email carried a value for. */
  extractedFields: string[];
  /** Carried, but NOT staged because the event already holds a DIFFERENT
   *  value. This is the content a fill-empty rule drops on the floor — what an
   *  operator should compare by hand. */
  unstagedFields: string[];
  /** The incoming value for each `unstagedFields` entry. Read only by the
   *  OPE-1506 amendment: a validated contact's value replaces a filled field. */
  differing: Record<string, unknown>;
}

export function computeEnrichDisposition(
  existing: ExistingEnrichFields,
  incoming: IncomingEnrichFields
): EnrichDisposition {
  const proposals: Record<string, unknown> = {};
  const extractedFields: string[] = [];
  const unstagedFields: string[] = [];
  const differing: Record<string, unknown> = {};
  for (const f of fieldChecks(existing, incoming)) {
    if (f.incoming == null) continue;
    extractedFields.push(f.col);
    if (f.existingEmpty) proposals[f.col] = f.incoming;
    else if (!f.sameAsExisting) {
      unstagedFields.push(f.col);
      differing[f.col] = f.incoming;
    }
  }
  return { proposals, extractedFields, unstagedFields, differing };
}

/** Map an extractor event (+ submission URL) onto the incoming shape. */
export function incomingFromExtracted(
  url: string | null | undefined,
  event: Record<string, unknown>
): IncomingEnrichFields {
  const s = (k: string) => (typeof event[k] === "string" ? (event[k] as string) : null);
  const n = (k: string) => (typeof event[k] === "number" ? (event[k] as number) : null);
  return {
    imageUrl: s("imageUrl"),
    sourceUrl: url || null,
    description: s("description"),
    ticketUrl: s("ticketUrl"),
    ticketPriceMin: n("ticketPriceMin"),
    ticketPriceMax: n("ticketPriceMax"),
    vendorFeeMin: n("vendorFeeMin"),
    vendorFeeMax: n("vendorFeeMax"),
    vendorFeeNotes: s("vendorFeeNotes"),
    indoorOutdoor: s("indoorOutdoor"),
    estimatedAttendance: n("estimatedAttendance"),
    applicationUrl: s("applicationUrl"),
    applicationDeadline: s("applicationDeadline"),
    applicationInstructions: s("applicationInstructions"),
    walkInsAllowed: typeof event.walkInsAllowed === "boolean" ? event.walkInsAllowed : null,
    categories: Array.isArray(event.categories) ? (event.categories as string[]) : null,
    startTime: s("startTime"),
    endTime: s("endTime"),
    hoursNotes: s("hoursNotes"),
    scheduleText: s("scheduleText"),
    dayHours: Array.isArray(event.dayHours) ? (event.dayHours as unknown[]) : null,
    ...visitorFactsFromExtracted(event.visitorFacts),
  };
}

/** OPE-1484 — the extract route's `visitorFacts` (verbatim sentences) onto the
 *  incoming shape. Anything malformed reads as absent; nothing is inferred. */
function visitorFactsFromExtracted(raw: unknown): {
  parkingNotes: IncomingVisitorFact | null;
  accessibilityNotes: IncomingVisitorFact | null;
  petFriendly: IncomingVisitorFact | null;
} {
  const f = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const excerptOf = (v: unknown): string | null => {
    const e = v && typeof v === "object" ? (v as { excerpt?: unknown }).excerpt : null;
    return typeof e === "string" && e.trim().length > 0 ? e.trim() : null;
  };
  const parking = excerptOf(f.parking);
  const access = excerptOf(f.accessibility);
  const pet = excerptOf(f.pets);
  const petValue =
    f.pets && typeof f.pets === "object" ? (f.pets as { value?: unknown }).value : null;
  return {
    // A note's value IS the organizer's sentence, so value and excerpt match.
    parkingNotes: parking ? { value: parking, excerpt: parking } : null,
    accessibilityNotes: access ? { value: access, excerpt: access } : null,
    petFriendly:
      pet && (petValue === "YES" || petValue === "NO") ? { value: petValue, excerpt: pet } : null,
  };
}

/** Which match branch reached the stager — recorded so a future "only one
 *  branch ever writes" (the OPE-627 / OPE-1152 shape) is visible by GROUP BY. */
export type EnrichMatchPath =
  | "single-high" // submitExtractedEvent HIGH tier → already-exists reply
  | "fanout" // one page, N events, a child matched
  | "multi-source" // body + URLs, a candidate matched
  | "multi-url" // N URLs, one matched
  | "occurrence-exists" // submit route: the edition already exists under its series
  | "possible-duplicate" // submit route created a PENDING row tagged possible_duplicate_of
  | "text-match"; // OPE-1505 — no URL, extraction failed, the email's TEXT named a listed event

export interface StageEnrichInput {
  existingEventId: string;
  url: string | null | undefined;
  event: Record<string, unknown>;
  matchType: string | null;
  path: EnrichMatchPath;
  inboundEmailId: string | null;
  fromAddress: string | null;
}

export type StageEnrichOutcome =
  | { outcome: "proposed"; disposition: EnrichDisposition; applied?: string[] }
  | {
      outcome: "nothing-staged";
      disposition: EnrichDisposition;
      flagged: boolean;
      applied?: string[];
    }
  | { outcome: "event-missing" };

/**
 * Stage enrich-on-match for one matched submission. Writes exactly ONE
 * `admin_actions` row per match (proposed, or nothing-staged) so every match is
 * accounted for, and flags the inbound row when there is something for a human
 * to look at: a proposal, or content the fill-empty rule had to drop.
 *
 * Never mutates `events` / `event_days`. Throws on DB failure — callers wrap it
 * fail-soft (a staging hiccup must never fail a submission or its reply).
 */
export async function stageEnrichOnMatch(
  db: Db,
  input: StageEnrichInput
): Promise<StageEnrichOutcome> {
  const [existing] = await db
    .select({
      imageUrl: events.imageUrl,
      sourceUrl: events.sourceUrl,
      description: events.description,
      ticketUrl: events.ticketUrl,
      ticketPriceMinCents: events.ticketPriceMinCents,
      ticketPriceMaxCents: events.ticketPriceMaxCents,
      vendorFeeMinCents: events.vendorFeeMinCents,
      vendorFeeMaxCents: events.vendorFeeMaxCents,
      vendorFeeNotes: events.vendorFeeNotes,
      indoorOutdoor: events.indoorOutdoor,
      estimatedAttendance: events.estimatedAttendance,
      applicationUrl: events.applicationUrl,
      applicationDeadline: events.applicationDeadline,
      applicationInstructions: events.applicationInstructions,
      walkInsAllowed: events.walkInsAllowed,
      categories: events.categories,
      parkingNotes: events.parkingNotes,
      accessibilityNotes: events.accessibilityNotes,
      petFriendly: events.petFriendly,
      scheduleText: events.scheduleText,
      promoterId: events.promoterId,
      promoterWebsite: promoters.website,
      venueId: events.venueId,
      startDate: events.startDate,
      endDate: events.endDate,
    })
    .from(events)
    .leftJoin(promoters, eq(promoters.id, events.promoterId))
    .where(eq(events.id, input.existingEventId))
    .limit(1);
  if (!existing) return { outcome: "event-missing" };

  const [hoursRow] = await db
    .select({ id: eventDays.id })
    .from(eventDays)
    .where(and(eq(eventDays.eventId, input.existingEventId), isNotNull(eventDays.openTime)))
    .limit(1);

  const disposition = computeEnrichDisposition(
    { ...existing, hasDayHours: !!hoursRow },
    incomingFromExtracted(input.url, input.event)
  );
  // OPE-1506 — trusted senders and verified organizers: the allowed, empty
  // fields are WRITTEN (with citations) instead of staged; the rest stays a
  // proposal exactly as before. See enrich-auto-apply.ts for the predicate.
  let autoApply: {
    basis: AutoApplyBasis | null;
    reason: string;
    eligible: string[];
    applied: string[];
    overwritten?: string[];
    errors?: Record<string, string>;
    held?: Record<string, string>;
  } | null = null;
  const eligible = Object.keys(disposition.proposals).filter((f) => AUTO_APPLY_FIELDS.has(f));
  // OPE-1529 — one timestamp for this match's audit rows. The applied row is
  // written BEFORE the staged row and `created_at` has whole-second resolution,
  // so separate clocks could put the staged row a second later, and the
  // enrich-auto-apply probe (evidence >= demand) would read a working writer as
  // silent.
  const auditAt = new Date();
  // The amendment's candidates — decided below, once the basis is known.
  const overwriteCandidates = Object.keys(disposition.differing).filter((f) =>
    OVERWRITE_FIELDS.has(f)
  );
  if (input.inboundEmailId && eligible.length + overwriteCandidates.length > 0) {
    const unambiguous = isUnambiguousMatch(input.path, input.matchType);
    if (!unambiguous && !isTrustedVenueDatePath(input.path, input.matchType)) {
      autoApply = {
        basis: null,
        reason: `match not unambiguous (${input.path}/${input.matchType})`,
        eligible,
        applied: [],
      };
    } else {
      const b = await resolveAutoApplyBasis(db, {
        inboundEmailId: input.inboundEmailId,
        promoterId: existing.promoterId ?? null,
        promoterWebsite: existing.promoterWebsite ?? null,
      });
      // John, 2026-11-10 — a venue+date match qualifies for a TRUSTED sender
      // only, and only when it is provably the one overlapping event there.
      const venueDateRefusal =
        unambiguous || !b.basis
          ? null
          : b.basis !== "trusted"
            ? "a venue+date match qualifies for trusted senders only"
            : await venueDateMatchIsSingle(db, {
                eventId: input.existingEventId,
                venueId: existing.venueId ?? null,
                incoming: input.event,
              }).then((v) => (v.ok ? null : v.reason));
      if (!b.basis) {
        autoApply = { basis: null, reason: b.reason, eligible, applied: [] };
      } else if (venueDateRefusal) {
        autoApply = { basis: null, reason: venueDateRefusal, eligible, applied: [] };
      } else {
        // Amendment (John 2026-10-20 12:42 ET): ONLY a validated contact of this
        // promoter replaces filled fields; every other basis stays empty-only.
        const overwrites =
          b.basis === "verified-contact"
            ? Object.fromEntries(overwriteCandidates.map((f) => [f, disposition.differing[f]]))
            : {};
        const r = await applyEmptyFields(db, {
          eventId: input.existingEventId,
          proposals: disposition.proposals,
          inboundEmailId: input.inboundEmailId,
          receivedAt: b.receivedAt ?? null,
          overwrites,
          eventSourceUrl: existing.sourceUrl ?? null,
          promoterWebsite: existing.promoterWebsite ?? null,
        });
        if (r.applied.length > 0) {
          await recordEnrichApplied(db, {
            eventId: input.existingEventId,
            applied: r.applied,
            basis: b.basis,
            inboundEmailId: input.inboundEmailId,
            path: input.path,
            matchType: input.matchType,
            createdAt: auditAt,
          });
        }
        disposition.proposals = r.notApplied;
        // A replaced field is no longer content a human must compare by hand.
        const overwritten = r.applied.filter((a) => a.overwrote).map((a) => a.field);
        if (overwritten.length > 0) {
          disposition.unstagedFields = disposition.unstagedFields.filter(
            (f) => !overwritten.includes(f)
          );
          for (const f of overwritten) delete disposition.differing[f];
        }
        autoApply = {
          basis: b.basis,
          reason: b.reason,
          eligible: [...eligible, ...Object.keys(overwrites)],
          applied: r.applied.map((a) => a.field),
          ...(overwritten.length ? { overwritten } : {}),
          ...(Object.keys(r.errors).length ? { errors: r.errors } : {}),
          ...(Object.keys(r.held).length ? { held: r.held } : {}),
        };
      }
    }
  }

  const proposed = Object.keys(disposition.proposals).length > 0;
  // Flag when a human has something to do: review a proposal, or compare the
  // content that was carried but could not be staged. A match whose email
  // carried nothing new (or only what the event already says) is recorded but
  // not flagged — flagging it would be queue noise.
  // OPE-1506 — an auto-applied write is also something a human should see.
  const flag =
    proposed || disposition.unstagedFields.length > 0 || (autoApply?.applied.length ?? 0) > 0;

  await db.insert(adminActions).values({
    action: proposed ? ENRICH_PROPOSED_ACTION : ENRICH_NOTHING_STAGED_ACTION,
    actorUserId: null,
    targetType: "event",
    targetId: input.existingEventId,
    payloadJson: JSON.stringify({
      ...(proposed ? { proposals: disposition.proposals } : {}),
      extractedFields: disposition.extractedFields,
      unstagedFields: disposition.unstagedFields,
      matchType: input.matchType ?? null,
      path: input.path,
      source: input.url || null,
      inboundEmailId: input.inboundEmailId,
      fromAddress: input.fromAddress,
      // OPE-1506 — the auto-apply verdict, on every match that had an eligible
      // field: the probe reads `basis` + `eligible` here as its DEMAND.
      ...(autoApply ? { autoApply } : {}),
    }),
    createdAt: auditAt,
  });

  if (flag && input.inboundEmailId) {
    // SET only — never clears an operator's own flag.
    await db
      .update(inboundEmails)
      .set({ flaggedForReview: 1 })
      .where(eq(inboundEmails.id, input.inboundEmailId));
  }

  const applied = autoApply?.applied ?? [];
  return proposed
    ? { outcome: "proposed", disposition, applied }
    : { outcome: "nothing-staged", disposition, flagged: flag, applied };
}
