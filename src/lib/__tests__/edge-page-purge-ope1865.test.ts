/**
 * OPE-1865 — purge-on-edit. Every cached page carries an exact-path tag, and a
 * writer's purge ask is validated into ctx.cache.purge() options that can
 * never become a section-wide or everything purge.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildPurgeRequest,
  edgeCacheRouteFor,
  MAX_PURGE_PATHS,
  pathTag,
} from "@/lib/edge-page-cache";

describe("OPE-1865 pathTag", () => {
  it("names each page by its path", () => {
    expect(pathTag("/")).toBe("path:home");
    expect(pathTag("/events")).toBe("path:events");
    expect(pathTag("/events/maine")).toBe("path:events:maine");
    expect(pathTag("/events/some-fair/2026")).toBe("path:events:some-fair:2026");
  });

  it("never emits a space or comma (Cache-Tag separators)", () => {
    expect(pathTag("/events/a b,c")).toBe("path:events:a-b-c");
  });

  it("every cached route carries its own path tag; uncached paths carry none", () => {
    for (const p of ["/", "/events", "/events/maine", "/vendors/x", "/about", "/help/topic"]) {
      expect(edgeCacheRouteFor(p)?.tags).toContain(pathTag(p));
    }
    expect(edgeCacheRouteFor("/admin")).toBeNull();
  });
});

describe("OPE-1865 buildPurgeRequest", () => {
  it("turns exact paths into tags and keeps prefixes", () => {
    expect(
      buildPurgeRequest({ paths: ["/events", "/events/maine"], pathPrefixes: ["/events/fair-x"] })
    ).toEqual({
      ok: true,
      tags: ["path:events", "path:events:maine"],
      pathPrefixes: ["/events/fair-x"],
    });
  });

  it("dedupes", () => {
    const r = buildPurgeRequest({ paths: ["/events", "/events"] });
    expect(r.ok && r.tags).toEqual(["path:events"]);
  });

  it("refuses an empty ask", () => {
    expect(buildPurgeRequest({})).toEqual({ ok: false, reason: "empty" });
  });

  it("refuses a section-wide prefix — that is purgeEverything by another name", () => {
    for (const p of ["/", "/events", "/events/", "/vendors", "/blog/"]) {
      expect(buildPurgeRequest({ pathPrefixes: [p] })).toEqual({ ok: false, reason: "too-broad" });
    }
  });

  it("refuses malformed paths", () => {
    for (const p of ["events/x", "/events/x?y=1", "/a b", "/a,b"]) {
      expect(buildPurgeRequest({ paths: [p] })).toEqual({ ok: false, reason: "bad-path" });
    }
  });

  it("refuses a bulk-sized ask (the TTL handles bulk runs)", () => {
    const paths = Array.from({ length: MAX_PURGE_PATHS + 1 }, (_, i) => `/events/e${i}`);
    expect(buildPurgeRequest({ paths })).toEqual({ ok: false, reason: "too-many" });
    expect(buildPurgeRequest({ paths: paths.slice(0, MAX_PURGE_PATHS) }).ok).toBe(true);
  });
});

describe("OPE-1865 worker.ts wiring", () => {
  const SRC = readFileSync(join(__dirname, "../../../worker.ts"), "utf8");
  it("the purge runs inside CachedPages (purge is scoped to the calling entrypoint)", () => {
    const cls = SRC.slice(SRC.indexOf("export class CachedPages"), SRC.indexOf("const gateway"));
    expect(cls).toContain("async purgePages(");
    expect(cls).toContain("buildPurgeRequest(");
    expect(cls).toContain(".purge({ tags: req.tags, pathPrefixes: req.pathPrefixes })");
  });
  it("never purges everything", () => {
    expect(SRC).not.toMatch(/purgeEverything:\s*true/);
  });
});
