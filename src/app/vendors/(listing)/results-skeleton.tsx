import { VendorCardSkeletonList } from "@/components/skeletons";

/**
 * OPE-1296 — the results placeholder (filter sidebar + cards) shown inside the
 * /vendors Suspense boundary while D1 answers. The page's own title and intro
 * are already on screen, so unlike the old route-level `loading.tsx` this
 * draws no header bars.
 */
export function VendorsResultsSkeleton() {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-4 gap-8">
      {/* Filter sidebar skeleton */}
      <aside className="lg:col-span-1">
        <div className="bg-card p-4 rounded-lg border border-border space-y-6 animate-pulse">
          {/* Search */}
          <div>
            <div className="h-4 bg-muted rounded w-12 mb-3" />
            <div className="h-10 bg-muted rounded-lg" />
          </div>
          {/* Type filter */}
          <div>
            <div className="h-4 bg-muted rounded w-24 mb-3" />
            <div className="space-y-2 max-h-64 overflow-hidden">
              {[1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="h-8 bg-muted rounded-lg" />
              ))}
            </div>
          </div>
          {/* Events filter */}
          <div>
            <div className="h-4 bg-muted rounded w-16 mb-3" />
            <div className="h-8 bg-muted rounded-lg" />
          </div>
          {/* Favorites filter */}
          <div>
            <div className="h-4 bg-muted rounded w-20 mb-3" />
            <div className="h-8 bg-muted rounded-lg" />
          </div>
        </div>
      </aside>

      {/* Cards list */}
      <main className="lg:col-span-3">
        <VendorCardSkeletonList count={4} />
      </main>
    </div>
  );
}
