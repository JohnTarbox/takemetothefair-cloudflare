/**
 * OPE-1845 — the list-submit-outcome probe: quiet while the form is idle, red
 * only after three presses in a row recorded no outcome.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "../db/schema";
import { HEARTBEAT_PROBES } from "@/lib/heartbeat";

const MIGRATION = readFileSync(
  join(process.cwd(), "drizzle/0451_ope1845_list_submit_outcome_probe.sql"),
  "utf8"
);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
let n = 0;
const ARMED = Date.parse("2026-12-17T00:00:00Z") / 1000;
const probe = HEARTBEAT_PROBES.find((p) => p.name === "list-submit-outcome")!;
const ev = (name: string, at: number) =>
  raw
    .prepare(
      `INSERT INTO analytics_events (id, event_name, event_category, timestamp) VALUES (?, ?, 'funnel', ?)`
    )
    .run(`e${n++}`, name, at);
const isNow = (d: Date | null) => d !== null && Math.abs(d.getTime() - Date.now()) < 60_000;

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(`
    CREATE TABLE analytics_events (id TEXT PRIMARY KEY, event_name TEXT NOT NULL,
      event_category TEXT NOT NULL, timestamp INTEGER NOT NULL, properties TEXT, user_id TEXT, source TEXT);
    CREATE TABLE heartbeat_probes (probe_name TEXT PRIMARY KEY, enabled_at INTEGER, note TEXT, updated_at INTEGER);
  `);
  raw.exec(MIGRATION);
  raw.prepare(`UPDATE heartbeat_probes SET enabled_at = ?`).run(ARMED);
  db = drizzle(raw, { schema });
});

describe("OPE-1845 list-submit-outcome probe", () => {
  it("the migration arms exactly this probe, and re-running it changes nothing", () => {
    raw.exec(MIGRATION);
    expect(raw.prepare(`SELECT probe_name, enabled_at FROM heartbeat_probes`).all()).toEqual([
      { probe_name: "list-submit-outcome", enabled_at: ARMED },
    ]);
  });

  it("no presses: healthy, however long the form sits idle", async () => {
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(true);
  });

  it("presses from before arming owe nothing (the 12-06 four)", async () => {
    for (let i = 4; i > 0; i--) ev("list_submitted", ARMED - i * 60);
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(true);
  });

  it("two unexplained presses are tolerated; the third starts the clock", async () => {
    ev("list_submitted", ARMED + 10);
    ev("list_submitted", ARMED + 20);
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(true);
    ev("list_submitted", ARMED + 30);
    expect((await probe.lastEvidenceAt(db))!.getTime() / 1000).toBe(ARMED + 30);
  });

  it("an outcome clears it, and only later presses count again", async () => {
    for (const s of [10, 20, 30]) ev("list_submitted", ARMED + s);
    ev("list_submit_outcome", ARMED + 30);
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(true);
    for (const s of [40, 50, 60]) ev("list_submitted", ARMED + s);
    expect((await probe.lastEvidenceAt(db))!.getTime() / 1000).toBe(ARMED + 60);
  });
});
