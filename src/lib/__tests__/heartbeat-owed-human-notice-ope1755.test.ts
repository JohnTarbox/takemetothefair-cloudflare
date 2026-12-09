/**
 * OPE-1755 — the owed-human-notice probe (OPE-1018) is demand-conditioned:
 * red only when a customer answered a person's email after the newest notice,
 * healthy on a quiet fortnight with nothing owed.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import { HEARTBEAT_PROBES } from "@/lib/heartbeat";

const SCHEMA_SQL = `
  CREATE TABLE inbound_emails (
    id TEXT PRIMARY KEY, received_at INTEGER, thread_id TEXT, in_reply_to TEXT,
    email_references TEXT, replies_suppressed_reason TEXT, status TEXT
  );
  CREATE TABLE email_send_ledger (
    message_id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL, source TEXT, status TEXT,
    inbound_email_id TEXT
  );
  CREATE TABLE heartbeat_probes (
    probe_name TEXT PRIMARY KEY, enabled_at INTEGER, updated_at INTEGER
  );
`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const probe = HEARTBEAT_PROBES.find((p) => p.name === "owed-human-notice")!;
const isNow = (d: Date | null) => d !== null && Math.abs(d.getTime() - Date.now()) < 60_000;
const OURS = "<abc123@mail.meetmeatthefair.com>";

const inbound = (
  id: string,
  at: string,
  over: { thread?: string; irt?: string | null; suppressed?: string; status?: string } = {}
) =>
  raw
    .prepare(
      `INSERT INTO inbound_emails (id, received_at, thread_id, in_reply_to, replies_suppressed_reason, status)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      T(at),
      over.thread ?? "t1",
      over.irt === undefined ? OURS : over.irt,
      over.suppressed ?? null,
      over.status ?? "awaiting_human"
    );
const send = (
  id: string,
  at: string,
  source: string,
  over: { inbound?: string | null; status?: string } = {}
) =>
  raw
    .prepare(
      `INSERT INTO email_send_ledger (message_id, sent_at, source, status, inbound_email_id) VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      id,
      T(at),
      source,
      over.status ?? "sent",
      over.inbound === undefined ? null : over.inbound
    );

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  raw
    .prepare(`INSERT INTO heartbeat_probes (probe_name, enabled_at) VALUES (?, ?)`)
    .run("owed-human-notice", T("2026-10-20T00:00:00Z"));
  db = drizzle(raw, { schema });
  // A customer wrote, and a person answered on that thread.
  inbound("q1", "2026-11-01T10:00:00Z", { irt: null, status: "replied" });
  send("m1", "2026-11-01T12:00:00Z", "reply:manual", { inbound: "q1" });
});

describe("OPE-1755 owed-human-notice probe", () => {
  it("is registered, owned by OPE-1018, 2h", () => {
    expect(probe.ownerOpe).toBe("OPE-1018");
    expect(probe.expectedWindowHours).toBe(2);
  });

  it("weeks of silence with nothing owed read healthy (the 16-day false red)", async () => {
    send("n0", "2026-11-02T09:00:00Z", "operator-owed-human-notice");
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(true);
  });

  it("a customer answering the person, with no notice after it, starts the clock at arrival", async () => {
    inbound("a1", "2026-11-05T08:00:00Z");
    expect((await probe.lastEvidenceAt(db))?.toISOString()).toBe("2026-11-05T08:00:00.000Z");
  });

  it("the notice after it clears it", async () => {
    inbound("a1", "2026-11-05T08:00:00Z");
    send("n1", "2026-11-05T08:00:15Z", "operator-owed-human-notice");
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(true);
  });

  it("not owed: an automated last send, no header to us, a replay, closed-by-sender, a failed human send, or before arming — with a landmark", async () => {
    // Newest earlier SENT send is an automated ack → nobody asked anything.
    send("ack", "2026-11-03T00:00:00Z", "reply:support-ack", { inbound: "q1" });
    inbound("auto", "2026-11-04T00:00:00Z");
    // A thread with only a FAILED human send.
    inbound("q2", "2026-11-01T10:00:00Z", { thread: "t2", irt: null, status: "replied" });
    send("m2", "2026-11-01T12:00:00Z", "reply:manual", { inbound: "q2", status: "failed" });
    inbound("failed", "2026-11-04T00:00:00Z", { thread: "t2" });
    // Thread t3: a person answered, but the replies below are exempt.
    inbound("q3", "2026-11-01T10:00:00Z", { thread: "t3", irt: null, status: "replied" });
    send("m3", "2026-11-01T12:00:00Z", "reply:manual-gmail", { inbound: "q3" });
    inbound("noheader", "2026-11-04T00:00:00Z", { thread: "t3", irt: "<someone@example.com>" });
    inbound("replay", "2026-11-04T00:01:00Z", { thread: "t3", suppressed: "replay" });
    inbound("closed", "2026-11-04T00:02:00Z", { thread: "t3", status: "closed_by_sender" });
    inbound("prearm", "2026-10-19T00:00:00Z", { thread: "t3" });
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(true);
    // Landmark: one in-scope reply on t3 turns it red.
    inbound("owed", "2026-11-04T00:03:00Z", { thread: "t3" });
    expect((await probe.lastEvidenceAt(db))?.toISOString()).toBe("2026-11-04T00:03:00.000Z");
  });

  it("dormant (enabled_at NULL) never fires", async () => {
    raw.exec(`UPDATE heartbeat_probes SET enabled_at = NULL`);
    inbound("a1", "2026-11-05T08:00:00Z");
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(true);
  });
});
