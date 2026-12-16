/**
 * OPE-1830 — after merge_series, the duplicate series' URLs redirect. Measured
 * end to end: the rows the tool wrote are served by the real middleware.
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import type Database from "better-sqlite3";
import { NextRequest } from "next/server";

vi.mock("drizzle-orm/d1", async () => {
  const sqlite = await import("drizzle-orm/better-sqlite3");
  return { drizzle: (client: Database.Database) => sqlite.drizzle(client) };
});

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { middleware } from "../middleware";
import { createTestDb } from "../../mcp-server/__tests__/setup-db";
import { handleMergeSeries } from "../../mcp-server/src/tools/admin-merge-series";

const ORIGIN = "https://meetmeatthefair.com";
const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

beforeAll(async () => {
  const { db, raw } = createTestDb();
  raw.exec(`
    INSERT INTO promoters (id, company_name, slug) VALUES ('p1', 'P', 'p');
    INSERT INTO event_series (id, canonical_slug, name, promoter_id) VALUES
      ('keep', 'golf-expo', 'Golf Expo', 'p1'), ('dup', 'golf-expo-b269', 'Golf Expo', 'p1');
    INSERT INTO series_slug_history (id, series_id, old_slug, new_slug, changed_at)
      VALUES ('h1', 'dup', 'golf-expo-old', 'golf-expo-b269', 1);
    INSERT INTO events (id, name, slug, promoter_id, series_id, start_date, end_date, status, lifecycle_status) VALUES
      ('e26', 'Golf Expo', 'golf-expo-2026', 'p1', 'keep', ${sec("2026-02-28T12:00:00Z")}, ${sec("2026-03-01T12:00:00Z")}, 'APPROVED', 'SCHEDULED'),
      ('e27', 'Golf Expo', 'golf-expo-2027', 'p1', 'dup', ${sec("2027-02-27T12:00:00Z")}, ${sec("2027-02-28T12:00:00Z")}, 'TENTATIVE', 'TENTATIVE');
  `);
  // The MCP test db is better-sqlite3 with a D1 batch shim (setup-db.ts).
  const r = await handleMergeSeries(
    db as never,
    { userId: "admin-1" },
    { keeper_series_id: "keep", duplicate_series_id: "dup", reason: "test", dry_run: false }
  );
  expect(r.applied).toBe(true);

  vi.mocked(getCloudflareContext).mockReturnValue({
    env: { DB: raw },
    ctx: { waitUntil() {}, passThroughOnException() {} },
    cf: {},
  } as never);
});

const get = (path: string) => middleware(new NextRequest(`${ORIGIN}${path}`));

/** Follow redirects through the real middleware; return every hop's Location. */
async function follow(path: string) {
  const hops: string[] = [];
  let current = path;
  for (let i = 0; i < 5; i++) {
    const res = await get(current);
    const loc = res.headers.get("location");
    if (!(res.status === 301 || res.status === 308) || !loc) {
      return { hops, finalStatus: res.status };
    }
    hops.push(loc);
    current = new URL(loc).pathname;
  }
  throw new Error(`redirect loop from ${path}`);
}

describe("a merged series' URLs redirect through the real middleware", () => {
  it("the keeper's hub renders: no redirect (positive control)", async () => {
    expect(await follow("/events/golf-expo")).toEqual({ hops: [], finalStatus: 200 });
  });

  it("the duplicate's hub reaches the keeper in one hop", async () => {
    expect((await follow("/events/golf-expo-b269")).hops).toEqual([`${ORIGIN}/events/golf-expo`]);
  });

  it("its year URL keeps the year", async () => {
    expect((await follow("/events/golf-expo-b269/2027")).hops).toEqual([
      `${ORIGIN}/events/golf-expo/2027`,
    ]);
  });

  it("a slug the duplicate had already retired also takes one hop", async () => {
    expect((await follow("/events/golf-expo-old")).hops).toEqual([`${ORIGIN}/events/golf-expo`]);
  });

  it("the moved edition's own URL lands on the keeper's year page", async () => {
    expect((await follow("/events/golf-expo-2027")).hops).toEqual([
      `${ORIGIN}/events/golf-expo/2027`,
    ]);
  });

  it("an unrelated slug does not redirect (negative control)", async () => {
    expect((await follow("/events/z-fair")).hops).toEqual([]);
  });
});
