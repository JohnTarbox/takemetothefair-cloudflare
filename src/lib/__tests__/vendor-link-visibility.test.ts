/**
 * OPE-316 — the public boundary for event↔vendor links.
 *
 * "Hidden" has to mean hidden EVERYWHERE public, including schema.org. A single
 * missed surface turns a privacy commitment into a leak, and the leak is silent
 * — nobody notices a vendor is visible who asked not to be.
 *
 * So this pins the split rather than the SQL: public surfaces must use the
 * visibility-aware predicate; admin/analytics keep the status-only one, because
 * the whole point is that a hidden link still COUNTS where the operator looks.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(resolve(ROOT, p), "utf8");

/** Surfaces whose output reaches an anonymous visitor. */
const PUBLIC_SURFACES = [
  "src/app/events/[slug]/event-detail-data.ts",
  // OPE-420 — these three moved into `(listing)` route groups so their
  // `loading.tsx` Suspense boundary no longer covers the sibling `[slug]`
  // routes (a boundary there froze the HTTP status at 200 on bogus slugs).
  // Route groups do not change URLs; only these source paths moved.
  // OPE-1668 — the /events listing query moved out of the page into the module
  // that also builds its cached set.
  "src/lib/events/events-listing.ts",
  // OPE-1668 — the /events/past and category-route queries moved out of their
  // pages into the cached-set loader both now read.
  "src/lib/events/listing-family-cache.ts",
  // OPE-1395 — the /vendors listing query moved out of the page into this loader.
  "src/lib/vendors/listing-page.ts",
  "src/app/vendors/[slug]/page.tsx",
  "src/app/api/events/[slug]/vendors/route.ts",
  // OPE-1662 — the state listing's vendor query moved out of
  // state-events-page.tsx into the cached-set loader both state and facet pages use.
  "src/lib/events/state-listing-cache.ts",
  "src/lib/events/facet-query.ts",
  "src/lib/vendors/vendor-events.ts",
];

/** Operator-only surfaces, which MUST still see hidden links. */
const ADMIN_SURFACES = ["src/lib/analytics-overview/catalog.ts"];

describe("OPE-316 — hidden participation never renders publicly", () => {
  it.each(PUBLIC_SURFACES)("%s filters on link visibility", (file) => {
    const src = read(file);
    // OPE-1805 — the roster surfaces use isPublicDisplayVendorLink (confirmed +
    // TENTATIVE). It carries the same visibility half; pinned below.
    expect(src).toMatch(/\bisPubliclyVisibleVendorLink\b|\bisPublicDisplayVendorLink\b/);
    // The status-only predicate must not survive on a public surface — that's
    // exactly the shape of the leak: right-looking filter, wrong question.
    expect(src).not.toMatch(/\bisPublicVendorStatus\s*\(/);
  });

  it.each(ADMIN_SURFACES)("%s still counts hidden links", (file) => {
    const src = read(file);
    expect(src).toMatch(/\bisPublicVendorStatus\s*\(/);
    expect(src).not.toContain("isPubliclyVisibleVendorLink");
  });

  it("the public predicate requires BOTH status and visibility", () => {
    // If it ever collapses to one condition, hidden links leak (dropped
    // visibility) or rejected ones surface (dropped status).
    //
    // OPE-716 — the visibility half MOVED to @takemetothefair/db-schema so the
    // MCP `list_event_vendors` tool could import the same definition; that tool
    // had no visibility filter at all and `public_visible=false` did nothing
    // through it. So this no longer looks for the `publicVisible` literal here.
    // It follows the composition instead, and then asserts the literal in the
    // shared module — strictly more than before, because it now pins that the
    // shared half really is the flag rather than something that merely compiles.
    const src = read("src/lib/vendor-status.ts");
    const fn = src.slice(src.indexOf("export function isPubliclyVisibleVendorLink"));
    expect(fn).toContain("isPublicVendorStatus()");
    expect(fn).toMatch(/vendorLinkIsPublicallyVisible\s*\(/);

    const shared = read("packages/db-schema/src/vendor-link-visibility.ts");
    expect(shared).toContain("eventVendors.publicVisible");
  });

  it("OPE-1805 — the roster predicate also requires visibility", () => {
    const src = read("src/lib/vendor-status.ts");
    const fn = src.slice(src.indexOf("export function isPublicDisplayVendorLink"));
    expect(fn.slice(0, fn.indexOf("\n}\n"))).toMatch(/vendorLinkIsPublicallyVisible\s*\(/);
  });

  it("OPE-1805 — only roster renderers widen to TENTATIVE; counts/facets stay confirmed", () => {
    // loader → the file that renders its rows (where the marker must be).
    const ROSTER = new Map([
      ["src/app/events/[slug]/event-detail-data.ts", "src/app/events/[slug]/page.tsx"],
      ["src/app/vendors/[slug]/page.tsx", "src/app/vendors/[slug]/page.tsx"],
      ["src/app/api/events/[slug]/vendors/route.ts", "src/app/api/events/[slug]/vendors/route.ts"],
      ["src/lib/vendors/vendor-events.ts", "src/lib/vendors/vendor-events.ts"],
    ]);
    let examined = 0;
    for (const file of PUBLIC_SURFACES) {
      examined++;
      const src = read(file);
      const renderer = ROSTER.get(file);
      if (renderer) expect(read(renderer), renderer).toContain("isTentativeVendorLink");
      else expect(src, file).not.toContain("isPublicDisplayVendorLink");
    }
    expect(examined).toBe(PUBLIC_SURFACES.length);
    expect(ROSTER.size).toBe(4);
  });

  it("the MCP public reader applies the same visibility half", () => {
    // The defect OPE-716 fixed: this file is the OTHER public boundary, and it
    // filtered status and soft-deletes while never looking at the flag. A
    // caller got `ok` and the vendor kept rendering.
    const src = read("mcp-server/src/tools/public.ts");
    expect(src).toMatch(/vendorLinkIsPublicallyVisible\s*\(\s*\)/);
  });
});
