/**
 * OPE-1746 — `merge_vendor` and `set_vendor_alias` carry the duplicate's
 * program memberships to the keeper instead of leaving them on the tombstone,
 * where every reader (list_vendor_program_memberships, search_vendors({program}))
 * hides them because they exclude soft-deleted vendors.
 *
 * Collision rule (vendor_program_memberships is UNIQUE (vendor_id, program)):
 * the keeper's row wins unless only the duplicate's is active. The loser is
 * dropped and recorded whole in the audit payload.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { CapturingMcpServer, createTestDb } from "./setup-db.js";
import { registerMergeVendorTool } from "../src/tools/admin-merge-vendor.js";
import { registerVendorHierarchyTools } from "../src/tools/admin-vendor-hierarchy.js";
import { vendorSearchWhere } from "../src/helpers.js";
import { vendors } from "../src/schema.js";
import { planProgramMembershipTransfer } from "@takemetothefair/db-schema";

const DIR = path.dirname(fileURLToPath(import.meta.url));
// Tables merge_vendor reads that the shared harness does not carry — loaded the
// same way as merge-vendor-atomic-ope1723.test.ts.
const SELF_REPORTED_SQL = (() => {
  const sql = readFileSync(
    path.join(DIR, "../../drizzle/0170_ope239_vendor_self_reported_events.sql"),
    "utf8"
  );
  const end = sql.indexOf("INSERT INTO heartbeat_probes");
  if (end < 0) throw new Error("0170 shape changed");
  return sql.slice(0, end);
})();
const EXTRA_SQL = `
  CREATE TABLE vendor_claim_evidence (
    id TEXT PRIMARY KEY, vendor_id TEXT NOT NULL, business_name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX idx_vce_vendor ON vendor_claim_evidence (vendor_id);
  CREATE TABLE user_favorites (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
    favoritable_type TEXT NOT NULL, favoritable_id TEXT NOT NULL, created_at INTEGER
  );
`;
const ADMIN_AUTH = { userId: "u-admin", role: "ADMIN" as const };
let raw: ReturnType<typeof createTestDb>["raw"];
let db: ReturnType<typeof createTestDb>["db"];
let server: CapturingMcpServer;

const all = (q: string, ...p: unknown[]) => raw.prepare(q).all(...p);

function membership(id: string, vendorId: string, status: string, memberUrl: string | null = null) {
  raw
    .prepare(
      `INSERT INTO vendor_program_memberships
         (id, vendor_id, program, member_url, source_url, status, created_at, updated_at)
       VALUES (?, ?, 'maine_made', ?, 'https://www.mainemade.com/members/', ?, 1, 1)`
    )
    .run(id, vendorId, memberUrl, status);
}

async function invoke(name: string, args: Record<string, unknown>) {
  const r = (await server.invoke(name, args)) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  const text = r.content[0].text;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* error text */
  }
  return { isError: !!r.isError, text, json };
}
const merge = (preview = false) =>
  invoke("merge_vendor", { keeper_vendor_id: "keep", duplicate_vendor_id: "dup", preview });

async function inMaineMade(): Promise<string[]> {
  const rows = await db
    .select({ id: vendors.id })
    .from(vendors)
    .where(vendorSearchWhere({ program: "maine_made" } as never));
  return rows.map((r) => r.id).sort();
}

function auditPayload(action: string) {
  const row = raw
    .prepare(`SELECT payload_json FROM admin_actions WHERE action = ? ORDER BY created_at DESC`)
    .get(action) as { payload_json: string } | undefined;
  return row ? JSON.parse(row.payload_json) : null;
}

beforeEach(() => {
  ({ db, raw } = createTestDb());
  raw.pragma("foreign_keys = OFF");
  raw["exec"](SELF_REPORTED_SQL);
  raw["exec"](EXTRA_SQL);
  // D1's batch() is a transaction; mirror it (see merge-vendor-atomic-ope1723).
  (db as unknown as { batch: (s: Array<{ run: () => unknown }>) => Promise<unknown[]> }).batch =
    async (stmts) => raw.transaction(() => stmts.map((s) => s.run()))();
  server = new CapturingMcpServer();
  registerMergeVendorTool(server as never, db as never, ADMIN_AUTH);
  registerVendorHierarchyTools(server as never, db as never, ADMIN_AUTH as never);
  raw["exec"](`
    INSERT INTO vendors (id, user_id, business_name, slug) VALUES
      ('keep', 'u-keep', 'Dyeing By Design', 'dyeing-by-design'),
      ('dup',  'u-dup',  'Dyeing By Design', 'dyeing-by-design-1');
  `);
});

