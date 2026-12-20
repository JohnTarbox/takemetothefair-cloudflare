import { cache } from "react";
/**
 * Public promoter page — listing of all events the promoter has hosted (or
 * is hosting), with their contact / website info and an upcoming-vs-past
 * split.
 *
 * Why this page exists now (round 6 / R5 list item 4.3):
 *  - The admin "view" link at /admin/promoters → /promoters/{slug} 404'd.
 *  - Promoters were absent from sitemap, so search engines couldn't find them.
 *  - IndexNow lifecycle hooks couldn't fire on a non-existent surface.
 *  - The "promoter featured listing" revenue stream had no surface.
 *
 * Pattern matches venue page (src/app/venues/[slug]/page.tsx) — same SEO
 * scaffolding (BreadcrumbSchema, OG metadata, ScrollDepthTracker) and same
 * EventList component for the events grid.
 *
 * No "ACTIVE" filter on promoters table (unlike venues which have status):
 * the promoters schema has no status column, just `verified` (which is a
 * trust badge, not a public/private gate). All promoters get a public page.
 */

import { notFound } from "next/navigation";
import { TrackedActionLink } from "@/components/analytics/TrackedActionLink";
import Image from "@/components/ui/responsive-image";
import { MapPin, Phone, Mail, Globe, Calendar, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { EventList } from "@/components/events/event-list";
import { getCloudflareDb } from "@/lib/cloudflare";
import { promoters, events, venues } from "@/lib/db/schema";
import { eq, and } from "drizzle-orm";
import { isPublicEventStatus } from "@/lib/event-status";
import { upcomingEndPredicate, pastEndPredicate } from "@/lib/event-dates";
import { attachEventDayDates } from "@/lib/event-days-attach";
import { eventJoinProjection } from "@/lib/db/event-join-projection";
import { logError } from "@/lib/logger";
import type { Metadata } from "next";
import { BreadcrumbSchema } from "@/components/seo/BreadcrumbSchema";
import { ItemListSchema } from "@/components/seo/ItemListSchema";
import { ScrollDepthTracker } from "@/components/ScrollDepthTracker";
import { PromoterClaimCTA } from "@/components/promoters/PromoterClaimCTA";
import { PromoterClosedNotice } from "@/components/promoters/PromoterClosedNotice";
import { isClosedPromoter } from "@/lib/promoters/operating-status";
import { auth } from "@/lib/auth";
import { unsafeSlug } from "@/lib/utils";
import { safeHref } from "@takemetothefair/utils";
import { buildPromoterMetaDescription } from "@/lib/seo-utils";
import { indexablePromoterWhere } from "@/lib/thin-entity-index";
import { cdnImage, cdnSrcSet, OG_EVENT, focalPointGravity } from "@/lib/cdn-image";

export const revalidate = 300; // 5-minute ISR

interface Props {
  params: Promise<{ slug: string }>;
}

// OPE-1601 — `cache`: generateMetadata and the page share one read per request.
const getPromoter = cache(async function getPromoter(slug: string) {
  const db = getCloudflareDb();

  try {
    const promoterResults = await db
      .select()
      .from(promoters)
      .where(eq(promoters.slug, unsafeSlug(slug)))
      .limit(1);

    if (promoterResults.length === 0) return null;

    const promoter = promoterResults[0];
    const now = new Date();

    // Two passes: upcoming first (priority), then past (recent first, capped).
    // Mirrors the structure of venue's events list. Narrow projection —
    // D1 100-col result-row cap; see eventJoinProjection.
    const upcomingResults = await db
      .select(eventJoinProjection)
      .from(events)
      .leftJoin(venues, eq(events.venueId, venues.id))
      .leftJoin(promoters, eq(events.promoterId, promoters.id))
      .where(
        // A2 (Dev backlog 2026-06-05): 24h end-of-day grace per upcomingEndPredicate.
        and(eq(events.promoterId, promoter.id), isPublicEventStatus(), upcomingEndPredicate(now))
      )
      .orderBy(events.startDate)
      .limit(12);

    const pastResults = await db
      .select(eventJoinProjection)
      .from(events)
      .leftJoin(venues, eq(events.venueId, venues.id))
      .leftJoin(promoters, eq(events.promoterId, promoters.id))
      .where(and(eq(events.promoterId, promoter.id), isPublicEventStatus(), pastEndPredicate(now)))
      .orderBy(events.startDate)
      .limit(12);

    // Cast lite projection back to schema row types for EventList's
    // prop contract; see eventJoinProjection's docblock for the audit.
    // Parameter type derived from the result array so it stays in sync
    // with the projection automatically.
    type FullVenue = typeof venues.$inferSelect;
    type FullPromoter = typeof promoters.$inferSelect;
    type EventRow = (typeof upcomingResults)[number];
    const mapEvent = (r: EventRow) => ({
      ...r.events,
      venue: r.venue as FullVenue,
      promoter: r.promoter as FullPromoter,
    });

    // Cohort 7 follow-up (2026-06-01) — attach event_days so EventCard's
    // date badge shows the next occurrence. Two batches because the
    // upcoming + past lists are independent.
    const upcomingFlat = upcomingResults.map(mapEvent);
    const pastFlat = pastResults.map(mapEvent);
    const [upcomingEvents, pastEvents] = await Promise.all([
      attachEventDayDates(db, upcomingFlat),
      attachEventDayDates(db, pastFlat),
    ]);

    // OPE-979 — who took a closed promoter's shows over, for the notice's link.
    let successor: { companyName: string; slug: string } | null = null;
    if (isClosedPromoter(promoter.operatingStatus) && promoter.succeededByPromoterId) {
      const [s] = await db
        .select({ companyName: promoters.companyName, slug: promoters.slug })
        .from(promoters)
        .where(eq(promoters.id, promoter.succeededByPromoterId))
        .limit(1);
      successor = s ?? null;
    }

    // The SAME predicate the sitemap uses, so page and sitemap never disagree.
    const indexable =
      (
        await db
          .select({ id: promoters.id })
          .from(promoters)
          .where(and(eq(promoters.id, promoter.id), indexablePromoterWhere(now)))
          .limit(1)
      ).length > 0;

    return {
      ...promoter,
      upcomingEvents,
      pastEvents,
      successor,
      indexable,
    };
  } catch (e) {
    await logError(db, {
      message: "Error fetching promoter",
      error: e,
      source: "app/promoters/[slug]/page.tsx:getPromoter",
      context: { slug },
    });
    // REL1' §1 (2026-06-04): throw FetchError on query failure so error.tsx
    // renders (transient outage) instead of notFound() (permanent 404).
    const { FetchError } = await import("@/lib/errors/fetch-error");
    throw new FetchError("app/promoters/[slug]/page.tsx:getPromoter", e);
  }
});

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const promoter = await getPromoter(slug);

  if (!promoter) {
    return { title: "Promoter Not Found" };
  }

  const title = `${promoter.companyName} | Meet Me at the Fair`;
  // OPE-42 — description via the shared builder: leads with the promoter's own
  // description (boundary-truncated) when it passes the quality gate, else a
  // richer entity-specific composed fallback. Replaces the prior inline
  // location/event-count sentence that read near-identically across promoters.
  const description = buildPromoterMetaDescription(promoter);
  const url = `https://meetmeatthefair.com/promoters/${promoter.slug}`;

  // IMG1 (2026-06-07) — landscape (1200×630) variant matches the existing
  // declared OG dims. Promoter logos that happen to be square will be
  // letterboxed (fit=cover would chop them); accepting that trade-off
  // to stay consistent with the original declaration. If a square OG
  // variant for promoters is desired later, mirror the vendor split
  // (logoUrl → OG_SQUARE, fallback → OG_EVENT).
  const og = cdnImage(promoter.logoUrl ?? "https://meetmeatthefair.com/og-default.png", OG_EVENT);
  return {
    title,
    description,
    alternates: { canonical: url },
    ...(promoter.indexable ? {} : { robots: { index: false, follow: true } }),
    openGraph: {
      title: promoter.companyName,
      description,
      url,
      siteName: "Meet Me at the Fair",
      type: "website",
      images: [{ url: og, width: 1200, height: 630, alt: promoter.companyName }],
    },
    twitter: {
      card: "summary_large_image",
      title: promoter.companyName,
      description,
      images: [og],
    },
  };
}

