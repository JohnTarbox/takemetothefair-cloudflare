/**
 * OPE-1742 — vendor program memberships (Maine Made first), end to end through
 * the MCP tool handlers against the table the migration creates (setup-db loads
 * drizzle/0445 itself).
 *
 * Acceptance under test:
 *   - the tools write and read a row end to end;
 *   - a write without source_url is refused;
 *   - search_vendors({ program: "maine_made" }) returns ONLY those vendors —
 *     and only ACTIVE memberships count (lapsed / unverified do not);
 *   - get_vendor_details_admin returns the memberships.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb, type TestDb } from "./setup-db.js";
import { registerVendorProgramTools } from "../src/tools/admin-vendor-programs.js";
import { registerAdminVendorReadTools } from "../src/tools/admin-vendor-read.js";
import { vendorSearchWhere } from "../src/helpers.js";
import { vendors } from "../src/schema.js";
import { setVendorProgramMembership } from "@takemetothefair/db-schema";

type Handler = (a: never) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
function collect() {
  const tools = new Map<string, Handler>();
  const server = {
    tool: (n: string, _d: string, _s: unknown, cb: Handler) => void tools.set(n, cb),
  } as never;
  return { server, tools };
}

let db: TestDb;
let raw: Database.Database;
let tools: Map<string, Handler>;

async function call(name: string, args: unknown) {
  const res = await tools.get(name)!(args as never);
  return { body: JSON.parse(res.content[0].text), isError: res.isError === true };
}

const SRC = "https://www.mainemade.com/members/";

function vendor(id: string, name: string, deleted = false) {
  raw.prepare("INSERT INTO users (id, email) VALUES (?, ?)").run(`u-${id}`, `${id}@example.test`);
  raw
    .prepare(
      "INSERT INTO vendors (id, user_id, business_name, slug, deleted_at) VALUES (?, ?, ?, ?, ?)"
    )
    .run(id, `u-${id}`, name, id, deleted ? 1790000000 : null);
}

async function searchIds(params: Parameters<typeof vendorSearchWhere>[0]) {
  const rows = await db.select({ id: vendors.id }).from(vendors).where(vendorSearchWhere(params));
  return rows.map((r) => r.id).sort();
}

beforeEach(() => {
  ({ db, raw } = createTestDb());
  const c = collect();
  const auth = { role: "ADMIN", userId: "admin-1" } as never;
  registerVendorProgramTools(c.server, db as never, auth);
  registerAdminVendorReadTools(c.server, db as never, auth);
  tools = c.tools;
  vendor("forged-by-thor", "Forged by Thor");
  vendor("unity-pond-pottery", "Unity Pond Pottery");
  vendor("lapsed-co", "Lapsed Co");
  vendor("unverified-co", "Unverified Co");
  vendor("not-a-member", "Not A Member");
  vendor("tombstone", "Tombstone", true);
});

describe("set / list / remove", () => {
  it("writes a row and reads it back end to end, with an audit row", async () => {
    const set = await call("set_vendor_program_membership", {
      vendor_id: "forged-by-thor",
      program: "maine_made",
      source_url: SRC,
      member_url: "https://www.mainemade.com/member/forged-by-thor",
    });
    expect(set.isError).toBe(false);
    expect(set.body.created).toBe(true);
    expect(set.body.membership).toMatchObject({
      vendor_id: "forged-by-thor",
      program: "maine_made",
      program_name: "Maine Made",
      status: "active",
      source_url: SRC,
      verified_by: "operator:admin-1",
    });
    expect(set.body.membership.verified_at).toBeTruthy();

    const list = await call("list_vendor_program_memberships", { program: "maine_made" });
    expect(list.body.total).toBe(1);
    expect(list.body.memberships[0]).toMatchObject({
      vendor_id: "forged-by-thor",
      business_name: "Forged by Thor",
      slug: "forged-by-thor",
    });

    const audits = raw
      .prepare("SELECT action, target_id FROM admin_actions ORDER BY created_at")
      .all();
    expect(audits).toEqual([
      { action: "vendor_program_membership.set", target_id: "forged-by-thor" },
    ]);
  });

  it("upserts on (vendor, program): a status change updates the one row and keeps verified_at", async () => {
    await call("set_vendor_program_membership", {
      vendor_id: "lapsed-co",
      program: "maine_made",
      source_url: SRC,
    });
    const first = raw
      .prepare("SELECT verified_at FROM vendor_program_memberships WHERE vendor_id = 'lapsed-co'")
      .get() as { verified_at: number };
    const lapse = await call("set_vendor_program_membership", {
      vendor_id: "lapsed-co",
      program: "maine_made",
      source_url: "https://www.mainemade.com/members/?page=2",
      status: "lapsed",
    });
    expect(lapse.body).toMatchObject({ created: false, changed: true, previous_status: "active" });
    const rows = raw
      .prepare(
        "SELECT status, verified_at FROM vendor_program_memberships WHERE vendor_id = 'lapsed-co'"
      )
      .all();
    expect(rows).toEqual([{ status: "lapsed", verified_at: first.verified_at }]);
  });

  it("refuses a write without a usable source_url, and writes nothing", async () => {
    for (const source_url of [undefined, "", "   ", "not a url", "ftp://x.example/"]) {
      const res = await setVendorProgramMembership(db as never, {
        vendorId: "forged-by-thor",
        program: "maine_made",
        sourceUrl: source_url,
        actor: "operator:admin-1",
      });
      expect(res).toMatchObject({ ok: false, error: "source_url_required" });
    }
    // The tool's own schema also requires it; the handler path is what refuses here.
    const n = raw.prepare("SELECT COUNT(*) AS n FROM vendor_program_memberships").get() as {
      n: number;
    };
    expect(n.n).toBe(0);
  });

  it("refuses an unknown program, a missing vendor and a merge tombstone", async () => {
    const base = { sourceUrl: SRC, actor: "operator:admin-1" };
    expect(
      await setVendorProgramMembership(db as never, {
        ...base,
        vendorId: "forged-by-thor",
        program: "Maine Made",
      })
    ).toMatchObject({ ok: false, error: "unknown_program" });
    expect(
      await setVendorProgramMembership(db as never, {
        ...base,
        vendorId: "nope",
        program: "maine_made",
      })
    ).toMatchObject({ ok: false, error: "vendor_not_found" });
    const tomb = await call("set_vendor_program_membership", {
      vendor_id: "tombstone",
      program: "maine_made",
      source_url: SRC,
    });
    expect(tomb.isError).toBe(true);
    expect(tomb.body.error).toBe("vendor_deleted");
  });

  it("remove deletes the row and keeps it in the audit payload", async () => {
    await call("set_vendor_program_membership", {
      vendor_id: "not-a-member",
      program: "maine_made",
      source_url: SRC,
    });
    const rm = await call("remove_vendor_program_membership", {
      vendor_id: "not-a-member",
      program: "maine_made",
      reason: "wrong vendor matched",
    });
    expect(rm.body.removed).toBe(true);
    const again = await call("remove_vendor_program_membership", {
      vendor_id: "not-a-member",
      program: "maine_made",
      reason: "again",
    });
    expect(again.body.removed).toBe(false);
    const audit = raw
      .prepare(
        "SELECT payload_json FROM admin_actions WHERE action = 'vendor_program_membership.removed'"
      )
      .get() as { payload_json: string };
    expect(JSON.parse(audit.payload_json).row).toMatchObject({
      vendorId: "not-a-member",
      program: "maine_made",
      sourceUrl: SRC,
    });
  });
});

describe("search_vendors program filter", () => {
  beforeEach(async () => {
    for (const [vendor_id, status] of [
      ["forged-by-thor", "active"],
      ["unity-pond-pottery", "active"],
      ["lapsed-co", "lapsed"],
      ["unverified-co", "unverified"],
    ] as const) {
      const r = await call("set_vendor_program_membership", {
        vendor_id,
        program: "maine_made",
        source_url: SRC,
        status,
      });
      expect(r.isError).toBe(false);
    }
  });

  it("returns only vendors with an ACTIVE membership", async () => {
    // Landmark: without the filter, all five live vendors come back, so the
    // filter below is narrowing a population that contains the excluded rows.
    expect(await searchIds({})).toEqual([
      "forged-by-thor",
      "lapsed-co",
      "not-a-member",
      "unity-pond-pottery",
      "unverified-co",
    ]);
    expect(await searchIds({ program: "maine_made" })).toEqual([
      "forged-by-thor",
      "unity-pond-pottery",
    ]);
  });

  it("composes with the name query", async () => {
    expect(await searchIds({ program: "maine_made", query: "pottery" })).toEqual([
      "unity-pond-pottery",
    ]);
  });
});

describe("get_vendor_details_admin", () => {
  it("returns the vendor's memberships, every status", async () => {
    await call("set_vendor_program_membership", {
      vendor_id: "unverified-co",
      program: "maine_made",
      source_url: SRC,
      status: "unverified",
      note: "name match only",
    });
    const res = await call("get_vendor_details_admin", { vendor_id: "unverified-co" });
    expect(res.body.program_memberships).toEqual([
      expect.objectContaining({
        program: "maine_made",
        status: "unverified",
        source_url: SRC,
        note: "name match only",
        verified_at: { epoch: null, iso: null },
      }),
    ]);
    const none = await call("get_vendor_details_admin", { vendor_id: "not-a-member" });
    expect(none.body.program_memberships).toEqual([]);
  });
});
