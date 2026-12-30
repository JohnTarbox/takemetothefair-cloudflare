export const dynamic = "force-dynamic";
import { raiseEventReviewFlag } from "@/lib/db/schema";
import { NextResponse } from "next/server";
import { detectPossibleDuplicate } from "@/lib/duplicates/venue-date-collision";
import {
  venueStateConflict,
  sourceOutsideNewEngland,
  venueMintPolicyRefusal,
  type VenueMintPolicyRefusal,
} from "@takemetothefair/utils";
import { resolveIngestVenue } from "@/lib/venues/former-venue-guard";
import { gateDatesConfirmed } from "@takemetothefair/utils";
import { withAuth } from "@/lib/api/with-auth";
import { recordMutation } from "@/lib/audit/record-mutation";
import { events, venues, promoters, eventSchemaOrg } from "@/lib/db/schema";
import { attachEventToSeries } from "@/lib/series/resolve-or-create-series";
import { parseJsonLd } from "@/lib/schema-org";
import { isUnfetchableSource } from "@takemetothefair/utils";
import { eq } from "drizzle-orm";
import { createSlug, dollarsToCents, appendSlugSegment, unsafeSlug } from "@/lib/utils";
import { resolveUniqueEventSlug, insertEventDaysBatched } from "@/lib/events/insert-helpers";
import type { VenueOption, ExtractedEventData } from "@/lib/url-import/types";
import { inferCategoriesFromName } from "@/lib/url-import/infer-categories";
import { UNCATEGORIZED_EVENT_CATEGORY, partitionEventCategories } from "@takemetothefair/constants";
import { logError } from "@/lib/logger";
import { recomputeEventCompleteness } from "@/lib/completeness";
import { citeAdminVendorFields } from "@/lib/events/admin-vendor-citations";
import { logEnrichment } from "@/lib/enrichment-log";
import { normalizeEventDate } from "@/lib/event-dates";
import { areDatesContiguous } from "@takemetothefair/utils";
import { getCloudflareEnv } from "@/lib/cloudflare";
import { geocodeNewVenue } from "@/lib/venues/geocode-one";
import { loadClassifications, gateUrlForField } from "@/lib/url-classification";
import { pingIndexNow, indexNowUrlFor } from "@/lib/indexnow";
import { evaluateGates } from "@/lib/event-date-gates";
import { classifySource } from "@/lib/source-classification";
import { eventDaysFromHours, eventRunDates } from "@/lib/url-import/deterministic/hours-block";

interface ImportRequest {
  event: ExtractedEventData & {
    datesConfirmed?: boolean;
  };
  venueOption: VenueOption;
  promoterId: string;
  sourceUrl?: string;
  jsonLd?: Record<string, unknown>; // JSON-LD from the source page for schema.org storage
}

