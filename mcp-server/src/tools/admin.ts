import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { eq, and, inArray, isNull, sql, desc, asc } from "drizzle-orm";
import { mergeProductsJson, routeVendorCategoriesForWrite } from "@takemetothefair/vendor-linking";
import {
  events,
  eventVendors,
  vendors,
  venues,
  promoters,
  users,
  eventDays,
  eventInternalNotes,
  adminActions,
  eventDataCitations,
  eventDuplicateDismissals,
  containsCI,
  raiseEventReviewFlag,
  clearEventReviewFlag,
  unknownHoursCountSql,
  shouldRaiseHoursFlag,
} from "../schema.js";
import {
  formatDateRange,
  parseJsonArray,
  jsonContent,
  createSlug,
  appendSlugSegment,
  parseLocation,
  sanitizeProse,
  decodeHtmlEntities,
  coerceVenueNameAtIngest,
  VALID_TRANSITIONS,
  reportedNewValue,
  presentStoredValue,
} from "../helpers.js";
import {
  citationSupersedeScope,
  dayHoursUnknown,
  repointInboundEmailsToKeeper,
  rosterResearchTargetWhere,
  planSlugRename,
  SlugCollisionExhaustedError,
  type SlugRenamePlan,
} from "@takemetothefair/db-schema";
import { accessNotesProseReason } from "../access-notes-guard.js";
import {
  fetchImageWithFallback,
  findPromoterDuplicates,
  imageFetchHeaders,
  ownedInboundAttachmentKey,
  readInboundAttachmentAsResponse,
  checkImageUrl,
  internalKeyToSend,
} from "@takemetothefair/utils";
import {
  guardedFetch,
  isGuardedFetchError,
  type GuardedResponse,
} from "@takemetothefair/site-fetch";

/**
 * OPE-1112 — `logo_url` must point at an image, on every writer.
 *
 * The self-service form and the admin API enforce this through
 * `imageUrlSchema` in @takemetothefair/validation; these two MCP tools have
 * their own zod shapes, so they need their own reference to the SAME
 * predicate. Enforcing it on the form alone would just move the bad writes to
 * whichever surface was left unguarded — and `update_vendor` is exactly the
 * tool an agent reaches for.
 */
const logoUrlParam = z
  .string()
  .optional()
  .superRefine((v, ctx) => {
    const verdict = checkImageUrl(v);
    if (!verdict.ok) ctx.addIssue({ code: "custom", message: verdict.reason });
  });
import {
  EVENT_CATEGORIES,
  EXTRACTION_REJECT_FAMILIES,
  humanRejectSignature,
  invalidEventCategories,
  rejectReasonRequired,
} from "@takemetothefair/constants";
import { emitExtractionFault } from "../faults/extraction-emitter.js";
import {
  geocodeNewVenueViaMainApp,
  recordNewVenueGeocodeRefusal,
  type NewVenueGeocodeVerdict,
} from "../venues/geocode-new.js";
import { flagVenuePinIfFarFromTown } from "../venues/pin-sanity.js";
import { checkDuplicateViaMainApp } from "../duplicates/check-duplicate.js";
import {
  EVENT_STATUS_ENUM,
  VENDOR_STATUS_ENUM,
  PAYMENT_STATUS_ENUM,
  PARTICIPATION_TYPE_ENUM,
  computePublicDates,
  publicDatesFromDaysSet,
  recomputePublicDatesStmt,
  publicUrlFor,
  triggerIndexNow,
  PUBLIC_EVENT_STATUSES,
  PUBLIC_VENDOR_STATUSES,
  recomputeVendorCompleteness,
  recomputeEventCompleteness,
  logEnrichment,
} from "../helpers.js";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";
import { loadClassifications, gateUrlForField } from "../url-classification.js";
import {
  areDatesContiguous,
  evaluateGates,
  eventApprovalBlockReason,
  reviewerMarkerInCopy,
  reviewerMarkerWarning,
  mergedTombstoneBlockReason,
  normalizeEventDate,
  reclassifySourceOnEdit,
  assertIngestionMethod,
  INGESTION_METHODS,
  type IngestionMethod,
  nextGateFlags,
  freePlaceholderEmail,
  validateVenueLifecycle,
  checkFormerVenue,
  gateDatesConfirmed,
  organizerHostsFrom,
  changedScraperSyncedFields,
  shouldDisableScraperSync,
} from "@takemetothefair/utils";
import {
  eventOutboxStatements,
  venueOutboxStatements,
  eventDayOutboxStatements,
  enqueueSyndicationChange,
} from "../syndication/outbox.js";
import {
  PRIMARY_AUDIENCE,
  PUBLIC_ACCESS,
  computePromoterEnrichment,
  VENDOR_ROSTER_STATUS_VALUES,
  PERFORMER_ROSTER_STATUS_VALUES,
} from "@takemetothefair/constants";
import {
  ACTIVE_FROM_DESCRIPTION,
  ACTIVE_TO_DESCRIPTION,
  parseActiveWindow,
} from "./event-window.js";
import {
  PERFORMER_ROSTER_UNSET,
  countPerformersByEvent,
  hasPerformersWhere,
  performerRosterStatusWhere,
} from "./performer-selection.js";
import {
  attachEventToSeries,
  propagatePromoterToSeries,
  type SeriesPromoterPropagation,
} from "@takemetothefair/event-series";
import { registerCreateSeriesTool } from "./admin-create-series.js";
import { dollarsToCents } from "../helpers.js";
import { recordMutation } from "../audit/record-mutation.js";
import {
  buildFieldHistoryRows,
  fieldHistoryInserts,
} from "@takemetothefair/db-schema/field-history";
import { notifyApprovalIfNeeded } from "../approval-notification.js";
import { registerCreateOrLinkVendorTool } from "./admin-create-or-link-vendor.js";
import {
  petFriendlyWriteError,
  type PetFriendly,
  VENDOR_ELIGIBILITY_ORG_MAX,
  VENDOR_ELIGIBILITY_VALUES,
  withoutGooglePlacesPhoto,
} from "@takemetothefair/utils";
import {
  PET_FRIENDLY_EVIDENCE_PARAM,
  PET_FRIENDLY_PARAM,
  writeEventPetCitation,
  writeVenuePetCitation,
} from "./pet-friendly.js";
import {
  ACCESSIBILITY_NOTES_PARAM,
  PARKING_NOTES_PARAM,
  VISITOR_NOTE_EVIDENCE_PARAM,
  VISITOR_NOTE_FIELDS,
  visitorNoteParamError,
  writeEventVisitorNoteCitation,
} from "./visitor-notes.js";
import { registerEnrichmentReviewTools } from "./admin-enrichment-review.js";
import { registerPromoterEnrichmentReviewTools } from "./admin-promoter-enrichment-review.js";
import { registerPerformerEnrichmentReviewTools } from "./admin-performer-enrichment-review.js";
import { registerFlushPendingSearchPingsTool } from "./admin-flush-pending-search-pings.js";
import { registerResubmitIndexNowTool } from "./admin-resubmit-indexnow.js";
import { registerSitemapResubmitTool } from "./admin-sitemap-resubmit.js";
import { registerBingSitemapResubmitTool } from "./admin-bing-sitemap-resubmit.js";
import { registerReplyToInboundEmailTool } from "./reply-to-inbound-email.js";
import { registerGscMilestoneIngestTool } from "./admin-gsc-milestone-ingest.js";
import { registerPerformerTools } from "./admin-performers.js";
import { registerEventReviewFlagTools } from "./admin-review-flags.js";
import { registerPerformerDiscoveryTools } from "./admin-performer-discovery.js";
import { registerPerformerClaimTools } from "./performer-claim-approval.js";
import { registerPerformerHealthTool } from "./admin-performer-health.js";
import { registerRequestIndexingTool } from "./admin-request-indexing.js";
import { registerAdminClaimApprovalTool } from "./admin-claim-approval.js";
import { registerEventLifecycleTools } from "./admin-event-lifecycle.js";
import { registerFieldHistoryTools } from "./admin-field-history.js";
import { registerSeriesBackfillTools } from "./admin-series-backfill.js";
import { registerCreateOccurrenceTool } from "./admin-create-occurrence.js";
import { registerSeriesEditionModeTool } from "./admin-series-edition-mode.js";
import { registerEventApplicationTools } from "./admin-event-applications.js";
import { registerUpdateSeriesTool } from "./admin-update-series.js";
import { registerMergeSeriesTool } from "./admin-merge-series.js";
import { registerMoveEventToSeriesTool } from "./admin-move-event-series.js";
import { registerPromoterContactTools } from "./admin-promoter-contacts.js";
import { registerOrgDomainTools } from "./admin-org-domains.js";
import { registerOrganizerFeedTools } from "./admin-organizer-feeds.js";
import { registerPromoterImportTool } from "./admin-promoter-import.js";
import { registerFeedReviewTools } from "./admin-feed-review.js";
import { registerFeedQualityTools } from "./admin-feed-quality.js";
import { registerTestSubmissionTools } from "./admin-test-submissions.js";
import { registerFeedDiscoveryTools } from "./admin-feed-discovery.js";
import { registerFeedBacktestTools } from "./admin-feed-backtest.js";
import { registerRecommendationsTools } from "./admin-recommendations.js";
import { registerUploadImageBytesTool } from "./upload-image-bytes.js";
import { registerRequestImageUploadSlotTool } from "./request-image-upload-slot.js";
import { registerVenuesGeocodeTool } from "./venues-geocode.js";
import { registerVenuesGoogleAmenitiesBackfillTool } from "./venues-google-amenities-backfill.js";
import { registerEmailSenderTools } from "./admin-email-senders.js";
import { registerSalvageInboundEmailTool } from "./admin-salvage-inbound-email.js";
import { registerOgImageSweepTool } from "./admin-og-image-sweep.js";
import { registerCpiAutoFileTools } from "./admin-cpi-autofile.js";
import { registerCrossingRecordTools } from "./admin-crossing-record.js";
import { registerAgentHeartbeatTools } from "./admin-agent-heartbeat.js";
import { registerSiteHealthSweepTool } from "./admin-site-health-sweep.js";
import { registerPendingReplyTools } from "./admin-pending-replies.js";
import { registerSupportObligationTools } from "./admin-support-obligations.js";
import { registerExtractionFaultTools } from "./admin-extraction-faults.js";
import { registerFaultFamilyTools } from "./admin-fault-family.js";
import {
  VENUE_LIFECYCLE_PARAMS,
  applyVenueLifecycleUpdate,
  loadGuardVenue,
  writeVenueLifecycleCitations,
} from "../venues/lifecycle.js";
import { registerVenueHistoryTools } from "./admin-venue-history.js";
import { registerFindDuplicateVenuesTool } from "./admin-find-duplicate-venues.js";
import { registerIdeaTools } from "./admin-ideas.js";
import { registerEmailThreadTools } from "./admin-email-threads.js";
import { registerGscBackfillTools } from "./admin-gsc-backfill.js";
import { registerVendorDigestTools } from "./admin-vendor-digest.js";
import { registerSourceQualityTool } from "./admin-source-quality.js";
import { registerSourceReliabilityTool } from "./admin-source-reliability.js";
import { registerDiscrepancyTools } from "./admin-discrepancies.js";
import { registerDataHealthTool } from "./admin-data-health.js";
import { registerTentativeQueueTool } from "./admin-tentative-queue.js";
import { registerOperatorOutboundTools } from "./admin-operator-outbound.js";
// OPE-386 — read-only reader for ga4_liveness_log (OPE-381 had no MCP surface).
import { registerGa4LivenessTool } from "./admin-ga4-liveness.js";
import { registerLogVendorOutreachTool } from "./admin-log-vendor-outreach.js";
import { registerClaimCorroborateTool } from "./admin-claim-corroborate.js";
import { registerPhotoProposalTools } from "./admin-photo-proposals.js";
import { registerHeroProposalTools } from "./admin-hero-proposals.js";
import { eventDaysOutsideRange } from "../events/event-days-range.js";
import { registerExhibitorProposalTools } from "./admin-exhibitor-proposals.js";
import { registerGembaTools } from "./admin-gemba.js";
import { registerListSubscriptionTools } from "./admin-list-subscriptions.js";
import { registerCategoryCleanupTool } from "./admin-category-cleanup.js";
import { registerPropagateHoursTool } from "./admin-propagate-hours.js";
import {
  registerCitationTools,
  DENORM_FIELD_MAP as CITATION_DENORM_FIELD_MAP,
  SOURCE_TYPE_VALUES as CITATION_SOURCE_TYPE_VALUES,
} from "./admin-citations.js";
import { registerEventNameVariantTools } from "./admin-event-name-variants.js";
import { updateEventVendorCitationError } from "./vendor-field-citation.js";

/**
 * OPE-1110 — fields `update_event` records a citation for when one is passed.
 *
 * The denorm map's keys, plus fields that are tracked for PROVENANCE but must
 * not join the denorm map itself. `promoter_id` is the case: who runs an event
 * is structural data by K4's own standard ("the highest-stakes data on the site
 * MUST carry an auditable source URL"), but adding it to DENORM_FIELD_MAP would
 * also let `create_event_citation(update_event_column=true)` write an
 * unvalidated promoter id into an FK column. `update_event` validates the
 * promoter exists before writing, so tracking it HERE is safe.
 */
const CITATION_TRACKED_WITHOUT_DENORM: ReadonlySet<string> = new Set(["promoter_id"]);
function isCitationTracked(field: string): boolean {
  return field in CITATION_DENORM_FIELD_MAP || CITATION_TRACKED_WITHOUT_DENORM.has(field);
}

/** Written by update_event itself, not by the caller — never "ignored provenance". */
const CITATION_SYNTHETIC_FIELDS: ReadonlySet<string> = new Set(["gate_flags"]);
import {
  PROMOTER_OPERATING_STATUSES,
  validatePromoterSuccession,
} from "../promoters/succession.js";
import { mainAppFetchUrl } from "../main-app-fetch.js";
import { purgeEdgePages, purgeInputFor, type PagePurgeBinding } from "../edge-purge.js";

const PUBLIC_EVENT_SET = new Set<string>(PUBLIC_EVENT_STATUSES);
const PUBLIC_VENDOR_SET = new Set<string>(PUBLIC_VENDOR_STATUSES);

interface Env {
  MAIN_APP_URL: string;
  INTERNAL_API_KEY: string;
  /** OPE-1865 — the app's CachedPages entrypoint (service binding with
   *  `entrypoint = "CachedPages"`). Write tools call `purgePages` after a
   *  commit. Optional: absent in dev, and purge is fail-soft. */
  APP_PAGE_CACHE?: PagePurgeBinding;
  /** OPE-348 — the agent-silence drill runs the watchdog in-process, so it
   *  needs the D1 binding and the operator alert list. Optional because the
   *  tool refuses (rather than throws) when they are absent. */
  DB?: D1Database;
  ALERT_EMAIL_TECHNICAL?: string;
  /** EMAIL_JOBS queue producer for the approval-notification hook on
   *  PENDING/TENTATIVE → APPROVED transitions in update_event_status.
   *  Optional so dev / unconfigured environments degrade gracefully. */
  EMAIL_JOBS?: Queue<unknown>;
  /** SYN1 (2026-06-12) — syndication trigger producer; the update_* tools
   *  enqueue after a mirrored-field correction. Optional like EMAIL_JOBS. */
  SYNDICATION_CHANGES?: Queue<unknown>;
  /** I1 Trigger 1 (2026-06-13) — vendor-enrichment queue producer; the
   *  create_or_link_vendor post-create hook enqueues a fill-empty pass for a
   *  newly-created vendor. Optional like EMAIL_JOBS. */
  VENDOR_ENRICHMENT?: Queue<unknown>;
  /** I1 dry-run switch, passed through to the post-create hook so it mirrors
   *  the cron/queue path. "false" flips off the Phase-1 dry-run default. */
  ENRICHMENT_DRY_RUN?: string;
  /** OPE-163 — customer-facing reply send gate. reply_to_inbound_email refuses
   *  to send unless this equals "true". Shipped OFF (OPE-6). */
  EMAIL_REPLY_ENABLED?: string;
  /** OPE-409 — upload_event_image reads our own `inbound-attachments/` objects
   *  through this binding instead of over the public CDN edge (wrangler.toml
   *  binds it; optional here so an unbound environment refuses loudly). */
  VENDOR_ASSETS?: R2Bucket;
}

/**
 * OPE-1061 — the pet_friendly write gate for both MCP writers. Evidence with no
 * value is refused too: silently dropping it would read as "recorded".
 */
function petFriendlyParamError(
  value: PetFriendly | undefined,
  evidence: z.infer<typeof PET_FRIENDLY_EVIDENCE_PARAM>
): string | null {
  if (value === undefined) {
    return evidence
      ? "pet_friendly_evidence was given without pet_friendly — say which value it supports."
      : null;
  }
  return petFriendlyWriteError(value, evidence ?? null);
}

/**
 * OPE-1256 — "the organizer publishes no hours for this day" is a claim about a
 * source too: refuse it alongside any time, or without notes saying where.
 */
function hoursUnpublishedError(args: {
  hoursUnpublished: boolean;
  openTime: string | null;
  closeTime: string | null;
  internalNotes: string | null;
}): string | null {
  if (!args.hoursUnpublished) return null;
  if (args.openTime || args.closeTime) {
    return "hours_unpublished=true contradicts an open_time/close_time — clear them (pass null) when the organizer publishes no hours.";
  }
  if (!args.internalNotes?.trim()) {
    return "hours_unpublished=true needs internal_notes saying where you looked (the organizer page and what it says), so the finding can be checked later.";
  }
  return null;
}

/**
 * OPE-1069 — "the organizer publishes no closing time" is a claim about a
 * source, so it needs one: refuse it alongside a close time (a contradiction)
 * or without notes saying where the writer looked.
 */
function closeTimeUnpublishedError(args: {
  closeTimeUnpublished: boolean;
  closeTime: string | null;
  internalNotes: string | null;
}): string | null {
  if (!args.closeTimeUnpublished) return null;
  if (args.closeTime) {
    return "close_time_unpublished=true contradicts a close_time — omit close_time (or pass null) when the organizer publishes none.";
  }
  if (!args.internalNotes?.trim()) {
    return "close_time_unpublished=true needs internal_notes saying where you looked (the organizer page and what it says), so the finding can be checked later.";
  }
  return null;
}

/**
 * OPE-767 — the hours axis of `flagged_for_review`, both directions, as one
 * reason. Raises `missing_hours` while any day lacks hours; clears ONLY that
 * reason once none do (every other active reason keeps the flag up). Same rule
 * as the app side (`src/lib/events/hours-review-flag.ts`), from the same
 * shared `unknownHoursCountSql` / `shouldRaiseHoursFlag`.
 */
async function syncHoursReason(db: Db, eventId: string): Promise<"raised" | "cleared" | "none"> {
  const [counts] = await db
    .select({ daysChecked: sql<number>`count(*)`, unknownDays: unknownHoursCountSql() })
    .from(eventDays)
    .where(eq(eventDays.eventId, eventId));
  const observed = {
    daysChecked: Number(counts?.daysChecked ?? 0),
    unknownDays: Number(counts?.unknownDays ?? 0),
  };
  if (shouldRaiseHoursFlag(observed)) {
    await raiseEventReviewFlag(db, eventId, "missing_hours");
    return "raised";
  }
  if (observed.daysChecked > 0 && observed.unknownDays === 0) {
    await clearEventReviewFlag(db, eventId, "missing_hours", "hours-axis");
    return "cleared";
  }
  return "none";
}

