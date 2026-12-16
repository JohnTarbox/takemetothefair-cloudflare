/**
 * The holiday-markets facet carries the in-page newsletter signup, and only
 * that facet. Read from source because the page is an async server component
 * that needs live D1 and KV bindings to render.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveFacet } from "@/lib/events/facets";
import { listForSource } from "@/lib/email/newsletter-list-membership";

const PAGE = readFileSync(
  join(process.cwd(), "src/components/events/state-facet-page.tsx"),
  "utf8"
);
const SLUG = /const SIGNUP_FACET_SLUG = "([^"]+)"/.exec(PAGE)?.[1];

describe("signup on the holiday market pages", () => {
  it("targets a facet slug that really resolves in every facet state", () => {
    expect(SLUG).toBeTruthy();
    for (const state of ["maine", "massachusetts", "connecticut"]) {
      expect(resolveFacet(state, SLUG!, new Date("2026-12-15T12:00:00Z"))?.kind).toBe("type");
    }
  });

  it("renders once, gated to that facet's first page, above the listing", () => {
    const block = '<NewsletterSignupBlock source="holiday-markets" />';
    expect(PAGE.split(block)).toHaveLength(2);
    const gate = PAGE.indexOf("facetSlug === SIGNUP_FACET_SLUG && page === 1");
    expect(gate).toBeGreaterThan(-1);
    expect(PAGE.indexOf(block)).toBeGreaterThan(gate);
    expect(PAGE.indexOf(block)).toBeLessThan(PAGE.indexOf("<EventsView"));
  });

  it("puts a signup from here on the weekend list", () => {
    expect(listForSource("holiday-markets")).toBe("weekend");
  });
});
