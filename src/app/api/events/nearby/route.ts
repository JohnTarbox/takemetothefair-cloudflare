/**
 * OPE-1915 — POST /api/events/nearby: one page of `/events` results filtered by
 * radius and/or sorted nearest-first across the WHOLE filtered list.
 *
 * John's ruling (2026-12-27, option B): the visitor's coordinates arrive in the
 * request BODY only — never a URL, so they reach neither Cloudflare's request
 * logs nor GA4's `page_location` — and this handler neither logs nor stores
 * them. The error path below logs the failure WITHOUT the body for that reason.
 *
 * Cost: the common (cacheable) filters run over the OPE-1668 cached set, so a
 * request costs what an `/events` render costs. No rate limit beyond the page's
 * own for the cached branch; the live branch is rate-limited.
 */
export const dynamic = "force-dynamic";
import { NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { getCloudflareDb, getCloudflareRateLimitKv } from "@/lib/cloudflare";
import { auth } from "@/lib/auth";
import { vendors } from "@/lib/db/schema";
import { logError } from "@/lib/logger";
import { toCacheable } from "@/lib/cache-codec";
import { checkRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { isLiveNearby, loadEventsNearby, NEARBY_PAGE_SIZE } from "@/lib/events/nearby-listing";
import type { EventsListingParams } from "@/lib/events/events-listing";

const PARAM_KEYS = [
  "query",
  "category",
  "state",
  "featured",
  "commercialVendors",
  "excludeFarmersMarkets",
  "includePast",
  "when",
  "days",
  "myEvents",
  "favorites",
  "indoorOutdoor",
  "scale",
  "sort",
] as const satisfies readonly (keyof EventsListingParams)[];

const bodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  radiusMiles: z.number().int().min(1).max(500).nullable().optional(),
  nearest: z.boolean().optional(),
  page: z.number().int().min(1).max(1000).optional(),
  // Lenient on purpose: the client forwards every URL parameter, and an
  // unrelated long one (a tracking `_gl`) must not 400 the whole request.
  // Only PARAM_KEYS are read, each capped below.
  params: z
    .record(z.string(), z.string())
    .refine((o) => Object.keys(o).length <= 50, "too many params")
    .optional(),
});

export async function POST(request: Request) {
  let body: z.infer<typeof bodySchema>;
  try {
    body = bodySchema.parse(await request.json());
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }
  if (!body.radiusMiles && !body.nearest) {
    return NextResponse.json(
      { error: "Nothing to do: set radiusMiles or nearest" },
      { status: 400 }
    );
  }

  const params: EventsListingParams = {};
  for (const k of PARAM_KEYS) {
    const v = body.params?.[k];
    if (v) params[k] = v.slice(0, 500);
  }

  // The cached branch costs what an /events render costs. The live branch
  // (free-text search, my events, favorites) runs unpaged, so it is limited.
  if (isLiveNearby(params)) {
    const rl = await checkRateLimit(request, "events-nearby-live");
    if (!rl.allowed) return rateLimitResponse(rl);
  }

  const db = getCloudflareDb();
  try {
    // The per-user filters need the session, exactly as the page resolves them.
    let vendorId: string | undefined;
    let favoriteUserId: string | undefined;
    if (params.myEvents === "true" || params.favorites === "true") {
      const session = await auth();
      if (session?.user?.id) {
        if (params.favorites === "true") favoriteUserId = session.user.id;
        if (params.myEvents === "true" && session.user.role === "VENDOR") {
          const [v] = await db
            .select({ id: vendors.id })
            .from(vendors)
            .where(eq(vendors.userId, session.user.id))
            .limit(1);
          vendorId = v?.id;
        }
      }
    }

    const result = await loadEventsNearby(db, getCloudflareRateLimitKv(), params, {
      origin: { lat: body.lat, lng: body.lng },
      radiusMiles: body.radiusMiles ?? null,
      nearest: body.nearest === true,
      page: body.page ?? 1,
      limit: NEARBY_PAGE_SIZE,
      vendorId,
      favoriteUserId,
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.reason }, { status: 422 });
    }
    return NextResponse.json(
      {
        events: toCacheable(result.events),
        total: result.total,
        page: result.page,
        totalPages: Math.max(1, Math.ceil(result.total / NEARBY_PAGE_SIZE)),
      },
      // Per-visitor answer: never cache it anywhere.
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    // Deliberately no request body in the log: it carries the visitor's location.
    await logError(db, {
      message: "OPE-1915: nearby events request failed",
      error,
      source: "api/events/nearby",
    }).catch(() => {});
    return NextResponse.json({ error: "Failed to load events" }, { status: 500 });
  }
}
