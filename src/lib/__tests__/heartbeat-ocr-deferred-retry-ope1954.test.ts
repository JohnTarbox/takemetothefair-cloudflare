/**
 * OPE-1954 — the `ocr-deferred-retry` probe: a transient OCR failure found by
 * the deferred check (`ok`) owes a `deferred-retry` row within 2h. Real query
 * on SQLite, real assessor; each verdict beside its row count (amendment H).
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import { HEARTBEAT_PROBES, assessHeartbeatSilence } from "@/lib/heartbeat";

const NAME = "ocr-deferred-retry";
const H = 3_600_000;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
const probe = HEARTBEAT_PROBES.find((p) => p.name === NAME)!;
const at = (msAgo: number) => Math.floor((Date.now() - msAgo) / 1000);
const step = (name: string, status: string, secs: number) =>
  raw
    .prepare(
      `INSERT INTO workflow_run_steps (instance_id, workflow_name, step_name, status, recorded_at)
       VALUES ('wf', 'inbound-email', ?, ?, ?)`
    )
    .run(name, status, secs);
const count = () =>
  (raw.prepare(`SELECT COUNT(*) n FROM workflow_run_steps`).get() as { n: number }).n;
const verdict = async () =>
  assessHeartbeatSilence(
    {
      probe,
      enabledAt: new Date(Date.now() - 30 * 24 * H),
      lastEvidenceAt: await probe.lastEvidenceAt(db),
    },
    new Date()
  );

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(`CREATE TABLE workflow_run_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT, instance_id TEXT, workflow_name TEXT,
    inbound_email_id TEXT, step_name TEXT, status TEXT, detail TEXT,
    duration_ms INTEGER, recorded_at INTEGER NOT NULL)`);
  db = drizzle(raw, { schema });
});

describe("OPE-1954 ocr-deferred-retry probe", () => {
  it("owned by OPE-1954, 2h window", () => {
    expect(probe.ownerOpe).toBe("OPE-1954");
    expect(probe.expectedWindowHours).toBe(2);
  });

  it("no transient failure ever found (only skipped checks) reads healthy", async () => {
    step("ocr-attachments/deferred-check", "skipped", at(10 * 24 * H));
    expect(count()).toBe(1);
    expect(await verdict()).toBeNull();
  });

  it("an owed retry that ran (any status) reads healthy", async () => {
    step("ocr-attachments/deferred-check", "ok", at(5 * H));
    step("ocr-attachments/deferred-retry", "skipped", at(5 * H - 11 * 60_000));
    expect(count()).toBe(2);
    expect(await verdict()).toBeNull();
  });

  it("FAILURE DRIVE: a found transient failure with no retry row goes red after 2h", async () => {
    step("ocr-attachments/deferred-check", "ok", at(3 * H));
    step("ocr-attachments", "ok", at(3 * H)); // a neighbour's row is not evidence
    expect(count()).toBe(2);
    const red = await verdict();
    expect(red).not.toBeNull();
    expect(red!.refKey).toBe(`heartbeat:${NAME}`);
  });
});
