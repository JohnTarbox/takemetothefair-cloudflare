/**
 * OPE-1258 armed the `self-announced-exhibitor` probe (OPE-1139); OPE-1951 made
 * it demand-conditional per email.
 *
 * OPE-1258's "newest step row within 336h" sat red from 2026-12-15 for two
 * reasons it could not tell apart: a quiet fortnight on the URL path, and a
 * real gap (the lane never ran on free-text body submissions). Now each
 * submit-pipeline email that resolved to an event owes its OWN step row; the
 * probe returns the oldest owed email with none, or `now`.
 *
 * These cases run the REAL query on SQLite and the real silence assessor, and
 * apply the real 0444 migration. Amendment H: every verdict sits beside the
 * row count it was read from.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import {
  HEARTBEAT_PROBES,
  SELF_ANNOUNCE_OWED_SINCE,
  assessHeartbeatSilence,
  oldestEmailOwedSelfAnnouncement,
} from "@/lib/heartbeat";

const SCHEMA_SQL = `
  CREATE TABLE workflow_run_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT, instance_id TEXT, workflow_name TEXT,
    inbound_email_id TEXT, step_name TEXT, status TEXT, detail TEXT,
    duration_ms INTEGER, recorded_at INTEGER NOT NULL
  );
  CREATE TABLE inbound_emails (
    id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, routed_to_workflow TEXT,
    resulting_event_id TEXT, reply_kind TEXT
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
const step = (emailId: string, name: string, at: string, status = "skipped") =>
  raw
    .prepare(
      `INSERT INTO workflow_run_steps (instance_id, workflow_name, inbound_email_id, step_name, status, recorded_at)
       VALUES ('wf', 'inbound-email', ?, ?, ?, ?)`
    )
    .run(emailId, name, status, T(at));
const email = (
  id: string,
  at: string,
  o: { wf?: string; ev?: string | null; reply?: string | null } = {}
) =>
  raw
    .prepare(
      `INSERT INTO inbound_emails (id, received_at, routed_to_workflow, resulting_event_id, reply_kind)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      id,
      T(at),
      o.wf ?? "submit-pipeline",
      o.ev === undefined ? "ev-1" : o.ev,
      o.reply === undefined ? "ok-low-body-extract" : o.reply
    );
const count = (t: string) => (raw.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;
const enabledAt = () =>
  (
    raw.prepare(`SELECT enabled_at e FROM heartbeat_probes WHERE probe_name = ?`).get(NAME) as
      { e: number | null } | undefined
  )?.e;

const ARMED = new Date("2026-12-01T00:00:00Z");
const AFTER = "2027-01-05T10:00:00Z"; // an email after the floor

async function verdict(now: Date) {
  return assessHeartbeatSilence(
    { probe, enabledAt: ARMED, lastEvidenceAt: await oldestEmailOwedSelfAnnouncement(db, now) },
    now
  );
}

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
});

describe("OPE-1951 self-announced-exhibitor probe, demand-conditional per email", () => {
  it("is owned by OPE-1139 with a 24h per-email window", () => {
    expect(probe.ownerOpe).toBe("OPE-1139");
    expect(probe.expectedWindowHours).toBe(24);
  });

  it("a quiet fortnight (no owed email) reads healthy — the 12-15 → 12-29 shape", async () => {
    step("old", NAME, "2026-12-15T17:24:52Z");
    expect(count("inbound_emails")).toBe(0);
    expect(await verdict(new Date("2027-01-10T00:00:00Z"))).toBeNull();
  });

  it("an owed email WITH its own row (a decline) reads healthy", async () => {
    email("e1", AFTER);
    step("e1", NAME, AFTER);
    expect(count("inbound_emails")).toBe(1);
    expect(await verdict(new Date(Date.parse(AFTER) + 48 * H))).toBeNull();
  });

  it("FAILURE DRIVE: a free-text email that created an event with no row goes red after 24h", async () => {
    email("e1", AFTER);
    step("e1", "submit/free-text-extract", AFTER, "ok"); // a neighbour's row is not evidence
    expect(count("inbound_emails")).toBe(1);
    expect(await verdict(new Date(Date.parse(AFTER) + 23 * H))).toBeNull();
    const red = await verdict(new Date(Date.parse(AFTER) + 25 * H));
    expect(red).not.toBeNull();
    expect(red!.refKey).toBe(`heartbeat:${NAME}`);
  });

  it("a LATER email's row does not hide an earlier miss (the global-max blind spot)", async () => {
    email("miss", AFTER);
    email("hit", "2027-01-06T10:00:00Z");
    step("hit", NAME, "2027-01-06T10:00:00Z");
    expect(count("inbound_emails")).toBe(2);
    const now = new Date("2027-01-07T00:00:00Z");
    expect((await oldestEmailOwedSelfAnnouncement(db, now)).toISOString()).toBe(
      new Date(AFTER).toISOString()
    );
    expect(await verdict(now)).not.toBeNull();
  });

  it("not owed: no event, ok-multi, another workflow, or before the floor", async () => {
    email("no-ev", AFTER, { ev: null });
    email("multi", AFTER, { reply: "ok-multi" });
    email("photo", AFTER, { wf: "handler:photo_intake" });
    email("pre-fix", "2026-12-23T03:19:43Z"); // f67a2509's shape, before the fix
    expect(count("inbound_emails")).toBe(4);
    expect(SELF_ANNOUNCE_OWED_SINCE.getTime()).toBeGreaterThan(T("2026-12-23T03:19:43Z") * 1000);
    expect(await verdict(new Date("2027-01-10T00:00:00Z"))).toBeNull();
  });

  it("a NULL reply_kind is still owed (coalesce, not a silent NULL drop)", async () => {
    email("e1", AFTER, { reply: null });
    expect(count("inbound_emails")).toBe(1);
    expect(await verdict(new Date(Date.parse(AFTER) + 25 * H))).not.toBeNull();
  });

  it("migration 0444 arms the dormant 0343 row, and only while it is NULL", () => {
    raw
      .prepare(
        `INSERT INTO heartbeat_probes (probe_name, enabled_at, updated_at) VALUES (?, NULL, 0)`
      )
      .run(NAME);
    expect(enabledAt()).toBeNull();
    raw.exec(MIGRATION);
    expect(enabledAt()).toBeGreaterThan(T("2026-11-30T00:00:00Z"));
    raw.prepare(`UPDATE heartbeat_probes SET enabled_at = 1 WHERE probe_name = ?`).run(NAME);
    raw.exec(MIGRATION);
    expect(enabledAt()).toBe(1);
  });

  it("migration 0444 is a no-op on an empty table (CI's fresh D1 before the seed)", () => {
    expect(count("heartbeat_probes")).toBe(0);
    raw.exec(MIGRATION);
    expect(count("heartbeat_probes")).toBe(0);
  });
});
