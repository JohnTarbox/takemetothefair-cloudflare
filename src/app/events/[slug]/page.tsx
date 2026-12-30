import { NewsletterSignupBlock } from "@/components/newsletter/newsletter-signup-block";
import { isPastUnconfirmed, PAST_UNCONFIRMED_LABEL } from "@/lib/event-lifecycle";
import { getEventGallery } from "@/lib/event-photos";
import { EventGallery } from "@/components/events/EventGallery";
import { notFound } from "next/navigation";
import Link from "next/link";
import Image from "@/components/ui/responsive-image";
import {
  MapPin,
  Tag,
  ExternalLink,
  Clock,
  User,
  Store,
  AlertCircle,
  Pencil,
  UserPlus,
  Eye,
  DollarSign,
  Home,
  Trees,
  Users,
  FileText,
  CheckCircle,
  PawPrint,
  Phone,
  Mail,
  Globe,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { formatDateRange, formatDiscontinuousDates, formatPrice } from "@/lib/utils";
import { getCloudflareDb, getCloudflareEnv } from "@/lib/cloudflare";
import { loadEventPerformers } from "@/lib/performers/load-event-performers";
import { WhosPerforming } from "@/components/events/WhosPerforming";
// K46 — getEvent (moved to event-detail-data.ts) owned the users/eventDays/
// eventSeries/sql/isNull/inArray/resolveEventVendorTarget/isPublicVendorStatus
// imports; the page body keeps only what it still references.
import {
  events,
  venues,
  promoters,
  eventVendors,
  vendors,
  blogPosts,
  contentLinks,
  eventSeries,
} from "@/lib/db/schema";
import { eq, and, ne, desc } from "drizzle-orm";
import { dedupeByResolvedSlug } from "@/lib/event-vendor-display";
import {
  STATUS_BADGE_VARIANTS,
  TENTATIVE_VENDOR_NOTE,
  isTentativeVendorLink,
} from "@/lib/vendor-status";
import type { EventVendorStatus } from "@/lib/constants";
import { isPublicEventStatus } from "@/lib/event-status";
import { upcomingEndPredicate } from "@/lib/event-dates";
import { loadNextEdition, pastEventNotice, showsPastNotice } from "@/lib/events/past-event-notice";
import { eventJoinProjection } from "@/lib/db/event-join-projection";
import { DailyScheduleDisplay } from "@/components/events/DailyScheduleDisplay";
import { EventDayImageStrip } from "@/components/events/EventDayImageStrip";
import { parseJsonArray } from "@/types";
import { filterPublicTags } from "@/lib/events/public-tags";
import { publicAccessNotes } from "@/lib/events/public-access-notes";
import {
  vendorEligibilityLine,
  eventDocumentProvenance,
  eventDocumentTypeAndSize,
} from "@takemetothefair/utils";
import { getLiveEventDocuments } from "@/lib/event-documents";
import type { Metadata } from "next";
import { auth } from "@/lib/auth";
import { logError } from "@/lib/logger";
import { VendorApplyButton } from "@/components/events/VendorApplyButton";
import { VendorsWantedCard } from "@/components/events/VendorsWantedCard";
import { buildVendorCall } from "@/lib/events/vendor-call";
import { VendorOrganizerCard } from "@/components/events/VendorOrganizerCard";
import { ListEventCtaLink } from "@/components/list-your-event/list-event-cta";
import {
  isPlaceholderPromoter,
  resolveOrganizerContact,
  resolveVendorCta,
  stickyBarLabel,
  telHref,
} from "@/lib/events/vendor-cta";
import { getPromoterVendorContact } from "@/lib/events/vendor-cta-data";
import { resolveVisitingLines } from "@/lib/events/visiting";
import { getVisitingFacts } from "@/lib/events/visiting-data";
import { AddToCalendar } from "@/components/events/AddToCalendar";
import { EventSchema } from "@/components/seo/EventSchema";
import { getPublicNameVariants } from "@/lib/events/public-name-variants";
import { groupVendorsByDay } from "@/lib/k18-vendor-grouping";
import { BreadcrumbSchema } from "@/components/seo/BreadcrumbSchema";
import { FAQPageSchema } from "@/components/seo/FAQPageSchema";
import { EventFAQSection } from "@/components/events/EventFAQSection";
import { SameDayEventsButton } from "@/components/events/SameDayEventsButton";
import { buildEventFaqItems } from "@/lib/event-faq";
import { isFaqPilotEvent } from "@/lib/faq-pilot";
import { SITE_URL } from "@takemetothefair/constants";
import {
  buildAskAboutEventMailto,
  occurrencePath,
  occurrenceYear,
  petPolicyDisplay,
  safeHref,
} from "@takemetothefair/utils";
import { getSeriesLanding } from "@/lib/series/get-series-landing";
import { SeriesLandingPage } from "@/components/series/series-landing-page";
import { buildSuperEventRef } from "@/lib/series/series-schema-org";
// K46 — getEvent + buildEventMetadata moved to a sibling module so the /year
// occurrence route can share them (Next forbids extra exports from page.tsx).
import { getEvent, buildEventMetadata, countEventView } from "./event-detail-data";
import { getCategoryMatchedBlogPosts } from "@/lib/blog/category-matched-posts";
import { containsCI } from "@/lib/db/contains-ci";
import { buildShowProfitHref } from "@/lib/show-profit";
import { isD1PlatformFault } from "@/lib/db/degraded";
import { DegradedPanel } from "@/components/layout/degraded-panel";
import { ShareButtons } from "@/components/ShareButtons";
import { PrintButton } from "@/components/print/PrintButton";
// PRINT1 (Dev-Email-2026-06-08 §B): the v1 standalone <PrintEventMap> +
// <PrintEventSheetFooter> are now composed inside <PrintEventSheet>, which
// is the opt-IN print-only template. The standalone v1 components stay
// exported for any future surface (vendor schedule, favorites) that needs
// just the QR/footer or just the map.
import { PrintEventSheet } from "@/components/print/PrintEventSheet";
import { getCategoryBadgeClass, getCategoryColors } from "@/lib/category-colors";
import { formatAudienceBadge } from "@/lib/event-audience";
import { haversineDistance, formatDistance } from "@/lib/geo";
import { TrackedLink } from "@/components/TrackedLink";
import { OutboundEventLink } from "@/components/OutboundEventLink";
import { getPromoterResponseStats } from "@/lib/promoter-stats";
import { StickyApplyBar } from "@/components/events/StickyApplyBar";
import { FavoriteButton } from "@/components/FavoriteButton";
import { TrackedActionLink } from "@/components/analytics/TrackedActionLink";
import { EventCard } from "@/components/events/event-card";
import { DetailPageTracker } from "@/components/DetailPageTracker";
import { ScrollDepthTracker } from "@/components/ScrollDepthTracker";
import { PrintBeacon } from "@/components/print/PrintBeacon";
import { formatDateMedium } from "@/lib/datetime";
import { cdnImage, cdnSrcSet } from "@/lib/cdn-image";
import { DERIVED_DATE_EXPLANATION, shouldShowProjectedDateCopy } from "@/lib/events/derived-date";
import { isFairgoerSourceUrl, pickEventCta } from "@/lib/events/event-cta";
import { getVisitorGuides } from "@/lib/blog/event-guides";
import { gateUrlOnce } from "@/lib/url-classification";

export const revalidate = 300; // Cache for 5 minutes

interface Props {
  params: Promise<{ slug: string }>;
}

async function getUserVendorInfo(userId: string | undefined, eventId: string) {
  if (!userId) return null;

  const db = getCloudflareDb();

  try {
    // Get the vendor for this user
    const vendorResults = await db
      .select()
      .from(vendors)
      .where(eq(vendors.userId, userId))
      .limit(1);

    if (vendorResults.length === 0) return null;

    const vendor = vendorResults[0];

    // Check if vendor has already applied to this event
    const existingApplication = await db
      .select()
      .from(eventVendors)
      .where(and(eq(eventVendors.eventId, eventId), eq(eventVendors.vendorId, vendor.id)))
      .limit(1);

    return {
      vendor,
      existingApplication: existingApplication.length > 0 ? existingApplication[0] : null,
    };
  } catch (e) {
    await logError(db, {
      message: "Error fetching vendor info",
      error: e,
      source: "app/events/[slug]/page.tsx:getUserVendorInfo",
      context: { userId, eventId },
    });
    return null;
  }
}

// Check if this event's dates conflict with vendor's other active applications
async function getVendorDateConflicts(
  vendorId: string,
  eventId: string,
  startDate: Date | null,
  endDate: Date | null
): Promise<string[]> {
  if (!startDate || !endDate) return [];
  const db = getCloudflareDb();
  try {
    const apps = await db
      .select({
        eventId: eventVendors.eventId,
        status: eventVendors.status,
        eventName: events.name,
        eventStartDate: events.startDate,
        eventEndDate: events.endDate,
      })
      .from(eventVendors)
      .leftJoin(events, eq(eventVendors.eventId, events.id))
      .where(eq(eventVendors.vendorId, vendorId));

    const activeStatuses = new Set([
      "INVITED",
      "INTERESTED",
      "APPLIED",
      "WAITLISTED",
      "APPROVED",
      "CONFIRMED",
    ]);
    const conflicting: string[] = [];
    const eStart = startDate.getTime();
    const eEnd = endDate.getTime();

    for (const app of apps) {
      if (app.eventId === eventId) continue;
      if (!activeStatuses.has(app.status)) continue;
      if (!app.eventStartDate || !app.eventEndDate) continue;
      const oStart = new Date(app.eventStartDate).getTime();
      const oEnd = new Date(app.eventEndDate).getTime();
      if (eStart <= oEnd && eEnd >= oStart) {
        conflicting.push(app.eventName || "Unknown event");
      }
    }
    return conflicting;
  } catch {
    return [];
  }
}

async function getRelatedEvents(eventId: string, venueId: string | null, categories: string[]) {
  const db = getCloudflareDb();
  try {
    // U11 (2026-06-21): related-events modules ALWAYS recommend UPCOMING events
    // — even on a PAST event's page. This surface answers "what can I go to
    // next", not "what else happened". The prior code mirrored the host event's
    // temporal context (strict lt() when the host was past), which surfaced
    // 11-month-old events on past detail pages (e.g. maine-moose-lottery showed
    // NH Sheep & Wool from May 2025). Uses the 24h end-of-day grace per
    // upcomingEndPredicate. If too few upcoming matches exist, prefer fewer (or
    // an empty module) over backfilling past events.
    const dateCondition = upcomingEndPredicate(new Date());
    const baseConditions = [ne(events.id, eventId), isPublicEventStatus(), dateCondition];

    // Both branches use the narrow projection (D1 100-col cap); see
    // eventJoinProjection. The cast back to full row types keeps the
    // EventsView prop contract intact.
    type FullVenue = typeof venues.$inferSelect;
    type FullPromoter = typeof promoters.$inferSelect;

    // Try same venue first
    if (venueId) {
      const sameVenue = await db
        .select(eventJoinProjection)
        .from(events)
        .leftJoin(venues, eq(events.venueId, venues.id))
        .leftJoin(promoters, eq(events.promoterId, promoters.id))
        .where(and(...baseConditions, eq(events.venueId, venueId)))
        .orderBy(events.startDate)
        .limit(4);

      if (sameVenue.length >= 2) {
        // EventRow derived from sameVenue so any projection change
        // flows through automatically.
        type EventRow = (typeof sameVenue)[number];
        return {
          heading: "More Events at This Venue",
          events: sameVenue.map((r: EventRow) => ({
            ...r.events,
            venue: r.venue as FullVenue | null,
            promoter: r.promoter as FullPromoter | null,
          })),
        };
      }
    }

    // Fallback: same category
    const primaryCategory = categories[0];
    if (primaryCategory) {
      const sameCategory = await db
        .select(eventJoinProjection)
        .from(events)
        .leftJoin(venues, eq(events.venueId, venues.id))
        .leftJoin(promoters, eq(events.promoterId, promoters.id))
        .where(and(...baseConditions, containsCI(events.categories, primaryCategory)))
        .orderBy(events.startDate)
        .limit(4);

      if (sameCategory.length > 0) {
        // EventRow derived from sameCategory (same projection shape
        // as sameVenue above; aliased separately so the locally-named
        // result variable stays the source of truth).
        type EventRow = (typeof sameCategory)[number];
        return {
          heading: `More ${primaryCategory} Events`,
          events: sameCategory.map((r: EventRow) => ({
            ...r.events,
            venue: r.venue as FullVenue | null,
            promoter: r.promoter as FullPromoter | null,
          })),
        };
      }
    }

    return null;
  } catch {
    return null;
  }
}

/** PRINT1-MAP (2026-06-21): build the public "View on Google Maps" link.
 *  Prefers a curated googleMapsUrl, then the venue's exact lat/lng — the SAME
 *  point the printed <PrintEventMap> static map pins — so the on-screen link and
 *  the printed map agree on the location. Falls back to an address text-search
 *  only when coordinates are missing. Previously the screen links did an address
 *  search even when coords existed, so the link and the print map could frame
 *  different spots. */
function venueMapsHref(venue: {
  googleMapsUrl?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  name?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
}): string {
  if (venue.googleMapsUrl) return venue.googleMapsUrl;
  if (venue.latitude != null && venue.longitude != null) {
    return `https://www.google.com/maps/search/?api=1&query=${venue.latitude},${venue.longitude}`;
  }
  const q = [venue.name, venue.address, venue.city, venue.state, venue.zip]
    .filter(Boolean)
    .join(", ");
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
}

type RelatedBlogPost = {
  title: string;
  slug: string;
  excerpt: string | null;
  publishDate: Date | null;
  /** "guide" = written about this fair itself (OPE-1188, always first).
   *  "direct" = the post body contains a /events/<slug> link to this event.
   *  "category" = matched on shared tag/category only (topical fallback). */
  kind: "guide" | "direct" | "category";
};

/**
 * Posts that explicitly link to this event via /events/{slug} in the body.
 * Joined through content_links, so this is O(direct-links) not O(posts).
 */
async function getDirectlyLinkedBlogPosts(
  eventId: string,
  limit: number
): Promise<RelatedBlogPost[]> {
  if (limit <= 0) return [];
  try {
    const db = getCloudflareDb();
    const rows = await db
      .select({
        title: blogPosts.title,
        slug: blogPosts.slug,
        excerpt: blogPosts.excerpt,
        publishDate: blogPosts.publishDate,
      })
      .from(contentLinks)
      .innerJoin(blogPosts, eq(contentLinks.sourceId, blogPosts.id))
      .where(
        and(
          eq(contentLinks.sourceType, "BLOG_POST"),
          eq(contentLinks.targetType, "EVENT"),
          eq(contentLinks.targetId, eventId),
          eq(blogPosts.status, "PUBLISHED")
        )
      )
      .orderBy(desc(blogPosts.publishDate))
      .limit(limit);
    return rows.map((r) => ({ ...r, kind: "direct" as const }));
  } catch {
    return [];
  }
}

async function getRelatedBlogPosts(
  eventId: string,
  eventName: string,
  categories: string[],
  seriesId: string | null
): Promise<RelatedBlogPost[]> {
  // OPE-1188 — the fair's own visitor guide first. Direct links are ordered
  // newest-first, so a September roundup that mentions every fair used to push
  // the fair's April guide off the page (Fryeburg showed Topsfield and Salem).
  let seriesName: string | null = null;
  if (seriesId) {
    try {
      const [s] = await getCloudflareDb()
        .select({ name: eventSeries.name })
        .from(eventSeries)
        .where(eq(eventSeries.id, seriesId))
        .limit(1);
      seriesName = s?.name ?? null;
    } catch {
      seriesName = null;
    }
  }
  const guides = (await getVisitorGuides(getCloudflareDb(), seriesName ?? eventName, 2)).map(
    (g) => ({ ...g, kind: "guide" as const })
  );
  const seen = new Set(guides.map((g) => g.slug));
  const direct = (await getDirectlyLinkedBlogPosts(eventId, 3 + guides.length)).filter(
    (p) => !seen.has(p.slug)
  );
  const picked: RelatedBlogPost[] = [...guides, ...direct].slice(0, 3);
  const remaining = 3 - picked.length;
  if (remaining <= 0) return picked;
  const category = await getCategoryMatchedBlogPosts(
    getCloudflareDb(),
    eventName,
    categories,
    picked.map((p) => p.slug),
    remaining
  );
  return [...picked, ...category];
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  return buildEventMetadata(slug);
}

// `asOccurrence` is a 2nd positional arg (not a prop): Next renders the default
// page export with a single props object, so it defaults to false for the bare
// /events/[slug] route, while the /year occurrence route calls this as a plain
// function with `true`. Putting it on Props would fail Next's PageProps check. (K46)
export default async function EventDetailPage({ params }: Props, asOccurrence = false) {
  const { slug } = await params;

  // EH3 P2.3 — series branch (see generateMetadata). getSeriesLanding is React-
  // cached, so this shares the lookup with generateMetadata; null until backfill.
  // K46 — the /year occurrence route passes asOccurrence to skip this branch and
  // render the occurrence's Event detail (one EventSeries block per URL).
  // OPE-1301 — inside the degraded path too: this read precedes getEvent's
  // try-block, so a blip here used to reach the error boundary.
  let landing: Awaited<ReturnType<typeof getSeriesLanding>>;
  try {
    landing = asOccurrence ? null : await getSeriesLanding(slug);
  } catch (e) {
    if (isD1PlatformFault(e)) {
      return <DegradedPanel what="this event" retryHref={`/events/${slug}`} />;
    }
    throw e;
  }
  if (landing) {
    // OPE-1188 — the hub had no /blog/ link at all; it now names the fair's own guide.
    const visitorGuides = await getVisitorGuides(getCloudflareDb(), landing.series.name, 2);
    return <SeriesLandingPage landing={landing} now={new Date()} visitorGuides={visitorGuides} />;
  }

  let event: Awaited<ReturnType<typeof getEvent>>;
  try {
    event = await getEvent(slug);
  } catch (e) {
    // OPE-790 rework (John, 10-04) — an honest degraded panel, not the error
    // boundary. Only a platform blip; our own query defects still throw.
    if (isD1PlatformFault(e)) {
      return <DegradedPanel what="this event" retryHref={`/events/${slug}`} />;
    }
    throw e;
  }

  if (!event) {
    notFound();
  }

  // OPE-790 rework — counted here, once, outside getEvent's retry.
  await countEventView(event.id);

  // OPE-114 — CONFIRMED performer appearances for the "Who's Performing" block +
  // the schema.org `performer` emission. emit_performer_subevents is a global
  // flag, DEFAULT OFF (times show on-page but aren't fed to search engines until
  // an env flip — no code change needed).
  const eventPerformerRows = await loadEventPerformers(getCloudflareDb(), event.id);
  // OPE-212 §3/§4 — the event's gallery photos. `event_photos` shipped in
  // increment 1 (PR #741) and, like its vendor twin, had never been read by
  // anything. Empty for ~all events today, so the block and the JSON-LD change
  // are both no-ops until photos exist.
  const eventGallery = await getEventGallery(getCloudflareDb(), event.id, event.name);
  // OPE-265 — the primary CTA. Without a ticket URL the page used to render no
  // outbound button at all (91% of upcoming events). The source_url fallback
  // must pass the shape check AND the aggregator gate the ingestion paths use
  // for ticket_url; one small query, and only when there is no ticket URL. A
  // failed gate read drops the fallback, never the page.
  let vettedSourceUrl: string | null = null;
  if (!event.ticketUrl?.trim() && isFairgoerSourceUrl(event.sourceUrl)) {
    try {
      vettedSourceUrl = await gateUrlOnce(getCloudflareDb(), event.sourceUrl, "ticket");
    } catch (error) {
      await logError(getCloudflareDb(), {
        message: "Event CTA classification gate read failed",
        error,
        source: "app/events/[slug]/page.tsx:primaryCta",
        context: { slug },
      });
    }
  }
  const primaryCta = pickEventCta({
    ticketUrl: event.ticketUrl,
    vettedSourceUrl,
    ticketPriceMaxCents: event.ticketPriceMaxCents,
  });
  let emitPerformerSubevents = false;
  try {
    emitPerformerSubevents =
      (getCloudflareEnv() as { EMIT_PERFORMER_SUBEVENTS?: string }).EMIT_PERFORMER_SUBEVENTS ===
      "true";
  } catch {
    /* default off */
  }

  const session = await auth();
  const vendorInfo = await getUserVendorInfo(session?.user?.id, event.id);
  const dateConflicts = vendorInfo
    ? await getVendorDateConflicts(vendorInfo.vendor.id, event.id, event.startDate, event.endDate)
    : [];
  // Apply-modal trust signals (Phase 5): only fetched when the current user
  // is a vendor who hasn't already applied, to avoid an unnecessary query for
  // the public detail page.
  const promoterStats =
    vendorInfo && !vendorInfo.existingApplication && event.promoterId
      ? await getPromoterResponseStats(event.promoterId)
      : null;
  // OPE-1805 — the roster includes TENTATIVE links (shown, marked). Anything
  // that asserts participation as fact — the confirmed count and the
  // schema.org performer/sponsor arrays — reads the confirmed subset only.
  const confirmedEventVendors = event.eventVendors.filter(
    (ev) => !isTentativeVendorLink(ev.status)
  );
  const confirmedVendorsCount = confirmedEventVendors.length;
  // Compute distance from vendor home base to venue
  const vendorDistance =
    vendorInfo?.vendor.latitude &&
    vendorInfo?.vendor.longitude &&
    event.venue?.latitude &&
    event.venue?.longitude
      ? haversineDistance(
          vendorInfo.vendor.latitude,
          vendorInfo.vendor.longitude,
          event.venue.latitude,
          event.venue.longitude
        )
      : null;
  const isAdmin = session?.user?.role === "ADMIN";
  const isVendor = !!vendorInfo;
  const isPastEvent = event.endDate ? new Date(event.endDate) < new Date() : false;

  // OPE-851 Scope A — the same canonical URL the JSON-LD emits, carried into a
  // contact link so a question about this event arrives identifying it. Built
  // here rather than inline so the two cannot drift: a link pointing at a
  // different URL than the one we publish would match nothing on arrival.
  // OPE-1326 — the edition key on a multi-edition series; this occPath also
  // feeds the EventSchema `url` below, so the two cannot disagree.
  const occPath = event.series
    ? occurrencePath(event.series.canonicalSlug, event.startDate, {
        editionMode: event.series.editionMode,
        editionKey: event.editionKey,
      })
    : null;
  const askAboutCanonicalUrl = occPath
    ? `${SITE_URL}${occPath}`
    : `${SITE_URL}/events/${event.slug}`;
  const askAboutHref = buildAskAboutEventMailto({
    eventName: event.name,
    year: occurrenceYear(event.startDate),
    canonicalUrl: askAboutCanonicalUrl,
  });
  const eventCategories = parseJsonArray(event.categories);
  // OPE-1923 — only a past page reads the series' next edition.
  const noticeNow = new Date();
  const [relatedEvents, relatedBlogPosts, alsoKnownAs, nextEdition] = await Promise.all([
    getRelatedEvents(event.id, event.venueId, eventCategories),
    getRelatedBlogPosts(event.id, event.name, eventCategories, event.seriesId ?? null),
    // OPE-517 — public name variants (never `historical`; see the helper).
    getPublicNameVariants(getCloudflareDb(), event.id, event.name),
    showsPastNotice(event, noticeNow)
      ? loadNextEdition(getCloudflareDb(), event, noticeNow).catch(async (error) => {
          // The notice still shows, with the venue/list fallback.
          await logError(getCloudflareDb(), {
            message: "Past-event notice: next-edition read failed",
            error,
            source: "app/events/[slug]/page.tsx:pastNotice",
            context: { slug },
          });
          return null;
        })
      : Promise.resolve(null),
  ]);
  const pastNotice = nextEdition
    ? pastEventNotice({
        event,
        next: nextEdition.next,
        hasOtherEditions: nextEdition.hasOtherEditions,
        nextAddressable: nextEdition.nextAddressable,
        now: noticeNow,
      })
    : pastEventNotice({ event, next: null, hasOtherEditions: false, now: noticeNow });

  // FAQ Phase A: only render for events in the FAQ_PILOT_EVENT_SLUGS env
  // allowlist. Visible section and JSON-LD share this array verbatim — see
  // MMATF-FAQ-Strategy.md §8.
  const faqItems = isFaqPilotEvent(event.slug)
    ? buildEventFaqItems({
        event,
        venue: event.venue,
        eventDays: event.eventDays,
      })
    : [];
  // OPE-1368 — stored URLs render through safeHref. An application link may
  // be a mailto: (two prod rows are), so that one also allows mailto.
  const applicationHref = safeHref(event.applicationUrl, { allowMailto: true });
  // OPE-1512 item 4 — null unless the call is positively open and current.
  const vendorCall = buildVendorCall(event.vendorCallRow, event, new Date());
  const vendorEligibilityText = vendorEligibilityLine(
    event.vendorEligibility,
    event.vendorEligibilityOrg
  );
  const vendorForms = await getLiveEventDocuments(getCloudflareDb(), event.id);
  const promoterWebsiteHref = safeHref(event.promoter?.website);
  // OPE-986 (A2 + B2) — which vendor CTA this page shows. `claimed` and the
  // contact come from their own read: the lite projection lacks them.
  const promoterVendorContact = await getPromoterVendorContact(
    getCloudflareDb(),
    event.promoter?.id
  );
  const ctaPromoter =
    event.promoter && promoterVendorContact
      ? {
          id: event.promoter.id,
          slug: event.promoter.slug,
          companyName: event.promoter.companyName,
          website: event.promoter.website,
          ...promoterVendorContact,
        }
      : null;
  const vendorCta = resolveVendorCta({
    applicationHref: applicationHref ?? null,
    applicationDeadline: event.applicationDeadline ? new Date(event.applicationDeadline) : null,
    promoter: ctaPromoter,
    promoterWebsiteHref: promoterWebsiteHref ?? null,
    signedIn: !!session,
    isVendor: !!vendorInfo,
    hasExistingApplication: !!vendorInfo?.existingApplication,
  });
  const vendorStickyLabel = stickyBarLabel(vendorCta);
  // OPE-1477 item 1 — who to ask, shown above our own "Ask about this event".
  const organizerContact = resolveOrganizerContact(ctaPromoter, promoterWebsiteHref ?? null);
  // OPE-1479 — the "Visiting" box. Venue Google options + the pet citation
  // date come from their own read: the lite venue projection lacks them.
  const visitingFacts = await getVisitingFacts(getCloudflareDb(), event.id, event.venueId);
  const visitingLines = resolveVisitingLines({
    petFriendly: event.petFriendly,
    petCitedOn: visitingFacts.petCitedOn,
    venueAccessibility: visitingFacts.venueAccessibility,
    venueParking: visitingFacts.venueParking,
    venuePetFriendly: visitingFacts.venuePetFriendly,
    parkingNotes: visitingFacts.parkingNotes,
    parkingCitedOn: visitingFacts.parkingCitedOn,
    accessibilityNotes: visitingFacts.accessibilityNotes,
    accessibilityCitedOn: visitingFacts.accessibilityCitedOn,
    placeholderPromoter: !ctaPromoter || isPlaceholderPromoter(ctaPromoter),
  });

  return (
    <>
      {/* PRINT1 (2026-06-08) — purpose-built print sheet. `hidden print:block`
          inside the component; rendered first in document order so a long
          screen page doesn't have to scroll past on tab/keyboard nav. */}
      <PrintEventSheet
        event={{
          name: event.name,
          slug: event.slug,
          description: event.description,
          startDate: event.startDate,
          endDate: event.endDate,
          discontinuousDates: event.discontinuousDates,
          eventDays: event.eventDays,
        }}
        venue={event.venue}
        promoter={event.promoter ? { name: event.promoter.companyName } : null}
      />
      {/* `screen-only` class is the inverse of `.print-sheet`: hidden on
          print via globals.css. Keeps all screen DOM unchanged so screen
          a11y / rendering is unaffected by the print template. */}
      <div className="screen-only mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-8">
        <DetailPageTracker type="event" slug={event.slug} name={event.name} />
        <ScrollDepthTracker pageType="event-detail" />
        {/* PRINT2 (2026-06-09) — listens for window.beforeprint so it
            catches both the in-page Print button and Ctrl+P/Cmd+P. */}
        <PrintBeacon entityType="EVENT" entityId={event.id} entitySlug={event.slug} />
        <EventSchema
          name={event.name}
          alternateNames={alsoKnownAs}
          slug={event.slug}
          description={event.description || undefined}
          startDate={event.startDate}
          endDate={event.endDate}
          imageUrl={event.imageUrl}
          galleryPhotos={eventGallery}
          url={
            occPath ? `${SITE_URL}${occPath}` : `https://meetmeatthefair.com/events/${event.slug}`
          }
          superEvent={event.series ? buildSuperEventRef(event.series) : undefined}
          venue={
            event.venue
              ? {
                  name: event.venue.name,
                  address: event.venue.address,
                  city: event.venue.city,
                  state: event.venue.state,
                  zip: event.venue.zip,
                  latitude: event.venue.latitude,
                  longitude: event.venue.longitude,
                  timezone: event.venue.timezone,
                }
              : null
          }
          stateCode={event.stateCode}
          organizer={
            event.promoter && event.promoter.slug !== "meet-me-at-the-fair"
              ? {
                  name: event.promoter.companyName,
                  url: event.promoter.website,
                }
              : {
                  name: "Meet Me at the Fair",
                  url: "https://meetmeatthefair.com",
                }
          }
          ticketPriceMinCents={event.ticketPriceMinCents}
          ticketPriceMaxCents={event.ticketPriceMaxCents}
          ticketUrl={event.ticketUrl}
          categories={parseJsonArray(event.categories)}
          datesConfirmed={event.datesConfirmed}
          lifecycleStatus={event.lifecycleStatus}
          pastUnconfirmed={isPastUnconfirmed(event)}
          previousStartDate={event.previousStartDate}
          previousEndDate={event.previousEndDate}
          eventDays={event.eventDays}
          vendors={dedupeByResolvedSlug(confirmedEventVendors, (ev) => ev.displayTarget.slug)
            .slice(0, 10)
            .map((ev) => ({
              // EH2 — structured-data name/url use the resolved display target
              // so brand_parent offices (LeafFilter) surface as the brand hub,
              // matching the visible lineup. Deduped so two offices of one
              // brand don't emit duplicate performers.
              name: ev.displayTarget.name,
              url: `https://meetmeatthefair.com/vendors/${ev.displayTarget.slug}`,
              // Drives schema.org performer-vs-sponsor placement (drizzle/0071).
              participationType: ev.participationType as
                "EXHIBITOR" | "SPONSOR_ONLY" | "SPONSOR_AND_EXHIBITOR" | undefined,
              // K18 Phase 2 (2026-06-06): per-occurrence scoping. NULL = series-
              // wide -> appears in top-level performer/sponsor arrays. Non-NULL
              // = scoped to that occurrence -> EventSchema emits the vendor
              // under the matching subEvent's performer/sponsor array instead.
              eventDayId: ev.eventDayId ?? null,
            }))}
          createdAt={event.createdAt}
          // TAX1 Phase 3 (2026-06-02). Audience/access drives the
          // schema.org `audience` block + offers suppression for CLOSED
          // events (the SEO accuracy lever per A7). When the columns
          // are PUBLIC + OPEN (the default for the ~95% majority),
          // EventSchema emits the same shape as pre-TAX1 — no
          // behavior change.
          primaryAudience={event.primaryAudience}
          publicAccess={event.publicAccess}
          accessNotes={event.accessNotes}
          // OPE-114 — CONFIRMED acts → schema.org `performer` who-list (merged
          // with vendor-exhibitors in the builder). Sub-Event times gated OFF.
          performers={eventPerformerRows.map((r) => ({
            name: r.performerName,
            slug: r.performerSlug,
            performerType: r.performerType,
            actCategory: r.actCategory,
            sameAs: r.sameAs,
            imageUrl: r.imageUrl,
            billing: r.billing,
            performanceStart: r.performanceStart,
            performanceEnd: r.performanceEnd,
            stage: r.stage,
          }))}
          emitPerformerSubevents={emitPerformerSubevents}
        />
        <BreadcrumbSchema
          items={[
            { name: "Home", url: "https://meetmeatthefair.com" },
            { name: "Events", url: "https://meetmeatthefair.com/events" },
            { name: event.name, url: `https://meetmeatthefair.com/events/${event.slug}` },
          ]}
        />
        <FAQPageSchema items={faqItems} />
        {pastNotice && (
          <div
            className="mb-6 rounded-lg border border-border bg-muted p-4"
            data-testid="past-event-notice"
          >
            <p className="text-sm text-foreground">
              <strong>{pastNotice.lead}</strong>{" "}
              <Link
                href={pastNotice.href}
                className="font-medium text-royal hover:text-navy underline"
              >
                {pastNotice.linkText}
              </Link>
            </p>
          </div>
        )}
        {/* OPE-1098 — a TENTATIVE event whose date has passed is not an
            unconfirmed FUTURE event. Display-only: the data stays TENTATIVE. */}
        {isPastUnconfirmed(event) && (
          <div className="mb-6 rounded-lg border border-border bg-muted p-4">
            <p className="text-sm text-muted-foreground">
              <strong>{PAST_UNCONFIRMED_LABEL}</strong> — this event&apos;s date has passed, and we
              never confirmed with the organizer that it took place.
            </p>
          </div>
        )}
        {event.status === "TENTATIVE" && !isPastUnconfirmed(event) && (
          <div className="mb-6 rounded-lg border border-amber-200 bg-amber-50 p-4">
            <p className="text-sm text-amber-800">
              {shouldShowProjectedDateCopy(event) ? (
                // ⚠️ OPE-740 — the generic wording below is about the EVENT, not
                // the DATE, and reads as "probably right, we just haven't rung
                // them". For a projected row the date is the part that is
                // uncertain, and nobody told it to us: we generated it by
                // shifting last year's. Say that.
                <>
                  <strong>Projected dates</strong> — {DERIVED_DATE_EXPLANATION} We show them so you
                  can plan roughly, but check with the organizer before travelling.
                </>
              ) : (
                <>
                  <strong>Tentative Event</strong> — This event has not yet been verified by our
                  team. Details may be incomplete or inaccurate.
                </>
              )}
            </p>
          </div>
        )}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          <main className="lg:col-span-2 space-y-6">
            {/* UX-A1 item 1 (2026-06-04) — 3-tier hero fallback. Was: rendered
              nothing when event.imageUrl was null (which is 81% of events
              per the U9 audit — 179/946 have an image). Now:
                Tier 1: real imageUrl (existing path, unchanged)
                Tier 2: location card — venue name + city/state on a
                        category-tinted background, with a "View on Map"
                        link. Used when no imageUrl AND venue has coords
                        (~90% of venues).
                Tier 3: category banner — pure tinted card with category
                        name in large type. Used when no imageUrl AND no
                        venue coords (the rarest case).
              No external map tiles in tiers 2/3 to keep the page edge-
              renderable without new deps. Tier 2's "View on Map" link
              still routes to the existing Google Maps URL elsewhere on
              the page. */}
            {(() => {
              const categoryColors = getCategoryColors(parseJsonArray(event.categories));
              if (event.imageUrl) {
                // IMG1 §1b (2026-06-08) — blurred-fill hero (no crop).
                //
                // History of this hero's cropping fix:
                //   1. Pre-IMG1: the source was rendered via <Image fill
                //      object-cover>. A 1942×809 panorama in a 16:9 box lost
                //      ~26% of its width to dumb client-side center-crop.
                //      Kingfield (`kingfield-first-friday-artwalk-2026`) was
                //      the spec's named-bug example.
                //   2. First fix (commit 248b854, deployed 13:59Z 2026-06-08):
                //      moved cropping server-side via `fit=cover,gravity=auto`
                //      so Cloudflare's saliency algorithm picked the crop
                //      window. PROBLEM: for poster/text-heavy heroes (which
                //      describes Kingfield — title text on the left edge,
                //      figure illustration on the right), saliency latches
                //      onto the figure and shifts the crop further right,
                //      making it WORSE than center-crop (cuts off "KIN" of
                //      KINGFIELD on the left + "FREE • EVERY" on the bottom).
                //      Smart-crop optimizes for the wrong thing when the
                //      whole image is the content.
                //   3. This fix: don't crop at all. Show the full image with
                //      `object-contain`, fill the surrounding box space with
                //      a blurred-scaled copy of the same image as a decorative
                //      backdrop. Spec §1b calls this out as "Optional polish
                //      for odd ratios — blurred-fill backdrop preserves the
                //      whole image with no letterbox bars — good for a
                //      directory of unpredictable image shapes." Event hero
                //      images ARE unpredictable shapes (scraped + uploaded
                //      mix, poster + photo mix), so this default fits the
                //      whole cohort, not just the Kingfield case.
                //
                // Why a raw `<img>` instead of `<Image>`: the next/image
                // custom loader signature can't pass `fit`/`gravity`/`height`
                // per call, and we're emitting two image elements (backdrop
                // + foreground) where the simpler raw-img + cdnImage pattern
                // is cheapest. LCP preserved via `fetchpriority="high"` +
                // `loading="eager"` directly on the foreground <img>.
                //
                // Bytes: foreground responsive srcSet uses plain width-only
                // resizes (no crop params — `object-contain` does no cropping,
                // we just need the right pixel density per viewport). Backdrop
                // is a single tiny 200w blurred copy — CSS blur masks the
                // pixelation, and `scale-110` prevents the blur halo from
                // showing the box edge.
                const heroWidths = [400, 640, 800, 1200, 1600, 1942];
                const heroSrcSet = cdnSrcSet(event.imageUrl, heroWidths, (w) => ({
                  width: w,
                  format: "auto",
                  quality: 80,
                  onerror: "redirect",
                }));
                const heroSrc = cdnImage(event.imageUrl, {
                  width: 1600,
                  format: "auto",
                  quality: 80,
                  onerror: "redirect",
                });
                const backdropSrc = cdnImage(event.imageUrl, {
                  width: 200,
                  format: "auto",
                  quality: 60,
                  onerror: "redirect",
                });
                return (
                  <div className="aspect-video rounded-xl overflow-hidden bg-muted relative">
                    {/* Blurred backdrop — decorative, fills the box. Marked
                      aria-hidden because the foreground <img> already
                      carries the accessible alt text.

                      Skip when cdnImage couldn't produce a meaningfully
                      smaller backdrop URL (unknown foreign host with no
                      host-side resize convention). Without this skip, the
                      backdrop would be a duplicate full-res download just
                      for the blur effect; bg-muted shows through fine. */}
                    {backdropSrc !== heroSrc && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={backdropSrc}
                        alt=""
                        aria-hidden="true"
                        data-hero-backdrop
                        className="absolute inset-0 w-full h-full object-cover scale-110 blur-2xl"
                      />
                    )}
                    {/* Foreground — full image, no crop. `object-contain`
                      letterboxes; the blurred backdrop fills the bars so
                      they don't look empty. */}
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={heroSrc}
                      srcSet={heroSrcSet}
                      sizes="(max-width: 1024px) 100vw, 66vw"
                      alt={event.name}
                      fetchPriority="high"
                      loading="eager"
                      decoding="async"
                      className="relative w-full h-full object-contain"
                    />
                  </div>
                );
              }
              const hasCoords = !!(event.venue?.latitude && event.venue?.longitude);
              if (hasCoords && event.venue) {
                const mapsUrl = venueMapsHref(event.venue);
                return (
                  <div
                    className={`aspect-video rounded-xl overflow-hidden ${categoryColors.bg} relative flex items-center justify-center`}
                  >
                    <div className="text-center px-6">
                      <MapPin
                        className={`w-12 h-12 ${categoryColors.icon} mx-auto mb-3`}
                        aria-hidden="true"
                      />
                      <p className={`text-xl font-semibold ${categoryColors.icon}`}>
                        {event.venue.name}
                      </p>
                      <p className={`text-sm ${categoryColors.icon} opacity-80 mt-1`}>
                        {event.venue.city}, {event.venue.state}
                      </p>
                      {/* OPE-392 Ask B — directions is attendance intent, and
                          the strongest pre-visit signal we have. It probed zero
                          not because nobody clicks it but because nothing
                          recorded the click. */}
                      <TrackedActionLink
                        event="directions_click"
                        entityType="EVENT"
                        entitySlug={event.slug}
                        href={mapsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`inline-flex items-center min-h-[24px] gap-1 mt-3 text-sm ${categoryColors.icon} underline hover:no-underline`}
                      >
                        View on Map <ExternalLink className="w-3 h-3" />
                      </TrackedActionLink>
                    </div>
                  </div>
                );
              }
              // Tier 3 — pure category banner. Last-resort but still
              // branded; never the gray void that was previously shown.
              const primaryCategory = parseJsonArray(event.categories)[0] || "Event";
              return (
                <div
                  className={`aspect-video rounded-xl overflow-hidden ${categoryColors.bg} relative flex items-center justify-center`}
                >
                  <div className="text-center px-6">
                    <Tag
                      className={`w-12 h-12 ${categoryColors.icon} mx-auto mb-3`}
                      aria-hidden="true"
                    />
                    <p className={`text-2xl font-semibold ${categoryColors.icon}`}>
                      {primaryCategory}
                    </p>
                    <p className={`text-sm ${categoryColors.icon} opacity-80 mt-1`}>
                      Event details below
                    </p>
                  </div>
                </div>
              );
            })()}

            {(() => {
              const categories = parseJsonArray(event.categories);
              const tags = parseJsonArray(event.tags);
              // OPE-884 — the split moved to src/lib/events/public-tags.ts.
              // What lived here was a denylist of NAMES, so every tag a new
              // emitter invented walked straight through it: by 2026-09-10
              // `src:daily-discovery`, `needs-enrichment` and
              // `needs-enrichment:image` were leaking to visitors on 64 of 573
              // upcoming events. The replacement keys on the SHAPE of an
              // internal tag (namespaced / versioned / `needs-*`), which is the
              // only form that holds without the emitters telling us first.
              const publicTags = filterPublicTags(tags);
              return (
                <>
                  <div>
                    <div className="flex flex-wrap gap-2 mb-3">
                      {event.featured && <Badge variant="warning">Featured</Badge>}
                      {isPastUnconfirmed(event) ? (
                        <Badge variant="default">{PAST_UNCONFIRMED_LABEL}</Badge>
                      ) : (
                        event.status === "TENTATIVE" && (
                          <Badge variant="info">Tentative — Unverified</Badge>
                        )
                      )}
                      {/* TAX1 Phase 3 (2026-06-02) — A6 audience/access label.
                        Renders only for non-default audience/access pairs
                        (MEMBERS, TRADE, CLOSED variants). PUBLIC + OPEN
                        events show no badge per the dev-email spec
                        ("avoid clutter"). */}
                      {(() => {
                        const audienceBadge = formatAudienceBadge(
                          event.primaryAudience,
                          event.publicAccess,
                          event.accessNotes
                        );
                        return audienceBadge ? (
                          <Badge variant={audienceBadge.variant}>{audienceBadge.label}</Badge>
                        ) : null;
                      })()}
                      {categories.map((cat) => (
                        <Badge key={cat} className={getCategoryBadgeClass(cat)}>
                          {cat}
                        </Badge>
                      ))}
                    </div>
                    <div className="flex items-start justify-between gap-4">
                      <div>
                        <h1 className="text-3xl md:text-4xl font-bold text-foreground">
                          {event.name}
                        </h1>
                        {/* OPE-517 — the names the organizer and others use. */}
                        {alsoKnownAs.length > 0 && (
                          <p className="mt-1 text-sm text-muted-foreground" data-also-known-as>
                            Also known as {alsoKnownAs.join(" · ")}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-2 print:hidden">
                        <FavoriteButton type="EVENT" id={event.id} slug={event.slug} size="lg" />
                        <ShareButtons
                          url={`https://meetmeatthefair.com/events/${event.slug}`}
                          title={event.name}
                          description={event.description || undefined}
                          entityType="EVENT"
                          entityId={event.id}
                          entitySlug={event.slug}
                        />
                        {/* MMATF-UIUX-PrintSheet-Spec Item 1 — paper handoff
                          for the fairs audience. Single button triggers
                          window.print(); modern browsers offer "Save as
                          PDF" in the same dialog so we don't need a
                          separate Download PDF button. */}
                        <PrintButton label="Print" />
                      </div>
                    </div>
                    {(event.viewCount ?? 0) > 10 && (
                      <p
                        data-view-count
                        className="text-sm text-muted-foreground flex items-center gap-1 mt-1 print:hidden"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        {(event.viewCount ?? 0).toLocaleString()} views
                      </p>
                    )}
                  </div>

                  <div className="prose prose-gray max-w-none">
                    <p className="text-muted-foreground whitespace-pre-wrap">
                      {event.description || "No description available."}
                    </p>
                  </div>

                  {/* OPE-212 §3 — public gallery. Greenlit by John 2026-07-15.
                      Renders nothing when the event has no photos, so it costs
                      nothing on the ~all events without one. The hero above
                      keeps its fetchpriority: this block never renders the
                      hero, so it cannot compete for LCP. */}
                  <EventGallery images={eventGallery} eventName={event.name} />

                  {/* OPE-114 — "Who's Performing" (CONFIRMED acts only; renders
                      null when there are none, so zero weight for the ~all
                      events without a lineup yet). */}
                  <WhosPerforming performers={eventPerformerRows} />

                  {publicTags.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {publicTags.map((tag) => (
                        <span
                          key={tag}
                          className="px-2 py-1 bg-muted text-muted-foreground text-sm rounded"
                        >
                          #{tag}
                        </span>
                      ))}
                    </div>
                  )}
                </>
              );
            })()}

            <EventFAQSection items={faqItems} />

            <SameDayEventsButton
              slug={event.slug}
              startDate={event.startDate}
              endDate={event.endDate}
            />

            {event.eventVendors.length > 0 &&
              (() => {
                // Split the vendor lineup by participation_type (drizzle/0071,
                // 2026-05-16 analyst spec). Per Q3 decision: vendors with
                // SPONSOR_AND_EXHIBITOR appear in BOTH sections; the
                // Exhibitors-section card shows a small "Sponsor" badge to
                // signal cross-membership without burying the sponsor info.
                // Alphabetical sort within each section comes from the
                // upstream query order (event-vendor list sorted by businessName
                // COLLATE NOCASE — see memory project_event_lifecycle.md).
                //
                // K18 Phase 2 (drizzle/0114, 2026-06-06): within each section
                // we layer one MORE split — by event_day_id. groupVendorsByDay
                // suppresses headings entirely when the lineup is purely
                // series-wide (today's data, all event_day_id IS NULL), so
                // pre-K18 events render exactly as before. When per-day links
                // exist, "Regular participants" appears first, then each date
                // chronologically.
                type EvRow = (typeof event.eventVendors)[number];
                const isExhib = (ev: EvRow) =>
                  ev.participationType === "EXHIBITOR" ||
                  ev.participationType === "SPONSOR_AND_EXHIBITOR" ||
                  // Legacy rows that pre-date the column default to EXHIBITOR
                  // semantics. Treat undefined / null the same way.
                  ev.participationType == null;
                const isSponsor = (ev: EvRow) =>
                  ev.participationType === "SPONSOR_ONLY" ||
                  ev.participationType === "SPONSOR_AND_EXHIBITOR";

                // OPE-1805 — tentative links sort after confirmed ones. The
                // sort is stable, so each half keeps the query's alphabetical
                // order.
                const confirmedFirst = [...event.eventVendors].sort(
                  (a, b) =>
                    Number(isTentativeVendorLink(a.status)) -
                    Number(isTentativeVendorLink(b.status))
                );
                const exhibitors = confirmedFirst.filter(isExhib);
                const sponsors = confirmedFirst.filter(isSponsor);
                const hasTentative = confirmedFirst.some((ev) => isTentativeVendorLink(ev.status));
                const tentativeNote = hasTentative ? (
                  <p className="mb-4 text-sm text-muted-foreground">{TENTATIVE_VENDOR_NOTE}</p>
                ) : null;

                const exhibitorGroups = groupVendorsByDay(exhibitors, event.eventDays);
                const sponsorGroups = groupVendorsByDay(sponsors, event.eventDays);

                const renderVendorCard = (ev: EvRow, showSponsorBadge: boolean) => (
                  <Link
                    key={ev.vendor.id}
                    href={`/vendors/${ev.displayTarget.slug}`}
                    className="flex items-center gap-3 p-3 rounded-lg hover:bg-muted transition-colors"
                  >
                    <div className="w-10 h-10 rounded-full bg-muted flex items-center justify-center relative overflow-hidden">
                      {ev.vendor.logoUrl ? (
                        <Image
                          src={ev.vendor.logoUrl}
                          alt={ev.displayTarget.name}
                          fill
                          sizes="40px"
                          className="object-cover"
                        />
                      ) : (
                        <Store className="w-5 h-5 text-muted-foreground" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="font-medium text-foreground flex items-center gap-2">
                        <span className="truncate">
                          {/* EH2 — resolved display target. brand_parent /
                              operator offices (e.g. LeafFilter) collapse to
                              the brand name + hub link so the public never
                              sees the regional office; self/both/INDEPENDENT
                              rows render as themselves. Pairs with the
                              dedupe-by-slug below and the middleware 301. */}
                          {ev.displayTarget.name}
                        </span>
                        {/* UX-R3 (2026-06-07) — semantic-token migration. Shape kept
                          custom (text-[10px], rounded not rounded-full) to preserve
                          the inline-with-business-name layout; only the color pair
                          moves to amber-light + amber-bg-fg (~17:1 contrast). */}
                        {showSponsorBadge && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide bg-amber-light text-amber-bg-fg">
                            Sponsor
                          </span>
                        )}
                        {isTentativeVendorLink(ev.status) && (
                          <Badge variant="info">Tentative</Badge>
                        )}
                      </p>
                      {ev.vendor.vendorType && (
                        <p className="text-sm text-muted-foreground truncate">
                          {ev.vendor.vendorType}
                        </p>
                      )}
                    </div>
                  </Link>
                );

                // Render a single group's vendor cards (with optional heading
                // when grouping is active). When `heading` is empty string,
                // the group is the only group (pre-K18-style flat render) and
                // we skip the heading + extra wrapper.
                const renderGroupBody = (
                  group: (typeof exhibitorGroups)[number],
                  renderBadge: (ev: EvRow) => boolean,
                  takeLimit: number | null
                ) => {
                  // EH2 — dedupe by resolved slug BEFORE the take-limit so two
                  // offices of one brand_parent brand collapse to a single
                  // brand card (no-op for the common all-distinct case).
                  const deduped = dedupeByResolvedSlug(
                    group.vendors,
                    (ev) => ev.displayTarget.slug
                  );
                  const cards = (takeLimit != null ? deduped.slice(0, takeLimit) : deduped).map(
                    (ev) => renderVendorCard(ev, renderBadge(ev))
                  );
                  if (group.heading === "") {
                    return <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">{cards}</div>;
                  }
                  return (
                    <div key={group.key} className="space-y-3">
                      <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                        {group.heading}
                      </h3>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">{cards}</div>
                    </div>
                  );
                };

                return (
                  <>
                    {exhibitors.length > 0 && (
                      <Card>
                        <CardHeader>
                          <div className="flex items-center justify-between">
                            <h2 className="text-xl font-semibold text-foreground flex items-center gap-2">
                              <Store className="w-5 h-5" />
                              Exhibitors ({exhibitors.length})
                            </h2>
                            {exhibitors.length > 8 && (
                              <Link
                                href={`/events/${event.slug}/vendors`}
                                className="inline-flex items-center min-h-[24px] text-sm text-royal hover:text-navy font-medium"
                              >
                                View all
                              </Link>
                            )}
                          </div>
                        </CardHeader>
                        <CardContent>
                          {exhibitors.some((ev) => isTentativeVendorLink(ev.status)) &&
                            tentativeNote}
                          {exhibitorGroups.length === 1 && exhibitorGroups[0].heading === "" ? (
                            // Pre-K18 / single-day path -- render flat, exactly as before.
                            renderGroupBody(
                              exhibitorGroups[0],
                              (ev) => ev.participationType === "SPONSOR_AND_EXHIBITOR",
                              8
                            )
                          ) : (
                            // K18 grouped path -- one section per group, with headings.
                            // No per-group cap here; the section-level "View all"
                            // link absorbs the size for events with deep lineups.
                            <div className="space-y-6">
                              {exhibitorGroups.map((group) =>
                                renderGroupBody(
                                  group,
                                  (ev) => ev.participationType === "SPONSOR_AND_EXHIBITOR",
                                  null
                                )
                              )}
                            </div>
                          )}
                          {exhibitors.length > 8 && exhibitorGroups.length === 1 && (
                            <div className="mt-4 text-center">
                              <Link
                                href={`/events/${event.slug}/vendors`}
                                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-royal hover:text-navy hover:bg-brand-blue-light rounded-lg transition-colors"
                              >
                                View all {exhibitors.length} exhibitors
                              </Link>
                            </div>
                          )}
                        </CardContent>
                      </Card>
                    )}

                    {sponsors.length > 0 && (
                      <Card>
                        <CardHeader>
                          <h2 className="text-xl font-semibold text-foreground flex items-center gap-2">
                            <Store className="w-5 h-5" />
                            Sponsors ({sponsors.length})
                          </h2>
                        </CardHeader>
                        <CardContent>
                          {sponsors.some((ev) => isTentativeVendorLink(ev.status)) && tentativeNote}
                          {sponsorGroups.length === 1 && sponsorGroups[0].heading === "" ? (
                            renderGroupBody(sponsorGroups[0], () => false, 8)
                          ) : (
                            <div className="space-y-6">
                              {sponsorGroups.map((group) =>
                                renderGroupBody(group, () => false, null)
                              )}
                            </div>
                          )}
                        </CardContent>
                      </Card>
                    )}
                  </>
                );
              })()}
            {/* OPE-317 — signup where readers already are. Event pages are the
                site's highest-traffic surface; the footer form they never
                scroll to is the same form. */}
            <NewsletterSignupBlock source="event-detail" />
          </main>

          <aside className="space-y-6">
            <Card>
              <CardContent className="p-6 space-y-4">
                {/* UX-A1 item 2 (V1, 2026-06-04) — dropped the decorative
                  Calendar icon that sat to the left of the date text. The
                  AddToCalendar button inside the same row already renders
                  a calendar icon; having two calendars side-by-side read
                  as a duplicate to users in the working-notes review.
                  Date text aligns flush-left instead. */}
                <div className="flex items-start gap-3">
                  <div className="flex-1">
                    <div className="flex items-center justify-between">
                      <p className="font-medium text-foreground">
                        {event.discontinuousDates && event.eventDays?.length
                          ? formatDiscontinuousDates(
                              isAdmin || isVendor
                                ? event.eventDays
                                : event.eventDays.filter((d: any) => !d.vendorOnly)
                            )
                          : formatDateRange(
                              isAdmin || isVendor
                                ? event.startDate
                                : (event.publicStartDate ?? event.startDate),
                              isAdmin || isVendor
                                ? event.endDate
                                : (event.publicEndDate ?? event.endDate)
                            )}
                      </p>
                      <AddToCalendar
                        title={event.name}
                        description={event.description || undefined}
                        location={
                          event.venue
                            ? `${event.venue.name}, ${event.venue.address}, ${event.venue.city}, ${event.venue.state} ${event.venue.zip}`
                            : undefined
                        }
                        startDate={event.startDate}
                        endDate={event.endDate}
                        url={`https://meetmeatthefair.com/events/${event.slug}`}
                        variant="icon"
                        eventSlug={event.slug}
                        eventDays={event.eventDays}
                      />
                    </div>
                    {/* OPE-1893 — the organizer's recurring schedule in their own
                        words ("Sundays June 14 – September 27"). Never turned
                        into dates; shown as stated. */}
                    {event.scheduleText ? (
                      <p
                        className="text-sm text-foreground flex items-start gap-1 mt-1"
                        data-testid="event-schedule-text"
                      >
                        <Clock className="w-4 h-4 mt-0.5 shrink-0" />
                        {event.scheduleText}
                      </p>
                    ) : null}
                    {event.eventDays && event.eventDays.length > 0 ? (
                      <>
                        {/* E.2a (F2 public consumer, 2026-06-09) — per-
                            occurrence art for events that ship day-
                            specific images via PR #412's schema. Renders
                            null when no day has imageUrl set, so this
                            adds zero visual weight to the 99%+ of events
                            that don't use the feature yet. */}
                        <EventDayImageStrip days={event.eventDays} className="mt-3" />
                        <DailyScheduleDisplay
                          days={event.eventDays}
                          discontinuousDates={event.discontinuousDates ?? false}
                          className="mt-2"
                          showVendorDays={isAdmin ? "all" : isVendor ? "badge" : "hide"}
                        />
                      </>
                    ) : event.scheduleText ? null : event.discontinuousDates ? (
                      // Season-span case (analyst P7b sub-case): discontinuousDates
                      // is set but no event_days back it (e.g., "every Saturday
                      // May–October" stored as just a start/end range with the
                      // flag). Give the user a recurring/periodic cue rather
                      // than letting the bare multi-month range carry no signal.
                      <p className="text-sm text-muted-foreground flex items-center gap-1 mt-1">
                        <Clock className="w-4 h-4" />
                        Recurring event — see description for specific dates
                      </p>
                    ) : (
                      <p className="text-sm text-muted-foreground flex items-center gap-1 mt-1">
                        <Clock className="w-4 h-4" />
                        Hours not listed — check with organizer
                      </p>
                    )}
                  </div>
                </div>

                {event.venue ? (
                  <div className="flex items-start gap-3">
                    <MapPin className="w-5 h-5 text-royal mt-0.5" />
                    <div>
                      <Link
                        href={`/venues/${event.venue.slug}`}
                        className="inline-flex items-center min-h-[24px] font-medium text-foreground hover:text-navy"
                      >
                        {event.venue.name}
                      </Link>
                      <p className="text-sm text-muted-foreground">
                        {event.venue.address}
                        <br />
                        {event.venue.city}, {event.venue.state} {event.venue.zip}
                      </p>
                      <a
                        href={venueMapsHref(event.venue)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center min-h-[24px] gap-1 text-xs text-royal hover:text-navy mt-1"
                      >
                        <ExternalLink className="w-3 h-3" />
                        View on Google Maps
                      </a>
                      {vendorDistance != null && (
                        <p className="text-sm text-purple-600 font-medium mt-1">
                          {formatDistance(vendorDistance)} from your home base
                        </p>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start gap-3">
                    <MapPin className="w-5 h-5 text-muted-foreground mt-0.5" />
                    <div>
                      <p className="text-sm text-muted-foreground">Venue to be announced</p>
                    </div>
                  </div>
                )}

                <div className="flex items-start gap-3">
                  <Tag className="w-5 h-5 text-royal mt-0.5" />
                  <div>
                    <p className="font-medium text-foreground">
                      {formatPrice(event.ticketPriceMinCents, event.ticketPriceMaxCents)}
                    </p>
                    {/* OPE-1151 — admission / access detail, on EVERY event
                        that has it. Its only previous reader was the audience
                        badge, which is null at PUBLIC + OPEN, so Guilford's
                        senior rate and Pemaquid's wheelchair answer never
                        reached the page. Deliberately outside any
                        audience/access condition. */}
                    {(() => {
                      const accessNotesText = publicAccessNotes(event.accessNotes);
                      return accessNotesText ? (
                        <p
                          className="text-sm text-muted-foreground mt-1 whitespace-pre-line"
                          data-testid="event-access-notes"
                        >
                          {accessNotesText}
                        </p>
                      ) : null;
                    })()}
                  </div>
                </div>

                {/* Vendor Decision Fields */}
                {(event.vendorFeeMinCents != null || event.vendorFeeMaxCents != null) && (
                  <div className="flex items-start gap-3">
                    <DollarSign className="w-5 h-5 text-green-600 mt-0.5" />
                    <div>
                      <p className="text-sm text-muted-foreground">Vendor/Booth Fee</p>
                      <p className="font-medium text-foreground">
                        {formatPrice(event.vendorFeeMinCents, event.vendorFeeMaxCents)}
                      </p>
                      {event.vendorFeeNotes && (
                        <p className="text-xs text-muted-foreground mt-0.5">
                          {event.vendorFeeNotes}
                        </p>
                      )}
                      {(() => {
                        // OPE-1913 — hand the published fee to the profit calculator.
                        const href = buildShowProfitHref(
                          event.name,
                          event.vendorFeeMinCents,
                          event.vendorFeeMaxCents
                        );
                        return href ? (
                          <Link
                            href={href}
                            prefetch={false}
                            className="mt-1 inline-block text-sm text-royal hover:underline"
                            data-testid="show-profit-link"
                          >
                            Is this show worth it? Estimate your profit
                          </Link>
                        ) : null;
                      })()}
                    </div>
                  </div>
                )}

                {event.indoorOutdoor && (
                  <div className="flex items-start gap-3">
                    {event.indoorOutdoor === "INDOOR" ? (
                      <Home className="w-5 h-5 text-royal mt-0.5" />
                    ) : (
                      <Trees className="w-5 h-5 text-green-500 mt-0.5" />
                    )}
                    <div>
                      <p className="font-medium text-foreground">
                        {event.indoorOutdoor === "INDOOR"
                          ? "Indoor"
                          : event.indoorOutdoor === "OUTDOOR"
                            ? "Outdoor"
                            : "Indoor & Outdoor"}
                      </p>
                    </div>
                  </div>
                )}

                {/* OPE-1061 — the EVENT's own answer only (never the venue's).
                    UNSET / NOT_PUBLISHED render nothing; NO renders the
                    service-animal exception, never a bare "No". */}
                {(() => {
                  const pet = petPolicyDisplay(event.petFriendly);
                  if (!pet) return null;
                  return (
                    <div className="flex items-start gap-3" data-testid="event-pet-policy">
                      <PawPrint
                        className={`w-5 h-5 mt-0.5 ${pet.tone === "allowed" ? "text-green-600" : "text-amber-600"}`}
                      />
                      <div>
                        <p className="font-medium text-foreground">{pet.label}</p>
                      </div>
                    </div>
                  );
                })()}

                {(event.estimatedAttendance || event.eventScale) && (
                  <div className="flex items-start gap-3">
                    <Users className="w-5 h-5 text-purple-500 mt-0.5" />
                    <div>
                      {event.estimatedAttendance && (
                        <p className="font-medium text-foreground">
                          ~{event.estimatedAttendance.toLocaleString()} attendees
                        </p>
                      )}
                      {event.eventScale && (
                        <p className="text-sm text-muted-foreground">
                          {event.eventScale === "SMALL"
                            ? "Small community event"
                            : event.eventScale === "MEDIUM"
                              ? "Regional event"
                              : event.eventScale === "LARGE"
                                ? "Large state-level event"
                                : "Major multi-state event"}
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {event.walkInsAllowed && (
                  <div className="flex items-start gap-3">
                    <CheckCircle className="w-5 h-5 text-green-500 mt-0.5" />
                    <div>
                      <p className="font-medium text-foreground">Walk-in Vendors Welcome</p>
                    </div>
                  </div>
                )}

                {(event.applicationDeadline ||
                  event.applicationUrl ||
                  event.applicationInstructions ||
                  vendorEligibilityText) && (
                  <div className="flex items-start gap-3">
                    <FileText className="w-5 h-5 text-amber-500 mt-0.5" />
                    <div>
                      <p className="text-sm text-muted-foreground">Vendor Applications</p>
                      {/* OPE-1564 — who may be a vendor, one plain line. Null
                          for OPEN (the default), so an event with no value set
                          renders exactly as before. */}
                      {vendorEligibilityText && (
                        <p
                          className="text-sm font-medium text-foreground"
                          data-testid="event-vendor-eligibility"
                        >
                          {vendorEligibilityText}
                        </p>
                      )}
                      {event.applicationDeadline && (
                        <p
                          className={`text-sm font-medium ${new Date(event.applicationDeadline) < new Date() ? "text-destructive" : "text-foreground"}`}
                        >
                          Deadline: {formatDateMedium(event.applicationDeadline)}
                          {new Date(event.applicationDeadline) < new Date() && " (Passed)"}
                        </p>
                      )}
                      {event.applicationInstructions && (
                        <p className="text-xs text-muted-foreground mt-0.5">
                          {event.applicationInstructions}
                        </p>
                      )}
                      {applicationHref && (
                        <OutboundEventLink
                          kind="application"
                          eventSlug={event.slug}
                          href={applicationHref}
                          className="text-sm text-royal hover:underline mt-1 inline-block"
                        >
                          Apply Now →
                        </OutboundEventLink>
                      )}
                    </div>
                  </div>
                )}

                {/* OPE-1580 — blank forms a person posted, for organizers who only
                    email their packet. Renders only while a form is live. */}
                {vendorForms.length > 0 && (
                  <div className="flex items-start gap-3" data-testid="event-vendor-forms">
                    <FileText className="w-5 h-5 text-amber-500 mt-0.5" />
                    <div className="min-w-0">
                      <p className="text-sm text-muted-foreground">Vendor forms</p>
                      <ul className="mt-1 space-y-1">
                        {vendorForms.map((doc) => (
                          <li key={doc.id} className="text-sm">
                            <a
                              href={`/api/event-documents/${doc.id}`}
                              className="text-royal hover:underline"
                            >
                              {doc.displayName}
                            </a>{" "}
                            <span className="text-muted-foreground">
                              ({eventDocumentTypeAndSize(doc.mimeType, doc.sizeBytes)})
                            </span>
                          </li>
                        ))}
                      </ul>
                      {[
                        ...new Set(
                          vendorForms.map((d) =>
                            eventDocumentProvenance(d.sourceOrganizer, d.receivedAt)
                          )
                        ),
                      ].map((line) => (
                        <p key={line} className="text-xs text-muted-foreground mt-1">
                          {line}
                        </p>
                      ))}
                      <p className="text-xs text-muted-foreground mt-0.5">
                        Send your completed form to the organizer, not to us.
                      </p>
                    </div>
                  </div>
                )}

                {/* OPE-709 — application routes that are NOT commercial-vendor.
                    Rendered as its OWN section, deliberately separate from
                    "Vendor Applications" above: a booth costs hundreds of
                    dollars and closes months ahead, an exhibit entry costs $1–2
                    and closes two to four weeks out through a different
                    department. Merging them is what left a photographer with a
                    sentence saying the page she needed exists, and no link. */}
                {event.applicationRoutes?.length > 0 && (
                  <div className="flex items-start gap-3">
                    <FileText className="w-5 h-5 text-amber-500 mt-0.5" />
                    <div className="min-w-0">
                      <p className="text-sm text-muted-foreground">
                        Exhibitor &amp; Competition Entries
                      </p>
                      {event.applicationRoutes
                        // OPE-1368 — a route's URL renders through safeHref.
                        .map((r) => ({ ...r, safeUrl: safeHref(r.url, { allowMailto: true }) }))
                        .map((route) => (
                          <div key={route.id} className="mt-1">
                            {route.department && (
                              <p className="text-sm font-medium text-foreground">
                                {route.department}
                              </p>
                            )}
                            {/* Dates render ONLY when stored. NULL means "not
                              confirmed" and is never filled in from the event's
                              own dates — there is no rule to infer from, and a
                              guessed deadline that makes someone miss an entry
                              is worse than no deadline. */}
                            {route.closesAt && (
                              <p
                                className={`text-sm ${new Date(route.closesAt) < new Date() ? "text-destructive" : "text-foreground"}`}
                              >
                                Entries close: {formatDateMedium(route.closesAt)}
                                {new Date(route.closesAt) < new Date() && " (Passed)"}
                              </p>
                            )}
                            {route.notes && (
                              <p className="text-xs text-muted-foreground mt-0.5">{route.notes}</p>
                            )}
                            {route.safeUrl && (
                              <OutboundEventLink
                                kind="application"
                                eventSlug={event.slug}
                                href={route.safeUrl}
                                className="text-sm text-royal hover:underline mt-1 inline-block"
                              >
                                Enter or view rules →
                              </OutboundEventLink>
                            )}
                            {!route.safeUrl && route.contactEmail && (
                              <a
                                href={`mailto:${route.contactEmail}`}
                                className="text-sm text-royal hover:underline mt-1 inline-block break-all"
                              >
                                {route.contactEmail}
                              </a>
                            )}
                          </div>
                        ))}
                    </div>
                  </div>
                )}

                {primaryCta && (
                  <OutboundEventLink
                    kind="ticket"
                    eventSlug={event.slug}
                    href={primaryCta.url}
                    ctaSource={primaryCta.ctaSource}
                  >
                    <Button className="w-full" size="lg">
                      <ExternalLink className="w-4 h-4 mr-2" />
                      {primaryCta.label}
                    </Button>
                  </OutboundEventLink>
                )}

                {isAdmin && (
                  <div data-admin-controls className="space-y-2 mt-3 pt-3 border-t print:hidden">
                    <Link href={`/admin/events/${event.id}/vendors`}>
                      <Button className="w-full">
                        <UserPlus className="w-4 h-4 mr-2" />
                        Manage Vendors
                      </Button>
                    </Link>
                    <Link href={`/admin/events/${event.id}/edit`}>
                      <Button variant="outline" className="w-full">
                        <Pencil className="w-4 h-4 mr-2" />
                        Edit Event
                      </Button>
                    </Link>
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Vendor Application Section — OPE-986 B2: only where the promoter has
                claimed the listing (or the vendor already has a row here). */}
            {vendorInfo && vendorCta.kind === "in_app" && (
              <Card id="vendor-apply">
                <CardHeader>
                  <h3 className="font-semibold text-foreground flex items-center gap-2">
                    <Store className="w-5 h-5" />
                    Vendor Participation
                  </h3>
                </CardHeader>
                <CardContent>
                  {vendorInfo.existingApplication ? (
                    <div className="text-center">
                      <Badge
                        variant={
                          STATUS_BADGE_VARIANTS[
                            vendorInfo.existingApplication.status as EventVendorStatus
                          ] ?? "warning"
                        }
                      >
                        Application {vendorInfo.existingApplication.status}
                      </Badge>
                      <p className="text-sm text-muted-foreground mt-2">
                        {vendorInfo.existingApplication.status === "APPLIED" &&
                          "Your application is being reviewed."}
                        {vendorInfo.existingApplication.status === "WAITLISTED" &&
                          "You're on the waitlist."}
                        {vendorInfo.existingApplication.status === "APPROVED" &&
                          "You've been approved!"}
                        {vendorInfo.existingApplication.status === "CONFIRMED" &&
                          "You're confirmed to participate!"}
                        {vendorInfo.existingApplication.status === "REJECTED" &&
                          "Your application was not accepted."}
                        {vendorInfo.existingApplication.status === "WITHDRAWN" &&
                          "You withdrew your application."}
                        {vendorInfo.existingApplication.status === "CANCELLED" &&
                          "Your participation was cancelled."}
                        {vendorInfo.existingApplication.status === "INTERESTED" &&
                          "You've expressed interest."}
                        {vendorInfo.existingApplication.status === "INVITED" &&
                          "You've been invited to participate!"}
                      </p>
                    </div>
                  ) : vendorInfo.vendor.commercial && event.commercialVendorsAllowed === false ? (
                    <div className="text-center">
                      <AlertCircle className="w-8 h-8 text-amber-500 mx-auto mb-2" />
                      <p className="text-sm text-muted-foreground">
                        This event does not allow commercial vendors.
                      </p>
                    </div>
                  ) : (
                    <>
                      {dateConflicts.length > 0 && (
                        <div className="flex items-start gap-2 text-sm text-amber-700 bg-amber-50 rounded-md px-3 py-2 mb-3">
                          <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                          <span>Date conflict with: {dateConflicts.join(", ")}</span>
                        </div>
                      )}
                      <VendorApplyButton
                        eventId={event.id}
                        eventName={event.name}
                        canSelfConfirm={vendorInfo.vendor.canSelfConfirm ?? false}
                        applicationDeadline={
                          event.applicationDeadline
                            ? new Date(event.applicationDeadline).toISOString()
                            : null
                        }
                        confirmedVendorsCount={confirmedVendorsCount}
                        promoterMedianResponseDays={promoterStats?.medianDays ?? null}
                      />
                    </>
                  )}
                </CardContent>
              </Card>
            )}

            {vendorCall && <VendorsWantedCard call={vendorCall} eventSlug={event.slug} />}

            {(vendorCta.kind === "organizer_apply" || vendorCta.kind === "organizer_contact") && (
              <VendorOrganizerCard cta={vendorCta} eventName={event.name} eventSlug={event.slug} />
            )}

            {vendorCta.kind === "login_to_apply" && (
              <Card id="vendor-apply">
                <CardContent className="p-6 text-center">
                  <Store className="w-8 h-8 text-muted-foreground mx-auto mb-2" />
                  <p className="text-sm text-muted-foreground mb-3">Are you a vendor?</p>
                  <Link href="/login">
                    <Button variant="outline" className="w-full">
                      Login to Apply
                    </Button>
                  </Link>
                </CardContent>
              </Card>
            )}

            {event.promoter && (
              <Card>
                <CardHeader>
                  <h3 className="font-semibold text-foreground">Presented By</h3>
                </CardHeader>
                <CardContent>
                  <Link
                    href={`/promoters/${event.promoter.slug}`}
                    className="flex items-center gap-3 group"
                  >
                    <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center relative overflow-hidden">
                      {event.promoter.logoUrl ? (
                        <Image
                          src={event.promoter.logoUrl}
                          alt={event.promoter.companyName}
                          fill
                          sizes="48px"
                          className="object-cover"
                        />
                      ) : (
                        <User className="w-6 h-6 text-muted-foreground" />
                      )}
                    </div>
                    <div>
                      <p className="font-medium text-foreground group-hover:text-royal">
                        {event.promoter.companyName}
                      </p>
                      {/* Strict equality so any non-true value (legacy 0,
                        unexpected string) renders nothing instead of leaking
                        a stray "false" into the DOM. */}
                      {event.promoter.verified === true && (
                        <Badge variant="success">Verified</Badge>
                      )}
                    </div>
                  </Link>
                  {promoterWebsiteHref && (
                    <TrackedLink
                      href={promoterWebsiteHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-4 text-sm text-royal hover:text-navy flex items-center gap-1"
                      eventLabel={promoterWebsiteHref}
                    >
                      Visit Website <ExternalLink className="w-3 h-3" />
                    </TrackedLink>
                  )}
                </CardContent>
              </Card>
            )}

            {/* OPE-1479 — Parking / Accessibility / Pets, each saying where its
                answer comes from. Google's venue options are labelled as the
                BUILDING's, never as the event's own arrangements. Nothing here
                is inferred from type or category (resolveVisitingLines takes
                no such input). */}
            {!isPastEvent && (
              <Card className="mt-6" data-visiting>
                <CardHeader>
                  <h3 className="font-semibold text-foreground">Visiting</h3>
                </CardHeader>
                <CardContent>
                  <dl className="space-y-3 text-sm">
                    {visitingLines.map((line) => (
                      <div key={line.topic}>
                        <dt className="font-medium text-foreground">
                          {line.topic === "parking"
                            ? "Parking"
                            : line.topic === "accessibility"
                              ? "Accessibility"
                              : "Pets"}
                        </dt>
                        <dd className="mt-0.5 text-muted-foreground">
                          {line.source === "organizer" && (
                            <>
                              {line.text}
                              {line.citedOn && (
                                <span className="block text-xs">
                                  Published by the organizer; recorded{" "}
                                  {formatDateMedium(line.citedOn)}
                                </span>
                              )}
                            </>
                          )}
                          {line.source === "venue_google" && (
                            <>
                              <span className="block text-xs">About the venue (from Google):</span>
                              {line.phrases.join(", ")}
                            </>
                          )}
                          {line.source === "venue_rule" && line.text}
                          {line.source === "unknown" && line.text}
                        </dd>
                      </div>
                    ))}
                  </dl>
                  {organizerContact && visitingLines.some((l) => l.source !== "organizer") && (
                    <p className="mt-3 text-xs text-muted-foreground">
                      For fair-day arrangements, ask the organizer — contact details below.
                    </p>
                  )}
                </CardContent>
              </Card>
            )}

            {/* OPE-851 Scope A — carry the event with the question.
                A fair-goer asked us "is it ok to have a well-behaved dog on a
                leash ?" and it arrived with parsed_url null and match_basis
                'none', so nobody could tell which of ~13 fairs opening that
                month he meant. The only recovery was to write back and ask.
                The canonical URL rides in the mail body, which is what the
                inbound parser reads — see buildAskAboutEventMailto. */}
            {askAboutHref && (
              <Card className="mt-6">
                <CardContent className="pt-6">
                  <h3 className="font-semibold text-foreground">Question about this event?</h3>
                  <p className="mt-2 text-sm text-secondary/80">
                    For details we don&apos;t list — pets, parking, accessibility — the organizer is
                    the authority. If you&apos;d rather ask us, this carries the event with it so we
                    know which one you mean.
                  </p>
                  {organizerContact && (
                    <div className="mt-3 text-sm" data-organizer-contact>
                      <p className="font-medium text-foreground">{organizerContact.name}</p>
                      <ul className="mt-1 space-y-1">
                        {organizerContact.phone && (
                          <li className="flex items-center gap-2">
                            <Phone className="w-4 h-4 text-muted-foreground" aria-hidden />
                            <a
                              href={telHref(organizerContact.phone)}
                              className="text-royal hover:text-navy"
                            >
                              {organizerContact.phone}
                            </a>
                          </li>
                        )}
                        {organizerContact.email && (
                          <li className="flex items-center gap-2">
                            <Mail className="w-4 h-4 text-muted-foreground" aria-hidden />
                            <a
                              href={`mailto:${organizerContact.email}`}
                              className="text-royal hover:text-navy break-all"
                            >
                              {organizerContact.email}
                            </a>
                          </li>
                        )}
                        {organizerContact.websiteHref && (
                          <li className="flex items-center gap-2">
                            <Globe className="w-4 h-4 text-muted-foreground" aria-hidden />
                            <a
                              href={organizerContact.websiteHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-royal hover:text-navy"
                            >
                              Organizer website
                            </a>
                          </li>
                        )}
                      </ul>
                    </div>
                  )}
                  <a
                    href={askAboutHref}
                    className="mt-4 inline-flex items-center gap-1 text-sm text-royal hover:text-navy"
                  >
                    Ask about this event
                  </a>
                </CardContent>
              </Card>
            )}
            {/* OPE-1559 (John, 2026-11-02) — contextual free-listing CTA. */}
            <p className="mt-4 text-sm text-muted-foreground">
              <ListEventCtaLink placement="event_page" className="text-royal hover:text-navy">
                Organizing a fair or festival? List it free — no account needed.
              </ListEventCtaLink>
            </p>
          </aside>
        </div>

        {/* Related Events */}
        {relatedEvents && relatedEvents.events.length > 0 && (
          <div className="mt-12 border-t border-border pt-8">
            <h2 className="text-2xl font-bold text-foreground mb-6">{relatedEvents.heading}</h2>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
              {relatedEvents.events.map((relEvent) => (
                <EventCard key={relEvent.id} event={relEvent} />
              ))}
            </div>
            {isPastEvent && (
              <div className="mt-6 text-center">
                <Link href="/events" className="text-royal hover:text-navy text-sm font-medium">
                  Browse upcoming events &rarr;
                </Link>
              </div>
            )}
          </div>
        )}

        {/* Related Blog Posts — direct-link posts are labeled; category
          matches are unlabeled fallback filler when there aren't 3 direct
          links. See Phase: content-entity link index.

          `print:hidden` — carousels are explicitly excluded per
          MMATF-UIUX-PrintSheet-Spec ("Strip all site chrome
          (nav/footer/carousels)"). */}
        {relatedBlogPosts.length > 0 && (
          <div className="mt-12 border-t border-border pt-8 print:hidden">
            <h2 className="text-2xl font-bold text-foreground mb-6">Related Blog Posts</h2>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {relatedBlogPosts.map((post) => (
                <Link
                  key={post.slug}
                  href={`/blog/${post.slug}`}
                  className="p-4 bg-card rounded-lg border border-border hover:border-amber hover:shadow-sm transition-all group"
                >
                  {post.kind === "guide" && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 mb-2 rounded-full text-[11px] font-medium bg-amber-light text-amber-bg-fg">
                      Visitor guide
                    </span>
                  )}
                  {post.kind === "direct" && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 mb-2 rounded-full text-[11px] font-medium bg-amber-light text-amber-bg-fg">
                      Written about this event
                    </span>
                  )}
                  <p className="font-medium text-foreground group-hover:text-navy line-clamp-2">
                    {post.title}
                  </p>
                  {post.excerpt && (
                    <p className="text-sm text-muted-foreground mt-2 line-clamp-2">
                      {post.excerpt}
                    </p>
                  )}
                  {post.publishDate && (
                    <p className="text-xs text-muted-foreground mt-2">
                      {formatDateMedium(post.publishDate)}
                    </p>
                  )}
                </Link>
              ))}
            </div>
          </div>
        )}

        {/* Mobile-only sticky apply CTA */}
        {!isPastEvent && vendorCta.kind === "login_to_apply" && (
          <StickyApplyBar label="Login to Apply" href="/login" />
        )}
        {!isPastEvent &&
          vendorStickyLabel &&
          vendorCta.kind !== "login_to_apply" &&
          !vendorInfo?.existingApplication && (
            <StickyApplyBar label={vendorStickyLabel} scrollTarget="vendor-apply" />
          )}

        {/* MMATF-UIUX-PrintSheet-Spec — static map "visual anchor" for
          the printed event sheet. Hidden on screen (the existing
          inline event-detail venue card serves the "where" question
          on screen). Rendered only when venue coords exist; ~90% of
          events have lat/lng per spec, so this lands on most sheets.

          Routes through /api/static-map (a server-side proxy) so the
          GOOGLE_MAPS_API_KEY stays out of client-visible HTML. See
          that route's docblock for the rationale.

          PRINT1 (2026-06-08): standalone <PrintEventMap> + <PrintEventSheetFooter>
          retired from this position; both are now composed inside the
          purpose-built <PrintEventSheet> rendered at the top of the
          page. Screen DOM no longer needs them as siblings — the v2
          template owns the entire print surface. */}
      </div>
    </>
  );
}
