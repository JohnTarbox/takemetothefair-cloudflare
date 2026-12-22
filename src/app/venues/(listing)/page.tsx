import type { Metadata } from "next";
import Link from "next/link";
import { Suspense, cache } from "react";
import { VenuesResultsSkeleton } from "./results-skeleton";
import { Search, X, Heart, Calendar, Filter } from "lucide-react";
import { getCloudflareDb } from "@/lib/cloudflare";
import { venues, userFavorites } from "@/lib/db/schema";
import { eq, and, or, sql, isNotNull, isNull } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { VenuesView } from "@/components/venues/venues-view";
import { logError } from "@/lib/logger";
import { containsCI } from "@/lib/db/contains-ci";
import {
  joinVenueCounts,
  upcomingEventCountsByVenue,
  venueEventCount,
} from "@/lib/venues/upcoming-event-counts";
import { ItemListSchema } from "@/components/seo/ItemListSchema";
import { ItemListTracker } from "@/components/analytics/ItemListTracker";
import { BreadcrumbSchema } from "@/components/seo/BreadcrumbSchema";
import { Pagination } from "@/components/ui/pagination";
import { MobileFilterDrawer } from "@/components/ui/mobile-filter-drawer";

const PAGE_SIZE = 50;

export const revalidate = 3600; // Cache for 1 hour

export const metadata: Metadata = {
  title: "Fair & Festival Venues | Meet Me at the Fair",
  description:
    "Discover fairgrounds and event spaces hosting upcoming fairs, festivals, and community events.",
  alternates: { canonical: "https://meetmeatthefair.com/venues" },
  openGraph: {
    title: "Fair & Festival Venues | Meet Me at the Fair",
    description:
      "Discover fairgrounds and event spaces hosting upcoming fairs, festivals, and community events.",
    url: "https://meetmeatthefair.com/venues",
    siteName: "Meet Me at the Fair",
    type: "website",
    images: [
      {
        url: "https://meetmeatthefair.com/og-default.png",
        width: 1200,
        height: 630,
        alt: "Meet Me at the Fair — Discover Local Fairs, Festivals & Events",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Fair & Festival Venues | Meet Me at the Fair",
    description:
      "Discover fairgrounds and event spaces hosting upcoming fairs, festivals, and community events.",
    images: ["https://meetmeatthefair.com/og-default.png"],
  },
};

// Helper to build query strings while preserving existing params
function buildQueryString(params: Record<string, string | undefined>): string {
  const searchParams = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value) searchParams.set(key, value);
  });
  const str = searchParams.toString();
  return str ? `?${str}` : "";
}

interface SearchParams {
  state?: string;
  q?: string;
  favorites?: string;
  hasEvents?: string;
  missingGoogle?: string;
  page?: string;
}

