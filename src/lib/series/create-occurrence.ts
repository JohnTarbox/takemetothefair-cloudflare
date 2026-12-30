/**
 * EH3 P3.1 — DB-aware create_occurrence core, extracted from the
 * `/api/admin/occurrences/create` route (K34, 2026-06-26) so the discovery /
 * community-suggestion ingest path can attach a matched edition as an occurrence
 * in-process, without a self-fetch. The route, the `create_occurrence` MCP tool,
 * and the K27 rollover all funnel through here. Pure field-inheritance stays in
 * create-occurrence-core.ts; this module owns the lookup + idempotency + insert.
 */
import { systemActor, updateWithFieldHistory } from "@takemetothefair/db-schema/field-history";
import { raiseEventReviewFlag } from "@/lib/db/schema";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { events, eventSeries, eventDays, adminActions } from "@/lib/db/schema";
import {
  createSlug,
  appendSlugSegment,
  classifySource,
  deriveEditionKey,
  isEditionKey,
  unsafeSlug,
} from "@takemetothefair/utils";
import { partitionEventCategories } from "@takemetothefair/constants";

/** Tolerant read of the stored JSON array; a malformed value is no categories. */
function parseCategoriesJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}
import { getVenueZoneYear } from "@/lib/datetime";
import { checkEventVenue } from "@/lib/venues/former-venue-guard";
import {
  inheritSeriesDefaults,
  type SeriesRow,
  type OccurrenceOverrides,
} from "./create-occurrence-core";
import { raiseHoursReviewFlag } from "@/lib/events/hours-review-flag";

type Db = Database;

export interface CreateOccurrenceInput {
  seriesId: string;
  /** Edition year — idempotency key (one occurrence per series per year). */
  year: number;
  overrides?: OccurrenceOverrides;
  rolledFromEventId?: string | null;
  actorUserId?: string | null;
  /** Provenance on the inserted row. Defaults mirror the admin route. */
  sourceName?: string;
  ingestionMethod?: string;
  /**
   * OPE-581 — the URL the occurrence was discovered from. Without it a
   * discovery-created event is indistinguishable from a hand-entered one, which
   * is the provenance corruption OPE-491 fixed on the plain write path; this
   * route was never covered by that fix.
   */
  sourceUrl?: string | null;
  /**
   * OPE-1327 — the edition key, on a multi-edition series only (ignored on an
   * annual one). Omitted → derived from `overrides.startDate` (`YYYY-MM`, venue
   * zone). Pass an explicit key (`2027-05-xli`) to resolve a same-month clash.
   */
  editionKey?: string | null;
}

export type CreateOccurrenceResult =
  | { created: false; reason: "series_not_found"; year: number }
  /**
   * OPE-1327 — a multi-edition series needs a key: none given, no start date to
   * derive one from, or the given key is malformed.
   */
  | { created: false; reason: "edition_key_required"; message: string; year: number }
  | {
      created: false;
      reason: "occurrence_exists";
      existingEventId: string;
      year: number;
      /** OPE-1327 — set when the clash was on a multi-edition key. */
      editionKey?: string;
      /**
       * OPE-28 — for a sub-annual (FREQ=MONTHLY/WEEKLY/DAILY) series, true when
       * the incoming date was attached as a NEW event_day on the existing
       * year-occurrence (false = that date was already present / not sub-annual).
       */
      attachedEventDay?: boolean;
    }
  | { created: false; reason: "promoter_required"; year: number }
  /** OPE-1180 — an EXPLICIT venue override is a FORMER venue closed before this date. */
  | { created: false; reason: "former_venue_after_closure"; message: string; year: number }
  | { created: true; occurrenceId: string; slug: string; year: number; editionKey?: string };

/** Year of an existing series sibling — from its start date, else a -YYYY slug suffix. */
function siblingYear(startDate: Date | null, slug: string): number | null {
  // OPE-482: Eastern calendar year — a late-December occurrence stored at an
  // end-of-day Eastern anchor has a UTC year one ahead, which would make the
  // sibling-clash check compare against the wrong year.
  if (startDate) return getVenueZoneYear(startDate);
  const m = slug.match(/-(\d{4})$/);
  return m ? Number.parseInt(m[1], 10) : null;
}

/** UTC `YYYY-MM-DD` key for an event_days row. */
function utcDateKey(d: Date): string {
  return new Date(d).toISOString().slice(0, 10);
}

/** A sub-annual series (monthly/weekly/daily) legitimately has multiple dates
 *  within one year, so a same-year hit is a NEW DATE — not a duplicate. */
function isSubAnnual(recurrenceRule: string | null): boolean {
  return /FREQ=(MONTHLY|WEEKLY|DAILY)/i.test(recurrenceRule ?? "");
}

/**
 * OPE-28 — attach `date` as an event_day to an existing sub-annual occurrence,
 * idempotently. Returns true when a new day row was inserted, false when that
 * date was already present. Also flips the occurrence to discontinuous_dates and
 * widens its end_date when the new date extends the range.
 */