export function registerAdminTools(server: McpServer, db: Db, auth: AuthContext, env?: Env) {
  // Defense-in-depth: guard even though registration is already gated in index.ts
  if (auth.role !== "ADMIN") return;

  // Combined dedup + create + link tool — separate file to keep this one
  // manageable.
  registerCreateOrLinkVendorTool(server, db, auth, env);

  // I1 (2026-06-13) — review surface for staged vendor-enrichment proposals:
  // list_enrichment_candidates + review_enrichment_candidate.
  registerEnrichmentReviewTools(server, db, auth, env);

  // OPE-36 — review surface for staged promoter pre-extraction proposals:
  // list_promoter_enrichment_candidates + review_promoter_enrichment_candidate.
  registerPromoterEnrichmentReviewTools(server, db, auth, env);

  // OPE-116 — review surface for staged performer pre-extraction proposals:
  // list_performer_enrichment_candidates + review_performer_enrichment_candidate.
  registerPerformerEnrichmentReviewTools(server, db, auth, env);

  // Outbox drainer for the defer_search_ping flag — fires one batched
  // IndexNow call instead of N inline pings after a bulk ingestion run.
  registerFlushPendingSearchPingsTool(server, db, auth, env);

  // K23 (2026-06-13) — re-submit arbitrary / recently-failed URLs to Bing
  // IndexNow in one batched call, riding on the REL4-fixed internal endpoint.
  registerResubmitIndexNowTool(server, db, auth, env);

  // Google Search Console sitemap resubmit. Pairs with the post-bulk-
  // ingest workflow — nudges Google to recrawl a sitemap ahead of its
  // default multi-day cadence.
  registerSitemapResubmitTool(server, db, auth, env);
  registerBingSitemapResubmitTool(server, db, auth, env);
  // OPE-163 — reply to an inbound email from the server (gated behind
  // EMAIL_REPLY_ENABLED; shipped OFF).
  registerReplyToInboundEmailTool(server, db, auth, {
    EMAIL_JOBS: env?.EMAIL_JOBS as { send: (msg: unknown) => Promise<void> } | undefined,
    EMAIL_REPLY_ENABLED: env?.EMAIL_REPLY_ENABLED,
    // OPE-1579 — this env is hand-picked, so a binding missing here is missing
    // from the tool even though the Worker has it.
    VENDOR_ASSETS: env?.VENDOR_ASSETS,
  });
  registerGscMilestoneIngestTool(server, auth, env);
  registerPerformerTools(server, db, auth);
  registerEventReviewFlagTools(server, db, auth);
  // OPE-116 (2/3) — discovery harvest (event_schema_org) + dedup sweep.
  registerPerformerDiscoveryTools(server, db, auth);
  // OPE-116 (3/3) — performer claim approval + enhanced-profile activation.
  registerPerformerClaimTools(server, db, auth);
  // OPE-124 — read-only performer appearance data-health checks.
  registerPerformerHealthTool(server, db, auth);

  // Google Indexing API per-URL recrawl notification. Use sparingly on
  // high-value pages stuck in "Discovered – not indexed" or fresh slug
  // renames; the API officially scopes to JobPosting / BroadcastEvent
  // but empirically accepts other URL types as recrawl signals.
  registerRequestIndexingTool(server, db, auth, env);

  // Manual claim approval — escape hatch for vendors whose
  // contact_email is null/empty and can't go through the standard
  // email-match or claim-confirmation flows. Admin verifies ownership
  // out-of-band, then runs this tool to set claimed=true + grant
  // VENDOR role.
  registerAdminClaimApprovalTool(server, db, auth);

  // Sender-quality + trust annotation for inbound email submissions
  // (drizzle/0075). Adds get_email_submitter_quality (read) and
  // set_email_sender_trust (write).
  registerEmailSenderTools(server, db, auth);

  // event_data_citations provenance tooling (drizzle/0064). Adds
  // create_event_citation, list_event_citations, update_event_citation,
  // delete_event_citation, bulk_create_event_citations.
  registerCitationTools(server, db, auth, env);
  // OPE-517 — name variants. Registered beside citations because a variant with
  // a source_url is the companion to a `name` citation from the same source.
  registerEventNameVariantTools(server, db, auth);

  // Event lifecycle transitions (drizzle/0067). Adds update_event_lifecycle
  // with transition validation, date-swap for RESCHEDULED/POSTPONED,
  // admin_actions audit logging, and IndexNow on visibility crossings.
  registerEventLifecycleTools(server, db, auth, env);
  // OPE-1651 — per-field edit history reader.
  registerFieldHistoryTools(server, db, auth);

  // EH3 P1 — backfill_event_series (dry-run proposal only; commit gated).
  registerSeriesBackfillTools(server, auth, env);

  // EH3 P3.1 — create_occurrence (new dated edition under a series).
  registerCreateOccurrenceTool(server, auth, env);

  // OPE-1562 — create_series: give a standalone event its series (dry-run default),
  // so create_occurrence above can stage a dates-TBD edition under it.
  registerCreateSeriesTool(server, db, auth); // OPE-1562

  // OPE-1327 — set_series_edition_mode (flag + edition keys, atomically; dry-run default).
  registerSeriesEditionModeTool(server, db, auth);
  // OPE-1541 — update_series (fields + slug with its history row, atomically; dry-run default).
  registerUpdateSeriesTool(server, db, auth);
  // OPE-1830 — merge_series (two series that are one fair; dry-run default).
  registerMergeSeriesTool(server, db, auth);
  // OPE-1941 — move_event_to_series (one edition into another series; dry-run default).
  registerMoveEventToSeriesTool(server, db, auth, env);

  // OPE-1512 — upsert_event_application (the first event_applications writer) +
  // list_open_vendor_calls (the vendor-digest feed). Admin only, audit-logged.
  registerEventApplicationTools(server, db, auth);

  // OPE-1330 — promoter contacts: list / upsert / set status (admin only, audit-logged).
  registerPromoterContactTools(server, db, auth);
  // OPE-1614 — an org's domain list: list / add / retire / review / discover / shared.
  registerOrgDomainTools(server, db, auth);

  // OPE-1613 — organizer feeds, field provenance and pins (admin only; dry-run defaults; sends nothing).
  registerOrganizerFeedTools(server, db, auth);

  // OPE-1618 — a promoter's emailed season spreadsheet, imported through the portal's own path.
  registerPromoterImportTool(server, auth, env);
  registerFeedReviewTools(server, auth, env);
  // OPE-1634 — weekly feed drop sample + analyst labels.
  registerFeedQualityTools(server, db, auth);
  registerTestSubmissionTools(server, db, auth);
  // OPE-1636 — recurring feed discovery: probe, monthly runs, filing.
  registerFeedDiscoveryTools(server, db, auth);
  registerFeedBacktestTools(server, db, auth);

  // Read-only recommendations feed — same data as /admin/analytics ▸
  // Recommendations. Adds get_recommendations, get_recommendation_rule.
  // Dispositions (snooze/dismiss) stay in the admin UI by design.
  registerRecommendationsTools(server, db, auth);

  // Direct base64 image upload (no source URL required). Adds
  // upload_image_bytes. Generic across event/vendor/venue. Phase 1 stores
  // bytes as-is; Phase 2 will add server-side optimization.
  registerUploadImageBytesTool(server, auth, env);

  // K17 (2026-06-07): one-shot upload-slot tool. Returns a URL the
  // model's local HTTP client can POST raw bytes to, sidestepping the
  // ~500KB ceiling on base64-in-tool-argument that upload_image_bytes
  // hits when the model balks at emitting long arg strings. Pairs with
  // /api/admin/upload-image-slot + /api/admin/upload-image-direct/[token]
  // on the main app; bytes flow Claude Desktop → main app directly,
  // never round-tripping through the MCP channel.
  registerRequestImageUploadSlotTool(server, auth, env);

  // OPE-207 — venues_geocode: proxies to /api/admin/venues/geocode-venues on the
  // main app (the Google Places client lives there; this Worker can't import it).
  registerVenuesGeocodeTool(server, auth, env);
  registerVenuesGoogleAmenitiesBackfillTool(server, auth, env);

  // Analyst F1 (2026-05-29): MCP wrappers for three highest-leverage
  // admin endpoints added in the 5/26 mega-shipment. Each one lets Claude
  // drive an operation that previously required a NextAuth-session
  // browser hop. Inputs follow the same parameter shapes the analyst's
  // backlog item asked for.
  registerSalvageInboundEmailTool(server, auth, env);
  registerOgImageSweepTool(server, auth, env);
  // OPE-259 — the missing consumer half of the OPE-76 auto-file rail.
  registerCpiAutoFileTools(server, auth, env);
  registerCrossingRecordTools(server, auth, env);
  registerAgentHeartbeatTools(server, auth, env);
  registerSiteHealthSweepTool(server, auth, env);
  registerFindDuplicateVenuesTool(server, auth, env);
  registerPendingReplyTools(server, db, auth);
  registerSupportObligationTools(server, db, auth);
  registerExtractionFaultTools(server, db, auth);
  registerFaultFamilyTools(server, db, auth);
  registerIdeaTools(server, db, auth);
  registerVenueHistoryTools(server, db, auth);
  registerEmailThreadTools(server, db, auth);
  registerGscBackfillTools(server, auth, env);
  registerVendorDigestTools(server, auth, env);
  registerSourceQualityTool(server, db, auth);
  // GW1c (2026-06-02): cross-link sibling to source-quality. Backed by
  // mcp-server/src/goodwill/scoring.ts which the GW1d resolve_discrepancy
  // tool fires to write source_reliability rows.
  registerSourceReliabilityTool(server, db, auth);

  // GW1d (2026-06-02): the goodwill-engine outreach queue's CRUD
  // surface. list_event_discrepancies + resolve_discrepancy +
  // create_discrepancy + rerank_outreach_queue.
  registerDiscrepancyTools(server, db, auth);

  // GW1e (2026-06-02): CPI report-card. Surfaces queue health +
  // reliability matrix + 28-day resolution metrics + 14-day snapshot
  // trend. Phase-2-only metrics stub as 'Awaiting Phase 2' per B8.
  registerDataHealthTool(server, db, auth);
  // OPE-611 — registered here rather than in index.ts because `registerAdminTools`
  // is the single funnel both registration paths go through (index.ts:332 OAuth,
  // index.ts:626 legacy `mmatf_`); adding it here cannot land in only one.
  registerTentativeQueueTool(server, db, auth);
  // OPE-596 — operator-initiated outbound. Registered through the same funnel
  // so it reaches BOTH registration paths (index.ts:332 OAuth, :626 legacy).
  registerOperatorOutboundTools(server, db, auth, env as never);
  registerGa4LivenessTool(server, db, auth);

  // Analyst J1 (2026-05-29 PM): outreach-attempt logging substrate for
  // /admin/vendor-claim-leaderboard. MCP-exposed so Cowork can log
  // attempts without going through the browser UI.
  registerLogVendorOutreachTool(server, db, auth);

  // OPE-237 — the declared-website corroboration pass. The classifier shipped
  // with PR #791 and had no caller; this is its trigger.
  registerClaimCorroborateTool(server, auth, env);

  // OPE-240 — read the staged booth-photo proposals. The PHOTO_AUTOWRITE_ENABLED
  // gate is meant to be judged on these, and they were unreadable outside /admin.
  registerPhotoProposalTools(server, db, auth, env);
  // OPE-227 — the photo flywheel's hero proposals: list + approve/reject.
  registerHeroProposalTools(server, db, auth, env);
  // OPE-1139 — staged self-announced exhibitors: list + approve/reject.
  registerExhibitorProposalTools(server, db, auth);
  // OPE-328 — gemba@ queue: agents post observations to the Linear anchor.
  registerGembaTools(server, db, auth);
  // OPE-1265 — promoter mailing-list subscription registry.
  registerListSubscriptionTools(server, db, auth);
  // OPE-1058 — the operator handle on the one-time category rewrite.
  registerCategoryCleanupTool(server, auth, env);
  // OPE-1078 — carry a sourced day's hours to a recurring market's siblings.
  registerPropagateHoursTool(server, db, auth);

  // ── list_all_events ────────────────────────────────────────────
  // Whitelist of event fields that can be filtered for NULL values
  const MISSING_FIELD_MAP: Record<string, any> = {
    venue_id: events.venueId,
    description: events.description,
    image_url: events.imageUrl,
    start_date: events.startDate,
    end_date: events.endDate,
    ticket_url: events.ticketUrl,
    source_url: events.sourceUrl,
    categories: events.categories,
    tags: events.tags,
    vendor_fee: events.vendorFeeMinCents,
    indoor_outdoor: events.indoorOutdoor,
    event_scale: events.eventScale,
    application_url: events.applicationUrl,
  };

  server.tool(
    "list_all_events",
    "Browse/search all events regardless of promoter ownership. Use missing_fields to find events with incomplete data (e.g. no venue, no image). Admin only.",
    {
      status: z.enum(EVENT_STATUS_ENUM).optional().describe("Filter by event status"),
      state: z
        .string()
        .optional()
        .describe("Filter by venue state (2-letter code, e.g. 'ME', 'VT')"),
      search: z.string().optional().describe("Search events by name (partial match)"),
      missing_fields: z
        .array(
          z.enum([
            "venue_id",
            "description",
            "image_url",
            "start_date",
            "end_date",
            "ticket_url",
            "source_url",
            "categories",
            "tags",
            "vendor_fee",
            "indoor_outdoor",
            "event_scale",
            "application_url",
          ])
        )
        .optional()
        .describe(
          "Filter for events where these fields are NULL/missing. E.g. ['venue_id','image_url'] returns events with no venue AND no image."
        ),
      vendor_roster_status: z
        // OPE-530 — was a hardcoded copy of four values, and it had gone stale.
        // `set_vendor_roster_status` writes from VENDOR_ROSTER_STATUS_VALUES,
        // so rows can hold NEEDS_RENDERED_FETCH (OPE-498) and
        // HAS_LINKS_UNVERIFIED (OPE-527) — but this filter could not select
        // either. 5 live NEEDS_RENDERED_FETCH rows were unreachable, which is
        // exactly the "capability gap stays countable" acceptance OPE-498 was
        // filed for. Reading the canonical list means it cannot drift again.
        .array(z.enum(VENDOR_ROSTER_STATUS_VALUES))
        .optional()
        .describe(
          "OPE-13 rails: filter by vendor-roster research state (multi-valued OR). E.g. ['NEEDS_RESEARCH'] lists the un-researched drain queue; ['PARTIAL'] locates a crashed run's resume point. Each row returns vendor_roster_status / _checked_at / _source_url / _offset + vendor_count so the roster drain can select targets in ONE call instead of pre-checking events one at a time."
        ),
      performer_roster_status: z
        // OPE-960 — the performer twin of vendor_roster_status (OPE-264), over
        // the OPE-123 columns. UNSET selects NULL: most events have never had
        // a lineup verdict written, and OPE-547 is the record of what happens
        // when that third population is silently unselectable.
        .array(z.enum([...PERFORMER_ROSTER_STATUS_VALUES, PERFORMER_ROSTER_UNSET]))
        .optional()
        .describe(
          "OPE-960: filter by performer-lineup research state (multi-valued OR). 'UNSET' selects events with NO status written yet (the majority). E.g. ['NEEDS_RESEARCH','UNSET'] is the full un-researched worklist. Each row returns performer_roster_status / _checked_at / _source_url + performer_count. Same research-target default as vendor_roster_status (see include_non_research_targets)."
        ),
      has_performers: z
        .boolean()
        .optional()
        .describe(
          "OPE-960: true = only events with at least one event_performers row (any status); false = only events with none. With active_from/active_to this is the nightly re-verification set in one call."
        ),
      active_from: z.string().optional().describe(ACTIVE_FROM_DESCRIPTION),
      active_to: z.string().optional().describe(ACTIVE_TO_DESCRIPTION),
      include_non_research_targets: z
        .boolean()
        .optional()
        .describe(
          "OPE-528: by default a vendor_roster_status or performer_roster_status filter returns only rows a drain could close — APPROVED, not a merge tombstone, and not a recurring farmers market (they publish no exhibitor roster and the recurrence re-mints one row per week). Set true to see the excluded rows; they are excluded from the worklist, not hidden."
        ),
      sort: z
        .enum(["end_date_desc", "end_date_asc", "start_date_desc", "start_date_asc"])
        .optional()
        .describe(
          "Sort order. Default is insertion order. 'end_date_desc' surfaces most-recently-ended events first (the roster drain's 'most-recently-ended unresearched' priority)."
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Max results to return (default 20)"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Number of results to skip for pagination (default 0)"),
    },
    async (params) => {
      const conditions = [];
      if (params.status) {
        conditions.push(eq(events.status, params.status));
      }
      if (params.search) {
        conditions.push(containsCI(events.name, params.search));
      }
      if (params.state) {
        conditions.push(sql`upper(${venues.state}) = upper(${params.state})`);
      }
      if (params.missing_fields) {
        for (const field of params.missing_fields) {
          const column = MISSING_FIELD_MAP[field];
          if (column) {
            conditions.push(isNull(column));
          }
        }
      }
      const window = parseActiveWindow(params);
      if (!window.ok) {
        return {
          content: [jsonContent({ error: "invalid_window", message: window.message })],
          isError: true,
        };
      }
      conditions.push(...window.conditions);
      if (params.has_performers !== undefined) {
        conditions.push(
          params.has_performers ? hasPerformersWhere() : sql`NOT ${hasPerformersWhere()}`
        );
      }
      const performerRoster = params.performer_roster_status ?? [];
      if (performerRoster.length > 0) {
        conditions.push(performerRosterStatusWhere(performerRoster));
      }
      const rosterFilterActive =
        (params.vendor_roster_status?.length ?? 0) > 0 || performerRoster.length > 0;
      if (rosterFilterActive && !params.include_non_research_targets) {
        // OPE-528 — see below; applied once whichever roster filter asked.
        conditions.push(rosterResearchTargetWhere());
      }
      if (params.vendor_roster_status && params.vendor_roster_status.length > 0) {
        // Index-backed by idx_events_vendor_roster_status (partial, IS NOT NULL).
        conditions.push(inArray(events.vendorRosterStatus, params.vendor_roster_status));
        // OPE-528 — restrict to rows a drain could actually close.
        //
        // The drain calls this with sort:'end_date_desc', so the un-closeable
        // rows were not merely inflating a total — they were the FIRST thing
        // the pass read. Roughly half of the 40 most-recently-ended were
        // single-week farmers-market occurrences, which do not publish
        // exhibitor rosters and which the recurrence re-mints every week.
        //
        // Shares ONE definition with the main app's get_roster_coverage
        // totals, which is the point: the two counts differed by exactly 3
        // (merge tombstones, dropped by coverage and not here) with no rule
        // stated anywhere. (Pushed above, shared with performer_roster_status.)
      }

      // Default is insertion order (unchanged behaviour); an explicit sort lets the
      // roster drain ask for "most-recently-ended unresearched" in one call.
      const ORDER_BY = {
        end_date_desc: desc(events.endDate),
        end_date_asc: asc(events.endDate),
        start_date_desc: desc(events.startDate),
        start_date_asc: asc(events.startDate),
      } as const;
      const orderByClause = params.sort ? ORDER_BY[params.sort] : undefined;

      const limit = params.limit ?? 20;
      const offset = params.offset ?? 0;

      const query = db
        .select({
          id: events.id,
          name: events.name,
          slug: events.slug,
          startDate: events.startDate,
          endDate: events.endDate,
          status: events.status,
          featured: events.featured,
          categories: events.categories,
          imageUrl: events.imageUrl,
          venueId: events.venueId,
          venueName: venues.name,
          venueCity: venues.city,
          venueState: venues.state,
          promoterId: events.promoterId,
          promoterName: promoters.companyName,
          vendorRosterStatus: events.vendorRosterStatus,
          vendorRosterCheckedAt: events.vendorRosterCheckedAt,
          vendorRosterSourceUrl: events.vendorRosterSourceUrl,
          vendorRosterOffset: events.vendorRosterOffset,
          performerRosterStatus: events.performerRosterStatus,
          performerRosterCheckedAt: events.performerRosterCheckedAt,
          performerRosterSourceUrl: events.performerRosterSourceUrl,
        })
        .from(events)
        .leftJoin(venues, eq(events.venueId, venues.id))
        .leftJoin(promoters, eq(events.promoterId, promoters.id));

      const where = conditions.length > 0 ? and(...conditions) : undefined;
      const filtered = where ? query.where(where) : query;
      const sorted = orderByClause ? filtered.orderBy(orderByClause) : filtered;
      const eventRows = await sorted.limit(limit).offset(offset);

      // OPE-960 scope 3 — the same joins and WHERE, counted, so a sweep can
      // prove it saw every row instead of inferring it from a short page.
      const countQuery = db
        .select({ n: sql<number>`count(*)` })
        .from(events)
        .leftJoin(venues, eq(events.venueId, venues.id));
      const [{ n: totalMatching }] = await (where ? countQuery.where(where) : countQuery);

      // Batch-fetch vendor counts per event
      const eventIds = eventRows.map((e) => e.id);
      const vendorCounts: Record<string, { total: number; applied: number; confirmed: number }> =
        {};

      const performerCounts = await countPerformersByEvent(db, eventIds);

      if (eventIds.length > 0) {
        const allApps = await db
          .select({
            eventId: eventVendors.eventId,
            status: eventVendors.status,
          })
          .from(eventVendors)
          .where(inArray(eventVendors.eventId, eventIds));

        for (const app of allApps) {
          if (!vendorCounts[app.eventId]) {
            vendorCounts[app.eventId] = { total: 0, applied: 0, confirmed: 0 };
          }
          vendorCounts[app.eventId].total++;
          if (app.status === "APPLIED") vendorCounts[app.eventId].applied++;
          if (app.status === "CONFIRMED" || app.status === "APPROVED")
            vendorCounts[app.eventId].confirmed++;
        }
      }

      const output = eventRows.map((e) => ({
        id: e.id,
        name: e.name,
        slug: e.slug,
        dates: formatDateRange(e.startDate, e.endDate),
        status: e.status,
        featured: e.featured,
        venue_id: e.venueId || null,
        location: [e.venueName, e.venueCity, e.venueState].filter(Boolean).join(", ") || "TBD",
        image_url: e.imageUrl || null,
        promoter_id: e.promoterId,
        promoter: e.promoterName || "Unknown",
        categories: parseJsonArray(e.categories),
        vendors: vendorCounts[e.id] || { total: 0, applied: 0, confirmed: 0 },
        // OPE-13/OPE-264 vendor-roster rails: surface the research state so the
        // weekly drain can select targets by status without pre-checking each
        // event via get_event_details. vendor_count = total linked applications
        // (populated-but-NEEDS_RESEARCH rows are exactly the ones re-selected
        // forever until they're stamped).
        vendor_count: vendorCounts[e.id]?.total ?? 0,
        vendor_roster_status: e.vendorRosterStatus ?? null,
        vendor_roster_checked_at: e.vendorRosterCheckedAt
          ? e.vendorRosterCheckedAt.toISOString()
          : null,
        vendor_roster_source_url: e.vendorRosterSourceUrl ?? null,
        vendor_roster_offset: e.vendorRosterOffset ?? null,
        // OPE-960 — performer twin of the four fields above.
        performer_count: performerCounts.get(e.id) ?? 0,
        performer_roster_status: e.performerRosterStatus ?? null,
        performer_roster_checked_at: e.performerRosterCheckedAt
          ? e.performerRosterCheckedAt.toISOString()
          : null,
        performer_roster_source_url: e.performerRosterSourceUrl ?? null,
      }));

      return {
        content: [
          jsonContent({
            count: output.length,
            offset,
            total_matching: Number(totalMatching),
            has_more: offset + output.length < Number(totalMatching),
            events: output,
          }),
        ],
      };
    }
  );

  // ── update_event_status ────────────────────────────────────────
  server.tool(
    "update_event_status",
    "Approve, reject, or change any event's status. Pass `reason` and `evidence_url` to record why, and on what evidence; both are stored with the change and returned by get_event_lifecycle_history. Admin only.",
    {
      event_id: z.string().describe("Event ID"),
      status: z.enum(EVENT_STATUS_ENUM).describe("New event status"),
      // OPE-1592 — .max() before .transform(), per the free-text rule in CLAUDE.md.
      reason: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .transform(decodeHtmlEntities)
        .optional()
        .describe(
          "OPE-1592 — why this status is changing, in a sentence (max 500 chars). Stored with the change. Separate from reject_reason, which is a fault family for extractor-created rows."
        ),
      evidence_url: z
        .string()
        .url()
        .max(2048)
        .optional()
        .describe("OPE-1592 — the page this decision rests on. Stored with the change."),
      defer_search_ping: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "REL4: defaults TRUE — the IndexNow ping is queued to pending_search_pings and drained in one batched call by the hourly cron, not fired inline. Pass false only when this single write needs immediate indexing."
        ),
      rejected_as_duplicate_of: z
        .string()
        .optional()
        .describe(
          "OPE-450 — when rejecting BECAUSE this row duplicates another, the keeper's event id. Records the adjudication as a fact instead of leaving it inferrable only from the matcher's guess. Omit and it is filled from `possible_duplicate_of` automatically when that is set, so the common case needs nothing extra. Ignored unless status is REJECTED."
        ),
      reject_reason: z
        .enum(EXTRACTION_REJECT_FAMILIES)
        .optional()
        .describe(
          "OPE-463 — WHY this extractor-created row is being rejected, as a cpi.config family_id. REQUIRED when rejecting a row whose ingestion_method demands it (today: email_submission); ignored otherwise. Measured 2026-09-06: lifecycle_reason was NULL on all 36 REJECTED email_submission events, so every one of those human adjudications — the highest-quality label this system receives about what the extractor got wrong — was discarded. Typed as family_id rather than free text so CPI Tier-0 classify resolves with no mapping layer."
        ),
    },
    async (params) => {
      const eventRows = await db
        .select({
          id: events.id,
          name: events.name,
          slug: events.slug,
          status: events.status,
          venueId: events.venueId,
          isStatewide: events.isStatewide,
          stateCode: events.stateCode,
          // OPE-423: needed by the tombstone gate below. This tool is the
          // path that actually resurrected a merged event in production.
          mergedInto: events.mergedInto,
          // OPE-450: the matcher's guess, used as the default adjudication
          // target when an operator rejects without naming one.
          possibleDuplicateOf: events.possibleDuplicateOf,
          // OPE-463: decides whether a reject reason is required.
          ingestionMethod: events.ingestionMethod,
          // OPE-1114 — read to warn when public copy still carries a reviewer note.
          description: events.description,
        })
        .from(events)
        .where(eq(events.id, params.event_id))
        .limit(1);

      if (eventRows.length === 0) {
        return {
          content: [{ type: "text", text: "Event not found." }],
          isError: true,
        };
      }

      const event = eventRows[0];
      const previousStatus = event.status;

      if (previousStatus === params.status) {
        return {
          content: [{ type: "text", text: `Event is already ${params.status}.` }],
          isError: true,
        };
      }

      // OPE-423 — refuse to resurrect a merged tombstone. On 2026-06-25 this
      // exact tool took a row that had been cleanly merged 24 days earlier and
      // set it REJECTED → APPROVED, putting a duplicate of its own keeper back
      // into the index for seven weeks. Checked BEFORE the approval gate below
      // because it applies to every target status, not just APPROVED.
      const tombstoneReason = mergedTombstoneBlockReason(event, { nextStatus: params.status });
      if (tombstoneReason) {
        return { content: [{ type: "text", text: tombstoneReason }], isError: true };
      }

      // OPE-463 — a reject on a machine-created row is a verdict on the
      // extractor, and we have been throwing every one of them away.
      //
      // Measured 2026-09-06: `lifecycle_reason` NULL on all 36 REJECTED
      // `email_submission` events. Those are 36 expert judgements about what
      // the extractor got wrong, discarded — and the classifier that produced
      // the rows has never been revised against any of them.
      //
      // ⚠️ Scoped to ingestion methods where a machine wrote the row. A human
      // rejecting a hand-entered admin event is not labelling an extractor;
      // demanding a family there would collect noise and train the requirement
      // into a nuisance.
      if (params.status === "REJECTED" && rejectReasonRequired(event.ingestionMethod)) {
        if (!params.reject_reason) {
          return {
            content: [
              {
                type: "text",
                text:
                  `This event was created by the ${event.ingestionMethod} extractor, so rejecting it ` +
                  `requires \`reject_reason\` — the fault family that explains WHY.\n\n` +
                  `Valid values: ${EXTRACTION_REJECT_FAMILIES.join(", ")}\n\n` +
                  `Your verdict is the highest-quality signal we get about what the extractor got ` +
                  `wrong; without it the reject is indistinguishable from any other and the ` +
                  `extractor never learns. (OPE-463)`,
              },
            ],
            isError: true,
          };
        }
      }

      // OPE-244 #3 — same ingest gate as the admin approve route: don't let a
      // venue-less non-statewide event reach APPROVED (it would have no
      // derivable Event.location). Only blocks the transition INTO APPROVED.
      if (params.status === "APPROVED") {
        const blockReason = eventApprovalBlockReason(event);
        if (blockReason) {
          return { content: [{ type: "text", text: blockReason }], isError: true };
        }
      }

      // OPE-450 — record WHY, not just what. A rejection that is really "this
      // duplicates K" is the one case a future submission of the same candidate
      // must be able to consult, and until now it was unrecoverable:
      // admin_actions stores only previous/new status.
      //
      // Defaulted from possible_duplicate_of so the common path costs the
      // operator nothing — but only ever on a REJECTED transition, because the
      // column means "a human ruled this a duplicate", and no other transition
      // carries that meaning.
      //
      // OPE-1117 — except when a human has already ruled THAT pair "not a
      // duplicate". Defaulting from a dismissed flag would turn an unrelated
      // rejection into a duplicate adjudication against an event it does not
      // duplicate, which OPE-450's pre-create check then trusts. An explicit
      // `rejected_as_duplicate_of` is still honoured: that is a new ruling.
      let flagDismissed = false;
      if (
        params.status === "REJECTED" &&
        !params.rejected_as_duplicate_of &&
        event.possibleDuplicateOf
      ) {
        const hit = await db
          .select({ id: eventDuplicateDismissals.id })
          .from(eventDuplicateDismissals)
          .where(
            and(
              eq(eventDuplicateDismissals.eventId, event.id),
              eq(eventDuplicateDismissals.candidateId, event.possibleDuplicateOf)
            )
          )
          .limit(1);
        flagDismissed = hit.length > 0;
      }
      const rejectedAsDuplicateOf =
        params.status === "REJECTED"
          ? (params.rejected_as_duplicate_of ??
            (flagDismissed ? null : event.possibleDuplicateOf) ??
            null)
          : null;

      await db
        .update(events)
        .set({
          status: params.status,
          updatedAt: new Date(),
          // Only written on a REJECTED transition; leaving it untouched
          // otherwise preserves the record if the row is later re-rejected.
          ...(params.status === "REJECTED" ? { rejectedAsDuplicateOf } : {}),
          // OPE-463 — persist the operator's verdict on the row itself, so the
          // label survives independently of the fault ledger. Until now this
          // column was NULL on all 36 REJECTED email-submission events.
          ...(params.status === "REJECTED" && params.reject_reason
            ? { lifecycleReason: params.reject_reason }
            : {}),
        })
        .where(eq(events.id, event.id));

      // OPE-463 emitter 3 — the human verdict becomes a CPI candidate.
      //
      // Keyed on the FAMILY, not the event: "the extractor over-splits" is one
      // fault seen N times, not N faults. Keying on the event id would leave
      // `count` permanently at 1 and the recurrence threshold could never be
      // met. Emit-only — nothing here writes an `ope_id` or calls the filing
      // rail (scope 5: a lane with a 50% hard-fail rate wired to auto-file
      // would flood the tracker on its first night).
      if (params.status === "REJECTED" && params.reject_reason) {
        const source = event.ingestionMethod ?? "unknown";
        await emitExtractionFault(db, {
          signature: humanRejectSignature(params.reject_reason, source),
          source,
          familyId: params.reject_reason,
          detail: `${event.slug} rejected by operator`,
        });
      }

      // OPE-1592 — one object for the audit row and the response, so what the
      // caller sees echoed is what was stored. Keys are absent when not passed,
      // which keeps a call without them identical to before.
      const statusChangeProvenance = {
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
        ...(params.evidence_url !== undefined ? { evidence_url: params.evidence_url } : {}),
      };

      // Audit log — material status transitions need to land in admin_actions
      // so the Analytics activity feed and any downstream auditing can see
      // them. Pattern mirrors set_enhanced_profile in this file.
      await db.insert(adminActions).values({
        action: "event.status_change",
        actorUserId: auth.userId,
        targetType: "event",
        targetId: event.id,
        payloadJson: JSON.stringify({
          previous_status: previousStatus,
          new_status: params.status,
          slug: event.slug,
          // OPE-450 — so get_event_lifecycle_history can show the keeper a row
          // was rejected against without a second query.
          ...(rejectedAsDuplicateOf ? { rejected_as_duplicate_of: rejectedAsDuplicateOf } : {}),
          ...statusChangeProvenance,
        }),
        createdAt: new Date(),
      });

      // OPE-1352 — the inbound email that produced this row now names the
      // keeper, not the rejected duplicate. Shared with the app's flag-queue
      // reject and mergeEvents; it writes its own admin_actions row per inbound.
      const inboundRepoint = rejectedAsDuplicateOf
        ? await repointInboundEmailsToKeeper(db, {
            loserId: event.id,
            keeperId: rejectedAsDuplicateOf,
            reason: "rejected_as_duplicate_of",
            actorUserId: auth.userId,
          })
        : null;

      // OPE-1865 — a status change on a page that was or is now public changes
      // the page (or removes it) and every listing it appears on.
      if (env && (PUBLIC_EVENT_SET.has(previousStatus) || PUBLIC_EVENT_SET.has(params.status))) {
        await purgeEdgePages(env, purgeInputFor("event", [event.slug]), "update_event_status");
      }

      // IndexNow: distinguish first-publish from the TENTATIVE→APPROVED
      // upgrade — both transitions matter to the analytics tab. A bare
      // public-bucket guard misses TENTATIVE→APPROVED because both are public.
      if (env) {
        const wasPublic = PUBLIC_EVENT_SET.has(previousStatus);
        const isPublic = PUBLIC_EVENT_SET.has(params.status);
        let source: string | null = null;
        if (!wasPublic && isPublic) {
          source = "event-create";
        } else if (previousStatus === "TENTATIVE" && params.status === "APPROVED") {
          source = "event-approve";
        }
        if (source) {
          await triggerIndexNow(publicUrlFor("events", event.slug), env, source, {
            defer: params.defer_search_ping ?? true,
            db,
            entity: { type: "event", id: event.id, slug: event.slug, action: "status_change" },
          });
        }
      }

      // Approval-notification hook — fires on non-APPROVED → APPROVED
      // transitions for submitter-attributed events. Helper gates on
      // suggester_email present + approval_notified_at NULL, so admin-
      // created events (no submitter) and re-approvals are correctly
      // skipped. Non-blocking on failure: log + continue rather than
      // failing the admin tool call.
      if (previousStatus !== "APPROVED" && params.status === "APPROVED") {
        try {
          const result = await notifyApprovalIfNeeded(
            db,
            { EMAIL_JOBS: env?.EMAIL_JOBS },
            event.id
          );
          if (result.outcome.startsWith("error:")) {
            console.warn(
              `[MCP/update_event_status] approval notify ${result.outcome} for ${event.id}`
            );
          }
        } catch (notifyError) {
          console.error(
            `[MCP/update_event_status] approval notify failed for ${event.id}:`,
            notifyError
          );
        }
      }

      const approvalMarker =
        params.status === "APPROVED" ? reviewerMarkerInCopy(event.description) : null;

      return {
        content: [
          jsonContent({
            updated: true,
            event: { id: event.id, name: event.name, previousStatus, newStatus: params.status },
            ...statusChangeProvenance,
            ...(inboundRepoint && inboundRepoint.repointed.length > 0
              ? {
                  inbound_emails_repointed: {
                    to_event_id: inboundRepoint.keeperId,
                    inbound_email_ids: inboundRepoint.repointed,
                  },
                }
              : {}),
            // OPE-1114 — approved with a reviewer note still in the public copy.
            ...(approvalMarker
              ? {
                  warnings: { reviewer_note_in_description: reviewerMarkerWarning(approvalMarker) },
                }
              : {}),
          }),
        ],
      };
    }
  );

  // ── update_event ───────────────────────────────────────────────
  server.tool(
    "update_event",
    "Update event fields (name, description, dates, venue, ticket info, source info, image, etc.). Does NOT change status — use update_event_status for that. Admin only.",
    {
      event_id: z.string().describe("Event ID"),
      name: z
        .string()
        .transform(sanitizeProse)
        .optional()
        .describe("Event name (also regenerates slug unless `slug` is explicitly set)"),
      slug: z
        .string()
        .optional()
        .describe(
          "Custom slug. When provided, takes priority over the name-derived slug. The old slug is captured in event_slug_history for 301-redirect. Mirrors update_vendor.slug."
        ),
      description: z.string().transform(sanitizeProse).optional().describe("Event description"),
      start_date: z
        .string()
        .optional()
        .describe(
          "Start date. Prefer a bare YYYY-MM-DD: it is stored at noon UTC, the house convention. A full timestamp with a real clock time is kept as that instant; a local midnight (…T00:00:00-04:00) is anchored to noon UTC of that date."
        ),
      end_date: z.string().optional().describe("End date as ISO 8601 string"),
      dates_confirmed: z.boolean().optional().describe("Whether dates are confirmed"),
      venue_id: z.string().optional().describe("Venue ID (FK to venues table)"),
      promoter_id: z.string().optional().describe("Promoter ID (FK to promoters table)"),
      categories: z
        .array(z.string())
        .optional()
        .describe("Category list, e.g. ['Craft Fair','Market']"),
      tags: z.array(z.string()).optional().describe("Tag list, e.g. ['family-friendly','outdoor']"),
      ticket_url: z.string().optional().describe("URL to buy tickets"),
      ticket_price_min: z
        .number()
        .nullable()
        .optional()
        .describe(
          "Minimum ticket price in dollars. Pass null to clear it back to unknown, e.g. to strip an unverified $0 (OPE-1622)."
        ),
      ticket_price_max: z
        .number()
        .nullable()
        .optional()
        .describe("Maximum ticket price in dollars. Pass null to clear it (OPE-1622)."),
      image_url: z.string().optional().describe("Event image URL"),
      // IMG1 §1b Phase 1 (2026-06-08) — per-image focal point. Range
      // [0, 1] matching Cloudflare's gravity=XxY (0,0 = top-left).
      // Default (0.5, 0.5) = center. Card thumbnails crop around this
      // point. Use to rescue posters where center-crop chops the title.
      // Mirrors the admin-UI FocalPointPicker; same Zod validation.
      image_focal_x: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe(
          "Horizontal focal point for card crops, 0–1 (0=left, 0.5=center, 1=right). Default 0.5."
        ),
      image_focal_y: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe(
          "Vertical focal point for card crops, 0–1 (0=top, 0.5=center, 1=bottom). Default 0.5."
        ),
      featured: z.boolean().optional().describe("Whether the event is featured"),
      commercial_vendors_allowed: z
        .boolean()
        .nullable()
        .optional()
        .describe(
          "Whether commercial vendors are allowed. Pass null to clear it back to unknown (OPE-1606)."
        ),
      vendor_fee_min: z
        .number()
        .optional()
        .describe(
          "Minimum vendor/booth fee (dollars). Requires `citation` with the source's wording in citation.notes (OPE-1673)."
        ),
      vendor_fee_max: z
        .number()
        .optional()
        .describe(
          "Maximum vendor/booth fee (dollars). Requires `citation` with the source's wording in citation.notes (OPE-1673)."
        ),
      vendor_fee_notes: z.string().optional().describe("Details about vendor/booth fees"),
      schedule_text: z
        .string()
        .max(500)
        .transform(decodeHtmlEntities)
        .optional()
        .describe(
          "OPE-1893 — the event's recurring schedule in the organizer's own words (e.g. 'Sundays June 14 – September 27, 10am–2pm'). Shown on the event page beside the hours. Copy it as stated; never resolve it into dates."
        ),
      indoor_outdoor: z
        .enum(["INDOOR", "OUTDOOR", "MIXED"])
        .optional()
        .describe("Indoor/outdoor designation"),
      pet_friendly: PET_FRIENDLY_PARAM,
      pet_friendly_evidence: PET_FRIENDLY_EVIDENCE_PARAM,
      // OPE-1564 — who may be a VENDOR (not who may attend, not whether
      // commercial sellers are admitted). Cite it via `citation` like the fees.
      vendor_eligibility: z
        .enum(VENDOR_ELIGIBILITY_VALUES)
        .optional()
        .describe(
          "OPE-1564: who may be a vendor. OPEN = no restriction recorded (default; renders nothing). MEMBERS_ONLY = sellers must belong to an org (set vendor_eligibility_org). JURIED = sellers selected by jury. INVITATION_ONLY = invited sellers only. Separate from commercial_vendors_allowed and primary_audience. Pass `citation` with the organizer's page that says it."
        ),
      vendor_eligibility_org: z
        .string()
        .min(1)
        .max(VENDOR_ELIGIBILITY_ORG_MAX)
        .transform(decodeHtmlEntities)
        .nullable()
        .optional()
        .describe(
          `OPE-1564: the organization a MEMBERS_ONLY vendor must belong to, as it should read in "To be a vendor, you must be a member of <org>." (≤${VENDOR_ELIGIBILITY_ORG_MAX} chars). null clears it.`
        ),
      parking_notes: PARKING_NOTES_PARAM,
      parking_notes_evidence: VISITOR_NOTE_EVIDENCE_PARAM,
      accessibility_notes: ACCESSIBILITY_NOTES_PARAM,
      accessibility_notes_evidence: VISITOR_NOTE_EVIDENCE_PARAM,
      estimated_attendance: z.number().int().optional().describe("Expected attendance count"),
      event_scale: z
        .enum(["SMALL", "MEDIUM", "LARGE", "MAJOR"])
        .optional()
        .describe("Event scale category"),
      application_deadline: z
        .string()
        .optional()
        .describe(
          "Vendor application deadline (ISO 8601). Requires `citation` with the source's wording in citation.notes (OPE-1673)."
        ),
      application_url: z.string().optional().describe("URL for vendor applications"),
      application_instructions: z.string().optional().describe("How to apply as a vendor"),
      walk_ins_allowed: z.boolean().optional().describe("Whether walk-in vendors are accepted"),
      // TAX1 Phase 1 (2026-06-02) — audience / access taxonomy. These
      // are attributes, NOT structural tracked fields, so they do
      // NOT participate in the citation denorm map at
      // admin-citations.ts. Per A4 of the spec.
      primary_audience: z
        .enum(PRIMARY_AUDIENCE)
        .optional()
        .describe(
          "Who the event is ORIENTED toward. PUBLIC = general public; TRADE = industry / B2B; MEMBERS = association / club. Orthogonal to public_access."
        ),
      public_access: z
        .enum(PUBLIC_ACCESS)
        .optional()
        .describe(
          "Can a non-member of the public attend at all? OPEN = yes (may still require ticket); CLOSED = no. A TRADE+OPEN event means the public can pay in."
        ),
      access_notes: z
        .string()
        .max(1000)
        .transform(sanitizeProse)
        .optional()
        .describe(
          "PUBLIC visitor copy, rendered verbatim on the event page for EVERY event (OPE-1151): admission by category, accessibility, who may attend (e.g. 'Seniors 62+ $10; first floor is fully accessible'). Do NOT put sweep findings, venue checks, source citations or ticket refs here — use internal_notes. Prose-shaped values are refused."
        ),
      internal_notes: z
        .string()
        .max(4000)
        .optional()
        .describe(
          "OPE-1151 — PRIVATE operator/analyst notes for this event (sweep findings, venue checks, 'verify …', source citations). Never rendered. REPLACES the stored note; read the current one from get_event_details_admin and append to it yourself. Empty string clears it."
        ),
      registration_required: z
        .boolean()
        .optional()
        .describe(
          "True when advance registration is required to attend. Separate axis from audience/access."
        ),
      source_url: z.string().optional().describe("Original source URL"),
      source_id: z.string().optional().describe("ID in the source system"),
      source_name: z
        .string()
        .optional()
        .describe(
          "Name of the source we cite (e.g. 'facebook', 'eventbrite'). Editing it (or source_url) refreshes source_domain but NEVER changes ingestion_method — how the row was collected is written once, at creation (OPE-1642). To reclassify deliberately, pass ingestion_method."
        ),
      ingestion_method: z
        .enum(INGESTION_METHODS as unknown as [IngestionMethod, ...IngestionMethod[]])
        .optional()
        .describe(
          "Deliberate reclassification of HOW the row was collected (OPE-1642). Never inferred from source_name/source_url on an edit. Reported in previousValues/newValues like any field."
        ),
      recurrence_rule: z.string().optional().describe("iCal RRULE recurrence string"),
      discontinuous_dates: z
        .boolean()
        .optional()
        .describe("Whether the event has non-consecutive dates"),
      sync_enabled: z.boolean().optional().describe("Whether automated sync is enabled"),
      venue_name: z
        .string()
        .transform(sanitizeProse)
        .optional()
        .describe("Update linked venue's name (convenience shortcut)"),
      venue_address: z.string().optional().describe("Update linked venue's street address"),
      venue_city: z.string().optional().describe("Update linked venue's city"),
      venue_state: z.string().optional().describe("Update linked venue's state (2-letter code)"),
      venue_zip: z.string().optional().describe("Update linked venue's ZIP code"),
      is_statewide: z
        .boolean()
        .optional()
        .describe(
          "Mark event as statewide (no single venue, e.g. Maine Maple Sunday). When true, also set state_code; venue_id is typically cleared in a separate call."
        ),
      state_code: z
        .string()
        .length(2)
        .optional()
        .describe(
          "2-letter state code (uppercased automatically). Required pairing for statewide events; also valid for venue-anchored events as a denormalized convenience."
        ),
      defer_search_ping: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "REL4 (2026-06-13): defaults TRUE — the IndexNow ping is queued to the pending_search_pings outbox and drained in one batched call by flush_pending_search_pings or the hourly cron, rather than fired inline. Repeated single-URL event-update pings (e.g. an operator editing many events in a session) tripped Bing's per-host rate limit into a 429 storm; batching is now baked into the path. Pass false only when a single edit needs immediate indexing."
        ),
      acknowledge_possible_duplicates: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Set to true to suppress the venue+date duplicate-detection warning. Use only after manually verifying that the events flagged in a prior call's `warnings.possible_duplicates` array are NOT actually the same event. Default false: the call returns a warning (not an error) listing potential duplicates so the caller can review."
        ),
      // Optional provenance for tracked fields. When supplied AND any of
      // estimated_attendance / vendor_fee_min / vendor_fee_max /
      // ticket_price_min / ticket_price_max / application_deadline is being
      // changed in this call, a citation row is inserted for each tracked
      // field touched (auto-superseding the prior active row for the same
      // (event, field, year) tuple). Omitting `citation` keeps existing
      // behavior — column writes proceed with no provenance row recorded.
      citation: z
        .object({
          source_url: z.string().url(),
          source_type: z.enum(CITATION_SOURCE_TYPE_VALUES),
          source_name: z.string().max(200).transform(sanitizeProse).optional(),
          year: z.number().int().min(1900).max(2100).optional(),
          confidence: z.number().min(0).max(1).optional(),
          notes: z.string().max(1000).transform(sanitizeProse).optional(),
        })
        .optional()
        .describe(
          "REQUIRED (with the source's wording in notes) whenever vendor_fee_min, vendor_fee_max or application_deadline is set — the call is refused otherwise (OPE-1673). Provenance for tracked-field changes (estimated_attendance, vendor_fee_min/max, ticket_price_min/max, application_deadline, vendor_eligibility, vendor_eligibility_org, start_date, end_date, venue_id, name, promoter_id). A changed field that gets NO citation row is named in warnings.citation_ignored_for (OPE-1110) — never report such a field as cited. When set, one citation row is inserted per tracked field touched. K4 (2026-05-31) extended this to the structural fields (dates/venue/name) — the highest-stakes data on the site MUST carry an auditable source URL."
        ),
    },
    async (params) => {
      // OPE-1058 — an explicit edit REJECTS an off-list category, it does not
      // drop one.
      //
      // `suggest_event` drops and warns because a public submission is worth
      // having with a bad label. This tool is the opposite case: a caller named
      // these values on purpose, and silently discarding them is how the same
      // value ended up invalid at one writer and stored at the other. The
      // Alexander Hamfest was created here with "Amateur Radio Convention"
      // two minutes after suggest_event refused it.
      const badCategories = invalidEventCategories(params.categories);
      if (badCategories.length > 0) {
        return {
          content: [
            jsonContent({
              error: "invalid_categories",
              invalid: badCategories,
              allowed: EVENT_CATEGORIES,
              hint: "Pick from `allowed`. suggest_event drops unknown values with a warning; this tool refuses them so a deliberate edit is never silently discarded.",
            }),
          ],
          isError: true,
        };
      }

      // OPE-1061 — refuse a pet_friendly value without its evidence BEFORE any
      // row is written, so a refusal leaves nothing half-applied.
      const petRefusal = petFriendlyParamError(params.pet_friendly, params.pet_friendly_evidence);
      if (petRefusal) {
        return {
          content: [jsonContent({ error: "pet_friendly_evidence_required", message: petRefusal })],
          isError: true,
        };
      }

      // OPE-1673 — a vendor fee or application deadline needs its source and
      // the source's wording in this same call. Refused before any write.
      const vendorCitationRefusal = updateEventVendorCitationError(
        params as Record<string, unknown>,
        params.citation
      );
      if (vendorCitationRefusal) {
        return {
          content: [
            jsonContent({
              error: "vendor_field_citation_required",
              message: vendorCitationRefusal,
            }),
          ],
          isError: true,
        };
      }

      // OPE-1481 — the same rule for the organizer's parking / accessibility
      // notes: no verbatim citation, no value. Refused before any write.
      for (const field of VISITOR_NOTE_FIELDS) {
        const refusal = visitorNoteParamError(
          field,
          params[field],
          params[`${field}_evidence` as const]
        );
        if (refusal) {
          return {
            content: [jsonContent({ error: `${field}_evidence_required`, message: refusal })],
            isError: true,
          };
        }
      }

      // OPE-1151 — access_notes now renders publicly on every event. Refuse
      // the shapes analyst prose took in it BEFORE any row is written.
      const accessNotesProse = accessNotesProseReason(params.access_notes);
      if (accessNotesProse) {
        return {
          content: [
            jsonContent({
              error: "access_notes_looks_internal",
              message: `access_notes is published verbatim on the event page, and this value looks like ${accessNotesProse}. Put it in internal_notes (private), and keep access_notes to what a visitor needs.`,
            }),
          ],
          isError: true,
        };
      }

      // Load URL domain classifications once so the ticket_url / application_url
      // transforms below can gate against known-aggregator domains.
      // See mcp-server/src/url-classification.ts.
      const urlClassifications = await loadClassifications(db);

      // Field mapping: snake_case param → camelCase Drizzle column + optional transform
      const fieldMap: Array<{
        param: string;
        column: string;
        transform?: (v: any) => unknown;
      }> = [
        { param: "description", column: "description" },
        { param: "venue_id", column: "venueId" },
        { param: "promoter_id", column: "promoterId" },
        { param: "dates_confirmed", column: "datesConfirmed" },
        {
          param: "ticket_url",
          column: "ticketUrl",
          transform: (v: string) => gateUrlForField(v, "ticket", urlClassifications),
        },
        // MCP accepts dollar input; storage is integer cents (post-0044).
        { param: "ticket_price_min", column: "ticketPriceMinCents", transform: dollarsToCents },
        { param: "ticket_price_max", column: "ticketPriceMaxCents", transform: dollarsToCents },
        { param: "image_url", column: "imageUrl" },
        // IMG1 §1b Phase 1 — clamp defense-in-depth (Zod also clamps).
        {
          param: "image_focal_x",
          column: "imageFocalX",
          transform: (v: number) => Math.max(0, Math.min(1, v)),
        },
        {
          param: "image_focal_y",
          column: "imageFocalY",
          transform: (v: number) => Math.max(0, Math.min(1, v)),
        },
        { param: "featured", column: "featured" },
        { param: "commercial_vendors_allowed", column: "commercialVendorsAllowed" },
        { param: "vendor_fee_min", column: "vendorFeeMinCents", transform: dollarsToCents },
        { param: "vendor_fee_max", column: "vendorFeeMaxCents", transform: dollarsToCents },
        { param: "vendor_fee_notes", column: "vendorFeeNotes" },
        { param: "schedule_text", column: "scheduleText" },
        { param: "indoor_outdoor", column: "indoorOutdoor" },
        // OPE-1564 — cited through the generic `citation` arg (DENORM_FIELD_MAP).
        { param: "vendor_eligibility", column: "vendorEligibility" },
        { param: "vendor_eligibility_org", column: "vendorEligibilityOrg" },
        // OPE-1061 — evidence is checked above and cited below.
        { param: "pet_friendly", column: "petFriendly" },
        // OPE-1481 — evidence is checked above and cited below.
        { param: "parking_notes", column: "parkingNotes" },
        { param: "accessibility_notes", column: "accessibilityNotes" },
        { param: "estimated_attendance", column: "estimatedAttendance" },
        { param: "event_scale", column: "eventScale" },
        {
          param: "application_deadline",
          column: "applicationDeadline",
          // OPE-505 — was a bare `new Date(v)`, the same midnight-UTC anchor
          // bug this ticket found in the citation tool. A deadline of
          // "2026-09-12" stored at 00:00:00Z reads as Sept 11 to every US
          // visitor, which for a deadline is the difference between open and
          // closed. Found while fixing the citation path; same class, one line.
          transform: (v: string) => normalizeEventDate(v) ?? undefined,
        },
        {
          param: "application_url",
          column: "applicationUrl",
          transform: (v: string) => gateUrlForField(v, "application", urlClassifications),
        },
        { param: "application_instructions", column: "applicationInstructions" },
        { param: "walk_ins_allowed", column: "walkInsAllowed" },
        // TAX1 Phase 1 (2026-06-02) — audience / access taxonomy.
        // String/bool only; no transform needed. NOT a tracked
        // citation field (per A4 these are attributes, not the
        // structural dates/venue/name/numerics).
        { param: "primary_audience", column: "primaryAudience" },
        { param: "public_access", column: "publicAccess" },
        { param: "access_notes", column: "accessNotes" },
        { param: "registration_required", column: "registrationRequired" },
        { param: "source_url", column: "sourceUrl" },
        { param: "source_id", column: "sourceId" },
        { param: "source_name", column: "sourceName" },
        { param: "ingestion_method", column: "ingestionMethod" },
        { param: "recurrence_rule", column: "recurrenceRule" },
        { param: "discontinuous_dates", column: "discontinuousDates" },
        { param: "sync_enabled", column: "syncEnabled" },
        // Statewide modeling — migration 0033 introduced these columns. Allows
        // events with no single venue (Maine Maple Sunday, Open Lighthouse
        // Day) to surface on /events/<state> via state_code.
        { param: "is_statewide", column: "isStatewide" },
        {
          param: "state_code",
          column: "stateCode",
          transform: (v: unknown) => (typeof v === "string" ? v.toUpperCase() : v),
        },
        {
          param: "categories",
          column: "categories",
          transform: (v: string[]) => JSON.stringify(v),
        },
        {
          param: "tags",
          column: "tags",
          transform: (v: string[]) => JSON.stringify(v),
        },
        {
          // A3 (Dev backlog 2026-06-05): route through normalizeEventDate so
          // a bare YYYY-MM-DD lands at noon UTC (canonical anchor), not the
          // midnight-UTC `new Date()` default that ships as previous-day-EDT.
          param: "start_date",
          column: "startDate",
          transform: (v: string) => normalizeEventDate(v) ?? undefined,
        },
        {
          param: "end_date",
          column: "endDate",
          transform: (v: string) => normalizeEventDate(v) ?? undefined,
        },
      ];

      const updates: Record<string, unknown> = {};
      const requestedFields: string[] = [];

      for (const { param, column, transform } of fieldMap) {
        const value = (params as Record<string, unknown>)[param];
        if (value !== undefined) {
          const transformed = transform ? transform(value) : value;
          if (transformed !== undefined) {
            updates[column] = transformed;
            requestedFields.push(param);
          }
        }
      }

      // Handle name separately (triggers slug regeneration unless slug is
      // explicitly provided below)
      if (params.name !== undefined) {
        updates.name = params.name;
        requestedFields.push("name");
      }
      // Track explicit slug as a requested field so previousValues / audit
      // logging captures it (the actual slug write happens in the slug-resolve
      // block below, which mirrors update_vendor).
      if (params.slug !== undefined) {
        requestedFields.push("slug");
      }

      // Collect inline venue fields
      const venueFieldMap: Array<{
        param: string;
        column: string;
        transform?: (v: any) => unknown;
      }> = [
        { param: "venue_name", column: "name" },
        { param: "venue_address", column: "address" },
        { param: "venue_city", column: "city" },
        { param: "venue_state", column: "state", transform: (v: string) => v.toUpperCase() },
        { param: "venue_zip", column: "zip" },
      ];
      const venueUpdates: Record<string, unknown> = {};
      const venueRequestedFields: string[] = [];
      for (const { param, column, transform } of venueFieldMap) {
        const value = (params as Record<string, unknown>)[param];
        if (value !== undefined) {
          venueUpdates[column] = transform ? transform(value) : value;
          venueRequestedFields.push(param);
        }
      }

      if (
        requestedFields.length === 0 &&
        venueRequestedFields.length === 0 &&
        params.internal_notes === undefined
      ) {
        return {
          content: [
            {
              type: "text",
              text: "No fields provided to update. Supply at least one optional field.",
            },
          ],
          isError: true,
        };
      }

      // Validate date ordering if both are being set
      if (updates.startDate && updates.endDate) {
        if ((updates.startDate as Date) > (updates.endDate as Date)) {
          return {
            content: [{ type: "text", text: "start_date must be before or equal to end_date." }],
            isError: true,
          };
        }
      }

      // Validate state_code shape when explicitly set. The length(2) Zod
      // check catches malformed input; this catches "12" / "ZZ" etc. that
      // pass length but aren't real US state codes.
      if (typeof updates.stateCode === "string" && !/^[A-Z]{2}$/.test(updates.stateCode)) {
        return {
          content: [
            {
              type: "text",
              text: `Invalid state_code "${updates.stateCode}". Use a 2-letter US state code (e.g. "ME", "NH").`,
            },
          ],
          isError: true,
        };
      }

      // Validate venue FK exists if provided
      if (params.venue_id) {
        const venueRows = await db
          .select({ id: venues.id })
          .from(venues)
          .where(eq(venues.id, params.venue_id))
          .limit(1);
        if (venueRows.length === 0) {
          return {
            content: [{ type: "text", text: `Venue not found: ${params.venue_id}` }],
            isError: true,
          };
        }
      }

      // Validate promoter FK exists if provided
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
      }

      // Fetch current event
      const eventRows = await db
        .select()
        .from(events)
        .where(eq(events.id, params.event_id))
        .limit(1);

      if (eventRows.length === 0) {
        return {
          content: [{ type: "text", text: "Event not found." }],
          isError: true,
        };
      }

      const event = eventRows[0];

      // OPE-1180 — the row after this update may not sit at a FORMER venue past
      // its closure (the drizzle/0333 trigger enforces it too; this makes the
      // refusal readable). Inside the closure's uncertainty window: flag.
      let formerVenueWarning: string | undefined;
      let raiseFormerVenueFlag = false;
      if (
        updates.venueId !== undefined ||
        updates.startDate !== undefined ||
        updates.endDate !== undefined
      ) {
        const nextVenueId =
          updates.venueId !== undefined ? (updates.venueId as string | null) : event.venueId;
        const nextStart =
          updates.startDate !== undefined ? (updates.startDate as Date | null) : event.startDate;
        const nextEnd =
          updates.endDate !== undefined ? (updates.endDate as Date | null) : event.endDate;
        const verdict = checkFormerVenue(
          await loadGuardVenue(db, nextVenueId),
          nextEnd ?? nextStart
        );
        if (verdict.kind === "refuse") {
          return {
            content: [
              jsonContent({ error: "former_venue_after_closure", message: verdict.message }),
            ],
            isError: true,
          };
        }
        if (verdict.kind === "flag") {
          raiseFormerVenueFlag = true;
          formerVenueWarning = verdict.reason;
        }
      }

      // OPE-1200 — `dates_confirmed = true` needs a qualifying start_date
      // citation (active, not a community submission, not an aggregator), or a
      // `citation` in this same call that will actually land on start_date —
      // which only happens when start_date is itself being written. Otherwise
      // write false and say so: a confirmed flag with no source is how four
      // public listings sent visitors to the wrong day or state on 2026-09-28.
      let datesConfirmedWarning: string | undefined;
      if (updates.datesConfirmed === true) {
        const existingCitations = await db
          .select({
            fieldName: eventDataCitations.fieldName,
            state: eventDataCitations.state,
            sourceType: eventDataCitations.sourceType,
            sourceUrl: eventDataCitations.sourceUrl,
          })
          .from(eventDataCitations)
          .where(
            and(
              eq(eventDataCitations.eventId, params.event_id),
              eq(eventDataCitations.fieldName, "start_date"),
              eq(eventDataCitations.state, "active")
            )
          );
        // OPE-1231 — the event's own promoter's site counts as the organizer.
        const promoterSite = await db
          .select({ website: promoters.website })
          .from(events)
          .innerJoin(promoters, eq(promoters.id, events.promoterId))
          .where(eq(events.id, params.event_id))
          .limit(1);
        const gate = gateDatesConfirmed({
          requested: true,
          organizerHosts: organizerHostsFrom(promoterSite.map((p) => p.website)),
          citations: existingCitations,
          callSource:
            params.citation && updates.startDate !== undefined
              ? { sourceType: params.citation.source_type, sourceUrl: params.citation.source_url }
              : null,
        });
        updates.datesConfirmed = gate.value;
        datesConfirmedWarning = gate.warning;
      }

      // OPE-423 — a merged tombstone keeps its parked `…-merged-<id8>` slug so
      // the original URL stays free for the keeper's 301. Renaming it takes
      // that URL back and silently un-does the merge; that is the second half
      // of what happened on 2026-06-25 (status_change re-approved, then this
      // tool renamed the slug back one call later). Editing other fields on a
      // tombstone stays allowed — it is an audit record, and correcting a fact
      // on it never makes it public.
      // Mirrors the tri-case slug resolution below, so a name edit that lands
      // on the SAME slug is not blocked — only a write that would actually
      // move the URL is.
      // OPE-1390 — a name-derived slug follows a name CHANGE only; re-sending
      // the current name must not walk a suffixed slug (`…-1` → `…-2`).
      const prospectiveSlug =
        params.slug !== undefined
          ? createSlug(params.slug)
          : params.name !== undefined && params.name !== event.name
            ? createSlug(params.name)
            : null;
      const tombstoneReason = mergedTombstoneBlockReason(event, {
        slugChange: prospectiveSlug !== null && prospectiveSlug !== event.slug,
      });
      if (tombstoneReason) {
        return { content: [{ type: "text", text: tombstoneReason }], isError: true };
      }

      // Statewide requires a state code. If the caller flips is_statewide=true
      // without supplying state_code AND the existing row has no state_code,
      // refuse — surfacing the event on /events/<state> requires the code.
      if (
        updates.isStatewide === true &&
        updates.stateCode === undefined &&
        !(event as { stateCode?: string | null }).stateCode
      ) {
        return {
          content: [
            {
              type: "text",
              text: "state_code is required when is_statewide=true (this event has no existing state_code). Pass state_code in the same call.",
            },
          ],
          isError: true,
        };
      }

      // Resolve final slug. Tri-case mirror of update_vendor:
      //   - explicit `slug` param wins; auto-regen from name is suppressed
      //   - name alone (and actually changed) → derive from name
      //   - neither → no slug change
      // OPE-1390 (DUP3) — the shared resolver (OPE-1373) replaces this tool's
      // own collision loop, and its event_slug_history INSERT now commits in
      // the SAME batch as the events UPDATE below. It used to be a separate
      // insert after the update, inside a try/catch that only logged — so a
      // failed insert left a renamed event whose old URL 404'd.
      let slugRename: SlugRenamePlan | null = null;
      try {
        slugRename = await planSlugRename(db, "event", {
          entityId: event.id,
          currentSlug: event.slug,
          seed: prospectiveSlug,
          changedBy: auth.userId,
        });
      } catch (err) {
        if (!(err instanceof SlugCollisionExhaustedError)) throw err;
        return {
          content: [{ type: "text", text: "Too many slug collisions. Try a more unique slug." }],
          isError: true,
        };
      }
      if (slugRename) updates.slug = slugRename.nextSlug;

      // Always set updatedAt
      updates.updatedAt = new Date();

      // ── Venue+date duplicate detection (K2 rewire, 2026-06-04) ──────
      // Was: inline venue+date-overlap query at the same venueId only
      // (analyst 2026-05-22 P7c). Now: delegates to the shared
      // `findDuplicate` 4-stage match via the main-app's
      // /api/suggest-event/check-duplicate route. Catches the same
      // additional cases the suggest_event rewire does: exact source_url,
      // city+state+date (covers slug-divergence cohort), similar name
      // + date. Still warning-only — `acknowledge_possible_duplicates`
      // suppresses the warning, never blocks.
      let possibleDuplicatesWarning: Array<{
        id: string;
        name: string;
        slug: string;
        dates: string;
        status: string;
        match_type?: string;
      }> | null = null;
      const mergedVenueId =
        params.venue_id !== undefined
          ? params.venue_id
          : ((event as { venueId?: string | null }).venueId ?? null);
      if (
        params.venue_id !== undefined &&
        params.start_date !== undefined &&
        mergedVenueId &&
        updates.startDate instanceof Date &&
        !params.acknowledge_possible_duplicates
      ) {
        // K2 rewire: look up the venue row so we can pass venueName +
        // venueCity + venueState into findDuplicate. The helper needs
        // these for the venue_date + city_state_date stages — without
        // them it would fall back to source_url-only matching.
        const newStartDate = updates.startDate as Date;
        const [venueRow] = await db
          .select({
            name: venues.name,
            city: venues.city,
            state: venues.state,
          })
          .from(venues)
          .where(eq(venues.id, mergedVenueId))
          .limit(1);

        const dupe = await checkDuplicateViaMainApp(env ?? {}, {
          sourceUrl: (params.source_url as string | undefined) ?? null,
          name: params.name ?? null,
          startDate: newStartDate.toISOString().slice(0, 10),
          venueName: venueRow?.name ?? null,
          venueCity: venueRow?.city ?? null,
          venueState: venueRow?.state ?? null,
        });

        // Self-filter: findDuplicate doesn't know the calling event's
        // id. If the match IS the event we're updating, suppress the
        // warning — matching yourself isn't a duplicate.
        if (dupe.isDuplicate && dupe.existingEvent.id !== event.id) {
          possibleDuplicatesWarning = [
            {
              id: dupe.existingEvent.id,
              name: dupe.existingEvent.name,
              slug: dupe.existingEvent.slug,
              dates: formatDateRange(dupe.existingEvent.startDate, null),
              status: dupe.existingEvent.status,
              match_type: dupe.matchType,
            },
          ];
        }
      }

      // ── Pre-ingest gate re-evaluation (analyst 2026-05-22 P2) ──────
      // Before this hook, gates fired only on INSERT — an update_event call
      // that introduced a "Call for Vendors" name, a start_date ==
      // application_deadline collision, etc. would silently skip the same
      // gates the suggest_event ingest path runs. Now: if any gate-relevant
      // field changes, evaluate against the post-merge view, persist any
      // firing reasons into events.gate_flags, and surface the warning in
      // the response. Independent of the P7c venue+date dedup above — both
      // can fire on the same call and surface side-by-side under warnings.
      //
      // This tool does NOT change status (see tool description), so unlike
      // the main-app PATCH there's no APPROVED → PENDING downgrade to make
      // here. Admins reviewing flagged rows still use update_event_status
      // for the transition.
      const gateRelevantChanging =
        params.name !== undefined ||
        params.description !== undefined ||
        params.start_date !== undefined ||
        params.end_date !== undefined ||
        params.application_deadline !== undefined ||
        params.event_scale !== undefined ||
        params.source_url !== undefined ||
        params.source_name !== undefined ||
        params.discontinuous_dates !== undefined;

      // OPE-435 — an already-flagged row re-evaluates on EVERY edit.
      //
      // The payload gate above is right for raising a flag and wrong for
      // clearing one: repairs routinely arrive through a field the gate does
      // not list. Reproduced live — three writes fixed a schedule through
      // `event_days`, passed no date field, and `end_date_in_past` survived on
      // an event ending November 2026 across two updates and an approve.
      //
      // The same rule is in the main app's PATCH handler
      // (`src/app/api/admin/events/[id]/route.ts`). Both paths write this
      // column and both had the defect; fixing one would have left the other
      // producing exactly the stale flags this ticket is about.
      const evRowFlags = (event as Record<string, unknown>).gateFlags;
      const alreadyFlagged = typeof evRowFlags === "string" && evRowFlags.length > 0;

      let gateFlagsWarning: string[] | null = null;
      if (gateRelevantChanging || alreadyFlagged) {
        const evRow = event as Record<string, unknown>;
        const mergedStartDate =
          updates.startDate !== undefined
            ? (updates.startDate as Date | null)
            : ((evRow.startDate as Date | null | undefined) ?? null);
        const mergedEndDate =
          updates.endDate !== undefined
            ? (updates.endDate as Date | null)
            : ((evRow.endDate as Date | null | undefined) ?? null);
        const mergedApplicationDeadline =
          updates.applicationDeadline !== undefined
            ? (updates.applicationDeadline as Date | null)
            : ((evRow.applicationDeadline as Date | null | undefined) ?? null);
        const mergedDescription =
          params.description !== undefined
            ? params.description
            : ((evRow.description as string | null | undefined) ?? null);
        const mergedEventScale =
          params.event_scale !== undefined
            ? params.event_scale
            : ((evRow.eventScale as string | null | undefined) ?? null);
        const mergedSourceUrl =
          params.source_url !== undefined
            ? params.source_url
            : ((evRow.sourceUrl as string | null | undefined) ?? null);
        const mergedSourceName =
          params.source_name !== undefined
            ? params.source_name
            : ((evRow.sourceName as string | null | undefined) ?? null);
        // Recurring-series signals for duration-too-long-for-scale exemption
        // (analyst 2026-05-26): biweekly markets and season-spanning events
        // legitimately have long start→end spans. Either signal suffices.
        const mergedDiscontinuous =
          params.discontinuous_dates !== undefined
            ? params.discontinuous_dates
            : ((evRow.discontinuousDates as boolean | null | undefined) ?? null);
        const [{ count: eventDaysCount } = { count: 0 }] = await db
          .select({ count: sql<number>`COUNT(*)` })
          .from(eventDays)
          .where(eq(eventDays.eventId, event.id));

        // OPE-491 §3 — RECLASSIFY on write, not only on insert.
        //
        // `source_domain` and `ingestion_method` are derived columns computed
        // once at insert and never refreshed, so editing `source_url` or
        // `source_name` left them describing the OLD source. Verified in prod:
        // at least 4 rows carry a `source_domain` that is not the host of their
        // own `source_url` (`Artisan's Alliance` → domain
        // ctcraftfairconnection.com, url ctcraftshows.com).
        //
        // Reuses the merged values the gate block already computed, so the
        // classification and the gate verdict always describe the same source.
        //
        // ⚠️ `source_id` is deliberately NOT recomputed here (OPE-821). It is an
        // external-system identity, not a derived field: re-scrape and dedup
        // keys have to survive the source changing its address. Of 994 rows
        // with a URL-shaped `source_id`, 70 disagree with their own
        // `source_domain`, and those inspected are organizer domain migrations
        // (`nehomeshow.com` -> `newenglandhomeshows.com`) where the old value
        // is the correct answer to "where did we first find this?".
        if (params.source_url !== undefined || params.source_name !== undefined) {
          // OPE-491 rework — the domain refreshes; HOW the row was collected is
          // kept unless the edit states a new collection label, or the old
          // value was itself domain-derived (see reclassifySourceOnEdit).
          // OPE-1642 — write-once: a valid stored method is kept whatever the new
          // label says; only a blank one is filled. An explicit
          // `ingestion_method` param (a fieldMap entry) is the reclassify path.
          const reclassified = reclassifySourceOnEdit({
            currentMethod: evRow.ingestionMethod as string | null | undefined,
            sourceName: mergedSourceName,
            sourceUrl: mergedSourceUrl,
          });
          updates.sourceDomain = reclassified.sourceDomain;
          if (params.ingestion_method === undefined && !reclassified.preservedMethod) {
            updates.ingestionMethod = assertIngestionMethod(
              reclassified.ingestionMethod,
              "update_event"
            );
          }
        }

        const gateResult = evaluateGates({
          name: params.name ?? (evRow.name as string | null | undefined) ?? null,
          sourceUrl: mergedSourceUrl,
          sourceName: mergedSourceName,
          startDate: mergedStartDate,
          endDate: mergedEndDate,
          applicationDeadline: mergedApplicationDeadline,
          description: mergedDescription,
          eventScale: mergedEventScale,
          discontinuousDates: mergedDiscontinuous,
          eventDaysCount: eventDaysCount ?? 0,
        });

        // OPE-435 — one shared decision with the main app's PATCH handler, so
        // the two write paths cannot drift. See `nextGateFlags`.
        const flagDecision = nextGateFlags({
          currentFlags: typeof evRowFlags === "string" ? evRowFlags : null,
          route: gateResult.route,
          reasons: gateResult.reasons,
        });
        gateFlagsWarning = flagDecision.warning;
        if (flagDecision.write) {
          updates.gateFlags = flagDecision.value;
          // Make sure the gate-flags column write actually happens even if
          // no other field is in `requestedFields` — the existing write
          // block only fires when requestedFields.length > 0. Add a synthetic
          // marker so the gate-only path still writes. This now matters for
          // CLEARING too: a repair that touches nothing else must still be
          // able to erase a stale flag.
          if (!requestedFields.includes("gate_flags")) {
            requestedFields.push("gate_flags");
          }
        }
      }

      // Capture previous values for confirmation
      const previousValues: Record<string, unknown> = {};
      for (const field of requestedFields) {
        if (field === "name") {
          previousValues.name = event.name;
          previousValues.slug = event.slug;
          continue;
        }
        if (field === "slug") {
          previousValues.slug = event.slug;
          continue;
        }
        const mapping = fieldMap.find((f) => f.param === field);
        if (mapping) {
          previousValues[field] = presentStoredValue(
            mapping.column,
            (event as Record<string, unknown>)[mapping.column]
          );
        }
      }

      // OPE-534 — name the fields this call is about to OVERWRITE.
      //
      // `previousValues` already carried the evidence, and it is what caught
      // the 2026-08-24 loss — but only because one agent happened to read the
      // echo. A value buried in a response nobody inspects is not a signal, and
      // per OPE-505 field-level writes leave no audit trail at all, so this
      // echo is the ONLY record that a real value was replaced.
      //
      // So the destructive subset is lifted into `warnings`, where the caller
      // already looks (gate_flags, possible_duplicates). Only non-null →
      // different-value counts: filling a blank is not an overwrite, and
      // warning on a no-op rewrite would train the reader to ignore it.
      const overwroteNonNull = Object.entries(previousValues)
        .filter(([field, prior]) => {
          if (prior === null || prior === undefined || prior === "") return false;
          const mapping = fieldMap.find((f) => f.param === field);
          if (!mapping) return false;
          // Compare against the value actually being written, so re-sending an
          // identical value is silent.
          const next = updates[mapping.column];
          return next !== undefined && next !== prior;
        })
        .map(([field]) => field)
        .sort();

      // OPE-543 — keep the PUBLIC date band in step with the dates being written.
      //
      // `public_start_date` / `public_end_date` are what the site serves to
      // everyone who is not an admin or a vendor (events/[slug]/page.tsx:1156-1167,
      // event-card.tsx:111). They are DERIVED — the first and last day the public
      // can attend, i.e. the event_days span minus vendor-only setup days — and
      // until now they were recomputed ONLY by the event_day tools. So
      // `update_event` moving start_date left them pointing at the old range and
      // the public page kept serving it.
      //
      // That is exactly how this was found: a date correction applied through
      // this tool left `great-feast-of-the-holy-ghost-of-new-england-2026`
      // rendering "Thu, Aug 27" in its band while the same page's schedule list
      // and og:description said Aug 26. The reporter could only see it because
      // they checked the page as an anonymous visitor — an admin viewing it is
      // served `start_date` and sees no problem at all.
      //
      // Derive from the days ALREADY stored so an event with vendor-only days
      // keeps its real public span; with no days there is nothing to derive and
      // the answer is NULL, which every reader resolves via `?? startDate`.
      if (updates.startDate !== undefined || updates.endDate !== undefined) {
        const storedDays = await db
          .select({ date: eventDays.date, vendorOnly: eventDays.vendorOnly })
          .from(eventDays)
          .where(eq(eventDays.eventId, event.id));
        const { publicStartDate, publicEndDate } = computePublicDates(storedDays);
        updates.publicStartDate = publicStartDate;
        updates.publicEndDate = publicEndDate;
      }

      // OPE-1393 (CLB5) — a hand edit to a field the scraper sync writes turns
      // sync off, or the next sync silently reverts it. An explicit
      // `sync_enabled` in the same call always wins.
      const syncLockFields = changedScraperSyncedFields(event, updates);
      const syncDisabledByEdit = shouldDisableScraperSync({
        currentSyncEnabled: event.syncEnabled,
        explicitSyncEnabled: params.sync_enabled,
        changedFields: syncLockFields,
      });
      if (syncDisabledByEdit) updates.syncEnabled = false;

      // OPE-1649 — set when a promoter change was carried (or refused) to the series.
      let seriesPromoterSync: SeriesPromoterPropagation | null = null;

      // Execute event update (skip if only venue fields provided)
      if (requestedFields.length > 0) {
        // SYN1 — outbox row + version bump in the SAME batch as the UPDATE so a
        // correction is never dropped. Gated on a mirrored field (name/start/
        // end) changing; returns [] otherwise → falls back to a plain UPDATE.
        const syndicationStmts = await eventOutboxStatements(db, {
          eventId: event.id,
          changedFields: Object.keys(updates),
          event: {
            name: (updates.name as string) ?? event.name,
            slug: (updates.slug as string) ?? event.slug,
            startDate: updates.startDate !== undefined ? updates.startDate : event.startDate,
            endDate: updates.endDate !== undefined ? updates.endDate : event.endDate,
          },
          venueId: (updates.venueId !== undefined
            ? (updates.venueId as string | null)
            : event.venueId) as string | null,
        });
        // OPE-1651 — one history row per changed field, in the same batch as
        // the UPDATE so the edit and its record land (or fail) together.
        const historyStmts = fieldHistoryInserts(
          db,
          buildFieldHistoryRows({
            table: events,
            entityType: "event",
            entityId: event.id,
            before: event as unknown as Record<string, unknown>,
            patch: updates,
            actor: auth.userId,
            source: "mcp:update_event",
          })
        );
        // OPE-1390 — the slug-history INSERT rides in this batch too.
        const eventWriteStmts = [
          ...(slugRename ? [slugRename.historyInsert] : []),
          ...syndicationStmts,
          ...historyStmts,
        ];
        if (eventWriteStmts.length > 0) {
          await db.batch([
            db.update(events).set(updates).where(eq(events.id, event.id)),
            ...eventWriteStmts,
          ] as unknown as Parameters<typeof db.batch>[0]);
        } else {
          await db.update(events).set(updates).where(eq(events.id, event.id));
        }
        if (syndicationStmts.length > 0) {
          await enqueueSyndicationChange(env, { entityType: "event", entityId: event.id });
        }
        await recomputeEventCompleteness(db, event.id);
        // OPE-767 — after the write lands, recorded as a reason.
        if (raiseFormerVenueFlag) await raiseEventReviewFlag(db, event.id, "former_venue");

        // OPE-472 rework — LATE series attach, when a venue arrives after the
        // event was created.
        //
        // The write-path fix parents an event at creation, but it keys on
        // `normalized(name) + venue_id` and therefore skips an event with no
        // venue. Measured in prod 2026-08-20: of the 6 events created since the
        // write-path fix deployed, the 4 with a venue were all parented and the
        // 2 without were not. Those two were unparented *by design* — and, until
        // now, permanently, because the only moment parentage was attempted had
        // already passed. Venue-less events are the normal output of a thin
        // extraction, so that was a draining pool with no drain.
        //
        // This is the moment the missing input arrives. `attachEventToSeries`
        // guards on `series_id IS NULL`, so it can only fill a hole, never
        // re-parent an event that already belongs somewhere.
        //
        // Best-effort and non-fatal: parentage is an enhancement, the edit is
        // the operator's actual request.
        const gainedVenue =
          updates.venueId !== undefined &&
          updates.venueId !== null &&
          !event.venueId &&
          !event.seriesId;
        // OPE-1156 — the other missing input. The submit route no longer mints a
        // series for a row with no start date (a public hub from an undatable
        // row), so the moment it gains one is when it can be parented.
        const effectiveVenueId = (updates.venueId as string | null | undefined) ?? event.venueId;
        const gainedDate =
          updates.startDate !== undefined &&
          updates.startDate !== null &&
          !event.startDate &&
          !event.seriesId &&
          !!effectiveVenueId;
        if (gainedVenue || gainedDate) {
          try {
            const attached = await attachEventToSeries(db, event.id, {
              name: (updates.name as string) ?? event.name,
              venueId: effectiveVenueId as string,
              promoterId: event.promoterId ?? null,
            });
            if (attached.outcome === "skipped") {
              // Surfaced, not swallowed: a silent skip here is exactly what
              // made the original fix look dead from the outside.
              console.warn(
                `[series] late attach skipped for ${event.id}: ${attached.reason ?? "unknown"}`
              );
            }
          } catch (err) {
            console.error("[series] late attach threw", err);
          }
        }

        // OPE-1649 — a promoter reassignment follows the event into its series
        // (the landing's JSON-LD organizer and the next occurrence both read
        // `event_series.promoter_id`). Rule + reasons: promoter-propagation.ts.
        // Best-effort like the late attach above: the event edit already landed.
        if (
          typeof updates.promoterId === "string" &&
          updates.promoterId !== event.promoterId &&
          event.seriesId
        ) {
          try {
            seriesPromoterSync = await propagatePromoterToSeries(db, {
              eventId: event.id,
              seriesId: event.seriesId,
              eventStartDate:
                updates.startDate !== undefined
                  ? (updates.startDate as Date | null)
                  : (event.startDate ?? null),
              oldPromoterId: event.promoterId ?? null,
              newPromoterId: updates.promoterId,
            });
          } catch (err) {
            console.error("[series] promoter propagation threw", err);
            seriesPromoterSync = {
              seriesId: event.seriesId,
              outcome: "skipped",
              reason: "propagation_failed",
              from: null,
              to: null,
            };
          }
        }

        await logEnrichment(db, {
          targetType: "event",
          targetId: event.id,
          source: "manual_admin",
          status: "success",
          actorUserId: auth.userId,
          fieldsChanged: requestedFields,
          notes: "MCP update_event",
        });

        // J2/C1 (2026-06-12) — log the field-level edit to admin_actions so the
        // admin_actions mining card (docs/j2-admin-actions-mining-card-brief.md)
        // can surface which fields the operator most often corrects after
        // auto-ingest (= where the extractor is weakest), joinable to the event's
        // source/promoter. `requestedFields` is the exact changed-field set used
        // for the citation insert below. Non-fatal: a logging failure must never
        // fail the edit itself.
        try {
          await db.insert(adminActions).values({
            action: "event.update",
            actorUserId: auth.userId,
            targetType: "event",
            targetId: event.id,
            payloadJson: JSON.stringify({
              fields: requestedFields,
              source: "mcp",
              ...(syncDisabledByEdit ? { sync_disabled_by_edit: syncLockFields } : {}),
            }),
            createdAt: new Date(),
          });
        } catch (err) {
          console.error(
            `[MCP/update_event] failed to write event.update admin_action for ${event.id}:`,
            err
          );
        }

        // The event_slug_history row for a rename was written in the same
        // batch as the UPDATE above (OPE-1390), so by here it has committed.
        if (slugRename) {
          const renamedFrom = slugRename.previousSlug;
          const renamedTo = slugRename.nextSlug;

          // K43 / A3.3 — slug-change auto-repair. This Worker can't import the
          // main app's content-links lib, so fire the repair endpoint over
          // X-Internal-Key (EH3 series-occurrence canonicalization renames
          // events through this same path). Non-fatal: the rename is committed.
          if (env?.MAIN_APP_URL && env?.INTERNAL_API_KEY) {
            try {
              await mainAppFetchUrl(
                env,
                `${env.MAIN_APP_URL}/api/admin/content-links/repair-slug-change`,
                {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
                  },
                  body: JSON.stringify({
                    targetType: "EVENT",
                    oldSlug: renamedFrom,
                    newSlug: renamedTo,
                  }),
                }
              );
            } catch (err) {
              console.error(
                `[MCP/update_event] blog-link slug-change repair call failed for ${event.id} (${renamedFrom} → ${renamedTo}):`,
                err
              );
            }
          }
        }
      }

      // Citation insert: for each tracked field touched, record a citation
      // row keyed to the supplied source. Mirrors create_event_citation but
      // skips the denormalized column write (already happened above). Runs
      // after the event update so a citation row never exists without the
      // corresponding column write.
      const citationsInserted: Array<{
        citation_id: string;
        field_name: string;
        superseded_count: number;
        /** OPE-516 — active citations for this field that this write did not
         *  retire (another edition's, or a stamped row a year-null write must
         *  not destroy). Empty when the field has exactly one active citation. */
        conflicts_remaining: Array<{
          id: string;
          year: number | null;
          value: string;
          source_name: string | null;
        }>;
      }> = [];
      if (params.citation && requestedFields.length > 0) {
        const citationYear = params.citation.year ?? null;
        for (const field of requestedFields) {
          if (!isCitationTracked(field)) continue;
          const rawValue = (params as Record<string, unknown>)[field];
          if (rawValue === undefined || rawValue === null) continue;
          const valueText = String(rawValue);

          // OPE-516 — the SAME supersede rule create_event_citation uses. This
          // block carried its own exact-year bucket after #999 fixed the other
          // path, and a 2026-08-24 correction here left a contradicting
          // citation active with no warning.
          let supersededId: string | null = null;
          let supersededCount = 0;
          const prior = await db
            .select({ id: eventDataCitations.id })
            .from(eventDataCitations)
            .where(
              and(
                citationSupersedeScope(event.id, field, citationYear),
                eq(eventDataCitations.state, "active")
              )
            );
          if (prior.length > 0) {
            supersededId = prior[0].id;
            const ids = prior.map((r) => r.id);
            await db
              .update(eventDataCitations)
              .set({ state: "superseded", updatedAt: new Date() })
              .where(inArray(eventDataCitations.id, ids));
            supersededCount = ids.length;
          }

          const stillActive = await db
            .select({
              id: eventDataCitations.id,
              year: eventDataCitations.year,
              value: eventDataCitations.value,
              sourceName: eventDataCitations.sourceName,
            })
            .from(eventDataCitations)
            .where(
              and(
                eq(eventDataCitations.eventId, event.id),
                eq(eventDataCitations.fieldName, field),
                eq(eventDataCitations.state, "active")
              )
            );

          const citationId = crypto.randomUUID();
          await db.insert(eventDataCitations).values({
            id: citationId,
            eventId: event.id,
            fieldName: field,
            value: valueText,
            year: citationYear,
            sourceUrl: params.citation.source_url,
            sourceName: params.citation.source_name ?? null,
            sourceType: params.citation.source_type,
            confidence: params.citation.confidence ?? null,
            state: "active",
            notes: params.citation.notes ?? null,
            supersedesCitationId: supersededId,
            createdBy: auth.userId ?? null,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          citationsInserted.push({
            citation_id: citationId,
            field_name: field,
            superseded_count: supersededCount,
            conflicts_remaining: stillActive.map((r) => ({
              id: r.id,
              year: r.year ?? null,
              value: r.value,
              source_name: r.sourceName ?? null,
            })),
          });
        }
      }

      // OPE-1865 — purge the edge page cache for this event (old and new slug)
      // and the event listings, when the event was or is now public. Any field
      // can show on the page, so unlike IndexNow this is not limited to
      // "material" fields. Fail-soft; the 5-minute TTL is the backstop.
      if (
        env &&
        (PUBLIC_EVENT_SET.has(event.status) ||
          PUBLIC_EVENT_SET.has(String(updates.status ?? event.status)))
      ) {
        await purgeEdgePages(
          env,
          purgeInputFor("event", [event.slug, updates.slug as string | undefined]),
          "update_event"
        );
      }

      // IndexNow: ping if a material field changed on an already-public event.
      // "Material" = fields rendered on the public detail page that affect SERP
      // snippets — name, description, dates, venue. Other admin-y fields
      // (featured, source_id, etc.) don't merit a re-index ping.
      // is_statewide / state_code re-trigger because they reclassify the event
      // onto /events/<state>; the URL itself doesn't change but the listing
      // pages do (per feedback_enum_widening_audit.md re: classification flips
      // silently bypassing IndexNow).
      if (env && PUBLIC_EVENT_SET.has(event.status)) {
        const materialFields = [
          "name",
          "description",
          "start_date",
          "end_date",
          "venue_id",
          "is_statewide",
          "state_code",
        ];
        if (requestedFields.some((f) => materialFields.includes(f))) {
          const finalSlug = (updates.slug as string | undefined) ?? event.slug;
          await triggerIndexNow(publicUrlFor("events", finalSlug), env, "event-update", {
            // REL4 — defaults to deferred (see the defer_search_ping param).
            defer: params.defer_search_ping ?? true,
            db,
            entity: { type: "event", id: event.id, slug: finalSlug, action: "update" },
          });
        }
      }

      // Build new values for confirmation.
      //
      // OPE-645 — read what was WRITTEN (`updates`, keyed by column) rather than
      // what was passed. `previousValues` reads the stored column, so echoing the
      // raw argument put the two sides of the same key in different units for
      // every field with a `transform`: a no-op re-write of ticket_price_min
      // reported 1300 -> 13 and read as a 100x price cut. This response is the
      // only audit record a field edit leaves (OPE-505).
      const newValues: Record<string, unknown> = {};
      for (const field of requestedFields) {
        const mapping = fieldMap.find((f) => f.param === field);
        newValues[field] = presentStoredValue(
          mapping?.column,
          reportedNewValue(field, mapping, updates, params as Record<string, unknown>)
        );
      }
      if (params.name !== undefined && updates.slug) {
        newValues.slug = updates.slug;
      }
      // OPE-1642 — a column the write DERIVED (not passed) is reported too, so
      // no change is invisible. This echo is the only record (OPE-505).
      const derivedFieldsUpdated: string[] = [];
      const evStored = event as Record<string, unknown>;
      for (const [field, column] of [
        ["source_domain", "sourceDomain"],
        ["ingestion_method", "ingestionMethod"],
      ] as const) {
        if (requestedFields.includes(field)) continue;
        if (updates[column] === undefined) continue;
        const before = evStored[column] ?? null;
        if (updates[column] === before) continue;
        previousValues[field] = before;
        newValues[field] = updates[column];
        derivedFieldsUpdated.push(field);
      }

      // Handle inline venue field updates
      let venueUpdateResult: Record<string, unknown> | null = null;
      if (venueRequestedFields.length > 0) {
        // Determine which venue to update
        const targetVenueId = params.venue_id ?? event.venueId;
        if (!targetVenueId) {
          return {
            content: [
              {
                type: "text",
                text: "Event has no linked venue. Use create_venue + venue_id to link one first.",
              },
            ],
            isError: true,
          };
        }

        // Fetch current venue for previous values
        const venueRows = await db
          .select()
          .from(venues)
          .where(eq(venues.id, targetVenueId))
          .limit(1);

        if (venueRows.length === 0) {
          return {
            content: [{ type: "text", text: `Linked venue not found: ${targetVenueId}` }],
            isError: true,
          };
        }

        const venue = venueRows[0];
        const venuePreviousValues: Record<string, unknown> = {};
        const venueNewValues: Record<string, unknown> = {};

        for (const field of venueRequestedFields) {
          const mapping = venueFieldMap.find((f) => f.param === field);
          if (mapping) {
            venuePreviousValues[field] = (venue as Record<string, unknown>)[mapping.column];
            venueNewValues[field] = (params as Record<string, unknown>)[field];
          }
        }

        // If venue_name changed, regenerate slug.
        // OPE-1373 — shared resolver (the old loop here `break`-ed out after 20
        // collisions and wrote the still-taken candidate anyway); its history
        // INSERT commits in the same batch as the venue UPDATE below.
        let venueSlugRename: SlugRenamePlan | null = null;
        if (venueUpdates.name !== undefined) {
          venueSlugRename = await planSlugRename(db, "venue", {
            entityId: venue.id,
            currentSlug: venue.slug,
            seed: createSlug(venueUpdates.name as string),
            changedBy: auth.userId,
          });
          if (venueSlugRename) {
            venueUpdates.slug = venueSlugRename.nextSlug;
            venuePreviousValues.slug = venue.slug;
            venueNewValues.slug = venueSlugRename.nextSlug;
          }
        }

        venueUpdates.updatedAt = new Date();
        // OPE-495 — the venue can be renamed as a SIDE EFFECT of update_event,
        // which the comment below already calls the least expected way a
        // published venue changes. It owes a redirect exactly like a direct
        // update_venue does, and is the easiest of the three to forget.
        // OPE-1653 — the venue's own field history, in the same batch.
        const venueHistory = fieldHistoryInserts(
          db,
          buildFieldHistoryRows({
            table: venues,
            entityType: "venue",
            entityId: venue.id,
            before: venue,
            patch: venueUpdates,
            actor: auth.userId,
            source: "mcp:update_event (venue side effect)",
          })
        );
        const venueExtra = [
          ...(venueSlugRename ? [venueSlugRename.historyInsert] : []),
          ...venueHistory,
        ];
        if (venueExtra.length > 0) {
          await db.batch([
            db.update(venues).set(venueUpdates).where(eq(venues.id, venue.id)),
            ...venueExtra,
          ] as unknown as Parameters<typeof db.batch>[0]);
        } else {
          await db.update(venues).set(venueUpdates).where(eq(venues.id, venue.id));
        }
        // OPE-433 scope 5 — a venue edited as a SIDE EFFECT of an event update.
        // This is the least expected way a published venue changes, so it is
        // the one most worth naming.
        await recordMutation(db, {
          entityType: "venue",
          entityId: venue.id,
          verb: "update",
          actor: auth.userId ?? "mcp:update_event",
          before: venuePreviousValues,
          after: venueNewValues,
          note: "venue renamed via update_event",
        });

        venueUpdateResult = {
          venue_id: venue.id,
          venue_name: venue.name,
          fieldsUpdated: venueRequestedFields,
          previousValues: venuePreviousValues,
          newValues: venueNewValues,
        };
      }

      // OPE-1151 — private notes live in their own table (never on the events
      // row, which public surfaces serialize whole). Replace semantics; an
      // empty string clears.
      let internalNotesUpdated: { previous: string | null; next: string | null } | null = null;
      if (params.internal_notes !== undefined) {
        const [prior] = await db
          .select({ notes: eventInternalNotes.notes })
          .from(eventInternalNotes)
          .where(eq(eventInternalNotes.eventId, event.id))
          .limit(1);
        const next = params.internal_notes.trim();
        if (next) {
          const now = new Date();
          await db
            .insert(eventInternalNotes)
            .values({ eventId: event.id, notes: next, createdAt: now, updatedAt: now })
            .onConflictDoUpdate({
              target: eventInternalNotes.eventId,
              set: { notes: next, updatedAt: now },
            });
        } else {
          await db.delete(eventInternalNotes).where(eq(eventInternalNotes.eventId, event.id));
        }
        internalNotesUpdated = { previous: prior?.notes ?? null, next: next || null };
      }

      const result: Record<string, unknown> = {
        updated: true,
        event: { id: event.id, name: updates.name ?? event.name },
      };
      if (internalNotesUpdated) {
        result.internalNotesUpdated = internalNotesUpdated;
      }
      if (requestedFields.length > 0) {
        result.fieldsUpdated = requestedFields;
        result.previousValues = previousValues;
        result.newValues = newValues;
      }
      if (derivedFieldsUpdated.length > 0) {
        result.derivedFieldsUpdated = derivedFieldsUpdated;
        result.previousValues = previousValues;
        result.newValues = newValues;
      }
      if (venueUpdateResult) {
        result.venueUpdated = venueUpdateResult;
      }
      if (syncDisabledByEdit) {
        result.syncDisabled = {
          fields: syncLockFields,
          note: "Scraper sync turned off so the next sync cannot revert this edit. Pass sync_enabled: true to turn it back on.",
        };
      }
      if (params.pet_friendly !== undefined) {
        // OPE-1061 — the evidence citation, after the column write (same order
        // as the tracked-field citations above: never a citation without the
        // value it supports).
        result.petFriendlyCitationId = await writeEventPetCitation(db, {
          eventId: event.id,
          value: params.pet_friendly,
          evidence: params.pet_friendly_evidence,
          userId: auth.userId ?? null,
        });
      }
      // OPE-1481 — the notes' evidence, after the column write (never a
      // citation without the value it supports).
      for (const field of VISITOR_NOTE_FIELDS) {
        const value = params[field];
        if (value === undefined) continue;
        const citationId = await writeEventVisitorNoteCitation(db, {
          eventId: event.id,
          field,
          value,
          evidence: params[`${field}_evidence` as const],
          userId: auth.userId ?? null,
        });
        result[`${field}CitationId`] = citationId;
      }
      if (citationsInserted.length > 0) {
        result.citationsInserted = citationsInserted;
      }

      // OPE-1110 — a citation the caller passed but no row recorded, SAID.
      //
      // `promoter_id`-only reassignments used to accept a full citation object
      // and drop it with no error, no warning and no `citationsInserted` key,
      // so lane receipts reported "(with citation)" for provenance that never
      // existed. Computed from what was actually inserted rather than from the
      // allow-list, so a tracked field skipped for another reason (a cleared
      // value) is named too — the question is "did a row land", not "should it".
      const citationIgnoredFor = params.citation
        ? [
            ...requestedFields.filter(
              (f) =>
                !CITATION_SYNTHETIC_FIELDS.has(f) &&
                !citationsInserted.some((c) => c.field_name === f)
            ),
            ...venueRequestedFields,
          ]
        : [];
      // Warnings: both P7c venue+date duplicates and P2 gate-flag re-eval
      // can fire on the same call. Surface both under `warnings`; admins
      // can act on either independently. The update has already succeeded
      // by this point — warnings never block.
      const warnings: Record<string, unknown> = {};
      if (possibleDuplicatesWarning && possibleDuplicatesWarning.length > 0) {
        warnings.possible_duplicates = possibleDuplicatesWarning;
        warnings.message = `Found ${possibleDuplicatesWarning.length} existing event(s) at the same venue with overlapping dates. Review and re-call with acknowledge_possible_duplicates=true if these are distinct events.`;
      }
      if (overwroteNonNull.length > 0) {
        warnings.overwrote_nonnull = overwroteNonNull;
        warnings.overwrote_nonnull_message =
          `Replaced a non-null value on: ${overwroteNonNull.join(", ")}. ` +
          `Prior values are in previousValues — check them before moving on. ` +
          `Field-level edits leave no audit trail (OPE-505), so this response is the only record.`;
      }
      if (gateFlagsWarning) {
        warnings.gate_flags = gateFlagsWarning;
      }
      if (formerVenueWarning) {
        warnings.former_venue_flagged = formerVenueWarning;
      }
      if (datesConfirmedWarning) {
        warnings.dates_confirmed_downgraded = datesConfirmedWarning;
      }
      if (citationIgnoredFor.length > 0) {
        warnings.citation_ignored_for = citationIgnoredFor;
        warnings.citation_ignored_message =
          `A citation was supplied but NO citation row was recorded for: ${citationIgnoredFor.join(", ")}. ` +
          `These fields are not citation-tracked by update_event (or were cleared). ` +
          `Record their provenance with create_event_citation if it matters — do not report them as cited.`;
      }
      // OPE-1219 — a date move that strands event_days outside the new range
      // (Peabody: header Oct 4, day list Sep 27). Warn, never block: whether the
      // days move with the dates is a separate call (update_event_day).
      if (params.start_date !== undefined || params.end_date !== undefined) {
        try {
          const [row] = await db
            .select({ startDate: events.startDate, endDate: events.endDate })
            .from(events)
            .where(eq(events.id, params.event_id))
            .limit(1);
          const dayRows = await db
            .select({ date: eventDays.date, vendorOnly: eventDays.vendorOnly })
            .from(eventDays)
            .where(eq(eventDays.eventId, params.event_id));
          const stranded = eventDaysOutsideRange(
            dayRows,
            row?.startDate ?? null,
            row?.endDate ?? null
          );
          if (stranded.length > 0) {
            warnings.event_days_outside_dates = stranded;
            warnings.event_days_outside_dates_message =
              `This date change left ${stranded.length} event_days row(s) outside the event's dates ` +
              `(${stranded.join(", ")}). The page will list days the event no longer runs. Move or ` +
              `delete them with update_event_day / delete_event_day. If this was a postponement, ` +
              `record it with update_event_lifecycle RESCHEDULED and previous_start_date.`;
          }
        } catch {
          // Advisory only: a failed read must not turn a successful update into an error.
        }
      }
      if (seriesPromoterSync) {
        result.series_promoter = seriesPromoterSync;
        if (seriesPromoterSync.outcome === "skipped") {
          warnings.series_promoter_not_updated =
            `The event's promoter changed but its series ${seriesPromoterSync.seriesId} still has ` +
            `promoter ${seriesPromoterSync.from ?? "(none)"} (${seriesPromoterSync.reason}). The series ` +
            `landing page and the next occurrence read the series' promoter; if it should follow, ` +
            `set it with update_series(promoter_id).`;
        }
      }
      if (Object.keys(warnings).length > 0) {
        result.warnings = warnings;
      }

      return { content: [jsonContent(result)] };
    }
  );

  // ── upload_event_image ─────────────────────────────────────────
  // Bulk image enrichment: fetch a publicly-accessible image URL, forward
  // to the main app's R2-backed upload endpoint, and persist the resulting
  // CDN URL on the event. Mirrors the (admin-only) vendor logo upload route
  // but goes through the X-Internal-Key auth path because MCP doesn't have
  // an admin session cookie.
  //
  // Workflow target: the recommendations panel currently flags ~89% of
  // events as missing imagery. Until this tool existed, every image had to
  // be hosted externally first (Imgur, organizer site, Facebook, etc.) —
  // the analyst's 2026-05-06 memo flagged that as the bottleneck. Now an
  // organizer's image URL goes straight to cdn.meetmeatthefair.com.
  server.tool(
    "upload_event_image",
    "Fetch an image from a public URL and store it on cdn.meetmeatthefair.com, then set the event's image_url. Returns the new CDN URL. Max 5MB; allowed types: jpg, png, webp, svg. Use this instead of update_event(image_url=...) when the source image isn't on a stable host (e.g. Facebook, organizer sites that change paths). Admin only.",
    {
      event_id: z.string().describe("Event ID (UUID) to attach the image to."),
      image_url: z
        .string()
        .url()
        .describe(
          "Publicly fetchable URL of the source image. The MCP server fetches this URL, validates the content type and size, then uploads the bytes to R2."
        ),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [
            {
              type: "text",
              text: "upload_event_image requires MAIN_APP_URL and INTERNAL_API_KEY to be configured on the MCP Worker.",
            },
          ],
          isError: true,
        };
      }

      // Verify the event exists upfront — saves a round trip + an R2 put if
      // the caller mistyped the ID.
      const [eventRow] = await db
        .select({ id: events.id })
        .from(events)
        .where(eq(events.id, params.event_id))
        .limit(1);
      if (!eventRow) {
        return {
          content: [{ type: "text", text: `Event not found: ${params.event_id}` }],
          isError: true,
        };
      }

      // Fetch the source image. Cap timeout at 15s — Workers have a 30s
      // budget total; 15s for the fetch + headroom for the multipart POST
      // to the main app + the main app's R2 put fits comfortably.
      // OPE-968 — honest UA first, legacy UA only after a block; and a failure
      // says what came back (see packages/utils/src/image-fetch.ts).
      // OPE-409 — an `inbound-attachments/` URL on our own CDN is read through
      // the R2 binding, never over the public edge: that prefix is being closed
      // with a WAF rule, which cannot exempt this Worker's own fetch. Held
      // posters are attached exactly this way, so a public fetch here would
      // break poster attachment for every size, and fail as "no image".
      const ownedKey = ownedInboundAttachmentKey(params.image_url);
      if (ownedKey && !env.VENDOR_ASSETS) {
        return {
          content: [
            {
              type: "text",
              text: `${params.image_url} is an inbound attachment in our own bucket, and upload_event_image reads those through the VENDOR_ASSETS binding, which is not bound on this Worker.`,
            },
          ],
          isError: true,
        };
      }
      const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
      let imageResponse: Response | GuardedResponse;
      try {
        const fetched = await fetchImageWithFallback<Response | GuardedResponse>(
          async (userAgent) => {
            if (ownedKey && env.VENDOR_ASSETS) {
              return readInboundAttachmentAsResponse(env.VENDOR_ASSETS, ownedKey);
            }
            // OPE-1370 (SSRF6) — guardedFetch: the SSRF guard on every redirect
            // hop (there was none), the body stopped at the 5 MB cap instead of
            // buffered whole, and the 15s timeout covering the body too.
            return guardedFetch(params.image_url, {
              maxBytes: MAX_SOURCE_BYTES,
              timeoutMs: 15_000,
              headers: imageFetchHeaders(userAgent),
            });
          }
        );
        if (!fetched.ok) {
          return {
            content: [
              {
                type: "text",
                text: `${fetched.verdict.message} Attempts: ${fetched.attempts.join("; ")}.`,
              },
            ],
            isError: true,
          };
        }
        imageResponse = fetched.response;
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Failed to fetch source image: ${err instanceof Error ? err.message : "unknown error"}`,
            },
          ],
          isError: true,
        };
      }

      const contentType = imageResponse.headers.get("Content-Type") ?? "application/octet-stream";
      let bytes: ArrayBuffer;
      try {
        bytes = await imageResponse.arrayBuffer();
      } catch (err) {
        if (isGuardedFetchError(err) && err.code === "too_large") {
          return {
            content: [
              {
                type: "text",
                text: "Source image is over 5 MB — max 5 MB. Resize or pick a smaller variant.",
              },
            ],
            isError: true,
          };
        }
        return {
          content: [
            {
              type: "text",
              text: `Failed to fetch source image: ${err instanceof Error ? err.message : "unknown error"}`,
            },
          ],
          isError: true,
        };
      }
      // Mirror the main-app endpoint's 5MB cap so we surface a clearer error
      // here rather than letting the multipart POST fail with HTTP 400.
      if (bytes.byteLength > MAX_SOURCE_BYTES) {
        return {
          content: [
            {
              type: "text",
              text: `Source image is ${(bytes.byteLength / 1024 / 1024).toFixed(2)} MB — max 5 MB. Resize or pick a smaller variant.`,
            },
          ],
          isError: true,
        };
      }

      // Forward as multipart to the main app endpoint. The main app's
      // /api/admin/events/[id]/upload-image handler validates content type,
      // puts to R2, updates events.image_url, and returns the CDN URL.
      const filename = (() => {
        // Pick a sensible filename for the CDN customMetadata.originalName
        // field. Helps when debugging "where did this image come from".
        try {
          const u = new URL(params.image_url);
          const last = u.pathname.split("/").filter(Boolean).pop() ?? "image";
          return last.length > 100 ? "source-image" : last;
        } catch {
          return "source-image";
        }
      })();
      const blob = new Blob([bytes], { type: contentType });
      const formData = new FormData();
      formData.append("file", blob, filename);

      let uploadResponse: Response;
      try {
        uploadResponse = await mainAppFetchUrl(
          env,
          `${env.MAIN_APP_URL}/api/admin/events/${params.event_id}/upload-image`,
          {
            method: "POST",
            headers: {
              "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
              // No Content-Type header — fetch sets it (with boundary) when
              // body is FormData.
            },
            body: formData,
          }
        );
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Upload to main app failed: ${err instanceof Error ? err.message : "unknown error"}`,
            },
          ],
          isError: true,
        };
      }

      const uploadResult = (await uploadResponse.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!uploadResponse.ok) {
        return {
          content: [
            {
              type: "text",
              text: `Upload failed (${uploadResponse.status}): ${
                typeof uploadResult.error === "string" ? uploadResult.error : "unknown"
              }`,
            },
          ],
          isError: true,
        };
      }

      // Recompute completeness on the MCP side too — the main app already
      // did this, but the MCP enrichment log is the source of truth for the
      // /admin/analytics enrichment page.
      await logEnrichment(db, {
        targetType: "event",
        targetId: params.event_id,
        source: "manual_admin",
        status: "success",
        fieldsChanged: ["image_url"],
        actorUserId: auth.userId,
        notes: `MCP upload_event_image from ${params.image_url}`,
      });

      return {
        content: [
          jsonContent({
            event_id: params.event_id,
            url: uploadResult.url,
            key: uploadResult.key,
            source_url: params.image_url,
            bytes: bytes.byteLength,
          }),
        ],
      };
    }
  );

  // ── K30: upload_{vendor,venue}_image_from_url ──────────────────
  // Sibling of upload_event_image for vendor logos + venue images. Unlike
  // upload_event_image (which fetches in the Worker and POSTs raw bytes to the
  // per-event route), these forward the URL to the main app's
  // /api/admin/upload-image-from-url, which SSRF-guards + fetches + runs the
  // FULL optimization pipeline (EXIF strip + auto-orient + resize + WebP) and
  // writes vendors.logo_url / venues.image_url. Closes the painful
  // "download bytes -> base64 -> upload_image_bytes" path for images >100KB.
  const uploadImageFromUrl = async (
    targetType: "vendor" | "venue" | "promoter",
    targetId: string,
    imageUrl: string,
    // OPE-33 — promoter logo-vs-hero target; ignored for venue.
    // OPE-211 increment 5 — "gallery" appends a `vendor_photos` row instead of
    // setting a scalar column. The app route already accepted it; only this
    // signature and the vendor tool's schema were withholding it.
    imageRole?: "logo" | "hero" | "gallery"
  ) => {
    if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
      return {
        content: [
          {
            type: "text" as const,
            text: `upload_${targetType}_image_from_url requires MAIN_APP_URL and INTERNAL_API_KEY on the MCP Worker.`,
          },
        ],
        isError: true,
      };
    }

    // Upfront existence check — clearer error than the route's 404, and saves
    // an outbound image fetch on a mistyped id.
    const table =
      targetType === "vendor" ? vendors : targetType === "promoter" ? promoters : venues;
    const [row] = await db
      .select({ id: table.id })
      .from(table)
      .where(eq(table.id, targetId))
      .limit(1);
    if (!row) {
      return {
        content: [{ type: "text" as const, text: `${targetType} not found: ${targetId}` }],
        isError: true,
      };
    }

    let resp: Response;
    try {
      resp = await mainAppFetchUrl(env, `${env.MAIN_APP_URL}/api/admin/upload-image-from-url`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
        },
        body: JSON.stringify({
          image_url: imageUrl,
          target_type: targetType,
          target_id: targetId,
          image_role: imageRole ?? null,
        }),
      });
    } catch (err) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Upload request to main app failed: ${err instanceof Error ? err.message : "unknown error"}`,
          },
        ],
        isError: true,
      };
    }

    const resultBody = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Upload failed (${resp.status}): ${
              typeof resultBody.error === "string" ? resultBody.error : "unknown"
            }`,
          },
        ],
        isError: true,
      };
    }

    // Enrichment log only tracks vendor/event targets (the /admin/analytics
    // enrichment page is vendor-centric). Venue image writes are already
    // logged by the main-app route's pipeline; nothing to mirror here.
    if (targetType === "vendor") {
      await logEnrichment(db, {
        targetType: "vendor",
        targetId,
        source: "manual_admin",
        status: "success",
        // OPE-211 increment 5 — a gallery upload does not touch logo_url, and
        // recording that it did would put a false statement in the enrichment
        // audit trail. The log is read to answer "what changed on this vendor";
        // a wrong answer there is worse than no answer.
        fieldsChanged: imageRole === "gallery" ? ["vendor_photos"] : ["logo_url"],
        actorUserId: auth.userId,
        notes: `MCP upload_vendor_image_from_url (${imageRole ?? "logo"}) from ${imageUrl}`,
      });
    }

    return {
      content: [
        jsonContent({
          [`${targetType}_id`]: targetId,
          url: resultBody.url,
          key: resultBody.key,
          source_url: resultBody.source_url ?? imageUrl,
        }),
      ],
    };
  };

  server.tool(
    "upload_vendor_image_from_url",
    "Fetch an image from a public URL and store it on cdn.meetmeatthefair.com, then set the vendor's logo_url OR append it to the vendor's photo gallery. The main app SSRF-guards + fetches + optimizes (EXIF strip, auto-orient, resize, WebP). Use this instead of update_vendor(logo_url=...) when the source isn't on a stable host, or instead of upload_image_bytes for images >100KB. Max 5MB; allowed types: jpg, png, webp, svg. Admin only.",
    {
      vendor_id: z.string().describe("Vendor ID (UUID) to attach the image to."),
      image_url: z.string().url().describe("Publicly fetchable URL of the source image."),
      image_role: z
        .enum(["logo", "gallery"])
        .optional()
        .describe(
          "OPE-211 — 'logo' (default) REPLACES the vendor's single brand logo; 'gallery' APPENDS a photo to their gallery and leaves the logo alone. Use 'gallery' for booth/product shots — passing 'logo' for one would silently destroy the brand logo."
        ),
    },
    async (params) =>
      uploadImageFromUrl("vendor", params.vendor_id, params.image_url, params.image_role)
  );

  server.tool(
    "upload_venue_image_from_url",
    "Fetch an image from a public URL and store it on cdn.meetmeatthefair.com, then set the venue's image_url. The main app SSRF-guards + fetches + optimizes (EXIF strip, auto-orient, resize, WebP). Use this instead of update_venue(image_url=...) when the source isn't on a stable host, or instead of upload_image_bytes for images >100KB. Max 5MB; allowed types: jpg, png, webp, svg. Admin only.",
    {
      venue_id: z.string().describe("Venue ID (UUID) to attach the image to."),
      image_url: z.string().url().describe("Publicly fetchable URL of the source image."),
    },
    async (params) => uploadImageFromUrl("venue", params.venue_id, params.image_url)
  );

  server.tool(
    "upload_promoter_image_from_url",
    "Fetch an image from a public URL and store it on cdn.meetmeatthefair.com, then set the promoter's logo (logo_url) or hero banner (hero_image_url). The main app SSRF-guards + fetches + optimizes (EXIF strip, auto-orient, resize, WebP). Use this instead of update_promoter(logo_url=/hero_image_url=...) when the source isn't on a stable host, or instead of upload_image_bytes for images >100KB. Max 5MB; allowed types: jpg, png, webp, svg. Admin only.",
    {
      promoter_id: z.string().describe("Promoter ID (UUID) to attach the image to."),
      image_url: z.string().url().describe("Publicly fetchable URL of the source image."),
      image_role: z
        .enum(["logo", "hero"])
        .optional()
        .describe(
          "Which promoter image to set: 'logo' (default, the small square avatar) or 'hero' (the full-bleed banner shown at the top of the promoter page)."
        ),
    },
    async (params) =>
      uploadImageFromUrl("promoter", params.promoter_id, params.image_url, params.image_role)
  );

  // ── list_event_vendors_admin ───────────────────────────────────
  server.tool(
    "list_event_vendors_admin",
    "List all vendors for any event with full status details. Admin only. Returns EVERY link regardless of status or visibility — including links with `public_visible: false`, which are deliberately hidden from `list_event_vendors` and the public roster (OPE-316/OPE-716). That asymmetry is intentional: this is the reader that shows what is really there. Check `public_visible` on each row to see which links the public cannot see. K18 Phase 1: each row returns its `event_day_id` + resolved date; series-wide links have `event_day_id: null`. Optional `event_day_id` filter narrows to one occurrence.",
    {
      event_id: z.string().describe("Event ID"),
      status: z.enum(VENDOR_STATUS_ENUM).optional().describe("Filter by vendor application status"),
      // K18 Phase 1 — optional per-occurrence filter. Default behavior
      // returns ALL links (series-wide + per-day); operator UI groups by
      // date itself.
      event_day_id: z
        .string()
        .optional()
        .describe(
          "K18 Phase 1: filter to links scoped to this specific occurrence. Omit for all links (series-wide + per-day)."
        ),
      limit: z.number().int().min(1).max(100).optional().describe("Max results (default 50)"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Number of results to skip for pagination (default 0)"),
    },
    async (params) => {
      // Verify event exists
      const eventRows = await db
        .select({ id: events.id, name: events.name })
        .from(events)
        .where(eq(events.id, params.event_id))
        .limit(1);

      if (eventRows.length === 0) {
        return {
          content: [{ type: "text", text: "Event not found." }],
          isError: true,
        };
      }

      const limit = params.limit ?? 50;
      const offset = params.offset ?? 0;

      const conditions = [eq(eventVendors.eventId, eventRows[0].id)];
      if (params.status) {
        conditions.push(eq(eventVendors.status, params.status));
      }
      if (params.event_day_id) {
        conditions.push(eq(eventVendors.eventDayId, params.event_day_id));
      }

      // K18 Phase 1: LEFT JOIN event_days to surface the resolved date
      // string alongside the eventDayId. NULL eventDayId → NULL date.
      const rows = await db
        .select({
          applicationId: eventVendors.id,
          vendorId: eventVendors.vendorId,
          status: eventVendors.status,
          // OPE-716 — the OPE-316 suppression flag, surfaced because the
          // operator had no way to SEE it. This reader deliberately does not
          // filter on it (that is the point of an admin view), but it was also
          // not returning it, so a suppressed link looked identical to a visible
          // one on the only surface that still shows it. Between that omission
          // and the public reader's missing WHERE clause, the flag was
          // unobservable everywhere — which is why it went unnoticed.
          publicVisible: eventVendors.publicVisible,
          paymentStatus: eventVendors.paymentStatus,
          boothInfo: eventVendors.boothInfo,
          createdAt: eventVendors.createdAt,
          businessName: vendors.businessName,
          // EH2.1 — surface display_name override on the admin lineup so
          // admins see the brand surface (e.g. "LeafFilter") consistently
          // with what users see on the public event page.
          vendorDisplayName: vendors.displayName,
          vendorSlug: vendors.slug,
          vendorType: vendors.vendorType,
          products: vendors.products,
          commercial: vendors.commercial,
          eventDayId: eventVendors.eventDayId,
          eventDayDate: eventDays.date,
        })
        .from(eventVendors)
        .innerJoin(vendors, eq(eventVendors.vendorId, vendors.id))
        .leftJoin(eventDays, eq(eventVendors.eventDayId, eventDays.id))
        .where(and(...conditions))
        .orderBy(sql`${vendors.businessName} COLLATE NOCASE`)
        .limit(limit)
        .offset(offset);

      const output = rows.map((r) => ({
        applicationId: r.applicationId,
        status: r.status,
        // OPE-716 — false means this link is deliberately hidden from
        // list_event_vendors and the public roster while remaining tracked here.
        public_visible: r.publicVisible,
        paymentStatus: r.paymentStatus,
        boothInfo: r.boothInfo,
        appliedAt: r.createdAt?.toISOString() || null,
        event_day_id: r.eventDayId,
        event_day_date: r.eventDayDate, // YYYY-MM-DD or null for series-wide
        vendor: {
          id: r.vendorId,
          businessName: r.businessName,
          // EH2.1 — computed surface name (display_name override applied;
          // full brand-parent gate resolution is on get_vendor_details).
          display_name: r.vendorDisplayName ?? r.businessName,
          slug: r.vendorSlug,
          type: r.vendorType,
          products: parseJsonArray(r.products),
          commercial: r.commercial,
        },
      }));

      return {
        content: [
          jsonContent({
            event: eventRows[0].name,
            count: output.length,
            offset,
            has_more: output.length === limit,
            vendors: output,
          }),
        ],
      };
    }
  );

  // ── create_vendor ──────────────────────────────────────────────
  //
  // OPE-1093 — the FIRST tool on `registerTool`, deliberately.
  //
  // Every other tool here uses `server.tool(name, description, rawShape, cb)`.
  // The SDK turns a raw shape into `z.object(shape)`, and Zod's default is to
  // STRIP unknown keys before the handler runs — so a caller's typo, or the
  // sibling tool's vocabulary, vanishes without a word and the write reports
  // success. That is how OPE-1090 produced `created: true` with five NULLs.
  //
  // `registerTool` accepts a fully-built schema, so `.strict()` survives to
  // validation and an unknown key is REJECTED. `server.tool` is typed to
  // `ZodRawShapeCompat` and cannot express this.
  //
  // Why this tool first: it is the one that demonstrated the defect, it has no
  // internal callers (agent-facing only), and a create is where silence costs
  // most — a half-empty vendor row is PUBLIC on insert. See OPE-1093 for the
  // rollout decision on the other 241.
  server.registerTool(
    "create_vendor",
    {
      description:
        "Create a new vendor profile on the platform. Returns the vendor ID for use with update_vendor_status to link to events. Admin only. Unknown parameters are REJECTED rather than ignored.",
      inputSchema: z
        .object({
          business_name: z
            .string()
            .min(1)
            .max(200)
            .transform(sanitizeProse)
            .describe("Business/organization name"),
          // OPE-1090 — canonical name, matching `update_vendor`. `type` below is
          // the legacy alias, kept so existing callers do not break.
          vendor_type: z
            .string()
            .max(100)
            .transform(sanitizeProse)
            .optional()
            .describe("Vendor category (e.g. 'Home Improvement', 'Food', 'Crafts')"),
          type: z
            .string()
            .max(100)
            .transform(sanitizeProse)
            .optional()
            .describe("DEPRECATED alias for vendor_type. Prefer vendor_type."),
          // OPE-1164 — the three category axes vendor_type conflates. A long
          // description in any of them goes to products, never a new category.
          sells_category: z
            .string()
            .max(100)
            .transform(sanitizeProse)
            .optional()
            .describe("What they sell (one short primary category, e.g. 'Jewelry')"),
          business_sector: z
            .string()
            .max(100)
            .transform(sanitizeProse)
            .optional()
            .describe("What kind of business (one short value, e.g. 'Brewery', 'Marine')"),
          vendor_identity: z
            .string()
            .max(100)
            .transform(sanitizeProse)
            .optional()
            .describe("Who they are (one short value, e.g. 'Artist', 'Nonprofit')"),
          description: z
            .string()
            .max(500)
            .transform(sanitizeProse)
            .optional()
            .describe("Business description"),
          products: z
            .array(z.string().transform(sanitizeProse))
            .optional()
            .describe("List of products/services offered"),
          // OPE-1090 — city/state are what the by-state browse pages filter on, and
          // they are separate columns. `location` remains as the legacy alias.
          city: z.string().optional().describe("City"),
          state: z
            .string()
            .max(2)
            .optional()
            .describe("2-letter state code, e.g. 'ME'. Matches update_vendor."),
          location: z
            .string()
            .optional()
            .describe(
              "DEPRECATED alias: 'City, ST' split on the LAST comma. Prefer city + state — a value with no comma sets city and leaves state NULL, which drops the vendor from every by-state browse page."
            ),
          contact_name: z.string().optional().describe("Contact person name"),
          social_links: z.string().optional().describe("Social media links (JSON string)"),
          website: z.string().optional().describe("Vendor website URL"),
          contact_email: z.string().optional().describe("Primary contact email address"),
          contact_phone: z.string().optional().describe("Contact phone number"),
          logo_url: logoUrlParam.describe(
            "URL to vendor logo image. Must point at an image file, not a social/shop page."
          ),
          // IMG1 §1b Phase 1 — per-image focal point. Applies to logo_url.
          // Most logos are square so default (0.5, 0.5) center works; this
          // exists for non-square logo rescues. Same Zod validation as the
          // admin-UI FocalPointPicker.
          image_focal_x: z
            .number()
            .min(0)
            .max(1)
            .optional()
            .describe("Horizontal focal point for logo crops, 0–1. Default 0.5."),
          image_focal_y: z
            .number()
            .min(0)
            .max(1)
            .optional()
            .describe("Vertical focal point for logo crops, 0–1. Default 0.5."),
          // EH1 Phase 1 — optional hierarchy + relationship fields at create
          // time. Most callers leave these unset (the row defaults to
          // role='INDEPENDENT', relationship_type='independent'). Useful when
          // an ingestion path knows up-front that a row is an office of an
          // existing brand. The three audited admin tools remain the
          // preferred path for relationship edits after creation.
          role: z
            .enum(["NATIONAL", "LOCAL_OFFICE", "INDEPENDENT"])
            .optional()
            .describe("Hierarchy role at create time. Defaults to INDEPENDENT."),
          brand_parent_vendor_id: z
            .string()
            .optional()
            .describe("Brand-parent vendor id (the consumer-facing brand)."),
          operator_parent_vendor_id: z
            .string()
            .optional()
            .describe("Operator-parent vendor id (contracts/billing entity)."),
          relationship_type: z
            .enum([
              "branch",
              "franchise",
              "dealer",
              "member",
              "agent",
              "employee_branch",
              "government",
              "independent",
            ])
            .optional()
            .describe("8-shape relationship typology. Defaults to 'independent'."),
          default_child_display: z
            .enum(["self", "brand_parent", "both"])
            .optional()
            .describe("For NATIONAL rows: the default display target for child offices."),
          display_override_permitted: z
            .boolean()
            .optional()
            .describe("For LOCAL_OFFICE rows: the per-office gate. Defaults to false."),
          display_mode: z
            .enum(["inherit", "self", "brand_parent", "operator_parent", "both"])
            .optional()
            .describe("For LOCAL_OFFICE rows: the office's own display preference."),
          defer_search_ping: z
            .boolean()
            .optional()
            .default(true)
            .describe(
              "REL4: defaults TRUE — queue the IndexNow ping to pending_search_pings (drained in one batched call by the hourly cron / flush_pending_search_pings) instead of firing inline. Pass false only when this single write needs immediate indexing."
            ),
        })
        .strict(),
    },
    async (params) => {
      // Check for duplicate business name (exact match, case-insensitive via LIKE)
      const existing = await db
        .select({ id: vendors.id, slug: vendors.slug })
        .from(vendors)
        .where(eq(vendors.businessName, params.business_name))
        .limit(1);

      if (existing.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: `A vendor with the name "${params.business_name}" already exists (slug: ${existing[0].slug}). Use search_vendors to find it.`,
            },
          ],
          isError: true,
        };
      }

      // Generate unique slug
      const baseSlug = createSlug(params.business_name);
      if (!baseSlug) {
        return {
          content: [
            { type: "text", text: "Could not generate a valid slug from the business name." },
          ],
          isError: true,
        };
      }

      let finalSlug = baseSlug;
      let suffix = 0;
      while (true) {
        const candidate = suffix > 0 ? appendSlugSegment(baseSlug, suffix) : baseSlug;
        const slugCheck = await db
          .select({ id: vendors.id })
          .from(vendors)
          .where(eq(vendors.slug, candidate))
          .limit(1);
        if (slugCheck.length === 0) {
          finalSlug = candidate;
          break;
        }
        suffix++;
        if (suffix > 20) {
          return {
            content: [
              { type: "text", text: "Too many slug collisions. Try a more unique business name." },
            ],
            isError: true,
          };
        }
      }

      // Create placeholder user (vendor table requires userId FK)
      // OPE-835 — capped to RFC 5321's 64-octet local part. 12 of 7,105
      // vendor slugs cross it (longest local part 102), and the address
      // Cloudflare rejects is generated here.
      // OPE-1223 — a FREE address: a tombstone's owner row can still hold the
      // one this slug would give (the slug was renamed on merge, the email not).
      const placeholderEmail = await freePlaceholderEmail("pending+", finalSlug, async (email) => {
        const taken = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.email, email))
          .limit(1);
        return taken.length > 0;
      });
      const userId = crypto.randomUUID();

      await db.insert(users).values({
        id: userId,
        email: placeholderEmail,
        // OPE-292 — this is a placeholder OWNER row, not a registration.
        // Marked explicitly so user counts can exclude it without relying on
        // the `pending+` email convention, which nothing enforces.
        origin: "ingestion",
        role: "VENDOR",
      });

      // OPE-1090 — resolve the two vocabularies onto the columns.
      //
      // `create_vendor` and `update_vendor` write the SAME columns under
      // different parameter names, and nothing said so: `update_vendor` takes
      // city/state/vendor_type, `create_vendor` took location/type and had no
      // contact_name or social_links at all. A caller who used the sibling
      // tool's names — which is the obvious thing to do — got `created: true`
      // and a row with five NULLs, because Zod's default object behaviour
      // STRIPS unknown keys before the handler ever runs (verified against the
      // SDK's own normalizeObjectSchema → objectFromShape → z.object).
      //
      // city/state is what the by-state browse pages filter on, so the row was
      // invisible to every one of them and the call reported success.
      //
      // Canonical wins over the alias when both are sent; the alias is reported
      // back so the caller can stop using it.
      const aliasLoc = params.location
        ? parseLocation(params.location)
        : { city: null, state: null };
      const loc = {
        city: params.city ?? aliasLoc.city,
        state: params.state ?? aliasLoc.state,
      };
      // OPE-1113 — stored as the existing spelling of the same category.
      // OPE-1164 — plus the three axes; a description goes to products.
      const routed = await routeVendorCategoriesForWrite(db, {
        vendorType: params.vendor_type ?? params.type ?? null,
        sellsCategory: params.sells_category,
        businessSector: params.business_sector,
        vendorIdentity: params.vendor_identity,
      });
      const vendorType = routed.values.vendorType ?? null;

      const deprecatedAliases: string[] = [];
      if (params.location !== undefined) deprecatedAliases.push("location → city + state");
      if (params.type !== undefined) deprecatedAliases.push("type → vendor_type");

      // Create vendor record
      const vendorId = crypto.randomUUID();

      await db.insert(vendors).values({
        id: vendorId,
        userId,
        businessName: params.business_name,
        slug: finalSlug,
        vendorType,
        sellsCategory: routed.values.sellsCategory ?? null,
        businessSector: routed.values.businessSector ?? null,
        vendorIdentity: routed.values.vendorIdentity ?? null,
        description: params.description ?? null,
        products: mergeProductsJson(
          params.products ? JSON.stringify(params.products) : "[]",
          routed.productsToAdd
        ),
        website: params.website ?? null,
        contactEmail: params.contact_email ?? null,
        contactPhone: params.contact_phone ?? null,
        // OPE-1090 — previously unsettable at create; required a second call.
        contactName: params.contact_name ?? null,
        socialLinks: params.social_links ?? null,
        logoUrl: params.logo_url ?? null,
        // IMG1 §1b Phase 1 — focal point (clamped); omit when undefined
        // so the column DEFAULT (0.5) applies.
        ...(params.image_focal_x !== undefined && {
          imageFocalX: Math.max(0, Math.min(1, params.image_focal_x)),
        }),
        ...(params.image_focal_y !== undefined && {
          imageFocalY: Math.max(0, Math.min(1, params.image_focal_y)),
        }),
        city: loc.city,
        state: loc.state,
        // EH1 Phase 1 — hierarchy + relationship fields. Drizzle column
        // defaults handle the absent-key case (role='INDEPENDENT',
        // relationship_type='independent', display_override_permitted=0).
        ...(params.role !== undefined && { role: params.role }),
        ...(params.brand_parent_vendor_id !== undefined && {
          brandParentVendorId: params.brand_parent_vendor_id,
        }),
        ...(params.operator_parent_vendor_id !== undefined && {
          operatorParentVendorId: params.operator_parent_vendor_id,
        }),
        ...(params.relationship_type !== undefined && {
          relationshipType: params.relationship_type,
        }),
        ...(params.default_child_display !== undefined && {
          defaultChildDisplay: params.default_child_display,
        }),
        ...(params.display_override_permitted !== undefined && {
          displayOverridePermitted: params.display_override_permitted,
        }),
        ...(params.display_mode !== undefined && { displayMode: params.display_mode }),
      });

      await recomputeVendorCompleteness(db, vendorId);

      await logEnrichment(db, {
        targetType: "vendor",
        targetId: vendorId,
        source: "mcp_create",
        status: "success",
        actorUserId: auth.userId,
        notes: "MCP create_vendor",
      });

      // IndexNow: vendors have no status field — they're public on creation.
      if (env) {
        await triggerIndexNow(publicUrlFor("vendors", finalSlug), env, "vendor-create", {
          defer: params.defer_search_ping ?? true,
          db,
          entity: { type: "vendor", id: vendorId, slug: finalSlug, action: "create" },
        });
      }

      // OPE-1090 — report what LANDED, read back from the row, not what was
      // passed. The original response said only `created: true` + id + slug, so
      // a call that dropped five fields and a call that wrote them looked
      // identical to the caller. These are the fields that were silently
      // droppable, plus city/state because those drive the by-state browse.
      const [stored] = await db
        .select({
          city: vendors.city,
          state: vendors.state,
          vendorType: vendors.vendorType,
          contactName: vendors.contactName,
          socialLinks: vendors.socialLinks,
        })
        .from(vendors)
        .where(eq(vendors.id, vendorId))
        .limit(1);

      const warnings: Record<string, unknown> = {};
      if (deprecatedAliases.length > 0) {
        warnings.deprecated_params = deprecatedAliases;
      }
      // The specific trap that produced this ticket: a `location` with no comma
      // sets city and leaves state NULL, and state is the browse filter.
      if (!stored?.state) {
        warnings.no_state =
          "state is NULL — this vendor will not appear on any by-state browse page. Pass `state` (2-letter code).";
      }

      return {
        content: [
          jsonContent({
            created: true,
            vendor_id: vendorId,
            slug: finalSlug,
            business_name: params.business_name,
            stored: {
              city: stored?.city ?? null,
              state: stored?.state ?? null,
              vendor_type: stored?.vendorType ?? null,
              contact_name: stored?.contactName ?? null,
              social_links: stored?.socialLinks ?? null,
            },
            ...(Object.keys(warnings).length > 0 && { warnings }),
          }),
        ],
      };
    }
  );

  // ── update_vendor_status ───────────────────────────────────────
  server.tool(
    "update_vendor_status",
    "Change a vendor's application status, payment status, participation_type, or PUBLIC VISIBILITY on an event. " +
      "Set public_visible=false to keep a participation tracked internally but hidden from every public surface — the vendor still counts in the admin roster, coverage stats and analytics (OPE-316). " +
      "If no vendor-event link exists, creates one (upsert). Admin only.",
    {
      event_id: z.string().describe("Event ID"),
      vendor_id: z.string().describe("Vendor ID"),
      status: z.enum(VENDOR_STATUS_ENUM).optional().describe("New vendor application status"),
      payment_status: z.enum(PAYMENT_STATUS_ENUM).optional().describe("New payment status"),
      participation_type: z
        .enum(PARTICIPATION_TYPE_ENUM)
        .optional()
        .describe(
          "New participation mode. EXHIBITOR / SPONSOR_ONLY / SPONSOR_AND_EXHIBITOR. Public event page splits the vendor list by this field."
        ),
      // OPE-316 — the UPDATE path. `create_or_link_vendor` sets this at
      // creation, but the case the ticket exists for is a vendor ALREADY
      // linked who then asks to be hidden (the LeafFilter gemba), and there
      // was no way to flip an existing row. Live: 0 of 6,598 links were
      // hidden, so the capability had never been reachable for its own
      // motivating case.
      public_visible: z
        .boolean()
        .optional()
        .describe(
          "false = tracked but hidden from ALL public surfaces (event pages, rosters, JSON-LD). Still counted in admin views and coverage stats. Default true."
        ),
      defer_search_ping: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "REL4: defaults TRUE — queue the IndexNow ping to pending_search_pings (drained in one batched call by the hourly cron / flush_pending_search_pings) instead of firing inline. Pass false only when this single write needs immediate indexing."
        ),
    },
    async (params) => {
      if (
        !params.status &&
        !params.payment_status &&
        !params.participation_type &&
        params.public_visible === undefined
      ) {
        return {
          content: [
            {
              type: "text",
              text: "Provide at least one of status, payment_status, participation_type, or public_visible to update.",
            },
          ],
          isError: true,
        };
      }

      // Pre-fetch event slug so we can fire IndexNow after a transition into
      // the public vendor set (the public event page changes when the vendor
      // list grows).
      const eventSlugRows = await db
        .select({ slug: events.slug })
        .from(events)
        .where(eq(events.id, params.event_id))
        .limit(1);
      const eventSlug = eventSlugRows[0]?.slug;

      // Find the event-vendor record
      const rows = await db
        .select({
          id: eventVendors.id,
          status: eventVendors.status,
          paymentStatus: eventVendors.paymentStatus,
          participationType: eventVendors.participationType,
        })
        .from(eventVendors)
        .where(
          and(
            eq(eventVendors.eventId, params.event_id),
            eq(eventVendors.vendorId, params.vendor_id)
          )
        )
        .limit(1);

      // ── UPSERT: create vendor-event link if none exists ──
      if (rows.length === 0) {
        // Verify event exists
        const eventCheck = await db
          .select({ id: events.id, name: events.name })
          .from(events)
          .where(eq(events.id, params.event_id))
          .limit(1);
        if (eventCheck.length === 0) {
          return { content: [{ type: "text", text: "Event not found." }], isError: true };
        }

        // Verify vendor exists
        const vendorCheck = await db
          .select({ id: vendors.id, businessName: vendors.businessName })
          .from(vendors)
          .where(eq(vendors.id, params.vendor_id))
          .limit(1);
        if (vendorCheck.length === 0) {
          return { content: [{ type: "text", text: "Vendor not found." }], isError: true };
        }

        const newStatus = params.status ?? "INVITED";
        const newPaymentStatus = params.payment_status ?? "NOT_REQUIRED";
        const newParticipationType = params.participation_type ?? "EXHIBITOR";

        await db.insert(eventVendors).values({
          eventId: params.event_id,
          vendorId: params.vendor_id,
          status: newStatus,
          paymentStatus: newPaymentStatus,
          participationType: newParticipationType,
        });

        // Audit — UPSERT path (new event_vendors link)
        await db.insert(adminActions).values({
          action: "event_vendor.create",
          actorUserId: auth.userId,
          targetType: "event_vendor",
          targetId: `${params.event_id}:${params.vendor_id}`,
          payloadJson: JSON.stringify({
            event_id: params.event_id,
            vendor_id: params.vendor_id,
            status: newStatus,
            payment_status: newPaymentStatus,
          }),
          createdAt: new Date(),
        });

        if (env && PUBLIC_VENDOR_SET.has(newStatus) && eventSlug) {
          await triggerIndexNow(publicUrlFor("events", eventSlug), env, "event-vendor-link", {
            defer: params.defer_search_ping ?? true,
            db,
            entity: { type: "event", id: params.event_id, slug: eventSlug, action: "update" },
          });
        }

        return {
          content: [
            jsonContent({
              created: true,
              eventId: params.event_id,
              eventName: eventCheck[0].name,
              vendorId: params.vendor_id,
              vendorName: vendorCheck[0].businessName,
              status: newStatus,
              paymentStatus: newPaymentStatus,
            }),
          ],
        };
      }

      // ── UPDATE existing record ──
      const record = rows[0];
      const updates: Record<string, unknown> = {};
      const result: Record<string, unknown> = {
        updated: true,
        eventId: params.event_id,
        vendorId: params.vendor_id,
      };

      // Validate status transition
      if (params.status) {
        const allowed = VALID_TRANSITIONS[record.status];
        if (!allowed || !allowed.includes(params.status)) {
          return {
            content: [
              {
                type: "text",
                text: `Invalid transition: ${record.status} → ${params.status}. Allowed transitions from ${record.status}: ${(allowed || []).join(", ") || "none"}.`,
              },
            ],
            isError: true,
          };
        }

        updates.status = params.status;
        // OPE-1807 — decision time, read by the app's promoter-stats.ts. Status
        // changes only: stamping other edits would fake a slow response.
        updates.updatedAt = new Date();
        result.previousStatus = record.status;
        result.newStatus = params.status;
      }

      // Payment status — no transition validation, admin can set freely
      if (params.payment_status) {
        updates.paymentStatus = params.payment_status;
        result.previousPaymentStatus = record.paymentStatus;
        result.newPaymentStatus = params.payment_status;
      }

      // Participation type — also no transition validation; admin sets freely
      // since this is a description of the relationship, not a workflow stage.
      // OPE-316 — `!== undefined`, not truthiness: `false` is the whole point
      // of this parameter, and a truthy test would silently ignore every
      // request to HIDE a link while accepting every request to show one.
      if (params.public_visible !== undefined) {
        updates.publicVisible = params.public_visible;
        result.newPublicVisible = params.public_visible;
      }
      if (params.participation_type) {
        updates.participationType = params.participation_type;
        result.previousParticipationType = record.participationType;
        result.newParticipationType = params.participation_type;
      }

      await db.update(eventVendors).set(updates).where(eq(eventVendors.id, record.id));

      // Audit — UPDATE path (status and/or payment_status change)
      await db.insert(adminActions).values({
        action: "event_vendor.status_change",
        actorUserId: auth.userId,
        targetType: "event_vendor",
        targetId: `${params.event_id}:${params.vendor_id}`,
        payloadJson: JSON.stringify({
          event_id: params.event_id,
          vendor_id: params.vendor_id,
          previous_status: result.previousStatus,
          new_status: result.newStatus,
          previous_payment_status: result.previousPaymentStatus,
          new_payment_status: result.newPaymentStatus,
        }),
        createdAt: new Date(),
      });

      if (
        env &&
        params.status &&
        PUBLIC_VENDOR_SET.has(params.status) &&
        !PUBLIC_VENDOR_SET.has(record.status) &&
        eventSlug
      ) {
        await triggerIndexNow(publicUrlFor("events", eventSlug), env, "event-vendor-link", {
          defer: params.defer_search_ping ?? true,
          db,
          entity: { type: "event", id: params.event_id, slug: eventSlug, action: "status_change" },
        });
      }

      return { content: [jsonContent(result)] };
    }
  );

  // ── rescrape_events ─────────────────────────────────────────────
  server.tool(
    "rescrape_events",
    "Re-scrape specific events from their original source URLs to refresh descriptions, dates, images, and ticket URLs. Provide event IDs to re-scrape. Max 50 per request. Admin only.",
    {
      event_ids: z
        .array(z.string())
        .min(1)
        .max(50)
        .describe("Array of event IDs to re-scrape from their source URLs"),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [
            {
              type: "text",
              text: "Re-scrape is not configured. MAIN_APP_URL and INTERNAL_API_KEY must be set in the MCP server environment.",
            },
          ],
          isError: true,
        };
      }

      try {
        const response = await mainAppFetchUrl(
          env,
          `${env.MAIN_APP_URL}/api/admin/import/rescrape-events`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
            },
            body: JSON.stringify({ event_ids: params.event_ids }),
          }
        );

        if (!response.ok) {
          const errorData = (await response.json().catch(() => ({}))) as Record<string, string>;
          return {
            content: [
              {
                type: "text",
                text: `Re-scrape failed (${response.status}): ${errorData.error || response.statusText}`,
              },
            ],
            isError: true,
          };
        }

        const result = await response.json();
        return { content: [jsonContent(result)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Re-scrape request failed: ${error instanceof Error ? error.message : "Unknown error"}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── update_venue ──────────────────────────────────────────────
  server.tool(
    "update_venue",
    "Update venue fields (name, address, coordinates, etc.). Admin only.",
    {
      venue_id: z.string().describe("Venue ID (UUID)"),
      name: z
        .string()
        .transform(sanitizeProse)
        .optional()
        .describe("Venue name (also regenerates slug)"),
      address: z.string().optional().describe("Street address"),
      city: z.string().optional().describe("City"),
      state: z
        .string()
        .max(2)
        .optional()
        // OPE-643 — the description promised "2-letter code" and the schema
        // enforced nothing, on update_venue / update_vendor / create_promoter /
        // update_promoter. `create_venue` was the ONE writer that enforced
        // .min(1).max(2), and correspondingly `venues.state` holds zero non-US
        // values in prod while `vendors.state` holds "FINLAND". The gap between
        // a described contract and an enforced one is exactly the width of the
        // bad row. Format only — a valid 2-letter non-US code like "ON" stays
        // storable; whether it gets a browse facet is a separate vocabulary
        // decision, made in isBrowseStateCode().
        .describe("State (2-letter code)"),
      zip: z.string().optional().describe("ZIP code"),
      latitude: z.number().optional().describe("Latitude coordinate"),
      longitude: z.number().optional().describe("Longitude coordinate"),
      description: z.string().transform(sanitizeProse).optional().describe("Venue description"),
      capacity: z.number().int().optional().describe("Venue capacity"),
      website: z.string().optional().describe("Website URL"),
      contact_email: z.string().optional().describe("Contact email"),
      contact_phone: z.string().optional().describe("Contact phone"),
      image_url: z
        .string()
        .optional()
        // OPE-294 — a Google Places photo is dropped (treated as not provided),
        // so it can neither be written nor used to clear an existing image.
        .transform((u) => (withoutGooglePlacesPhoto(u) === null ? undefined : u))
        .describe("Venue image URL (Google Places photo URLs are ignored — OPE-294)"),
      // IMG1 §1b Phase 1 — per-image focal point for card crops.
      image_focal_x: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Horizontal focal point for card crops, 0–1. Default 0.5."),
      image_focal_y: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Vertical focal point for card crops, 0–1. Default 0.5."),
      status: z
        .enum(["ACTIVE", "INACTIVE", "FORMER"])
        .optional()
        .describe(
          "Venue status. FORMER = was a venue, no longer is (OPE-1180): needs use_ended_edtf, and is refused while any non-REJECTED event after the closure still references the venue."
        ),
      ...VENUE_LIFECYCLE_PARAMS,
      // OPE-1061 — the VENUE's own policy. Shown on the venue page only; never
      // an event's answer (an ag fair and a lawn craft fair share fairgrounds).
      pet_friendly: PET_FRIENDLY_PARAM,
      pet_friendly_evidence: PET_FRIENDLY_EVIDENCE_PARAM,
      defer_search_ping: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "REL4: defaults TRUE — the IndexNow ping is queued to pending_search_pings and drained in one batched call by the hourly cron, not fired inline. Pass false only when this single write needs immediate indexing."
        ),
    },
    async (params) => {
      const petRefusal = petFriendlyParamError(params.pet_friendly, params.pet_friendly_evidence);
      if (petRefusal) {
        return {
          content: [jsonContent({ error: "pet_friendly_evidence_required", message: petRefusal })],
          isError: true,
        };
      }
      const fieldMap: Array<{
        param: string;
        column: string;
        transform?: (v: any) => unknown;
      }> = [
        { param: "address", column: "address" },
        { param: "city", column: "city" },
        { param: "state", column: "state", transform: (v: string) => v.toUpperCase() },
        { param: "zip", column: "zip" },
        { param: "latitude", column: "latitude" },
        { param: "longitude", column: "longitude" },
        { param: "description", column: "description" },
        { param: "capacity", column: "capacity" },
        { param: "website", column: "website" },
        { param: "contact_email", column: "contactEmail" },
        { param: "contact_phone", column: "contactPhone" },
        { param: "image_url", column: "imageUrl" },
        // IMG1 §1b Phase 1 — clamp defense-in-depth.
        {
          param: "image_focal_x",
          column: "imageFocalX",
          transform: (v: number) => Math.max(0, Math.min(1, v)),
        },
        {
          param: "image_focal_y",
          column: "imageFocalY",
          transform: (v: number) => Math.max(0, Math.min(1, v)),
        },
        { param: "status", column: "status" },
        { param: "pet_friendly", column: "petFriendly" },
        // OPE-1180 — lifecycle. The derived use_ended_* bounds are set below.
        { param: "use_started_edtf", column: "useStartedEdtf" },
        { param: "use_ended_edtf", column: "useEndedEdtf" },
        { param: "current_state", column: "currentState" },
        { param: "current_use", column: "currentUse" },
        { param: "wikidata_qid", column: "wikidataQid" },
        { param: "nrhp_ref", column: "nrhpRef" },
      ];

      const updates: Record<string, unknown> = {};
      const requestedFields: string[] = [];

      for (const { param, column, transform } of fieldMap) {
        const value = (params as Record<string, unknown>)[param];
        if (value !== undefined) {
          updates[column] = transform ? transform(value) : value;
          requestedFields.push(param);
        }
      }

      if (params.name !== undefined) {
        updates.name = params.name;
        requestedFields.push("name");
      }

      if (requestedFields.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No fields provided to update. Supply at least one optional field.",
            },
          ],
          isError: true,
        };
      }

      // Fetch current venue
      const venueRows = await db
        .select()
        .from(venues)
        .where(eq(venues.id, params.venue_id))
        .limit(1);

      if (venueRows.length === 0) {
        return { content: [{ type: "text", text: "Venue not found." }], isError: true };
      }

      const venue = venueRows[0];

      // OPE-1180 — lifecycle validation against the row as it WILL be.
      const lifecycle = await applyVenueLifecycleUpdate(db, venue, params, updates);
      if (!lifecycle.ok) {
        return { content: [jsonContent(lifecycle.error)], isError: true };
      }

      // If name changed, regenerate slug with collision check.
      // OPE-1373 — shared resolver; its history INSERT commits in the same batch
      // as the UPDATE below, so the rename and its 301 land together.
      let slugRename: SlugRenamePlan | null = null;
      if (params.name !== undefined) {
        try {
          slugRename = await planSlugRename(db, "venue", {
            entityId: venue.id,
            currentSlug: venue.slug,
            seed: createSlug(params.name),
            changedBy: auth.userId,
          });
        } catch (err) {
          if (!(err instanceof SlugCollisionExhaustedError)) throw err;
          return {
            content: [{ type: "text", text: "Too many slug collisions. Try a more unique name." }],
            isError: true,
          };
        }
        if (slugRename) updates.slug = slugRename.nextSlug;
      }

      updates.updatedAt = new Date();

      // Capture previous values
      const previousValues: Record<string, unknown> = {};
      for (const field of requestedFields) {
        if (field === "name") {
          previousValues.name = venue.name;
          previousValues.slug = venue.slug;
          continue;
        }
        const mapping = fieldMap.find((f) => f.param === field);
        if (mapping) {
          previousValues[field] = (venue as Record<string, unknown>)[mapping.column];
        }
      }

      // SYN1 — venue correction fans out to every event at the venue (outbox
      // row + a single events-version bump), committed in the same batch.
      const venueSyndicationStmts = venueOutboxStatements(db, {
        venueId: venue.id,
        changedFields: Object.keys(updates),
        venue: {
          name: (updates.name as string) ?? venue.name,
          address: (updates.address as string) ?? venue.address,
          city: (updates.city as string) ?? venue.city,
          state: (updates.state as string) ?? venue.state,
          zip: (updates.zip as string) ?? venue.zip,
        },
      });
      // OPE-1651 — per-field history, committed in the same batch as the UPDATE.
      const venueHistoryStmts = fieldHistoryInserts(
        db,
        buildFieldHistoryRows({
          table: venues,
          entityType: "venue",
          entityId: venue.id,
          before: venue as unknown as Record<string, unknown>,
          patch: updates,
          actor: auth.userId,
          source: "mcp:update_venue",
        })
      );
      if (venueSyndicationStmts.length > 0) {
        await db.batch([
          db.update(venues).set(updates).where(eq(venues.id, venue.id)),
          ...(slugRename ? [slugRename.historyInsert] : []),
          ...venueSyndicationStmts,
          ...venueHistoryStmts,
        ] as unknown as Parameters<typeof db.batch>[0]);
        await enqueueSyndicationChange(env, { entityType: "venue", entityId: venue.id });
      } else if (slugRename || venueHistoryStmts.length > 0) {
        // OPE-495/OPE-1373 — the venue_slug_history row commits WITH the rename.
        await db.batch([
          db.update(venues).set(updates).where(eq(venues.id, venue.id)),
          ...(slugRename ? [slugRename.historyInsert] : []),
          ...venueHistoryStmts,
        ] as unknown as Parameters<typeof db.batch>[0]);
      } else {
        await db.update(venues).set(updates).where(eq(venues.id, venue.id));
      }

      // OPE-433 scope 5 — `update_venue` over MCP. An agent holding the admin
      // token can change a published venue, and before this there was nothing
      // separating that from a cron sweep or an importer — the three
      // indistinguishable candidates in the ticket's specimen.
      //
      // One record for both branches: the syndication fan-out changes how the
      // write is issued, not what changed.
      await recordMutation(db, {
        entityType: "venue",
        entityId: venue.id,
        verb: "update",
        actor: auth.userId ?? "mcp:update_venue",
        before: venue as unknown as Record<string, unknown>,
        after: updates,
        note: "mcp update_venue",
      });

      // OPE-1079 — a pin far from its own town silently breaks GPS photo
      // matching. Flag (admin_actions + warning), never block: this is also
      // the path a human uses to CORRECT a pin.
      let pinWarning: string | null = null;
      if (params.latitude !== undefined || params.longitude !== undefined) {
        const lat = (updates.latitude as number | null | undefined) ?? venue.latitude;
        const lng = (updates.longitude as number | null | undefined) ?? venue.longitude;
        if (typeof lat === "number" && typeof lng === "number") {
          const flagged = await flagVenuePinIfFarFromTown(db, {
            venueId: venue.id,
            city: (updates.city as string | undefined) ?? venue.city,
            state: (updates.state as string | undefined) ?? venue.state,
            lat,
            lng,
            source: "mcp:update_venue",
            actorUserId: auth.userId ?? null,
          });
          pinWarning = flagged?.warning ?? null;
        }
      }

      // OPE-1865 — purge the venue's page (old and new slug) and the venue
      // listings when it was or is now public. Event pages that show this venue
      // are left to the 5-minute TTL.
      if (
        env &&
        (venue.status === "ACTIVE" ||
          ((updates.status as string | undefined) ?? venue.status) === "ACTIVE")
      ) {
        await purgeEdgePages(
          env,
          purgeInputFor("venue", [venue.slug, updates.slug as string | undefined]),
          "update_venue"
        );
      }

      // IndexNow: distinguish first-publish (INACTIVE→ACTIVE) from material
      // edits on already-ACTIVE venues so analytics can attribute pings.
      if (env) {
        const wasActive = venue.status === "ACTIVE";
        const newStatus = (updates.status as string | undefined) ?? venue.status;
        const isActive = newStatus === "ACTIVE";
        let venueSource: string | null = null;
        if (!wasActive && isActive) {
          venueSource = "venue-activate";
        } else if (wasActive && isActive) {
          const materialFields = ["name", "address", "city", "state", "description"];
          if (requestedFields.some((f) => materialFields.includes(f))) {
            venueSource = "venue-update";
          }
        }
        if (venueSource) {
          const finalSlug = (updates.slug as string | undefined) ?? venue.slug;
          await triggerIndexNow(publicUrlFor("venues", finalSlug), env, venueSource, {
            defer: params.defer_search_ping ?? true,
            db,
            entity: {
              type: "venue",
              id: venue.id,
              slug: finalSlug,
              action: venueSource === "venue-activate" ? "status_change" : "update",
            },
          });
        }
      }

      const newValues: Record<string, unknown> = {};
      for (const field of requestedFields) {
        newValues[field] = (params as Record<string, unknown>)[field];
      }
      if (params.name !== undefined && updates.slug) {
        newValues.slug = updates.slug;
      }

      // OPE-1180 — one citation per lifecycle claim written.
      await writeVenueLifecycleCitations(db, venue.id, params, auth.userId);

      // OPE-1061 — evidence citation after the column write.
      const petFriendlyCitationId =
        params.pet_friendly !== undefined
          ? await writeVenuePetCitation(db, {
              venueId: venue.id,
              value: params.pet_friendly,
              evidence: params.pet_friendly_evidence,
              userId: auth.userId ?? null,
            })
          : undefined;

      return {
        content: [
          jsonContent({
            updated: true,
            venue: { id: venue.id, name: updates.name ?? venue.name },
            fieldsUpdated: requestedFields,
            previousValues,
            newValues,
            ...(lifecycle.notes.length > 0 ? { lifecycle_notes: lifecycle.notes } : {}),
            ...(petFriendlyCitationId !== undefined
              ? { pet_friendly_citation_id: petFriendlyCitationId }
              : {}),
            ...(pinWarning ? { pin_warning: pinWarning } : {}),
          }),
        ],
      };
    }
  );

  // ── create_venue ──────────────────────────────────────────────
  server.tool(
    "create_venue",
    "Create a new venue record. Returns the venue ID for use with update_event. Admin only.",
    {
      name: z.string().min(1).max(200).transform(sanitizeProse).describe("Venue name"),
      // OPE-1180 — blank allowed for a FORMER venue only (checked below).
      address: z.string().describe("Street address (may be blank only for status FORMER)"),
      city: z.string().min(1).describe("City"),
      state: z.string().min(1).max(2).describe("State (2-letter code)"),
      zip: z.string().describe("ZIP code (may be blank only for status FORMER)"),
      status: z
        .enum(["ACTIVE", "FORMER"])
        .optional()
        .default("ACTIVE")
        .describe(
          "ACTIVE (default) or FORMER — a venue that no longer exists as one (OPE-1180). FORMER needs use_ended_edtf + lifecycle_citation, is never auto-geocoded, and is not publicly served until the FORMER venue page ships."
        ),
      ...VENUE_LIFECYCLE_PARAMS,
      latitude: z.number().optional().describe("Latitude coordinate"),
      longitude: z.number().optional().describe("Longitude coordinate"),
      capacity: z.number().int().optional().describe("Venue capacity"),
      website: z.string().optional().describe("Website URL"),
      description: z.string().transform(sanitizeProse).optional().describe("Venue description"),
      contact_email: z.string().optional().describe("Contact email"),
      contact_phone: z.string().optional().describe("Contact phone"),
      image_url: z
        .string()
        .optional()
        // OPE-294 — a Google Places photo is dropped (treated as not provided),
        // so it can neither be written nor used to clear an existing image.
        .transform((u) => (withoutGooglePlacesPhoto(u) === null ? undefined : u))
        .describe("Venue image URL (Google Places photo URLs are ignored — OPE-294)"),
      // IMG1 §1b Phase 1 — per-image focal point. Applies to image_url.
      image_focal_x: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Horizontal focal point for card crops, 0–1. Default 0.5."),
      image_focal_y: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Vertical focal point for card crops, 0–1. Default 0.5."),
      defer_search_ping: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "REL4: defaults TRUE — the IndexNow ping is queued to pending_search_pings and drained in one batched call by the hourly cron, not fired inline. Pass false only when this single write needs immediate indexing."
        ),
    },
    async (params) => {
      // OPE-1180 — lifecycle checks before anything is written.
      const isFormer = params.status === "FORMER";
      if (!isFormer && (!params.address.trim() || !params.zip.trim())) {
        return {
          content: [
            jsonContent({
              error: "address_required",
              message: "address and zip are required; only a FORMER venue may leave them blank.",
            }),
          ],
          isError: true,
        };
      }
      if (
        (params.use_started_edtf?.trim() || params.use_ended_edtf?.trim()) &&
        !params.lifecycle_citation
      ) {
        return {
          content: [
            jsonContent({
              error: "lifecycle_citation_required",
              message:
                "use_started_edtf / use_ended_edtf are claims about the past; pass lifecycle_citation with the source that says so.",
            }),
          ],
          isError: true,
        };
      }
      const lifecycle = validateVenueLifecycle({
        status: params.status,
        useStartedEdtf: params.use_started_edtf?.trim() || null,
        useEndedEdtf: params.use_ended_edtf?.trim() || null,
      });
      if (!lifecycle.ok) {
        return {
          content: [jsonContent({ error: "invalid_lifecycle", message: lifecycle.error })],
          isError: true,
        };
      }

      // DQ2 (2026-06-04): coerce address-as-name BEFORE dedup. When
      // `params.name` is a bare street address or equals `params.address`,
      // derive a real name from city/state and shift the offending
      // string into address (if address was empty). Running this BEFORE
      // the dedup check ensures dedup sees the coerced name, so we
      // don't accidentally create another "Event venue in {City}, {State}"
      // duplicate alongside an existing one.
      const coerced = coerceVenueNameAtIngest({
        name: params.name,
        address: params.address,
        city: params.city,
        state: params.state,
      });
      const effectiveName = coerced.name;
      const effectiveAddress = coerced.address;

      // Warn on potential duplicate (same name + city + state)
      const dupeCheck = await db
        .select({ id: venues.id, slug: venues.slug })
        .from(venues)
        .where(
          and(
            eq(venues.name, effectiveName),
            eq(venues.city, params.city),
            sql`upper(${venues.state}) = upper(${params.state})`
          )
        )
        .limit(1);

      if (dupeCheck.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: `A venue named "${effectiveName}" already exists in ${params.city}, ${params.state} (slug: ${dupeCheck[0].slug}, id: ${dupeCheck[0].id}). Use update_venue to modify it, or choose a different name.`,
            },
          ],
          isError: true,
        };
      }

      // Generate unique slug
      const baseSlug = createSlug(effectiveName);
      if (!baseSlug) {
        return {
          content: [{ type: "text", text: "Could not generate a valid slug from the venue name." }],
          isError: true,
        };
      }

      let finalSlug = baseSlug;
      let suffix = 0;
      while (true) {
        const candidate = suffix > 0 ? appendSlugSegment(baseSlug, suffix) : baseSlug;
        const slugCheck = await db
          .select({ id: venues.id })
          .from(venues)
          .where(eq(venues.slug, candidate))
          .limit(1);
        if (slugCheck.length === 0) {
          finalSlug = candidate;
          break;
        }
        suffix++;
        if (suffix > 20) {
          return {
            content: [{ type: "text", text: "Too many slug collisions. Try a more unique name." }],
            isError: true,
          };
        }
      }

      const venueId = crypto.randomUUID();

      // OPE-433 scope 5 — who created this venue over MCP.
      await recordMutation(db, {
        entityType: "venue",
        entityId: venueId,
        verb: "create",
        actor: auth.userId ?? "mcp:create_venue",
        after: { name: effectiveName },
        note: "mcp create_venue",
      });
      await db.insert(venues).values({
        id: venueId,
        // DQ2-coerced values from above — never write back the raw
        // address-as-name if `coerced.wasCoerced` was true.
        name: effectiveName,
        slug: finalSlug,
        address: effectiveAddress,
        city: params.city,
        state: params.state.toUpperCase(),
        zip: params.zip,
        latitude: params.latitude ?? null,
        longitude: params.longitude ?? null,
        capacity: params.capacity ?? null,
        website: params.website ?? null,
        description: params.description ?? null,
        contactEmail: params.contact_email ?? null,
        contactPhone: params.contact_phone ?? null,
        imageUrl: params.image_url ?? null,
        // OPE-1180 — lifecycle.
        status: params.status,
        useStartedEdtf: params.use_started_edtf?.trim() || null,
        useEndedEdtf: params.use_ended_edtf?.trim() || null,
        useEndedEarliest: lifecycle.derived.useEndedEarliest,
        useEndedLatest: lifecycle.derived.useEndedLatest,
        currentState: params.current_state ?? null,
        currentUse: params.current_use ?? null,
        wikidataQid: params.wikidata_qid ?? null,
        nrhpRef: params.nrhp_ref ?? null,
        // IMG1 §1b Phase 1 — focal point (clamped); omit when undefined
        // so the column DEFAULT (0.5) applies.
        ...(params.image_focal_x !== undefined && {
          imageFocalX: Math.max(0, Math.min(1, params.image_focal_x)),
        }),
        ...(params.image_focal_y !== undefined && {
          imageFocalY: Math.max(0, Math.min(1, params.image_focal_y)),
        }),
      });

      await writeVenueLifecycleCitations(db, venueId, params, auth.userId);

      // IndexNow: venues created via this tool default to ACTIVE (public)
      // immediately, so ping right away. A FORMER venue is not served yet.
      if (env && !isFormer) {
        await triggerIndexNow(publicUrlFor("venues", finalSlug), env, "venue-create", {
          defer: params.defer_search_ping ?? true,
          db,
          entity: { type: "venue", id: venueId, slug: finalSlug, action: "create" },
        });
      }

      // OPE-408 — geocode at creation.
      //
      // `create_venue` accepts latitude/longitude as OPTIONAL inputs and derives
      // nothing, and every real caller (email submission, scrape, JSON-LD
      // harvest) has a street address and no coordinates — so every venue born
      // here started NULL. Skip the round-trip when the caller supplied a pin.
      //
      // OPE-1180 — never for a FORMER venue: with no real address the geocoder
      // can only offer a city centroid, which is exactly the fabricated
      // "Montpelier Fairgrounds" pin. A FORMER site is placed by hand or not at all.
      //
      // OPE-408 (10-04) — the verdict is RETURNED and a refusal RECORDED. It used
      // to be discarded: `dd7c30cb` was refused, the session never saw it, and
      // an event created there 20s later lost seven on-site photos the next day.
      let geocode: NewVenueGeocodeVerdict;
      if (isFormer) {
        geocode = {
          pinned: params.latitude != null && params.longitude != null,
          status: "skipped-former",
          reason: "FORMER venues are never auto-geocoded (OPE-1180)",
          candidate: null,
        };
      } else if (params.latitude != null && params.longitude != null) {
        geocode = { pinned: true, status: "caller-supplied", reason: null, candidate: null };
        // OPE-1079 — a caller-supplied pin gets the same town sanity check
        // the geocoder's does. Flag only.
        const flagged = await flagVenuePinIfFarFromTown(db, {
          venueId,
          city: params.city,
          state: params.state,
          lat: params.latitude,
          lng: params.longitude,
          source: "mcp:create_venue",
          actorUserId: auth.userId ?? null,
        });
        if (flagged) geocode.pinWarning = flagged.warning;
      } else {
        geocode = await geocodeNewVenueViaMainApp(env, venueId);
        await recordNewVenueGeocodeRefusal(
          db,
          venueId,
          geocode,
          "mcp:create_venue",
          auth.userId ?? null
        );
      }

      return {
        content: [
          jsonContent({
            created: true,
            venue_id: venueId,
            slug: finalSlug,
            name: params.name,
            location: `${params.city}, ${params.state.toUpperCase()}`,
            status: params.status,
            geocode,
            ...(geocode.pinWarning ? { pin_warning: geocode.pinWarning } : {}),
            ...(geocode.pinned || isFormer
              ? {}
              : {
                  warning:
                    `Venue saved WITHOUT a map pin (${geocode.status}: ${geocode.reason}). ` +
                    "Photo intake matches by GPS, so on-site photos cannot attach to events here until it is pinned. " +
                    (geocode.candidate
                      ? `Google's candidate: "${geocode.candidate}" — if that is this venue, run venues_geocode with force: true.`
                      : "Correct the address, or set latitude/longitude with update_venue."),
                }),
          }),
        ],
      };
    }
  );

  // ── delete_venue ──────────────────────────────────────────────
  server.tool(
    "delete_venue",
    "Delete a venue. Refuses if any events reference this venue — reassign or delete those first. Admin only.",
    {
      venue_id: z.string().uuid().describe("Venue ID to delete"),
    },
    async ({ venue_id }) => {
      const venue = await db
        .select({ id: venues.id, name: venues.name, slug: venues.slug })
        .from(venues)
        .where(eq(venues.id, venue_id))
        .limit(1);

      if (venue.length === 0) {
        return {
          content: [{ type: "text", text: `Venue ${venue_id} not found.` }],
          isError: true,
        };
      }

      const attachedEvents = await db
        .select({ id: events.id, name: events.name, slug: events.slug })
        .from(events)
        .where(eq(events.venueId, venue_id))
        .limit(10);

      if (attachedEvents.length > 0) {
        return {
          content: [
            jsonContent({
              deleted: false,
              venue_id,
              reason:
                "Venue has attached events. Reassign their venue_id (or mark them is_statewide + clear venue_id) before deleting this venue.",
              attached_events: attachedEvents,
            }),
          ],
          isError: true,
        };
      }

      // OPE-433 scope 5 — recorded BEFORE the delete; afterwards there is
      // nothing left to describe.
      await recordMutation(db, {
        entityType: "venue",
        entityId: venue_id,
        verb: "delete",
        actor: auth.userId ?? "mcp:delete_venue",
        note: "mcp delete_venue",
      });
      await db.delete(venues).where(eq(venues.id, venue_id));

      return {
        content: [
          jsonContent({
            deleted: true,
            venue_id,
            name: venue[0].name,
            slug: venue[0].slug,
          }),
        ],
      };
    }
  );

  // ── delete_vendor ─────────────────────────────────────────────
  // Soft-delete primitive with optional 301 redirect to a canonical
  // replacement. Most cleanups are duplicate-vendor consolidations where
  // we want to redirect (not destroy) inbound links — that's the default
  // mode="soft" path. mode="hard" purges immediately and is reserved for
  // the post-grace-window or force=true cases. Delegates to main app
  // (DELETE /api/admin/vendors/[id]) via INTERNAL_API_KEY (mirrors
  // delete_blog_post pattern).
  server.tool(
    "delete_vendor",
    "Soft-delete a vendor (default) with optional 301 redirect to a canonical replacement. Refuses if vendor has active event commitments, active Enhanced Profile, or active user claim — force=true overrides with required reason. mode='hard' purges immediately and requires either an existing soft-delete >30 days old OR force=true. Admin only.",
    {
      vendor_id: z.string().uuid().describe("Vendor ID to delete"),
      mode: z
        .enum(["soft", "hard"])
        .optional()
        .describe(
          "'soft' (default) flips deleted_at and 301-redirects (if redirect target set). 'hard' purges immediately."
        ),
      redirect_to_vendor_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          "Optional canonical-vendor ID to 301-redirect to. Most duplicate cleanups use this."
        ),
      rewrite_blog_links: z
        .boolean()
        .optional()
        .describe(
          "Default false. When true and redirect_to_vendor_id is set, content_links rows pointing at the deleted vendor get re-pointed at the redirect target. Destructive (irreversible)."
        ),
      force: z
        .boolean()
        .optional()
        .describe(
          "Default false. When true, overrides the three refuse conditions (active events / Enhanced Profile / claim). Requires reason."
        ),
      reason: z
        .string()
        .min(10)
        .max(500)
        .optional()
        .describe(
          "Required when force=true. Free-text rationale logged to admin_actions for audit review."
        ),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [
            {
              type: "text",
              text: "delete_vendor requires MAIN_APP_URL and INTERNAL_API_KEY to be configured.",
            },
          ],
          isError: true,
        };
      }
      try {
        const { vendor_id, ...body } = params;
        const response = await mainAppFetchUrl(
          env,
          `${env.MAIN_APP_URL}/api/admin/vendors/${encodeURIComponent(vendor_id)}`,
          {
            method: "DELETE",
            headers: {
              "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          }
        );
        const responseBody = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (!response.ok) {
          return {
            content: [jsonContent({ ...responseBody, http_status: response.status })],
            isError: true,
          };
        }
        return { content: [jsonContent(responseBody)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `delete_vendor failed: ${error instanceof Error ? error.message : "Unknown error"}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── undelete_vendor ───────────────────────────────────────────
  server.tool(
    "undelete_vendor",
    "Undo a soft-delete. Clears deleted_at; vendor reappears in sitemap, listings, event vendor lists. Does NOT clear redirect_to_vendor_id (admin can clear separately by passing redirect_to_vendor_id: null via update_vendor, or leave it for the case where you intentionally want both the original and the redirect-target to coexist). IndexNow ping fires so search engines re-discover. Admin only.",
    {
      vendor_id: z.string().uuid().describe("Vendor ID to undelete"),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [
            {
              type: "text",
              text: "undelete_vendor requires MAIN_APP_URL and INTERNAL_API_KEY to be configured.",
            },
          ],
          isError: true,
        };
      }
      try {
        const response = await mainAppFetchUrl(
          env,
          `${env.MAIN_APP_URL}/api/admin/vendors/${encodeURIComponent(params.vendor_id)}/undelete`,
          {
            method: "POST",
            headers: {
              "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
              "Content-Type": "application/json",
            },
          }
        );
        const responseBody = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (!response.ok) {
          return {
            content: [jsonContent({ ...responseBody, http_status: response.status })],
            isError: true,
          };
        }
        return { content: [jsonContent(responseBody)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `undelete_vendor failed: ${error instanceof Error ? error.message : "Unknown error"}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── update_vendor ─────────────────────────────────────────────
  server.tool(
    "update_vendor",
    "Update any vendor's profile fields. Admin only.",
    {
      vendor_id: z.string().describe("Vendor ID (UUID)"),
      business_name: z
        .string()
        .transform(sanitizeProse)
        .optional()
        .describe("Business name (also regenerates slug)"),
      vendor_type: z.string().transform(sanitizeProse).optional().describe("Vendor category"),
      // OPE-1164 — the three category axes vendor_type conflates. A long
      // description in any of them goes to products, never a new category.
      sells_category: z
        .string()
        .max(100)
        .transform(sanitizeProse)
        .optional()
        .describe("What they sell (one short primary category, e.g. 'Jewelry')"),
      business_sector: z
        .string()
        .max(100)
        .transform(sanitizeProse)
        .optional()
        .describe("What kind of business (one short value, e.g. 'Brewery', 'Marine')"),
      vendor_identity: z
        .string()
        .max(100)
        .transform(sanitizeProse)
        .optional()
        .describe("Who they are (one short value, e.g. 'Artist', 'Nonprofit')"),
      description: z.string().transform(sanitizeProse).optional().describe("Business description"),
      products: z
        .array(z.string().transform(sanitizeProse))
        .optional()
        .describe("Products/services list"),
      website: z.string().optional().describe("Website URL"),
      contact_name: z.string().optional().describe("Contact person name"),
      contact_email: z.string().optional().describe("Contact email"),
      contact_phone: z.string().optional().describe("Contact phone"),
      city: z.string().optional().describe("City"),
      state: z
        .string()
        .max(2)
        .optional()
        // OPE-643 — the description promised "2-letter code" and the schema
        // enforced nothing, on update_venue / update_vendor / create_promoter /
        // update_promoter. `create_venue` was the ONE writer that enforced
        // .min(1).max(2), and correspondingly `venues.state` holds zero non-US
        // values in prod while `vendors.state` holds "FINLAND". The gap between
        // a described contract and an enforced one is exactly the width of the
        // bad row. Format only — a valid 2-letter non-US code like "ON" stays
        // storable; whether it gets a browse facet is a separate vocabulary
        // decision, made in isBrowseStateCode().
        .describe("State (2-letter code)"),
      address: z.string().optional().describe("Street address"),
      zip: z.string().optional().describe("ZIP code"),
      logo_url: logoUrlParam.describe(
        "Logo image URL. Must point at an image file (.jpg/.png/.webp) or a known image CDN — a Facebook/Instagram/Etsy page URL is rejected."
      ),
      // IMG1 §1b Phase 1 — per-image focal point. Applies to logo_url.
      image_focal_x: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Horizontal focal point for logo crops, 0–1. Default 0.5."),
      image_focal_y: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Vertical focal point for logo crops, 0–1. Default 0.5."),
      social_links: z.string().optional().describe("Social media links (JSON string)"),
      verified: z.boolean().optional().describe("Verified status"),
      commercial: z.boolean().optional().describe("Commercial vendor flag"),
      can_self_confirm: z
        .boolean()
        .optional()
        .describe("Whether vendor can auto-confirm applications"),
      // Enhanced Profile (round-3) — most callers use set_enhanced_profile for
      // activation; these params are escape hatches for one-off adjustments.
      enhanced_profile: z
        .boolean()
        .optional()
        .describe("Enhanced Profile flag (paid tier). Prefer set_enhanced_profile for activation."),
      enhanced_profile_expires_at: z
        .string()
        .optional()
        .describe("Enhanced Profile expiry as ISO 8601 string"),
      gallery_images: z
        .array(
          z.object({
            url: z.string(),
            alt: z.string().transform(sanitizeProse),
            caption: z.string().transform(sanitizeProse).optional(),
          })
        )
        .max(2)
        .optional()
        .describe("Gallery images (max 2). Each: {url, alt, caption?}"),
      slug: z
        .string()
        .optional()
        .describe(
          "Custom slug. Setting this writes a vendor_slug_history row for 301-redirect from old slug."
        ),
      featured_priority: z
        .number()
        .int()
        .optional()
        .describe("Featured rotation pin override; 0 = participate in shuffle, >0 = pinned high."),
      // EH1 Phase 1 (drizzle/0106 + 0107) — hierarchy + relationship fields.
      // Patch-only semantics: omitted params don't blank existing values.
      // Prefer the three audited admin tools (set_vendor_relationship,
      // set_vendor_display_policy, set_vendor_alias) when their richer
      // validation + audit log matters; this surface is the escape hatch
      // for one-off adjustments.
      role: z
        .enum(["NATIONAL", "LOCAL_OFFICE", "INDEPENDENT"])
        .optional()
        .describe("Hierarchy role: NATIONAL parent brand, LOCAL_OFFICE child, or INDEPENDENT."),
      brand_parent_vendor_id: z
        .string()
        .nullable()
        .optional()
        .describe("Brand-parent vendor id (the consumer-facing brand). Null clears."),
      operator_parent_vendor_id: z
        .string()
        .nullable()
        .optional()
        .describe("Operator-parent vendor id (contracts/billing entity). Null clears."),
      alias_of_vendor_id: z
        .string()
        .nullable()
        .optional()
        .describe(
          "Mark this row as an alias of the given canonical vendor id. Null clears. Prefer set_vendor_alias to also repoint events."
        ),
      relationship_type: z
        .enum([
          "branch",
          "franchise",
          "dealer",
          "member",
          "agent",
          "employee_branch",
          "government",
          "independent",
        ])
        .optional()
        .describe("8-shape relationship typology. Defaults to 'independent'."),
      default_child_display: z
        .enum(["self", "brand_parent", "both"])
        .nullable()
        .optional()
        .describe(
          "Brand-parent's default for its offices' display target. Only meaningful on NATIONAL rows."
        ),
      display_override_permitted: z
        .boolean()
        .optional()
        .describe("Parent-controlled gate — only meaningful on LOCAL_OFFICE rows."),
      display_mode: z
        .enum(["inherit", "self", "brand_parent", "operator_parent", "both"])
        .nullable()
        .optional()
        .describe(
          "Office's display preference. Only honored when display_override_permitted=true and mode != 'inherit'."
        ),
      defer_search_ping: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "REL4: defaults TRUE — the IndexNow ping is queued to pending_search_pings and drained in one batched call by the hourly cron, not fired inline. Pass false only when this single write needs immediate indexing."
        ),
    },
    async (params) => {
      const fieldMap: Array<{
        param: string;
        column: string;
        transform?: (v: any) => unknown;
      }> = [
        { param: "vendor_type", column: "vendorType" },
        { param: "description", column: "description" },
        { param: "products", column: "products", transform: (v: string[]) => JSON.stringify(v) },
        { param: "website", column: "website" },
        { param: "contact_name", column: "contactName" },
        { param: "contact_email", column: "contactEmail" },
        { param: "contact_phone", column: "contactPhone" },
        { param: "city", column: "city" },
        { param: "state", column: "state", transform: (v: string) => v.toUpperCase() },
        { param: "address", column: "address" },
        { param: "zip", column: "zip" },
        { param: "logo_url", column: "logoUrl" },
        // IMG1 §1b Phase 1 — clamp defense-in-depth.
        {
          param: "image_focal_x",
          column: "imageFocalX",
          transform: (v: number) => Math.max(0, Math.min(1, v)),
        },
        {
          param: "image_focal_y",
          column: "imageFocalY",
          transform: (v: number) => Math.max(0, Math.min(1, v)),
        },
        { param: "social_links", column: "socialLinks" },
        { param: "verified", column: "verified" },
        { param: "commercial", column: "commercial" },
        { param: "can_self_confirm", column: "canSelfConfirm" },
        { param: "enhanced_profile", column: "enhancedProfile" },
        {
          param: "enhanced_profile_expires_at",
          column: "enhancedProfileExpiresAt",
          transform: (v: string) => new Date(v),
        },
        {
          param: "gallery_images",
          column: "galleryImages",
          transform: (v: unknown) => JSON.stringify(v),
        },
        { param: "featured_priority", column: "featuredPriority" },
        // EH1 Phase 1 — hierarchy + relationship fields.
        { param: "role", column: "role" },
        { param: "brand_parent_vendor_id", column: "brandParentVendorId" },
        { param: "operator_parent_vendor_id", column: "operatorParentVendorId" },
        { param: "alias_of_vendor_id", column: "aliasOfVendorId" },
        { param: "relationship_type", column: "relationshipType" },
        { param: "default_child_display", column: "defaultChildDisplay" },
        { param: "display_override_permitted", column: "displayOverridePermitted" },
        { param: "display_mode", column: "displayMode" },
      ];

      const updates: Record<string, unknown> = {};
      const requestedFields: string[] = [];

      for (const { param, column, transform } of fieldMap) {
        const value = (params as Record<string, unknown>)[param];
        if (value !== undefined) {
          updates[column] = transform ? transform(value) : value;
          requestedFields.push(param);
        }
      }

      // OPE-1113 — one spelling per category (async, so not a fieldMap transform).
      // OPE-1164 — the same for the three axes; a description in any of them is
      // appended to products (after the vendor row is read) instead of stored.
      const routedCategories = await routeVendorCategoriesForWrite(db, {
        ...(params.vendor_type !== undefined ? { vendorType: params.vendor_type } : {}),
        ...(params.sells_category !== undefined ? { sellsCategory: params.sells_category } : {}),
        ...(params.business_sector !== undefined ? { businessSector: params.business_sector } : {}),
        ...(params.vendor_identity !== undefined ? { vendorIdentity: params.vendor_identity } : {}),
      });
      delete updates.vendorType;
      Object.assign(updates, routedCategories.values);
      for (const p of ["sells_category", "business_sector", "vendor_identity"] as const) {
        if (params[p] !== undefined) requestedFields.push(p);
      }

      if (params.business_name !== undefined) {
        updates.businessName = params.business_name;
        requestedFields.push("business_name");
      }

      if (params.slug !== undefined) {
        requestedFields.push("slug");
      }

      if (requestedFields.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No fields provided to update. Supply at least one optional field.",
            },
          ],
          isError: true,
        };
      }

      // Fetch current vendor
      const vendorRows = await db
        .select()
        .from(vendors)
        .where(eq(vendors.id, params.vendor_id))
        .limit(1);

      if (vendorRows.length === 0) {
        return { content: [{ type: "text", text: "Vendor not found." }], isError: true };
      }

      const vendor = vendorRows[0];

      // OPE-1164 — a description sent as a category lands in products.
      if (routedCategories.productsToAdd.length > 0) {
        updates.products = mergeProductsJson(
          (updates.products as string | undefined) ?? vendor.products,
          routedCategories.productsToAdd
        );
      }

      // If a custom slug was explicitly provided, it takes priority over the
      // auto-generated slug from business_name. Both paths run through the
      // collision check + write a vendor_slug_history row when the slug
      // actually changes.
      const explicitSlug = params.slug;
      const slugSeed =
        explicitSlug !== undefined
          ? createSlug(explicitSlug)
          : params.business_name !== undefined
            ? createSlug(params.business_name)
            : null;

      // OPE-1373 — shared resolver; history INSERT batched with the UPDATE.
      let slugRename: SlugRenamePlan | null = null;
      try {
        slugRename = await planSlugRename(db, "vendor", {
          entityId: vendor.id,
          currentSlug: vendor.slug,
          seed: slugSeed,
          changedBy: auth.userId,
        });
      } catch (err) {
        if (!(err instanceof SlugCollisionExhaustedError)) throw err;
        return {
          content: [{ type: "text", text: "Too many slug collisions. Try a more unique name." }],
          isError: true,
        };
      }
      if (slugRename) updates.slug = slugRename.nextSlug;

      updates.updatedAt = new Date();

      // Capture previous values
      const previousValues: Record<string, unknown> = {};
      for (const field of requestedFields) {
        if (field === "business_name") {
          previousValues.business_name = vendor.businessName;
          previousValues.slug = vendor.slug;
          continue;
        }
        const mapping = fieldMap.find((f) => f.param === field);
        if (mapping) {
          previousValues[field] = (vendor as Record<string, unknown>)[mapping.column];
        }
      }

      // Slug change: the old→new vendor_slug_history row (301s on /vendors/[slug])
      // commits in the same batch as the rename.
      // OPE-1651 — per-field history, committed in the same batch as the UPDATE.
      const historyStmts = fieldHistoryInserts(
        db,
        buildFieldHistoryRows({
          table: vendors,
          entityType: "vendor",
          entityId: vendor.id,
          before: vendor as unknown as Record<string, unknown>,
          patch: updates,
          actor: auth.userId,
          source: "mcp:update_vendor",
        })
      );
      if (slugRename || historyStmts.length > 0) {
        await db.batch([
          db.update(vendors).set(updates).where(eq(vendors.id, vendor.id)),
          ...(slugRename ? [slugRename.historyInsert] : []),
          ...historyStmts,
        ] as unknown as Parameters<typeof db.batch>[0]);
      } else {
        await db.update(vendors).set(updates).where(eq(vendors.id, vendor.id));
      }

      await recomputeVendorCompleteness(db, vendor.id);

      await logEnrichment(db, {
        targetType: "vendor",
        targetId: vendor.id,
        source: "manual_admin",
        status: "success",
        actorUserId: auth.userId,
        fieldsChanged: Object.keys(updates).filter((k) => k !== "updatedAt"),
        notes: "MCP update_vendor",
      });

      // OPE-1865 — purge the vendor's page (old and new slug) and the vendor
      // listings. Vendor rows carry no publication status, so every edit can
      // show on the public profile.
      if (env) {
        await purgeEdgePages(
          env,
          purgeInputFor("vendor", [vendor.slug, updates.slug as string | undefined]),
          "update_vendor"
        );
      }

      // IndexNow: ping when fields rendered on the public vendor page change.
      // The material list now includes Enhanced Profile fields (round-3) since
      // those changes affect what gets rendered on the public profile (gallery,
      // verified badge, contact form vs raw email).
      if (env) {
        const materialFields = [
          "business_name",
          "vendor_type",
          "description",
          "products",
          "city",
          "state",
          "enhanced_profile",
          "gallery_images",
          "slug",
        ];
        if (requestedFields.some((f) => materialFields.includes(f))) {
          const finalSlug = (updates.slug as string | undefined) ?? vendor.slug;
          await triggerIndexNow(publicUrlFor("vendors", finalSlug), env, "vendor-update", {
            defer: params.defer_search_ping ?? true,
            db,
            entity: { type: "vendor", id: vendor.id, slug: finalSlug, action: "update" },
          });
        }
      }

      const newValues: Record<string, unknown> = {};
      for (const field of requestedFields) {
        newValues[field] = (params as Record<string, unknown>)[field];
      }
      if (params.business_name !== undefined && updates.slug) {
        newValues.slug = updates.slug;
      }

      return {
        content: [
          jsonContent({
            updated: true,
            vendor: { id: vendor.id, businessName: updates.businessName ?? vendor.businessName },
            fieldsUpdated: requestedFields,
            previousValues,
            newValues,
          }),
        ],
      };
    }
  );

  // ── set_enhanced_profile ──────────────────────────────────────
  // One-shot activate / deactivate for the Enhanced Profile paid tier.
  // Activation: flag=1, verified=1, started_at (only if not already set),
  //   expires_at = now + duration_days, optional custom_slug change.
  // Deactivation: sets expires_at=now to start the 30-day grace; the daily
  //   sweep endpoint flips the flag. Does NOT immediately remove enhanced
  //   features — that's the spec's intent so customers don't lose their
  //   site presence the moment a payment lapses.
  server.tool(
    "set_enhanced_profile",
    "Activate or deactivate Enhanced Profile (paid tier) for a vendor. Activation sets enhanced_profile=1, verified=1, expires_at = now + duration_days. Deactivation sets expires_at=now to start the 30-day grace period (the daily sweep endpoint flips the flag). Optionally sets a custom slug, which writes a vendor_slug_history row. Admin only.",
    {
      vendor_id: z.string().describe("Vendor ID (UUID)"),
      active: z
        .boolean()
        .describe("true = activate, false = start grace period (no immediate flag flip)"),
      duration_days: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Activation duration in days. Default 365."),
      custom_slug: z
        .string()
        .optional()
        .describe("Optional custom slug (e.g. branded URL). Triggers vendor_slug_history row."),
      defer_search_ping: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "REL4: defaults TRUE — the IndexNow ping is queued to pending_search_pings and drained in one batched call by the hourly cron, not fired inline. Pass false only when this single write needs immediate indexing."
        ),
    },
    async (params) => {
      const vendorRows = await db
        .select()
        .from(vendors)
        .where(eq(vendors.id, params.vendor_id))
        .limit(1);

      if (vendorRows.length === 0) {
        return { content: [{ type: "text", text: "Vendor not found." }], isError: true };
      }
      const vendor = vendorRows[0];
      const now = new Date();
      const updates: Record<string, unknown> = { updatedAt: now };

      if (params.active) {
        const durationDays = params.duration_days ?? 365;
        updates.enhancedProfile = true;
        updates.verified = true;
        updates.enhancedProfileExpiresAt = new Date(now.getTime() + durationDays * 86400000);
        // Preserve started_at across off→on cycles: only stamp on initial activation.
        if (!vendor.enhancedProfileStartedAt) {
          updates.enhancedProfileStartedAt = now;
        }
      } else {
        // Soft-deactivate: start the grace period.
        updates.enhancedProfileExpiresAt = now;
      }

      // Custom slug handling — same shape as update_vendor's slug logic.
      // OPE-1373 — shared resolver; history INSERT batched with the UPDATE.
      let slugRename: SlugRenamePlan | null = null;
      if (params.custom_slug && params.custom_slug !== vendor.slug) {
        try {
          slugRename = await planSlugRename(db, "vendor", {
            entityId: vendor.id,
            currentSlug: vendor.slug,
            seed: createSlug(params.custom_slug),
            changedBy: auth.userId,
            changedAt: now,
          });
        } catch (err) {
          if (!(err instanceof SlugCollisionExhaustedError)) throw err;
          return {
            content: [
              { type: "text", text: "Too many slug collisions on the requested custom slug." },
            ],
            isError: true,
          };
        }
        if (slugRename) updates.slug = slugRename.nextSlug;
      }
      const slugChanged = slugRename
        ? { from: slugRename.previousSlug, to: slugRename.nextSlug }
        : null;

      // OPE-1651 — per-field history, committed in the same batch as the UPDATE.
      const historyStmts = fieldHistoryInserts(
        db,
        buildFieldHistoryRows({
          table: vendors,
          entityType: "vendor",
          entityId: vendor.id,
          before: vendor as unknown as Record<string, unknown>,
          patch: updates,
          actor: auth.userId,
          source: "mcp:set_enhanced_profile",
        })
      );
      if (slugRename || historyStmts.length > 0) {
        await db.batch([
          db.update(vendors).set(updates).where(eq(vendors.id, vendor.id)),
          ...(slugRename ? [slugRename.historyInsert] : []),
          ...historyStmts,
        ] as unknown as Parameters<typeof db.batch>[0]);
      } else {
        await db.update(vendors).set(updates).where(eq(vendors.id, vendor.id));
      }

      await recomputeVendorCompleteness(db, vendor.id);

      await logEnrichment(db, {
        targetType: "vendor",
        targetId: vendor.id,
        source: "manual_admin",
        status: "success",
        actorUserId: auth.userId,
        fieldsChanged: Object.keys(updates).filter((k) => k !== "updatedAt"),
        notes: "MCP update_vendor_status",
      });

      // Audit log row — captures the lifecycle transition for later analysis.
      await db.insert(adminActions).values({
        action: params.active ? "enhanced_profile.activate" : "enhanced_profile.expire_set",
        actorUserId: auth.userId,
        targetType: "vendor",
        targetId: vendor.id,
        payloadJson: JSON.stringify({
          duration_days: params.duration_days,
          slug_changed: slugChanged,
          previous_expires_at: vendor.enhancedProfileExpiresAt,
        }),
        createdAt: now,
      });

      // IndexNow: this is a material change either way (profile content
      // visibility flips or expires_at shifts), so always ping.
      if (env) {
        const finalSlug = (updates.slug as string | undefined) ?? vendor.slug;
        await triggerIndexNow(publicUrlFor("vendors", finalSlug), env, "vendor-update", {
          defer: params.defer_search_ping ?? true,
          db,
          entity: { type: "vendor", id: vendor.id, slug: finalSlug, action: "status_change" },
        });
      }

      return {
        content: [
          jsonContent({
            updated: true,
            vendor: { id: vendor.id, businessName: vendor.businessName },
            active: params.active,
            enhancedProfile: updates.enhancedProfile ?? vendor.enhancedProfile,
            expiresAt: (updates.enhancedProfileExpiresAt as Date).toISOString(),
            slugChanged,
          }),
        ],
      };
    }
  );

  // ── create_promoter ────────────────────────────────────────────
  server.tool(
    "create_promoter",
    "Create a new promoter (event organizer) on the platform. Returns the promoter ID for use with update_event to link events. Admin only.",
    {
      name: z
        .string()
        .min(1)
        .max(200)
        .transform(sanitizeProse)
        .describe("Company/organization name"),
      website: z.string().optional().describe("Promoter website URL"),
      description: z
        .string()
        .max(500)
        .transform(sanitizeProse)
        .optional()
        .describe("Promoter description"),
      city: z.string().optional().describe("City"),
      state: z
        .string()
        .max(2)
        .optional()
        // OPE-643 — the description promised "2-letter code" and the schema
        // enforced nothing, on update_venue / update_vendor / create_promoter /
        // update_promoter. `create_venue` was the ONE writer that enforced
        // .min(1).max(2), and correspondingly `venues.state` holds zero non-US
        // values in prod while `vendors.state` holds "FINLAND". The gap between
        // a described contract and an enforced one is exactly the width of the
        // bad row. Format only — a valid 2-letter non-US code like "ON" stays
        // storable; whether it gets a browse facet is a separate vocabulary
        // decision, made in isBrowseStateCode().
        .describe("State (2-letter code)"),
      contact_email: z.string().optional().describe("Primary contact email address"),
      contact_phone: z.string().optional().describe("Contact phone number"),
      logo_url: z.string().optional().describe("URL to promoter logo image"),
      // IMG1 §1b Phase 1 — per-image focal point. Applies to logo_url.
      image_focal_x: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Horizontal focal point for logo crops, 0–1. Default 0.5."),
      image_focal_y: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Vertical focal point for logo crops, 0–1. Default 0.5."),
      defer_search_ping: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "REL4: defaults TRUE — the IndexNow ping is queued to pending_search_pings and drained in one batched call by the hourly cron, not fired inline. Pass false only when this single write needs immediate indexing."
        ),
    },
    async (params) => {
      // Check for duplicate company name (exact match)
      const existing = await db
        .select({ id: promoters.id, slug: promoters.slug })
        .from(promoters)
        .where(eq(promoters.companyName, params.name))
        .limit(1);

      if (existing.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: `A promoter with the name "${params.name}" already exists (slug: ${existing[0].slug}). Use search_promoters to find it.`,
            },
          ],
          isError: true,
        };
      }

      // OPE-858 — warn-only duplicate advisory.
      //
      // The exact-name check above is a real gate and stays. It is also why
      // every specimen got through: `Craftah LLC` and `Craftah, LLC` differ by
      // one comma, so an exact match saw two different names and waved the
      // second one in.
      //
      // This ADVISORY never refuses. Measured over all 748 promoters, a naive
      // rule returns more false positives than true ones (4 unrelated orgs on
      // facebook.com, 2 different Lions clubs on e-clubhouse.org, two real
      // Washington County Fairs in different states), so there is deliberately
      // no confidence score and no threshold anyone could tune into a block.
      //
      // O(n) over the promoter table on purpose: 748 rows of five small
      // columns, on a create path that fires a handful of times a day. Revisit
      // if promoters reach five figures.
      const dupCandidates = await db
        .select({
          id: promoters.id,
          slug: promoters.slug,
          companyName: promoters.companyName,
          website: promoters.website,
          state: promoters.state,
        })
        .from(promoters);
      const possibleDuplicates = findPromoterDuplicates(
        { name: params.name, website: params.website ?? null, state: params.state ?? null },
        dupCandidates
      );

      // Generate unique slug
      const baseSlug = createSlug(params.name);
      if (!baseSlug) {
        return {
          content: [{ type: "text", text: "Could not generate a valid slug from the name." }],
          isError: true,
        };
      }

      let finalSlug = baseSlug;
      let suffix = 0;
      while (true) {
        const candidate = suffix > 0 ? appendSlugSegment(baseSlug, suffix) : baseSlug;
        const slugCheck = await db
          .select({ id: promoters.id })
          .from(promoters)
          .where(eq(promoters.slug, candidate))
          .limit(1);
        if (slugCheck.length === 0) {
          finalSlug = candidate;
          break;
        }
        suffix++;
        if (suffix > 20) {
          return {
            content: [{ type: "text", text: "Too many slug collisions. Try a more unique name." }],
            isError: true,
          };
        }
      }

      // Create placeholder user (promoters table has userId FK)
      // OPE-835 — 19 of 747 promoter slugs produce a local part over 64
      // octets (longest 80), which Cloudflare rejects outright.
      // OPE-1223 — a FREE address: a tombstone's owner row can still hold the
      // one this slug would give (the slug was renamed on merge, the email not).
      const placeholderEmail = await freePlaceholderEmail(
        "pending+promoter-",
        finalSlug,
        async (email) => {
          const taken = await db
            .select({ id: users.id })
            .from(users)
            .where(eq(users.email, email))
            .limit(1);
          return taken.length > 0;
        }
      );
      const userId = crypto.randomUUID();

      await db.insert(users).values({
        id: userId,
        email: placeholderEmail,
        // OPE-292 — this is a placeholder OWNER row, not a registration.
        // Marked explicitly so user counts can exclude it without relying on
        // the `pending+` email convention, which nothing enforces.
        origin: "ingestion",
        role: "PROMOTER",
      });

      // Create promoter record
      const promoterId = crypto.randomUUID();

      // OPE-35 — seed enrichment rails from the create fields. hero_image_url and
      // social_links aren't settable via create_promoter, so they start uncovered.
      const enrichment = computePromoterEnrichment({
        website: params.website ?? null,
        logoUrl: params.logo_url ?? null,
        description: params.description ?? null,
        contactEmail: params.contact_email ?? null,
        contactPhone: params.contact_phone ?? null,
      });

      await db.insert(promoters).values({
        id: promoterId,
        userId,
        companyName: params.name,
        slug: finalSlug,
        description: params.description ?? null,
        website: params.website ?? null,
        logoUrl: params.logo_url ?? null,
        // IMG1 §1b Phase 1 — focal point (clamped); omit when undefined
        // so the column DEFAULT (0.5) applies.
        ...(params.image_focal_x !== undefined && {
          imageFocalX: Math.max(0, Math.min(1, params.image_focal_x)),
        }),
        ...(params.image_focal_y !== undefined && {
          imageFocalY: Math.max(0, Math.min(1, params.image_focal_y)),
        }),
        city: params.city ?? null,
        state: params.state ? params.state.toUpperCase() : null,
        contactEmail: params.contact_email ?? null,
        contactPhone: params.contact_phone ?? null,
        enrichmentStatus: enrichment.status,
        enrichmentCoverage: enrichment.coverageJson,
      });

      // IndexNow: ping the new public promoter URL. Round 6 (PR #66) shipped
      // /promoters/[slug] as a real public surface, so this no longer pings a
      // 404. Mirrors the main-app POST /api/admin/promoters hook.
      if (env) {
        await triggerIndexNow(publicUrlFor("promoters", finalSlug), env, "promoter-create", {
          defer: params.defer_search_ping ?? true,
          db,
          entity: { type: "promoter", id: promoterId, slug: finalSlug, action: "create" },
        });
      }

      return {
        content: [
          jsonContent({
            created: true,
            promoter_id: promoterId,
            slug: finalSlug,
            name: params.name,
            // OPE-858 — advisory only. `created: true` above is unconditional;
            // this never becomes a reason the row was not written. Each hit
            // names the axis that fired so the caller can log it the way the
            // discovery skill logs Pass A/B/C.
            ...(possibleDuplicates.length > 0
              ? {
                  possible_duplicates: possibleDuplicates,
                  possible_duplicates_note:
                    `Created anyway. ${possibleDuplicates.length} existing promoter(s) look ` +
                    `related — review with get_promoter_details and merge_promoter if they are ` +
                    `the same organisation. This is advisory: a shared domain can mean a shared ` +
                    `platform, and an identical name root can be two real organisations in ` +
                    `different places.`,
                }
              : {}),
          }),
        ],
      };
    }
  );

  // ── update_promoter ───────────────────────────────────────────
  server.tool(
    "update_promoter",
    "Update any promoter's profile fields. Admin only.",
    {
      promoter_id: z.string().describe("Promoter ID (UUID)"),
      name: z
        .string()
        .transform(sanitizeProse)
        .optional()
        .describe("Company name (also regenerates slug)"),
      description: z.string().transform(sanitizeProse).optional().describe("Promoter description"),
      website: z.string().optional().describe("Website URL"),
      city: z.string().optional().describe("City"),
      state: z
        .string()
        .max(2)
        .optional()
        // OPE-643 — the description promised "2-letter code" and the schema
        // enforced nothing, on update_venue / update_vendor / create_promoter /
        // update_promoter. `create_venue` was the ONE writer that enforced
        // .min(1).max(2), and correspondingly `venues.state` holds zero non-US
        // values in prod while `vendors.state` holds "FINLAND". The gap between
        // a described contract and an enforced one is exactly the width of the
        // bad row. Format only — a valid 2-letter non-US code like "ON" stays
        // storable; whether it gets a browse facet is a separate vocabulary
        // decision, made in isBrowseStateCode().
        .describe("State (2-letter code)"),
      contact_email: z.string().optional().describe("Contact email"),
      contact_phone: z.string().optional().describe("Contact phone"),
      logo_url: z.string().optional().describe("Logo image URL (small square avatar)"),
      // OPE-34 — full-bleed hero/banner for the promoter detail page, distinct
      // from the small square logo_url.
      hero_image_url: z
        .string()
        .optional()
        .describe(
          "Full-bleed hero/banner image URL for the promoter detail page (object-cover, focal-point cropped). Separate from logo_url; omit to leave unchanged."
        ),
      // IMG1 §1b Phase 1 — per-image focal point. Applies to logo_url + hero_image_url.
      image_focal_x: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Horizontal focal point for logo/hero crops, 0–1. Default 0.5."),
      image_focal_y: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Vertical focal point for logo/hero crops, 0–1. Default 0.5."),
      social_links: z.string().optional().describe("Social media links (JSON string)"),
      // OPE-964 — the explicit clear. Every other field here is a value-setter,
      // and "" is NOT a clear: it writes a literal empty string (a blank
      // logo_url reaches the OG-image builder, which only falls back on NULL).
      clear_fields: z
        .array(
          z.enum([
            "description",
            "contact_email",
            "contact_phone",
            "logo_url",
            "hero_image_url",
            "social_links",
            "succeeded_by_promoter_id",
          ])
        )
        .optional()
        .describe(
          "OPE-964: set these fields to NULL (empty). The public promoter page hides description, contact_email, contact_phone, logo and hero when NULL; social_links is not rendered on the public page. A field may not be both set and cleared in one call. To undo a single auto-applied enrichment value, prefer review_promoter_enrichment_candidate action 'revert', which also keeps it from being re-applied."
        ),
      verified: z.boolean().optional().describe("Verified status"),
      // OPE-31 — producer-wide roster-publishing behavior. Set false for a
      // producer that never publishes a public exhibitor roster; the
      // occurred-sweep then auto-sets their new events to NO_PUBLIC_LIST instead
      // of grinding them through NEEDS_RESEARCH research passes.
      vendor_roster_publishes_lists: z
        .boolean()
        .optional()
        .describe(
          "Whether this producer ever publishes a public exhibitor roster. Set false to auto-mark their future events NO_PUBLIC_LIST (skip research)."
        ),
      // OPE-979 — succession. Two real companies stay two rows; this records
      // that one stopped trading and who took its shows over.
      operating_status: z
        .enum(PROMOTER_OPERATING_STATUSES)
        .optional()
        .describe(
          "OPE-979: whether the business is still trading. CEASED/MERGED require operating_status_source_url (where you read it). Stamps operating_status_verified_at. A CEASED promoter is skipped by enrichment and by next-year rollover. Use get_promoter_blast_radius first to see what it still owns."
        ),
      succeeded_by_promoter_id: z
        .string()
        .optional()
        .describe(
          "OPE-979: the promoter that took this one's shows over (must exist, must not be this promoter). Not a merge — both rows stay."
        ),
      operating_status_source_url: z
        .string()
        .url()
        .optional()
        .describe("OPE-979: the page that shows the status, e.g. the closure notice."),
      // OPE-1279 — the human re-queue path for EXHAUSTED.
      requeue_enrichment: z
        .boolean()
        .optional()
        .describe(
          "OPE-1279: true moves this promoter back into the enrichment queue — an EXHAUSTED (or BLOCKED/IN_PROGRESS) promoter becomes NEEDS_ENRICHMENT unless its coverage is complete (ENRICHED) or it has no website (NO_SOURCE); resets the empty-attempt counter and clears enrichment_attempted_at so the next drain/nightly run picks it first. Use when the site changed, an extractor rule changed (e.g. OPE-249 hardening), or a human wants it re-tried. A website change does this automatically. May be the only field in the call."
        ),
      defer_search_ping: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "REL4: defaults TRUE — the IndexNow ping is queued to pending_search_pings and drained in one batched call by the hourly cron, not fired inline. Pass false only when this single write needs immediate indexing."
        ),
    },
    async (params) => {
      const fieldMap: Array<{
        param: string;
        column: string;
        transform?: (v: any) => unknown;
      }> = [
        { param: "description", column: "description" },
        { param: "website", column: "website" },
        { param: "city", column: "city" },
        { param: "state", column: "state", transform: (v: string) => v.toUpperCase() },
        { param: "contact_email", column: "contactEmail" },
        { param: "contact_phone", column: "contactPhone" },
        { param: "logo_url", column: "logoUrl" },
        { param: "hero_image_url", column: "heroImageUrl" },
        // IMG1 §1b Phase 1 — clamp defense-in-depth.
        {
          param: "image_focal_x",
          column: "imageFocalX",
          transform: (v: number) => Math.max(0, Math.min(1, v)),
        },
        {
          param: "image_focal_y",
          column: "imageFocalY",
          transform: (v: number) => Math.max(0, Math.min(1, v)),
        },
        { param: "social_links", column: "socialLinks" },
        { param: "verified", column: "verified" },
        { param: "vendor_roster_publishes_lists", column: "vendorRosterPublishesLists" },
        { param: "operating_status", column: "operatingStatus" },
        { param: "succeeded_by_promoter_id", column: "succeededByPromoterId" },
        { param: "operating_status_source_url", column: "operatingStatusSourceUrl" },
      ];

      const updates: Record<string, unknown> = {};
      const requestedFields: string[] = [];

      for (const { param, column, transform } of fieldMap) {
        const value = (params as Record<string, unknown>)[param];
        if (value !== undefined) {
          updates[column] = transform ? transform(value) : value;
          requestedFields.push(param);
        }
      }

      if (params.name !== undefined) {
        updates.companyName = params.name;
        requestedFields.push("name");
      }

      // OPE-964 — clears, after the setters so a conflict is detectable.
      for (const param of params.clear_fields ?? []) {
        if (requestedFields.includes(param)) {
          return {
            content: [
              {
                type: "text",
                text: `"${param}" is both set and listed in clear_fields — pick one.`,
              },
            ],
            isError: true,
          };
        }
        const mapping = fieldMap.find((f) => f.param === param);
        if (mapping) {
          updates[mapping.column] = null;
          requestedFields.push(param);
        }
      }

      // OPE-1279 — a re-queue is a request on its own; it writes no fieldMap column.
      const requeue = params.requeue_enrichment === true;
      if (requeue) requestedFields.push("requeue_enrichment");

      if (requestedFields.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No fields provided to update. Supply at least one optional field.",
            },
          ],
          isError: true,
        };
      }

      // Fetch current promoter
      const promoterRows = await db
        .select()
        .from(promoters)
        .where(eq(promoters.id, params.promoter_id))
        .limit(1);

      if (promoterRows.length === 0) {
        return { content: [{ type: "text", text: "Promoter not found." }], isError: true };
      }

      const promoter = promoterRows[0];

      // OPE-979 — succession is only as good as its evidence and its target.
      const succession = await validatePromoterSuccession(db, promoter, updates);
      if (succession) {
        return { content: [{ type: "text", text: succession }], isError: true };
      }
      if (params.operating_status !== undefined) updates.operatingStatusVerifiedAt = new Date();

      // If name changed, regenerate slug.
      // OPE-1373 — shared resolver; history INSERT batched with the UPDATE.
      let slugRename: SlugRenamePlan | null = null;
      if (params.name !== undefined) {
        try {
          slugRename = await planSlugRename(db, "promoter", {
            entityId: promoter.id,
            currentSlug: promoter.slug,
            seed: createSlug(params.name),
            changedBy: auth.userId,
          });
        } catch (err) {
          if (!(err instanceof SlugCollisionExhaustedError)) throw err;
          return {
            content: [{ type: "text", text: "Too many slug collisions. Try a more unique name." }],
            isError: true,
          };
        }
        if (slugRename) updates.slug = slugRename.nextSlug;
      }

      updates.updatedAt = new Date();

      // Capture previous values
      const previousValues: Record<string, unknown> = {};
      for (const field of requestedFields) {
        if (field === "name") {
          previousValues.name = promoter.companyName;
          previousValues.slug = promoter.slug;
          continue;
        }
        const mapping = fieldMap.find((f) => f.param === field);
        if (mapping) {
          previousValues[field] = (promoter as Record<string, unknown>)[mapping.column];
        }
      }

      // OPE-35 — recompute enrichment status/coverage from the merged final
      // values (current row overlaid with this patch). Preserve IN_PROGRESS /
      // BLOCKED / EXHAUSTED sticky states unless the edit now completes coverage.
      const websiteChanged =
        updates.website !== undefined && (updates.website ?? null) !== (promoter.website ?? null);
      // OPE-964 — `in`, not `??`: a cleared field is an explicit NULL, and `??`
      // would read the OLD value back and compute coverage for a field that is
      // no longer there.
      const merged = (column: string) =>
        (column in updates ? updates[column] : (promoter as Record<string, unknown>)[column]) as
          string | null;
      const enrichment = computePromoterEnrichment(
        {
          website: merged("website"),
          heroImageUrl: merged("heroImageUrl"),
          logoUrl: merged("logoUrl"),
          description: merged("description"),
          socialLinks: merged("socialLinks"),
          contactEmail: merged("contactEmail"),
          contactPhone: merged("contactPhone"),
        },
        // OPE-962 — a NEW website re-opens a promoter that exhausted the old one:
        // EXHAUSTED is a fact about a site, not about the organizer.
        // OPE-1279 — an explicit re-queue drops the sticky state the same way.
        websiteChanged || requeue ? null : promoter.enrichmentStatus
      );
      updates.enrichmentStatus = enrichment.status;
      updates.enrichmentCoverage = enrichment.coverageJson;
      if (websiteChanged || requeue) {
        updates.enrichmentZeroYieldStreak = 0;
        updates.enrichmentEmptyAttempts = 0;
      }
      if (requeue) {
        updates.enrichmentAttemptedAt = null;
        updates.enrichmentBlockedReason = null;
      }

      // OPE-495 — record the rename so /promoters/<old-slug> keeps 301-ing.
      // OPE-1373 — the promoter_slug_history row now commits in the SAME batch
      // as the rename (was a fail-soft insert after it), so a rename can no
      // longer land without its redirect.
      // OPE-1651 — per-field history, committed in the same batch as the UPDATE.
      const historyStmts = fieldHistoryInserts(
        db,
        buildFieldHistoryRows({
          table: promoters,
          entityType: "promoter",
          entityId: promoter.id,
          before: promoter as unknown as Record<string, unknown>,
          patch: updates,
          actor: auth.userId,
          source: "mcp:update_promoter",
        })
      );
      if (slugRename || historyStmts.length > 0) {
        await db.batch([
          db.update(promoters).set(updates).where(eq(promoters.id, promoter.id)),
          ...(slugRename ? [slugRename.historyInsert] : []),
          ...historyStmts,
        ] as unknown as Parameters<typeof db.batch>[0]);
      } else {
        await db.update(promoters).set(updates).where(eq(promoters.id, promoter.id));
      }

      const newValues: Record<string, unknown> = {};
      for (const field of requestedFields) {
        newValues[field] = (params as Record<string, unknown>)[field];
      }
      if (params.name !== undefined && updates.slug) {
        newValues.slug = updates.slug;
      }

      // IndexNow: ping the canonical promoter URL on update. Include the
      // prior slug too if the name change generated a new slug, so engines
      // can crawl-and-redirect from the old URL. Mirrors the main-app PATCH
      // /api/admin/promoters/[id] hook. A re-queue alone changes nothing public.
      const requeueOnly = requestedFields.length === 1 && requeue;
      // OPE-1865 — purge the promoter's page (old and new slug) and the
      // listing. A re-queue alone changes nothing public, same as IndexNow.
      if (env && !requeueOnly) {
        await purgeEdgePages(
          env,
          purgeInputFor("promoter", [promoter.slug, updates.slug as string | undefined]),
          "update_promoter"
        );
      }
      if (env && !requeueOnly) {
        const newSlug = (updates.slug as string | undefined) ?? promoter.slug;
        const indexNowUrls: string[] = [publicUrlFor("promoters", newSlug)];
        if (updates.slug && updates.slug !== promoter.slug) {
          indexNowUrls.push(publicUrlFor("promoters", promoter.slug));
        }
        await triggerIndexNow(indexNowUrls, env, "promoter-update", {
          defer: params.defer_search_ping ?? true,
          db,
          // Defer only enqueues the new-slug URL; the old-slug 301-redirect
          // ping is rarely meaningful in the deferred case (it's typically
          // batched alongside the new one anyway).
          entity: { type: "promoter", id: promoter.id, slug: newSlug, action: "update" },
        });
      }

      return {
        content: [
          jsonContent({
            updated: true,
            promoter: { id: promoter.id, companyName: updates.companyName ?? promoter.companyName },
            fieldsUpdated: requestedFields,
            previousValues,
            newValues,
            // OPE-1279 — so a re-queue (or a website change) shows where it landed.
            enrichmentStatus: updates.enrichmentStatus,
          }),
        ],
      };
    }
  );

  // ── list_event_days ───────────────────────────────────────────
  server.tool(
    "list_event_days",
    "List the daily schedule for an event. Admin only.",
    {
      event_id: z.string().describe("Event ID"),
    },
    async (params) => {
      const eventRows = await db
        .select({ id: events.id, name: events.name })
        .from(events)
        .where(eq(events.id, params.event_id))
        .limit(1);

      if (eventRows.length === 0) {
        return { content: [{ type: "text", text: "Event not found." }], isError: true };
      }

      const days = await db
        .select({
          id: eventDays.id,
          date: eventDays.date,
          openTime: eventDays.openTime,
          closeTime: eventDays.closeTime,
          notes: eventDays.notes,
          closed: eventDays.closed,
          vendorOnly: eventDays.vendorOnly,
        })
        .from(eventDays)
        .where(eq(eventDays.eventId, params.event_id));

      return {
        content: [
          jsonContent({
            event: eventRows[0].name,
            count: days.length,
            days,
          }),
        ],
      };
    }
  );

  // ── create_event_day ──────────────────────────────────────────
  server.tool(
    "create_event_day",
    "Add a day to an event's schedule. Admin only. DQ4 (2026-06-08): open_time and close_time are now optional (NULL hours → events.flagged_for_review=1). F2 (2026-06-08): per-occurrence image_url + focal point — for series events with different art per occurrence (e.g. seasonal market posters).",
    {
      event_id: z.string().describe("Event ID"),
      date: z.string().describe("Date (YYYY-MM-DD)"),
      open_time: z
        .string()
        .regex(/^\d{2}:\d{2}$/)
        .optional()
        .describe("Opening time (HH:MM). Omit for 'hours not yet confirmed'."),
      close_time: z
        .string()
        .regex(/^\d{2}:\d{2}$/)
        .optional()
        .describe("Closing time (HH:MM). Omit for 'hours not yet confirmed'."),
      notes: z
        .string()
        .transform(decodeHtmlEntities)
        .optional()
        .describe(
          "PUBLIC visitor-facing note, rendered verbatim on the event page (e.g. 'Opening day', 'Veterans free with ID'). Do NOT put provenance here — use internal_notes."
        ),
      // OPE-572 — the missing home for day-level provenance. 44 rows leaked
      // `Source: …` audit prose onto live pages because `notes` was the only
      // writable text field on the row.
      // OPE-1069 — the organizer publishes no closing time (a settled
      // finding), as distinct from "we have not found it" (a research gap).
      close_time_unpublished: z
        .boolean()
        .optional()
        .describe(
          "OPE-1069: true when you LOOKED at the organizer's own site and it publishes no closing time. Leave close_time empty; the day then does NOT raise flagged_for_review and renders 'no published closing time'. Requires internal_notes saying where you looked. Omit (not false) when you simply have not found it — that is the research gap the flag exists for."
        ),
      hours_unpublished: z
        .boolean()
        .optional()
        .describe(
          "OPE-1256: true when you LOOKED at the organizer's own site and it publishes NO hours for this day at all. Leave open_time/close_time empty; the day then stops counting as 'hours unknown' and the missing-hours review reason can clear. Requires internal_notes saying where you looked. Omit (not false) when you simply have not found them."
        ),
      internal_notes: z
        .string()
        .transform(decodeHtmlEntities)
        .optional()
        .describe(
          "PRIVATE operator note — never rendered. Put hours provenance here: source URL, fetch date, 'SECONDARY SOURCE', confirmation details."
        ),
      vendor_only: z
        .boolean()
        .optional()
        .describe("Whether this is a vendor-only day (e.g., setup)"),
      // F2 — per-occurrence image. Optional; when provided, downstream
      // consumers (print sheet, DailyScheduleDisplay) can prefer this
      // over the parent event hero.
      image_url: z
        .string()
        .url()
        .optional()
        .describe("Per-occurrence image URL (F2). Overrides parent event hero for this day."),
      image_focal_x: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Per-day image focal X (0.0–1.0). Default 0.5 (center)."),
      image_focal_y: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Per-day image focal Y (0.0–1.0). Default 0.5 (center)."),
    },
    async (params) => {
      // Verify event exists
      const eventRows = await db
        .select({ id: events.id, name: events.name })
        .from(events)
        .where(eq(events.id, params.event_id))
        .limit(1);

      if (eventRows.length === 0) {
        return { content: [{ type: "text", text: "Event not found." }], isError: true };
      }

      // ── Idempotency (K25, invariant 2) ──────────────────────────────
      // Repeated creates of the same (event_id, date) must NOT fork
      // duplicate occurrence rows — the calendar v2 click-to-create write
      // surface will retry/double-fire, and the daily-discovery + recurrence
      // backfill paths can re-run over an event that already has its days.
      // Two layers: (a) the natural key (event_id, date) is checked first
      // so a repeat short-circuits to an idempotent no-op regardless of how
      // the prior row's id was minted; (b) the row id is derived
      // deterministically from (event_id, date) and the insert is guarded
      // with ON CONFLICT DO NOTHING, so two concurrent first-time creates
      // collapse to one row at the DB layer rather than racing past the
      // check. (Pre-existing duplicate rows from before this guard are a
      // separate one-time cleanup; idempotency is a forward guarantee.)
      // OPE-1088 — keyed on (event, date, vendor_only), matching the unique
      // index. Keyed on (event, date) alone, a legitimate vendor-setup window
      // on a date that already has its public row read as "already exists" and
      // was skipped — and those two rows are distinct visitor-facing facts.
      const vendorOnlyFlag = params.vendor_only ?? false;
      const existingDay = await db
        .select({ id: eventDays.id })
        .from(eventDays)
        .where(
          and(
            eq(eventDays.eventId, params.event_id),
            eq(eventDays.date, params.date),
            eq(eventDays.vendorOnly, vendorOnlyFlag)
          )
        )
        .limit(1);

      const openTime = params.open_time ?? null;
      const closeTime = params.close_time ?? null;
      const closeTimeUnpublished = params.close_time_unpublished === true;
      const unpublishedRefusal = closeTimeUnpublishedError({
        closeTimeUnpublished,
        closeTime,
        internalNotes: params.internal_notes ?? null,
      });
      if (unpublishedRefusal) {
        return { content: [{ type: "text", text: unpublishedRefusal }], isError: true };
      }
      // OPE-1069 — the SHARED per-row rule, not an inline copy of it.
      const hoursUnpublished = params.hours_unpublished === true;
      const hoursRefusal = hoursUnpublishedError({
        hoursUnpublished,
        openTime,
        closeTime,
        internalNotes: params.internal_notes ?? null,
      });
      if (hoursRefusal) {
        return { content: [{ type: "text", text: hoursRefusal }], isError: true };
      }
      const hoursUnknown = dayHoursUnknown({
        openTime,
        closeTime,
        closeTimeUnpublished,
        hoursUnpublished,
      });

      if (existingDay.length > 0) {
        // Idempotent no-op: the day already exists. Editing it is
        // update_event_day's job, not a second create.
        return {
          content: [
            jsonContent({
              created: false,
              already_exists: true,
              id: existingDay[0].id,
              event: eventRows[0].name,
              date: params.date,
            }),
          ],
        };
      }

      // Deterministic id keyed on the natural (event_id, date) pair so a
      // racing duplicate insert hits the PK and ON CONFLICT DO NOTHING.
      // OPE-1088 — the vendor row gets its own id for the same reason: the old
      // scheme made it collide with the public row's PRIMARY KEY, so
      // `onConflictDoNothing` dropped it before the unique index could speak.
      // Public rows keep the historic id exactly, so existing idempotency holds.
      const dayId = vendorOnlyFlag
        ? `evd_${params.event_id}_${params.date}_vendor`
        : `evd_${params.event_id}_${params.date}`;
      // DQ4: pass null through when args were omitted; drizzle/0118 made
      // the columns nullable. Flag the parent event for triage when
      // either time landed unknown.

      // OPE-433 scope 5 — `event_days` is where both logged fabricated-fact
      // instances live, and this tool is how an agent writes one.
      await recordMutation(db, {
        entityType: "event_day",
        entityId: dayId,
        verb: "create",
        actor: auth.userId ?? "mcp:create_event_day",
        after: { date: params.date, openTime, closeTime },
        note: `mcp create_event_day on event ${params.event_id}`,
      });
      await db
        .insert(eventDays)
        .values({
          id: dayId,
          eventId: params.event_id,
          date: params.date,
          openTime,
          closeTime,
          notes: params.notes ?? null,
          internalNotes: params.internal_notes ?? null,
          closeTimeUnpublished: closeTimeUnpublished ? 1 : 0,
          hoursUnpublished: hoursUnpublished ? 1 : 0,
          vendorOnly: vendorOnlyFlag,
          // F2: per-day image; DB defaults take over when omitted.
          ...(params.image_url !== undefined && { imageUrl: params.image_url }),
          ...(params.image_focal_x !== undefined && { imageFocalX: params.image_focal_x }),
          ...(params.image_focal_y !== undefined && { imageFocalY: params.image_focal_y }),
        })
        .onConflictDoNothing();

      // Recompute public date range on parent event
      const allDays = await db
        .select({ date: eventDays.date, vendorOnly: eventDays.vendorOnly })
        .from(eventDays)
        .where(eq(eventDays.eventId, params.event_id));

      // OPE-47 (2026-07): keep events.discontinuous_dates in sync as days are
      // added one at a time. This tool was the true under-flagging source —
      // building a Saturdays-only market day-by-day left the event at the
      // create-time default (discontinuous=0), so DailyScheduleDisplay wrongly
      // rendered "Daily:". Once ≥2 days exist we recompute the flag from ACTUAL
      // contiguity (`!areDatesContiguous`), the same rule the display's
      // isContiguousDaily gate uses. With <2 days we leave the flag alone so a
      // season-span event (discontinuous=1, no per-date rows yet) isn't cleared
      // by its first day landing.
      const allDayDates = allDays.map((d) => d.date);
      const discontinuousUpdate =
        allDayDates.length >= 2 ? { discontinuousDates: !areDatesContiguous(allDayDates) } : {};

      await db
        .update(events)
        .set({
          // OPE-1203 — computed in SQL from the rows present at write time, so a
          // concurrent day write on the same event cannot leave a stale range.
          ...publicDatesFromDaysSet(params.event_id),
          updatedAt: new Date(),
          ...discontinuousUpdate,
        })
        .where(eq(events.id, params.event_id));
      // OPE-767 — the hours axis, recorded as its own reason, both directions.
      await syncHoursReason(db, params.event_id);

      return {
        content: [
          jsonContent({
            created: true,
            id: dayId,
            event: eventRows[0].name,
            date: params.date,
            openTime,
            closeTime,
            vendorOnly: params.vendor_only ?? false,
            ...(hoursUnknown ? { flaggedForReview: true } : {}),
          }),
        ],
      };
    }
  );

  // ── update_event_day ──────────────────────────────────────────
  server.tool(
    "update_event_day",
    "Update an event day's schedule. Admin only. DQ4 (2026-06-08): pass open_time=null or close_time=null to clear (renders 'Hours not yet confirmed'); a non-null value confirms hours and (if it was the last unknown row) clears the event's flagged_for_review.",
    {
      day_id: z.string().describe("Event day ID"),
      date: z.string().optional().describe("Date (YYYY-MM-DD)"),
      open_time: z
        .string()
        .regex(/^\d{2}:\d{2}$/)
        .nullable()
        .optional()
        .describe("Opening time (HH:MM), or null to mark as 'hours not yet confirmed'."),
      close_time: z
        .string()
        .regex(/^\d{2}:\d{2}$/)
        .nullable()
        .optional()
        .describe("Closing time (HH:MM), or null to mark as 'hours not yet confirmed'."),
      notes: z
        .string()
        .transform(decodeHtmlEntities)
        .optional()
        .describe(
          "PUBLIC visitor-facing note, rendered verbatim on the event page (e.g. 'Opening day', 'Veterans free with ID'). Do NOT put provenance here — use internal_notes."
        ),
      // OPE-572 — the missing home for day-level provenance. 44 rows leaked
      // `Source: …` audit prose onto live pages because `notes` was the only
      // writable text field on the row.
      // OPE-1069 — the organizer publishes no closing time (a settled
      // finding), as distinct from "we have not found it" (a research gap).
      close_time_unpublished: z
        .boolean()
        .optional()
        .describe(
          "OPE-1069: true when you LOOKED at the organizer's own site and it publishes no closing time. Leave close_time empty; the day then does NOT raise flagged_for_review and renders 'no published closing time'. Requires internal_notes saying where you looked. Omit (not false) when you simply have not found it — that is the research gap the flag exists for."
        ),
      hours_unpublished: z
        .boolean()
        .optional()
        .describe(
          "OPE-1256: true when you LOOKED at the organizer's own site and it publishes NO hours for this day at all. Leave open_time/close_time empty; the day then stops counting as 'hours unknown' and the missing-hours review reason can clear. Requires internal_notes saying where you looked. Omit (not false) when you simply have not found them."
        ),
      internal_notes: z
        .string()
        .transform(decodeHtmlEntities)
        .optional()
        .describe(
          "PRIVATE operator note — never rendered. Put hours provenance here: source URL, fetch date, 'SECONDARY SOURCE', confirmation details."
        ),
      closed: z.boolean().optional().describe("Whether this day is cancelled/closed"),
      vendor_only: z
        .boolean()
        .optional()
        .describe("Whether this is a vendor-only day (e.g., setup)"),
      // F2 — per-occurrence image; null clears, undefined skips.
      image_url: z
        .string()
        .url()
        .nullable()
        .optional()
        .describe("Per-occurrence image URL (F2). null to clear."),
      image_focal_x: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Per-day image focal X (0.0–1.0)."),
      image_focal_y: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Per-day image focal Y (0.0–1.0)."),
    },
    async (params) => {
      const dayRows = await db
        .select()
        .from(eventDays)
        .where(eq(eventDays.id, params.day_id))
        .limit(1);

      if (dayRows.length === 0) {
        return { content: [{ type: "text", text: "Event day not found." }], isError: true };
      }

      const updates: Record<string, unknown> = {};
      if (params.date !== undefined) updates.date = params.date;
      // DQ4: open_time / close_time accept null (clear) AND undefined (skip).
      // Distinguish them — `?? null` on the union would erase the skip case.
      if (params.open_time !== undefined) updates.openTime = params.open_time;
      if (params.close_time !== undefined) updates.closeTime = params.close_time;
      if (params.notes !== undefined) updates.notes = params.notes;
      if (params.internal_notes !== undefined) updates.internalNotes = params.internal_notes;
      if (params.closed !== undefined) updates.closed = params.closed;
      // OPE-1069 — a published close time supersedes an "unpublished" finding;
      // setting the finding needs provenance (this call's or the row's notes).
      if (typeof params.close_time === "string") updates.closeTimeUnpublished = 0;
      if (params.close_time_unpublished !== undefined) {
        const [cur] = await db
          .select({ closeTime: eventDays.closeTime, internalNotes: eventDays.internalNotes })
          .from(eventDays)
          .where(eq(eventDays.id, params.day_id))
          .limit(1);
        const refusal = closeTimeUnpublishedError({
          closeTimeUnpublished: params.close_time_unpublished,
          closeTime: params.close_time !== undefined ? params.close_time : (cur?.closeTime ?? null),
          internalNotes: params.internal_notes ?? cur?.internalNotes ?? null,
        });
        if (refusal) return { content: [{ type: "text", text: refusal }], isError: true };
        updates.closeTimeUnpublished = params.close_time_unpublished ? 1 : 0;
      }
      // OPE-1256 — a published time supersedes "no hours published"; setting
      // the finding needs provenance and no times.
      if (typeof params.open_time === "string" || typeof params.close_time === "string")
        updates.hoursUnpublished = 0;
      if (params.hours_unpublished !== undefined) {
        const [cur] = await db
          .select({
            openTime: eventDays.openTime,
            closeTime: eventDays.closeTime,
            internalNotes: eventDays.internalNotes,
          })
          .from(eventDays)
          .where(eq(eventDays.id, params.day_id))
          .limit(1);
        const refusal = hoursUnpublishedError({
          hoursUnpublished: params.hours_unpublished,
          openTime: params.open_time !== undefined ? params.open_time : (cur?.openTime ?? null),
          closeTime: params.close_time !== undefined ? params.close_time : (cur?.closeTime ?? null),
          internalNotes: params.internal_notes ?? cur?.internalNotes ?? null,
        });
        if (refusal) return { content: [{ type: "text", text: refusal }], isError: true };
        updates.hoursUnpublished = params.hours_unpublished ? 1 : 0;
      }
      if (params.vendor_only !== undefined) updates.vendorOnly = params.vendor_only;
      // F2 — per-occurrence image. Same null-vs-undefined distinction
      // as the DQ4 time args.
      if (params.image_url !== undefined) updates.imageUrl = params.image_url;
      if (params.image_focal_x !== undefined) updates.imageFocalX = params.image_focal_x;
      if (params.image_focal_y !== undefined) updates.imageFocalY = params.image_focal_y;

      if (Object.keys(updates).length === 0) {
        return {
          content: [{ type: "text", text: "No fields provided to update." }],
          isError: true,
        };
      }

      // SYN1 — a day edit that moves the parent event's PUBLIC date range
      // (date / vendor_only) fans out to subscribers. Outbox row keyed by the
      // day id; version bump + snapshot resolve to the parent event. Gated, so
      // an image/notes-only day edit stays a plain UPDATE.
      const eventId = dayRows[0].eventId;
      const [parentEvent] = await db
        .select({
          name: events.name,
          slug: events.slug,
          startDate: events.startDate,
          endDate: events.endDate,
          venueId: events.venueId,
        })
        .from(events)
        .where(eq(events.id, eventId))
        .limit(1);
      const daySyndicationStmts = parentEvent
        ? await eventDayOutboxStatements(db, {
            dayId: params.day_id,
            eventId,
            changedFields: Object.keys(updates),
            event: parentEvent,
            venueId: parentEvent.venueId,
          })
        : [];
      // OPE-1203 — the day write and the public-range recompute go in one
      // atomic batch, the range computed in SQL from the committed rows.
      await db.batch([
        db.update(eventDays).set(updates).where(eq(eventDays.id, params.day_id)),
        recomputePublicDatesStmt(db, eventId),
        ...daySyndicationStmts,
      ] as unknown as Parameters<typeof db.batch>[0]);
      if (daySyndicationStmts.length > 0) {
        await enqueueSyndicationChange(env, { entityType: "event_day", entityId: params.day_id });
      }
      // OPE-767 — filling in the last unknown day clears `missing_hours`
      // (and only it); blanking one raises it. This tool's description always
      // said it cleared the flag; until now nothing did.
      const hoursAxis = await syncHoursReason(db, eventId);

      // OPE-433 scope 5 — one record for both branches: the syndication
      // fan-out changes how the write is issued, not what changed.
      await recordMutation(db, {
        entityType: "event_day",
        entityId: params.day_id,
        verb: "update",
        actor: auth.userId ?? "mcp:update_event_day",
        before: dayRows[0] as unknown as Record<string, unknown>,
        after: updates,
        note: "mcp update_event_day",
      });

      return {
        content: [
          jsonContent({
            updated: true,
            id: params.day_id,
            // OPE-767 — what the hours axis did to the review flag.
            hours_review_reason: hoursAxis,
            fieldsUpdated: Object.keys(updates),
          }),
        ],
      };
    }
  );

  // ── delete_event_day ──────────────────────────────────────────
  server.tool(
    "delete_event_day",
    "Remove a day from an event's schedule. Admin only.",
    {
      day_id: z.string().describe("Event day ID"),
    },
    async (params) => {
      const dayRows = await db
        .select({ id: eventDays.id, date: eventDays.date, eventId: eventDays.eventId })
        .from(eventDays)
        .where(eq(eventDays.id, params.day_id))
        .limit(1);

      if (dayRows.length === 0) {
        return { content: [{ type: "text", text: "Event day not found." }], isError: true };
      }

      const eventId = dayRows[0].eventId;
      // OPE-433 scope 5 — recorded before the row is gone.
      await recordMutation(db, {
        entityType: "event_day",
        entityId: params.day_id,
        verb: "delete",
        actor: auth.userId ?? "mcp:delete_event_day",
        note: `mcp delete_event_day on event ${eventId}`,
      });
      // OPE-1203 — the delete and the public-range recompute are ONE atomic
      // batch, and the range is computed in SQL from the rows that survive it,
      // so parallel deletes on one event cannot leave it stale or half-done.
      try {
        await db.batch([
          db.delete(eventDays).where(eq(eventDays.id, params.day_id)),
          recomputePublicDatesStmt(db, eventId),
        ] as unknown as Parameters<typeof db.batch>[0]);
      } catch (err) {
        // Say whether the day is gone from what the table holds NOW, not from
        // what the batch is assumed to have done.
        const still = await db
          .select({ id: eventDays.id })
          .from(eventDays)
          .where(eq(eventDays.id, params.day_id))
          .limit(1)
          .catch(() => null);
        const dayDeleted = still === null ? "unknown" : still.length === 0;
        return {
          content: [
            jsonContent({
              deleted: dayDeleted,
              id: params.day_id,
              error: `delete_event_day failed: ${err instanceof Error ? err.message : String(err)}`,
              hint:
                dayDeleted === false
                  ? "Nothing changed — the day and the event's public dates are as they were. Safe to retry."
                  : dayDeleted === true
                    ? "The day is gone (possibly removed by a concurrent call); check the event's public dates with get_event_details_admin."
                    : "Could not confirm the day's state; re-read with list_event_days before retrying.",
            }),
          ],
          isError: true,
        };
      }

      return {
        content: [jsonContent({ deleted: true, id: params.day_id, date: dayRows[0].date })],
      };
    }
  );
}
