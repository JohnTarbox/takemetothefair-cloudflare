import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { eq, and, or, sql, ne, isNull } from "drizzle-orm";
import { mergeProductsJson, routeVendorTypeForWrite } from "@takemetothefair/vendor-linking";
import {
  vendors,
  events,
  eventVendors,
  eventSeries,
  promoters,
  venues,
  raiseEventReviewFlag,
  eventDataCitations,
} from "../schema.js";
import { SOURCE_TYPE_VALUES as CITATION_SOURCE_TYPE_VALUES } from "./admin-citations.js";
import {
  hasExcerpt,
  vendorFieldsBeingSet,
  type VendorCitedField,
} from "./vendor-field-citation.js";
// OPE-1233 — the SHARED attach, like update_event. A local copy kept its own
// edition-stripping rule, so a key fix reached one MCP write path and not this one.
import { attachEventToSeries } from "@takemetothefair/event-series";
import { recordMutation } from "../audit/record-mutation.js";
import {
  parseJsonArray,
  formatDateRange,
  jsonContent,
  sanitizeProse,
  publicUrlFor,
  triggerIndexNow,
  recomputeVendorCompleteness,
  logEnrichment,
  createSlug,
  appendSlugSegment,
  unsafeSlug,
  coerceVenueNameAtIngest,
} from "../helpers.js";
import {
  geocodeNewVenueViaMainApp,
  recordNewVenueGeocodeRefusal,
  type NewVenueGeocodeVerdict,
} from "../venues/geocode-new.js";
import { checkDuplicateViaMainApp } from "../duplicates/check-duplicate.js";
import type { Db } from "../db.js";
import {
  buildFieldHistoryRows,
  fieldHistoryBeforeSelect,
  fieldHistoryInserts,
} from "@takemetothefair/db-schema/field-history";
import type { AuthContext } from "../auth.js";
import { gateUrlOnce, loadClassifications, shouldIngestFromSource } from "../url-classification.js";
import {
  encodeDedupStagesSkipped,
  evaluateGates,
  classifySource,
  normalizeEventDate,
  decideDiscoveryRouting,
  decideEditionPlacement,
  isUnusableEventName,
  isPlaceholderUrl,
  UNLABELED_SOURCE,
  unrecognisedSourceLabel,
  provenanceTags,
  assertIngestionMethod,
  dollarsToCents,
  slugCandidates,
  type Slug,
  venueLocationCompatible,
  venueStateConflict,
  sourceOutsideNewEngland,
  venueMintPolicyRefusal,
  type VenueMintPolicyRefusal,
  checkFormerVenue,
  checkEventAcceptsVendor,
  defaultApplicationStatus,
  internalKeyToSend,
} from "@takemetothefair/utils";
import { loadGuardVenue } from "../venues/lifecycle.js";
import {
  EVENT_CATEGORIES,
  PRIMARY_AUDIENCE,
  PUBLIC_ACCESS,
  UNCATEGORIZED_EVENT_CATEGORY,
  partitionEventCategories,
} from "@takemetothefair/constants";
import { logError } from "../logger.js";
import { mainAppFetchUrl } from "../main-app-fetch.js";

const COMMUNITY_PROMOTER_ID = "system-community-suggestions";

/**
 * K44 — venue dedup key. Mirrors the SQL normalization used by the dedup
 * sweep (`/api/admin/duplicates/sweep-entities`) EXACTLY so a JS-normalized
 * input compares equal to the SQL-normalized `venues.name`: lowercase, strip
 * `,` `.` `'`, expand `&`→`and`, `-`→space, then a single collapse of double
 * spaces (SQLite REPLACE(x,'  ',' ') replaces all non-overlapping pairs in one
 * pass — `replaceAll('  ', ' ')` matches that), and trim.
 */
function normalizeVenueKey(name: string): string {
  return name
    .toLowerCase()
    .replaceAll(",", "")
    .replaceAll(".", "")
    .replaceAll("'", "")
    .replaceAll("&", "and")
    .replaceAll("-", " ")
    .replaceAll("  ", " ")
    .trim();
}

type IndexNowEnv = { MAIN_APP_URL?: string; INTERNAL_API_KEY?: string };

