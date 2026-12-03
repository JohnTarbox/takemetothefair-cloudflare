export const dynamic = "force-dynamic";
/** OPE-1560 — POST: a promoter claims an event they submitted. An admin decides. */
import { NextRequest, NextResponse } from "next/server";
import { requireVerifiedSession } from "@/lib/api-auth";
import { auth } from "@/lib/auth";
import { getCloudflareDb } from "@/lib/cloudflare";
import { stageEventClaim } from "@/lib/listing-edits/claim";
import { logError } from "@/lib/logger";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Ctx) {
  const gate = await requireVerifiedSession();
  if (!gate.ok) return gate.response;
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  const db = getCloudflareDb();
  try {
    return (await stageEventClaim(db, session.user.id, id))
      ? NextResponse.json({ ok: true })
      : NextResponse.json({ error: "Event not found" }, { status: 404 });
  } catch (error) {
    await logError(db, {
      message: "Failed to stage event claim",
      error,
      source: "api/promoter/events/[id]/claim",
      request,
    });
    return NextResponse.json({ error: "Failed to save" }, { status: 500 });
  }
}
