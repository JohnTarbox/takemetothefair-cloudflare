/**
 * OPE-1925 — the stored `commercial_vendor` application routes for
 * `/for-vendors/shows`.
 *
 * One read of the whole-lane rows (department NULL). The table is small (about
 * 190 rows on 2026-12-28, of which about 100 are this lane) and has no index
 * that would let a per-event `IN (...)` stay under D1's 100-parameter cap for
 * a listing of several hundred events, so it reads the lane once and the page
 * joins in memory. A failure here degrades to the events' own fields, never an
 * error page: the route row only ever FILLS a blank.
 */
import { and, eq, isNull } from "drizzle-orm";
import { eventApplications } from "@/lib/db/schema";
import type { getCloudflareDb } from "@/lib/cloudflare";
import type { VendorApplicationRoute } from "@/lib/events/vendor-shows";

type Db = ReturnType<typeof getCloudflareDb>;

export async function loadVendorApplicationRoutes(
  db: Db
): Promise<Map<string, VendorApplicationRoute>> {
  const rows = await db
    .select({
      eventId: eventApplications.eventId,
      url: eventApplications.url,
      contactEmail: eventApplications.contactEmail,
      closesAt: eventApplications.closesAt,
      capacityStatus: eventApplications.capacityStatus,
    })
    .from(eventApplications)
    .where(
      and(eq(eventApplications.lane, "commercial_vendor"), isNull(eventApplications.department))
    );
  const out = new Map<string, VendorApplicationRoute>();
  for (const r of rows) {
    if (!out.has(r.eventId)) {
      out.set(r.eventId, {
        url: r.url,
        contactEmail: r.contactEmail,
        closesAt: r.closesAt,
        capacityStatus: r.capacityStatus,
      });
    }
  }
  return out;
}
