/**
 * OPE-451 scope 3 — `merge_vendor`.
 *
 * Vendors were the ONLY major entity without a merge tool: `merge_events`,
 * `merge_venue`, `merge_promoter` and `merge_performer` all existed. They are
 * also the entity most exposed to bulk duplicate creation, because roster
 * backfills mint them 60 at a time through `create_or_link_vendor`. So an
 * agent that noticed it had just created a duplicate had no way to fix it —
 * and correctly refused to `delete_vendor` a live row that might carry links.
 * Duplicates accumulated with no path out short of a hand-written D1 write.
 *
 * Mirrors merge_venue's reassign-then-tombstone shape, with three differences
 * that are specific to vendors:
 *
 * 1. **`event_vendors` has TWO unique indexes** — `idx_eventvendors_series_unique`
 *    and `idx_eventvendors_perday_unique`. A blind
 *    `UPDATE event_vendors SET vendor_id = keeper` therefore FAILS the moment
 *    both vendors are linked to the same event, which is the common case: a
 *    duplicate is usually created while linking the very event the keeper is
 *    already on. (The reported pair, `dc755ad9`, was linked to `defe4089`
 *    alongside its keeper.) `merge_venue` never hits this because `events` has
 *    no such constraint. Colliding links are DROPPED, not transferred, and
 *    counted separately in the result so the operator sees it happened.
 *
 * 2. **Vendors carry four self-referential pointers** — `redirect_to_vendor_id`,
 *    `brand_parent_vendor_id`, `operator_parent_vendor_id`, `alias_of_vendor_id`.
 *    OTHER vendor rows may point at the duplicate through any of them; left
 *    alone they would aim at a tombstone. All four are repointed at the keeper.
 *
 * 3. **The tombstone sets `redirect_to_vendor_id = keeper`.** Vendors already
 *    have a redirect-chain resolver (`resolveRedirectChain` in
 *    @takemetothefair/vendor-linking), so a later `create_or_link_vendor` that
 *    matches the dead row automatically lands on the keeper. That is the
 *    vendor equivalent of `events.merged_into`, and it is why this merge also
 *    protects future writes rather than only past ones.
 *
 * The 301 comes from `vendor_slug_history`, walked in
 * src/app/vendors/[slug]/page.tsx (NOT middleware, unlike events/venues).
 *
 * `preview: true` (the DEFAULT) performs every read and NO write, returning the
 * transfer counts and warnings. Defaulting to preview is deliberate: this is a
 * destructive write on live public rows, and the ticket that requested the tool
 * also requires operator sign-off before any real merge.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  vendors,
  eventVendors,
  vendorPhotos,
  vendorSlugHistory,
  vendorSelfReportedEvents,
  vendorClaimEvidence,
  vendorEnrichmentCandidates,
  vendorOutreachAttempts,
  entityClaims,
  contentLinks,
  userFavorites,
  adminActions,
  vendorProgramMemberships,
  planProgramMembershipTransfer,
} from "../schema.js";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";
import { jsonContent, unsafeSlug } from "../helpers.js";
import { logAuditWriteFailure } from "../audit/log-audit-failure.js";
import { logError } from "../logger.js";

/**
 * D1 caps a statement at 100 bound parameters (OPE-241), so every `inArray`
 * here is chunked. Not theoretical for this tool: a busy vendor can carry more
 * than 100 event links, and the merge would fail at exactly the moment it is
 * most needed. CI's bound-param guard caught this before it shipped.
 */
