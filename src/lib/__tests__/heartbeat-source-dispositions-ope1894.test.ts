/**
 * OPE-1894 — the source-dispositions probe reads the newest stamp of a row
 * that actually carries a disposition record, so rows the routing never
 * touched (NULL record) cannot keep it green. The seed migration ships it live.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "../db/schema";
import { HEARTBEAT_PROBES } from "@/lib/heartbeat";

const SCHEMA_SQL = `
  CREATE TABLE inbound_emails (
    id TEXT PRIMARY KEY, source_dispositions TEXT, source_dispositions_at INTEGER
  );
`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const probe = HEARTBEAT_PROBES.find((p) => p.name === "source-dispositions")!;
const add = (id: string, record: string | null, at: string | null) =>
  raw
    .prepare(
      `INSERT INTO inbound_emails (id, source_dispositions, source_dispositions_at) VALUES (?, ?, ?)`
    )
    .run(id, record, at ? T(at) : null);

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
});

describe("OPE-1894 source-dispositions probe", () => {
  it("is registered, owned, 30 days", () => {
    expect(probe.ownerOpe).toBe("OPE-1894");
    expect(probe.expectedWindowHours).toBe(30 * 24);
  });

  it("reads the newest stamp of a row that carries a record", async () => {
    add("a", '[{"kind":"body","ref":"body","disposition":"attempted"}]', "2026-12-10T00:00:00Z");
    add("b", null, "2026-12-20T00:00:00Z");
    add("c", null, null);
    const at = await probe.lastEvidenceAt(db);
    expect(at?.toISOString()).toBe("2026-12-10T00:00:00.000Z");
  });

  it("has no evidence when no row carries a record", async () => {
    add("b", null, "2026-12-20T00:00:00Z");
    expect(await probe.lastEvidenceAt(db)).toBeNull();
  });

  it("ships live: the seed migration sets enabled_at and adds both columns", () => {
    const sql = readFileSync(
      join(__dirname, "../../../drizzle/0465_ope1894_source_dispositions.sql"),
      "utf8"
    );
    expect(sql).toMatch(/'source-dispositions',\s*unixepoch\(\)/);
    expect(sql).toMatch(/ADD COLUMN source_dispositions TEXT/);
    expect(sql).toMatch(/ADD COLUMN source_dispositions_at INTEGER/);
  });
});
