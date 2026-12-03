/**
 * OPE-1560 — an organizer claims an event they submitted without an account.
 *
 * Such an event sits under the "Community Suggestions" placeholder. The claim is
 * a listing-edit proposal whose only change is `promoterId`, so it waits in the
 * same queue and an admin decides whether the submitter really runs the event.
 *
 * Who may ask: the signed-in promoter whose VERIFIED email is the one the event
 * was submitted with, or whose account submitted it.
 */
import { propagatePromoterToSeries } from "@takemetothefair/event-series";
import { updateWithFieldHistory } from "@takemetothefair/db-schema/field-history";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import * as schema from "@/lib/db/schema";
import { eventEditProposals, events, promoters, users } from "@/lib/db/schema";
import { COMMUNITY_PROMOTER_ID } from "@/lib/promoters/resolve-from-source";

type Db = DrizzleD1Database<typeof schema>;

export interface ClaimableEvent {
  id: string;
  name: string;
  startDate: Date | null;
  /** This user's claim is already waiting for review. */
  pending: boolean;
}

export async function listClaimableEvents(db: Db, userId: string): Promise<ClaimableEvent[]> {
  const [user] = await db
    .select({ email: users.email })
    .from(users)
    .where(and(eq(users.id, userId), isNotNull(users.emailVerified)))
    .limit(1);
  if (!user) return [];
  return db
    .select({
      id: events.id,
      name: events.name,
      startDate: events.startDate,
      // events.id is spelled out: Drizzle drops the table name in a one-table select,
      // and a bare "id" here would mean the proposal's own.
      pending: sql<number>`EXISTS (
        SELECT 1 FROM event_edit_proposals p
        WHERE p.event_id = events.id AND p.submitted_by = ${userId} AND p.decision = 'pending'
      )`.mapWith(Boolean),
    })
    .from(events)
    .where(
      and(
        eq(events.promoterId, COMMUNITY_PROMOTER_ID),
        isNull(events.mergedInto),
        inArray(events.status, ["PENDING", "TENTATIVE", "APPROVED"]),
        or(
          eq(events.submittedByUserId, userId),
          eq(sql`lower(trim(${events.suggesterEmail}))`, user.email.trim().toLowerCase())
        )
      )
    )
    .orderBy(desc(events.createdAt))
    .limit(50);
}

/** Stage the claim. False when this event is not theirs to claim. */
export async function stageEventClaim(db: Db, userId: string, eventId: string): Promise<boolean> {
  const event = (await listClaimableEvents(db, userId)).find((e) => e.id === eventId);
  const [promoter] = await db
    .select({ id: promoters.id })
    .from(promoters)
    .where(eq(promoters.userId, userId))
    .limit(1);
  if (!event || !promoter) return false;
  if (event.pending) return true;
  await db.insert(eventEditProposals).values({
    id: crypto.randomUUID(),
    eventId,
    source: "promoter_portal",
    submittedBy: userId,
    changes: JSON.stringify({ promoterId: promoter.id }),
    createdAt: new Date(),
  });
  return true;
}

/** Apply an approved claim. Returns why it cannot be applied, or null. */
export async function applyEventClaim(
  db: Db,
  args: { eventId: string; promoterId: string; actorUserId: string }
): Promise<string | null> {
  const [event] = await db
    .select({
      promoterId: events.promoterId,
      seriesId: events.seriesId,
      startDate: events.startDate,
    })
    .from(events)
    .where(eq(events.id, args.eventId))
    .limit(1);
  if (event?.promoterId === args.promoterId) return null; // an earlier attempt got this far
  if (event?.promoterId !== COMMUNITY_PROMOTER_ID)
    return "This event already has an organizer. Reject this claim, or reassign it by hand.";
  const [promoter] = await db
    .select({ id: promoters.id })
    .from(promoters)
    .where(eq(promoters.id, args.promoterId))
    .limit(1);
  if (!promoter) return "The organizer who made this claim no longer exists.";

  await updateWithFieldHistory(db, {
    table: events,
    entityType: "event",
    entityId: args.eventId,
    patch: { promoterId: args.promoterId, updatedAt: new Date() },
    actor: args.actorUserId,
    source: "api:POST /api/admin/listing-edits/[id]",
  });
  // OPE-1649 — the series landing and the next edition read the series' promoter.
  if (event.seriesId)
    await propagatePromoterToSeries(db, {
      eventId: args.eventId,
      seriesId: event.seriesId,
      eventStartDate: event.startDate,
      oldPromoterId: COMMUNITY_PROMOTER_ID,
      newPromoterId: args.promoterId,
    });
  return null;
}
