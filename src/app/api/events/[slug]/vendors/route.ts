export const dynamic = "force-dynamic";
import { NextResponse } from "next/server";
import { getCloudflareDb } from "@/lib/cloudflare";
import { events, eventVendors, vendors } from "@/lib/db/schema";
import { eq, and, inArray, isNull } from "drizzle-orm";
import { isPublicDisplayVendorLink, isTentativeVendorLink } from "@/lib/vendor-status";
import { isPublicEventStatus } from "@/lib/event-status";
import { logError } from "@/lib/logger";
import { unsafeSlug } from "@/lib/utils";
import { resolveEventVendorTarget, dedupeByResolvedSlug } from "@/lib/event-vendor-display";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const db = getCloudflareDb();
  try {
    const { slug } = await params;

    // Get event by slug
    const eventResults = await db
      .select({ id: events.id, name: events.name, slug: events.slug })
      .from(events)
      .where(and(eq(events.slug, unsafeSlug(slug)), isPublicEventStatus()))
      .limit(1);

    if (eventResults.length === 0) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }

    const event = eventResults[0];

    // Get approved vendors for this event. Hierarchy columns are selected to
    // drive the EH2 brand_parent collapse (resolveEventVendorTarget) and are
    // stripped from the response below.
    const vendorResults = await db
      .select({
        id: vendors.id,
        businessName: vendors.businessName,
        displayName: vendors.displayName,
        slug: vendors.slug,
        vendorType: vendors.vendorType,
        logoUrl: vendors.logoUrl,
        description: vendors.description,
        verified: vendors.verified,
        products: vendors.products,
        role: vendors.role,
        brandParentVendorId: vendors.brandParentVendorId,
        operatorParentVendorId: vendors.operatorParentVendorId,
        aliasOfVendorId: vendors.aliasOfVendorId,
        displayOverridePermitted: vendors.displayOverridePermitted,
        displayMode: vendors.displayMode,
        // OPE-1805 — the client marks TENTATIVE rows.
        linkStatus: eventVendors.status,
      })
      .from(eventVendors)
      .leftJoin(vendors, eq(eventVendors.vendorId, vendors.id))
      .where(
        and(
          eq(eventVendors.eventId, event.id),
          // OPE-1805 — roster boundary: confirmed + TENTATIVE (marked).
          isPublicDisplayVendorLink(),
          // OPE-1396 (API6) — same filter the event page applies
          // (event-detail-data.ts); a deleted vendor's page is 301/410.
          isNull(vendors.deletedAt)
        )
      );

    // OPE-1805 — confirmed links first, so when one vendor (or two offices of
    // one brand) holds both a confirmed and a tentative link, the dedupe
    // below keeps the confirmed one.
    const liveVendors = vendorResults
      .filter((v): v is typeof v & { id: string } => v.id !== null)
      .sort(
        (a, b) =>
          Number(isTentativeVendorLink(a.linkStatus)) - Number(isTentativeVendorLink(b.linkStatus))
      );

    // EH2 brand_parent collapse — load brand/operator parents and resolve each
    // vendor's public display target. brand_parent offices (LeafFilter) surface
    // as the brand name + hub slug; self/both/INDEPENDENT rows stay themselves.
    const parentIds = Array.from(
      new Set(
        liveVendors
          .filter((v) => v.role === "LOCAL_OFFICE")
          .flatMap((v) => [v.brandParentVendorId, v.operatorParentVendorId])
          .filter((x): x is string => x != null)
      )
    );
    const parentRows =
      parentIds.length > 0
        ? await db
            .select({
              id: vendors.id,
              slug: vendors.slug,
              role: vendors.role,
              businessName: vendors.businessName,
              displayName: vendors.displayName,
              defaultChildDisplay: vendors.defaultChildDisplay,
            })
            .from(vendors)
            .where(inArray(vendors.id, parentIds))
        : [];
    const parentById = new Map(parentRows.map((p) => [p.id, p]));

    // Resolve display target, then collapse the returned client shape:
    // displayName → resolved name, slug → resolved hub slug. The client
    // renders `displayName ?? businessName` linking to `slug`, so it needs no
    // change. Dedupe so two offices of one brand return a single row.
    const resolved = dedupeByResolvedSlug(
      liveVendors.map((v) => {
        // id-filtered above → the NOT NULL vendor columns are present; the
        // leftJoin just widens their static type to `| null`.
        const target = resolveEventVendorTarget(
          {
            role: v.role!,
            brandParentVendorId: v.brandParentVendorId,
            operatorParentVendorId: v.operatorParentVendorId,
            aliasOfVendorId: v.aliasOfVendorId,
            displayOverridePermitted: v.displayOverridePermitted!,
            displayMode: v.displayMode,
            slug: v.slug!,
            businessName: v.businessName!,
            displayName: v.displayName,
          },
          parentById.get(v.brandParentVendorId ?? "") ?? null,
          parentById.get(v.operatorParentVendorId ?? "") ?? null
        );
        return {
          id: v.id,
          businessName: v.businessName,
          displayName: target.name,
          slug: target.slug,
          vendorType: v.vendorType,
          logoUrl: v.logoUrl,
          description: v.description,
          verified: v.verified,
          products: parseProducts(v.products),
          tentative: isTentativeVendorLink(v.linkStatus),
        };
      }),
      (v) => v.slug
    );

    // OPE-410 — alphabetical by the name the page actually RENDERS.
    //
    // The obvious fix is `ORDER BY COALESCE(display_name, business_name)` on the
    // SQL query, and it would be wrong here. The client renders `displayName`,
    // which at this point is `target.name` — the BRAND-RESOLVED name from
    // resolveEventVendorTarget, not the raw column. For a vendor displayed under
    // its brand parent the two differ, so a SQL sort would order by a string the
    // visitor never sees. `dedupeByResolvedSlug` then collapses rows after that,
    // which can leave gaps in any pre-sorted sequence.
    //
    // Sorting here — after resolution and dedupe — is the first point where the
    // displayed name exists. Still one sort, still server-side (the ticket's
    // actual requirement); the client component is untouched. The route returns
    // the full list with no limit/offset, so there is no pagination to destabilise.
    //
    // localeCompare with sensitivity:"base" gives the case-insensitive ordering
    // `COLLATE NOCASE` would have, and additionally sorts accented names where a
    // byte comparison would strand them after "Z".
    //
    // OPE-1805 — tentative exhibitors sort after confirmed ones, each half
    // alphabetical.
    resolved.sort(
      (a, b) =>
        Number(a.tentative) - Number(b.tentative) ||
        (a.displayName ?? a.businessName ?? "").localeCompare(
          b.displayName ?? b.businessName ?? "",
          "en",
          { sensitivity: "base" }
        )
    );

    return NextResponse.json({
      event: {
        id: event.id,
        name: event.name,
        slug: event.slug,
      },
      vendors: resolved,
    });
  } catch (error) {
    await logError(db, {
      message: "Error fetching event vendors",
      error,
      source: "api/events/[slug]/vendors",
      request,
    });
    return NextResponse.json({ error: "Failed to fetch vendors" }, { status: 500 });
  }
}

function parseProducts(products: unknown): string[] {
  if (!products) return [];
  if (Array.isArray(products)) return products;
  if (typeof products === "string") {
    try {
      const parsed = JSON.parse(products);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}