describe("merge_vendor (OPE-1746)", () => {
  it("ACCEPTANCE: an active membership on the duplicate moves to a keeper with none; search finds the keeper", async () => {
    membership("m-dup", "dup", "active", "https://www.mainemade.com/members/dyeing-by-design");
    expect(await inMaineMade()).toEqual(["dup"]); // landmark: the search sees the row before

    const preview = await merge(true);
    expect(preview.json.transfers.program_memberships_moved).toBe(1);
    expect(preview.json.collisions.program_memberships_dropped).toBe(0);
    expect(all(`SELECT vendor_id FROM vendor_program_memberships`)).toEqual([{ vendor_id: "dup" }]);

    const r = await merge(false);
    expect(r.isError, r.text).toBe(false);
    expect(r.json.merged).toBe(true);
    expect(all(`SELECT id, vendor_id, status FROM vendor_program_memberships`)).toEqual([
      { id: "m-dup", vendor_id: "keep", status: "active" },
    ]);
    expect(await inMaineMade()).toEqual(["keep"]);
  });

  it("ACCEPTANCE (collision): duplicate active + keeper lapsed → the active row wins; the lapsed one is dropped and audited whole", async () => {
    membership("m-keep", "keep", "lapsed");
    membership("m-dup", "dup", "active");
    const r = await merge(false);
    expect(r.isError, r.text).toBe(false);
    expect(r.json.collisions.program_memberships_dropped).toBe(1);
    expect(r.json.warnings.join(" ")).toMatch(/program membership\(s\) will be DROPPED/);
    expect(all(`SELECT id, vendor_id, status FROM vendor_program_memberships`)).toEqual([
      { id: "m-dup", vendor_id: "keep", status: "active" },
    ]);
    const audit = auditPayload("vendor.merge");
    expect(audit.program_memberships_dropped_rows).toHaveLength(1);
    expect(audit.program_memberships_dropped_rows[0]).toMatchObject({
      id: "m-keep",
      status: "lapsed",
    });
    expect(await inMaineMade()).toEqual(["keep"]);
  });

  it("collision: both active → the keeper's row is kept, the duplicate's dropped", async () => {
    membership("m-keep", "keep", "active");
    membership("m-dup", "dup", "active");
    const r = await merge(false);
    expect(r.isError, r.text).toBe(false);
    expect(all(`SELECT id, vendor_id FROM vendor_program_memberships`)).toEqual([
      { id: "m-keep", vendor_id: "keep" },
    ]);
    expect(auditPayload("vendor.merge").program_memberships_dropped_rows[0].id).toBe("m-dup");
  });
});

describe("set_vendor_alias (OPE-1746)", () => {
  it("an alias's active membership moves to the canonical, and search finds the canonical", async () => {
    membership("m-dup", "dup", "active");
    const r = await invoke("set_vendor_alias", {
      alias_vendor_id: "dup",
      canonical_vendor_id: "keep",
    });
    expect(r.isError, r.text).toBe(false);
    expect(r.json.program_memberships_moved).toBe(1);
    expect(all(`SELECT id, vendor_id FROM vendor_program_memberships`)).toEqual([
      { id: "m-dup", vendor_id: "keep" },
    ]);
    expect(await inMaineMade()).toEqual(["keep"]);
  });

  it("collision: canonical unverified + alias active → the alias's active row wins", async () => {
    membership("m-keep", "keep", "unverified");
    membership("m-dup", "dup", "active");
    const r = await invoke("set_vendor_alias", {
      alias_vendor_id: "dup",
      canonical_vendor_id: "keep",
    });
    expect(r.isError, r.text).toBe(false);
    expect(r.json.program_memberships_dropped).toBe(1);
    expect(all(`SELECT id, vendor_id, status FROM vendor_program_memberships`)).toEqual([
      { id: "m-dup", vendor_id: "keep", status: "active" },
    ]);
    expect(auditPayload("vendor.alias").program_memberships_dropped_rows[0].id).toBe("m-keep");
  });
});

describe("planProgramMembershipTransfer", () => {
  const row = (id: string, vendorId: string, status: string) =>
    ({ id, vendorId, program: "maine_made", status }) as never;
  it("keeper lapsed vs duplicate lapsed → keeper kept (only an ACTIVE duplicate wins)", () => {
    const p = planProgramMembershipTransfer(
      [row("d", "dup", "lapsed")],
      [row("k", "keep", "lapsed")]
    );
    expect(p.move).toEqual([]);
    expect(p.dropIds).toEqual(["d"]);
  });
});
