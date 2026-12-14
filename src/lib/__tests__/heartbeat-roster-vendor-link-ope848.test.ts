/**
 * OPE-848 — arming the `roster-vendor-link` probe (OPE-847) as an OWED-WORK probe.
 *
 * Prod on 2026-12-14: 25 secondary-page crawls in 81 days, ONE roster hit. There
 * is no inter-arrival distribution to size a window from, so the probe asks the
 * exact question instead: is any crawled roster, for a submission that resolved
 * to an event, still without a `roster-vendor-link` row after 6h?
 *
 * These cases run the probe's REAL evidence query on SQLite and the real silence
 * assessor, and apply the real 0448 migration file, so the failure drive is the
 * shipped artefact going red. Amendment H: each verdict sits beside the row
 * count it was read from.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import { HEARTBEAT_PROBES, assessHeartbeatSilence } from "@/lib/heartbeat";

const SCHEMA_SQL = `
  CREATE TABLE workflow_run_steps (
    id TEXT PRIMARY KEY, instance_id TEXT, workflow_name TEXT,
    inbound_email_id TEXT, step_name TEXT, status TEXT, detail TEXT,
    duration_ms INTEGER, recorded_at INTEGER NOT NULL
  );
  CREATE TABLE inbound_emails (id TEXT PRIMARY KEY, resulting_event_id TEXT);
  CREATE TABLE heartbeat_probes (
    probe_name TEXT PRIMARY KEY, enabled_at INTEGER, note TEXT, updated_at INTEGER
  );
`;
const MIGRATION = readFileSync(
  join(process.cwd(), "drizzle/0448_ope848_arm_roster_vendor_link_probe.sql"),
  "utf8"
);
const NAME = "roster-vendor-link";
const H = 3_600_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
let seq = 0;
const probe = HEARTBEAT_PROBES.find((p) => p.name === NAME)!;
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const ARMED = new Date("2026-12-14T00:00:00Z");

const email = (id: string, eventId: string | null) =>
  raw.prepare(`INSERT INTO inbound_emails (id, resulting_event_id) VALUES (?, ?)`).run(id, eventId);
const step = (emailId: string, name: string, at: string, detail: object = {}, status = "ok") =>
  raw
    .prepare(
      `INSERT INTO workflow_run_steps (id, instance_id, workflow_name, inbound_email_id, step_name, status, detail, recorded_at)
       VALUES (?, 'wf', 'inbound-email', ?, ?, ?, ?, ?)`
    )
    .run(`s${++seq}`, emailId, name, status, JSON.stringify(detail), T(at));
const crawl = (emailId: string, at: string, rosterNames: number, status = "ok") =>
  step(emailId, "secondary-page-crawl", at, { roster_names: rosterNames }, status);
const count = (t: string) => (raw.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;

// The scan evaluates the probe and assesses it at the same moment, and the
// probe's "nothing owed" branch reports that moment. Pin the clock to it so no
// case depends on the day the suite runs.
async function verdict(now: Date) {
  vi.setSystemTime(now);
  return assessHeartbeatSilence(
    { probe, enabledAt: ARMED, lastEvidenceAt: await probe.lastEvidenceAt(db) },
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

describe("OPE-848 roster-vendor-link probe, armed as owed work", () => {
  it("is owned by OPE-847 with a 6h grace window, and the 720h placeholder is gone", () => {
    expect(probe).toBeTruthy();
    expect(probe.ownerOpe).toBe("OPE-847");
    expect(probe.expectedWindowHours).toBe(6);
  });

  it("the prod shape on 2026-12-14 (one hit, linked 10s later) is GREEN", async () => {
    email("e-wakefield", "ev-1");
    crawl("e-wakefield", "2026-12-01T01:20:34Z", 18);
    step("e-wakefield", NAME, "2026-12-01T01:20:44Z", { created: 18 });
    crawl("e-other", "2026-12-09T02:00:31Z", 0);
    expect(count("workflow_run_steps")).toBe(3);
    expect(await verdict(new Date("2026-12-14T01:00:00Z"))).toBeNull();
  });

  it("DRIVEN TO FAILURE: a roster hit with no link row goes red once 6h old", async () => {
    email("e1", "ev-1");
    crawl("e1", "2026-12-14T00:00:00Z", 12);
    expect(count("workflow_run_steps")).toBe(1);
    // Inside the grace window: still in flight, not late.
    expect(await verdict(new Date("2026-12-14T05:00:00Z"))).toBeNull();
    const red = await verdict(new Date("2026-12-14T07:00:00Z"));
    expect(red).not.toBeNull();
    expect(red!.priority).toBe("P1");
    expect(red!.firstDetectedAt).toBe("2026-12-14T00:00:00.000Z");
  });

  it("a SKIPPED link row (OPE-1731's untied-page decline) settles the hit", async () => {
    email("e1", "ev-1");
    crawl("e1", "2026-12-14T00:00:00Z", 12);
    step(
      "e1",
      NAME,
      "2026-12-14T00:00:05Z",
      { reason: "roster-page-not-tied-to-occurrence" },
      "skipped"
    );
    expect(await verdict(new Date(Date.parse("2026-12-14T00:00:00Z") + 48 * H))).toBeNull();
  });

  it("is not owed: zero-name crawls, failed crawls, and submissions with no event", async () => {
    email("e-zero", "ev-1");
    crawl("e-zero", "2026-12-01T00:00:00Z", 0);
    email("e-failed", "ev-2");
    crawl("e-failed", "2026-12-01T00:00:00Z", 5, "failed");
    email("e-noevent", null);
    crawl("e-noevent", "2026-12-01T00:00:00Z", 5);
    expect(count("workflow_run_steps")).toBe(3);
    expect(await verdict(new Date("2026-12-14T00:00:00Z"))).toBeNull();
  });

  it("anchors on the OLDEST owed hit, and a link for one email does not settle another", async () => {
    email("e1", "ev-1");
    email("e2", "ev-2");
    crawl("e1", "2026-12-10T00:00:00Z", 3);
    crawl("e2", "2026-12-12T00:00:00Z", 4);
    step("e2", NAME, "2026-12-12T00:00:10Z");
    const red = await verdict(new Date("2026-12-14T00:00:00Z"));
    expect(red).not.toBeNull();
    expect(red!.firstDetectedAt).toBe("2026-12-10T00:00:00.000Z");
  });

  it("0448 arms only a dormant row, and is a no-op on an empty table", () => {
    raw.exec(MIGRATION);
    expect(count("heartbeat_probes")).toBe(0);
    raw.prepare(`INSERT INTO heartbeat_probes (probe_name, enabled_at) VALUES (?, NULL)`).run(NAME);
    raw
      .prepare(`INSERT INTO heartbeat_probes (probe_name, enabled_at) VALUES ('other', NULL)`)
      .run();
    raw.exec(MIGRATION);
    const rows = raw
      .prepare(`SELECT probe_name, enabled_at FROM heartbeat_probes ORDER BY probe_name`)
      .all() as {
      probe_name: string;
      enabled_at: number | null;
    }[];
    expect(rows.find((r) => r.probe_name === NAME)!.enabled_at).not.toBeNull();
    expect(rows.find((r) => r.probe_name === "other")!.enabled_at).toBeNull();
  });
});
