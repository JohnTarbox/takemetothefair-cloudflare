/**
 * OPE-1834 — the rollover-drafts probe reads the newest auto_rollover row and
 * ignores every other kind of event, so a busy submission week cannot hide a
 * dead rollover. The seed migration ships it live.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "../db/schema";
import { HEARTBEAT_PROBES } from "@/lib/heartbeat";

const SCHEMA_SQL = `
  CREATE TABLE events (
    id TEXT PRIMARY KEY, created_at INTEGER, ingestion_method TEXT
  );
`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const probe = HEARTBEAT_PROBES.find((p) => p.name === "rollover-drafts")!;
const add = (id: string, at: string, method: string | null) =>
  raw
    .prepare(`INSERT INTO events (id, created_at, ingestion_method) VALUES (?, ?, ?)`)
    .run(id, T(at), method);

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
});

describe("OPE-1834 rollover-drafts probe", () => {
  it("is registered, owned, 45 days", () => {
    expect(probe.ownerOpe).toBe("OPE-1834");
    expect(probe.expectedWindowHours).toBe(45 * 24);
  });

  it("reads the newest auto_rollover draft, not other events", async () => {
    add("draft", "2026-12-01T00:00:00Z", "auto_rollover");
    add("submission", "2026-12-20T00:00:00Z", "email_submit");
    add("untagged", "2026-12-21T00:00:00Z", null);
    const at = await probe.lastEvidenceAt(db);
    expect(at?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("has no evidence when no draft exists", async () => {
    add("submission", "2026-12-20T00:00:00Z", "email_submit");
    expect(await probe.lastEvidenceAt(db)).toBeNull();
  });

  it("ships live: the seed migration sets enabled_at", () => {
    const sql = readFileSync(
      join(__dirname, "../../../drizzle/0458_ope1834_rollover_drafts_probe.sql"),
      "utf8"
    );
    expect(sql).toMatch(/'rollover-drafts',\s*unixepoch\(\)/);
  });
});
