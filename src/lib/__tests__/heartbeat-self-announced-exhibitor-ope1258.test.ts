/**
 * OPE-1258 — arming the `self-announced-exhibitor` probe (OPE-1139).
 *
 * The window is 336h, set from a prod measurement (2026-12-01): 17 distinct
 * submit@ emails reached the step in 58 days, largest gap 223.0h. These cases
 * run the probe's REAL evidence query on SQLite and the real silence assessor,
 * and apply the real 0444 migration file — so the failure drive below is the
 * shipped artefact going red, not a reimplementation of it.
 *
 * Amendment H: every verdict sits beside the row count it was read from.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import { HEARTBEAT_PROBES, assessHeartbeatSilence } from "@/lib/heartbeat";

const SCHEMA_SQL = `
  CREATE TABLE workflow_run_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT, instance_id TEXT, workflow_name TEXT,
    inbound_email_id TEXT, step_name TEXT, status TEXT, detail TEXT,
    duration_ms INTEGER, recorded_at INTEGER NOT NULL
  );
  CREATE TABLE heartbeat_probes (
    probe_name TEXT PRIMARY KEY, enabled_at INTEGER, note TEXT, updated_at INTEGER
  );
`;
const MIGRATION = readFileSync(
  join(process.cwd(), "drizzle/0444_ope1258_arm_self_announced_exhibitor_probe.sql"),
  "utf8"
);
const NAME = "self-announced-exhibitor";
const H = 3_600_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
const probe = HEARTBEAT_PROBES.find((p) => p.name === NAME)!;
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const step = (name: string, at: string, status = "skipped") =>
  raw
    .prepare(
      `INSERT INTO workflow_run_steps (instance_id, workflow_name, step_name, status, recorded_at)
       VALUES ('wf', 'inbound-email', ?, ?, ?)`
    )
    .run(name, status, T(at));
const count = (t: string) => (raw.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;
const enabledAt = () =>
  (
    raw.prepare(`SELECT enabled_at e FROM heartbeat_probes WHERE probe_name = ?`).get(NAME) as
      { e: number | null } | undefined
  )?.e;

// The newest prod evidence row at arming time (a decline, like all 39 to date).
const LAST_PROD = "2026-11-27T10:34:20Z";
const ARMED = new Date("2026-12-01T00:00:00Z");

async function verdict(now: Date) {
  return assessHeartbeatSilence(
    { probe, enabledAt: ARMED, lastEvidenceAt: await probe.lastEvidenceAt(db) },
    now
  );
}

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
});

describe("OPE-1258 self-announced-exhibitor probe, armed", () => {
  it("carries the measured 336h window, owned by OPE-1139", () => {
    expect(probe).toBeTruthy();
    expect(probe.ownerOpe).toBe("OPE-1139");
    expect(probe.expectedWindowHours).toBe(336);
    // Headroom over the measured max gap (223.0h), not a guess under it.
    expect(probe.expectedWindowHours).toBeGreaterThan(223);
  });

  it("migration 0444 arms the dormant 0343 row, and only while it is NULL", () => {
    raw
      .prepare(
        `INSERT INTO heartbeat_probes (probe_name, enabled_at, updated_at) VALUES (?, NULL, 0)`
      )
      .run(NAME);
    expect(enabledAt()).toBeNull();
    raw.exec(MIGRATION);
    const first = enabledAt();
    expect(first).toBeGreaterThan(T("2026-11-30T00:00:00Z"));

    // A second application must not move an existing anchor.
    raw.prepare(`UPDATE heartbeat_probes SET enabled_at = 1 WHERE probe_name = ?`).run(NAME);
    raw.exec(MIGRATION);
    expect(enabledAt()).toBe(1);
  });

  it("migration 0444 is a no-op on an empty table (CI's fresh D1 before the seed)", () => {
    expect(count("heartbeat_probes")).toBe(0);
    raw.exec(MIGRATION);
    expect(count("heartbeat_probes")).toBe(0);
  });

  it("a decline (`skipped`) is evidence: the prod state at arming reads healthy", async () => {
    step(NAME, LAST_PROD);
    expect(count("workflow_run_steps")).toBe(1);
    expect(await verdict(ARMED)).toBeNull();
  });

  it("the measured worst gap (223.0h) stays green", async () => {
    step(NAME, LAST_PROD);
    expect(count("workflow_run_steps")).toBe(1);
    expect(await verdict(new Date(Date.parse(LAST_PROD) + 223 * H))).toBeNull();
  });

  it("FAILURE DRIVE: silence past 336h goes red", async () => {
    step(NAME, LAST_PROD);
    step("roster-vendor-link", "2026-12-20T00:00:00Z", "ok"); // a neighbour's row is not evidence
    expect(count("workflow_run_steps")).toBe(2);
    const red = await verdict(new Date(Date.parse(LAST_PROD) + 337 * H));
    expect(red).not.toBeNull();
    expect(red!.refKey).toBe(`heartbeat:${NAME}`);
    expect(red!.priority).toBe("P1");
  });

  it("armed with no evidence ever: red once the window passes from enabled_at", async () => {
    expect(count("workflow_run_steps")).toBe(0);
    expect(await verdict(new Date(ARMED.getTime() + 335 * H))).toBeNull();
    const red = await verdict(new Date(ARMED.getTime() + 337 * H));
    expect(red?.title).toContain("no evidence on record since enablement");
  });
});
