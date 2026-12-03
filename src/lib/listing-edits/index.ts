/**
 * OPE-1560 — organizer edits to a listing, staged until an admin approves.
 *
 * John, 2026-11-02 (OPE-1514, option C): the organizer submits changes, and
 * nothing public changes until they are reviewed. Two doors stage through here:
 * the promoter portal's edit form, and the no-account correction link when its
 * event is already public.
 *
 * A proposal stores only the fields that differ from the listing. Approval
 * replays them through PATCH /api/admin/events/[id] (see `toAdminPatch`), so an
 * approved proposal behaves exactly like the same edit typed by an admin: slug
 * redirect, day rows, field history, syndication.
 */
import { toIsoDateOnlyInVenueZone } from "@takemetothefair/datetime";
import { and, asc, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import * as schema from "@/lib/db/schema";
import { eventDays, eventEditProposals, events, promoters, venues } from "@/lib/db/schema";
import { PUBLIC_EVENT_STATUSES } from "@/lib/constants";
import { listingEditSchema, type ListingEditInput } from "@/lib/validations";

type Db = DrizzleD1Database<typeof schema>;

const PUBLIC = new Set<string>(PUBLIC_EVENT_STATUSES);
export const isPublicListing = (status: string | null) => PUBLIC.has(status ?? "");

export interface ListingDay {
  date: string;
  openTime: string | null;
  closeTime: string | null;
  notes: string | null;
  closed: boolean;
  vendorOnly: boolean;
}

export interface ListingFields {
  name: string;
  description: string | null;
  /** Calendar days, "YYYY-MM-DD". */
  startDate: string | null;
  endDate: string | null;
  venueId: string | null;
  stateCode: string | null;
  ticketUrl: string | null;
  imageUrl: string | null;
  eventDays: ListingDay[];
}
/** `promoterId` is a claim (./claim.ts), never part of an edit form's changes. */
export type ListingChanges = Partial<ListingFields> & { promoterId?: string };

const SCALARS = [
  "name",
  "description",
  "startDate",
  "endDate",
  "venueId",
  "stateCode",
  "ticketUrl",
  "imageUrl",
] as const;

const toDay = (d: Date | null) => (d ? toIsoDateOnlyInVenueZone(d) : null);

const normalizeDay = (d: {
  date: string;
  openTime?: string | null;
  closeTime?: string | null;
  notes?: string | null;
  closed?: boolean | null;
  vendorOnly?: boolean | null;
}): ListingDay => ({
  date: d.date,
  openTime: d.openTime || null,
  closeTime: d.closeTime || null,
  notes: d.notes || null,
  closed: !!d.closed,
  vendorOnly: !!d.vendorOnly,
});

/** The listing as an organizer edits it, or null if it is gone or merged away. */
export async function loadListing(
  db: Db,
  eventId: string
): Promise<{
  id: string;
  slug: string;
  status: string;
  fields: ListingFields;
} | null> {
  const [row] = await db
    .select({
      id: events.id,
      slug: events.slug,
      status: events.status,
      name: events.name,
      description: events.description,
      startDate: events.startDate,
      endDate: events.endDate,
      venueId: events.venueId,
      stateCode: events.stateCode,
      ticketUrl: events.ticketUrl,
      imageUrl: events.imageUrl,
    })
    .from(events)
    .where(and(eq(events.id, eventId), isNull(events.mergedInto)))
    .limit(1);
  if (!row) return null;
  const days = await db
    .select()
    .from(eventDays)
    .where(eq(eventDays.eventId, eventId))
    .orderBy(asc(eventDays.date));
  const { id, slug, status, startDate, endDate, ...rest } = row;
  return {
    id,
    slug,
    status,
    fields: {
      ...rest,
      startDate: toDay(startDate),
      endDate: toDay(endDate),
      eventDays: days.map(normalizeDay),
    },
  };
}

/**
 * Only the fields the input actually changes. Stored prose is passed through the
 * same sanitizer as the input first, so a form re-posting an untouched
 * description is not a change.
 */
export function diffListing(current: ListingFields, input: ListingEditInput): ListingChanges {
  const changes: Record<string, unknown> = {};
  for (const key of SCALARS) {
    const value = input[key];
    if (value === undefined) continue;
    const next = value || null;
    const stored =
      key === "name" || key === "description"
        ? (listingEditSchema.shape[key].safeParse(current[key]).data ?? current[key])
        : current[key];
    if (next !== (stored || null)) changes[key] = next;
  }
  if (input.eventDays !== undefined) {
    const next = input.eventDays.map(normalizeDay).sort((a, b) => a.date.localeCompare(b.date));
    if (JSON.stringify(next) !== JSON.stringify(current.eventDays)) changes.eventDays = next;
  } else if (changes.startDate || changes.endDate) {
    // The dates moved and the submitter sent no hours (the correction link has no
    // hours fields). A day row outside the new dates would keep the OLD dates on
    // the public page, so drop it here, where the reviewer can see it.
    const start = (changes.startDate as string) ?? current.startDate ?? "";
    const end = (changes.endDate as string) ?? current.endDate ?? start;
    const kept = current.eventDays.filter((d) => d.date >= start && d.date <= end);
    if (kept.length !== current.eventDays.length) changes.eventDays = kept;
  }
  return changes as ListingChanges;
}

/** Why the listing would be inconsistent after these changes, or null. */
export function listingProblem(current: ListingFields, changes: ListingChanges): string | null {
  const next = { ...current, ...changes };
  if (next.startDate && next.endDate && next.endDate < next.startDate)
    return "End date must be on or after the start date";
  if (changes.eventDays) {
    const dates = next.eventDays.map((d) => d.date);
    if (new Set(dates).size !== dates.length) return "Each date can appear only once in the hours";
    const outside = next.eventDays.find(
      (d) =>
        !d.vendorOnly &&
        ((next.startDate && d.date < next.startDate) || (next.endDate && d.date > next.endDate))
    );
    if (outside) return `The hours include ${outside.date}, which is outside the event's dates`;
  }
  return null;
}

export type StageResult =
  { ok: true; outcome: "staged" | "withdrawn"; fields: string[] } | { ok: false; error: string };

/**
 * Stage one submission. A promoter's new submission replaces their own pending
 * one, because the form shows it back to them to build on; submitting the live
 * values again withdraws it. Correction links never replace each other.
 */
export async function stageListingEdit(
  db: Db,
  args: {
    eventId: string;
    current: ListingFields;
    input: ListingEditInput;
    source: "promoter_portal" | "correction_link";
    userId: string | null;
    now?: Date;
  }
): Promise<StageResult> {
  const { eventId, current, input, source, userId } = args;
  const now = args.now ?? new Date();
  const changes = diffListing(current, input);
  const fields = Object.keys(changes);
  const problem = listingProblem(current, changes);
  if (problem) return { ok: false, error: problem };
  if (changes.venueId) {
    const [venue] = await db
      .select({ id: venues.id })
      .from(venues)
      .where(eq(venues.id, changes.venueId))
      .limit(1);
    if (!venue) return { ok: false, error: "That venue no longer exists. Pick another." };
  }

  const note = input.note?.trim() || null;
  const pending =
    source === "promoter_portal"
      ? await db
          .select({ id: eventEditProposals.id })
          .from(eventEditProposals)
          .where(
            and(
              eq(eventEditProposals.eventId, eventId),
              eq(eventEditProposals.source, source),
              eq(eventEditProposals.submittedBy, userId ?? ""),
              eq(eventEditProposals.decision, "pending")
            )
          )
      : [];
  if (fields.length === 0 && !note && pending.length === 0)
    return { ok: false, error: "Nothing changed" };

  const stmts: unknown[] = [];
  if (pending.length)
    stmts.push(
      db
        .update(eventEditProposals)
        .set({ decision: "superseded", reviewedAt: now })
        .where(
          and(
            eq(eventEditProposals.eventId, eventId),
            eq(eventEditProposals.source, source),
            eq(eventEditProposals.submittedBy, userId ?? ""),
            eq(eventEditProposals.decision, "pending")
          )
        )
    );
  const staging = fields.length > 0 || note !== null;
  if (staging)
    stmts.push(
      db.insert(eventEditProposals).values({
        id: crypto.randomUUID(),
        eventId,
        source,
        submittedBy: userId,
        changes: JSON.stringify(changes),
        note,
        createdAt: now,
      })
    );
  await db.batch(stmts as unknown as Parameters<typeof db.batch>[0]);
  return { ok: true, outcome: staging ? "staged" : "withdrawn", fields };
}

/** The body PATCH /api/admin/events/[id] takes for these changes. */
export function toAdminPatch(changes: ListingChanges): Record<string, unknown> {
  const { startDate, endDate, ...rest } = changes;
  return {
    ...rest,
    ...(startDate ? { startDate: `${startDate}T12:00:00.000Z` } : {}),
    ...(endDate ? { endDate: `${endDate}T12:00:00.000Z` } : {}),
  };
}

export interface PromoterListing {
  id: string;
  name: string;
  isPublic: boolean;
  /** Live values with the promoter's own pending changes laid over them. */
  form: ListingFields;
  latest: {
    decision: "pending" | "approved" | "rejected";
    createdAt: string;
    note: string | null;
    reviewNote: string | null;
  } | null;
}

/**
 * The signed-in promoter's own listing. Same ownership rule as the rest of the
 * portal (OPE-1513): someone else's event and a merged one both read as missing.
 * A DRAFT is edited in the create form, not here.
 */
export async function loadPromoterListing(
  db: Db,
  userId: string,
  eventId: string
): Promise<{ view: PromoterListing; current: ListingFields } | null> {
  const [owned] = await db
    .select({ id: events.id })
    .from(events)
    .innerJoin(promoters, eq(events.promoterId, promoters.id))
    .where(and(eq(events.id, eventId), eq(promoters.userId, userId), ne(events.status, "DRAFT")))
    .limit(1);
  const listing = owned ? await loadListing(db, eventId) : null;
  if (!listing) return null;
  const [latest] = await db
    .select()
    .from(eventEditProposals)
    .where(
      and(
        eq(eventEditProposals.eventId, eventId),
        eq(eventEditProposals.source, "promoter_portal"),
        eq(eventEditProposals.submittedBy, userId),
        inArray(eventEditProposals.decision, ["pending", "approved", "rejected"])
      )
    )
    .orderBy(desc(eventEditProposals.createdAt))
    .limit(1);
  const pending =
    latest?.decision === "pending" ? (JSON.parse(latest.changes) as ListingChanges) : {};
  return {
    current: listing.fields,
    view: {
      id: listing.id,
      name: listing.fields.name,
      isPublic: isPublicListing(listing.status),
      form: { ...listing.fields, ...pending },
      latest: latest
        ? {
            decision: latest.decision as "pending" | "approved" | "rejected",
            createdAt: latest.createdAt.toISOString(),
            note: latest.note,
            reviewNote: latest.reviewNote,
          }
        : null,
    },
  };
}
