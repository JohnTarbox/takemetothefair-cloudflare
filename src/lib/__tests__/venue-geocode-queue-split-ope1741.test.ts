/**
 * OPE-1741 (John's ruling 2026-12-22, option A) — split the unpinned-venue queue.
 *
 * `venues_missing_coords` counts only what the nightly sweep can still pin;
 * parked + FORMER venues move to `venues_geocode_parked` (depth only, never a
 * frozen RED); and `venue-geocode-outcome` goes red when a sweepable venue has
 * waited 7 days, instead of proving only that the cron fired.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "../db/schema";
import { HEARTBEAT_PROBES } from "@/lib/heartbeat";
import {
  VENUES_MISSING_COORDS_REDEFINED_ON,
  venuesGeocodeParkedFlow,
  venuesMissingCoordsFlow,
} from "@/lib/analytics-overview/queue-drain";
import { classifyQueueDrain } from "@/lib/queue-freeze";

const SCHEMA_SQL = `
  CREATE TABLE venues (
    id TEXT PRIMARY KEY, latitude REAL, longitude REAL, status TEXT NOT NULL DEFAULT 'ACTIVE',
    geocode_refusals INTEGER NOT NULL DEFAULT 0, geocode_last_refused_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER
  );
  CREATE TABLE queue_drain_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, queue_name TEXT NOT NULL, snapshot_date TEXT NOT NULL,
    depth INTEGER NOT NULL, inflow_1d INTEGER NOT NULL, outflow_1d INTEGER,
    drain_ratio_7d REAL, created_at INTEGER NOT NULL
  );
`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
const NOW = new Date("2026-12-30T12:00:00Z");
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const DAYS_AGO = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const probe = HEARTBEAT_PROBES.find((p) => p.name === "venue-geocode-outcome")!;
const isNow = (d: Date | null) => d !== null && Math.abs(d.getTime() - Date.now()) < 60_000;

function venue(
  id: string,
  o: {
    created: string;
    updated?: string;
    status?: string;
    refusals?: number;
    refusedAt?: string;
    pinned?: boolean;
  }
) {
  raw
    .prepare(
      `INSERT INTO venues (id, latitude, longitude, status, geocode_refusals, geocode_last_refused_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      o.pinned ? 44.3 : null,
      o.pinned ? -69.7 : null,
      o.status ?? "ACTIVE",
      o.refusals ?? 0,
      o.refusedAt ? T(o.refusedAt) : null,
      T(o.created),
      T(o.updated ?? o.created)
    );
}
const snapshot = (date: string, depth: number) =>
  raw
    .prepare(
      `INSERT INTO queue_drain_snapshots (queue_name, snapshot_date, depth, inflow_1d, outflow_1d, created_at)
       VALUES ('venues_missing_coords', ?, ?, 0, 0, 0)`
    )
    .run(date, depth);

/** A venue the geocoder refused twice and nobody has edited since. */
const parked = (id: string, created: string) =>
  venue(id, { created, updated: created, refusals: 2, refusedAt: DAYS_AGO(1) });

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
});

