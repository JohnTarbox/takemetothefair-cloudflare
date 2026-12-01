/**
 * OPE-1736 — the /search page's vendor section, and the one predicate both
 * search surfaces use to keep merged/deleted vendors out.
 *
 * `merge_vendor` leaves the losing row in place as a tombstone: `deleted_at`
 * set, `redirect_to_vendor_id` pointing at the keeper, slug renamed to
 * `…-merged-<id8>`. Its page 301s, but a search card for it reads as a second,
 * empty business ("Maine CardWorks.com" beside "Maine Cardworks Inc").
 *
 * OPE-1396 filtered tombstones out of the `/api/search` dropdown and missed
 * this page, which runs its own query. That is the parallel-path shape: a fix
 * wired into one of two copies. So the predicate lives here, both surfaces
 * import it, and the page's query is a function a test can run against SQLite.
 */
import { and, isNull, or, sql } from "drizzle-orm";
import { vendors } from "@/lib/db/schema";
import { containsCI } from "@/lib/db/contains-ci";
import type { Db } from "@/lib/analytics-overview/shared";

/**
 * A vendor a public search may offer. `deleted_at` alone is complete today
 * (prod 2026-12-01: 164 deleted, 0 with a redirect and no `deleted_at`); the
 * redirect check is defensive, so a half-written merge still never surfaces.
 */
export function liveVendorWhere() {
  return and(isNull(vendors.deletedAt), isNull(vendors.redirectToVendorId))!;
}

/** The /search page's vendor matches. Over-fetches 15 so the brand-parent
 *  dedup the page applies afterwards leaves room for ~12 distinct cards. */
export function searchPageVendors(db: Db, term: string) {
  return db
    .select({
      id: vendors.id,
      businessName: vendors.businessName,
      // EH2.1 — surface display_name so the result card can render the
      // brand surface (e.g. "LeafFilter" not "LeafFilter North LLC").
      displayName: vendors.displayName,
      slug: vendors.slug,
      vendorType: vendors.vendorType,
      logoUrl: vendors.logoUrl,
      // EH2-A6 (2026-06-13) — hierarchy fields for the brand-parent dedup
      // applied by the page, mirroring /api/search.
      role: vendors.role,
      brandParentVendorId: vendors.brandParentVendorId,
      operatorParentVendorId: vendors.operatorParentVendorId,
      aliasOfVendorId: vendors.aliasOfVendorId,
      displayOverridePermitted: vendors.displayOverridePermitted,
      displayMode: vendors.displayMode,
      defaultChildDisplay: vendors.defaultChildDisplay,
    })
    .from(vendors)
    .where(
      and(
        liveVendorWhere(),
        // Match against either business_name OR display_name OR description
        // so brand-name searches surface a row even when only the override
        // matches.
        or(
          containsCI(vendors.businessName, term),
          containsCI(sql`COALESCE(${vendors.displayName}, '')`, term),
          containsCI(sql`COALESCE(${vendors.description}, '')`, term)
        )
      )
    )
    .orderBy(vendors.businessName)
    .limit(15);
}