export default async function PromoterDetailPage({ params }: Props) {
  const { slug } = await params;
  const promoter = await getPromoter(slug);

  if (!promoter) {
    notFound();
  }

  // OPE-61 — surface the claim CTA to visitors who aren't the owner/admin of an
  // unclaimed promoter. Mirrors the vendor page's gate.
  const session = await auth();
  const isAdmin = session?.user?.role === "ADMIN";
  const isOwner = !!session?.user?.id && session.user.id === promoter.userId;

  const locationStr = [promoter.city, promoter.state].filter(Boolean).join(", ");
  // OPE-1368 — stored URLs render through safeHref (http/https only).
  const websiteHref = safeHref(promoter.website);

  return (
    <>
      <ScrollDepthTracker pageType="promoter-detail" />
      <BreadcrumbSchema
        items={[
          { name: "Home", url: "https://meetmeatthefair.com" },
          { name: "Promoters", url: "https://meetmeatthefair.com/promoters" },
          {
            name: promoter.companyName,
            url: `https://meetmeatthefair.com/promoters/${promoter.slug}`,
          },
        ]}
      />
      {promoter.upcomingEvents.length > 0 && (
        <ItemListSchema
          name={`Upcoming events from ${promoter.companyName}`}
          description={`Events organized by ${promoter.companyName}`}
          items={promoter.upcomingEvents.map((e) => ({
            name: e.name,
            url: `https://meetmeatthefair.com/events/${e.slug}`,
            image: e.imageUrl,
          }))}
          pageUrl={`https://meetmeatthefair.com/promoters/${promoter.slug}`}
        />
      )}
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-8">
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          <main className="lg:col-span-2 space-y-6">
            {/* OPE-979 — never invite someone to claim a closed business. */}
            {!promoter.claimed &&
              !isOwner &&
              !isAdmin &&
              !isClosedPromoter(promoter.operatingStatus) && (
                <PromoterClaimCTA companyName={promoter.companyName} promoterSlug={promoter.slug} />
              )}
            {promoter.heroImageUrl &&
              (() => {
                // OPE-34 — full-bleed promoter hero band (separate from the small
                // square logo below). object-cover with a focal-point crop from
                // image_focal_x/y (focalPointGravity returns undefined at the 0.5
                // default, so unframed images pay zero cache-key cost). Above the
                // fold → eager + fetchpriority high; the aspect box reserves
                // layout (no CLS). NULL hero → this whole block is skipped, so
                // existing promoters keep the current header-only layout.
                const gravity = focalPointGravity(promoter.imageFocalX, promoter.imageFocalY);
                const widths = [400, 800, 1200, 1600, 2048];
                const opts = (w: number) => ({
                  width: w,
                  height: Math.round((w * 9) / 21),
                  fit: "cover" as const,
                  gravity,
                  format: "auto" as const,
                  quality: 80,
                  onerror: "redirect" as const,
                });
                const heroSrcSet = cdnSrcSet(promoter.heroImageUrl, widths, (w) => opts(w));
                return (
                  <div className="aspect-[21/9] w-full overflow-hidden rounded-xl bg-muted">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={cdnImage(promoter.heroImageUrl, opts(1600))}
                      srcSet={heroSrcSet}
                      sizes="(max-width: 1024px) 100vw, 66vw"
                      alt={`${promoter.companyName} banner`}
                      fetchPriority="high"
                      loading="eager"
                      decoding="async"
                      className="h-full w-full object-cover"
                    />
                  </div>
                );
              })()}
            <div className="flex items-start gap-4">
              {promoter.logoUrl && (
                <div className="w-24 h-24 rounded-lg overflow-hidden bg-muted border border-border relative shrink-0">
                  <Image
                    src={promoter.logoUrl}
                    alt={`${promoter.companyName} logo`}
                    fill
                    sizes="96px"
                    className="object-contain"
                  />
                </div>
              )}
              <div>
                <h1 className="text-3xl md:text-4xl font-bold text-foreground flex items-center gap-2 flex-wrap">
                  {promoter.companyName}
                  {promoter.verified && (
                    <Badge variant="info" className="text-xs">
                      <ShieldCheck className="w-3 h-3 mr-1 inline" />
                      Verified
                    </Badge>
                  )}
                </h1>
                {locationStr && (
                  <p className="mt-2 text-lg text-muted-foreground flex items-center gap-2">
                    <MapPin className="w-5 h-5" />
                    {locationStr}
                  </p>
                )}
                {isClosedPromoter(promoter.operatingStatus) && (
                  <PromoterClosedNotice
                    companyName={promoter.companyName}
                    successor={promoter.successor}
                  />
                )}
              </div>
            </div>

            {promoter.description && (
              <div className="prose prose-gray max-w-none">
                <p className="text-muted-foreground whitespace-pre-wrap">{promoter.description}</p>
              </div>
            )}

            {promoter.upcomingEvents.length > 0 && (
              <section>
                <h2 className="text-2xl font-semibold text-foreground mb-4 flex items-center gap-2">
                  <Calendar className="w-6 h-6" />
                  Upcoming events
                </h2>
                <EventList events={promoter.upcomingEvents} />
              </section>
            )}

            {promoter.pastEvents.length > 0 && (
              <section>
                <h2 className="text-2xl font-semibold text-foreground mb-4">Past events</h2>
                <EventList events={promoter.pastEvents} />
              </section>
            )}

            {promoter.upcomingEvents.length === 0 && promoter.pastEvents.length === 0 && (
              <Card>
                <CardContent className="py-8 text-center text-muted-foreground">
                  No public events recorded for this promoter yet.
                </CardContent>
              </Card>
            )}
          </main>

          <aside className="space-y-4">
            <Card>
              <CardContent className="py-6 space-y-3">
                <h2 className="text-lg font-semibold text-foreground">Contact</h2>
                {websiteHref && (
                  <p className="flex items-center gap-2 text-sm">
                    <Globe className="w-4 h-4 text-muted-foreground" />
                    {/* Was next/link — an external, nofollow'd destination
                        gains nothing from client-side routing, and the anchor
                        is what carries the tracking. */}
                    <TrackedActionLink
                      event="outbound_website_click"
                      entityType="PROMOTER"
                      entitySlug={promoter.slug}
                      href={websiteHref}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="text-navy hover:underline break-all"
                    >
                      {websiteHref.replace(/^https?:\/\//, "")}
                    </TrackedActionLink>
                  </p>
                )}
                {promoter.contactEmail && (
                  <p className="flex items-center gap-2 text-sm">
                    <Mail className="w-4 h-4 text-muted-foreground" />
                    <TrackedActionLink
                      event="contact_click"
                      entityType="PROMOTER"
                      entitySlug={promoter.slug}
                      method="email"
                      href={`mailto:${promoter.contactEmail}`}
                      className="text-navy hover:underline break-all"
                    >
                      {promoter.contactEmail}
                    </TrackedActionLink>
                  </p>
                )}
                {promoter.contactPhone && (
                  <p className="flex items-center gap-2 text-sm">
                    <Phone className="w-4 h-4 text-muted-foreground" />
                    <TrackedActionLink
                      event="contact_click"
                      entityType="PROMOTER"
                      entitySlug={promoter.slug}
                      method="phone"
                      href={`tel:${promoter.contactPhone}`}
                      className="text-navy hover:underline"
                    >
                      {promoter.contactPhone}
                    </TrackedActionLink>
                  </p>
                )}
                {!promoter.website && !promoter.contactEmail && !promoter.contactPhone && (
                  <p className="text-sm text-muted-foreground">No contact info on file.</p>
                )}
              </CardContent>
            </Card>
          </aside>
        </div>
      </div>
    </>
  );
}
