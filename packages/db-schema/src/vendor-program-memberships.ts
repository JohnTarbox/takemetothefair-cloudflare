/**
 * OPE-1742 — vendor program memberships (Maine Made first).
 *
 * Which vendors belong to a certification / maker program. A membership is
 * data with a citation, never a default (the OPE-1606 principle): every row
 * carries the `source_url` where we saw it, and `setVendorProgramMembership`
 * refuses a write without one.
 *
 * This module is the ONE writer and reader of `vendor_program_memberships`,
 * so the MCP tools, `search_vendors`' program filter and any later public
 * surface agree on what "a Maine Made vendor" means: an `active` row.
 *
 * Programs are an allowlist (`VENDOR_PROGRAMS`), so "maine_made",
 * "Maine Made" and "mainemade" cannot become three programs. Adding a program
 * is a one-line change here.
 */
import { and, asc, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import * as schema from "./index";
import { adminActions, vendorProgramMemberships, vendors } from "./index";

type Db = DrizzleD1Database<typeof schema>;

export const VENDOR_PROGRAMS = {
  maine_made: { name: "Maine Made", url: "https://www.mainemade.com/" },
} as const;
export type VendorProgram = keyof typeof VENDOR_PROGRAMS;
export const VENDOR_PROGRAM_KEYS = Object.keys(VENDOR_PROGRAMS) as [
  VendorProgram,
  ...VendorProgram[],
];

export const VENDOR_PROGRAM_STATUSES = ["active", "lapsed", "unverified"] as const;
export type VendorProgramStatus = (typeof VENDOR_PROGRAM_STATUSES)[number];

export function isVendorProgram(value: string): value is VendorProgram {
  return Object.prototype.hasOwnProperty.call(VENDOR_PROGRAMS, value);
}

function isHttpUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    const u = new URL(value.trim());
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

export type VendorProgramMembershipWriteResult =
  | {
      ok: true;
      created: boolean;
      changed: boolean;
      membership: typeof vendorProgramMemberships.$inferSelect;
      previous: typeof vendorProgramMemberships.$inferSelect | null;
    }
  | {
      ok: false;
      error:
        | "unknown_program"
        | "source_url_required"
        | "invalid_member_url"
        | "vendor_not_found"
        | "vendor_deleted";
      detail: string;
    };

/**
 * Upsert one (vendor, program) membership. Audit-logged as
 * `vendor_program_membership.set`.
 *
 * - `sourceUrl` is required and must be an http(s) URL — the citation.
 * - `status` defaults to `active`. An `active` write stamps `verified_at` /
 *   `verified_by` (the moment someone confirmed it at the source); a `lapsed` or
 *   `unverified` write leaves the previous stamp in place, so the record keeps
 *   when it was last confirmed.
 * - Refuses a soft-deleted vendor (a merge tombstone 301s away; record the
 *   membership on its keeper).
 */
export async function setVendorProgramMembership(
  db: Db,
  input: {
    vendorId: string;
    program: string;
    sourceUrl: string | null | undefined;
    memberUrl?: string | null;
    status?: VendorProgramStatus;
    note?: string | null;
    /** `operator:<user id>` or `system:<writer>`. */
    actor: string;
    actorUserId?: string | null;
    now?: Date;
  }
): Promise<VendorProgramMembershipWriteResult> {
  const now = input.now ?? new Date();
  if (!isVendorProgram(input.program)) {
    return {
      ok: false,
      error: "unknown_program",
      detail: `Unknown program "${input.program}". Known: ${VENDOR_PROGRAM_KEYS.join(", ")}.`,
    };
  }
  if (!isHttpUrl(input.sourceUrl)) {
    return {
      ok: false,
      error: "source_url_required",
      detail: "source_url is required: the http(s) page where the membership was seen.",
    };
  }
  if (input.memberUrl != null && input.memberUrl !== "" && !isHttpUrl(input.memberUrl)) {
    return { ok: false, error: "invalid_member_url", detail: "member_url must be an http(s) URL." };
  }

  const [vendor] = await db
    .select({ id: vendors.id, deletedAt: vendors.deletedAt })
    .from(vendors)
    .where(eq(vendors.id, input.vendorId))
    .limit(1);
  if (!vendor) {
    return { ok: false, error: "vendor_not_found", detail: `Vendor not found: ${input.vendorId}` };
  }
  if (vendor.deletedAt != null) {
    return {
      ok: false,
      error: "vendor_deleted",
      detail: `Vendor ${input.vendorId} is soft-deleted (a merge tombstone?). Record the membership on the keeper.`,
    };
  }

  const [previous] = await db
    .select()
    .from(vendorProgramMemberships)
    .where(
      and(
        eq(vendorProgramMemberships.vendorId, input.vendorId),
        eq(vendorProgramMemberships.program, input.program)
      )
    )
    .limit(1);

  const status: VendorProgramStatus = input.status ?? "active";
  const sourceUrl = input.sourceUrl!.trim();
  const memberUrl =
    input.memberUrl === undefined ? (previous?.memberUrl ?? null) : input.memberUrl?.trim() || null;
  const note = input.note === undefined ? (previous?.note ?? null) : input.note || null;
  const verifiedAt = status === "active" ? now : (previous?.verifiedAt ?? null);
  const verifiedBy = status === "active" ? input.actor : (previous?.verifiedBy ?? null);

  const [row] = await db
    .insert(vendorProgramMemberships)
    .values({
      vendorId: input.vendorId,
      program: input.program,
      memberUrl,
      sourceUrl,
      status,
      verifiedAt,
      verifiedBy,
      note,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [vendorProgramMemberships.vendorId, vendorProgramMemberships.program],
      set: { memberUrl, sourceUrl, status, verifiedAt, verifiedBy, note, updatedAt: now },
    })
    .returning();

  const changed =
    !previous ||
    previous.status !== row.status ||
    previous.sourceUrl !== row.sourceUrl ||
    previous.memberUrl !== row.memberUrl ||
    previous.note !== row.note;

  await db.insert(adminActions).values({
    action: "vendor_program_membership.set",
    actorUserId: input.actorUserId ?? null,
    targetType: "vendor",
    targetId: input.vendorId,
    payloadJson: JSON.stringify({
      membership_id: row.id,
      program: input.program,
      actor: input.actor,
      previous: previous
        ? {
            status: previous.status,
            source_url: previous.sourceUrl,
            member_url: previous.memberUrl,
          }
        : null,
      applied: { status, source_url: sourceUrl, member_url: memberUrl },
    }),
    createdAt: now,
  });

  return { ok: true, created: !previous, changed, membership: row, previous: previous ?? null };
}

/**
 * Delete one (vendor, program) row — for a membership recorded in error.
 * A membership that ENDED should be set to `lapsed` instead, which keeps the
 * citation. Audit-logged as `vendor_program_membership.removed`, with the whole
 * row in the payload so the deletion is recoverable.
 */
export async function removeVendorProgramMembership(
  db: Db,
  input: {
    vendorId: string;
    program: string;
    reason: string;
    actor: string;
    actorUserId?: string | null;
    now?: Date;
  }
): Promise<{ ok: true; removed: boolean }> {
  const now = input.now ?? new Date();
  const deleted = await db
    .delete(vendorProgramMemberships)
    .where(
      and(
        eq(vendorProgramMemberships.vendorId, input.vendorId),
        eq(vendorProgramMemberships.program, input.program)
      )
    )
    .returning();
  if (deleted.length === 0) return { ok: true, removed: false };
  await db.insert(adminActions).values({
    action: "vendor_program_membership.removed",
    actorUserId: input.actorUserId ?? null,
    targetType: "vendor",
    targetId: input.vendorId,
    payloadJson: JSON.stringify({ actor: input.actor, reason: input.reason, row: deleted[0] }),
    createdAt: now,
  });
  return { ok: true, removed: true };
}

/** Memberships of one vendor, every status — for admin readers. */
export async function vendorProgramMembershipsFor(db: Db, vendorId: string) {
  return db
    .select()
    .from(vendorProgramMemberships)
    .where(eq(vendorProgramMemberships.vendorId, vendorId))
    .orderBy(asc(vendorProgramMemberships.program));
}

type MembershipRow = typeof vendorProgramMemberships.$inferSelect;

/**
 * OPE-1746 — what happens to a duplicate's program memberships when it is
 * merged (`merge_vendor`) or aliased (`set_vendor_alias`) into a keeper.
 *
 * Both tools soft-delete the duplicate, so the FK cascade never fires. Without
 * this, the membership stayed on the tombstone, where every reader hides it
 * (they all exclude deleted vendors).
 *
 * `vendor_program_memberships` is UNIQUE (vendor_id, program), so per program:
 * - keeper has no row → MOVE the duplicate's row to the keeper.
 * - both have one → keep the keeper's, UNLESS the duplicate's is `active` and
 *   the keeper's is not; then the duplicate's wins. The losing row is DROPPED
 *   (deleted), and returned whole in `dropped` so the caller can put it in the
 *   audit payload. Delete the dropped rows BEFORE moving, or the move collides
 *   with the unique index.
 */
export function planProgramMembershipTransfer(
  duplicateRows: ReadonlyArray<MembershipRow>,
  keeperRows: ReadonlyArray<MembershipRow>
): { move: string[]; dropIds: string[]; dropped: MembershipRow[] } {
  const keeperByProgram = new Map(keeperRows.map((r) => [r.program, r]));
  const move: string[] = [];
  const dropped: MembershipRow[] = [];
  for (const dup of duplicateRows) {
    const keeper = keeperByProgram.get(dup.program);
    if (!keeper) {
      move.push(dup.id);
    } else if (dup.status === "active" && keeper.status !== "active") {
      dropped.push(keeper);
      move.push(dup.id);
    } else {
      dropped.push(dup);
    }
  }
  return { move, dropIds: dropped.map((r) => r.id), dropped };
}

/**
 * OPE-1745 — one public "member of <program>" badge.
 * `href` is the vendor's own listing on the program's site when we have a valid
 * http(s) one, otherwise the program's home page.
 */
export type PublicProgramBadge = {
  program: VendorProgram;
  name: string;
  href: string;
};

/**
 * The public projection of a vendor's memberships: `active` rows of a KNOWN
 * program only. `lapsed` and `unverified` rows render nothing, and neither
 * does a program missing from the `VENDOR_PROGRAMS` allowlist. This is the
 * single place that rule lives, so the page cannot drift from it.
 */
export function publicProgramBadges(
  rows: ReadonlyArray<{ program: string; status: string; memberUrl: string | null }>
): PublicProgramBadge[] {
  const out: PublicProgramBadge[] = [];
  for (const row of rows) {
    if (row.status !== "active" || !isVendorProgram(row.program)) continue;
    const program = VENDOR_PROGRAMS[row.program];
    out.push({
      program: row.program,
      name: program.name,
      href: isHttpUrl(row.memberUrl) ? row.memberUrl!.trim() : program.url,
    });
  }
  return out;
}

/** Public badges for one vendor (OPE-1745). Reads only `active` rows. */
export async function publicProgramBadgesFor(
  db: Db,
  vendorId: string
): Promise<PublicProgramBadge[]> {
  const rows = await db
    .select({
      program: vendorProgramMemberships.program,
      status: vendorProgramMemberships.status,
      memberUrl: vendorProgramMemberships.memberUrl,
    })
    .from(vendorProgramMemberships)
    .where(
      and(
        eq(vendorProgramMemberships.vendorId, vendorId),
        eq(vendorProgramMemberships.status, "active")
      )
    )
    .orderBy(asc(vendorProgramMemberships.program));
  return publicProgramBadges(rows);
}

/** List memberships with the vendor's name and slug. Excludes soft-deleted vendors by default. */
export async function listVendorProgramMemberships(
  db: Db,
  filters: {
    program?: string;
    status?: VendorProgramStatus;
    vendorId?: string;
    includeDeletedVendors?: boolean;
    limit?: number;
    offset?: number;
  }
) {
  const conds: SQL[] = [];
  if (filters.program) conds.push(eq(vendorProgramMemberships.program, filters.program));
  if (filters.status) conds.push(eq(vendorProgramMemberships.status, filters.status));
  if (filters.vendorId) conds.push(eq(vendorProgramMemberships.vendorId, filters.vendorId));
  if (!filters.includeDeletedVendors) conds.push(isNull(vendors.deletedAt));
  const where = conds.length ? and(...conds) : undefined;

  const [total] = await db
    .select({ n: sql<number>`count(*)` })
    .from(vendorProgramMemberships)
    .innerJoin(vendors, eq(vendors.id, vendorProgramMemberships.vendorId))
    .where(where);

  const rows = await db
    .select({
      membership: vendorProgramMemberships,
      businessName: vendors.businessName,
      slug: vendors.slug,
      vendorDeletedAt: vendors.deletedAt,
    })
    .from(vendorProgramMemberships)
    .innerJoin(vendors, eq(vendors.id, vendorProgramMemberships.vendorId))
    .where(where)
    .orderBy(asc(vendors.businessName), asc(vendorProgramMemberships.program))
    .limit(filters.limit ?? 50)
    .offset(filters.offset ?? 0);

  return { total: Number(total?.n ?? 0), rows };
}

/**
 * SQL predicate: the vendor has an ACTIVE membership of `program`. For vendor
 * searches — `lapsed` and `unverified` rows never count as membership.
 */
export function vendorInProgramWhere(program: VendorProgram): SQL {
  return sql`${vendors.id} IN (SELECT ${vendorProgramMemberships.vendorId} FROM ${vendorProgramMemberships} WHERE ${vendorProgramMemberships.program} = ${program} AND ${vendorProgramMemberships.status} = 'active')`;
}