export function registerVendorTools(
  server: McpServer,
  db: Db,
  auth: AuthContext,
  env?: IndexNowEnv
) {
  // suggest_event only needs userId, not a vendor profile — register it first
  console.log(
    `[VENDOR-TOOLS] Registering suggest_event for userId=${auth.userId} role=${auth.role} vendorId=${auth.vendorId || "none"}`
  );
  registerSuggestEvent(server, db, auth, env);

  if (!auth.vendorId) {
    console.log(`[VENDOR-TOOLS] No vendorId — skipping profile/application tools`);
    return;
  }

  const vendorId = auth.vendorId;

  // ── get_my_vendor_profile ──────────────────────────────────────
  server.tool("get_my_vendor_profile", "Get your vendor profile details.", {}, async () => {
    const rows = await db.select().from(vendors).where(eq(vendors.id, vendorId)).limit(1);

    if (rows.length === 0) {
      return { content: [{ type: "text", text: "Vendor profile not found." }], isError: true };
    }

    const v = rows[0];
    return {
      content: [
        jsonContent({
          id: v.id,
          businessName: v.businessName,
          slug: v.slug,
          description: v.description,
          vendorType: v.vendorType,
          products: parseJsonArray(v.products),
          website: v.website,
          commercial: v.commercial,
          verified: v.verified,
          contactName: v.contactName,
          contactEmail: v.contactEmail,
          contactPhone: v.contactPhone,
          city: v.city,
          state: v.state,
          latitude: v.latitude,
          longitude: v.longitude,
        }),
      ],
    };
  });

  // ── update_vendor_profile ──────────────────────────────────────
  server.tool(
    "update_vendor_profile",
    "Update your vendor profile fields. Only provided fields are updated.",
    {
      description: z.string().transform(sanitizeProse).optional().describe("Business description"),
      vendor_type: z
        .string()
        .transform(sanitizeProse)
        .optional()
        .describe("Type of vendor (e.g., Food, Crafts)"),
      products: z
        .array(z.string().transform(sanitizeProse))
        .optional()
        .describe("List of products/services"),
      website: z.string().optional().describe("Website URL"),
      contact_name: z.string().optional().describe("Contact person name"),
      contact_email: z.string().optional().describe("Contact email"),
      contact_phone: z.string().optional().describe("Contact phone"),
      city: z.string().optional().describe("City"),
      state: z.string().optional().describe("State (2-letter code)"),
      latitude: z.number().optional().describe("Home base latitude"),
      longitude: z.number().optional().describe("Home base longitude"),
    },
    async (params) => {
      const updates: Record<string, unknown> = {};
      if (params.description !== undefined) updates.description = params.description;
      if (params.products !== undefined) updates.products = JSON.stringify(params.products);
      // OPE-1113 — stored as the existing spelling of the same category.
      // OPE-1164 — a description sent as the type is added to products instead.
      if (params.vendor_type !== undefined) {
        const routed = await routeVendorTypeForWrite(db, params.vendor_type);
        if (routed.vendorType !== undefined) updates.vendorType = routed.vendorType;
        if (routed.productsToAdd.length > 0) {
          const [cur] = await db
            .select({ products: vendors.products })
            .from(vendors)
            .where(eq(vendors.id, vendorId))
            .limit(1);
          updates.products = mergeProductsJson(
            (updates.products as string | undefined) ?? cur?.products,
            routed.productsToAdd
          );
        }
      }
      if (params.website !== undefined) updates.website = params.website;
      if (params.contact_name !== undefined) updates.contactName = params.contact_name;
      if (params.contact_email !== undefined) updates.contactEmail = params.contact_email;
      if (params.contact_phone !== undefined) updates.contactPhone = params.contact_phone;
      if (params.city !== undefined) updates.city = params.city;
      if (params.state !== undefined) updates.state = params.state;
      if (params.latitude !== undefined) updates.latitude = params.latitude;
      if (params.longitude !== undefined) updates.longitude = params.longitude;

      if (Object.keys(updates).length === 0) {
        return { content: [{ type: "text", text: "No fields to update." }], isError: true };
      }

      updates.updatedAt = new Date();

      // OPE-1651 — vendor self-edit over MCP: per-field history, attributed
      // to the vendor's own user, in the same batch as the UPDATE.
      const [historyBefore] = await db
        .select(fieldHistoryBeforeSelect(vendors, updates))
        .from(vendors)
        .where(eq(vendors.id, vendorId))
        .limit(1);
      const historyStmts = fieldHistoryInserts(
        db,
        buildFieldHistoryRows({
          table: vendors,
          entityType: "vendor",
          entityId: vendorId,
          before: historyBefore,
          patch: updates,
          actor: auth.userId,
          source: "mcp:update_vendor_profile",
        })
      );
      const vendorUpdate = db.update(vendors).set(updates).where(eq(vendors.id, vendorId));
      if (historyStmts.length > 0) {
        await db.batch([vendorUpdate, ...historyStmts] as unknown as Parameters<
          typeof db.batch
        >[0]);
      } else {
        await vendorUpdate;
      }

      await recomputeVendorCompleteness(db, vendorId);

      await logEnrichment(db, {
        targetType: "vendor",
        targetId: vendorId,
        source: "vendor_self",
        status: "success",
        fieldsChanged: Object.keys(updates).filter((k) => k !== "updatedAt"),
        actorUserId: auth.userId,
        notes: "MCP update_my_vendor",
      });

      return {
        content: [
          jsonContent({
            updated: true,
            fields: Object.keys(updates).filter((k) => k !== "updatedAt"),
          }),
        ],
      };
    }
  );

  // ── list_my_applications ───────────────────────────────────────
  server.tool(
    "list_my_applications",
    "List all your event applications with their status.",
    {
      status: z
        .enum([
          "INVITED",
          "INTERESTED",
          "APPLIED",
          "WAITLISTED",
          "APPROVED",
          "CONFIRMED",
          "REJECTED",
          "WITHDRAWN",
          "CANCELLED",
          "TENTATIVE", // OPE-1805
        ])
        .optional()
        .describe("Filter by application status"),
      limit: z.number().int().min(1).max(50).optional().describe("Max results (default 20)"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Number of results to skip for pagination (default 0)"),
    },
    async (params) => {
      const conditions = [eq(eventVendors.vendorId, vendorId)];
      if (params.status) {
        conditions.push(eq(eventVendors.status, params.status));
      }

      const rows = await db
        .select({
          applicationId: eventVendors.id,
          eventId: eventVendors.eventId,
          status: eventVendors.status,
          paymentStatus: eventVendors.paymentStatus,
          boothInfo: eventVendors.boothInfo,
          eventName: events.name,
          eventSlug: events.slug,
          eventStartDate: events.startDate,
          eventEndDate: events.endDate,
          eventStatus: events.status,
        })
        .from(eventVendors)
        .innerJoin(events, eq(eventVendors.eventId, events.id))
        .where(and(...conditions))
        .limit(params.limit ?? 20)
        .offset(params.offset ?? 0);

      const limit = params.limit ?? 20;
      const offset = params.offset ?? 0;

      const output = rows.map((r) => ({
        applicationId: r.applicationId,
        status: r.status,
        paymentStatus: r.paymentStatus,
        boothInfo: r.boothInfo,
        event: {
          id: r.eventId,
          name: r.eventName,
          slug: r.eventSlug,
          dates: formatDateRange(r.eventStartDate, r.eventEndDate),
          status: r.eventStatus,
        },
      }));

      return {
        content: [
          jsonContent({
            count: output.length,
            offset,
            has_more: output.length === limit,
            applications: output,
          }),
        ],
      };
    }
  );

  // ── apply_to_event ─────────────────────────────────────────────
  server.tool(
    "apply_to_event",
    "Apply to participate in an event as a vendor.",
    {
      event_slug: z.string().describe("Slug of the event to apply to"),
      booth_info: z
        .string()
        .transform(sanitizeProse)
        .optional()
        .describe("Booth/space requirements or notes"),
    },
    async (params) => {
      // Find the event
      const eventRows = await db
        .select({
          id: events.id,
          name: events.name,
          status: events.status,
          commercialVendorsAllowed: events.commercialVendorsAllowed,
        })
        .from(events)
        .where(eq(events.slug, unsafeSlug(params.event_slug)))
        .limit(1);

      if (eventRows.length === 0) {
        return { content: [{ type: "text", text: "Event not found." }], isError: true };
      }

      const event = eventRows[0];

      const vendorRows = await db
        .select({ commercial: vendors.commercial, canSelfConfirm: vendors.canSelfConfirm })
        .from(vendors)
        .where(eq(vendors.id, vendorId))
        .limit(1);

      // OPE-1396 (DUP6) — the app's rule, not a local copy: APPROVED events
      // only (this tool used to accept TENTATIVE too) + the commercial rule.
      const gate = checkEventAcceptsVendor(
        { commercial: vendorRows[0]?.commercial ?? null },
        event
      );
      if (!gate.ok) {
        return { content: [{ type: "text", text: gate.error }], isError: true };
      }

      // Check for existing application
      const existing = await db
        .select({ id: eventVendors.id })
        .from(eventVendors)
        .where(and(eq(eventVendors.eventId, event.id), eq(eventVendors.vendorId, vendorId)))
        .limit(1);

      if (existing.length > 0) {
        return {
          content: [{ type: "text", text: "You have already applied to this event." }],
          isError: true,
        };
      }

      const status = defaultApplicationStatus(vendorRows[0]?.canSelfConfirm);
      const applicationId = crypto.randomUUID();

      await db.insert(eventVendors).values({
        id: applicationId,
        eventId: event.id,
        vendorId,
        boothInfo: params.booth_info || null,
        status,
      });

      return {
        content: [
          jsonContent({
            applied: true,
            applicationId,
            event: event.name,
            status,
          }),
        ],
      };
    }
  );

  // ── withdraw_application ───────────────────────────────────────
  server.tool(
    "withdraw_application",
    "Withdraw your application from an event.",
    {
      event_slug: z.string().describe("Slug of the event to withdraw from"),
    },
    async (params) => {
      const eventRows = await db
        .select({ id: events.id, name: events.name })
        .from(events)
        .where(eq(events.slug, unsafeSlug(params.event_slug)))
        .limit(1);

      if (eventRows.length === 0) {
        return { content: [{ type: "text", text: "Event not found." }], isError: true };
      }

      const application = await db
        .select({ id: eventVendors.id, status: eventVendors.status })
        .from(eventVendors)
        .where(and(eq(eventVendors.eventId, eventRows[0].id), eq(eventVendors.vendorId, vendorId)))
        .limit(1);

      if (application.length === 0) {
        return {
          content: [{ type: "text", text: "No application found for this event." }],
          isError: true,
        };
      }

      const withdrawable = [
        "APPLIED",
        "APPROVED",
        "CONFIRMED",
        "WAITLISTED",
        "INTERESTED",
        "INVITED",
        "TENTATIVE", // OPE-1805 — TENTATIVE → WITHDRAWN is a valid transition
      ];
      if (!withdrawable.includes(application[0].status)) {
        return {
          content: [
            {
              type: "text",
              text: `Cannot withdraw — application status is ${application[0].status}.`,
            },
          ],
          isError: true,
        };
      }

      await db
        .update(eventVendors)
        .set({ status: "WITHDRAWN", updatedAt: new Date() }) // OPE-1807
        .where(eq(eventVendors.id, application[0].id));

      return {
        content: [
          jsonContent({
            withdrawn: true,
            event: eventRows[0].name,
            previousStatus: application[0].status,
          }),
        ],
      };
    }
  );

  // ── check_date_conflicts ────────────────────────────────────────
  server.tool(
    "check_date_conflicts",
    "Check if an event's dates conflict with your existing applications. Optionally provide dates to check a hypothetical event. Also returns distance from your home base if coordinates are available.",
    {
      event_slug: z.string().optional().describe("Slug of an event to check against your schedule"),
      start_date: z
        .string()
        .optional()
        .describe("Start date (YYYY-MM-DD) to check — used if event_slug is not provided"),
      end_date: z
        .string()
        .optional()
        .describe("End date (YYYY-MM-DD) to check — used if event_slug is not provided"),
    },
    async (params) => {
      // Resolve date range to check
      let checkStart: Date | null = null;
      let checkEnd: Date | null = null;
      let checkEventId: string | null = null;
      let checkEventName: string | null = null;
      let venueLat: number | null = null;
      let venueLng: number | null = null;

      if (params.event_slug) {
        const eventRows = await db
          .select({
            id: events.id,
            name: events.name,
            startDate: events.startDate,
            endDate: events.endDate,
            venueId: events.venueId,
          })
          .from(events)
          .where(eq(events.slug, unsafeSlug(params.event_slug)))
          .limit(1);

        if (eventRows.length === 0) {
          return { content: [{ type: "text", text: "Event not found." }], isError: true };
        }

        const evt = eventRows[0];
        checkStart = evt.startDate;
        checkEnd = evt.endDate;
        checkEventId = evt.id;
        checkEventName = evt.name;

        // Get venue coordinates for distance
        if (evt.venueId) {
          const venueRows = await db
            .select({ latitude: venues.latitude, longitude: venues.longitude })
            .from(venues)
            .where(eq(venues.id, evt.venueId))
            .limit(1);
          if (venueRows.length > 0) {
            venueLat = venueRows[0].latitude;
            venueLng = venueRows[0].longitude;
          }
        }
      } else if (params.start_date) {
        checkStart = new Date(params.start_date);
        if (isNaN(checkStart.getTime())) checkStart = null;
        if (params.end_date) {
          checkEnd = new Date(params.end_date);
          if (isNaN(checkEnd.getTime())) checkEnd = null;
        }
        checkEnd = checkEnd || checkStart;
      }

      if (!checkStart || !checkEnd) {
        return {
          content: [
            {
              type: "text",
              text: "Could not determine date range. Provide event_slug or start_date/end_date.",
            },
          ],
          isError: true,
        };
      }

      // Get vendor's active applications
      const apps = await db
        .select({
          eventId: eventVendors.eventId,
          status: eventVendors.status,
          eventName: events.name,
          eventSlug: events.slug,
          eventStartDate: events.startDate,
          eventEndDate: events.endDate,
        })
        .from(eventVendors)
        .innerJoin(events, eq(eventVendors.eventId, events.id))
        .where(eq(eventVendors.vendorId, vendorId));

      const activeStatuses = new Set([
        "INVITED",
        "INTERESTED",
        "APPLIED",
        "WAITLISTED",
        "APPROVED",
        "CONFIRMED",
        "TENTATIVE", // OPE-1805 — shown publicly as expected at that event
      ]);

      const eStart = checkStart.getTime();
      const eEnd = checkEnd.getTime();

      const conflicts = apps
        .filter((a) => {
          if (checkEventId && a.eventId === checkEventId) return false;
          if (!activeStatuses.has(a.status)) return false;
          if (!a.eventStartDate || !a.eventEndDate) return false;
          const oStart = new Date(a.eventStartDate).getTime();
          const oEnd = new Date(a.eventEndDate).getTime();
          return eStart <= oEnd && eEnd >= oStart;
        })
        .map((a) => ({
          eventName: a.eventName,
          eventSlug: a.eventSlug,
          dates: formatDateRange(a.eventStartDate, a.eventEndDate),
          status: a.status,
        }));

      // Calculate distance if possible
      let distanceMiles: number | null = null;
      const vendorRows = await db
        .select({ latitude: vendors.latitude, longitude: vendors.longitude })
        .from(vendors)
        .where(eq(vendors.id, vendorId))
        .limit(1);

      if (vendorRows[0]?.latitude && vendorRows[0]?.longitude && venueLat && venueLng) {
        const R = 3959; // Earth radius in miles
        const dLat = ((venueLat - vendorRows[0].latitude) * Math.PI) / 180;
        const dLon = ((venueLng - vendorRows[0].longitude) * Math.PI) / 180;
        const a =
          Math.sin(dLat / 2) ** 2 +
          Math.cos((vendorRows[0].latitude * Math.PI) / 180) *
            Math.cos((venueLat * Math.PI) / 180) *
            Math.sin(dLon / 2) ** 2;
        distanceMiles = Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
      }

      return {
        content: [
          jsonContent({
            event: checkEventName || `${params.start_date} to ${params.end_date}`,
            hasConflicts: conflicts.length > 0,
            conflictCount: conflicts.length,
            conflicts,
            ...(distanceMiles != null ? { distanceMiles } : {}),
          }),
        ],
      };
    }
  );
}

// ---------------------------------------------------------------------------
// suggest_event — registered separately since it only needs userId, not vendorId
// ---------------------------------------------------------------------------
function registerSuggestEvent(server: McpServer, db: Db, auth: AuthContext, env?: IndexNowEnv) {
  server.tool(
    "suggest_event",
    "Suggest a new event to be added to the platform. The event will be created with TENTATIVE status. " +
      "`start_date` is required so duplicate-detection can run — without a date the dedup guard silently skipped and we accrued duplicate rows like 'Winthrop Arts Festival 2026' alongside '38th Annual Winthrop Arts Festival' on the same date. If the date is genuinely unknown, hold the submission until it's confirmed rather than creating a dateless row. " +
      "Dedup runs FOUR keys in order, and the first hit wins: (1) `source_url` equality on the SAME CALENDAR DAY (`exact_url`, blocking) — same URL on a different day is `series_url` and does NOT block, so an organizer home page listing a whole season is fine; (2) venue + date within 7 days; (3) city/state + date within 7 days; (4) similar name + date. " +
      "This description used to say dedup 'keys on venue + date', which was incomplete: the URL key runs FIRST, and when it was windowed at 7 days a weekly series had every event after the first refused against its sibling (OPE-650). " +
      "EDITIONS (OPE-1327): when the match belongs to a MULTI-EDITION series (one that runs more than once a year, e.g. May and October), a same-year hit is not automatically a duplicate. The submission is created as a new edition under the series when its edition key (YYYY-MM of start_date) is free and no edition starts within 7 days; otherwise it returns reason `edition_ambiguous`, naming the edition it collided with — pass an explicit edition_key to create_occurrence for a genuinely new edition.",
    {
      name: z.string().transform(sanitizeProse).describe("Event name"),
      description: z.string().transform(sanitizeProse).optional().describe("Event description"),
      // A2 (2026-06-04): start_date is now REQUIRED. Previously optional;
      // when callers omitted it the dedup guard at L805
      // (`if (venueId && startDate && !params.force_create)`) silently
      // skipped, allowing duplicate rows at the same place. force_create
      // remains as the explicit escape hatch.
      start_date: z
        .string()
        .min(1, "start_date is required for duplicate-detection")
        .describe("Start date (YYYY-MM-DD) — required so dedup can match on venue + date"),
      end_date: z.string().optional().describe("End date (YYYY-MM-DD)"),
      venue_name: z.string().transform(sanitizeProse).optional().describe("Venue name"),
      venue_city: z.string().optional().describe("Venue city"),
      venue_state: z.string().optional().describe("Venue state (2-letter code)"),
      // K44 (2026-06-25) — explicit venue link. When provided, the event is
      // attached to this exact venue and ALL name-matching / auto-creation is
      // skipped. The reliable way to avoid the orphan-venue litter the fuzzy
      // matcher accrues (Fitzwilliam Common, Cape Elizabeth Town Center, …):
      // resolve/confirm the venue first, then pass its id here. Takes
      // precedence over venue_name/city/state.
      venue_id: z
        .string()
        .optional()
        .describe(
          "Existing venue ID. When set, links this venue directly and skips all name-matching and auto-creation (takes precedence over venue_name)."
        ),
      // TAX1 A11 (2026-06-02) — let suggest_event accept categories at
      // create time. Before this PR every suggestion landed with the
      // hardcoded ["Event"] placeholder and needed manual recategorization
      // (5 Augusta Civic Center events on 6/2 all needed correcting).
      // When omitted, the insert still falls back to ["Event"] AND
      // emits a level:"info" log entry so /admin/source-quality can
      // surface uncategorized-suggestion frequency.
      categories: z
        .array(z.string())
        .optional()
        .describe(
          `Category list at creation time, e.g. ['Craft Fair','Festival']. Pick from: ${EVENT_CATEGORIES.join(", ")}. When omitted, the event lands as ["Event"] and surfaces in the admin uncategorized queue.`
        ),
      ticket_url: z.string().optional().describe("URL to purchase tickets"),
      source_url: z.string().optional().describe("URL with more information about the event"),
      // K26 (2026-06-16) — provenance override. Defaults to "vendor-submission"
      // (→ ingestion_method 'vendor_submission'). Automated callers should pass
      // a label that classifies to the right bucket — e.g. the daily NE event
      // discovery harvest skill passes "daily-discovery" (→ 'discovery') so its
      // events stop being mis-tagged as vendor submissions. Unknown labels fall
      // through to the classifier's domain logic (admin_manual / direct_scrape).
      // This only sets the stored provenance tag; quality gating is unchanged
      // (every suggest_event submission runs the same pre-ingest gates).
      source_label: z
        .string()
        .max(64)
        .optional()
        .describe(
          "Provenance label for ingestion_method classification. Automated discovery callers pass 'daily-discovery' (classifies to ingestion_method='discovery'). Events created from a press release the organizer sent us pass 'press-release' (classifies to 'press_release'). An unrecognised label falls back to inference from source_url and is reported in warnings.source_label_unrecognised; omitting the label records 'unlabeled' and infers from source_url."
        ),
      // TAX1 Phase 1 (2026-06-02) — audience / access taxonomy. Both
      // default to the permissive value, so omitting both preserves
      // today's pre-TAX1 semantics. See drizzle/0100 + the events
      // schema header for the full design.
      primary_audience: z
        .enum(PRIMARY_AUDIENCE)
        .optional()
        .describe(
          "Who the event is ORIENTED toward. PUBLIC (default) = general public; TRADE = industry / B2B; MEMBERS = association / club. Orthogonal to public_access."
        ),
      public_access: z
        .enum(PUBLIC_ACCESS)
        .optional()
        .describe(
          "Can a non-member of the public attend at all? OPEN (default) = yes (may still require ticket); CLOSED = no. A TRADE+OPEN event means the public can pay in (e.g. industry expo)."
        ),
      access_notes: z
        .string()
        .max(1000)
        .transform(sanitizeProse)
        .optional()
        .describe(
          "PUBLIC visitor copy, shown verbatim on the event page (OPE-1151): admission by category, accessibility, who may attend (e.g. 'Members + public for the Saturday plant sale 9am-1pm'). Never research notes, source citations or to-dos."
        ),
      registration_required: z
        .boolean()
        .optional()
        .describe(
          "True when advance registration is required to attend. Separate axis from audience/access."
        ),
      // OPE-526 — the vendor-application family. OPE-198 extended the AI
      // extractor's PROMPT for these, which covers the paths where a model
      // reads prose. This tool is a structured API: there is no prompt to
      // extend, and it had no parameters for them, so an agent that read a
      // booth fee off an organizer's page had no way to send it. That is why
      // `vendor_submission` and `direct_scrape` are hard zeros in prod.
      //
      // Fees are DOLLARS on the wire (matching the extractor's contract) and
      // stored as cents. Every field is optional and nothing is inferred:
      // omitted stays NULL rather than guessed.
      vendor_fee_min: z
        .number()
        .nonnegative()
        .optional()
        .describe("Minimum booth/vendor fee in DOLLARS (stored as cents). Omit if not stated."),
      vendor_fee_max: z
        .number()
        .nonnegative()
        .optional()
        .describe("Maximum booth/vendor fee in DOLLARS (stored as cents). Omit if not stated."),
      vendor_fee_notes: z
        .string()
        .max(500)
        .transform(sanitizeProse)
        .optional()
        .describe("Fee detail the min/max can't hold (e.g. '$50 for 10x10, $75 for 10x20')."),
      application_url: z.string().url().optional().describe("URL where vendors apply for a booth."),
      application_deadline: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
        .optional()
        .describe(
          "Deadline for VENDORS to apply (YYYY-MM-DD). NOT the event's own date — leave unset unless the source states an application/registration deadline. Feeds the start_equals_deadline gate."
        ),
      // OPE-1673 — the source behind vendor_fee_min / vendor_fee_max /
      // application_deadline. Without it (or without the excerpt) those values
      // are DROPPED and named in warnings.vendor_fields_dropped_uncited; the
      // event is still created.
      vendor_citation: z
        .object({
          source_url: z.string().url(),
          source_type: z.enum(CITATION_SOURCE_TYPE_VALUES),
          excerpt: z.string().min(1).max(1000).transform(sanitizeProse),
          source_name: z.string().max(200).transform(sanitizeProse).optional(),
        })
        .optional()
        .describe(
          "REQUIRED to store vendor_fee_min, vendor_fee_max or application_deadline (OPE-1673): the page that states them (usually the organizer's vendor/apply page) and an `excerpt` quoting its wording. One citation row is written per field. Without it those three values are dropped and listed in warnings.vendor_fields_dropped_uncited."
        ),
      application_instructions: z
        .string()
        .max(500)
        .transform(sanitizeProse)
        .optional()
        .describe(
          "How to apply when there is NO application URL (e.g. 'email organizer@example.com with product photos')."
        ),
      estimated_attendance: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Estimated attendance, when the source states it."),
      promoter_id: z
        .string()
        .optional()
        .describe("Promoter ID. If omitted, defaults to 'Community Suggestions'."),
      force_create: z
        .boolean()
        .optional()
        .describe(
          "Set to true to bypass duplicate detection and create the event even if potential duplicates exist at the same venue with overlapping dates."
        ),
      defer_search_ping: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "REL4: defaults TRUE — the IndexNow ping is queued to pending_search_pings and drained in one batched call by the hourly cron, not fired inline (unbatched single-URL create pings tripped Bing's per-host 429 storm). Pass false only when a single create needs immediate indexing."
        ),
    },
    async (params) => {
      // OPE-1673 — vendor fee / deadline only with their source. Resolved ONCE
      // here so the gates and the stored row read the same effective values.
      const vendorFieldsRequested = vendorFieldsBeingSet(params as Record<string, unknown>);
      const vendorCitation =
        params.vendor_citation && hasExcerpt(params.vendor_citation.excerpt)
          ? params.vendor_citation
          : null;
      const droppedUncitedVendorFields: VendorCitedField[] = vendorCitation
        ? []
        : vendorFieldsRequested;
      const keepVendor = (f: VendorCitedField) => !droppedUncitedVendorFields.includes(f);
      const vendorFeeMin = keepVendor("vendor_fee_min") ? params.vendor_fee_min : undefined;
      const vendorFeeMax = keepVendor("vendor_fee_max") ? params.vendor_fee_max : undefined;
      const applicationDeadlineParam = keepVendor("application_deadline")
        ? params.application_deadline
        : undefined;

      // Validate promoter FK if provided
      let eventPromoterId = COMMUNITY_PROMOTER_ID;
      if (params.promoter_id) {
        const promoterRows = await db
          .select({ id: promoters.id })
          .from(promoters)
          .where(eq(promoters.id, params.promoter_id))
          .limit(1);
        if (promoterRows.length === 0) {
          return {
            content: [{ type: "text", text: `Promoter not found: ${params.promoter_id}` }],
            isError: true,
          };
        }
        eventPromoterId = params.promoter_id;
      }

      // Ensure community promoter exists
      const promoterRows = await db
        .select({ id: promoters.id })
        .from(promoters)
        .where(eq(promoters.id, COMMUNITY_PROMOTER_ID))
        .limit(1);

      if (promoterRows.length === 0) {
        await db.insert(promoters).values({
          id: COMMUNITY_PROMOTER_ID,
          companyName: "Community Suggestions",
          slug: unsafeSlug("community-suggestions"),
          description: "Events suggested by the community.",
          verified: false,
        });
      }

      // OPE-411 — refuse to mint a slug from a name that cannot be an event
      // name. This is the SECOND ingest path that creates events from user
      // submissions (the first is /api/suggest-event/submit); the check is
      // shared so a submission cannot simply arrive through the other door.
      //
      // No caller here is a human at a form, so this holds rather than rejects:
      // an MCP submission dropped for one bad field is a submission lost.
      const nameIsUnusable = isUnusableEventName(params.name);
      const effectiveName = nameIsUnusable
        ? `Untitled submission${params.venue_city ? ` — ${params.venue_city}` : ""}${
            params.start_date ? ` (${params.start_date})` : ""
          }`
        : params.name;

      // Generate unique slug — use canonical createSlug to match main-app and create_venue
      // (avoids the divergence that produced duplicate venues — see issue #120)
      const baseSlug = createSlug(effectiveName);
      let finalSlug = baseSlug;
      let suffix = 0;
      while (true) {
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

      // K25 (invariant 4): anchor bare YYYY-MM-DD dates at noon UTC via the
      // canonical normalizeEventDate helper — NOT the raw `new Date(str)`,
      // which parses a date-only string as midnight UTC and renders as the
      // PREVIOUS day in US (EDT/EST) zones. Same helper update_event uses, so
      // every event-date write path anchors identically.
      const startDate: Date | null = params.start_date
        ? normalizeEventDate(params.start_date)
        : null;
      const endDate: Date | null = params.end_date ? normalizeEventDate(params.end_date) : null;

      // Build description
      const description = params.description || `${params.name} - suggested via MCP`;

      // ── Venue matching / creation ──────────────────────────────────
      let venueId: string | null = null;
      let venueResult: { matched: boolean; venueId: string; name: string } | null = null;
      // OPE-408 — set only when this call CREATED the venue; the pin verdict.
      let venueGeocode: NewVenueGeocodeVerdict | null = null;

      // OPE-1206 — the source's own state (the caller's venue_state) vs the
      // venue it would be linked to. Set when they disagree.
      let venueStateMismatch: { sourceState: string; venueState: string; venueId: string } | null =
        null;
      // OPE-1884 — set when no venue matched and the shared mint policy refused
      // to create one (outside New England, or only a town name). The event is
      // stored venue-less, the existing no-match behaviour, and the reason is
      // returned in warnings.venue_not_created.
      let venueMintRefusal: VenueMintPolicyRefusal | null = null;
      if (params.venue_id) {
        // K44 — explicit link. Validate the id exists, then use it verbatim and
        // skip all name-matching/creation. The orphan-proof path.
        const [v] = await db
          .select({ id: venues.id, name: venues.name, state: venues.state })
          .from(venues)
          .where(eq(venues.id, params.venue_id))
          .limit(1);
        if (!v) {
          return {
            content: [{ type: "text", text: `Venue not found: ${params.venue_id}` }],
            isError: true,
          };
        }
        // OPE-1206 — an explicit venue_id used to be linked unconditionally:
        // how the Portland OREGON holiday market sat on the Portland MAINE Expo.
        // A venue in a different state than the one the caller gives is NOT
        // linked; the event lands venue-less, PENDING and flagged.
        const conflict = venueStateConflict(params.venue_state, v.state);
        if (conflict) {
          venueStateMismatch = { ...conflict, venueId: v.id };
        } else {
          venueId = v.id;
          venueResult = { matched: true, venueId: v.id, name: v.name };
        }
      } else if (params.venue_name) {
        // DQ2 (2026-06-04): coerce address-as-name BEFORE slug + dedup. AI
        // extraction occasionally pulls a street address as the venue
        // name (the U9 root cause). Running the coercion here means the
        // dedup paths and slug all see the derived name "Event venue in
        // {City}, {State}" instead of the raw "18 Spring Street", which
        // both prevents the bad ingest and keeps the slug stable.
        const _coerced = coerceVenueNameAtIngest({
          name: params.venue_name,
          address: null, // suggest_event auto-create writes address: "" below
          city: params.venue_city,
          state: params.venue_state,
        });
        const effectiveVenueName = _coerced.name;
        // Use canonical createSlug so this lookup matches what create_venue
        // (admin.ts) writes — divergence here caused duplicate venues (issue #120).
        const venueSlug = createSlug(effectiveVenueName);
        const venueCity = (params.venue_city || "").toLowerCase().trim();
        const venueState = (params.venue_state || "").toUpperCase().trim();

        // Search for existing venue by slug OR by normalized name. The
        // name-equality fallback catches pre-canonical rows whose stored
        // slug doesn't round-trip through current createSlug — e.g.
        // "Earth Expo & Convention Center at Mohegan Sun" is stored with
        // slug "earth-expo-convention-center-at-mohegan-sun" (legacy
        // generator stripped "&"), but canonical createSlug produces
        // "earth-expo-and-convention-center-at-mohegan-sun" (slugify
        // expands "&" to "and"). Slug-only matching missed the row and
        // silently created 3 duplicate Earth Expo venues during a CT
        // discovery session 2026-05-26. Schema-level entity decoding via
        // sanitizeProse already covers `&amp;`-style inputs; this guards
        // the orthogonal "stored slug pre-dates current generator" case.
        // Match on the coerced name — if `params.venue_name` was a street
        // address, we want to match an existing "Event venue in {City}"
        // (the coerced form), not the raw address that no real row carries.
        // K44 — match on the same normalized key the dedup sweep uses
        // (LOWER + strip ,.' , &→and, -→space, collapse double-space), not
        // just LOWER(TRIM(name)). Catches near-name variants ("Cape Elizabeth
        // Town Center" vs "Cape Elizabeth Town Center.") that the looser key
        // missed, spawning orphan duplicates. `normalizeVenueKey` mirrors the
        // SQL transform exactly so both sides compare equal.
        const normalizedVenueName = normalizeVenueKey(effectiveVenueName);
        const existingVenues = await db
          .select({
            id: venues.id,
            name: venues.name,
            slug: venues.slug,
            city: venues.city,
            state: venues.state,
          })
          .from(venues)
          .where(
            or(
              eq(venues.slug, unsafeSlug(venueSlug)),
              sql`TRIM(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(${venues.name}), ',', ''), '.', ''), '''', ''), '&', 'and'), '-', ' '), '  ', ' ')) = ${normalizedVenueName}`
            )
          );

        // K44 — once a slug/normalized-name candidate exists, reuse one rather
        // than creating a duplicate, so a suggestion carrying a city that the
        // stored row left blank (or vice versa) does not spawn an orphan.
        // Disambiguation preference: exact city > exact state > exact slug > first.
        //
        // OPE-1146 — but only among candidates whose LOCATION agrees: state
        // when both sides have one, city when both sides have one. K44's
        // "always reuse" fell back to `existingVenues[0]` whatever its state,
        // which linked Veterans Memorial Park, Old Orchard Beach ME to the
        // Norwalk CT row. A same-name venue elsewhere is a different place:
        // no compatible candidate → create, below.
        let matched = false;
        const compatible = existingVenues.filter((v) =>
          venueLocationCompatible(v, { city: venueCity, state: venueState })
        );
        if (compatible.length > 0) {
          const cityMatch = venueCity
            ? compatible.find((v) => v.city.toLowerCase().trim() === venueCity)
            : undefined;
          const stateMatch =
            !cityMatch && venueState
              ? compatible.find((v) => v.state.toUpperCase().trim() === venueState)
              : undefined;
          const slugMatch = compatible.find((v) => v.slug === unsafeSlug(venueSlug));
          const chosen = cityMatch ?? stateMatch ?? slugMatch ?? compatible[0];
          venueId = chosen.id;
          venueResult = { matched: true, venueId: chosen.id, name: chosen.name };
          matched = true;
        }

        // OPE-1884 — the same rule every ingest venue-insert site calls.
        const mintRefusal = matched
          ? null
          : venueMintPolicyRefusal({
              name: effectiveVenueName,
              address: _coerced.wasCoerced && _coerced.address ? _coerced.address : "",
              city: params.venue_city,
              state: params.venue_state,
            });
        if (mintRefusal) {
          venueMintRefusal = mintRefusal;
        } else if (!matched) {
          // Create new venue — generate unique slug. Only disambiguate
          // when the canonical slug *actually* collides — a name-only
          // match found by the OR clause above can have a different stored
          // slug (legacy generator), in which case `venueSlug` is still
          // free and the simple form is preferred.
          // OPE-665 — the numeric suffix, matching venue-minting.ts and the
          // admin import route. This previously appended the city, or 8 random
          // hex characters when no city was known; a random slug is opaque and
          // not deterministic, so the same suggestion retried produced a
          // different public URL.
          //
          // The preceding comment's point still holds and is preserved by
          // construction: the first candidate IS the plain slug, so a name-only
          // match whose stored slug differs (legacy generator) still gets the
          // simple form — the loop only advances on an ACTUAL clash.
          let finalVenueSlug: Slug | null = null;
          for (const candidate of slugCandidates(unsafeSlug(venueSlug))) {
            const clash = await db
              .select({ id: venues.id })
              .from(venues)
              .where(eq(venues.slug, candidate))
              .limit(1);
            if (clash.length === 0) {
              finalVenueSlug = candidate;
              break;
            }
          }
          if (!finalVenueSlug) {
            return {
              content: [
                jsonContent({ error: "venue_slug_exhausted", venue_name: effectiveVenueName }),
              ],
              isError: true,
            };
          }

          const newVenueId = crypto.randomUUID();
          // DQ2: write the coerced name. If the original `params.venue_name`
          // looked like a street address, push it into `address` instead
          // so the operator can later edit a proper name without losing
          // the address text the AI extracted.
          const newAddress = _coerced.wasCoerced && _coerced.address ? _coerced.address : "";
          // OPE-433 scope 5 — `suggest_event` creating a venue is the highest-
          // volume unattended venue-creation path there is, and it is where the
          // OPE-421 shape originates: a venue row whose `name` is really an
          // event name or a street address. DQ2 coerces what it can; the audit
          // records who to ask about the rest.
          await recordMutation(db, {
            entityType: "venue",
            entityId: newVenueId,
            verb: "create",
            actor: auth.userId ?? "mcp:suggest_event",
            after: { name: effectiveVenueName, address: newAddress, city: params.venue_city },
            note: "venue auto-created by suggest_event",
          });
          await db.insert(venues).values({
            id: newVenueId,
            name: effectiveVenueName,
            slug: finalVenueSlug,
            address: newAddress,
            city: params.venue_city || "",
            state: (params.venue_state || "").toUpperCase(),
            zip: "",
            status: "ACTIVE",
          });
          venueId = newVenueId;
          venueResult = { matched: false, venueId: newVenueId, name: effectiveVenueName };

          // OPE-408 — geocode at creation. `suggest_event` is the highest-volume
          // unattended venue-creation path there is, so an ungeocoded venue born
          // here is the single biggest contributor to the missing-coords curve.
          // Best-effort: never allowed to fail the submission. A refusal is
          // recorded (OPE-408, 10-04) so an unpinned venue born here is visible,
          // not just retried nightly against the same answer.
          venueGeocode = await geocodeNewVenueViaMainApp(env, newVenueId);
          await recordNewVenueGeocodeRefusal(
            db,
            newVenueId,
            venueGeocode,
            "mcp:suggest_event",
            auth.userId ?? null
          );
        }
      }

      // ── Duplicate detection (K2 rewire, 2026-06-04) ──────────────
      // Was: inline venue+date-overlap query at the same venueId only.
      // OPE-581 — provenance derived BEFORE the duplicate check, because the
      // series-occurrence branch below writes a row too and used to send none
      // of this. It was computed further down, after that branch had already
      // returned, so the two write paths could not agree by construction.
      // Hoisted rather than duplicated: one derivation, both paths.
      const sourceLabel = params.source_label?.trim() || UNLABELED_SOURCE;
      const sourceClassification = classifySource(sourceLabel, params.source_url);

      // Same reason: the plain path filters categories against EVENT_CATEGORIES
      // with an ["Event"] fallback, and the series branch needs the identical
      // set or the two paths disagree on the same payload.
      // OPE-1058 — the same allow-list, read from the one shared rule. This
      // path keeps K21's drop-and-warn: an untrusted submission is worth having
      // with a bad label, and the dropped values are echoed back in
      // `warnings.dropped_categories`.
      const providedCategories = params.categories ?? [];
      const { kept: filteredCategories, dropped: droppedCategories } =
        partitionEventCategories(providedCategories);
      const categoriesToStore: string[] =
        filteredCategories.length > 0 ? [...filteredCategories] : [UNCATEGORIZED_EVENT_CATEGORY];

      // Now: delegates to /api/suggest-event/check-duplicate which runs
      // the shared `findDuplicate` 4-stage match (exact_url > venue_date
      // > city_state_date > similar_name_date, ±7d window). Catches the
      // Winthrop-shape duplicate the old code missed (PENDING 25ef60f0
      // vs APPROVED 4ee1de4a — same date + same town, slightly
      // different venue rows + name variants).
      //
      // `force_create: true` still bypasses, same as before. Skipped
      // entirely when startDate is missing — A2's required start_date
      // schema guarantees this is set, but the guard stays as
      // belt-and-suspenders.
      // OPE-477 — what the dedup check below could not evaluate, stored on the
      // event. Stays null (no check on record) for force_create / no date.
      let dedupStagesSkipped: string[] | null = null;
      if (startDate && !params.force_create) {
        const dupe = await checkDuplicateViaMainApp(env ?? {}, {
          sourceUrl: params.source_url ?? null,
          name: params.name ?? null,
          startDate: params.start_date ?? null,
          venueName: params.venue_name ?? null,
          venueCity: params.venue_city ?? null,
          venueState: params.venue_state ?? null,
        });
        dedupStagesSkipped = dupe.stagesSkipped ?? null;
        if (dupe.isDuplicate) {
          // EH3 P3.3 — match-to-series. If the matched event belongs to a series
          // and the incoming event is a DIFFERENT year (a new edition), create an
          // occurrence UNDER that series (review-gated) instead of blocking as a
          // duplicate. Vendor-bearing / ambiguous / same-year matches keep today's
          // block. INERT until the backfill sets series_id (existingSeriesId is
          // null → decideDiscoveryRouting never returns "occurrence").
          const [matched] = await db
            .select({
              seriesId: events.seriesId,
              startDate: events.startDate,
              rolledFromEventId: events.rolledFromEventId,
            })
            .from(events)
            .where(eq(events.id, dupe.existingEvent.id))
            .limit(1);
          const [vc] = await db
            .select({ n: sql<number>`count(*)` })
            .from(eventVendors)
            .where(eq(eventVendors.eventId, dupe.existingEvent.id));

          // OPE-1327 — on a MULTI-EDITION series a same-year match may be the
          // OTHER edition (May vs October), not a duplicate. Place it with the
          // rule the app's submit route uses (decideEditionPlacement): create
          // under its derived edition key when the key is free and no edition
          // starts within ±7 days; otherwise refuse with edition_ambiguous — an
          // explicit answer naming the edition it collided with, never a drop.
          if (matched?.seriesId && startDate) {
            const [mseries] = await db
              .select({ editionMode: eventSeries.editionMode })
              .from(eventSeries)
              .where(eq(eventSeries.id, matched.seriesId))
              .limit(1);
            if (mseries?.editionMode === "multi") {
              const members = await db
                .select({
                  id: events.id,
                  startDate: events.startDate,
                  editionKey: events.editionKey,
                })
                .from(events)
                .where(
                  and(
                    eq(events.seriesId, matched.seriesId),
                    ne(events.status, "REJECTED"),
                    isNull(events.mergedInto)
                  )
                );
              const placement = decideEditionPlacement(members, startDate);
              if (placement.kind === "stage") {
                return {
                  content: [
                    jsonContent({
                      created: false,
                      reason: "edition_ambiguous",
                      series_id: matched.seriesId,
                      derived_edition_key: placement.editionKey,
                      near_edition_event_id: placement.nearEditionId,
                      matched_event: { id: dupe.existingEvent.id, slug: dupe.existingEvent.slug },
                      message:
                        "This series runs more than one edition a year, and this submission " +
                        "either carries an edition key the series already holds or starts within " +
                        "7 days of an existing edition. If it is a NEW edition, call " +
                        "create_occurrence with an explicit edition_key (e.g. 2027-05-xli); if it " +
                        "is the same edition, update that event instead. force_create: true " +
                        "creates a standalone row an operator must then reconcile.",
                    }),
                  ],
                };
              }
              if (env?.MAIN_APP_URL && env?.INTERNAL_API_KEY) {
                const occRes = await mainAppFetchUrl(
                  env,
                  `${env.MAIN_APP_URL}/api/admin/occurrences/create`,
                  {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                      "x-internal-key": internalKeyToSend(env, env.INTERNAL_API_KEY),
                    },
                    body: JSON.stringify({
                      series_id: matched.seriesId,
                      year: startDate.getUTCFullYear(),
                      edition_key: placement.editionKey,
                      name: params.name,
                      venue_id: venueId,
                      promoter_id: eventPromoterId,
                      start_date: params.start_date,
                      end_date: params.end_date,
                      description: params.description,
                      source_url: params.source_url ?? null,
                      source_name: sourceLabel,
                      ingestion_method: sourceClassification.ingestionMethod,
                      categories: categoriesToStore,
                    }),
                  }
                );
                const occ = (await occRes.json().catch(() => null)) as Record<
                  string,
                  unknown
                > | null;
                if (occRes.ok && occ?.created) {
                  return {
                    content: [
                      jsonContent({
                        routed: "series_occurrence",
                        series_id: matched.seriesId,
                        edition_key: placement.editionKey,
                        matched_event: { id: dupe.existingEvent.id, slug: dupe.existingEvent.slug },
                        ...occ,
                      }),
                    ],
                  };
                }
                // Not created (race / promoter_required): fall through to the
                // duplicate block below, so the suggestion is never silently lost.
              }
            }
          }

          const routing = decideDiscoveryRouting({
            matched: true,
            existingSeriesId: matched?.seriesId ?? null,
            existingYear: matched?.startDate ? new Date(matched.startDate).getUTCFullYear() : null,
            existingVendorBearing: (vc?.n ?? 0) > 0,
            existingRolledEdition: !!matched?.rolledFromEventId,
            incomingYear: startDate ? startDate.getUTCFullYear() : null,
          });

          if (routing.action === "occurrence" && env?.MAIN_APP_URL && env?.INTERNAL_API_KEY) {
            const occRes = await mainAppFetchUrl(
              env,
              `${env.MAIN_APP_URL}/api/admin/occurrences/create`,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "x-internal-key": internalKeyToSend(env, env.INTERNAL_API_KEY),
                },
                body: JSON.stringify({
                  series_id: routing.seriesId,
                  year: routing.year,
                  name: params.name,
                  venue_id: venueId,
                  promoter_id: eventPromoterId,
                  start_date: params.start_date,
                  end_date: params.end_date,
                  description: params.description,
                  // OPE-581 — everything below here used to be dropped. The
                  // occurrence landed with a NULL source_url, `series-occurrence`
                  // /`admin_manual` provenance and empty taxonomy, which made a
                  // discovery-created event look hand-entered and manufactured the
                  // exact empty-categories condition the admin uncategorized queue
                  // exists to catch.
                  source_url: params.source_url ?? null,
                  source_name: sourceLabel,
                  ingestion_method: sourceClassification.ingestionMethod,
                  categories: categoriesToStore,
                  // No `tags` — `suggest_event` has no tags parameter. The plain
                  // path stamps a fixed ["community-suggestion","vendor-submission"]
                  // pair, which would be a false claim on a discovery-created
                  // occurrence, so this route keeps inheriting the series tags.
                  // Deviation from the acceptance's "match the plain path", stated
                  // on the ticket rather than silently resolved either way.
                }),
              }
            );
            const occ = (await occRes.json().catch(() => null)) as Record<string, unknown> | null;
            if (occRes.ok && occ) {
              return {
                content: [
                  jsonContent({
                    routed: "series_occurrence",
                    series_id: routing.seriesId,
                    year: routing.year,
                    matched_event: { id: dupe.existingEvent.id, slug: dupe.existingEvent.slug },
                    warning: routing.warning,
                    ...occ,
                  }),
                ],
              };
            }
            // On failure, fall through to the standard duplicate block below so
            // the suggestion is never silently lost.
          }

          // OPE-454 — only BLOCK when the match identifies the same event.
          // A `series_url` match proves the two rows came off the same source
          // page, which for a series promoter's `/shows` URL is true of every
          // sibling edition. Blocking on it refused two legitimate 2027
          // Paradise City shows against a November 2026 one, and taught the
          // operator that `force_create: true` is the routine escape — which
          // is how a real duplicate gets waved through later.
          //
          // Note the series-occurrence routing above still runs for these:
          // "same source page, different year" is the STRONGEST signal we have
          // that this is a new edition, so a series_url match is exactly what
          // that path wants. We only decline to refuse when it doesn't route.
          if (dupe.identifiesSameEvent) {
            return {
              content: [
                jsonContent({
                  created: false,
                  reason: "potential_duplicates_found",
                  match_type: dupe.matchType,
                  similarity: dupe.similarity,
                  message: `Found an existing event matching on \`${dupe.matchType}\`. Use force_create: true to create anyway.`,
                  possible_duplicates: [
                    {
                      id: dupe.existingEvent.id,
                      name: dupe.existingEvent.name,
                      slug: dupe.existingEvent.slug,
                      dates: formatDateRange(dupe.existingEvent.startDate, null),
                      status: dupe.existingEvent.status,
                    },
                  ],
                  suggested_event: {
                    name: params.name,
                    venue_id: venueId,
                    venue_name: venueResult?.name || params.venue_name,
                    start_date: params.start_date,
                    end_date: params.end_date,
                  },
                }),
              ],
            };
          }
          // series_url and unroutable → fall through and create normally.
        }
      }

      // Gate the agent-supplied URLs against the domain classification table
      // so MCP-driven suggestions can't reintroduce aggregator URLs.
      // - ticket_url: dropped silently if classified non-ticket
      // - source_url: REJECTS the whole suggestion if classified non-source
      //   (a blocked aggregator as source would taint downstream rescraping)
      const classifications = await loadClassifications(db);
      if (params.source_url && !shouldIngestFromSource(params.source_url, classifications)) {
        return {
          content: [
            {
              type: "text",
              text: `Source URL domain is not allowed for ingestion (classified as non-source). Suggestion not created.`,
            },
          ],
          isError: true,
        };
      }
      const gatedTicketUrl = await gateUrlOnce(db, params.ticket_url, "ticket");

      // Pre-ingest date-quality gates. Same evaluator the main-app paths use
      // — imported from @takemetothefair/utils so MCP + main app share one
      // source of truth. Vendor submissions default to TENTATIVE; a gate
      // failure downgrades them to PENDING with the trace in gate_flags.
      // OPE-491 — resolve provenance ONCE, before the gates, so the gate
      // evaluator and the stored row cannot disagree about what this row is.
      //
      // The default is `UNLABELED_SOURCE`, not "vendor-submission". The old
      // default was itself a key in METHOD_BY_NAME, so it matched on the
      // classifier's first branch and made the domain inference below it
      // unreachable: every caller that omitted `source_label` was stamped a
      // vendor submission regardless of where the data actually came from.
      //
      // Tier behaviour is unchanged. `evaluateGates` resolves credibility from
      // `sourceUrl || sourceName`, and neither the old string nor the new one is
      // a hostname, so both fall through to the same default tier.
      const gateResult = evaluateGates({
        name: params.name,
        sourceUrl: params.source_url ?? null,
        sourceName: sourceLabel,
        startDate,
        endDate,
        // OPE-526 — was hardcoded `null`, which silently disabled the
        // start_equals_deadline gate on this path: the gate cannot fire on a
        // value the caller was never able to supply. Wiring the parameter
        // turns that gate on here for the first time.
        applicationDeadline: applicationDeadlineParam
          ? // OPE-482: noon-UTC anchor — a midnight-UTC deadline renders a day
            // early under Eastern formatting.
            normalizeEventDate(applicationDeadlineParam)
          : null,
        description,
      });
      // OPE-1206 — a source outside New England, or a venue-state mismatch, is
      // never auto-published: a human looks first.
      const outsideNewEngland = sourceOutsideNewEngland(params.venue_state);
      const eventStatus =
        gateResult.route === "PENDING_REVIEW" || outsideNewEngland || venueStateMismatch
          ? "PENDING"
          : "TENTATIVE";
      const gateFlagsJson =
        gateResult.reasons.length > 0 ? JSON.stringify(gateResult.reasons) : null;

      // TAX1 A11 (2026-06-02) — prefer caller-supplied categories.
      // When omitted, fall back to the legacy ["Event"] placeholder
      // AND log at level:"info" so /admin/source-quality can sample
      // how often this still happens. Invalid values are filtered out
      // (EVENT_CATEGORIES is the allow-list); empty result also falls
      // back. Don't fail the suggestion — agents pass categories on a
      // best-effort basis and a bad value shouldn't block ingest.
      //
      // K21 (2026-06-12) — off-list values used to vanish silently:
      // the caller got back ["Event"] with no signal, so a steady
      // stream of mis-categorized community/email submissions leaked
      // into the uncategorized queue invisibly. We now collect the
      // dropped values and echo them back in `warnings.dropped_categories`
      // so the caller (and the operator reading the reply) can see the
      // coercion happened. Storage behavior is unchanged.
      if (categoriesToStore[0] === "Event") {
        await logError(db, {
          source: "mcp:suggest_event:uncategorized",
          message: "suggest_event landed without a valid category",
          level: "info",
          context: {
            providedCategories: params.categories ?? null,
            sourceUrl: params.source_url ?? null,
            name: params.name,
          },
        });
      }

      // OPE-1180 — a matched FORMER venue is kept only for pre-closure dates.
      // After the closure the suggestion lands WITHOUT a venue and flagged for
      // review — an ingest never fails on a bad venue match.
      const formerVerdict = checkFormerVenue(
        await loadGuardVenue(db, venueId),
        endDate ?? startDate
      );
      const formerFlag = formerVerdict.kind !== "allow";
      if (formerVerdict.kind === "refuse") venueId = null;

      const eventId = crypto.randomUUID();
      await db.insert(events).values({
        id: eventId,
        name: effectiveName,
        slug: finalSlug,
        description,
        promoterId: eventPromoterId,
        venueId,
        startDate,
        endDate,
        // OPE-411 — a start date being PRESENT is not a date being CONFIRMED.
        // 45 of 52 community/email rows in prod claim confirmed dates and
        // nothing confirmed any of them. User submissions start at false.
        datesConfirmed: false,
        // OPE-477 — what the dedup check could not evaluate (null = no check).
        dedupStagesSkipped: encodeDedupStagesSkipped(dedupStagesSkipped),
        categories: JSON.stringify(categoriesToStore),
        // OPE-1058 — from the label actually passed, not a fixed vendor claim.
        tags: JSON.stringify(provenanceTags(sourceLabel)),
        // OPE-411 — the domain classifier answers "is this an aggregator?"; it
        // does not catch `https://example.com/buy-tickets`, which is live in
        // prod today on a real listing.
        ticketUrl: gatedTicketUrl && !isPlaceholderUrl(gatedTicketUrl) ? gatedTicketUrl : null,
        status: eventStatus,
        gateFlags: gateFlagsJson,
        // TAX1 Phase 1 — undefined params let the column defaults
        // (PUBLIC / OPEN / 0) win at the D1 level. Drizzle's column
        // .default() is what populates pre-existing rows; for new
        // inserts we have to pass undefined (not the default value)
        // so the SQL omits the column from the INSERT clause and
        // SQLite applies DEFAULT.
        primaryAudience: params.primary_audience,
        publicAccess: params.public_access,
        accessNotes: params.access_notes,
        registrationRequired: params.registration_required,
        // OPE-526 — vendor-application family. dollarsToCents per the money
        // convention; `?? null` (not `|| null`) so a legitimate 0 fee — a free
        // booth, which organizers do advertise — is stored rather than erased.
        vendorFeeMinCents:
          vendorFeeMin !== undefined ? (dollarsToCents(vendorFeeMin) ?? null) : null,
        vendorFeeMaxCents:
          vendorFeeMax !== undefined ? (dollarsToCents(vendorFeeMax) ?? null) : null,
        vendorFeeNotes: params.vendor_fee_notes ?? null,
        applicationUrl: params.application_url ?? null,
        applicationDeadline: applicationDeadlineParam
          ? // OPE-482: noon-UTC anchor — a midnight-UTC deadline renders a day
            // early under Eastern formatting.
            normalizeEventDate(applicationDeadlineParam)
          : null,
        applicationInstructions: params.application_instructions ?? null,
        estimatedAttendance: params.estimated_attendance ?? null,
        // Mirror the main-app suggest-event behavior: vendor submissions are
        // TENTATIVE-lifecycle (dates unconfirmed at submission time).
        lifecycleStatus: "TENTATIVE",
        // K26: provenance from the caller-supplied label (default
        // "vendor-submission"). classifySource maps the label →
        // ingestion_method; "daily-discovery" → 'discovery', so discovery
        // harvest events are no longer mis-bucketed as vendor submissions.
        sourceName: sourceLabel,
        sourceDomain: sourceClassification.sourceDomain,
        // OPE-491 — the column is plain TEXT with no CHECK and no Drizzle enum,
        // so this assertion is the only thing standing between a typo and a
        // permanent new category in a field the admin UI groups by.
        ingestionMethod: assertIngestionMethod(
          sourceClassification.ingestionMethod,
          "suggest_event"
        ),
        sourceUrl: params.source_url || null,
        sourceId: params.source_url
          ? params.source_url
              .toLowerCase()
              // eslint-disable-next-line no-restricted-syntax -- sourceId is an external-system identifier derived from URL, not a slug. Stability matters more than canonical-slug semantics.
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-|-$/g, "")
          : eventId,
        syncEnabled: false,
        lastSyncedAt: new Date(),
        submittedByUserId: auth.userId,
      });
      // OPE-1673 — one citation row per vendor field stored, written after the
      // event row so a citation never exists without the value it supports.
      // The event is new, so there is no prior active citation to supersede.
      const vendorCitationsInserted: Array<{ citation_id: string; field_name: string }> = [];
      if (vendorCitation) {
        const now = new Date();
        const stored: Record<VendorCitedField, unknown> = {
          vendor_fee_min: vendorFeeMin,
          vendor_fee_max: vendorFeeMax,
          application_deadline: applicationDeadlineParam,
        };
        for (const field of vendorFieldsRequested) {
          const citationId = crypto.randomUUID();
          await db.insert(eventDataCitations).values({
            id: citationId,
            eventId,
            fieldName: field,
            // Same value text update_event writes: dollars / YYYY-MM-DD as passed.
            value: String(stored[field]),
            // null, as update_event writes when no `citation.year` is given.
            year: null,
            sourceUrl: vendorCitation.source_url,
            sourceName: vendorCitation.source_name ?? null,
            sourceType: vendorCitation.source_type,
            state: "active",
            notes: vendorCitation.excerpt,
            createdBy: auth.userId ?? null,
            createdAt: now,
            updatedAt: now,
          });
          vendorCitationsInserted.push({ citation_id: citationId, field_name: field });
        }
      }

      // OPE-767 — each reason recorded, so each can be discharged on its own.
      for (const reason of [
        venueStateMismatch && "venue_state_mismatch",
        outsideNewEngland && "outside_new_england",
        formerFlag && "former_venue",
      ] as const) {
        if (reason) await raiseEventReviewFlag(db, eventId, reason);
      }

      // OPE-472 — attach to a series parent at write time.
      //
      // `event_series` minted nothing between 2026-06-30 and this fix, so
      // every event from this tool was born without a hub — invisible to the
      // evergreen landing model and unreachable from any sibling edition.
      // After the insert, best-effort: the event is already durable and the
      // parent is an enhancement.
      await attachEventToSeries(db, eventId, {
        name: effectiveName,
        venueId,
        promoterId: eventPromoterId,
      });

      // IndexNow: TENTATIVE is publicly visible; ping for the new event and
      // any newly-created venue. Reused/matched venues are already indexed.
      // The auto-created promoter (if any) is NOT pinged — no public
      // /promoters/[slug] page exists.
      if (env) {
        await triggerIndexNow(publicUrlFor("events", finalSlug), env, "event-create", {
          defer: params.defer_search_ping ?? true,
          db,
          entity: { type: "event", id: eventId, slug: finalSlug, action: "create" },
        });
        if (venueResult && venueResult.matched === false) {
          const newVenue = await db
            .select({ slug: venues.slug })
            .from(venues)
            .where(eq(venues.id, venueResult.venueId))
            .limit(1);
          if (newVenue[0]?.slug) {
            await triggerIndexNow(publicUrlFor("venues", newVenue[0].slug), env, "venue-create", {
              defer: params.defer_search_ping ?? true,
              db,
              entity: {
                type: "venue",
                id: venueResult.venueId,
                slug: newVenue[0].slug,
                action: "create",
              },
            });
          }
        }
      }

      // OPE-651 — report the status that was actually WRITTEN.
      //
      // This said `status: "TENTATIVE"`, hardcoded, while the row 12 lines up is
      // inserted with `eventStatus` — which is "PENDING" whenever the gates
      // route to review. So a gated create reported TENTATIVE and stored PENDING,
      // and the caller had no way to know the row was off the publication path.
      //
      // That is what produced OPE-651's report: three events created 26 seconds
      // apart all came back "TENTATIVE", and the one that acquired a gate flag
      // read PENDING afterwards. It looked like a later `update_event` had
      // silently demoted it — the demotion had in fact happened at CREATE, and
      // only the report was wrong. (Neither `update_event` nor the main app's
      // PATCH could have done it: MCP's gate block never assigns status, and the
      // PATCH only downgrades a status that was being set to APPROVED.)
      //
      // `gate_flags` rides along for the same reason: a status the caller did not
      // ask for needs to say why, or the next reader re-derives it from D1 as
      // this ticket had to.
      const suggestWarnings: Record<string, unknown> = {};
      if (droppedCategories.length > 0) {
        // K21 — only present when the caller passed categories that
        // aren't on the canonical EVENT_CATEGORIES list. Lets the
        // caller detect that those values were dropped (the event
        // was still created with the valid subset, or ["Event"] if
        // none survived) instead of the prior silent coercion.
        suggestWarnings.dropped_categories = droppedCategories;
      }
      if (gateResult.reasons.length > 0) {
        suggestWarnings.gate_flags = gateResult.reasons;
      }
      if (droppedUncitedVendorFields.length > 0) {
        suggestWarnings.vendor_fields_dropped_uncited = droppedUncitedVendorFields;
        suggestWarnings.vendor_fields_dropped_message =
          `NOT stored: ${droppedUncitedVendorFields.join(", ")} — ` +
          (params.vendor_citation
            ? "vendor_citation.excerpt was empty"
            : "no vendor_citation was passed") +
          ". Re-send them with update_event and a `citation` (source page + its wording in citation.notes) (OPE-1673).";
      }
      // OPE-1348 — an unknown source_label used to fall back to domain
      // inference in silence ("press-release" became direct_scrape). Say so.
      const labelFallback = unrecognisedSourceLabel(sourceLabel, params.source_url);
      if (labelFallback) {
        suggestWarnings.source_label_unrecognised = `source_label "${labelFallback.label}" is not a known provenance label; ingestion_method fell back to "${labelFallback.fellBackTo}" from the source URL. Known labels include daily-discovery, email-submission, press-release, web-research.`;
      }
      if (venueStateMismatch) {
        suggestWarnings.venue_state_conflict = {
          ...venueStateMismatch,
          message: `venue_id ${venueStateMismatch.venueId} is in ${venueStateMismatch.venueState} but venue_state says ${venueStateMismatch.sourceState}; the venue was NOT linked and the event is PENDING for review.`,
        };
      }
      if (venueMintRefusal) {
        suggestWarnings.venue_not_created = {
          reason: venueMintRefusal,
          message: `No venue matched "${params.venue_name}", and a new one was NOT created (${venueMintRefusal}): ingest creates venues only in New England, and never from a bare town name. The event was stored without a venue for review.`,
        };
      }
      if (outsideNewEngland) {
        suggestWarnings.outside_new_england = `venue_state ${params.venue_state} is outside New England; the event is PENDING for review.`;
      }
      if (eventStatus !== "TENTATIVE") {
        suggestWarnings.status_note = `Created as ${eventStatus}, not TENTATIVE, because the ingest gates routed it to review (${gateResult.reasons.join(", ") || "no reason recorded"}). A PENDING row is NOT on the publication path until an admin reviews it.`;
      }

      if (venueGeocode && !venueGeocode.pinned) {
        suggestWarnings.venue_unpinned =
          `The venue this call created has no map pin (${venueGeocode.status}: ${venueGeocode.reason}), so on-site photos cannot match this event by GPS.` +
          (venueGeocode.candidate
            ? ` Google's candidate: "${venueGeocode.candidate}" — if correct, run venues_geocode with force: true.`
            : " Correct the venue address, or set latitude/longitude with update_venue.");
      }

      return {
        content: [
          jsonContent({
            created: true,
            event: { id: eventId, slug: finalSlug, name: params.name, status: eventStatus },
            venue:
              venueResult && venueGeocode ? { ...venueResult, geocode: venueGeocode } : venueResult,
            ...(vendorCitationsInserted.length > 0 && {
              citationsInserted: vendorCitationsInserted,
            }),
            ...(Object.keys(suggestWarnings).length > 0 && { warnings: suggestWarnings }),
          }),
        ],
      };
    }
  );
}
