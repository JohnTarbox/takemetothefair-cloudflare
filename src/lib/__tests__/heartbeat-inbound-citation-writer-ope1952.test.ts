/**
 * OPE-1952 — the `inbound-citation-writer` probe (OPE-540), demand-conditional
 * per email. As "newest `citations` row within 336h" it sat red from 12-15:
 * the writer ran only in the multi-source fan-out and the free-text body path
 * never cited. Each submit-pipeline email that resolved to one event now owes
 * its own `citations` row. Real query on SQLite, real assessor; every verdict
 * beside the row count it was read from (amendment H).
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import {
  CITATION_STEP_OWED_SINCE,
  HEARTBEAT_PROBES,
  assessHeartbeatSilence,
  oldestEmailOwedCitationStep,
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
`;
const NAME = "inbound-citation-writer";
const H = 3_600_000;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
const probe = HEARTBEAT_PROBES.find((p) => p.name === NAME)!;
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const step = (emailId: string, name: string, at: string) =>
  raw
    .prepare(
      `INSERT INTO workflow_run_steps (instance_id, workflow_name, inbound_email_id, step_name, status, recorded_at)
       VALUES ('wf', 'inbound-email', ?, ?, 'skipped', ?)`
    )
    .run(emailId, name, T(at));
const email = (id: string, at: string, o: { ev?: string | null; reply?: string } = {}) =>
  raw
    .prepare(
      `INSERT INTO inbound_emails (id, received_at, routed_to_workflow, resulting_event_id, reply_kind)
       VALUES (?, ?, 'submit-pipeline', ?, ?)`
    )
    .run(id, T(at), o.ev === undefined ? "ev-1" : o.ev, o.reply ?? "ok-low-body-extract");
const count = (t: string) => (raw.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;
const AFTER = "2027-01-05T10:00:00Z";
const verdict = async (now: Date) =>
  assessHeartbeatSilence(
    {
      probe,
      enabledAt: new Date("2026-08-01T00:00:00Z"),
      lastEvidenceAt: await oldestEmailOwedCitationStep(db, now),
    },
    now
  );

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
});

describe("OPE-1952 inbound-citation-writer probe, per email", () => {
  it("is owned by OPE-540 with a 24h per-email window", () => {
    expect(probe.ownerOpe).toBe("OPE-540");
    expect(probe.expectedWindowHours).toBe(24);
  });

  it("a quiet fortnight reads healthy (the 12-15 → 12-29 shape)", async () => {
    step("old", "citations", "2026-12-15T17:24:53Z");
    expect(count("inbound_emails")).toBe(0);
    expect(await verdict(new Date("2027-01-10T00:00:00Z"))).toBeNull();
  });

  it("an owed email with its own `citations` row (a skip) reads healthy", async () => {
    email("e1", AFTER);
    step("e1", "citations", AFTER);
    expect(count("inbound_emails")).toBe(1);
    expect(await verdict(new Date(Date.parse(AFTER) + 48 * H))).toBeNull();
  });

  it("FAILURE DRIVE: an event-resolving email with only a lane row goes red after 24h", async () => {
    email("e1", AFTER);
    step("e1", "self-announced-exhibitor", AFTER); // a sibling's row is not evidence
    expect(count("workflow_run_steps")).toBe(1);
    expect(await verdict(new Date(Date.parse(AFTER) + 23 * H))).toBeNull();
    expect(await verdict(new Date(Date.parse(AFTER) + 25 * H))).not.toBeNull();
  });

  it("not owed: no event, ok-multi, or before the floor (f67a2509's shape)", async () => {
    email("no-ev", AFTER, { ev: null });
    email("multi", AFTER, { reply: "ok-multi" });
    email("pre-fix", "2026-12-23T03:19:43Z");
    expect(count("inbound_emails")).toBe(3);
    expect(CITATION_STEP_OWED_SINCE.getTime()).toBeGreaterThan(T("2026-12-23T03:19:43Z") * 1000);
    expect(await verdict(new Date("2027-01-10T00:00:00Z"))).toBeNull();
  });
});