async function attachDateAsEventDay(
  db: Db,
  occurrenceId: string,
  currentEndDate: Date | null,
  date: Date,
  actorUserId: string | null
): Promise<boolean> {
  const dateKey = utcDateKey(date);
  const existing = await db
    .select({ id: eventDays.id })
    .from(eventDays)
    .where(and(eq(eventDays.eventId, occurrenceId), eq(eventDays.date, dateKey)))
    .limit(1);
  if (existing.length > 0) return false; // idempotent — that date is already a day

  const now = new Date();
  await db.insert(eventDays).values({
    id: crypto.randomUUID(),
    eventId: occurrenceId,
    date: dateKey,
    createdAt: now,
  });
  // OPE-759 — a day inserted with no hours at all. This writer never raised
  // the hours flag, so a series occurrence built date-by-date stayed unflagged
  // however many hourless days it accumulated.
  await raiseHoursReviewFlag(db, occurrenceId);
  // OPE-1653 — attaching a day can widen the public end date; keep the old one.
  await updateWithFieldHistory(db, {
    table: events,
    entityType: "event",
    entityId: occurrenceId,
    patch: {
      discontinuousDates: true,
      // Widen the visible range only when the new date is later than the current end.
      endDate: currentEndDate && currentEndDate >= date ? currentEndDate : date,
      updatedAt: now,
    },
    actor: actorUserId ?? systemActor("create-occurrence"),
    source: "lib:series/create-occurrence",
    at: now,
  });
  await db.insert(adminActions).values({
    action: "event.occurrence_day_attached",
    actorUserId,
    targetType: "event",
    targetId: occurrenceId,
    payloadJson: JSON.stringify({ date: dateKey, via: "discovery-occurrence" }),
    createdAt: now,
  });
  return true;
}

/**
 * Create a new dated occurrence under a series — NEVER mutating a past one.
 * Skeleton posture (TENTATIVE, dates_confirmed=false, flagged_for_review, dates
 * only from explicit overrides). Year-bucketed idempotency. Returns a discrim-
 * inated result the caller maps to HTTP (route) or a submit response (ingest).
 */
