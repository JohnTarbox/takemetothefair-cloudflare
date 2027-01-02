export const dynamic = "force-dynamic";
import { raiseEventReviewFlag } from "@/lib/db/schema";
import { NextRequest, NextResponse } from "next/server";
import { detectPossibleDuplicate } from "@/lib/duplicates/venue-date-collision";
import { checkEventVenue } from "@/lib/venues/former-venue-guard";
import { and, eq } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { requireVerifiedSession } from "@/lib/api-auth";
import { getCloudflareDb } from "@/lib/cloudflare";
import { promoters, events, eventDays } from "@/lib/db/schema";
import { createSlug, computePublicDates, dollarsToCents } from "@/lib/utils";
import { resolveUniqueEventSlug, insertEventDaysBatched } from "@/lib/events/insert-helpers";
import { recordMutation } from "@/lib/audit/record-mutation";
import { validateRequestBody, promoterEventCreateSchema } from "@/lib/validations";
import { logError } from "@/lib/logger";
import { normalizeEventDate } from "@/lib/event-dates";
import { recomputeEventCompleteness } from "@/lib/completeness";
import { attachEventToSeries } from "@/lib/series/resolve-or-create-series";
import {
  buildFieldHistoryRows,
  fieldHistoryBeforeSelect,
  fieldHistoryInserts,
} from "@takemetothefair/db-schema/field-history";
import {
  changedVendorFields,
  promoterDateCitationStatements,
  citePromoterVendorFields,
} from "@/lib/events/promoter-vendor-citations";

interface EventDayInput {
  date: string;
  openTime: string;
  closeTime: string;
  notes?: string | null;
  closed?: boolean;
  vendorOnly?: boolean;
}

/**
 * Draft-save / submit endpoint for the promoter event wizard.
 *
 * Body is the same shape as POST /api/promoter/events, plus:
 *   - id?: existing event id to update (must belong to the signed-in promoter
 *          AND currently be in DRAFT status)
 *   - submit?: when true, transitions DRAFT → PENDING
 *
 * Without id: creates a new DRAFT event.
 * With id: updates the existing DRAFT (and optionally submits).
 * Returns { id, slug, status }.
 */
