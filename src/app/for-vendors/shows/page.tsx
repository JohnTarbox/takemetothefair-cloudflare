/**
 * OPE-1912 — the vendor view of upcoming shows. John's decision 1-A
 * (2026-12-27): its own page, `/events` untouched.
 *
 * NOT LIVE YET. John asked for a preview before this goes live or into
 * navigation, so the page is `noindex`, absent from every sitemap and linked
 * from nowhere. Going live = removing the `robots` block below and adding the
 * links, in a PR John approves.
 *
 * Reads: the cached upcoming-events set (OPE-1668, no D1 on a warm cache), the
 * cached category list, and — only when a town is typed — one indexed
 * `location_aliases` lookup. A signed-in vendor with a saved home base also
 * costs one `vendors` row read. The filters are a plain GET form, so the page
 * works without JavaScript and every result set is a shareable URL (a typed
 * town is not a visitor's own location, so it may sit in the URL — unlike the
 * browser location OPE-1915 keeps out of URLs).
 */
import type { Metadata } from "next";
import Link from "next/link";
import { eq } from "drizzle-orm";
import { formatDateMedium } from "@takemetothefair/datetime";
import { getCloudflareDb, getCloudflareRateLimitKv } from "@/lib/cloudflare";
import { vendors } from "@/lib/db/schema";
import { auth } from "@/lib/auth";
import { logError } from "@/lib/logger";
import { getCachedEventsUpcomingSet, getCachedEventCategories } from "@/lib/events/events-listing";
import {
  clampPage,
  effectiveSort,
  parseVendorShowsQuery,
  selectVendorShows,
  VENDOR_SHOW_RADII,
  type VendorApplicationRoute,
} from "@/lib/events/vendor-shows";
import { loadVendorApplicationRoutes } from "@/lib/events/vendor-application-routes";
import { lookupTown, NEW_ENGLAND_STATES, type TownLookup } from "@/lib/locations/lookup-town";
import { formatDistance } from "@/lib/geo";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Shows Taking Vendors | Meet Me at the Fair",
  description:
    "Upcoming New England craft fairs, markets and shows with their vendor application link, booth fee and deadline, filtered by distance from your town.",
  // Preview only until John approves going live (OPE-1912).
  robots: { index: false, follow: false },
};

const PAGE_SIZE = 50;

type SearchParams = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
}

function dateRange(start: string | null, end: string | null): string {
  if (!start) return "Dates not published";
  const s = formatDateMedium(start);
  const e = end ? formatDateMedium(end) : s;
  return s === e ? s : `${s} – ${e}`;
}

async function vendorHomeBase(): Promise<{ lat: number; lng: number } | null> {
  const session = await auth();
  if (session?.user?.role !== "VENDOR" || !session.user.id) return null;
  const db = getCloudflareDb();
  const [v] = await db
    .select({ lat: vendors.latitude, lng: vendors.longitude })
    .from(vendors)
    .where(eq(vendors.userId, session.user.id))
    .limit(1);
  return v?.lat != null && v?.lng != null ? { lat: v.lat, lng: v.lng } : null;
}