export async function createOccurrenceForSeries(
  db: Db,
  input: CreateOccurrenceInput
): Promise<CreateOccurrenceResult> {
  const { seriesId, year } = input;

  const [series] = await db
    .select({
      id: eventSeries.id,
      name: eventSeries.name,
      venueId: eventSeries.venueId,
      promoterId: eventSeries.promoterId,
      recurrenceRule: eventSeries.recurrenceRule,
      description: eventSeries.description,
      imageUrl: eventSeries.imageUrl,
      categories: eventSeries.categories,
      tags: eventSeries.tags,
      primaryAudience: eventSeries.primaryAudience,
      publicAccess: eventSeries.publicAccess,
      editionMode: eventSeries.editionMode,
    })
    .from(eventSeries)
    .where(eq(eventSeries.id, seriesId))
    .limit(1);

  if (!series) return { created: false, reason: "series_not_found", year };

  // OPE-1327 — a multi-edition series keys idempotency on the EDITION, not the
  // year: May and October of one year are two occurrences, not a duplicate.
  const multi = series.editionMode === "multi";
  let editionKey: string | null = null;
  if (multi) {
    editionKey = input.editionKey
      ? isEditionKey(input.editionKey)
        ? input.editionKey
        : null
      : deriveEditionKey(input.overrides?.startDate ?? null);
    if (!editionKey) {
      return {
        created: false,
        reason: "edition_key_required",
        message: input.editionKey
          ? `edition_key "${input.editionKey}" is not YYYY-MM or YYYY-MM-<lowercase-suffix>`
          : "this series is multi-edition: pass edition_key, or a start_date to derive it from",
        year,
      };
    }
  }

  // Idempotency: one occurrence per series per year (annual) or per edition key
  // (multi). OPE-1327 — a REJECTED row or a merge tombstone is not a sibling: it
  // holds no public page, so it must not stop a real edition being created.
  const siblings = await db
    .select({
      id: events.id,
      slug: events.slug,
      startDate: events.startDate,
      endDate: events.endDate,
      editionKey: events.editionKey,
    })
    .from(events)
    .where(
      and(eq(events.seriesId, seriesId), ne(events.status, "REJECTED"), isNull(events.mergedInto))
    );
  const clash = multi
    ? siblings.find((s) => s.editionKey === editionKey)
    : siblings.find((s) => siblingYear(s.startDate ?? null, s.slug) === year);
  if (clash && multi) {
    return {
      created: false,
      reason: "occurrence_exists",
      existingEventId: clash.id,
      year,
      editionKey: editionKey!,
    };
  }
  if (clash) {
    // OPE-28 — for a sub-annual series (FREQ=MONTHLY/WEEKLY), a same-year hit is
    // a NEW DATE of the existing year-occurrence, not a duplicate: attach it as
    // an event_day rather than dropping it (the bug that minted month-suffixed
    // siblings). Annual series keep the no-op (a same-year hit is a true dupe).
    const incomingStart = input.overrides?.startDate ?? null;
    if (isSubAnnual(series.recurrenceRule) && incomingStart) {
      const attachedEventDay = await attachDateAsEventDay(
        db,
        clash.id,
        clash.endDate ?? null,
        incomingStart,
        input.actorUserId ?? null
      );
      return {
        created: false,
        reason: "occurrence_exists",
        existingEventId: clash.id,
        year,
        attachedEventDay,
      };
    }
    return { created: false, reason: "occurrence_exists", existingEventId: clash.id, year };
  }

  const values = inheritSeriesDefaults(series as SeriesRow, input.overrides ?? {}, {
    rolledFromEventId: input.rolledFromEventId ?? null,
  });

  // events.promoter_id is NOT NULL — a series with no default promoter needs one.
  if (!values.promoterId) return { created: false, reason: "promoter_required", year };

  // OPE-1180 — never place an occurrence at a venue that had closed by then.
  // An explicit override is the caller's choice, so it is refused with the
  // reason; a venue INHERITED from the series is dropped (the occurrence is
  // already flagged for review), because the series outlived its old grounds.
  const formerVenue = await checkEventVenue(db, values.venueId, values.endDate ?? values.startDate);
  if (formerVenue.kind === "refuse") {
    if (input.overrides?.venueId) {
      return {
        created: false,
        reason: "former_venue_after_closure",
        message: formerVenue.message,
        year,
      };
    }
    values.venueId = null;
  }

  // Year-suffixed slug, uniqueness-resolved (mirrors suggest_event).
  //
  // OPE-581 — do not stamp a year the name already ends with. Discovery names
  // its finds "<Event> 2027", so the unconditional suffix produced
  // `provincetown-portuguese-festival-2027-2027`. Matched on the exact year
  // being appended rather than any trailing 4 digits, so an event legitimately
  // named for a different number keeps its suffix.
  const nameEndsWithYear = new RegExp(`(^|[^0-9])${year}$`).test(values.name.trim());
  const baseSlug = createSlug(nameEndsWithYear ? values.name : `${values.name} ${year}`);
  let finalSlug = baseSlug;
  let suffix = 0;
  for (;;) {
    const candidate = suffix > 0 ? appendSlugSegment(baseSlug, suffix) : baseSlug;
    const existing = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.slug, unsafeSlug(candidate)))
      .limit(1);
    if (existing.length === 0) {
      finalSlug = candidate;
      break;
    }
    suffix++;
  }

  const eventId = crypto.randomUUID();
  const now = new Date();
  await db.insert(events).values({
    id: eventId,
    seriesId: values.seriesId,
    // OPE-1327 — stored and frozen; NULL on every annual-series occurrence.
    editionKey,
    name: values.name,
    slug: finalSlug,
    description: values.description,
    promoterId: values.promoterId,
    venueId: values.venueId,
    startDate: values.startDate,
    endDate: values.endDate,
    datesConfirmed: values.datesConfirmed,
    recurrenceRule: values.recurrenceRule,
    // OPE-1956 — only ever an explicit override (occurrence routing); null otherwise.
    scheduleText: values.scheduleText,
    // OPE-1058 — a copy path, filtered rather than trusted. The series row was
    // validated when it was written, but this is a WRITE to events.categories
    // and the guard is keyed on the act, not on where the value came from: a
    // series predating the allow-list must not seed new rows with off-list
    // values.
    categories: JSON.stringify(
      partitionEventCategories(parseCategoriesJson(values.categories)).kept
    ),
    tags: values.tags ?? "[]",
    imageUrl: values.imageUrl,
    primaryAudience: values.primaryAudience,
    publicAccess: values.publicAccess,
    status: values.status,
    lifecycleStatus: values.lifecycleStatus,
    rolledFromEventId: values.rolledFromEventId,
    sourceName: input.sourceName ?? "series-occurrence",
    ingestionMethod: input.ingestionMethod ?? "admin_manual",
    sourceUrl: input.sourceUrl ?? null,
    // OPE-1839 — as on every other create path; null when no source was given.
    sourceDomain: classifySource(input.sourceName, input.sourceUrl).sourceDomain,
    syncEnabled: false,
    createdAt: now,
    updatedAt: now,
  });

  await db.insert(adminActions).values({
    action: "event.occurrence_created",
    actorUserId: input.actorUserId ?? null,
    targetType: "event",
    targetId: eventId,
    payloadJson: JSON.stringify({
      series_id: values.seriesId,
      year,
      ...(editionKey ? { edition_key: editionKey } : {}),
      slug: finalSlug,
      rolled_from_event_id: values.rolledFromEventId,
      source: input.sourceName ?? "series-occurrence",
    }),
    createdAt: now,
  });

  // OPE-767 — recorded as a reason, so it can be discharged on its own.
  if (values.flaggedForReview) await raiseEventReviewFlag(db, eventId, "new_occurrence");

  return {
    created: true,
    occurrenceId: eventId,
    slug: finalSlug,
    year,
    ...(editionKey ? { editionKey } : {}),
  };
}
