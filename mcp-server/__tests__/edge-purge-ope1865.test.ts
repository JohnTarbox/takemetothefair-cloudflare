/**
 * OPE-1865 part B — the MCP write tools purge the app's edge page cache after
 * a commit, through the APP_PAGE_CACHE binding to the CachedPages entrypoint.
 * Fail-soft: a missing binding, a refusal, a throw or a hang never reaches the
 * caller, and the 5-minute TTL stays the backstop.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  EVENT_LISTING_PATHS,
  purgeEdgePages,
  purgeInputFor,
  type PagePurgeBinding,
} from "../src/edge-purge.js";

describe("purgeInputFor", () => {
  it("an event purges its page by prefix, old and new slug, plus every event listing", () => {
    const input = purgeInputFor("event", ["old-fair", "new-fair"]);
    expect(input.pathPrefixes).toEqual(["/events/old-fair", "/events/new-fair"]);
    expect(input.paths).toEqual([...EVENT_LISTING_PATHS]);
    expect(input.paths).toContain("/events/maine");
    expect(input.paths).toContain("/");
  });

  it("stays under the app's 30-path cap", () => {
    expect(EVENT_LISTING_PATHS.length).toBeLessThanOrEqual(30);
  });

  it("dedupes an unchanged slug and drops empties and non-slugs", () => {
    expect(
      purgeInputFor("venue", ["hall", "hall", undefined, null, "", "Bad Slug"]).pathPrefixes
    ).toEqual(["/venues/hall"]);
  });

  it("never asks for a section-wide prefix", () => {
    for (const entity of ["event", "vendor", "venue", "promoter"] as const) {
      const { pathPrefixes } = purgeInputFor(entity, ["x"]);
      for (const p of pathPrefixes) expect(p.split("/").filter(Boolean).length).toBe(2);
    }
  });

  it("each section purges its own listings", () => {
    expect(purgeInputFor("vendor", ["v"]).paths).toEqual(["/vendors", "/vendors/browse"]);
    expect(purgeInputFor("venue", ["v"]).paths).toEqual(["/venues", "/venues/browse"]);
    expect(purgeInputFor("promoter", ["p"]).paths).toEqual(["/promoters"]);
  });
});

describe("purgeEdgePages is fail-soft", () => {
  const input = purgeInputFor("event", ["fair"]);

  it("calls the binding once with the input", async () => {
    const purgePages = vi.fn(async () => ({ ok: true }));
    const r = await purgeEdgePages({ APP_PAGE_CACHE: { purgePages } }, input, "t");
    expect(purgePages).toHaveBeenCalledTimes(1);
    expect(purgePages).toHaveBeenCalledWith(input);
    expect(r).toEqual({ ok: true });
  });

  it("no binding → nothing to do, no throw", async () => {
    expect(await purgeEdgePages({}, input, "t")).toBeNull();
  });

  it("empty ask → no call", async () => {
    const purgePages = vi.fn(async () => ({ ok: true }));
    expect(
      await purgeEdgePages({ APP_PAGE_CACHE: { purgePages } }, { paths: [], pathPrefixes: [] }, "t")
    ).toBeNull();
    expect(purgePages).not.toHaveBeenCalled();
  });

  it("a throwing binding resolves to a failure, not an exception", async () => {
    const binding: PagePurgeBinding = {
      purgePages: async () => {
        throw new Error("binding down");
      },
    };
    const r = await purgeEdgePages({ APP_PAGE_CACHE: binding }, input, "t");
    expect(r).toEqual({ ok: false, reason: "threw: binding down" });
  });

  it("a hung binding times out instead of holding the write's response", async () => {
    vi.useFakeTimers();
    const binding: PagePurgeBinding = { purgePages: () => new Promise(() => {}) };
    const p = purgeEdgePages({ APP_PAGE_CACHE: binding }, input, "t");
    await vi.advanceTimersByTimeAsync(3100);
    expect(await p).toEqual({ ok: false, reason: "timeout" });
    vi.useRealTimers();
  });
});

// Source-level wiring (house pattern; anchored on call syntax, not symbols).
const ADMIN = readFileSync(
  fileURLToPath(new URL("../src/tools/admin.ts", import.meta.url)),
  "utf8"
);
const TOML = readFileSync(fileURLToPath(new URL("../wrangler.toml", import.meta.url)), "utf8");

describe("wiring", () => {
  it.each([
    ["update_event", 'purgeInputFor("event", [event.slug, updates.slug'],
    ["update_event_status", 'purgeInputFor("event", [event.slug]), "update_event_status"'],
    ["update_venue", 'purgeInputFor("venue", [venue.slug, updates.slug'],
    ["update_vendor", 'purgeInputFor("vendor", [vendor.slug, updates.slug'],
    ["update_promoter", 'purgeInputFor("promoter", [promoter.slug, updates.slug'],
  ])("%s purges after its write", (_tool, call) => {
    expect(ADMIN).toContain(call);
  });

  it("the binding targets the CACHED entrypoint (a purge only reaches its own entrypoint)", () => {
    expect(TOML).toMatch(
      /binding = "APP_PAGE_CACHE"\nservice = "meetmeatthefair-app"\nentrypoint = "CachedPages"/
    );
  });
});