export default async function VendorShowsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const sp = await searchParams;
  const {
    town,
    radiusMiles,
    state,
    category,
    maxFeeCents,
    hasApplication,
    deadlineOpen,
    includeInvitationOnly,
    sort: requestedSort,
    page: requestedPage,
  } = parseVendorShowsQuery(sp);

  const db = getCloudflareDb();
  const kv = getCloudflareRateLimitKv();
  const now = new Date();

  let townResult: TownLookup | null = null;
  let origin: { lat: number; lng: number } | null = null;
  let originLabel: string | null = null;
  let events: Awaited<ReturnType<typeof getCachedEventsUpcomingSet>> = [];
  let categories: string[] = [];
  let routes = new Map<string, VendorApplicationRoute>();
  let villageNote: string | null = null;
  let failed = false;
  try {
    [events, categories] = await Promise.all([
      getCachedEventsUpcomingSet(db, kv, now),
      getCachedEventCategories(db, kv),
    ]);
    if (town) {
      townResult = await lookupTown(db, town);
      if (townResult.status === "found") {
        origin = { lat: townResult.lat, lng: townResult.lng };
        originLabel = `${townResult.name}, ${townResult.state}`;
        if (townResult.village) {
          villageNote = `${townResult.village} is part of ${originLabel}, so distances are measured from the centre of ${townResult.name}.`;
        }
      }
    } else {
      origin = await vendorHomeBase();
      if (origin) originLabel = "your saved home base";
    }
  } catch (error) {
    failed = true;
    await logError(db, {
      message: "OPE-1912: vendor shows page failed to load",
      error,
      source: "app/for-vendors/shows/page.tsx:VendorShowsPage",
    }).catch(() => {});
  }
  if (!failed) {
    // OPE-1925: stored routes only fill blanks, so a failure here is logged
    // and the page carries on with the events' own fields.
    try {
      routes = await loadVendorApplicationRoutes(db);
    } catch (error) {
      await logError(db, {
        message: "OPE-1925: vendor shows could not read event_applications",
        error,
        source: "app/for-vendors/shows/page.tsx:VendorShowsPage",
      }).catch(() => {});
    }
  }
  const sort = effectiveSort(requestedSort, origin != null);

  const result = selectVendorShows(
    events,
    {
      hasApplication,
      deadlineOpen,
      state: state || undefined,
      category,
      maxFeeCents,
      radiusMiles,
      includeInvitationOnly,
      sort,
    },
    now,
    origin,
    routes
  );
  const { page, totalPages } = clampPage(requestedPage, result.rows.length, PAGE_SIZE);
  const pageRows = result.rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const pageHref = (p: number) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(sp)) {
      const s = one(v);
      if (s && k !== "page") q.set(k, s);
    }
    if (p > 1) q.set("page", String(p));
    const qs = q.toString();
    return `/for-vendors/shows${qs ? `?${qs}` : ""}`;
  };

  const ex = result.excluded;
  const hiddenNotes = [
    ex.invitationOnly && `${ex.invitationOnly} invitation-only`,
    ex.deadlinePassed && `${ex.deadlinePassed} with a passed deadline`,
    ex.noFeePublished && `${ex.noFeePublished} with no published booth fee`,
    ex.unknownDistance && `${ex.unknownDistance} with no map location`,
  ].filter(Boolean) as string[];

  return (
    <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
      <nav className="mb-2 text-sm text-stone-500">
        <Link href="/for-vendors" className="hover:underline">
          For vendors
        </Link>{" "}
        / Shows taking vendors
      </nav>
      <h1 className="text-2xl font-bold text-stone-900 sm:text-3xl">Shows taking vendors</h1>
      <p className="mt-2 text-stone-600">
        Upcoming shows with what we know about applying: the link, booth fee and deadline. When the
        organizer hasn&apos;t published something, we say so instead of guessing.
      </p>

      <form
        method="get"
        className="mt-6 grid gap-3 rounded-lg border border-stone-200 bg-stone-50 p-4 sm:grid-cols-2 lg:grid-cols-4"
      >
        <label className="flex flex-col text-sm">
          <span className="font-medium text-stone-700">Your town</span>
          <input
            name="town"
            defaultValue={town}
            placeholder="e.g. Augusta, ME"
            className="mt-1 rounded border border-stone-300 px-2 py-2"
          />
        </label>
        <label className="flex flex-col text-sm">
          <span className="font-medium text-stone-700">Within</span>
          <select
            name="radius"
            defaultValue={radiusMiles ? String(radiusMiles) : ""}
            className="mt-1 rounded border border-stone-300 px-2 py-2"
          >
            <option value="">Any distance</option>
            {VENDOR_SHOW_RADII.map((r) => (
              <option key={r} value={r}>
                {r} miles
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-sm">
          <span className="font-medium text-stone-700">State</span>
          <select
            name="state"
            defaultValue={state}
            className="mt-1 rounded border border-stone-300 px-2 py-2"
          >
            <option value="">All New England</option>
            {NEW_ENGLAND_STATES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-sm">
          <span className="font-medium text-stone-700">Category</span>
          <select
            name="category"
            defaultValue={category}
            className="mt-1 rounded border border-stone-300 px-2 py-2"
          >
            <option value="">Any</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-sm">
          <span className="font-medium text-stone-700">Booth fee up to ($)</span>
          <input
            name="maxFee"
            type="number"
            min={1}
            step={1}
            inputMode="numeric"
            defaultValue={maxFeeCents ? String(maxFeeCents / 100) : ""}
            className="mt-1 rounded border border-stone-300 px-2 py-2"
          />
        </label>
        <label className="flex flex-col text-sm">
          <span className="font-medium text-stone-700">Sort by</span>
          <select
            name="sort"
            defaultValue={sort}
            className="mt-1 rounded border border-stone-300 px-2 py-2"
          >
            <option value="date">Show date</option>
            <option value="deadline">Application deadline</option>
            <option value="distance">Distance</option>
          </select>
        </label>
        <div className="flex flex-col justify-center gap-1 text-sm">
          <label className="flex items-center gap-2">
            <input type="checkbox" name="apply" value="1" defaultChecked={hasApplication} />
            Has an application link
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" name="closed" value="1" defaultChecked={!deadlineOpen} />
            Include passed deadlines
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" name="invite" value="1" defaultChecked={includeInvitationOnly} />
            Include invitation-only shows
          </label>
        </div>
        <div className="flex items-end">
          <button
            type="submit"
            className="w-full rounded bg-amber-700 px-4 py-2 font-medium text-white hover:bg-amber-800"
          >
            Show results
          </button>
        </div>
      </form>

      {town && townResult && townResult.status !== "found" && (
        <p className="mt-4 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          {townResult.status === "unavailable"
            ? "Searching by town isn't available yet. Results below aren't filtered by distance."
            : townResult.status === "invalid"
              ? "Type a town and a New England state, like “Augusta, ME”."
              : `We couldn't find “${town}”. Try a nearby town, written like “Augusta, ME”.`}
        </p>
      )}
      {requestedSort === "distance" && !origin && (
        <p className="mt-4 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          {town
            ? "We couldn't place that town, so these are sorted by show date."
            : "Sorting by distance needs your town, so these are sorted by show date."}
        </p>
      )}
      {requestedPage > page && result.rows.length > 0 && (
        <p className="mt-4 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          There are only {totalPages} {totalPages === 1 ? "page" : "pages"} of results, so this is
          the last one.
        </p>
      )}
      {radiusMiles && !origin && !town && (
        <p className="mt-4 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          Type your town to filter by distance.
        </p>
      )}
      {failed && (
        <p className="mt-4 rounded border border-red-300 bg-red-50 p-3 text-sm text-red-900">
          We couldn&apos;t load shows just now. Please try again in a minute.
        </p>
      )}

      <p className="mt-6 text-sm text-stone-600">
        {result.rows.length} {result.rows.length === 1 ? "show" : "shows"}
        {originLabel ? `, straight-line distances from ${originLabel}` : ""}.
        {villageNote && ` ${villageNote}`}
        {hiddenNotes.length > 0 && ` Not shown: ${hiddenNotes.join(", ")}.`}
      </p>

      <ul className="mt-4 divide-y divide-stone-200 rounded-lg border border-stone-200 bg-white">
        {pageRows.map((r) => (
          <li key={r.id} className="p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <Link
                href={`/events/${r.slug}`}
                className="text-lg font-semibold text-stone-900 hover:underline"
              >
                {r.name}
              </Link>
              {r.distanceMiles != null ? (
                <span className="text-sm text-stone-600">{formatDistance(r.distanceMiles)}</span>
              ) : origin ? (
                <span className="text-sm text-stone-500">Distance unknown</span>
              ) : null}
            </div>
            <p className="text-sm text-stone-700">
              {dateRange(r.startDate, r.endDate)}
              {r.city || r.state ? ` · ${[r.city, r.state].filter(Boolean).join(", ")}` : ""}
            </p>
            <dl className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-3">
              <div>
                <dt className="inline font-medium text-stone-700">Booth fee: </dt>
                <dd className="inline text-stone-800">{r.fee ?? "not published"}</dd>
              </div>
              <div>
                <dt className="inline font-medium text-stone-700">Deadline: </dt>
                <dd className="inline text-stone-800">
                  {r.deadlineStatus === "unpublished"
                    ? "not published"
                    : r.deadlineStatus === "closed"
                      ? `closed ${formatDateMedium(r.deadline!)}`
                      : formatDateMedium(r.deadline!)}
                </dd>
              </div>
              <div>
                <dt className="inline font-medium text-stone-700">Commercial vendors: </dt>
                <dd className="inline text-stone-800">
                  {r.commercialVendors === "unknown" ? "not published" : r.commercialVendors}
                </dd>
              </div>
            </dl>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
              {r.eligibility && (
                <span className="rounded bg-stone-100 px-2 py-0.5 text-stone-700">
                  {r.eligibility}
                  {r.eligibilityOrg ? ` (${r.eligibilityOrg})` : ""}
                </span>
              )}
              {r.applyHref ? (
                <a
                  href={r.applyHref}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  className="rounded border border-amber-700 px-3 py-1 font-medium text-amber-800 hover:bg-amber-50"
                >
                  Application ↗
                </a>
              ) : (
                <span className="text-stone-500">
                  {r.deadlineStatus === "closed"
                    ? "Applications closed"
                    : "Application link not published"}
                </span>
              )}
            </div>
          </li>
        ))}
        {pageRows.length === 0 && !failed && (
          <li className="p-6 text-center text-stone-600">No shows match these filters.</li>
        )}
      </ul>

      {totalPages > 1 && (
        <nav className="mt-6 flex items-center justify-between text-sm">
          {page > 1 ? (
            <Link href={pageHref(page - 1)} className="text-amber-800 hover:underline">
              ← Previous
            </Link>
          ) : (
            <span />
          )}
          <span className="text-stone-600">
            Page {page} of {totalPages}
          </span>
          {page < totalPages ? (
            <Link href={pageHref(page + 1)} className="text-amber-800 hover:underline">
              Next →
            </Link>
          ) : (
            <span />
          )}
        </nav>
      )}
    </div>
  );
}
