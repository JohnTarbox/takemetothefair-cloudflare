/**
 * OPE-1909 — a depth-delta outflow counts inflow since the prior snapshot was
 * taken, not over a fixed 24h.
 *
 * `outflow = prior.depth + inflow − depth` only balances when `inflow` covers
 * the span since `prior.depth` was measured. When OPE-1690 moved the daily scan
 * from 06:06Z to 07:35Z, the first new snapshot came ~25.5h after the last old
 * one; arrivals in the extra 89 minutes counted in depth but not in inflow, so
 * that day's outflow read low.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../../db/schema";
import { deltaInflowSince, inboundExceptionFlow, persistQueueSnapshots } from "../queue-drain";

const SCHEMA_SQL = `
  CREATE TABLE inbound_emails (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'received',
    flagged_for_review INTEGER NOT NULL DEFAULT 0,
    received_at INTEGER NOT NULL
  );
  CREATE TABLE queue_drain_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_name TEXT NOT NULL,
    snapshot_date TEXT NOT NULL,
    depth INTEGER NOT NULL,
    inflow_1d INTEGER NOT NULL,
    outflow_1d INTEGER,
    drain_ratio_7d REAL,
    created_at INTEGER NOT NULL,
    UNIQUE (queue_name, snapshot_date)
  );
`;

const PRIOR_AT = new Date("2026-12-28T06:06:00Z"); // last scan on the old schedule
const NOW = new Date("2026-12-29T07:35:00Z"); // first scan on the new one, 25.5h later
const sec = (d: Date) => Math.floor(d.getTime() / 1000);

let raw: Database.Database;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let seq = 0;

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
  seq = 0;
});

function snapshot(date: string, depth: number, createdAt: Date | 0) {
  raw
    .prepare(
      "INSERT INTO queue_drain_snapshots (queue_name, snapshot_date, depth, inflow_1d, outflow_1d, created_at) VALUES ('inbound_exceptions', ?, ?, 0, 0, ?)"
    )
    .run(date, depth, createdAt === 0 ? 0 : sec(createdAt));
}

function flagged(receivedAt: Date) {
  seq += 1;
  raw
    .prepare(
      "INSERT INTO inbound_emails (id, status, flagged_for_review, received_at) VALUES (?, 'replied', 1, ?)"
    )
    .run(`r${seq}`, sec(receivedAt));
}

describe("depth-delta outflow window (OPE-1909)", () => {
  it("counts arrivals in the gap beyond 24h as inflow", async () => {
    snapshot("2026-12-28", 0, PRIOR_AT);
    // Two arrivals between 06:06 and 07:35 the day before: inside the gap,
    // outside a fixed 24h window. Both are still open, nothing left the queue.
    flagged(new Date("2026-12-28T06:30:00Z"));
    flagged(new Date("2026-12-28T07:00:00Z"));
    // One arrival inside the last 24h.
    flagged(new Date("2026-12-29T01:00:00Z"));

    const r = await inboundExceptionFlow(db, NOW);
    expect(r.depth).toBe(3); // landmark: all three rows are open
    expect(r.inflow1d).toBe(1); // the reported 24h inflow keeps its meaning
    // 0 + 3 − 3 = 0: nothing drained, and none of the three is lost from inflow.
    expect(r.outflow1d).toBe(0);
  });

  it("books a real close correctly across a >24h gap", async () => {
    flagged(new Date("2026-12-20T00:00:00Z")); // open at the prior snapshot
    snapshot("2026-12-28", 1, PRIOR_AT);
    flagged(new Date("2026-12-28T06:30:00Z")); // arrives in the gap
    flagged(new Date("2026-12-28T07:00:00Z")); // arrives in the gap
    // The old row and one gap arrival are closed by now.
    raw.prepare("UPDATE inbound_emails SET status='expired' WHERE id IN ('r1','r2')").run();

    const r = await inboundExceptionFlow(db, NOW);
    expect(r.depth).toBe(1);
    // 1 + 2 − 1 = 2 closes. A fixed 24h window sees 0 arrivals: 1 + 0 − 1 = 0.
    expect(r.outflow1d).toBe(2);
  });

  it("a gap under 24h counts only since the prior snapshot", async () => {
    const priorAt = new Date("2026-12-29T07:35:00Z");
    const now = new Date("2026-12-30T06:00:00Z"); // 22.4h later
    snapshot("2026-12-29", 1, priorAt);
    flagged(new Date("2026-12-29T07:00:00Z")); // before the prior snapshot: already in its depth
    flagged(new Date("2026-12-29T09:00:00Z")); // after it

    const r = await inboundExceptionFlow(db, now);
    expect(r.depth).toBe(2);
    expect(r.inflow1d).toBe(2);
    // 1 + 1 − 2 = 0. A fixed 24h window double-counts the 07:00 row: 1 + 2 − 2 = 1.
    expect(r.outflow1d).toBe(0);
  });

  it("falls back to 24h when the prior stamp is zero or off its snapshot date", () => {
    const fallback = new Date(NOW.getTime() - 86_400_000);
    expect(deltaInflowSince({ createdAt: new Date(0), snapshotDate: "2026-12-28" }, NOW)).toEqual(
      fallback
    );
    expect(deltaInflowSince({ createdAt: null, snapshotDate: "2026-12-28" }, NOW)).toEqual(
      fallback
    );
    expect(deltaInflowSince({ createdAt: NOW, snapshotDate: "2026-12-29" }, NOW)).toEqual(fallback);
    expect(deltaInflowSince(undefined, NOW)).toEqual(fallback);
    // Landmark: a consistent stamp is used as-is.
    expect(deltaInflowSince({ createdAt: PRIOR_AT, snapshotDate: "2026-12-28" }, NOW)).toEqual(
      PRIOR_AT
    );
  });

  it("a second write the same day moves created_at to the time depth was measured", async () => {
    const first = new Date("2026-12-26T06:06:00Z");
    const second = new Date("2026-12-26T07:35:00Z");
    const row = (depth: number) => ({
      queueName: "inbound_exceptions",
      label: "x",
      href: "x",
      depth,
      inflow7d: 0,
      outflow7d: null,
      inflow14d: 0,
      outflow14d: null,
      oldestOpenAgeHours: null,
      inflow1d: 0,
      outflow1d: null,
      drainRatio7d: null,
    });
    await persistQueueSnapshots(db, [row(5)], first);
    await persistQueueSnapshots(db, [row(4)], second);
    const got = raw
      .prepare(
        "SELECT depth, created_at FROM queue_drain_snapshots WHERE snapshot_date='2026-12-26'"
      )
      .all() as { depth: number; created_at: number }[];
    expect(got).toEqual([{ depth: 4, created_at: sec(second) }]);
  });
});
