/**
 * OPE-1556 (reopened by the 2027-01-01 CPI retro) — a queue that reports no
 * outflow of its own gets one from its daily depth change, so the frozen-queue
 * alarm has an input.
 *
 * The retro's acceptance, restated as tests: `outflow_1d` is non-NULL on the
 * three queues that had none (promoter_needs_enrichment, undelivered_auth_email,
 * venues_geocode_parked), and the frozen RED fires on a deliberately frozen one.
 * Every assertion runs the REAL `fillDepthDeltaFlow` over rows read from a
 * real `queue_drain_snapshots` table, and the alarm verdict comes from the real
 * `assessQueueFreeze`.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../../db/schema";
import {
  DEPTH_DELTA_WINDOW_7D,
  fillDepthDeltaFlow,
  persistQueueSnapshots,
  toQueueDrainTileRow,
  type QueueDrainRow,
} from "../queue-drain";
import { assessQueueFreeze } from "@/lib/queue-freeze";

const SCHEMA_SQL = `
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

const NOW = new Date("2027-01-10T07:35:00Z");
const DAY_MS = 86_400_000;
const dayBefore = (n: number) => new Date(NOW.getTime() - n * DAY_MS).toISOString().slice(0, 10);

let raw: Database.Database;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
});

function snapshot(queue: string, daysAgo: number, depth: number, outflow1d: number | null) {
  raw
    .prepare(
      "INSERT INTO queue_drain_snapshots (queue_name, snapshot_date, depth, inflow_1d, outflow_1d, created_at) VALUES (?, ?, ?, 0, ?, ?)"
    )
    .run(
      queue,
      dayBefore(daysAgo),
      depth,
      outflow1d,
      Math.floor(NOW.getTime() / 1000) - daysAgo * 86400
    );
}

/** The shape `promoterNeedsEnrichmentFlow` and `undeliveredAuthEmailFlow` return today. */
function unmeasuredRow(queueName: string, depth: number, inflow1d = 0): QueueDrainRow {
  const reason = "exit is an untimestamped status flip";
  return {
    queueName,
    label: queueName,
    href: "/admin/analytics#queue-drain",
    depth,
    inflow7d: inflow1d,
    outflow7d: null,
    inflow14d: inflow1d,
    outflow14d: null,
    oldestOpenAgeHours: null,
    inflow1d,
    outflow1d: null,
    drainRatio7d: null,
    unmeasured: { flows: reason },
    flowExclusion: reason,
  };
}

