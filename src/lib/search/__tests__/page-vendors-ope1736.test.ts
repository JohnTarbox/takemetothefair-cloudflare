// @vitest-environment node
/**
 * OPE-1736 — /search must not list merged/deleted vendor tombstones.
 *
 * Prod 2026-12-01: `/search?q=cardworks` listed `maine-cardworkscom-merged-773e8f7e`
 * beside the real `maine-cardworks-inc`; `/search?q=smokin` listed three
 * `smokin-tin-roof…-merged-…` rows. OPE-1396 had already filtered the
 * `/api/search` dropdown; the page ran its own query and was missed.
 *
 * Real SQLite (better-sqlite3) behind `searchPageVendors`, the function the
 * page now calls, with the prod specimen's shape: a live vendor and a merged
 * tombstone (`deleted_at` + `redirect_to_vendor_id` + `-merged-` slug) that
 * both match the term.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import { searchPageVendors } from "../page-vendors";
import type { Db } from "@/lib/analytics-overview/shared";

let raw: InstanceType<typeof Database>;
let db: Db;

function ddlFor(table: Parameters<typeof getTableConfig>[0]): string {
  const cfg = getTableConfig(table);
  const cols = cfg.columns.map((c) => {
    const type = c.getSQLType().toUpperCase().includes("INT") ? "INTEGER" : "TEXT";
    return `  ${c.name} ${type}${c.primary ? " PRIMARY KEY" : ""}`;
  });
  return `CREATE TABLE ${cfg.name} (\n${cols.join(",\n")}\n);`;
}

function addVendor(
  id: string,
  name: string,
  slug: string,
  opts: { deletedAt?: number; redirectTo?: string } = {}
) {
  raw
    .prepare(
      `INSERT INTO vendors (id, user_id, business_name, slug, role, display_override_permitted, deleted_at, redirect_to_vendor_id)
       VALUES (?, ?, ?, ?, 'INDEPENDENT', 0, ?, ?)`
    )
    .run(id, `u-${id}`, name, slug, opts.deletedAt ?? null, opts.redirectTo ?? null);
}

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(ddlFor(schema.vendors));
  db = drizzle(raw, { schema }) as unknown as Db;
  // Inserted tombstone-first so a passing result is not rowid-order luck.
  addVendor("v-dup", "Maine CardWorks.com", "maine-cardworkscom-merged-773e8f7e", {
    deletedAt: 1_795_700_000,
    redirectTo: "v-live",
  });
  addVendor("v-half", "CardWorks Half-Merged", "cardworks-half-merged-00000000", {
    redirectTo: "v-live",
  });
  addVendor("v-live", "Maine Cardworks Inc", "maine-cardworks-inc");
});

describe("OPE-1736 — searchPageVendors excludes tombstones", () => {
  it("returns the live vendor only; POSITIVE LANDMARK: the live row matches the same term", async () => {
    const rows = await searchPageVendors(db, "cardworks");
    expect(rows.map((r) => r.slug)).toEqual(["maine-cardworks-inc"]);
  });

  it("excludes a soft-deleted vendor", async () => {
    const slugs = (await searchPageVendors(db, "cardworks")).map((r) => r.slug);
    expect(slugs).not.toContain("maine-cardworkscom-merged-773e8f7e");
  });

  it("excludes a row carrying a redirect even without deleted_at (defensive)", async () => {
    const slugs = (await searchPageVendors(db, "cardworks")).map((r) => r.slug);
    expect(slugs).not.toContain("cardworks-half-merged-00000000");
  });

  it("no `-merged-` slug survives for any matching term", async () => {
    for (const term of ["maine", "card", "works", "merged", "com"]) {
      const slugs = (await searchPageVendors(db, term)).map((r) => r.slug);
      expect(slugs.filter((s) => s.includes("-merged-"))).toEqual([]);
    }
  });
});

describe("OPE-1736 — every vendors query on a public search surface filters tombstones", () => {
  const root = join(__dirname, "..", "..", "..", "..");
  const files = [
    "src/app/search/page.tsx",
    "src/app/api/search/route.ts",
    "src/lib/search/page-vendors.ts",
  ];

  it("each `.from(vendors)` is followed by liveVendorWhere() or a deletedAt filter; POSITIVE LANDMARK: ≥4 examined", () => {
    let examined = 0;
    const offenders: string[] = [];
    for (const f of files) {
      const src = readFileSync(join(root, f), "utf8");
      const parts = src.split(".from(vendors)");
      for (let i = 1; i < parts.length; i++) {
        examined++;
        // The statement's where clause sits within the next ~600 chars.
        const tail = parts[i].slice(0, 600);
        if (!/liveVendorWhere\(\)|isNull\(vendors\.deletedAt\)/.test(tail)) {
          offenders.push(`${f} #${i}`);
        }
      }
    }
    expect(offenders).toEqual([]);
    // page.tsx brand-parent load + api/search vendors + its brand-parent load + page-vendors.
    expect(examined).toBeGreaterThanOrEqual(4);
  });

  it("the /search page calls searchPageVendors (the tested function), not an inline copy", () => {
    const page = readFileSync(join(root, "src/app/search/page.tsx"), "utf8");
    expect(page).toMatch(/searchPageVendors\(db, term\)/);
  });
});
