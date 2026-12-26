/**
 * OPE-1907 item 3 — the inbound-exceptions depth counts OPEN flagged rows only.
 *
 * A rejected row, or one the 60-day pass closed (OPE-1903, status 'expired'),
 * keeps flagged_for_review = 1 because nothing clears the flag on disposal. The
 * review of PR #2020 counted 8 such rows over 60 days old in prod on 2026-12-26.
 * Depth must drop them; inflow still counts every flagged arrival, so a close
 * reads as outflow through the depth delta.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../../db/schema";
import { inboundExceptionFlow } from "../queue-drain";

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
    created_at INTEGER NOT NULL
  );
`;

const NOW = new Date("2026-12-26T06:00:00Z");
const DAY = 86_400_000;
const secsAgo = (days: number) => Math.floor((NOW.getTime() - days * DAY) / 1000);

let raw: Database.Database;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
});

let seq = 0;
function row(status: string, flagged: 0 | 1, daysAgo: number) {
  seq += 1;
  raw
    .prepare(
      "INSERT INTO inbound_emails (id, status, flagged_for_review, received_at) VALUES (?, ?, ?, ?)"
    )
    .run(`r${seq}`, status, flagged, secsAgo(daysAgo));
}

describe("inboundExceptionFlow depth (OPE-1907 item 3)", () => {
  it("drops expired and rejected flagged rows from depth, keeps open ones", async () => {
    row("replied", 1, 90); // open, old
    row("failed", 1, 3); // open, recent
    row("expired", 1, 90); // closed by the 60-day pass
    row("rejected", 1, 90); // rejected by a person
    row("salvaged", 1, 2); // disposed, recent
    row("replied", 0, 1); // not flagged at all

    const r = await inboundExceptionFlow(db, NOW);
    expect(r.queueName).toBe("inbound_exceptions");
    // Positive landmark: 5 flagged rows examined, 2 still open.
    expect(r.depth).toBe(2);
    // Inflow still counts every flagged arrival, disposed or not.
    expect(r.inflow7d).toBe(2);
  });

  it("a close shows up as outflow through the depth delta", async () => {
    row("replied", 1, 90);
    row("replied", 1, 90);
    // Yesterday's snapshot saw both open.
    raw
      .prepare(
        "INSERT INTO queue_drain_snapshots (queue_name, snapshot_date, depth, inflow_1d, outflow_1d, created_at) VALUES ('inbound_exceptions', '2026-12-25', 2, 0, 0, 0)"
      )
      .run();
    raw.prepare("UPDATE inbound_emails SET status='expired' WHERE id = ?").run(`r${seq}`);

    const r = await inboundExceptionFlow(db, NOW);
    expect(r.depth).toBe(1);
    expect(r.outflow1d).toBe(1);
  });
});