describe("OPE-1741 — venue-geocode-outcome probe", () => {
  it("is registered, owned, 7 days, P1", () => {
    expect(probe.ownerOpe).toBe("OPE-1741");
    expect(probe.expectedWindowHours).toBe(168);
    expect(probe.priority).toBe("P1");
  });

  it("LANDMARK: an empty work set is healthy now", async () => {
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(true);
  });

  it("parked and FORMER venues, however old, never fire it (the 185-day RED's population)", async () => {
    parked("p1", "2026-05-01T00:00:00Z");
    venue("f1", { created: "2026-05-01T00:00:00Z", status: "FORMER" });
    venue("pinned", { created: "2026-05-01T00:00:00Z", pinned: true });
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(true);
  });

  it("ACCEPTANCE: a sweepable venue left unpinned starts the clock when it entered — red after 7 days", async () => {
    const entered = DAYS_AGO(10);
    venue("stuck", { created: entered });
    const at = await probe.lastEvidenceAt(db);
    expect(at?.toISOString()).toBe(new Date(T(entered) * 1000).toISOString());
    const ageHours = (Date.now() - at!.getTime()) / 3_600_000;
    expect(ageHours).toBeGreaterThan(probe.expectedWindowHours);
  });

  it("a venue refused ONCE (not yet parked) still counts", async () => {
    venue("once", { created: DAYS_AGO(9), refusals: 1, refusedAt: DAYS_AGO(8) });
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(false);
  });

  it("an address edit un-parks a venue and restarts its clock at the edit", async () => {
    const edited = DAYS_AGO(2);
    venue("unparked", {
      created: "2026-05-01T00:00:00Z",
      updated: edited,
      refusals: 2,
      refusedAt: DAYS_AGO(30),
    });
    const at = await probe.lastEvidenceAt(db);
    expect(at?.toISOString()).toBe(new Date(T(edited) * 1000).toISOString());
  });

  it("the seed migration arms exactly this probe, enabled", () => {
    const sql = readFileSync(
      join(process.cwd(), "drizzle/0455_ope1741_venue_geocode_outcome_probe.sql"),
      "utf8"
    );
    expect(sql).toMatch(
      /INSERT INTO heartbeat_probes[\s\S]*'venue-geocode-outcome',\s*unixepoch\(\)/
    );
  });
});

describe("OPE-1741 — the queue split", () => {
  beforeEach(() => {
    parked("p1", "2026-05-01T00:00:00Z");
    parked("p2", "2026-06-01T00:00:00Z");
    venue("f1", { created: "2026-04-01T00:00:00Z", status: "FORMER" });
    venue("new", { created: "2026-12-30T02:00:00Z" });
    venue("pinned", { created: "2026-05-01T00:00:00Z", pinned: true });
  });

  it("venues_missing_coords counts only the sweep's work set", async () => {
    const row = await venuesMissingCoordsFlow(db, NOW);
    expect(row.depth).toBe(1);
    expect(row.oldestOpenAgeHours).toBeCloseTo(10, 5);
  });

  it("venues_geocode_parked counts parked + FORMER, and the frozen alarm skips it", async () => {
    const row = await venuesGeocodeParkedFlow(db, NOW);
    expect(row.queueName).toBe("venues_geocode_parked");
    expect(row.depth).toBe(3);
    expect(row.flowExclusion).toBeTruthy();
    // Old, deep, zero outflow: exactly the shape that froze the old row for
    // 185 days — and it must not freeze this one.
    expect(classifyQueueDrain(row, NOW)).not.toBe("frozen");
  });

  it("together they still account for every unpinned venue", async () => {
    const [a, b] = await Promise.all([
      venuesMissingCoordsFlow(db, NOW),
      venuesGeocodeParkedFlow(db, NOW),
    ]);
    const [{ n }] = raw
      .prepare(`SELECT COUNT(*) n FROM venues WHERE latitude IS NULL AND longitude IS NULL`)
      .all() as Array<{ n: number }>;
    expect(a.depth + b.depth).toBe(n);
  });

  it("a snapshot from before the redefinition never becomes fake outflow", async () => {
    // The 12-22 snapshot counted the old 63; today's depth is 1. Delta'ing
    // across the change would report 62 venues "geocoded".
    snapshot("2026-12-22", 63);
    const row = await venuesMissingCoordsFlow(db, new Date("2026-12-23T12:00:00Z"));
    expect(row.outflow1d).toBeNull();
    expect(row.flowExclusion).toBe("pending snapshot history");
    expect(VENUES_MISSING_COORDS_REDEFINED_ON).toBe("2026-12-23");
  });

  it("a snapshot on/after the redefinition does feed the delta", async () => {
    snapshot("2026-12-29", 2);
    const row = await venuesMissingCoordsFlow(db, NOW);
    expect(row.outflow1d).toBe(2); // 2 yesterday + 1 inflow today − 1 now
  });
});
