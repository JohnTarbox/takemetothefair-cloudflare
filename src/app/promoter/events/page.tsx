import Link from "next/link";
import { Plus, Eye, Calendar, Copy, FileText, CheckCircle2, Store, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { formatDate } from "@/lib/utils";
import { requireRole } from "@/lib/require-role";
import { getCloudflareDb } from "@/lib/cloudflare";
import { promoters, events, venues, eventVendors } from "@/lib/db/schema";
import { eventVenueJoinProjection } from "@/lib/db/event-join-projection";
import { eq, desc, inArray, sql } from "drizzle-orm";
import { AddToCalendar } from "@/components/events/AddToCalendar";
import { listClaimableEvents } from "@/lib/listing-edits/claim";
import { logError } from "@/lib/logger";
import { ClaimEventButton } from "./claim-event-button";
import { PUBLIC_VENDOR_STATUSES } from "@/lib/constants";
import { chunkedInArray } from "@takemetothefair/utils";

const statusColors: Record<string, "default" | "success" | "warning" | "danger" | "info"> = {
  DRAFT: "default",
  PENDING: "warning",
  TENTATIVE: "warning",
  APPROVED: "success",
  REJECTED: "danger",
  CANCELLED: "default",
};

interface PromoterEvent {
  id: string;
  name: string;
  slug: string;
  status: string;
  startDate: Date | string | null;
  endDate: Date | string | null;
  featured: boolean | null;
  viewCount: number | null;
  description: string | null;
  venueName: string;
  vendorCounts: {
    applied: number;
    confirmed: number;
    total: number;
  };
}

async function getPromoterEvents(userId: string): Promise<PromoterEvent[]> {
  const db = getCloudflareDb();

  try {
    const [promoter] = await db
      .select()
      .from(promoters)
      .where(eq(promoters.userId, userId))
      .limit(1);
    if (!promoter) return [];

    // Narrow projection — 62 + 7 = 69 cols (was 92).
    const rows = await db
      .select(eventVenueJoinProjection)
      .from(events)
      .leftJoin(venues, eq(events.venueId, venues.id))
      .where(eq(events.promoterId, promoter.id))
      .orderBy(desc(events.createdAt));

    if (rows.length === 0) return [];

    const eventIds = rows.map((r) => r.events.id);

    // Aggregated vendor counts across all this promoter's events.
    // OPE-241 — chunked: `eventIds` is every event this promoter has ever
    // created (no upstream limit), so a long-running promoter (a weekly market
    // over a few seasons) crosses D1's 100-bound-param cap and this page 500s.
    const counts = await chunkedInArray(eventIds, (batch) =>
      db
        .select({
          eventId: eventVendors.eventId,
          status: eventVendors.status,
          n: sql<number>`count(*)`,
        })
        .from(eventVendors)
        .where(inArray(eventVendors.eventId, batch))
        .groupBy(eventVendors.eventId, eventVendors.status)
    );

    const countByEvent = new Map<string, { applied: number; confirmed: number; total: number }>();
    // PUBLIC_VENDOR_STATUSES is the source of truth for "vendor is publicly
    // visible on the event page" — using it here means widening that set
    // (e.g. adding a future TENTATIVE_PUBLIC bucket) automatically rolls into
    // these counts without a separate code change. The "applied" bucket has
    // no central helper; if it grows, add one in vendor-status.ts.
    for (const row of counts) {
      const entry = countByEvent.get(row.eventId) ?? { applied: 0, confirmed: 0, total: 0 };
      entry.total += Number(row.n);
      if (row.status === "APPLIED" || row.status === "WAITLISTED") {
        entry.applied += Number(row.n);
      } else if (
        PUBLIC_VENDOR_STATUSES.includes(row.status as (typeof PUBLIC_VENDOR_STATUSES)[number])
      ) {
        entry.confirmed += Number(row.n);
      }
      countByEvent.set(row.eventId, entry);
    }

    return rows.map((r) => ({
      id: r.events.id,
      name: r.events.name,
      slug: r.events.slug,
      status: r.events.status,
      startDate: r.events.startDate,
      endDate: r.events.endDate,
      featured: r.events.featured,
      viewCount: r.events.viewCount,
      description: r.events.description,
      venueName: r.venue?.name || "Unknown",
      vendorCounts: countByEvent.get(r.events.id) ?? { applied: 0, confirmed: 0, total: 0 },
    }));
  } catch (e) {
    await logError(db, {
      message: "Error fetching promoter events",
      error: e,
      source: "app/promoter/events/page.tsx:getPromoterEvents",
      context: { userId },
    });
    return [];
  }
}

export const dynamic = "force-dynamic";

export default async function PromoterEventsPage() {
  const session = await requireRole("PROMOTER", "/promoter/events");

  const [allEvents, claimable] = await Promise.all([
    getPromoterEvents(session.user.id),
    listClaimableEvents(getCloudflareDb(), session.user.id),
  ]);
  const drafts = allEvents.filter((e) => e.status === "DRAFT");
  const submitted = allEvents.filter((e) => e.status !== "DRAFT");

  return (
    <div>
      <div className="flex items-center justify-between mb-8">
        <div>
          <h1 className="text-2xl font-bold text-foreground">My Events</h1>
          <p className="mt-1 text-muted-foreground">Manage your events and track their status</p>
        </div>
        <Link href="/promoter/events/new">
          <Button>
            <Plus className="w-4 h-4 mr-2" />
            Create Event
          </Button>
        </Link>
      </div>

      {claimable.length > 0 && (
        <Card className="mb-8">
          <CardHeader>
            <h2 className="text-lg font-semibold text-foreground">Events you submitted</h2>
            <p className="text-sm text-muted-foreground">
              You sent us these before they were tied to your account. If you run one, claim it and
              we&apos;ll add it to your events after a quick review.
            </p>
          </CardHeader>
          <CardContent>
            <div className="divide-y divide-border">
              {claimable.map((event) => (
                <div key={event.id} className="py-3 flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="font-medium text-foreground truncate">{event.name}</p>
                    {event.startDate && (
                      <p className="text-sm text-muted-foreground">{formatDate(event.startDate)}</p>
                    )}
                  </div>
                  <ClaimEventButton eventId={event.id} pending={event.pending} />
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {allEvents.length === 0 ? (
        <Card className="border-stone-100 bg-stone-50">
          <CardContent className="py-12 text-center">
            <div className="w-14 h-14 mx-auto rounded-full bg-amber-light flex items-center justify-center mb-4">
              <Calendar className="w-7 h-7 text-amber-dark" aria-hidden />
            </div>
            <h3 className="text-lg font-semibold text-stone-900">List your first event</h3>
            <p className="mt-1 text-sm text-stone-600 max-w-md mx-auto">
              Share your fair, festival, or show with vendors and attendees across New England. Your
              event will be reviewed before it goes live.
            </p>
            <div className="mt-6 flex flex-wrap gap-3 justify-center">
              <Link href="/promoter/events/new">
                <Button>
                  <Plus className="w-4 h-4 mr-2" />
                  Create event
                </Button>
              </Link>
              <Link href="/events">
                <Button variant="outline">See example events</Button>
              </Link>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-8">
          {drafts.length > 0 && (
            <Card className="border-amber-dark/30 bg-amber-light/40">
              <CardHeader>
                <div className="flex items-center gap-2">
                  <FileText className="w-5 h-5 text-amber-dark" aria-hidden />
                  <h2 className="text-lg font-semibold text-stone-900">
                    Drafts in progress ({drafts.length})
                  </h2>
                </div>
              </CardHeader>
              <CardContent>
                <div className="divide-y divide-stone-100">
                  {drafts.map((event) => (
                    <div key={event.id} className="py-4 flex items-center justify-between gap-4">
                      <div className="flex-1 min-w-0">
                        <h3 className="font-medium text-stone-900 truncate">
                          {event.name || "(Untitled draft)"}
                        </h3>
                        <div className="mt-1 text-sm text-stone-600">
                          {event.venueName !== "Unknown" && (
                            <span className="mr-3">{event.venueName}</span>
                          )}
                          {event.startDate && <span>{formatDate(event.startDate)}</span>}
                        </div>
                      </div>
                      <Link href={`/promoter/events/new?draft=${event.id}`}>
                        <Button size="sm">Continue editing</Button>
                      </Link>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {submitted.length > 0 && (
            <Card>
              <CardHeader>
                <p className="text-sm text-muted-foreground">
                  {submitted.length} event{submitted.length === 1 ? "" : "s"}
                </p>
              </CardHeader>
              <CardContent>
                <div className="divide-y divide-stone-100">
                  {submitted.map((event) => (
                    <div key={event.id} className="py-4 flex items-start justify-between gap-4">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-3 flex-wrap">
                          <h3 className="font-medium text-foreground">{event.name}</h3>
                          <Badge variant={statusColors[event.status] ?? "default"}>
                            {event.status}
                          </Badge>
                          {event.featured && <Badge variant="warning">Featured</Badge>}
                        </div>
                        <div className="mt-1 flex items-center gap-4 text-sm text-muted-foreground flex-wrap">
                          <span>{event.venueName}</span>
                          {event.startDate && (
                            <span className="flex items-center gap-1">
                              {formatDate(event.startDate)}
                              <AddToCalendar
                                title={event.name}
                                description={event.description || undefined}
                                location={event.venueName}
                                startDate={event.startDate}
                                endDate={event.endDate}
                                url={`https://meetmeatthefair.com/events/${event.slug}`}
                                variant="icon"
                                eventSlug={event.slug}
                              />
                            </span>
                          )}
                          <span className="inline-flex items-center gap-2 text-xs">
                            {event.vendorCounts.applied > 0 && (
                              <span className="inline-flex items-center gap-1 bg-amber-light text-amber-bg-fg px-2 py-0.5 rounded-full font-medium">
                                {event.vendorCounts.applied} applied
                              </span>
                            )}
                            {event.vendorCounts.confirmed > 0 && (
                              <span className="inline-flex items-center gap-1 bg-sage-50 text-sage-700 px-2 py-0.5 rounded-full font-medium">
                                <CheckCircle2 className="w-3 h-3" aria-hidden />
                                {event.vendorCounts.confirmed} confirmed
                              </span>
                            )}
                            {event.vendorCounts.total === 0 && (
                              <span className="text-stone-600">0 vendors</span>
                            )}
                          </span>
                          <span>{event.viewCount ?? 0} views</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 flex-shrink-0">
                        {event.status === "APPROVED" && (
                          <Link href={`/events/${event.slug}`}>
                            <Button variant="ghost" size="sm" aria-label="View public page">
                              <Eye className="w-4 h-4" />
                            </Button>
                          </Link>
                        )}
                        <Link
                          href={`/promoter/events/new?duplicate=${event.id}`}
                          aria-label="Duplicate this event"
                        >
                          <Button variant="ghost" size="sm">
                            <Copy className="w-4 h-4" />
                          </Button>
                        </Link>
                        {/* OPE-1513 — deadline, booth fee, capacity, categories wanted/full. */}
                        <Link href={`/promoter/events/${event.id}/vendor-call`}>
                          <Button variant="ghost" size="sm" aria-label="Edit vendor call">
                            <Store className="w-4 h-4 mr-1" />
                            Vendor call
                          </Button>
                        </Link>
                        {/* OPE-1560 — changes are staged; an admin approves them. */}
                        <Link href={`/promoter/events/${event.id}/edit`}>
                          <Button variant="ghost" size="sm" aria-label="Edit event">
                            <Pencil className="w-4 h-4 mr-1" />
                            Edit
                          </Button>
                        </Link>
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