export async function POST(request: NextRequest) {
  const db = getCloudflareDb();
  // OPE-703 — a verified email before publishing to a public directory.
  //
  // Approved by John 2026-08-31 on a measured recommendation: this route's
  // ONLY callers are the promoter's own browser UI (src/app/promoter/events/
  // new/page.tsx), ingestion creates events through direct inserts and never
  // touches it, and all 6 real registered promoters were already verified when
  // this shipped. So it closes the last ungated owner-facing write at a cost of
  // zero affected accounts — the 717 "unverified" promoter owners are
  // `pending+…` ingestion placeholders that hold no session.
  const gate = await requireVerifiedSession();
  if (!gate.ok) return gate.response;
  const session = await auth();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const promoterResults = await db
      .select()
      .from(promoters)
      .where(eq(promoters.userId, session.user.id))
      .limit(1);

    if (promoterResults.length === 0) {
      return NextResponse.json(
        { error: "Promoter profile not found. Please complete your profile first." },
        { status: 404 }
      );
    }
    const promoter = promoterResults[0];

    // Parse raw body to pick up id/submit before validation trims them.
    const raw = (await request
      .clone()
      .json()
      .catch(() => ({}))) as {
      id?: string;
      submit?: boolean;
    };
    const existingId = typeof raw?.id === "string" ? raw.id : undefined;
    const submit = raw?.submit === true;
    // OPE-1393 (CLB7) — which fields the caller actually SENT. The create
    // schema fills absent keys (`categories ?? []`, `isStatewide: false`, …) and
    // turns an absent price/deadline into null, so `data` alone cannot tell
    // "cleared" from "not mentioned".
    const sent = (key: string) =>
      raw !== null && typeof raw === "object" && Object.prototype.hasOwnProperty.call(raw, key);

    const validation = await validateRequestBody(request, promoterEventCreateSchema);
    if (!validation.success) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }
    const data = validation.data;

    const isDiscontinuous = !!data.discontinuousDates;
    const eventDaysInput = (data.eventDays ?? []) as EventDayInput[];

    // Compute overall start/end from eventDays if discontinuous
    let startDate = data.startDate ?? null;
    let endDate = data.endDate ?? null;
    if (isDiscontinuous && eventDaysInput.length > 0) {
      const sorted = eventDaysInput.map((d) => d.date).sort();
      // OPE-482: normalizeEventDate (noon UTC), NOT parseDateOnly (midnight
      // UTC). Midnight-UTC is 8pm Eastern the previous day, so those rows
      // render one day early. Same fix the PUT handler's discontinuous branch
      // already carries — this create path was the one it missed.
      startDate = normalizeEventDate(sorted[0])?.toISOString() ?? null;
      endDate = normalizeEventDate(sorted[sorted.length - 1])?.toISOString() ?? null;
    }

    // Public date range (excludes vendor-only days)
    const { publicStartDate, publicEndDate } =
      eventDaysInput.length > 0
        ? computePublicDates(eventDaysInput)
        : {
            // OPE-543 — NULL, not a copy of start/end. Nothing invalidates such a
            // copy on a later date edit, and every reader falls back to start/end.
            publicStartDate: null,
            publicEndDate: null,
          };

    const finalStatus = submit ? "PENDING" : "DRAFT";

    // ─── Update existing draft ─────────────────────────────────────────
    if (existingId) {
      const [existing] = await db
        .select()
        .from(events)
        .where(and(eq(events.id, existingId), eq(events.promoterId, promoter.id)))
        .limit(1);
      if (!existing) {
        return NextResponse.json({ error: "Draft not found" }, { status: 404 });
      }
      if (existing.status !== "DRAFT") {
        return NextResponse.json(
          { error: "Only DRAFT events can be updated through this endpoint." },
          { status: 400 }
        );
      }

      // OPE-1393 (CLB7) — write ONLY the fields the caller sent. This used to
      // rewrite the whole row from the create schema, so a partial save wiped
      // categories/tags to [], prices and the deadline to null, and the event
      // days to nothing.
      const set: Partial<typeof events.$inferInsert> = {
        status: finalStatus,
        updatedAt: new Date(),
      };
      if (sent("name")) set.name = data.name;
      if (sent("description")) set.description = data.description;
      if (sent("venueId")) set.venueId = data.venueId || null;
      if (sent("stateCode")) set.stateCode = data.stateCode || null;
      if (sent("isStatewide")) set.isStatewide = data.isStatewide ?? false;
      // OPE-482: `new Date("YYYY-MM-DD")` is midnight UTC = 8pm Eastern the
      // previous day. normalizeEventDate anchors at noon UTC.
      const daysDriveDates = isDiscontinuous && sent("eventDays") && eventDaysInput.length > 0;
      if (sent("startDate") || daysDriveDates) set.startDate = normalizeEventDate(startDate);
      if (sent("endDate") || daysDriveDates) set.endDate = normalizeEventDate(endDate);
      if (sent("discontinuousDates")) set.discontinuousDates = isDiscontinuous;
      if (sent("eventDays")) {
        set.publicStartDate = publicStartDate;
        set.publicEndDate = publicEndDate;
      } else if (set.startDate !== undefined || set.endDate !== undefined) {
        // Dates moved, days untouched: re-derive the public span from the days
        // already stored (NULL when there are none — readers fall back).
        const storedDays = await db
          .select({ date: eventDays.date, vendorOnly: eventDays.vendorOnly })
          .from(eventDays)
          .where(eq(eventDays.eventId, existingId));
        const stored = computePublicDates(storedDays);
        set.publicStartDate = stored.publicStartDate;
        set.publicEndDate = stored.publicEndDate;
      }
      if (sent("categories")) set.categories = JSON.stringify(data.categories ?? []);
      if (sent("tags")) set.tags = JSON.stringify(data.tags ?? []);
      if (sent("ticketUrl")) set.ticketUrl = data.ticketUrl;
      if (sent("ticketPriceMin")) set.ticketPriceMinCents = dollarsToCents(data.ticketPriceMin);
      if (sent("ticketPriceMax")) set.ticketPriceMaxCents = dollarsToCents(data.ticketPriceMax);
      if (sent("imageUrl")) set.imageUrl = data.imageUrl;
      if (sent("vendorFeeMin")) set.vendorFeeMinCents = dollarsToCents(data.vendorFeeMin);
      if (sent("vendorFeeMax")) set.vendorFeeMaxCents = dollarsToCents(data.vendorFeeMax);
      if (sent("vendorFeeNotes")) set.vendorFeeNotes = data.vendorFeeNotes;
      if (sent("indoorOutdoor")) set.indoorOutdoor = data.indoorOutdoor;
      if (sent("estimatedAttendance")) set.estimatedAttendance = data.estimatedAttendance;
      if (sent("eventScale")) set.eventScale = data.eventScale;
      if (sent("applicationDeadline"))
        set.applicationDeadline = normalizeEventDate(data.applicationDeadline); // OPE-1396 (DUP9)
      if (sent("applicationUrl")) set.applicationUrl = data.applicationUrl;
      if (sent("applicationInstructions"))
        set.applicationInstructions = data.applicationInstructions;
      if (sent("walkInsAllowed")) set.walkInsAllowed = data.walkInsAllowed;

      // The row as it will stand after this save, for the checks below.
      const effectiveVenueId = set.venueId !== undefined ? set.venueId : existing.venueId;
      const effectiveEnd = set.endDate !== undefined ? set.endDate : existing.endDate;
      const effectiveStart = set.startDate !== undefined ? set.startDate : existing.startDate;

      // OPE-1180 — a FORMER venue after its closure is refused; inside the
      // closure's uncertainty window it is allowed and flagged for review.
      const formerVenue = await checkEventVenue(
        db,
        effectiveVenueId ?? null,
        effectiveEnd ?? effectiveStart ?? null
      );
      if (formerVenue.kind === "refuse") {
        return NextResponse.json({ error: formerVenue.message }, { status: 409 });
      }

      // OPE-1651 — a promoter editing their own event: per-field history,
      // attributed to their user, in the same batch as the UPDATE.
      const [historyBefore] = await db
        .select(fieldHistoryBeforeSelect(events, set))
        .from(events)
        .where(eq(events.id, existingId))
        .limit(1);
      const historyStmts = fieldHistoryInserts(
        db,
        buildFieldHistoryRows({
          table: events,
          entityType: "event",
          entityId: existingId,
          before: historyBefore,
          patch: set,
          actor: session.user.id,
          source: "api:POST /api/promoter/events/draft",
        })
      );
      const eventUpdate = db.update(events).set(set).where(eq(events.id, existingId));

      // OPE-2024 — cite a date this save CHANGED, so the row's confirmed dates
      // keep an organizer citation for the value actually stored. An autosave
      // that repeats the same date writes nothing. OPE-2054 — in the SAME batch
      // as the UPDATE (a failed citation fails the save, never leaves the new
      // date uncited), and a date cleared to null retires its old citation.
      const moved = (next: Date | null | undefined, prev: Date | null) =>
        next !== undefined && (next?.getTime() ?? null) !== (prev?.getTime() ?? null);
      const startMoved = moved(set.startDate, existing.startDate);
      const endMoved = moved(set.endDate, existing.endDate);
      const dateCitations = promoterDateCitationStatements(db, {
        eventId: existingId,
        promoterName: promoter.companyName,
        userId: session.user.id,
        route: "draft",
        startDate: startMoved ? (set.startDate ?? null) : null,
        endDate: endMoved ? (set.endDate ?? null) : null,
        cleared: [
          ...(startMoved && set.startDate === null ? (["start_date"] as const) : []),
          ...(endMoved && set.endDate === null ? (["end_date"] as const) : []),
        ],
        now: new Date(),
      });
      const alongside = [...historyStmts, ...dateCitations];
      if (alongside.length > 0) {
        await db.batch([eventUpdate, ...alongside] as unknown as Parameters<typeof db.batch>[0]);
      } else {
        await eventUpdate;
      }
      // OPE-767 — recorded as a reason, so it can be discharged on its own.
      if (formerVenue.kind === "flag") {
        await raiseEventReviewFlag(db, existingId, "former_venue");
      }

      // OPE-1680 — cite each vendor fee / deadline this save CHANGED (sent and
      // different from what was stored). The write supersedes the field's prior
      // active citation, so a re-save never leaves two active rows.
      const changed = changedVendorFields(sent, set, existing);
      await citePromoterVendorFields(db, {
        eventId: existingId,
        promoterName: promoter.companyName,
        userId: session.user.id,
        route: "draft",
        vendorFeeMin: changed.vendorFeeMin
          ? { submitted: data.vendorFeeMin, storedCents: set.vendorFeeMinCents ?? null }
          : { submitted: undefined, storedCents: null },
        vendorFeeMax: changed.vendorFeeMax
          ? { submitted: data.vendorFeeMax, storedCents: set.vendorFeeMaxCents ?? null }
          : { submitted: undefined, storedCents: null },
        applicationDeadline: changed.applicationDeadline
          ? { submitted: data.applicationDeadline, stored: set.applicationDeadline ?? null }
          : { submitted: undefined, stored: null },
        now: new Date(),
      });

      // Replace event days wholesale — simpler than diffing.
      // WS2a — shared D1-safe batched insert (was an inline unbatched insert).
      // OPE-433 scope 5 — a promoter replacing their own day set wholesale.
      // The DELETE is what makes this indistinguishable from a fabrication
      // afterwards: the old rows are gone, so only the audit says the hours
      // were REPLACED rather than invented.
      // OPE-1393 (CLB7) — only when the caller sent a day set; a save that does
      // not mention eventDays used to delete every stored day.
      if (sent("eventDays")) {
        await recordMutation(db, {
          entityType: "event_day",
          entityId: existingId,
          verb: "delete",
          actor: session.user.id,
          note: `promoter day-set replace on event ${existingId}`,
        });
        await db.delete(eventDays).where(eq(eventDays.eventId, existingId));
        await insertEventDaysBatched(db, existingId, eventDaysInput, session.user.id);
      }

      // OPE-472 (bounce) — the draft path never attached a series, so an
      // event finished here (submitted, or given its venue on a later save)
      // was born unparented: 4 PENDING rows since 08-20. Fill-only and
      // venue-gated, so it is a no-op until a venue exists and never re-parents.
      await attachEventToSeries(db, existingId, {
        name: set.name ?? existing.name,
        venueId: effectiveVenueId ?? null,
        promoterId: promoter.id,
      });

      return NextResponse.json({
        id: existingId,
        slug: existing.slug,
        status: finalStatus,
      });
    }

    // ─── Create new draft ──────────────────────────────────────────────
    const baseSlug = createSlug(data.name);
    if (!baseSlug) {
      return NextResponse.json(
        { error: "Event name must contain alphanumeric characters" },
        { status: 400 }
      );
    }

    // WS2a — shared helper (prefix-range query + findUniqueSlug). Was inlined.
    const slug = await resolveUniqueEventSlug(db, baseSlug);

    const newId = crypto.randomUUID();
    // OPE-627 — report-only duplicate check. Writes the flag; merges nothing.
    const possibleDuplicateOf = await detectPossibleDuplicate(db, {
      venueId: data.venueId || null,
      startDate: normalizeEventDate(startDate),
      endDate: normalizeEventDate(endDate),
      name: data.name,
      promoterId: promoter.id,
    });
    // OPE-1180 — a FORMER venue after its closure is refused; inside the
    // closure's uncertainty window it is allowed and flagged for review.
    const formerVenueNew = await checkEventVenue(
      db,
      data.venueId || null,
      normalizeEventDate(endDate) ?? normalizeEventDate(startDate)
    );
    if (formerVenueNew.kind === "refuse") {
      return NextResponse.json({ error: formerVenueNew.message }, { status: 409 });
    }
    const eventInsert = db.insert(events).values({
      possibleDuplicateOf,
      // OPE-433 — named explicitly rather than inherited from the DDL default.
      //
      // A promoter entering their OWN event is the strongest provenance we
      // have, so `true` is right here — but it must be a decision the writer
      // states, not a default it silently picks up. Every other insert path
      // names these; these two were the only ones that did not.
      //
      // `syncEnabled: false` is the more consequential half: a promoter's own
      // data must not be clobbered by a later scraper run. Inheriting `true`
      // meant an importer could overwrite the organizer's own listing.
      datesConfirmed: true,
      syncEnabled: false,
      id: newId,
      name: data.name,
      slug,
      description: data.description,
      venueId: data.venueId || null,
      stateCode: data.stateCode || null,
      isStatewide: data.isStatewide ?? false,
      promoterId: promoter.id,
      // OPE-482: see above — noon-UTC anchor, not midnight.
      startDate: normalizeEventDate(startDate),
      endDate: normalizeEventDate(endDate),
      publicStartDate,
      publicEndDate,
      discontinuousDates: isDiscontinuous,
      categories: JSON.stringify(data.categories ?? []),
      tags: JSON.stringify(data.tags ?? []),
      ticketUrl: data.ticketUrl,
      ticketPriceMinCents: dollarsToCents(data.ticketPriceMin),
      ticketPriceMaxCents: dollarsToCents(data.ticketPriceMax),
      imageUrl: data.imageUrl,
      status: finalStatus,
      vendorFeeMinCents: dollarsToCents(data.vendorFeeMin),
      vendorFeeMaxCents: dollarsToCents(data.vendorFeeMax),
      vendorFeeNotes: data.vendorFeeNotes,
      indoorOutdoor: data.indoorOutdoor,
      estimatedAttendance: data.estimatedAttendance,
      eventScale: data.eventScale,
      applicationDeadline: normalizeEventDate(data.applicationDeadline), // OPE-1396 (DUP9)
      applicationUrl: data.applicationUrl,
      applicationInstructions: data.applicationInstructions,
      walkInsAllowed: data.walkInsAllowed,
    });
    // OPE-2024 — the organizer's dates, stored with dates_confirmed = true.
    // OPE-2054 — cited in the SAME batch as the INSERT.
    const dateCitations = promoterDateCitationStatements(db, {
      eventId: newId,
      promoterName: promoter.companyName,
      userId: session.user.id,
      route: "draft",
      startDate: normalizeEventDate(startDate),
      endDate: normalizeEventDate(endDate),
      now: new Date(),
    });
    await db.batch([eventInsert, ...dateCitations] as unknown as Parameters<typeof db.batch>[0]);
    // OPE-767 — recorded as a reason, so it can be discharged on its own.
    if (formerVenueNew.kind === "flag") await raiseEventReviewFlag(db, newId, "former_venue");

    // OPE-1680 — the organizer is the source of any vendor fee / deadline
    // stored above; cite it.
    await citePromoterVendorFields(db, {
      eventId: newId,
      promoterName: promoter.companyName,
      userId: session.user.id,
      route: "draft",
      vendorFeeMin: {
        submitted: data.vendorFeeMin,
        storedCents: dollarsToCents(data.vendorFeeMin),
      },
      vendorFeeMax: {
        submitted: data.vendorFeeMax,
        storedCents: dollarsToCents(data.vendorFeeMax),
      },
      applicationDeadline: {
        submitted: data.applicationDeadline,
        stored: normalizeEventDate(data.applicationDeadline),
      },
      now: new Date(),
    });

    await recomputeEventCompleteness(db, newId);

    // WS2a — shared D1-safe batched insert (was an inline unbatched insert).
    await insertEventDaysBatched(db, newId, eventDaysInput);

    // OPE-472 (bounce) — see the update branch above.
    await attachEventToSeries(db, newId, {
      name: data.name,
      venueId: data.venueId || null,
      promoterId: promoter.id,
    });

    return NextResponse.json({ id: newId, slug, status: finalStatus }, { status: 201 });
  } catch (error) {
    await logError(db, {
      message: "Failed to save draft",
      error,
      source: "api/promoter/events/draft",
      request,
    });
    return NextResponse.json({ error: "Failed to save draft" }, { status: 500 });
  }
}

/**
 * Load a draft (or any promoter-owned event) for prefilling the wizard.
 * Used by "duplicate" and "continue editing" flows.
 */
export async function GET(request: NextRequest) {
  const db = getCloudflareDb();
  const session = await auth();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "id required" }, { status: 400 });
  }

  try {
    const [promoter] = await db
      .select()
      .from(promoters)
      .where(eq(promoters.userId, session.user.id))
      .limit(1);
    if (!promoter) {
      return NextResponse.json({ error: "Promoter profile not found" }, { status: 404 });
    }

    const [event] = await db
      .select()
      .from(events)
      .where(and(eq(events.id, id), eq(events.promoterId, promoter.id)))
      .limit(1);
    if (!event) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }

    const days = await db
      .select()
      .from(eventDays)
      .where(eq(eventDays.eventId, id))
      .orderBy(eventDays.date);

    return NextResponse.json({ event, eventDays: days });
  } catch (error) {
    await logError(db, {
      message: "Failed to load draft",
      error,
      source: "api/promoter/events/draft:GET",
      request,
    });
    return NextResponse.json({ error: "Failed to load draft" }, { status: 500 });
  }
}