export const POST = withAuth({ role: "ADMIN" }, async ({ request, db, session }) => {
  try {
    const body = (await request.json()) as ImportRequest;
    const { event, venueOption, promoterId, sourceUrl, jsonLd } = body;

    // Validate required fields
    if (!event.name) {
      return NextResponse.json(
        { success: false, error: "Event name is required" },
        { status: 400 }
      );
    }

    if (!promoterId) {
      return NextResponse.json({ success: false, error: "Promoter is required" }, { status: 400 });
    }

    // Verify promoter exists
    const promoter = await db.select().from(promoters).where(eq(promoters.id, promoterId)).limit(1);

    if (promoter.length === 0) {
      return NextResponse.json({ success: false, error: "Promoter not found" }, { status: 400 });
    }

    // Handle venue
    let venueId: string | null = null;
    let venueStateMismatch: { sourceState: string; venueState: string } | null = null;
    let newVenueSlug: string | null = null;
    // OPE-1884 — a new venue the shared mint policy refuses (outside New
    // England, or only a town name) is not created; the event saves venue-less
    // and PENDING, and the response says why.
    const venueMintRefusal: VenueMintPolicyRefusal | null =
      venueOption.type === "new"
        ? venueMintPolicyRefusal({
            name: venueOption.name,
            address: venueOption.address,
            city: venueOption.city,
            state: venueOption.state,
          })
        : null;

    if (venueOption.type === "existing") {
      // Verify venue exists
      const existingVenue = await db
        .select()
        .from(venues)
        .where(eq(venues.id, venueOption.id))
        .limit(1);

      if (existingVenue.length === 0) {
        return NextResponse.json({ success: false, error: "Venue not found" }, { status: 400 });
      }
      // OPE-1206 — the page's own state (JSON-LD addressRegion, surfaced by the
      // extractor as event.venueState) vs the venue picked for it. A mismatch
      // is NOT linked: the event saves venue-less, PENDING and flagged, and the
      // response says why — never an Oregon show on a Maine building.
      const conflict = venueStateConflict(event.venueState, existingVenue[0].state);
      if (conflict) {
        venueStateMismatch = conflict;
      } else {
        venueId = venueOption.id;
      }
    } else if (venueOption.type === "new" && !venueMintRefusal) {
      // Create new venue
      const venueSlug = createSlug(venueOption.name);

      // Check if venue slug already exists
      let finalVenueSlug = venueSlug;
      let slugSuffix = 0;
      while (true) {
        const existingSlug = await db
          .select()
          .from(venues)
          .where(
            eq(venues.slug, unsafeSlug(slugSuffix > 0 ? `${venueSlug}-${slugSuffix}` : venueSlug))
          )
          .limit(1);
        if (existingSlug.length === 0) break;
        slugSuffix++;
      }
      if (slugSuffix > 0) {
        finalVenueSlug = appendSlugSegment(venueSlug, slugSuffix);
      }

      const newVenueId = crypto.randomUUID();
      // OPE-433 scope 5 — see the sibling note in /api/admin/import. Naming the
      // importer is what removes it from the specimen's list of
      // indistinguishable suspects.
      await recordMutation(db, {
        entityType: "venue",
        entityId: newVenueId,
        verb: "create",
        actor: "admin-import-url",
        after: { name: venueOption.name, address: venueOption.address },
        note: "url import venue create",
      });
      await db.insert(venues).values({
        id: newVenueId,
        name: venueOption.name,
        slug: finalVenueSlug,
        address: venueOption.address || "",
        city: venueOption.city || "",
        state: venueOption.state || "",
        zip: "",
        status: "ACTIVE",
      });
      venueId = newVenueId;
      newVenueSlug = finalVenueSlug;

      // OPE-408 — routed through the CONFIDENCE GATE.
      //
      // This block used to call `geocodeAddress`, which drops `locationType` and
      // stores Google's top hit unconditionally. Google's fallback for a miss is a
      // CITY CENTROID (`APPROXIMATE`) — a confident-looking pin that can sit miles
      // from a rural fairground's gate, which then silently mis-attributes photos.
      // The geocode-venues route has refused those since OPE-207 ("better a flagged
      // blank than a wrong pin") and OPE-219 exists because forcing them produced
      // four wrong pins that had to be reverted. This ingest path never had that
      // gate, so it was writing exactly what the sweep refuses.
      //
      // geocodeNewVenue applies preflight + judge and never throws, so the venue is
      // still created if Google is slow or the answer is untrustworthy.
      await geocodeNewVenue(db, newVenueId, getCloudflareEnv().GOOGLE_MAPS_API_KEY);
    }
    // For type === "none", venueId remains null

    // Generate event slug. WS2a — shared prefix-range resolver (was a
    // per-candidate while-loop; now `base-2` first on collision, not `base-1`).
    const eventSlug = createSlug(event.name);
    const finalEventSlug = await resolveUniqueEventSlug(db, eventSlug);

    // Determine if this is a discontinuous (specific dates) event
    const hasSpecificDates = event.specificDates && event.specificDates.length > 0;

    // Parse dates
    let startDate: Date | null = null;
    let endDate: Date | null = null;

    if (hasSpecificDates) {
      // Auto-compute from specificDates
      const sorted = [...event.specificDates!].sort();
      // OPE-482: normalizeEventDate (noon UTC), NOT parseDateOnly (midnight
      // UTC). Midnight-UTC is 8pm Eastern the previous day, so those rows
      // render one day early. Same fix the PUT handler's discontinuous branch
      // already carries — this create path was the one it missed.
      startDate = normalizeEventDate(sorted[0]);
      endDate = normalizeEventDate(sorted[sorted.length - 1]);
    } else {
      // A3 (Dev backlog 2026-06-05): route through normalizeEventDate so
      // a bare YYYY-MM-DD lands at noon UTC (canonical anchor), matching
      // every other ingest path.
      startDate = normalizeEventDate(event.startDate);
      endDate = normalizeEventDate(event.endDate);
    }

    // Resolve state_code: explicit from extractor wins, then venueState hint,
    // then look up the state on a newly-attached venue if we have one.
    let resolvedStateCode = event.stateCode || event.venueState || null;
    if (!resolvedStateCode && venueId) {
      const venueRow = await db
        .select({ state: venues.state })
        .from(venues)
        .where(eq(venues.id, venueId))
        .limit(1);
      resolvedStateCode = venueRow[0]?.state ?? null;
    }

    // Gate the ticket URL against the domain classification table — same lookup
    // is reused below for the schema.org audit row.
    const urlClassifications = await loadClassifications(db);
    const gatedTicketUrl = gateUrlForField(
      event.ticketUrl || sourceUrl || null,
      "ticket",
      urlClassifications
    );
    // OPE-198 — gate the vendor application URL the same way (rejects
    // aggregator/social hosts that shouldn't be presented as an apply link).
    const gatedApplicationUrl = gateUrlForField(
      event.applicationUrl || null,
      "application",
      urlClassifications
    );

    // Pre-ingest gate evaluation. URL-import is the path that produced the
    // analyst's 2026-05-16 failures (TEC aggregator hosts, application
    // deadline as start_date, stale prior-year dates). evaluateGates routes
    // suspicious rows to PENDING_REVIEW with reasons recorded in gate_flags.
    const gateResult = evaluateGates({
      name: event.name,
      sourceUrl: sourceUrl ?? null,
      sourceName: "url-import",
      startDate,
      endDate,
      // OPE-198 — the URL extractor now pulls applicationDeadline, so the
      // start_equals_deadline gate (the "vendor deadline mistaken for the event
      // date" failure) can finally run on the URL-import path too.
      applicationDeadline: event.applicationDeadline
        ? // OPE-482: noon anchor — the deadline is rendered by the same
          // Eastern formatters, and a midnight-UTC deadline reads a day EARLY,
          // i.e. tells a vendor they missed a deadline they had not.
          normalizeEventDate(event.applicationDeadline)
        : null,
      description: event.description,
    });
    // OPE-1206 — a source outside New England, or a venue-state mismatch, is
    // never auto-published.
    const stateNeedsReview =
      !!venueStateMismatch || !!venueMintRefusal || sourceOutsideNewEngland(event.venueState);
    const finalStatus =
      gateResult.route === "PENDING_REVIEW" || stateNeedsReview ? "PENDING" : "APPROVED";
    const gateFlagsJson = gateResult.reasons.length > 0 ? JSON.stringify(gateResult.reasons) : null;

    // OPE-1180 — a FORMER venue is kept only for pre-closure dates; after the
    // closure the event is saved WITHOUT a venue and flagged for review.
    const formerCheck = await resolveIngestVenue(db, venueId, endDate ?? startDate);
    venueId = formerCheck.venueId;

    // Create the event
    const newEventId = crypto.randomUUID();
    // OPE-627 — report-only duplicate check. Writes the flag; merges nothing.
    const possibleDuplicateOf = await detectPossibleDuplicate(db, {
      venueId,
      startDate,
      endDate,
      name: event.name,
      promoterId,
    });
    await db.insert(events).values({
      possibleDuplicateOf,
      id: newEventId,
      name: event.name,
      slug: finalEventSlug,
      // Leave null when the URL extractor didn't pull a description; the
      // meta-description fallback chain handles SEO. Previously this wrote
      // "{name} - imported from URL" which polluted descriptions.
      description: event.description || null,
      promoterId,
      venueId,
      stateCode: resolvedStateCode,
      isStatewide: event.isStatewide === true,
      startDate,
      endDate,
      // OPE-543 — see admin/events/route.ts: a copy of start/end here is never
      // invalidated by a later date edit. NULL, and the reader falls back.
      publicStartDate: null,
      publicEndDate: null,
      // OPE-433 — presence of a parsed date is not confirmation of it. This
      // read `startDate !== null`, so any URL import that managed to parse a
      // date claimed the date was confirmed. See the sibling note in
      // /api/admin/import.
      // OPE-1200 — the wizard's checkbox starts ticked; with no citation on a
      // new row, a confirmed claim is written as false until start_date is cited.
      datesConfirmed: gateDatesConfirmed({
        requested: event.datesConfirmed ?? false,
        citations: [],
      }).value,
      // OPE-47 (2026-07): a specificDates list is discontinuous ONLY when the
      // dates aren't a gap-free daily run — a cadence-expanded weekly market
      // (every Saturday) → true; a contiguous multi-day fair the AI happened
      // to enumerate day-by-day → false, so it keeps its "Daily:" label. Same
      // `!areDatesContiguous` rule the display uses, so flag and label agree.
      discontinuousDates: hasSpecificDates ? !areDatesContiguous(event.specificDates!) : false,
      // OPE-1058 — same drop-and-warn rule as the public submit path: the AI
      // extractor is told the allow-list but is not bound by it, so what it
      // returns is filtered here rather than stored verbatim.
      categories: JSON.stringify(
        (() => {
          const extracted = partitionEventCategories(event.categories).kept;
          if (extracted.length > 0) return extracted;
          return inferCategoriesFromName(event.name) ?? [UNCATEGORIZED_EVENT_CATEGORY];
        })()
      ),
      tags: JSON.stringify(["imported", "url-import"]),
      ticketUrl: gatedTicketUrl,
      ticketPriceMinCents: dollarsToCents(event.ticketPriceMin),
      ticketPriceMaxCents: dollarsToCents(event.ticketPriceMax),
      imageUrl: event.imageUrl,
      // OPE-198 — vendor-application fields the extractor pulled were being
      // silently dropped here (only ticket price + image were persisted).
      // Persist them so URL-imported events feed the OPE-191 vendor digest;
      // null when the organizer page didn't state them (no guessing).
      vendorFeeMinCents: dollarsToCents(event.vendorFeeMin),
      vendorFeeMaxCents: dollarsToCents(event.vendorFeeMax),
      vendorFeeNotes: event.vendorFeeNotes || null,
      // OPE-1893 — the stated recurring schedule, verbatim.
      scheduleText: event.scheduleText?.trim() || null,
      indoorOutdoor: event.indoorOutdoor ?? null,
      estimatedAttendance: event.estimatedAttendance ?? null,
      applicationUrl: gatedApplicationUrl,
      applicationDeadline: event.applicationDeadline
        ? // OPE-482: noon anchor — the deadline is rendered by the same
          // Eastern formatters, and a midnight-UTC deadline reads a day EARLY,
          // i.e. tells a vendor they missed a deadline they had not.
          normalizeEventDate(event.applicationDeadline)
        : null,
      applicationInstructions: event.applicationInstructions || null,
      walkInsAllowed: event.walkInsAllowed ?? null,
      status: finalStatus,
      gateFlags: gateFlagsJson,
      sourceName: "url-import",
      // URL-import is admin-driven paste; classifier picks up the actual
      // origin domain from sourceUrl (so the dashboard groups by real
      // publisher) and labels the method as admin_manual.
      sourceDomain: classifySource("url-import", sourceUrl).sourceDomain,
      ingestionMethod: classifySource("url-import", sourceUrl).ingestionMethod ?? "admin_manual",
      // OPE-297 — an UNFETCHABLE source is recorded but never stored in the
      // column the re-fetchers select on. Facebook pages are login-walled, so
      // an FB URL in source_url would enrol the event in a retry loop that can
      // only fail, growing the ~44% fail_fetch class (OPE-199) this lane exists
      // to shrink. Both rescrape routes key on source_url — leaving it NULL
      // makes exclusion structural rather than a flag someone must remember.
      //
      // Provenance is NOT lost: source_domain still gets its facebook.com
      // bucket for the reliability learner (that column is not a fetch input),
      // and the URL itself is preserved in the enrichment log below.
      sourceUrl: sourceUrl && !isUnfetchableSource(sourceUrl) ? sourceUrl : null,
      sourceId: sourceUrl ? createSlug(sourceUrl) : newEventId,
      syncEnabled: false,
      lastSyncedAt: new Date(),
    });

    // OPE-472 — attach to a series parent at write time. `event_series`
    // minted nothing between 2026-06-30 and this fix, so every event from
    // this path was born without a hub. Best-effort, after the insert: the
    // event is durable and the parent is an enhancement.
    await attachEventToSeries(db, newEventId, {
      name: event.name,
      venueId: venueId,
    });

    await recomputeEventCompleteness(db, newEventId);

    // OPE-1680 — a fee or deadline the import extracted is stored with a
    // citation to the page it came from. The raw URL, even when it is an
    // unfetchable one kept out of events.source_url (OPE-297): it is still
    // where the value was read.
    {
      const importedDeadline = event.applicationDeadline
        ? normalizeEventDate(event.applicationDeadline)
        : null;
      await citeAdminVendorFields(db, {
        eventId: newEventId,
        writer: "import-url",
        userId: session.user.id,
        importedUrl: sourceUrl ?? null,
        sourceName: classifySource("url-import", sourceUrl).sourceDomain ?? null,
        vendorFeeMin: {
          submitted: event.vendorFeeMin,
          storedCents: dollarsToCents(event.vendorFeeMin),
        },
        vendorFeeMax: {
          submitted: event.vendorFeeMax,
          storedCents: dollarsToCents(event.vendorFeeMax),
        },
        applicationDeadline: { submitted: event.applicationDeadline, stored: importedDeadline },
        now: new Date(),
      });
    }

    await logEnrichment(db, {
      targetType: "event",
      targetId: newEventId,
      source: "ai_workers",
      status: "success",
      notes: sourceUrl
        ? isUnfetchableSource(sourceUrl)
          ? `URL import (unfetchable source, not re-fetchable): ${sourceUrl}`
          : `URL import: ${sourceUrl}`
        : "URL import",
    });

    // Insert eventDays rows. D1 caps each statement at 100 bound parameters;
    // event_days rows pass up to 9 columns (8 explicit + the $defaultFn
    // createdAt), so chunks are capped at 11 rows (11 × 9 = 99). See the
    // admin event-edit PATCH handler for the full incident note.
    // DQ4 (2026-06-08): both branches below used to default to "10:00"/
    // "18:00" or echo startTime into closeTime when the AI extractor
    // didn't surface times. Now we pass through null and flag the parent
    // event for operator triage. anyHoursUnknown is computed alongside
    // the insert so the events UPDATE happens before the cascade-OK row
    // commits.
    let anyHoursUnknown = false;
    // OPE-479 — a published hours block, parsed per weekday by the extractor.
    // Used only for a single-candidate extraction (`dayHoursShared` unset) that
    // has a source URL, which each written day cites. Otherwise the existing
    // branches below build the days exactly as before.
    const isoDay = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
    const publishedHoursDays =
      sourceUrl && !event.dayHoursShared
        ? eventDaysFromHours(
            event.dayHours,
            eventRunDates({
              startDate: isoDay(startDate),
              endDate: isoDay(endDate),
              specificDates: hasSpecificDates ? event.specificDates : null,
            })
          )
        : null;
    if (publishedHoursDays && sourceUrl) {
      anyHoursUnknown = publishedHoursDays.some((d) => d.openTime == null || d.closeTime == null);
      await insertEventDaysBatched(db, newEventId, publishedHoursDays, undefined, {
        sourceUrl,
        sourceName: classifySource("url-import", sourceUrl).sourceDomain ?? null,
        sourceType: "other",
        createdBy: session.user.id,
      });
    } else if (hasSpecificDates) {
      // Discontinuous: create eventDays from specificDates
      const days = event.specificDates!.map((dateStr, idx) => {
        const openTime = event.startTime || null;
        const closeTime = event.endTime || null;
        if (openTime == null || closeTime == null) anyHoursUnknown = true;
        return {
          id: crypto.randomUUID(),
          eventId: newEventId,
          date: dateStr,
          openTime,
          closeTime,
          notes: idx === 0 && event.hoursNotes ? event.hoursNotes : null,
          closed: false,
        };
      });

      // WS2a — shared D1-safe batched insert (was an inline BATCH_SIZE=11 loop).
      await insertEventDaysBatched(db, newEventId, days);
    } else if (startDate) {
      // Contiguous: generate one row per day in the date range. DQ4 — the
      // outer guard used to require `event.startTime && startDate`; now
      // we always materialize event_days when we have a date span and
      // fall back to null hours when the extractor didn't get times.
      // Same flag-for-review wiring as the discontinuous branch above.
      const rangeEnd = endDate || startDate;
      const days: Array<{
        id: string;
        eventId: string;
        date: string;
        openTime: string | null;
        closeTime: string | null;
        notes: string | null;
        closed: boolean;
      }> = [];

      const openTime = event.startTime || null;
      const closeTime = event.endTime || openTime; // mirror prior shape when only open is known
      if (openTime == null || closeTime == null) anyHoursUnknown = true;

      const current = new Date(startDate);
      const last = new Date(rangeEnd);
      let isFirst = true;
      while (current <= last) {
        const dateStr = current.toISOString().substring(0, 10);
        days.push({
          id: crypto.randomUUID(),
          eventId: newEventId,
          date: dateStr,
          openTime,
          closeTime,
          notes: isFirst && event.hoursNotes ? event.hoursNotes : null,
          closed: false,
        });
        isFirst = false;
        current.setDate(current.getDate() + 1);
      }

      // WS2a — shared D1-safe batched insert (was an inline BATCH_SIZE=11 loop).
      await insertEventDaysBatched(db, newEventId, days);
    }
    // OPE-201: a past-dated auto-create is likely a real past EDITION that
    // needs web-confirm → OCCURRED in the analyst lane — surface it in the
    // flagged triage queue alongside DQ4 null-hours events.
    const pastDated =
      gateResult.reasons.includes("start_date_in_past") ||
      gateResult.reasons.includes("end_date_in_past");
    // DQ4 / OPE-201 / OPE-767 — every reason recorded on its own, so the
    // operator triage queue (/admin/events?flagged=1) can say WHY, and the
    // hours axis can later clear missing_hours without touching the rest.
    for (const reason of [
      stateNeedsReview && "venue_state_mismatch",
      formerCheck.flagForReview && "former_venue",
      anyHoursUnknown && "missing_hours",
      pastDated && "past_dated",
    ] as const) {
      if (reason) await raiseEventReviewFlag(db, newEventId, reason);
    }

    // Store schema.org data if JSON-LD was provided
    if (jsonLd) {
      try {
        const parseResult = parseJsonLd(jsonLd);
        const now = new Date();
        // Use the same gated ticket URL we wrote to events.ticket_url so the
        // schema.org audit row stays consistent with what we actually link to.
        const ticketUrl = gatedTicketUrl;

        await db.insert(eventSchemaOrg).values({
          id: crypto.randomUUID(),
          eventId: newEventId,
          ticketUrl,
          rawJsonLd: parseResult.rawJsonLd,
          schemaName: parseResult.data?.name || null,
          schemaDescription: parseResult.data?.description || null,
          schemaStartDate: parseResult.data?.startDate || null,
          schemaEndDate: parseResult.data?.endDate || null,
          schemaVenueName: parseResult.data?.venueName || null,
          schemaVenueAddress: parseResult.data?.venueAddress || null,
          schemaVenueCity: parseResult.data?.venueCity || null,
          schemaVenueState: parseResult.data?.venueState || null,
          schemaVenueLat: parseResult.data?.venueLat || null,
          schemaVenueLng: parseResult.data?.venueLng || null,
          schemaImageUrl: parseResult.data?.imageUrl || null,
          schemaTicketUrl: parseResult.data?.ticketUrl || null,
          schemaPriceMinCents: dollarsToCents(parseResult.data?.priceMin),
          schemaPriceMaxCents: dollarsToCents(parseResult.data?.priceMax),
          schemaEventStatus: parseResult.data?.eventStatus || null,
          schemaOrganizerName: parseResult.data?.organizerName || null,
          schemaOrganizerUrl: parseResult.data?.organizerUrl || null,
          status: parseResult.status,
          lastFetchedAt: now,
          lastError: parseResult.error || null,
          fetchCount: 1,
          createdAt: now,
          updatedAt: now,
        });
      } catch (schemaError) {
        // Non-blocking: event still created without schema.org data.
        // Routes through logError so the failure surfaces in /admin/logs.
        await logError(db, {
          message: "Failed to store schema.org data during URL import",
          error: schemaError,
          source: "admin-import-url",
          request,
        });
      }
    }

    // IndexNow: this endpoint creates events directly as APPROVED, bypassing
    // the PATCH-based hooks. Ping for the new event (always public on save) and
    // any newly-created venue. Reused/existing venues are skipped — they're
    // already indexed.
    {
      const cfEnv = getCloudflareEnv();
      if (newVenueSlug) {
        await pingIndexNow(db, indexNowUrlFor("venues", newVenueSlug), cfEnv, "venue-create");
      }
      await pingIndexNow(db, indexNowUrlFor("events", finalEventSlug), cfEnv, "event-create");
    }

    return NextResponse.json({
      success: true,
      event: {
        id: newEventId,
        slug: finalEventSlug,
      },
      venueId, // Return venueId for reuse in batch imports
      ...(venueStateMismatch
        ? {
            warning: `The selected venue is in ${venueStateMismatch.venueState} but this page says ${venueStateMismatch.sourceState}. The event was saved WITHOUT a venue, as PENDING, for review.`,
          }
        : venueMintRefusal
          ? {
              warning: `The new venue was NOT created (${venueMintRefusal}): imports create venues only in New England, and never from a bare town name. The event was saved WITHOUT a venue, as PENDING, for review.`,
            }
          : {}),
    });
  } catch (error) {
    await logError(db, {
      message: "Error saving event",
      error,
      source: "api/admin/import-url",
      request,
    });
    return NextResponse.json(
      { success: false, error: "Failed to save event. Please try again." },
      { status: 500 }
    );
  }
});
