/**
 * OPE-1792 — "does this user already own this listing?"
 *
 * One question, asked in three places that used to not ask it:
 *   - `/api/claim/evidence` must not file a new PENDING claim for an owner;
 *   - `/claim/verify/[type]/[slug]` must not show an owner the evidence form;
 *   - `rejectClaim` must not email an owner a "your claim was rejected" notice
 *     about a duplicate of a claim that already succeeded.
 *
 * Specimen (prod, 2026-12-14): CAMalot Woodcraft. The owner's EMAIL_MATCH claim
 * auto-approved at 12:35:08Z when they clicked the verification link; at
 * 12:35:15Z the still-open `/claim/verify/vendor/…?method=email` tab — which
 * renders the evidence form under "Almost there — verify your email" — posted
 * "Owner". The evidence route looked only for a PENDING row, found none (it had
 * just become APPROVED), and inserted a fresh PENDING EVIDENCE claim. Rejecting
 * that duplicate then emailed the owner a rejection notice.
 *
 * Ownership is EITHER signal, because they are written by different paths and
 * either alone is proof:
 *   1. the entity row says so — `user_id = userId AND claimed = 1`;
 *   2. an APPROVED `entity_claims` row for this user + entity exists.
 */
import { and, eq } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { vendors, promoters, performers, entityClaims } from "@/lib/db/schema";

export type OwnableEntityType = "VENDOR" | "PROMOTER" | "PERFORMER";

export async function userAlreadyOwnsEntity(
  db: Database,
  entityType: OwnableEntityType,
  entityId: string,
  userId: string
): Promise<boolean> {
  let owner: { userId: string | null; claimed: boolean } | undefined;
  if (entityType === "VENDOR") {
    [owner] = await db
      .select({ userId: vendors.userId, claimed: vendors.claimed })
      .from(vendors)
      .where(eq(vendors.id, entityId))
      .limit(1);
  } else if (entityType === "PERFORMER") {
    [owner] = await db
      .select({ userId: performers.userId, claimed: performers.claimed })
      .from(performers)
      .where(eq(performers.id, entityId))
      .limit(1);
  } else if (entityType === "PROMOTER") {
    [owner] = await db
      .select({ userId: promoters.userId, claimed: promoters.claimed })
      .from(promoters)
      .where(eq(promoters.id, entityId))
      .limit(1);
  }
  if (owner && owner.claimed && owner.userId === userId) return true;

  const [approved] = await db
    .select({ id: entityClaims.id })
    .from(entityClaims)
    .where(
      and(
        eq(entityClaims.entityType, entityType),
        eq(entityClaims.entityId, entityId),
        eq(entityClaims.userId, userId),
        eq(entityClaims.status, "APPROVED")
      )
    )
    .limit(1);
  return Boolean(approved);
}