describe("fillDepthDeltaFlow — OPE-1556", () => {
  it("measures outflow_1d from yesterday's depth on the first day after the fix", async () => {
    // December's shape: every prior snapshot has NULL outflow; depth fell 250 → 247.
    for (let i = 1; i <= 10; i++) snapshot("promoter_needs_enrichment", i, 250, null);

    const row = await fillDepthDeltaFlow(db, unmeasuredRow("promoter_needs_enrichment", 247), NOW);

    expect(row.outflow1d).toBe(3);
    // No measured history yet, so no 7-day sum and a DECLARED pending reason.
    expect(row.outflow7d).toBeNull();
    expect(row.flowExclusion).toMatch(/pending snapshot history.*0 of 6/);
    expect(assessQueueFreeze(row, NOW)).toBeNull();
  });

  it("adds the day's recorded arrivals before subtracting (depth 7, one new bounce, still 7 ⇒ 1 left)", async () => {
    snapshot("undelivered_auth_email", 1, 7, null);
    const row = await fillDepthDeltaFlow(db, unmeasuredRow("undelivered_auth_email", 7, 1), NOW);
    expect(row.outflow1d).toBe(1);
  });

  it("never reports negative outflow when the queue grew", async () => {
    snapshot("promoter_needs_enrichment", 1, 240, null);
    const row = await fillDepthDeltaFlow(db, unmeasuredRow("promoter_needs_enrichment", 247), NOW);
    expect(row.outflow1d).toBe(0);
  });

  it("FIRES FROZEN on a deliberately frozen queue once a full week is measured", async () => {
    // The undelivered-auth shape: 7 people, flat, nothing lowers the depth.
    for (let i = 1; i <= DEPTH_DELTA_WINDOW_7D; i++) snapshot("undelivered_auth_email", i, 7, 0);

    const row = await fillDepthDeltaFlow(db, unmeasuredRow("undelivered_auth_email", 7), NOW);

    expect(row.outflow1d).toBe(0);
    expect(row.outflow7d).toBe(0);
    expect(row.flowExclusion).toBeUndefined();
    expect(row.unmeasured?.flows).toBeUndefined();
    expect(assessQueueFreeze(row, NOW)?.title).toMatch(/7 open, 0 closed in 7d \(frozen\)/);
  });

  it("does not fire when the measured week shows drain", async () => {
    for (let i = 1; i <= DEPTH_DELTA_WINDOW_7D; i++)
      snapshot("promoter_needs_enrichment", i, 260 - i, 4);
    const row = await fillDepthDeltaFlow(db, unmeasuredRow("promoter_needs_enrichment", 250), NOW);
    expect(row.outflow7d).toBe(DEPTH_DELTA_WINDOW_7D * 4 + row.outflow1d!);
    expect(assessQueueFreeze(row, NOW)).toBeNull();
  });

  it("will not sum a window with an unmeasured day in it", async () => {
    for (let i = 1; i <= DEPTH_DELTA_WINDOW_7D; i++)
      snapshot("promoter_needs_enrichment", i, 250, i === 4 ? null : 0);
    const row = await fillDepthDeltaFlow(db, unmeasuredRow("promoter_needs_enrichment", 250), NOW);
    expect(row.outflow7d).toBeNull();
    expect(row.flowExclusion).toMatch(/3 of 6 prior days/);
  });

  it("keeps the producer's own declaration on a queue's very first day", async () => {
    const row = await fillDepthDeltaFlow(db, unmeasuredRow("venues_geocode_parked", 60), NOW);
    expect(row.outflow1d).toBeNull();
    expect(row.flowExclusion).toMatch(/untimestamped/);
  });

  it("leaves a queue that measures its own outflow untouched", async () => {
    snapshot("event_discrepancies", 1, 999, 5);
    const own = { ...unmeasuredRow("event_discrepancies", 10), outflow1d: 2, outflow7d: 9 };
    expect(await fillDepthDeltaFlow(db, own, NOW)).toBe(own);
  });

  it("an alarm-exempt queue is measured but never RED (venues_geocode_parked, OPE-1741)", async () => {
    for (let i = 1; i <= DEPTH_DELTA_WINDOW_7D; i++) snapshot("venues_geocode_parked", i, 63, 0);
    const row = await fillDepthDeltaFlow(
      db,
      {
        ...unmeasuredRow("venues_geocode_parked", 63),
        alarmExemption: "only a person can move these",
      },
      NOW
    );
    expect(row.outflow1d).toBe(0);
    expect(row.outflow7d).toBe(0);
    expect(assessQueueFreeze(row, NOW)).toBeNull();
    // …and without the exemption the same measured row IS frozen.
    expect(assessQueueFreeze({ ...row, alarmExemption: undefined }, NOW)?.title).toMatch(/frozen/);
  });

  it("the filled value is what the snapshot writer stores (the column the retro reads)", async () => {
    snapshot("promoter_needs_enrichment", 1, 250, null);
    const row = await fillDepthDeltaFlow(db, unmeasuredRow("promoter_needs_enrichment", 247), NOW);
    await persistQueueSnapshots(db, [row], NOW);
    const stored = raw
      .prepare(
        "SELECT outflow_1d FROM queue_drain_snapshots WHERE queue_name='promoter_needs_enrichment' AND snapshot_date=?"
      )
      .get(NOW.toISOString().slice(0, 10)) as { outflow_1d: number | null };
    expect(stored.outflow_1d).toBe(3);
  });
});

describe("fillDepthDeltaFlow — a second scan in one day (independent review, PR #2067)", () => {
  // Day D's row was rewritten by a hand-run scan at 20:00, so its depth already
  // includes a bounce sent at 10:00. Today's fixed-24h inflow1d would count that
  // bounce again and invent one exit, silencing FROZEN for a week.
  function handRunPrior(queue: string, depth: number) {
    const createdAt = Math.floor(NOW.getTime() / 1000) - Math.round(11.5 * 3600);
    raw
      .prepare(
        "INSERT INTO queue_drain_snapshots (queue_name, snapshot_date, depth, inflow_1d, outflow_1d, created_at) VALUES (?, ?, ?, 0, NULL, ?)"
      )
      .run(queue, dayBefore(1), depth, createdAt);
  }

  it("counts arrivals only since the prior snapshot was measured", async () => {
    handRunPrior("undelivered_auth_email", 8);
    const seen: Date[] = [];
    const row = {
      ...unmeasuredRow("undelivered_auth_email", 8, 1),
      countArrivalsSince: async (since: Date) => {
        seen.push(since);
        return 0; // the 10:00 bounce is before the 20:00 re-run
      },
    };
    const out = await fillDepthDeltaFlow(db, row, NOW);
    expect(out.outflow1d).toBe(0);
    expect(seen[0].getTime()).toBe(
      Math.floor(NOW.getTime() / 1000) * 1000 - Math.round(11.5 * 3600) * 1000
    );
  });

  it("without an arrivals counter, drops the arrival term rather than double-count", async () => {
    handRunPrior("venues_geocode_parked", 8);
    const out = await fillDepthDeltaFlow(db, unmeasuredRow("venues_geocode_parked", 8, 1), NOW);
    expect(out.outflow1d).toBe(0);
  });
});

