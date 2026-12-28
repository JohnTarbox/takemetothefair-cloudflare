/**
 * OPE-1927 — the `inbound-email-event-links` probe (OPE-463), re-armed as OWED WORK.
 *
 * The old probe was "newest link row within 21d". It went red 2026-12-01 → 12-23
 * while the writer was healthy: no email created an event in those 22 days. Prod
 * on 2026-12-28: every email since 11-25 whose event was created after the email
 * arrived has exactly one link (11-25, 11-27, 12-01, 12-23). Every other
 * `resulting_event_id` points at an OLDER event (a match, not a creation).
 *
 * These cases run the probe's REAL evidence query on SQLite and the real silence
 * assessor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import { HEARTBEAT_PROBES, assessHeartbeatSilence } from "@/lib/heartbeat";

const SCHEMA_SQL = `
  CREATE TABLE inbound_emails (id TEXT PRIMARY KEY, received_at INTEGER, resulting_event_id TEXT);
  CREATE TABLE events (id TEXT PRIMARY KEY, created_at INTEGER);
  CREATE TABLE inbound_email_events (
    id TEXT PRIMARY KEY, inbound_email_id TEXT NOT NULL, event_id TEXT NOT NULL, created_at INTEGER NOT NULL
  );
`;
const NAME = "inbound-email-event-links";
const H = 3_600_000;
const probe = HEARTBEAT_PROBES.find((p) => p.name === NAME)!;
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const ENABLED = new Date("2026-09-23T00:00:00Z");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
let seq = 0;

const event = (id: string, at: string) =>
  raw.prepare(`INSERT INTO events (id, created_at) VALUES (?, ?)`).run(id, T(at));
const email = (id: string, at: string, eventId: string | null) =>
  raw
    .prepare(`INSERT INTO inbound_emails (id, received_at, resulting_event_id) VALUES (?, ?, ?)`)
    .run(id, T(at), eventId);
const link = (emailId: string, eventId: string, at: string) =>
  raw
    .prepare(
      `INSERT INTO inbound_email_events (id, inbound_email_id, event_id, created_at) VALUES (?, ?, ?, ?)`
    )
    .run(`l${++seq}`, emailId, eventId, T(at));
const count = (t: string) => (raw.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;

async function verdict(now: Date) {
  vi.setSystemTime(now);
  return assessHeartbeatSilence(
    { probe, enabledAt: ENABLED, lastEvidenceAt: await probe.lastEvidenceAt(db) },
    now
  );
}

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  raw.close();
});

describe("OPE-1927 inbound-email-event-links probe, armed as owed work", () => {
  it("is owned by OPE-463 with a 6h grace window (the 21d yield window is gone)", () => {
    expect(probe.ownerOpe).toBe("OPE-463");
    expect(probe.expectedWindowHours).toBe(6);
  });

  it("the 2026-12-01 → 12-23 quiet stretch is GREEN: no email created an event", async () => {
    // 12-01 creation, linked a second later.
    email("e-1201", "2026-12-01T01:20:03Z", "ev-1201");
    event("ev-1201", "2026-12-01T01:20:36Z");
    link("e-1201", "ev-1201", "2026-12-01T01:20:36Z");
    // Ethereal Markets 12-15: its event came from a feed import on 12-14.
    event("ev-ethereal", "2026-12-14T11:06:03Z");
    email("e-ethereal", "2026-12-15T05:36:24Z", "ev-ethereal");
    // A snapshot replay matched to a January event.
    event("ev-jan", "2026-01-27T21:37:47Z");
    email("snap-1", "2026-12-12T12:20:59Z", "ev-jan");
    expect(count("inbound_email_events")).toBe(1);
    expect(await verdict(new Date("2026-12-22T12:00:00Z"))).toBeNull();
  });

  it("DRIVEN TO FAILURE: an email-created event with no link goes red once 6h old", async () => {
    email("e1", "2026-12-28T00:00:00Z", "ev-1");
    event("ev-1", "2026-12-28T00:00:30Z");
    expect(count("inbound_email_events")).toBe(0);
    expect(await verdict(new Date("2026-12-28T05:00:00Z"))).toBeNull(); // in grace
    const red = await verdict(new Date("2026-12-28T07:00:00Z"));
    expect(red).not.toBeNull();
    expect(red!.priority).toBe("P1");
    expect(red!.firstDetectedAt).toBe("2026-12-28T00:00:30.000Z");
  });

  it("anchors on the OLDEST owed creation; a later good link does not settle it", async () => {
    email("e1", "2026-12-20T00:00:00Z", "ev-1");
    event("ev-1", "2026-12-20T00:00:20Z");
    email("e2", "2026-12-27T00:00:00Z", "ev-2");
    event("ev-2", "2026-12-27T00:00:20Z");
    link("e2", "ev-2", "2026-12-27T00:00:21Z");
    // A second owed creation, newer than e1: the anchor must stay on e1.
    email("e3", "2026-12-26T00:00:00Z", "ev-3");
    event("ev-3", "2026-12-26T00:00:20Z");
    const red = await verdict(new Date(Date.parse("2026-12-27T00:00:00Z") + 12 * H));
    expect(red).not.toBeNull();
    expect(red!.firstDetectedAt).toBe("2026-12-20T00:00:20.000Z");
  });

  it("a re-send matched to the event its twin created and linked owes nothing (prod 2026-10-04)", async () => {
    email("e-first", "2026-10-04T00:42:01Z", "ev-1");
    event("ev-1", "2026-10-04T00:42:45Z");
    link("e-first", "ev-1", "2026-10-04T00:42:46Z");
    email("e-resend", "2026-10-04T00:42:25Z", "ev-1");
    expect(await verdict(new Date("2026-10-05T00:00:00Z"))).toBeNull();
  });

  it("an email later pointed at a NEWER event (held photo, correction) is not a creation", async () => {
    email("e-photo", "2026-12-01T00:00:00Z", "ev-later");
    event("ev-later", "2026-12-20T00:00:00Z");
    expect(await verdict(new Date("2026-12-21T00:00:00Z"))).toBeNull();
  });

  it("a link to a DIFFERENT event does not settle the owed one", async () => {
    email("e1", "2026-12-27T00:00:00Z", "ev-1");
    event("ev-1", "2026-12-27T00:00:20Z");
    link("e1", "ev-other", "2026-12-27T00:00:21Z");
    expect(await verdict(new Date("2026-12-27T12:00:00Z"))).not.toBeNull();
  });

  it("ignores creations older than the 30-day lookback (pre-writer rows stay unlinked)", async () => {
    email("e-old", "2026-09-01T00:00:00Z", "ev-old");
    event("ev-old", "2026-09-01T00:00:20Z");
    expect(await verdict(new Date("2026-12-28T00:00:00Z"))).toBeNull();
  });
});
