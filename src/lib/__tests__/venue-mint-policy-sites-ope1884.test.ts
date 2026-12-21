/**
 * OPE-1884 — every venue-insert site is classified, and every INGEST site calls
 * the shared `venueMintPolicyRefusal` before its insert.
 *
 * A new `insert(venues)` anywhere fails this test until someone decides which
 * list it belongs in. That is the point: the ticket's rule 3 is "one shared
 * predicate used by every insert site, so a fix can't land in only one path".
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();

/** Ingest: extracted or submitted data creates the venue. Must call the policy. */
const INGEST_SITES = [
  "src/lib/venue-minting.ts", // email + suggest-event form
  "mcp-server/src/tools/vendor.ts", // MCP suggest_event
  "src/app/api/admin/import/route.ts", // scraper import
  "src/app/api/admin/import-url/route.ts", // AI URL import
];

/** Manual: a person deliberately creates the venue. Not ingest; no policy. */
const MANUAL_SITES = [
  "mcp-server/src/tools/admin.ts", // MCP create_venue
  "src/app/api/admin/venues/route.ts", // admin venue form
  "src/app/api/venues/route.ts", // venue picker "add a venue" (full address + zip required)
];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const INSERT = /\.insert\(venues\)/;
const sites = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "mcp-server/src"))]
  .filter((f) => INSERT.test(readFileSync(f, "utf8")))
  .map((f) => relative(ROOT, f))
  .sort();

describe("venue insert sites (OPE-1884)", () => {
  it("found the known sites (landmark)", () => {
    expect(sites.length).toBe(INGEST_SITES.length + MANUAL_SITES.length);
  });

  it("every site is classified as ingest or manual", () => {
    expect(sites).toEqual([...INGEST_SITES, ...MANUAL_SITES].sort());
  });

  it.each(INGEST_SITES)("%s calls venueMintPolicyRefusal before inserting", (file) => {
    const src = readFileSync(join(ROOT, file), "utf8");
    // Anchor on the CALL, not the bare symbol: the import line also names it.
    const call = src.indexOf("venueMintPolicyRefusal({");
    const insert = src.search(INSERT);
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeLessThan(insert);
  });
});
