export const dynamic = "force-dynamic";
/**
 * POST /api/submit-event/<token> — B4 correction-form submit endpoint.
 *
 * Auth: the token IS the auth. No session check, no Turnstile (the
 * sender already authenticated themselves by clicking through the link
 * in the email we sent them).
 *
 * Atomicity: consumeCorrectionToken uses a WHERE used_at IS NULL guard
 * so concurrent POSTs from a double-click or two-tab race produce
 * exactly one successful update; the loser sees a 409.
 *
 * Validation: same shape as the main submit endpoint's editable subset.
 * Conservative — we silently drop fields the schema doesn't expect
 * (Zod's default behavior) rather than reject the whole payload, so a
 * future schema addition doesn't break old correction-form pages
 * still in users' inboxes.
 */

import { systemActor, updateWithFieldHistory } from "@takemetothefair/db-schema/field-history";
import { NextRequest, NextResponse } from "next/server";
import { getCloudflareDb } from "@/lib/cloudflare";
import { events } from "@/lib/db/schema";
import { consumeCorrectionToken, lookupCorrectionToken } from "@/lib/correction-tokens";
import { normalizeEventDate } from "@/lib/event-dates";
import {
  diffListing,
  isPublicListing,
  listingProblem,
  loadListing,
  stageListingEdit,
} from "@/lib/listing-edits";
import { listingEditSchema } from "@/lib/validations";

// The correction form's editable subset. It has no venue or hours fields.
const correctionSchema = listingEditSchema.omit({ venueId: true, eventDays: true, note: true });

interface RouteContext {
  params: Promise<{ token: string }>;
}

export async function POST(request: NextRequest, context: RouteContext) {
  const { token } = await context.params;

  const db = getCloudflareDb();

  // Look up first (cheap read) so we can distinguish "expired/used"
  // from "doesn't exist" and return a specific error code. The atomic
  // consume happens after we've validated the payload, to avoid burning
  // the token on a malformed POST.
  const lookup = await lookupCorrectionToken(db, token);
  if (lookup.status === "not-found") {
    return NextResponse.json({ error: "Token not found" }, { status: 404 });
  }
  if (lookup.status === "used") {
    return NextResponse.json(
      { error: "This correction link has already been used" },
      { status: 410 }
    );
  }
  if (lookup.status === "expired") {
    return NextResponse.json({ error: "This correction link has expired" }, { status: 410 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = correctionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Validation failed" },
      { status: 400 }
    );
  }

  const listing = await loadListing(db, lookup.eventId);
  if (!listing) {
    return NextResponse.json({ error: "This event is no longer in our system" }, { status: 410 });
  }
  const changes = diffListing(listing.fields, parsed.data);
  const problem = listingProblem(listing.fields, changes);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  // Atomically mark used. If false, someone else beat us — return 409
  // and DON'T write any event changes (avoid the half-applied case
  // where both POSTs partially edit the event).
  const claimed = await consumeCorrectionToken(db, token);
  if (!claimed) {
    return NextResponse.json(
      { error: "This correction link was just used in another tab" },
      { status: 409 }
    );
  }

  const fields = Object.keys(changes);
  if (fields.length === 0) {
    // Empty submission. Token's already consumed — that's intentional
    // (the user explicitly chose to submit with no changes). Return
    // success so the form's success state renders.
    return NextResponse.json({ success: true, fieldsUpdated: 0 });
  }

  // OPE-1560 — a public listing changes only after review, whichever door the
  // edit came through. An event still awaiting review is corrected in place:
  // the reviewer sees the corrected values.
  if (isPublicListing(listing.status)) {
    const staged = await stageListingEdit(db, {
      eventId: listing.id,
      current: listing.fields,
      input: parsed.data,
      source: "correction_link",
      userId: null,
    });
    if (!staged.ok) return NextResponse.json({ error: staged.error }, { status: 400 });
    return NextResponse.json({ success: true, staged: true, fieldsUpdated: 0 });
  }

  // Day rows are left alone here; the reviewer sets hours when approving.
  const { eventDays: _days, startDate, endDate, ...rest } = changes;
  const updateSet = {
    ...rest,
    ...(startDate ? { startDate: normalizeEventDate(startDate) } : {}),
    ...(endDate ? { endDate: normalizeEventDate(endDate) } : {}),
    updatedAt: new Date(),
  };
  // OPE-1653 — a submitter's correction overwrites up to seven public fields
  // through a link with no session; the history row is the only record of them.
  await updateWithFieldHistory(db, {
    table: events,
    entityType: "event",
    entityId: lookup.eventId,
    patch: updateSet as Record<string, unknown>,
    actor: systemActor("correction-token"),
    source: "api:POST /api/submit-event/[token]",
  });

  return NextResponse.json({
    success: true,
    fieldsUpdated: Object.keys(updateSet).length - 1, // minus updatedAt
  });
}
