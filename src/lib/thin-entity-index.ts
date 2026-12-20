/**
 * Which venue and organizer pages are too thin for search results.
 *
 * In December 2026 Google ran a spam update aimed at sites with many pages
 * that add little. We had hundreds of venue and organizer pages showing only
 * a name, a town and at most one past event. A page like that stays open to
 * visitors but carries `noindex, follow` and is left out of the sitemap.
 *
 * A page is thin when ALL of these hold:
 *   - its description is shorter than MIN_DESCRIPTION_CHARS (or missing);
 *   - it has at most one public event, and none still upcoming;
 *   - over the last SEARCH_WINDOW_DAYS, Google sent it no clicks and showed it
 *     fewer than MIN_IMPRESSIONS times (a page people already find stays).
 *
 * A page leaves the thin set by itself once any of those changes, so this is
 * a rule, not a list. The venue page, the organizer page, both sitemaps and
 * the index-inspection allow-list all use these predicates.
 *
 * Cost: one indexed events lookup and one indexed search-data lookup per
 * page (about 9,000 rows read for every venue and organizer together).
 */
import { sql, type SQL } from "drizzle-orm";
import { PUBLIC_EVENT_STATUSES, PUBLIC_LIFECYCLE_STATUSES } from "@takemetothefair/constants";
import { promoters, venues } from "@/lib/db/schema";
import { upcomingEndCutoffSec } from "@/lib/event-dates";

export const MIN_DESCRIPTION_CHARS = 100;
export const SEARCH_WINDOW_DAYS = 90;
export const MIN_IMPRESSIONS = 50;
const SITE = "https://meetmeatthefair.com";

function windowStart(now: Date): string {
  return new Date(now.getTime() - SEARCH_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
}

const list = (values: readonly string[]) =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `
  );

function thinWhere(
  description: SQL | unknown,
  eventFk: "venue_id" | "promoter_id",
  ownerId: unknown,
  pagePrefix: string,
  slug: unknown,
  now: Date
): SQL {
  // Raw SQL on purpose: written as one correlated lookup per table so SQLite
  // uses idx_events_venueid / idx_events_promoterid and
  // idx_gsc_search_metrics_page_date. Splitting the event checks into two
  // subqueries made it pick the status index and read 1.2 million rows.
  return sql`(
    length(coalesce(${description}, '')) < ${MIN_DESCRIPTION_CHARS}
    AND (
      SELECT count(*) <= 1
        AND coalesce(max(coalesce(e.end_date, e.start_date)), 0) < ${upcomingEndCutoffSec(now)}
      FROM events e
      WHERE e.${sql.raw(eventFk)} = ${ownerId}
        AND e.status IN (${list(PUBLIC_EVENT_STATUSES)})
        AND e.lifecycle_status IN (${list(PUBLIC_LIFECYCLE_STATUSES)})
    )
    AND (
      SELECT coalesce(sum(g.clicks), 0) = 0 AND coalesce(sum(g.impressions), 0) < ${MIN_IMPRESSIONS}
      FROM gsc_search_metrics g
      WHERE g.page = ${`${SITE}${pagePrefix}`} || ${slug}
        AND g.date >= ${windowStart(now)}
    )
  )`;
}

/** The venue's page is too thin for search. Applies to ACTIVE venues. */
export function thinVenueWhere(now: Date = new Date()): SQL {
  return thinWhere(venues.description, "venue_id", venues.id, "/venues/", venues.slug, now);
}

/** The organizer's page is too thin for search. */
export function thinPromoterWhere(now: Date = new Date()): SQL {
  return thinWhere(
    promoters.description,
    "promoter_id",
    promoters.id,
    "/promoters/",
    promoters.slug,
    now
  );
}

/** Organizers whose page may be indexed. */
export function indexablePromoterWhere(now: Date = new Date()): SQL {
  return sql`NOT ${thinPromoterWhere(now)}`;
}
