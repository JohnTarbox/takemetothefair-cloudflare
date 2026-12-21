/**
 * OPE-1854 — pins the wrangler.toml half of the Workers Cache gateway.
 *
 * The code in src/lib/edge-page-cache.ts only protects signed-in users if the
 * GATEWAY runs on every request. Workers Cache sits in front of every
 * entrypoint by default, so if the default export were cached, a stored page
 * would be returned before the gateway ever looked at the cookie. That is a
 * config property, not a code property — hence this test.
 */
import { describe, it, expect } from "vitest";
import {
  parseWranglerConfig,
  readWranglerConfig,
  readWranglerText,
  wranglerVars,
  type WranglerConfig,
} from "../../../scripts/lib/wrangler-config";

type Exports = Record<string, { type?: string; cache?: { enabled?: boolean } }>;

/** Every way the config can leave the gateway cached, or the inner entrypoint
 *  uncached. Returns the problems found ([] = sound). */
function gatewayProblems(config: WranglerConfig): string[] {
  const problems: string[] = [];
  const cfg = config as Record<string, unknown>;
  const exportsTable = (cfg.exports ?? {}) as Exports;
  const topLevel = (cfg.cache as { enabled?: boolean } | undefined)?.enabled;

  const gateway = exportsTable.default?.cache?.enabled;
  // The default export inherits the top-level value when it has no entry.
  const gatewayCached = gateway ?? topLevel ?? false;
  if (gatewayCached) problems.push("default entrypoint (the gateway) is cached");
  if (gateway !== false) problems.push("default entrypoint has no explicit cache.enabled = false");

  if (exportsTable.CachedPages?.cache?.enabled !== true) {
    problems.push("CachedPages entrypoint is not cached");
  }
  if (cfg.main !== "worker.ts") problems.push(`main is ${String(cfg.main)}, not worker.ts`);
  return problems;
}

describe("wrangler.toml — the gateway runs on every request", () => {
  const config = readWranglerConfig("main");

  it("is sound as committed", () => {
    expect(gatewayProblems(config)).toEqual([]);
  });

  it('EDGE_PAGE_CACHE is on, as John decided ("flip 1854", 2026-12-20)', () => {
    // It shipped "false" in #1963 and only John flips it. If this goes back to
    // "false" (a revert after a leak), update this line in the same commit.
    expect(wranglerVars(config).EDGE_PAGE_CACHE).toBe("true");
  });

  // v3.8 — drive the guard to failure: each mutation must be caught.
  const text = readWranglerText("main");
  it.each([
    [
      "gateway cache turned on",
      text.replace(/(\[exports\.default\.cache\]\s*\n\s*enabled = )false/, "$1true"),
      "default entrypoint (the gateway) is cached",
    ],
    [
      "gateway entry deleted while caching is on worker-wide",
      text
        .replace(/\[exports\.default\][\s\S]*?(?=\[exports\.CachedPages\])/, "")
        .replace(/\[cache\]\s*\nenabled = false/, "[cache]\nenabled = true"),
      "default entrypoint (the gateway) is cached",
    ],
    [
      "inner entrypoint not cached",
      text.replace(/(\[exports\.CachedPages\.cache\]\s*\n\s*enabled = )true/, "$1false"),
      "CachedPages entrypoint is not cached",
    ],
    [
      "main pointed back at the raw OpenNext output",
      text.replace('main = "worker.ts"', 'main = ".open-next/worker.js"'),
      "main is .open-next/worker.js, not worker.ts",
    ],
  ])("catches: %s", (_label, mutated, expected) => {
    expect(mutated).not.toBe(text); // the mutation landed
    expect(gatewayProblems(parseWranglerConfig(mutated))).toContain(expected);
  });
});
