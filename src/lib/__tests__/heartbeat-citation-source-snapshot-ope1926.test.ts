/**
 * OPE-1926 — the `citation-source-snapshot` probe (OPE-838), re-armed as OWED WORK.
 *
 * The old probe was "newest hashed citation within 504h". It went red 2026-12-01
 * → 12-28 while the writer was healthy. Prod on 2026-12-28, since the first
 * hashed row (2026-09-19): email-created events extracted from a fetched page had
 * a hashed citation every time (`ai` 15/15, `json-ld` 1/1). `free-text` 0/8 is
 * correct, because no page was fetched. The 12-23 creation was free-text.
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
  CREATE TABLE inbound_emails (
    id TEXT PRIMARY KEY, received_at INTEGER, resulting_event_id TEXT, extraction_method TEXT
  );
  CREATE TABLE events (id TEXT PRIMARY KEY, created_at INTEGER);
  CREATE TABLE event_data_citations (
    id TEXT PRIMARY KEY, event_id TEXT NOT NULL, source_content_hash TEXT, created_at INTEGER
  );
`;
const NAME = "citation-source-snapshot";
const H = 3_600_000;
const probe = HEARTBEAT_PROBES.find((p) => p.name === NAME)!;
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const ENABLED = new Date("2026-09-10T00:00:00Z");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
let seq = 0;

/** An email that created an event `secs` after it arrived. */
const created = (
  emailId: string,
  eventId: string,
  at: string,
  method: string | null,
  secs = 30
) => {
  raw
    .prepare(
      `INSERT INTO inbound_emails (id, received_at, resulting_event_id, extraction_method) VALUES (?, ?, ?, ?)`
    )
    .run(emailId, T(at), eventId, method);
  raw.prepare(`INSERT INTO events (id, created_at) VALUES (?, ?)`).run(eventId, T(at) + secs);
};
const cite = (eventId: string, hash: string | null, at: string) =>
  raw
    .prepare(
      `INSERT INTO event_data_citations (id, event_id, source_content_hash, created_at) VALUES (?, ?, ?, ?)`
    )
    .run(`c${++seq}`, eventId, hash, T(at));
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

describe("OPE-1926 citation-source-snapshot probe, armed as owed work", () => {
  it("is owned by OPE-838 with a 6h grace window (the 504h yield window is gone)", () => {
    expect(probe.ownerOpe).toBe("OPE-838");
    expect(probe.expectedWindowHours).toBe(6);
  });

  it("the 2026-12-01 → 12-28 stretch is GREEN: the only creation was free-text", async () => {
    created("e-1201", "ev-1201", "2026-12-01T01:20:03Z", "ai");
    cite("ev-1201", "abc", "2026-12-01T01:20:36Z");
    created("e-1223", "ev-1223", "2026-12-23T03:19:43Z", "free-text");
    expect(count("event_data_citations")).toBe(1);
    expect(await verdict(new Date("2026-12-28T00:00:00Z"))).toBeNull();
  });

  it("DRIVEN TO FAILURE: a fetched-page creation with no hashed citation goes red after 6h", async () => {
    created("e1", "ev-1", "2026-12-28T00:00:00Z", "ai");
    cite("ev-1", null, "2026-12-28T00:00:31Z"); // a citation, but no snapshot
    expect(await verdict(new Date("2026-12-28T05:00:00Z"))).toBeNull(); // in grace
    const red = await verdict(new Date("2026-12-28T07:00:00Z"));
    expect(red).not.toBeNull();
    expect(red!.priority).toBe("P1");
    expect(red!.firstDetectedAt).toBe("2026-12-28T00:00:30.000Z");
  });

  it("json-ld is owed too; free-text and an unknown method are not", async () => {
    created("e-free", "ev-free", "2026-12-27T00:00:00Z", "free-text");
    created("e-null", "ev-null", "2026-12-27T00:00:00Z", null);
    expect(await verdict(new Date("2026-12-27T12:00:00Z"))).toBeNull();
    created("e-jsonld", "ev-jsonld", "2026-12-27T00:00:00Z", "json-ld");
    expect(await verdict(new Date("2026-12-27T12:00:00Z"))).not.toBeNull();
  });

  it("a match to an OLDER event owes nothing (the email did not create it)", async () => {
    // Event two days older than the email: inside the 30-day lookback.
    created("e-match", "ev-old", "2026-12-27T00:00:00Z", "ai", -2 * 24 * 3600);
    expect(await verdict(new Date("2026-12-27T12:00:00Z"))).toBeNull();
  });

  it("an email later pointed at a NEWER event (held photo, correction) is not a creation", async () => {
    created("e-photo", "ev-later", "2026-12-01T00:00:00Z", "ai", 19 * 24 * 3600);
    expect(await verdict(new Date("2026-12-21T00:00:00Z"))).toBeNull();
  });

  it("anchors on the OLDEST owed creation; a later snapshot does not settle it", async () => {
    created("e1", "ev-1", "2026-12-20T00:00:00Z", "ai");
    created("e2", "ev-2", "2026-12-25T00:00:00Z", "ai");
    created("e3", "ev-3", "2026-12-26T00:00:00Z", "ai");
    cite("ev-3", "def", "2026-12-26T00:00:31Z");
    const red = await verdict(new Date(Date.parse("2026-12-26T00:00:00Z") + 12 * H));
    expect(red).not.toBeNull();
    expect(red!.firstDetectedAt).toBe("2026-12-20T00:00:30.000Z");
  });

  it("ignores creations older than the 30-day lookback", async () => {
    created("e-old", "ev-old", "2026-09-01T00:00:00Z", "ai");
    expect(await verdict(new Date("2026-12-28T00:00:00Z"))).toBeNull();
  });
});