const BIND_CHUNK = 90;
function chunk<T>(items: T[], size = BIND_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Rows on the duplicate that would collide with the keeper's existing links. */
async function planEventVendorTransfer(db: Db, keeperId: string, duplicateId: string) {
  const dupLinks = await db
    .select({
      id: eventVendors.id,
      eventId: eventVendors.eventId,
      eventDayId: eventVendors.eventDayId,
    })
    .from(eventVendors)
    .where(eq(eventVendors.vendorId, duplicateId));

  const keeperLinks = await db
    .select({ eventId: eventVendors.eventId, eventDayId: eventVendors.eventDayId })
    .from(eventVendors)
    .where(eq(eventVendors.vendorId, keeperId));

  // The unique indexes are on (event_id, vendor_id) for series-wide rows and
  // (event_id, vendor_id, event_day_id) for per-day rows, so the collision key
  // must include the day.
  const keeperKeys = new Set(keeperLinks.map((l) => `${l.eventId}::${l.eventDayId ?? ""}`));

  const transferable: string[] = [];
  const colliding: string[] = [];
  for (const link of dupLinks) {
    const key = `${link.eventId}::${link.eventDayId ?? ""}`;
    if (keeperKeys.has(key)) colliding.push(link.id);
    else {
      transferable.push(link.id);
      // A duplicate linked to the SAME event twice would otherwise collide with
      // itself mid-transfer.
      keeperKeys.add(key);
    }
  }
  return { transferable, colliding, dupLinkCount: dupLinks.length };
}

/** Who closes a duplicate's pending candidate the keeper already covers. */
export const VENDOR_MERGE_REVIEWER = "system:vendor-merge";

/**
 * OPE-1723 — the duplicate's enrichment candidates, split by what a repoint
 * would do to them.
 *
 * `idx_vec_pending_field` (drizzle/0316:64) is UNIQUE (vendor_id, proposed_field)
 * WHERE decision = 'pending'. The key is the FIELD, not the value: two pending
 * `social_links` rows collide whether or not they propose the same link. So a
 * blind `SET vendor_id = keeper` threw the moment both rows held a pending
 * proposal for one field, which is exactly what the nightly enrichment cron
 * produces for two rows scraped from the same website (the Smokin Tin Roof
 * merge, 2026-11-29).
 *
 * Same rule as merge_promoter (OPE-1120): the keeper's own pending proposal
 * wins, and the duplicate's is closed as `rejected` by VENDOR_MERGE_REVIEWER.
 * Decided rows are history; the index ignores them, so they always repoint.
 */
async function planEnrichmentCandidates(db: Db, keeperId: string, duplicateId: string) {
  const [dupRows, keeperPendingRows] = await Promise.all([
    db
      .select({
        id: vendorEnrichmentCandidates.id,
        field: vendorEnrichmentCandidates.proposedField,
        decision: vendorEnrichmentCandidates.decision,
      })
      .from(vendorEnrichmentCandidates)
      .where(eq(vendorEnrichmentCandidates.vendorId, duplicateId)),
    db
      .select({ field: vendorEnrichmentCandidates.proposedField })
      .from(vendorEnrichmentCandidates)
      .where(
        and(
          eq(vendorEnrichmentCandidates.vendorId, keeperId),
          eq(vendorEnrichmentCandidates.decision, "pending")
        )
      ),
  ]);
  const keeperPending = new Set(keeperPendingRows.map((r) => r.field));
  const repoint: number[] = [];
  const supersede: number[] = [];
  const supersededFields = new Set<string>();
  for (const c of dupRows) {
    if (c.decision !== "pending") {
      repoint.push(c.id);
    } else if (keeperPending.has(c.field)) {
      supersede.push(c.id);
      supersededFields.add(c.field);
    } else {
      repoint.push(c.id);
      // The index makes a second pending row for this field impossible on the
      // duplicate too, but record it so the plan never relies on that.
      keeperPending.add(c.field);
    }
  }
  return { repoint, supersede, supersededFields: [...supersededFields], total: dupRows.length };
}

/**
 * OPE-1723 scope 4 — `vendor_self_reported_events` is UNIQUE (vendor_id,
 * event_id) (drizzle/0170). A duplicate that self-reported an event the keeper
 * also reported would collide; the keeper's report is kept and the duplicate's
 * dropped (it says the same thing about the same event).
 */
async function planSelfReported(db: Db, keeperId: string, duplicateId: string) {
  const [dupRows, keeperRows] = await Promise.all([
    db
      .select({ id: vendorSelfReportedEvents.id, eventId: vendorSelfReportedEvents.eventId })
      .from(vendorSelfReportedEvents)
      .where(eq(vendorSelfReportedEvents.vendorId, duplicateId)),
    db
      .select({ eventId: vendorSelfReportedEvents.eventId })
      .from(vendorSelfReportedEvents)
      .where(eq(vendorSelfReportedEvents.vendorId, keeperId)),
  ]);
  const keeperEvents = new Set(keeperRows.map((r) => r.eventId));
  const repoint: string[] = [];
  const drop: string[] = [];
  for (const r of dupRows) (keeperEvents.has(r.eventId) ? drop : repoint).push(r.id);
  return { repoint, drop, total: dupRows.length };
}

/**
 * OPE-1723 scope 4 — `vendor_claim_evidence` is UNIQUE (vendor_id)
 * (drizzle/0322): one evidence row per vendor. When BOTH rows carry one, the
 * repoint can never succeed, so the duplicate's row stays on the tombstone
 * (soft-deleted, so its ON DELETE CASCADE never fires) and is reported. It is a
 * claim audit record, so it is kept rather than deleted.
 */
async function planClaimEvidence(db: Db, keeperId: string, duplicateId: string) {
  const [dupRows, keeperRows] = await Promise.all([
    db
      .select({ id: vendorClaimEvidence.id })
      .from(vendorClaimEvidence)
      .where(eq(vendorClaimEvidence.vendorId, duplicateId)),
    db
      .select({ id: vendorClaimEvidence.id })
      .from(vendorClaimEvidence)
      .where(eq(vendorClaimEvidence.vendorId, keeperId)),
  ]);
  const keeperHas = keeperRows.length > 0;
  return {
    repoint: keeperHas ? [] : dupRows.map((r) => r.id),
    leftOnDuplicate: keeperHas ? dupRows.map((r) => r.id) : [],
    total: dupRows.length,
  };
}

/** OPE-1746 — program memberships, UNIQUE (vendor_id, program). */
async function planProgramMemberships(db: Db, keeperId: string, duplicateId: string) {
  const [dupRows, keeperRows] = await Promise.all([
    db
      .select()
      .from(vendorProgramMemberships)
      .where(eq(vendorProgramMemberships.vendorId, duplicateId)),
    db
      .select()
      .from(vendorProgramMemberships)
      .where(eq(vendorProgramMemberships.vendorId, keeperId)),
  ]);
  return planProgramMembershipTransfer(dupRows, keeperRows);
}

/** Favourites a user holds on BOTH rows would double up on the keeper. */
async function planFavourites(db: Db, keeperId: string, duplicateId: string) {
  const [dupRows, keeperRows] = await Promise.all([
    db
      .select({ id: userFavorites.id, userId: userFavorites.userId })
      .from(userFavorites)
      .where(
        and(
          eq(userFavorites.favoritableType, "VENDOR"),
          eq(userFavorites.favoritableId, duplicateId)
        )
      ),
    db
      .select({ userId: userFavorites.userId })
      .from(userFavorites)
      .where(
        and(eq(userFavorites.favoritableType, "VENDOR"), eq(userFavorites.favoritableId, keeperId))
      ),
  ]);
  const already = new Set(keeperRows.map((f) => f.userId));
  return {
    move: dupRows.filter((f) => !already.has(f.userId)).map((f) => f.id),
    drop: dupRows.filter((f) => already.has(f.userId)).map((f) => f.id),
    total: dupRows.length,
  };
}

/**
 * OPE-451 — warn when the keeper choice is backwards for SEO.
 *
 * Found live: Little Cat Metals was filed as keeper `123f2fd1` (slug
 * `little-cat-metals-1`) while the DUPLICATE held the clean `little-cat-metals`.
 * Every transfer count was zero-risk and the preview was completely silent, so
 * the merge would have redirected the good URL onto the suffixed one —
 * permanently, with nothing in the output to suggest anything was wrong.
 *
 * Same lesson as the OPE-473 series consolidation: the canonical slug decides
 * the keeper; "which row is older" and "which has more links" do not.
 * Returns null when the direction is fine.
 */
export function slugDirectionWarning(keeperSlug: string, dupSlug: string): string | null {
  const suffixed = /-\d+$/;
  if (!suffixed.test(keeperSlug) || suffixed.test(dupSlug)) return null;
  return (
    `SLUG DIRECTION: the keeper's slug is '${keeperSlug}' (numeric suffix) while the duplicate ` +
    `holds the cleaner '${dupSlug}'. Merging this way redirects the better URL onto the worse ` +
    `one, permanently. Consider swapping keeper and duplicate, or renaming the keeper's slug first.`
  );
}

export function registerMergeVendorTool(server: McpServer, db: Db, auth: AuthContext) {
  server.tool(
    "merge_vendor",
    "Merge two vendor rows. Transfers event links, photos, claims, content links, favourites, program memberships and enrichment/outreach history from the duplicate to the keeper; repoints other vendors' brand/operator/alias/redirect pointers; writes a vendor_slug_history row so the old /vendors/<slug> 301-redirects; then tombstones the duplicate (soft-deleted, slug renamed, redirect_to_vendor_id → keeper). Rows that would collide with a unique key on the keeper are resolved, not failed, and reported under `collisions` + `warnings`: event links and self-reported events the keeper already has are DROPPED; the duplicate's pending enrichment candidates for a field the keeper already has pending are closed as rejected (system:vendor-merge); a second claim-evidence row stays on the tombstone; when both vendors hold a membership in the same program, the keeper's is kept unless only the duplicate's is active, and the loser is dropped and recorded in the audit payload. The commit is ONE atomic batch: if any write fails, nothing is written. Defaults to preview: true — pass preview: false to actually write. Refuses self-merge and an already-merged duplicate. Admin only.",
    {
      keeper_vendor_id: z.string().min(1).describe("The vendor row to keep."),
      duplicate_vendor_id: z
        .string()
        .min(1)
        .describe("The vendor row to retire. Soft-deleted and pointed at the keeper."),
      preview: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "DEFAULTS TRUE. Reads everything and writes nothing, returning the transfer counts and warnings. Pass false to commit — this is a destructive write on live public rows."
        ),
    },
    async (params) => {
      if (auth.role !== "ADMIN") {
        return {
          content: [{ type: "text" as const, text: "Forbidden — admin only." }],
          isError: true,
        };
      }
      const { keeper_vendor_id: keeperId, duplicate_vendor_id: duplicateId } = params;
      const preview = params.preview ?? true;

      if (keeperId === duplicateId) {
        return {
          content: [
            { type: "text" as const, text: "Refused: keeper and duplicate are the same vendor." },
          ],
          isError: true,
        };
      }

      const [keeperRows, dupRows] = await Promise.all([
        db.select().from(vendors).where(eq(vendors.id, keeperId)).limit(1),
        db.select().from(vendors).where(eq(vendors.id, duplicateId)).limit(1),
      ]);
      if (keeperRows.length === 0) {
        return {
          content: [{ type: "text" as const, text: `Keeper vendor not found: ${keeperId}` }],
          isError: true,
        };
      }
      if (dupRows.length === 0) {
        return {
          content: [{ type: "text" as const, text: `Duplicate vendor not found: ${duplicateId}` }],
          isError: true,
        };
      }
      const keeper = keeperRows[0];
      const dup = dupRows[0];

      if (dup.redirectToVendorId || dup.deletedAt) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Refused: duplicate vendor ${duplicateId} is already merged or deleted (redirect_to_vendor_id=${dup.redirectToVendorId ?? "null"}, deleted_at=${dup.deletedAt ? "set" : "null"}).`,
            },
          ],
          isError: true,
        };
      }
      // Merging INTO a tombstone would leave the keeper unreachable.
      if (keeper.redirectToVendorId || keeper.deletedAt) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Refused: keeper vendor ${keeperId} is itself merged or deleted. Merge into the canonical row instead.`,
            },
          ],
          isError: true,
        };
      }

      const plan = await planEventVendorTransfer(db, keeperId, duplicateId);

      const countOf = async (
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        table: any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        where: any
      ): Promise<number> => {
        const rows = await db
          .select({ n: sql<number>`count(*)` })
          .from(table)
          .where(where);
        return Number(rows[0]?.n ?? 0);
      };

      const [enrichPlan, selfPlan, evidencePlan, favPlan, programPlan] = await Promise.all([
        planEnrichmentCandidates(db, keeperId, duplicateId),
        planSelfReported(db, keeperId, duplicateId),
        planClaimEvidence(db, keeperId, duplicateId),
        planFavourites(db, keeperId, duplicateId),
        planProgramMemberships(db, keeperId, duplicateId),
      ]);

      // Tables with no unique key a repoint can hit (scope 4, checked against
      // every CREATE UNIQUE INDEX in drizzle/): vendor_photos,
      // vendor_outreach_attempts and entity_claims have none, and content_links'
      // idx_content_links_unique is on target_SLUG, which this repoint leaves alone.
      const [photos, outreach, claims, links] = await Promise.all([
        countOf(vendorPhotos, eq(vendorPhotos.vendorId, duplicateId)),
        countOf(vendorOutreachAttempts, eq(vendorOutreachAttempts.vendorId, duplicateId)),
        countOf(
          entityClaims,
          and(eq(entityClaims.entityType, "VENDOR"), eq(entityClaims.entityId, duplicateId))
        ),
        countOf(
          contentLinks,
          and(eq(contentLinks.targetType, "VENDOR"), eq(contentLinks.targetId, duplicateId))
        ),
      ]);

      // Other vendor rows pointing AT the duplicate.
      const childRefs = await db
        .select({ id: vendors.id })
        .from(vendors)
        .where(
          sql`(${vendors.brandParentVendorId} = ${duplicateId}
             OR ${vendors.operatorParentVendorId} = ${duplicateId}
             OR ${vendors.aliasOfVendorId} = ${duplicateId}
             OR ${vendors.redirectToVendorId} = ${duplicateId})`
        );

      const warnings: string[] = [];
      if (plan.colliding.length > 0) {
        warnings.push(
          `${plan.colliding.length} event link(s) will be DROPPED, not transferred: the keeper is already linked to those events. event_vendors is uniquely indexed on (event_id, vendor_id).`
        );
      }
      // OPE-1723 scope 3 — every collision the commit resolves is named here, so
      // the preview can no longer say "enrichment_candidates: 2" with no warning
      // and then the commit throw on the unique index.
      if (enrichPlan.supersede.length > 0) {
        warnings.push(
          `${enrichPlan.supersede.length} pending enrichment candidate(s) on the duplicate will be closed as 'rejected' (by ${VENDOR_MERGE_REVIEWER}), not left pending: the keeper already has a pending proposal for ${enrichPlan.supersededFields.join(", ")}. vendor_enrichment_candidates allows one pending row per (vendor_id, proposed_field).`
        );
      }
      if (selfPlan.drop.length > 0) {
        warnings.push(
          `${selfPlan.drop.length} self-reported event(s) on the duplicate will be DROPPED: the keeper already self-reported those events. vendor_self_reported_events is unique on (vendor_id, event_id).`
        );
      }
      if (evidencePlan.leftOnDuplicate.length > 0) {
        warnings.push(
          `Both vendors carry a claim-evidence row; vendor_claim_evidence allows one per vendor, so the duplicate's stays on the tombstone (not deleted) and the keeper's is unchanged.`
        );
      }
      if (programPlan.dropped.length > 0) {
        warnings.push(
          `${programPlan.dropped.length} program membership(s) will be DROPPED: both vendors are in ${programPlan.dropped.map((r) => r.program).join(", ")}. The keeper's row is kept unless only the duplicate's is active; the dropped row is recorded whole in the audit payload.`
        );
      }
      if (favPlan.drop.length > 0) {
        warnings.push(
          `${favPlan.drop.length} favourite(s) will be dropped: those users already favourite the keeper.`
        );
      }
      if (dup.claimed) {
        warnings.push(
          `The duplicate is CLAIMED (claimed_by=${dup.claimedBy ?? "unknown"}). A real person owns this row — confirm with them before merging.`
        );
      }
      if (dup.verifiedPro) {
        warnings.push("The duplicate is verified-pro; the keeper does not inherit that flag.");
      }
      if (childRefs.length > 0) {
        warnings.push(
          `${childRefs.length} other vendor row(s) point at the duplicate via brand/operator/alias/redirect and will be repointed at the keeper.`
        );
      }
      const slugWarning = slugDirectionWarning(keeper.slug, dup.slug);
      if (slugWarning) warnings.push(slugWarning);

      const summary = {
        keeper: { id: keeper.id, name: keeper.businessName, slug: keeper.slug },
        duplicate: { id: dup.id, name: dup.businessName, slug: dup.slug },
        transfers: {
          event_links_transferred: plan.transferable.length,
          event_links_dropped_as_duplicate: plan.colliding.length,
          photos,
          self_reported_events: selfPlan.total,
          claim_evidence: evidencePlan.total,
          enrichment_candidates: enrichPlan.total,
          outreach_attempts: outreach,
          entity_claims: claims,
          content_links: links,
          favourites: favPlan.total,
          vendor_pointers_repointed: childRefs.length,
          program_memberships_moved: programPlan.move.length,
        },
        // OPE-1723 — per table, the rows a plain repoint would have collided on
        // and what the commit does with them instead. All zero = a clean repoint.
        collisions: {
          enrichment_candidates_superseded: enrichPlan.supersede.length,
          enrichment_candidate_fields_superseded: enrichPlan.supersededFields,
          self_reported_events_dropped_as_duplicate: selfPlan.drop.length,
          claim_evidence_left_on_duplicate: evidencePlan.leftOnDuplicate.length,
          favourites_dropped_as_duplicate: favPlan.drop.length,
          program_memberships_dropped: programPlan.dropped.length,
        },
        warnings,
      };

      if (preview) {
        return {
          content: [
            jsonContent({
              ...summary,
              preview: true,
              merged: false,
              note: "Nothing was written. Re-run with preview: false to commit.",
            }),
          ],
        };
      }

      // ── Writes — ONE atomic D1 batch (OPE-1723) ─────────────────────
      // These used to commit one statement at a time, "ordered so a failure
      // part-way leaves the duplicate still reachable". That ordering was the
      // bug, not the safety: on 2026-11-29 the event-link transfer committed,
      // the enrichment repoint then threw on idx_vec_pending_field, and the
      // duplicate was left live, event-less and un-redirected. D1's batch() is
      // a transaction: if any statement fails, every statement rolls back, so a
      // failure now leaves BOTH rows exactly as they were.
      //
      // Every statement is a Drizzle query builder (never `db.run(sql)`, which
      // is eager on the sync test driver and would run outside the batch). The
      // plan above decided every row's fate, so nothing here reads.
      const now = new Date();
      const tombstoneSlug = unsafeSlug(`${dup.slug}-merged-${dup.id.slice(0, 8)}`);
      const stmts: unknown[] = [];

      for (const ids of chunk(plan.transferable)) {
        stmts.push(
          db.update(eventVendors).set({ vendorId: keeperId }).where(inArray(eventVendors.id, ids))
        );
      }
      for (const ids of chunk(plan.colliding)) {
        stmts.push(db.delete(eventVendors).where(inArray(eventVendors.id, ids)));
      }

      stmts.push(
        db
          .update(vendorPhotos)
          .set({ vendorId: keeperId })
          .where(eq(vendorPhotos.vendorId, duplicateId)),
        db
          .update(vendorOutreachAttempts)
          .set({ vendorId: keeperId })
          .where(eq(vendorOutreachAttempts.vendorId, duplicateId)),
        db
          .update(entityClaims)
          .set({ entityId: keeperId })
          .where(
            and(eq(entityClaims.entityType, "VENDOR"), eq(entityClaims.entityId, duplicateId))
          ),
        db
          .update(contentLinks)
          .set({ targetId: keeperId })
          .where(and(eq(contentLinks.targetType, "VENDOR"), eq(contentLinks.targetId, duplicateId)))
      );

      // Enrichment: close the superseded pending rows FIRST (they stay on the
      // duplicate's id until then, so the index never sees two pending rows for
      // one field on the keeper), then repoint everything as history.
      for (const ids of chunk(enrichPlan.supersede)) {
        stmts.push(
          db
            .update(vendorEnrichmentCandidates)
            .set({ decision: "rejected", reviewedAt: now, reviewedBy: VENDOR_MERGE_REVIEWER })
            .where(inArray(vendorEnrichmentCandidates.id, ids))
        );
      }
      for (const ids of chunk([...enrichPlan.repoint, ...enrichPlan.supersede])) {
        stmts.push(
          db
            .update(vendorEnrichmentCandidates)
            .set({ vendorId: keeperId })
            .where(inArray(vendorEnrichmentCandidates.id, ids))
        );
      }

      for (const ids of chunk(selfPlan.drop)) {
        stmts.push(
          db.delete(vendorSelfReportedEvents).where(inArray(vendorSelfReportedEvents.id, ids))
        );
      }
      for (const ids of chunk(selfPlan.repoint)) {
        stmts.push(
          db
            .update(vendorSelfReportedEvents)
            .set({ vendorId: keeperId })
            .where(inArray(vendorSelfReportedEvents.id, ids))
        );
      }
      for (const ids of chunk(evidencePlan.repoint)) {
        stmts.push(
          db
            .update(vendorClaimEvidence)
            .set({ vendorId: keeperId })
            .where(inArray(vendorClaimEvidence.id, ids))
        );
      }

      for (const ids of chunk(favPlan.move)) {
        stmts.push(
          db
            .update(userFavorites)
            .set({ favoritableId: keeperId })
            .where(inArray(userFavorites.id, ids))
        );
      }
      for (const ids of chunk(favPlan.drop)) {
        stmts.push(db.delete(userFavorites).where(inArray(userFavorites.id, ids)));
      }

      // OPE-1746 — memberships. Drop the losing rows FIRST so the move never
      // meets the (vendor_id, program) unique index with two rows.
      for (const ids of chunk(programPlan.dropIds)) {
        stmts.push(
          db.delete(vendorProgramMemberships).where(inArray(vendorProgramMemberships.id, ids))
        );
      }
      for (const ids of chunk(programPlan.move)) {
        stmts.push(
          db
            .update(vendorProgramMemberships)
            .set({ vendorId: keeperId, updatedAt: now })
            .where(inArray(vendorProgramMemberships.id, ids))
        );
      }

      // Repoint other vendors' pointers off the tombstone. Each `eq` selects
      // exactly the rows pointing at the duplicate through that column, so no
      // (unbounded) id list is needed.
      if (childRefs.length > 0) {
        stmts.push(
          db
            .update(vendors)
            .set({ brandParentVendorId: keeperId })
            .where(eq(vendors.brandParentVendorId, duplicateId)),
          db
            .update(vendors)
            .set({ operatorParentVendorId: keeperId })
            .where(eq(vendors.operatorParentVendorId, duplicateId)),
          db
            .update(vendors)
            .set({ aliasOfVendorId: keeperId })
            .where(eq(vendors.aliasOfVendorId, duplicateId)),
          db
            .update(vendors)
            .set({ redirectToVendorId: keeperId })
            .where(eq(vendors.redirectToVendorId, duplicateId))
        );
      }

      // Slug history points at the KEEPER's id so a future hard-delete of the
      // tombstone cannot cascade it away. In the same batch as the tombstone,
      // so the duplicate can never be renamed without its redirect (OPE-1373).
      stmts.push(
        db.insert(vendorSlugHistory).values({
          vendorId: keeperId,
          oldSlug: dup.slug,
          newSlug: keeper.slug,
          changedAt: now,
          changedBy: auth.userId ?? null,
        }),
        db
          .update(vendors)
          .set({
            slug: tombstoneSlug,
            redirectToVendorId: keeperId,
            deletedAt: now,
            updatedAt: now,
          })
          .where(eq(vendors.id, duplicateId))
      );

      try {
        await db.batch(stmts as unknown as Parameters<typeof db.batch>[0]);
      } catch (mergeErr) {
        await logError(db, {
          message: "merge_vendor: batch failed; rolled back, nothing was written",
          error: mergeErr,
          source: "mcp:merge_vendor",
          context: { keeperId, duplicateId, statements: stmts.length },
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Merge FAILED and was rolled back: nothing was written, both vendors are exactly as they were. ${mergeErr instanceof Error ? mergeErr.message : String(mergeErr)}`,
            },
          ],
          isError: true,
        };
      }

      try {
        await db.insert(adminActions).values({
          id: crypto.randomUUID(),
          action: "vendor.merge",
          targetType: "vendor",
          targetId: keeperId,
          actorUserId: auth.userId ?? null,
          payloadJson: JSON.stringify({
            keeper_id: keeperId,
            duplicate_id: duplicateId,
            duplicate_original_slug: dup.slug,
            duplicate_tombstone_slug: tombstoneSlug,
            ...summary.transfers,
            collisions: summary.collisions,
            program_memberships_dropped_rows: programPlan.dropped,
            warnings,
          }),
          createdAt: new Date(),
        });
      } catch (error) {
        // Audit failure must not fail the merge.
        await logAuditWriteFailure(db, {
          source: "mcp:tool:merge_vendor",
          action: "vendor.merge",
          targetType: "vendor",
          targetId: keeperId,
          error,
        });
      }

      return {
        content: [
          jsonContent({
            ...summary,
            preview: false,
            merged: true,
            duplicate_tombstone_slug: tombstoneSlug,
            redirect: `/vendors/${dup.slug} → /vendors/${keeper.slug}`,
          }),
        ],
      };
    }
  );
}

/** Exported for tests — the collision planner is the part with real logic. */
export { planEventVendorTransfer };
