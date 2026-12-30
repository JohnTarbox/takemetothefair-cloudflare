/**
 * OPE-500 — read an event REGARDLESS of status.
 *
 * `get_event_details` filters to publicly-visible rows. That filter is inverted
 * relative to need: APPROVED rows have already been adjudicated, while PENDING
 * rows are the queue a reviewer is being asked to judge — and those are the ones
 * the good reader refused, reporting "Event not found" for a row
 * `list_all_events` returned by the same slug.
 *
 * Measured 2026-08-20: `womens-collective-market-september` and `lita-fest`
 * (both PENDING) → "Event not found"; `sunday-women-s-market` (APPROVED) → full
 * record. The 08-20 review had to reconstruct a PENDING row from three tools and
 * still never obtained its description or schedule.
 *
 * A separate ADMIN tool rather than a `status` parameter on the public one,
 * deliberately: the public registrar is wired before authentication exists on
 * the legacy transport, so a status flag there would have no role to check
 * against and would hand un-adjudicated rows to unauthenticated callers.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isPubliclyVisible } from "../lifecycle.js";
import { z } from "zod";
import { and, eq, isNull, inArray, ne, sql } from "drizzle-orm";
import {
  unsafeSlug,
  centsToDollars,
  classifyVendorCapacity,
  normalizeName,
  parseVendorCategories,
} from "@takemetothefair/utils";
import { isOpenToVendorApplications } from "@takemetothefair/constants";
import {
  events,
  eventApplications,
  eventDays,
  eventInternalNotes,
  eventVendors,
  promoters,
  vendors,
  venues,
} from "../schema.js";
import { jsonContent } from "../helpers.js";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";

const PUBLIC_VENDOR_STATUSES = ["APPROVED", "CONFIRMED"] as const;

export function registerAdminEventReadTools(server: McpServer, db: Db, auth: AuthContext) {
  if (auth.role !== "ADMIN") return;

  server.tool(
    "get_event_details_admin",
    "Read one event in full by slug OR id, at ANY status — including PENDING, DRAFT and REJECTED rows that get_event_details filters out. " +
      "NOTE: TENTATIVE is NOT one of them — the public reader SERVES TENTATIVE events in full, badged as such, so `get_event_details` returns them normally. " +
      "The public gate is publicEventWhere(): status IN (APPROVED, TENTATIVE) AND lifecycle_status IN (PUBLIC_LIFECYCLE_STATUSES, which excludes CANCELLED/NO_SHOW). " +
      "The public LIST pages share that exact STATUS predicate (isPublicEventStatus() delegates to it), so list and detail agree on which statuses are public. " +
      "That is NOT a promise that every public event appears on a list: lists also filter by state (eventInStateWhere — venue state, or state_code when venue-less; shared with search_events since OPE-1028) and by end date (an event with end_date NULL is excluded from upcoming lists but still returned by search_events). " +
      "Returns the same record plus status, lifecycle_status, dates_confirmed, and RAW ISO start/end dates alongside the formatted string. " +
      "Use this to review an un-adjudicated submission: the public reader reports PENDING/DRAFT/REJECTED as 'not found'. Read-only. Admin only.",
    {
      slug: z.string().optional().describe("Event slug."),
      event_id: z
        .string()
        .optional()
        .describe(
          "Event UUID — the 08-20 trace started from one of these and had to go slug-hunting."
        ),
    },
    async (params) => {
      if (!params.slug && !params.event_id) {
        return {
          content: [jsonContent({ error: "slug_or_event_id_required" })],
          isError: true,
        };
      }

      const [event] = await db
        .select({
          id: events.id,
          name: events.name,
          slug: events.slug,
          description: events.description,
          status: events.status,
          lifecycleStatus: events.lifecycleStatus,
          startDate: events.startDate,
          endDate: events.endDate,
          datesConfirmed: events.datesConfirmed,
          gateFlags: events.gateFlags,
          categories: events.categories,
          tags: events.tags,
          ticketUrl: events.ticketUrl,
          sourceUrl: events.sourceUrl,
          sourceName: events.sourceName,
          sourceDomain: events.sourceDomain,
          ingestionMethod: events.ingestionMethod,
          mergedInto: events.mergedInto,
          seriesId: events.seriesId,
          viewCount: events.viewCount,
          createdAt: events.createdAt,
          updatedAt: events.updatedAt,
          venueId: events.venueId,
          venueName: venues.name,
          venueCity: venues.city,
          venueState: venues.state,
          venueAddress: venues.address,
          venueZip: venues.zip,
          venuePetFriendly: venues.petFriendly,
          // OPE-534 — everything below here is writable by `update_event` and
          // was NOT readable through this tool. An agent that sets a field it
          // has never seen destroys whatever was there, silently: no error, no
          // warning, and per OPE-505 no audit trail either.
          //
          // The live loss (2026-08-24, KCCV Holiday Craft Fair) replaced a real
          // Zeffy application form with a marketing landing page, and a
          // vendor_fee_notes value carrying the only record of the prior
          // Google-Form route. The reader returned no key for either — not
          // null, ABSENT — so nothing in the response even hinted they existed.
          //
          // The gap measured 27 fields, not the 11 the ticket had observed.
          ticketPriceMinCents: events.ticketPriceMinCents,
          ticketPriceMaxCents: events.ticketPriceMaxCents,
          vendorFeeMinCents: events.vendorFeeMinCents,
          vendorFeeMaxCents: events.vendorFeeMaxCents,
          vendorFeeNotes: events.vendorFeeNotes,
          scheduleText: events.scheduleText,
          applicationUrl: events.applicationUrl,
          applicationInstructions: events.applicationInstructions,
          applicationDeadline: events.applicationDeadline,
          walkInsAllowed: events.walkInsAllowed,
          commercialVendorsAllowed: events.commercialVendorsAllowed,
          vendorEligibility: events.vendorEligibility,
          vendorEligibilityOrg: events.vendorEligibilityOrg,
          estimatedAttendance: events.estimatedAttendance,
          eventScale: events.eventScale,
          indoorOutdoor: events.indoorOutdoor,
          petFriendly: events.petFriendly,
          parkingNotes: events.parkingNotes,
          accessibilityNotes: events.accessibilityNotes,
          imageUrl: events.imageUrl,
          imageFocalX: events.imageFocalX,
          imageFocalY: events.imageFocalY,
          featured: events.featured,
          isStatewide: events.isStatewide,
          stateCode: events.stateCode,
          primaryAudience: events.primaryAudience,
          publicAccess: events.publicAccess,
          accessNotes: events.accessNotes,
          registrationRequired: events.registrationRequired,
          recurrenceRule: events.recurrenceRule,
          discontinuousDates: events.discontinuousDates,
          sourceId: events.sourceId,
          syncEnabled: events.syncEnabled,
          promoterId: events.promoterId,
          promoterName: promoters.companyName,
          promoterSlug: promoters.slug,
        })
        .from(events)
        .leftJoin(venues, eq(events.venueId, venues.id))
        .leftJoin(promoters, eq(events.promoterId, promoters.id))
        .where(
          params.event_id
            ? eq(events.id, params.event_id)
            : eq(events.slug, unsafeSlug(params.slug as string))
        )
        .limit(1);

      if (!event) {
        return {
          content: [
            jsonContent({
              error: "event_not_found",
              slug: params.slug ?? null,
              event_id: params.event_id ?? null,
              detail:
                "No row at any status. This tool does not filter by status, so the row genuinely does not exist.",
            }),
          ],
          isError: true,
        };
      }

      // OPE-1151 — the event's PRIVATE notes (a separate table so no public
      // full-row events select can carry them). Admin read only.
      const [internalNotesRow] = await db
        .select({ notes: eventInternalNotes.notes })
        .from(eventInternalNotes)
        .where(eq(eventInternalNotes.eventId, event.id))
        .limit(1);

      const vendorRows = await db
        .select({ id: eventVendors.id })
        .from(eventVendors)
        .innerJoin(vendors, eq(eventVendors.vendorId, vendors.id))
        .where(
          and(
            eq(eventVendors.eventId, event.id),
            inArray(eventVendors.status, [...PUBLIC_VENDOR_STATUSES]),
            isNull(vendors.deletedAt)
          )
        );

      const days = await db
        .select({
          date: eventDays.date,
          openTime: eventDays.openTime,
          closeTime: eventDays.closeTime,
          notes: eventDays.notes,
        })
        .from(eventDays)
        .where(eq(eventDays.eventId, event.id));

      // OPE-709 hazard 4 — the reader lands BEFORE any writer, deliberately.
      //
      // `application_url` shipped invisible to this tool and stayed that way
      // until OPE-534 noticed. A field the admin reader cannot see is a field
      // nobody can verify was written correctly, so `event_applications` is
      // readable here from its first commit — before anything can put a row in
      // it. Every lane is returned, unfiltered: a lane missing from this list is
      // indistinguishable from a lane with no rows, and that ambiguity is the
      // whole defect being fixed.
      const applications = await db
        .select({
          id: eventApplications.id,
          lane: eventApplications.lane,
          department: eventApplications.department,
          url: eventApplications.url,
          contactEmail: eventApplications.contactEmail,
          notes: eventApplications.notes,
          opensAt: eventApplications.opensAt,
          closesAt: eventApplications.closesAt,
          // OPE-794 — same reasoning as hazard 4 above, applied to the new
          // columns: a field the admin reader cannot see is a field nobody can
          // verify was written correctly. Surfaced from their first commit.
          capacityStatus: eventApplications.capacityStatus,
          capacityAsOf: eventApplications.capacityAsOf,
          capacityNote: eventApplications.capacityNote,
          // OPE-1512 — the "vendors wanted" call, same reasoning.
          categoriesWanted: eventApplications.categoriesWanted,
          categoriesFull: eventApplications.categoriesFull,
          categoriesAsOf: eventApplications.categoriesAsOf,
        })
        .from(eventApplications)
        .where(eq(eventApplications.eventId, event.id));

      // OPE-450 rework — earlier REJECTED rows for the same event name, shown to
      // whoever is adjudicating this one.
      //
      // The 08-31 ruling forbids SUPPRESSING a submission on a bare rejection
      // (a row rejected as spam or past-dated is not a duplicate ruling), and
      // that stays true. It says nothing against SHOWING it. On 2026-09-06
      // `waterville-farmers-market-3` arrived PENDING with two earlier bare
      // rejections of the same market, and the reviewer could only learn that by
      // being told. Names are compared with the dedup matcher's normalizeName,
      // across ALL dates: "rejected twice before" is the question a human asks
      // whether or not the dates line up.
      const priorRejections = await (async () => {
        const norm = normalizeName(event.name ?? "");
        const anchor = norm.split(" ").sort((a, b) => b.length - a.length)[0] ?? "";
        if (anchor.length < 3) return [];
        const candidates = await db
          .select({
            id: events.id,
            name: events.name,
            slug: events.slug,
            startDate: events.startDate,
            createdAt: events.createdAt,
            rejectedAsDuplicateOf: events.rejectedAsDuplicateOf,
            mergedInto: events.mergedInto,
          })
          .from(events)
          .where(
            and(
              eq(events.status, "REJECTED"),
              ne(events.id, event.id),
              // instr, not LIKE: a pattern built from a name trips D1's 50-char cap.
              sql`instr(lower(${events.name}), ${anchor}) > 0`
            )
          )
          .limit(200);
        return candidates
          .filter((c) => normalizeName(c.name ?? "") === norm)
          .slice(0, 10)
          .map((c) => ({
            slug: c.slug,
            start_date: c.startDate ? new Date(c.startDate).toISOString() : null,
            created_at: c.createdAt ? new Date(c.createdAt).toISOString() : null,
            // Which kind of ruling it was. Only these two ever suppress a
            // future submission; a row with neither is a bare rejection.
            rejected_as_duplicate_of: c.rejectedAsDuplicateOf,
            merged_into: c.mergedInto,
            ruling: c.mergedInto
              ? "merged"
              : c.rejectedAsDuplicateOf
                ? "rejected_as_duplicate"
                : "rejected_reason_unrecorded",
          }));
      })();

      return {
        content: [
          jsonContent({
            id: event.id,
            name: event.name,
            slug: event.slug,
            // Named first and never omitted: the whole point of this tool is
            // reading rows that are NOT live, so a caller must not be able to
            // mistake one for a published event.
            status: event.status,
            lifecycle_status: event.lifecycleStatus,
            // OPE-829 — the SAME predicate the public reader filters on
            // (`publicEventWhere()`), not a third hand-written copy.
            //
            // This read `event.status === "APPROVED"` alone and so ignored
            // `lifecycle_status` entirely, which made it wrong in BOTH
            // directions on 236 live rows (measured in prod 2026-09-07):
            //
            //   6 rows said TRUE while hidden   — APPROVED + CANCELLED (2)
            //                                     and APPROVED + NO_SHOW (4)
            //   230 rows said FALSE while live  — status TENTATIVE, which
            //                                     PUBLIC_EVENT_STATUSES has
            //                                     always included
            //
            // The false-NEGATIVE population is 38x larger and was not in the
            // ticket: an operator asking "is this live?" was told no for 230
            // events that are.
            //
            // `mergedInto` stays as an extra condition even though it changes
            // no row today (all 54 merged rows are REJECTED, so `status`
            // already excludes them). A tombstone 301s away, so it must never
            // read as live even if a future merge path forgets to set REJECTED.
            is_publicly_visible:
              isPubliclyVisible(event.status, event.lifecycleStatus) && event.mergedInto === null,
            merged_into: event.mergedInto,
            prior_rejections: priorRejections,
            description: event.description,
            // OPE-482 — raw values, not just the rendered string. MCP shares the
            // site's formatter, so a formatted date read back is not an
            // independent check of what is stored.
            start_date: event.startDate ? new Date(event.startDate).toISOString() : null,
            end_date: event.endDate ? new Date(event.endDate).toISOString() : null,
            dates_confirmed: event.datesConfirmed,
            gate_flags: event.gateFlags,
            categories: event.categories,
            tags: event.tags,
            ticket_url: event.ticketUrl,
            provenance: {
              source_url: event.sourceUrl,
              source_name: event.sourceName,
              source_domain: event.sourceDomain,
              ingestion_method: event.ingestionMethod,
            },
            series_id: event.seriesId,
            view_count: event.viewCount,
            created_at: event.createdAt ? new Date(event.createdAt).toISOString() : null,
            updated_at: event.updatedAt ? new Date(event.updatedAt).toISOString() : null,
            // OPE-534 — flat and ALWAYS present, alongside the nested blocks.
            // The nested `venue`/`promoter` objects are null when unset, so
            // their `id` key disappears entirely with them — the same
            // absent-key trap, on the two FKs update_event can write.
            venue_id: event.venueId,
            promoter_id: event.promoterId,
            venue: event.venueId
              ? {
                  id: event.venueId,
                  name: event.venueName,
                  city: event.venueCity,
                  state: event.venueState,
                  address: event.venueAddress,
                  zip: event.venueZip,
                  // OPE-1061 — the VENUE's own policy, labelled as such. It is
                  // never the event's answer; see `pet_friendly` below.
                  pet_friendly: event.venuePetFriendly,
                }
              : null,
            // OPE-534 — the writable field set, in full. Flat and always
            // present (null when unset) rather than nested or omitted: an
            // ABSENT key is what made the 2026-08-24 loss invisible, because a
            // caller cannot tell "no value" from "this tool does not report
            // it", and only one of those is safe to overwrite.
            ticket_price_min: centsToDollars(event.ticketPriceMinCents),
            ticket_price_max: centsToDollars(event.ticketPriceMaxCents),
            vendor_fee_min: centsToDollars(event.vendorFeeMinCents),
            vendor_fee_max: centsToDollars(event.vendorFeeMaxCents),
            vendor_fee_notes: event.vendorFeeNotes,
            // OPE-1893 — the stated recurring schedule, verbatim.
            schedule_text: event.scheduleText ?? null,
            /**
             * OPE-794 — what the event's OWN PROSE says about vendor capacity.
             *
             * The ticket's complaint was that "we are full for 2026" and "first
             * floor sold out" survived only as hand-written text in
             * `vendor_fee_notes` and the description, where nothing could query
             * them and the next writer could overwrite them without knowing they
             * mattered. This surfaces that text as a reading.
             *
             * ⚠️ It is DERIVED, not stored. It is a hint about the prose in this
             * response, not a fact about the event, and it must never be treated
             * as the stored `event_applications.capacity_status`. `null` means
             * the prose said nothing recognisable — which is UNKNOWN, and
             * UNKNOWN is never "open".
             */
            vendor_capacity_reading: (() => {
              const reading = classifyVendorCapacity(
                [event.vendorFeeNotes, event.description].filter(Boolean).join("\n")
              );
              if (!reading) return null;
              return {
                status: reading.status,
                evidence: reading.evidence,
                open_to_applications: isOpenToVendorApplications(reading.status),
                derived_from: "prose",
              };
            })(),
            // OPE-709 — the legacy single-route columns. Retained as a
            // read-through for the commercial lane; `applications` below is the
            // model. Do not add a second lane here.
            application_url: event.applicationUrl,
            application_instructions: event.applicationInstructions,
            application_deadline: event.applicationDeadline
              ? new Date(event.applicationDeadline).toISOString()
              : null,
            walk_ins_allowed: event.walkInsAllowed,
            commercial_vendors_allowed: event.commercialVendorsAllowed,
            // OPE-1564 — who may be a vendor; cited via update_event(citation).
            vendor_eligibility: event.vendorEligibility,
            vendor_eligibility_org: event.vendorEligibilityOrg,
            estimated_attendance: event.estimatedAttendance,
            event_scale: event.eventScale,
            indoor_outdoor: event.indoorOutdoor,
            // OPE-1061 — returned so a read-modify-write caller cannot erase it
            // (the OPE-497 shape). The event's OWN value; the venue's is under
            // `venue.pet_friendly` and must not be substituted for it.
            pet_friendly: event.petFriendly,
            // OPE-1481 — the organizer's own notes; each value is cited.
            parking_notes: event.parkingNotes,
            accessibility_notes: event.accessibilityNotes,
            image_url: event.imageUrl,
            image_focal_x: event.imageFocalX,
            image_focal_y: event.imageFocalY,
            featured: event.featured,
            is_statewide: event.isStatewide,
            state_code: event.stateCode,
            primary_audience: event.primaryAudience,
            public_access: event.publicAccess,
            access_notes: event.accessNotes,
            // OPE-1151 — private; never rendered. Returned so update_event's
            // internal_notes has a reader (OPE-534 parity).
            internal_notes: internalNotesRow?.notes ?? null,
            registration_required: event.registrationRequired,
            recurrence_rule: event.recurrenceRule,
            discontinuous_dates: event.discontinuousDates,
            source_id: event.sourceId,
            sync_enabled: event.syncEnabled,
            // Venue-creation helpers `update_event` accepts. Surfaced flat too
            // so the reader/writer enumeration test has something to match, and
            // so a caller sees the same shape it can send back.
            venue_name: event.venueName,
            venue_address: event.venueAddress,
            venue_city: event.venueCity,
            venue_state: event.venueState,
            venue_zip: event.venueZip,
            promoter: event.promoterId
              ? { id: event.promoterId, name: event.promoterName, slug: event.promoterSlug }
              : null,
            vendor_count: vendorRows.length,
            // OPE-709 — every application route, one row per route. `department`
            // NULL means the row covers the whole lane; dates NULL mean "not
            // confirmed" and are NEVER inferred (Topsfield spreads 28 days
            // inside one lane; The Big E's photography closes in June).
            applications: applications.map((a) => ({
              id: a.id,
              lane: a.lane,
              department: a.department,
              url: a.url,
              contact_email: a.contactEmail,
              notes: a.notes,
              opens_at: a.opensAt ? new Date(a.opensAt).toISOString() : null,
              closes_at: a.closesAt ? new Date(a.closesAt).toISOString() : null,
              // OPE-1512 — OPE-794's capacity columns were SELECTed above but
              // never returned here, so the stored value was invisible to the
              // one reader built to show it. Returned now, beside the call.
              capacity_status: a.capacityStatus,
              capacity_as_of: a.capacityAsOf ? new Date(a.capacityAsOf).toISOString() : null,
              capacity_note: a.capacityNote,
              categories_wanted: parseVendorCategories(a.categoriesWanted),
              categories_full: parseVendorCategories(a.categoriesFull),
              categories_as_of: a.categoriesAsOf ? new Date(a.categoriesAsOf).toISOString() : null,
            })),
            schedule: days.map((d) => ({
              date: d.date ? new Date(d.date).toISOString().slice(0, 10) : null,
              open_time: d.openTime,
              close_time: d.closeTime,
              notes: d.notes,
            })),
          }),
        ],
      };
    }
  );
}
