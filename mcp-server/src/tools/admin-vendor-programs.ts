/**
 * OPE-1742 — vendor program memberships (Maine Made first): MCP tools.
 *
 *   set_vendor_program_membership    upsert one (vendor, program) row; source_url
 *                                    required. Also the status-change path
 *                                    (active / lapsed / unverified).
 *   remove_vendor_program_membership delete a row recorded in error.
 *   list_vendor_program_memberships  filter by program, status, vendor.
 *
 * Reading by program for SEARCH is `search_vendors({ program })`, which counts
 * only `active` rows. The writer and every reader live in
 * packages/db-schema/src/vendor-program-memberships.ts. Admin only.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  VENDOR_PROGRAMS,
  VENDOR_PROGRAM_KEYS,
  VENDOR_PROGRAM_STATUSES,
  listVendorProgramMemberships,
  removeVendorProgramMembership,
  setVendorProgramMembership,
} from "@takemetothefair/db-schema";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";
import { jsonContent, decodeHtmlEntities } from "../helpers.js";

const isoOrNull = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function shapeMembership(m: {
  id: string;
  vendorId: string;
  program: string;
  memberUrl: string | null;
  sourceUrl: string;
  status: string;
  verifiedAt: Date | null;
  verifiedBy: string | null;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: m.id,
    vendor_id: m.vendorId,
    program: m.program,
    program_name: VENDOR_PROGRAMS[m.program as keyof typeof VENDOR_PROGRAMS]?.name ?? m.program,
    status: m.status,
    member_url: m.memberUrl,
    source_url: m.sourceUrl,
    verified_at: isoOrNull(m.verifiedAt),
    verified_by: m.verifiedBy,
    note: m.note,
    created_at: isoOrNull(m.createdAt),
    updated_at: isoOrNull(m.updatedAt),
  };
}

export function registerVendorProgramTools(server: McpServer, db: Db, auth: AuthContext) {
  if (auth.role !== "ADMIN") return;
  const actor = `operator:${auth.userId ?? "unknown"}`;

  server.tool(
    "set_vendor_program_membership",
    "OPE-1742 — record that a vendor belongs to a certification / maker program (Maine Made first), or change " +
      "the status of an existing membership. Upsert on (vendor_id, program). `source_url` is REQUIRED: the page " +
      "where you saw the membership (a membership is data with a citation, never a default). `status` defaults to " +
      "`active`; an active write stamps verified_at/verified_by. Use status `lapsed` when a membership ended (keeps " +
      "the citation) and `unverified` for a match you could not confirm at the source — neither counts as " +
      "membership in search_vendors' program filter. Refuses soft-deleted vendors (record it on the keeper). " +
      `Programs: ${VENDOR_PROGRAM_KEYS.join(", ")}. Audited. Admin only.`,
    {
      vendor_id: z.string().min(1).describe("Vendor id."),
      program: z.enum(VENDOR_PROGRAM_KEYS).describe("Program key, e.g. 'maine_made'."),
      source_url: z
        .string()
        .url()
        .describe(
          "REQUIRED citation: where you saw the membership (e.g. the program's directory page)."
        ),
      member_url: z
        .string()
        .url()
        .nullable()
        .optional()
        .describe(
          "The vendor's own listing on the program's site, if any. Omit to keep; null to clear."
        ),
      status: z
        .enum(VENDOR_PROGRAM_STATUSES)
        .optional()
        .describe("active (default) | lapsed | unverified."),
      note: z
        .string()
        .max(500)
        .transform(decodeHtmlEntities)
        .nullable()
        .optional()
        .describe(
          "Short free-text note, e.g. how the match was made. Omit to keep; null to clear."
        ),
    },
    async (params) => {
      const res = await setVendorProgramMembership(db, {
        vendorId: params.vendor_id,
        program: params.program,
        sourceUrl: params.source_url,
        memberUrl: params.member_url,
        status: params.status,
        note: params.note,
        actor,
        actorUserId: auth.userId ?? null,
      });
      if (!res.ok) {
        return { content: [jsonContent({ error: res.error, detail: res.detail })], isError: true };
      }
      return {
        content: [
          jsonContent({
            created: res.created,
            changed: res.changed,
            membership: shapeMembership(res.membership),
            previous_status: res.previous?.status ?? null,
          }),
        ],
      };
    }
  );

  server.tool(
    "remove_vendor_program_membership",
    "OPE-1742 — delete a vendor's program membership that was recorded IN ERROR (wrong vendor matched). " +
      "For a membership that ended, use set_vendor_program_membership with status 'lapsed' instead, which keeps " +
      "the citation. The deleted row is kept in the audit payload. Admin only.",
    {
      vendor_id: z.string().min(1).describe("Vendor id."),
      program: z.enum(VENDOR_PROGRAM_KEYS).describe("Program key."),
      reason: z.string().min(1).max(500).describe("Why the row was wrong."),
    },
    async (params) => {
      const res = await removeVendorProgramMembership(db, {
        vendorId: params.vendor_id,
        program: params.program,
        reason: params.reason,
        actor,
        actorUserId: auth.userId ?? null,
      });
      return { content: [jsonContent({ removed: res.removed })] };
    }
  );

  server.tool(
    "list_vendor_program_memberships",
    "OPE-1742 — list vendor program memberships with the vendor's name and slug. Filter by program, status " +
      "and vendor. Soft-deleted vendors are excluded unless include_deleted_vendors. Returns `total` (the full " +
      "match count) beside the page. Admin only.",
    {
      program: z.enum(VENDOR_PROGRAM_KEYS).optional().describe("Program key."),
      status: z.enum(VENDOR_PROGRAM_STATUSES).optional().describe("active | lapsed | unverified."),
      vendor_id: z.string().optional().describe("One vendor's memberships."),
      include_deleted_vendors: z
        .boolean()
        .optional()
        .describe("Include merge tombstones. Default false."),
      limit: z.number().int().min(1).max(200).optional().describe("Default 50."),
      offset: z.number().int().min(0).optional().describe("Default 0."),
    },
    async (params) => {
      const { total, rows } = await listVendorProgramMemberships(db, {
        program: params.program,
        status: params.status,
        vendorId: params.vendor_id,
        includeDeletedVendors: params.include_deleted_vendors,
        limit: params.limit,
        offset: params.offset,
      });
      return {
        content: [
          jsonContent({
            total,
            count: rows.length,
            offset: params.offset ?? 0,
            memberships: rows.map((r) => ({
              ...shapeMembership(r.membership),
              business_name: r.businessName,
              slug: r.slug,
              vendor_deleted: r.vendorDeletedAt != null,
            })),
          }),
        ],
      };
    }
  );
}