async function getVenues(searchParams: SearchParams, favoriteUserId?: string) {
  const db = getCloudflareDb();

  try {
    // Build conditions
    const conditions = [eq(venues.status, "ACTIVE")];

    if (searchParams.state) {
      conditions.push(eq(venues.state, searchParams.state));
    }

    if (searchParams.q) {
      // OPE-565 — `instr()` via containsCI. The comment here used to say the
      // strip was "wildcard hygiene rather than SQL escape", which was the
      // right intent and the wrong implementation: `sanitizeLikeInput` escapes
      // rather than strips, so `%` survived into the pattern as a wildcard.
      // instr() makes it literal, so a search for "%" now finds venues whose
      // name contains "%" — i.e. none — instead of matching every venue.
      const q = searchParams.q;
      conditions.push(or(containsCI(venues.name, q), containsCI(venues.city, q))!);
    }

    // Use subquery for favorites filter (avoids D1 bind parameter limit)
    if (searchParams.favorites === "true" && favoriteUserId) {
      conditions.push(
        sql`${venues.id} IN (SELECT ${userFavorites.favoritableId} FROM ${userFavorites} WHERE ${userFavorites.userId} = ${favoriteUserId} AND ${userFavorites.favoritableType} = 'VENUE')`
      );
    } else if (searchParams.favorites === "true" && !favoriteUserId) {
      return [];
    }

    // OPE-1573 — event counts come from ONE grouped scan joined in, not a
    // correlated subquery per venue: the subquery read ~708K rows per render on
    // prod and was the top consumer in the 2026-11-03 22:47Z D1 overload. See
    // upcoming-event-counts.ts. Same filter (incl. the shared
    // upcomingEndPredicate, OPE-1396) as before.
    const counts = upcomingEventCountsByVenue(db, new Date());
    const eventCount = venueEventCount(counts);

    if (searchParams.missingGoogle === "true") {
      conditions.push(isNull(venues.googlePlaceId));
    }

    // Add hasEvents filter condition if requested
    if (searchParams.hasEvents === "true") {
      conditions.push(sql`${eventCount} > 0`);
    }

    const venuesWithCounts = await db
      .select({
        id: venues.id,
        name: venues.name,
        slug: venues.slug,
        address: venues.address,
        city: venues.city,
        state: venues.state,
        zip: venues.zip,
        capacity: venues.capacity,
        amenities: venues.amenities,
        imageUrl: venues.imageUrl,
        website: venues.website,
        eventCount: eventCount.as("event_count"),
      })
      .from(venues)
      .leftJoin(counts, joinVenueCounts(counts))
      .where(and(...conditions))
      .orderBy(venues.name);

    return venuesWithCounts.map((venue) => ({
      id: venue.id,
      name: venue.name,
      slug: venue.slug,
      address: venue.address,
      city: venue.city,
      state: venue.state,
      zip: venue.zip,
      capacity: venue.capacity,
      amenities: venue.amenities,
      imageUrl: venue.imageUrl,
      website: venue.website,
      _count: {
        events: venue.eventCount || 0,
      },
    }));
  } catch (e) {
    await logError(db, {
      message: "Error fetching venues",
      error: e,
      source: "app/venues/page.tsx:getVenues",
      context: { searchParams },
    });
    // K2 (2026-06-06): throw FetchError so error.tsx renders + HTTP 500
    // bubbles to the edge. Mirrors REL1' §1 pattern in events/page.tsx.
    const { FetchError } = await import("@/lib/errors/fetch-error");
    throw new FetchError("app/venues/page.tsx:getVenues", e);
  }
}

async function getStates() {
  const db = getCloudflareDb();

  try {
    const results = await db
      .selectDistinct({ state: venues.state })
      .from(venues)
      .where(and(eq(venues.status, "ACTIVE"), isNotNull(venues.state)));

    return results
      .map((v) => v.state)
      .filter((s): s is string => s !== null)
      .sort();
  } catch (e) {
    await logError(db, {
      message: "Error fetching states",
      error: e,
      source: "app/venues/page.tsx:getStates",
    });
    const { FetchError } = await import("@/lib/errors/fetch-error");
    throw new FetchError("app/venues/page.tsx:getStates", e);
  }
}

export const dynamic = "force-dynamic";

/**
 * OPE-1296 (decision 2, John) — the title and intro render at once; only the
 * results wait on D1, behind their own Suspense boundary (this replaced the
 * route-level `loading.tsx`, which blanked the header too). `cache()` makes the
 * header's venue count and the results share ONE set of queries per request.
 */
const loadVenuesPage = cache(async (params: SearchParams) => {
  const session = await auth();
  const isLoggedIn = !!session?.user?.id;
  const isAdmin = session?.user?.role === "ADMIN";
  const favoriteUserId = isLoggedIn && params.favorites === "true" ? session.user.id : undefined;
  const [venueList, states] = await Promise.all([getVenues(params, favoriteUserId), getStates()]);
  return { isLoggedIn, isAdmin, venueList, states };
});

/** The "(1,234 venues)" suffix. Silent on failure — the results report it. */
async function VenueCount({ params }: { params: SearchParams }) {
  let totalCount: number;
  try {
    totalCount = (await loadVenuesPage(params)).venueList.length;
  } catch {
    return null;
  }
  if (totalCount <= 0) return null;
  return (
    <span className="ml-1 text-muted-foreground">
      ({totalCount.toLocaleString()} {totalCount === 1 ? "venue" : "venues"})
    </span>
  );
}

