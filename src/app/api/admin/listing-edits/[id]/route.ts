export const dynamic = "force-dynamic";
/**
 * OPE-1560 — approve or reject one staged listing edit.
 *
 * Approve replays the changes through the admin edit route in-process, with this
 * admin's session, so there is one writer for an admin-approved event edit. The
 * proposal is marked only AFTER that write succeeds: a failure in between leaves
 * it pending, and approving again re-applies the same values.
 */
import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { withAuth } from "@/lib/api/with-auth";
import { eventEditProposals } from "@/lib/db/schema";
import {
  loadListing,
  listingProblem,
  toAdminPatch,
  type ListingChanges,
} from "@/lib/listing-edits";
import { applyEventClaim } from "@/lib/listing-edits/claim";
import { validateRequestBody } from "@/lib/validations";
import { PATCH as patchEvent } from "@/app/api/admin/events/[id]/route";

const decisionSchema = z.object({
  action: z.enum(["approve", "reject"]),
  note: z.string().trim().max(1000).optional(),
});

export const POST = withAuth<{ id: string }>(
  { role: "ADMIN" },
  async ({ request, db, session, params }) => {
    const validation = await validateRequestBody(request, decisionSchema);
    if (!validation.success) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }
    const { action, note } = validation.data;
    const [proposal] = await db
      .select()
      .from(eventEditProposals)
      .where(eq(eventEditProposals.id, params.id))
      .limit(1);
    if (!proposal) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (proposal.decision !== "pending") {
      return NextResponse.json({ error: `Already ${proposal.decision}` }, { status: 409 });
    }

    let warnings: unknown;
    const { promoterId, ...changes } = JSON.parse(proposal.changes) as ListingChanges;
    if (action === "approve" && promoterId) {
      const error = await applyEventClaim(db, {
        eventId: proposal.eventId,
        promoterId,
        actorUserId: session.user.id,
      });
      if (error) return NextResponse.json({ error }, { status: 409 });
    }
    if (action === "approve" && Object.keys(changes).length > 0) {
      const listing = await loadListing(db, proposal.eventId);
      if (!listing) {
        return NextResponse.json(
          { error: "This event was merged into another listing. Edit that one, then reject this." },
          { status: 409 }
        );
      }
      // The listing may have moved since the organizer submitted.
      const problem = listingProblem(listing.fields, changes);
      if (problem) return NextResponse.json({ error: problem }, { status: 409 });

      const res = await patchEvent(
        new NextRequest(new URL(`/api/admin/events/${proposal.eventId}`, request.url), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(toAdminPatch(changes)),
        }),
        { params: Promise.resolve({ id: proposal.eventId }) }
      );
      const body = (await res.json().catch(() => ({}))) as { error?: string; warnings?: unknown };
      if (!res.ok) {
        return NextResponse.json(
          { error: body.error ?? `Event edit failed (${res.status})` },
          { status: res.status }
        );
      }
      warnings = body.warnings;
    }

    await db
      .update(eventEditProposals)
      .set({
        decision: action === "approve" ? "approved" : "rejected",
        reviewedBy: session.user.id,
        reviewedAt: new Date(),
        reviewNote: note || null,
      })
      .where(
        and(eq(eventEditProposals.id, proposal.id), eq(eventEditProposals.decision, "pending"))
      );
    return NextResponse.json({ ok: true, ...(warnings ? { warnings } : {}) });
  }
);