describe("fillDepthDeltaFlow respects a producer's redefined-on gate — OPE-2017", () => {
  // The inbound_exceptions / venues_missing_coords shape on the day after a
  // redefinition: the producer found no snapshot on or after its gate, so it
  // returned outflow1d null and "pending snapshot history". The OLD population
  // (63 venues, 12-22's definition) is still in the table. Reading it would book
  // 63 → 5 as 58 venues geocoded in one day, and carry that in outflow7d for two
  // weeks — a stalled queue reading as draining (the OPE-1907 fault).
  function gatedRow(queueName: string, depth: number, redefinedOn: string): QueueDrainRow {
    return {
      ...unmeasuredRow(queueName, depth),
      unmeasured: undefined,
      flowExclusion: "pending snapshot history",
      flowRedefinedOn: redefinedOn,
    };
  }

  it("does not fill from snapshots older than the gate", async () => {
    for (let i = 1; i <= 10; i++) snapshot("venues_missing_coords", i, 63, 0);
    const row = await fillDepthDeltaFlow(
      db,
      gatedRow("venues_missing_coords", 5, dayBefore(0)),
      NOW
    );
    expect(row.outflow1d).toBeNull();
    expect(row.outflow7d).toBeNull();
    expect(row.flowExclusion).toBe("pending snapshot history");
  });

  it("fills only from snapshots on or after the gate", async () => {
    // Old definition 3–10 days ago at 63; new definition from 2 days ago at 6.
    for (let i = 3; i <= 10; i++) snapshot("venues_missing_coords", i, 63, 0);
    snapshot("venues_missing_coords", 2, 6, null);
    snapshot("venues_missing_coords", 1, 6, null);
    const row = await fillDepthDeltaFlow(
      db,
      gatedRow("venues_missing_coords", 5, dayBefore(2)),
      NOW
    );
    expect(row.outflow1d).toBe(1);
    // Two measured-population days only, so no 7-day sum and it says so.
    expect(row.outflow7d).toBeNull();
    expect(row.flowExclusion).toMatch(/pending snapshot history.*0 of 6/);
  });

  it("both gated producers declare their gate on the row", () => {
    const src = readFileSync(join(__dirname, "..", "queue-drain.ts"), "utf8");
    expect(src).toMatch(/flowRedefinedOn: INBOUND_EXCEPTIONS_REDEFINED_ON,/);
    expect(src).toMatch(/flowRedefinedOn: VENUES_MISSING_COORDS_REDEFINED_ON,/);
  });
});

describe("the tile says why a measured queue never alarms — OPE-2017 item 3", () => {
  it("carries alarmExemption to the tile row once flows are measured", async () => {
    for (let i = 1; i <= DEPTH_DELTA_WINDOW_7D; i++) snapshot("venues_geocode_parked", i, 63, 0);
    const reason = "only a person can move these";
    const row = await fillDepthDeltaFlow(
      db,
      { ...unmeasuredRow("venues_geocode_parked", 63), alarmExemption: reason },
      NOW
    );
    // Measured now, so the old "flows not measured" text is gone…
    expect(row.unmeasured?.flows).toBeUndefined();
    const tile = toQueueDrainTileRow(row, NOW, {});
    // …and the tile still has the reason, and no red.
    expect(tile.alarmExemption).toBe(reason);
    expect(tile.drainState).toBeNull();
    expect(tile.frozen).toBe(false);
  });

  it("the admin tile renders it", () => {
    const page = readFileSync(
      join(__dirname, "..", "..", "..", "app", "admin", "analytics", "page.tsx"),
      "utf8"
    );
    expect(page).toMatch(/\{q\.alarmExemption && \(/);
    expect(page).toMatch(/never alarms: \{q\.alarmExemption\}/);
  });
});

describe("gatherQueueFlows applies the fallback to every queue — OPE-1556 creation path", () => {
  it("calls fillDepthDeltaFlow over the whole gathered list, not per named queue", () => {
    // The retro's third specimen (venues_geocode_parked) was a queue created AFTER
    // the first fix. So the fallback must sit on the list, where a new spec is
    // covered without anyone remembering it. Anchored on the call, not the name,
    // so the import line cannot satisfy it.
    const src = readFileSync(join(__dirname, "..", "queue-drain.ts"), "utf8");
    const body = src.slice(
      src.indexOf("export async function gatherQueueFlows("),
      src.indexOf("export const DEPTH_DELTA_WINDOW_7D")
    );
    expect(body.length).toBeGreaterThan(1000);
    expect(body).toMatch(
      /mapWithConcurrency\(rows, QUEUE_FLOW_CONCURRENCY, \(row\) =>\s*fillDepthDeltaFlow\(db, row, now\)/
    );
  });
});