export default async function VenuesPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const params = await searchParams;

  return (
    <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-8">
      <BreadcrumbSchema
        items={[
          { name: "Home", url: "https://meetmeatthefair.com" },
          { name: "Venues", url: "https://meetmeatthefair.com/venues" },
        ]}
      />
      <div className="mb-8">
        <h1 className="text-3xl font-bold text-foreground">Venues</h1>
        <p className="mt-2 text-muted-foreground">
          Discover fairgrounds and event spaces hosting upcoming events
          <Suspense fallback={null}>
            <VenueCount params={params} />
          </Suspense>
        </p>
        {/* OPE-40 — crawlable path to every venue (A–Z / by state), so detail
            pages are reachable without deep ?page=N pagination. */}
        <p className="mt-3">
          <Link href="/venues/browse" className="font-medium text-navy hover:underline">
            Browse all venues A–Z or by state →
          </Link>
        </p>
      </div>

      {/* Keyed on the query so a filter change shows the skeleton again. */}
      <Suspense key={JSON.stringify(params)} fallback={<VenuesResultsSkeleton />}>
        <VenuesResults params={params} />
      </Suspense>
    </div>
  );
}

async function VenuesResults({ params }: { params: SearchParams }) {
  const { isLoggedIn, isAdmin, venueList, states } = await loadVenuesPage(params);

  const currentPage = Math.max(1, parseInt(params.page ?? "1", 10) || 1);
  const totalCount = venueList.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  const pageVenues = venueList.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  const hasFilters =
    params.state || params.q || params.favorites || params.hasEvents || params.missingGoogle;
  const showingFavorites = params.favorites === "true";
  const showingWithEvents = params.hasEvents === "true";
  const showingMissingGoogle = params.missingGoogle === "true";

  return (
    <>
      <ItemListSchema
        name="Fair & Festival Venues"
        description="Fairgrounds and event spaces hosting upcoming events"
        items={pageVenues.map((v) => ({
          name: v.name,
          url: `https://meetmeatthefair.com/venues/${v.slug}`,
          image: v.imageUrl,
        }))}
        totalCount={totalCount}
        positionStart={(currentPage - 1) * PAGE_SIZE + 1}
        asCollectionPage
        pageUrl="https://meetmeatthefair.com/venues"
      />
      <ItemListTracker
        listName="venues_browse"
        hrefPrefix="/venues"
        items={pageVenues.map((v) => ({ id: v.id, slug: v.slug, name: v.name }))}
      />
      <div className="grid grid-cols-1 lg:grid-cols-4 gap-8">
        <aside className="lg:col-span-1">
          <MobileFilterDrawer>
            <div className="bg-stone-50 p-5 rounded-xl border border-stone-100 space-y-6 lg:sticky lg:top-24">
              <h2 className="text-base font-semibold text-stone-900 pb-2 border-b border-stone-100">
                Filter venues
              </h2>
              {/* Search */}
              <div>
                <h3 className="font-medium text-stone-900 mb-3">Search</h3>
                <form method="GET" action="/venues">
                  {params.state && <input type="hidden" name="state" value={params.state} />}
                  {params.hasEvents && (
                    <input type="hidden" name="hasEvents" value={params.hasEvents} />
                  )}
                  {params.favorites && (
                    <input type="hidden" name="favorites" value={params.favorites} />
                  )}
                  {params.missingGoogle && (
                    <input type="hidden" name="missingGoogle" value={params.missingGoogle} />
                  )}
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <input
                      type="text"
                      name="q"
                      defaultValue={params.q || ""}
                      placeholder="Search venues..."
                      className="w-full pl-10 pr-4 py-2 border border-border rounded-lg text-sm focus:ring-2 focus:ring-royal focus:border-royal"
                    />
                  </div>
                </form>
              </div>

              {/* State Filter */}
              <div>
                <h3 className="font-medium text-foreground mb-3">Filter by State</h3>
                <div className="space-y-2 max-h-64 overflow-y-auto">
                  <Link
                    href={`/venues${buildQueryString({ q: params.q, hasEvents: params.hasEvents, favorites: params.favorites, missingGoogle: params.missingGoogle })}`}
                    className={`block px-3 py-2 rounded-lg text-sm ${
                      !params.state
                        ? "bg-amber-light text-amber-bg-fg font-medium"
                        : "text-muted-foreground hover:bg-muted"
                    }`}
                  >
                    All States
                  </Link>
                  {states.map((state) => (
                    <Link
                      key={state}
                      href={`/venues${buildQueryString({ state, q: params.q, hasEvents: params.hasEvents, favorites: params.favorites, missingGoogle: params.missingGoogle })}`}
                      className={`block px-3 py-2 rounded-lg text-sm ${
                        params.state === state
                          ? "bg-amber-light text-amber-bg-fg font-medium"
                          : "text-muted-foreground hover:bg-muted"
                      }`}
                    >
                      {state}
                    </Link>
                  ))}
                </div>
              </div>

              {/* Has Events Filter */}
              <div>
                <h3 className="font-medium text-foreground mb-3">Events</h3>
                {showingWithEvents ? (
                  <Link
                    href={`/venues${buildQueryString({ state: params.state, q: params.q, favorites: params.favorites, missingGoogle: params.missingGoogle })}`}
                    className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm bg-green-50 text-green-700 font-medium"
                  >
                    <Calendar className="w-4 h-4" />
                    With Upcoming Events
                  </Link>
                ) : (
                  <Link
                    href={`/venues${buildQueryString({ state: params.state, q: params.q, hasEvents: "true", favorites: params.favorites })}`}
                    className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-muted-foreground hover:bg-muted"
                  >
                    <Calendar className="w-4 h-4" />
                    With Upcoming Events
                  </Link>
                )}
              </div>

              {/* Favorites Filter */}
              {isLoggedIn && (
                <div>
                  <h3 className="font-medium text-foreground mb-3">Favorites</h3>
                  {showingFavorites ? (
                    <Link
                      href={`/venues${buildQueryString({ state: params.state, q: params.q, hasEvents: params.hasEvents, missingGoogle: params.missingGoogle })}`}
                      className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm bg-pink-50 text-pink-700 font-medium"
                    >
                      <Heart className="w-4 h-4 fill-current" />
                      Showing Favorites
                    </Link>
                  ) : (
                    <Link
                      href={`/venues${buildQueryString({ state: params.state, q: params.q, hasEvents: params.hasEvents, favorites: "true" })}`}
                      className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-muted-foreground hover:bg-muted"
                    >
                      <Heart className="w-4 h-4" />
                      My Favorites
                    </Link>
                  )}
                </div>
              )}

              {/* Admin: Missing Google Place ID Filter */}
              {isAdmin && (
                <div>
                  <h3 className="font-medium text-foreground mb-3">Admin</h3>
                  {showingMissingGoogle ? (
                    <Link
                      href={`/venues${buildQueryString({ state: params.state, q: params.q, hasEvents: params.hasEvents, favorites: params.favorites })}`}
                      className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm bg-amber-50 text-amber-700 font-medium"
                    >
                      <Filter className="w-4 h-4" />
                      Missing Google ID
                    </Link>
                  ) : (
                    <Link
                      href={`/venues${buildQueryString({ state: params.state, q: params.q, hasEvents: params.hasEvents, favorites: params.favorites, missingGoogle: "true" })}`}
                      className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-muted-foreground hover:bg-muted"
                    >
                      <Filter className="w-4 h-4" />
                      Missing Google ID
                    </Link>
                  )}
                </div>
              )}

              {/* Clear Filters */}
              {hasFilters && (
                <Link
                  href="/venues"
                  className="flex items-center justify-center gap-2 w-full px-4 py-2 text-sm font-medium text-foreground bg-muted hover:bg-muted rounded-lg transition-colors"
                >
                  <X className="w-4 h-4" />
                  Clear Filters
                </Link>
              )}
            </div>
          </MobileFilterDrawer>
        </aside>

        <main className="lg:col-span-3">
          <VenuesView
            venues={pageVenues}
            emptyMessage={
              showingFavorites
                ? "You haven't favorited any venues yet."
                : hasFilters
                  ? "No venues found matching your criteria."
                  : "No venues available at this time."
            }
          />
          <Pagination
            currentPage={currentPage}
            totalPages={totalPages}
            basePath="/venues"
            searchParams={{
              state: params.state,
              q: params.q,
              favorites: params.favorites,
              hasEvents: params.hasEvents,
              missingGoogle: params.missingGoogle,
            }}
          />
        </main>
      </div>
    </>
  );
}
