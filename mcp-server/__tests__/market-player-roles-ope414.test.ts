/**
 * OPE-414 rework (drizzle/0457) — role, supplier link and source reliability
 * are three orthogonal facts about one register row.
 *
 * The specimen is newenglandcraftfairs.com: a SERP rival, one of our own
 * promoters, and a stale source, all at once. Each test below pins a way a
 * scalar or a careless upsert would lose one of those facts silently.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, type TestDb } from "./setup-db.js";
import { marketPlayers, promoters } from "../src/schema.js";
import { eq } from "drizzle-orm";
import {
  registerMarketPlayerTools,
  resolveRoles,
  rolesOf,
} from "../src/tools/admin-market-players.js";

type Handler = (a: never) => Promise<{ content: Array<{ text: string }> }>;
function collect() {
  const tools = new Map<string, Handler>();
  const server = {
    tool: (n: string, _d: string, _s: unknown, cb: Handler) => void tools.set(n, cb),
  } as never;
  return { server, tools };
}

const PROMOTER = "83b08b6b-b23b-4809-85c8-d2985d4081a2";
let db: TestDb;
let tools: Map<string, Handler>;

async function call(name: string, args: Record<string, unknown>) {
  const res = await tools.get(name)!(args as never);
  return JSON.parse(res.content[0].text);
}

beforeEach(async () => {
  ({ db } = createTestDb());
  const c = collect();
  registerMarketPlayerTools(c.server, db as never, { role: "ADMIN", userId: "u" } as never);
  tools = c.tools;
  await db.insert(promoters).values({
    id: PROMOTER,
    userId: "user-1",
    companyName: "New England Craft Fairs",
    slug: "new-england-craft-fairs",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as never);
});

describe("resolveRoles", () => {
  it("stores an explicit set de-duplicated, in canonical order", () => {
    expect(resolveRoles({ roles: ["supplier", "competitor", "supplier"] }).roles).toEqual([
      "competitor",
      "supplier",
    ]);
  });

  it("a posture change swaps the old posture out but keeps supplier", () => {
    const r = resolveRoles({
      relationship: "partner",
      existing: { roles: '["competitor","supplier"]', relationship: "competitor" },
    });
    expect(r.roles).toEqual(["supplier", "partner"]);
    expect(r.relationship).toBe("partner");
  });

  it("roles without a relationship keep the scalar inside the set", () => {
    const r = resolveRoles({
      roles: ["competitor", "supplier"],
      existing: { roles: '["neutral"]', relationship: "neutral" },
    });
    expect(r.relationship).toBe("competitor");
  });

  it("a row the backfill missed reads as its scalar, never as an empty set", () => {
    expect(rolesOf({ roles: null, relationship: "aggregator" })).toEqual(["aggregator"]);
    expect(rolesOf({ roles: "not json", relationship: "partner" })).toEqual(["partner"]);
  });
});

describe("the specimen: rival + supplier + stale on one row", () => {
  async function seedSpecimen() {
    return call("upsert_market_player", {
      domain: "https://www.newenglandcraftfairs.com/",
      name: "New England Craft Fairs",
      roles: ["competitor", "supplier"],
      promoter_id: PROMOTER,
      reliability: "stale",
      source_last_synced_at: "2026-01-27",
    });
  }

  it("get_market_player returns all three facts and the linked promoter", async () => {
    expect((await seedSpecimen()).ok).toBe(true);
    const got = await call("get_market_player", { domain: "newenglandcraftfairs.com" });
    expect(got.found).toBe(true);
    expect(got.player.roles).toEqual(["competitor", "supplier"]);
    expect(got.player.relationship).toBe("competitor");
    expect(got.player.reliability).toBe("stale");
    expect(new Date(got.player.sourceLastSyncedAt).toISOString().slice(0, 10)).toBe("2026-01-27");
    expect(got.player.reliabilityCheckedAt).toBeTruthy();
    expect(got.promoter).toEqual({
      id: PROMOTER,
      companyName: "New England Craft Fairs",
      slug: "new-england-craft-fairs",
    });
  });

  it("is found by role='supplier' AND by role='competitor', and by reliability", async () => {
    await seedSpecimen();
    await call("upsert_market_player", {
      domain: "visitmaine.com",
      relationship: "citation_source",
    });
    const suppliers = await call("list_market_players", { role: "supplier" });
    expect(suppliers.players.map((p: { domain: string }) => p.domain)).toEqual([
      "newenglandcraftfairs.com",
    ]);
    const rivals = await call("list_market_players", { role: "competitor" });
    expect(rivals.count).toBe(1);
    const stale = await call("list_market_players", { reliability: "stale" });
    expect(stale.count).toBe(1);
    const cites = await call("list_market_players", { role: "citation_source" });
    expect(cites.players[0].roles).toEqual(["citation_source"]);
  });

  it("a later sweep that names no roles leaves the set and the link alone", async () => {
    await seedSpecimen();
    await call("upsert_market_player", { domain: "newenglandcraftfairs.com", has_schema: false });
    const [row] = await db
      .select()
      .from(marketPlayers)
      .where(eq(marketPlayers.domain, "newenglandcraftfairs.com"));
    expect(JSON.parse(row.roles!)).toEqual(["competitor", "supplier"]);
    expect(row.promoterId).toBe(PROMOTER);
    expect(row.reliability).toBe("stale");
  });
});

describe("promoter_id guards", () => {
  it("refuses a promoter link on a row that is not a supplier", async () => {
    const r = await call("upsert_market_player", {
      domain: "thecraftmap.com",
      relationship: "competitor",
      promoter_id: PROMOTER,
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/supplier/);
    expect(await db.select().from(marketPlayers)).toHaveLength(0);
  });

  it("refuses dropping 'supplier' while the link still stands", async () => {
    await call("upsert_market_player", {
      domain: "newenglandcraftfairs.com",
      roles: ["competitor", "supplier"],
      promoter_id: PROMOTER,
    });
    const r = await call("upsert_market_player", {
      domain: "newenglandcraftfairs.com",
      roles: ["competitor"],
    });
    expect(r.ok).toBe(false);
    // Clearing the link in the same call is the way out.
    const ok = await call("upsert_market_player", {
      domain: "newenglandcraftfairs.com",
      roles: ["competitor"],
      promoter_id: "",
    });
    expect(ok.ok).toBe(true);
    expect(ok.player.promoterId).toBeNull();
    expect(ok.player.roles).toEqual(["competitor"]);
  });

  it("refuses a promoter id that does not exist", async () => {
    const r = await call("upsert_market_player", {
      domain: "example.com",
      roles: ["supplier"],
      promoter_id: "nope",
    });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no promoter/);
  });
});

describe("new rows always carry a roles set", () => {
  it("a bare create stores ['neutral'], a relationship-only create stores [relationship]", async () => {
    await call("upsert_market_player", { domain: "a.com" });
    await call("upsert_market_player", { domain: "b.com", relationship: "aggregator" });
    const rows = await db.select().from(marketPlayers);
    const by = Object.fromEntries(rows.map((r) => [r.domain, JSON.parse(r.roles!)]));
    expect(by).toEqual({ "a.com": ["neutral"], "b.com": ["aggregator"] });
  });
});
