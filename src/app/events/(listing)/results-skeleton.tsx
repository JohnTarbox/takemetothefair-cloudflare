import { EventCardSkeletonGrid } from "@/components/skeletons";

/**
 * OPE-1296 — the results placeholder (filter sidebar + cards) shown inside the
 * /events Suspense boundary while D1 answers. The title and intro are already
 * on screen there, so it draws no header.
 */
export function EventsResultsSkeleton() {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-4 gap-8">
      {/* Filter sidebar skeleton */}
      <aside className="lg:col-span-1">
        <div className="bg-card p-4 rounded-lg border border-border space-y-4 animate-pulse">
          {/* Search */}
          <div className="h-10 bg-muted rounded-lg" />
          {/* Category dropdown */}
          <div className="space-y-1">
            <div className="h-4 bg-muted rounded w-16" />
            <div className="h-10 bg-muted rounded-lg" />
          </div>
          {/* State dropdown */}
          <div className="space-y-1">
            <div className="h-4 bg-muted rounded w-12" />
            <div className="h-10 bg-muted rounded-lg" />
          </div>
          {/* Checkboxes */}
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <div className="w-4 h-4 bg-muted rounded" />
              <div className="h-4 bg-muted rounded w-24" />
            </div>
            <div className="flex items-center gap-2">
              <div className="w-4 h-4 bg-muted rounded" />
              <div className="h-4 bg-muted rounded w-36" />
            </div>
          </div>
          {/* Buttons */}
          <div className="flex gap-2">
            <div className="flex-1 h-10 bg-muted rounded-lg" />
            <div className="h-10 w-16 bg-muted rounded-lg" />
          </div>
        </div>
      </aside>

      {/* Cards grid */}
      <main className="lg:col-span-3">
        <EventCardSkeletonGrid count={6} />
      </main>
    </div>
  );
}

/**
 * The full-page skeleton (header bars + results) the /events sub-routes
 * (/events/fairs, /events/past, …) show from their own `loading.tsx`. They
 * used to inherit it from `(listing)/loading.tsx`; that file is gone now that
 * /events itself streams its header first, so each keeps it explicitly.
 */
export function EventsListingLoading() {
  return (
    <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-8">
      <div className="mb-8">
        <div className="h-8 bg-muted rounded w-48 animate-pulse" />
        <div className="mt-2 h-5 bg-muted rounded w-80 animate-pulse" />
      </div>

      <EventsResultsSkeleton />
    </div>
  );
}
