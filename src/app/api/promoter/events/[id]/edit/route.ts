export const dynamic = "force-dynamic";
/**
 * OPE-1560 — POST a promoter's changes to their own listing. Staged for review;
 * the event row is never written here. Rules live in `@/lib/listing-edits`.
 */
import { NextRequest, NextResponse } from "next/server";
import { requireVerifiedSession } from "@/lib/api-auth";
import { auth } from "@/lib/auth";
import { getCloudflareDb } from "@/lib/cloudflare";
import { loadPromoterListing, stageListingEdit } from "@/lib/listing-edits";
import { logError } from "@/lib/logger";
import { listingEditSchema, validateRequestBody } from "@/lib/validations";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Ctx) {
  // OPE-703 — the same verified-email gate as every other promoter write.
  const gate = await requireVerifiedSession();
  if (!gate.ok) return gate.response;
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;

  const validation = await validateRequestBody(request, listingEditSchema);
  if (!validation.success) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  const db = getCloudflareDb();
  try {
    const listing = await loadPromoterListing(db, session.user.id, id);
    if (!listing) return NextResponse.json({ error: "Event not found" }, { status: 404 });
    const result = await stageListingEdit(db, {
      eventId: id,
      current: listing.current,
      input: validation.data,
      source: "promoter_portal",
      userId: session.user.id,
    });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
    return NextResponse.json({ outcome: result.outcome, fields: result.fields });
  } catch (error) {
    await logError(db, {
      message: "Failed to stage listing edit",
      error,
      source: "api/promoter/events/[id]/edit",
      request,
    });
    return NextResponse.json({ error: "Failed to save" }, { status: 500 });
  }
}
