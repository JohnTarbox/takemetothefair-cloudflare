/**
 * OPE-1903 — the inbound-60d-expiry probe: healthy while nothing is overdue,
 * red once a qualifying row stays open 48h past its 60-day close date, and the
 * clock never starts before enablement (the ship-date backlog is not red).
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "../db/schema";
import { HEARTBEAT_PROBES, assessHeartbeatSilence } from "@/lib/heartbeat";

const MIGRATION = readFileSync(
  join(process.cwd(), "drizzle/0467_ope1903_inbound_60d_expiry_probe.sql"),
  "utf8"
);
const DAY = 86_400_000;
const probe = HEARTBEAT_PROBES.find((p) => p.name === "inbound-60d-expiry")!;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
let n = 0;
const isNow = (d: Date | null) => d !== null && Math.abs(d.getTime() - Date.now()) < 60_000;
const sec = (ms: number) => Math.floor(ms / 1000);

function row(over: {
  ageDays: number;
  status?: string;
  replyKind?: string;
  eventId?: string | null;
}) {
  const id = `r${n++}`;
  raw
    .prepare(
      `INSERT INTO inbound_emails (id, received_at, status, reply_kind, resulting_event_id)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      id,
      sec(Date.now() - over.ageDays * DAY),
      over.status ?? "replied",
      over.replyKind ?? "no-url",
      over.eventId ?? null
    );
  return id;
}
const arm = (msAgo: number) =>
  raw.prepare(`UPDATE heartbeat_probes SET enabled_at = ?`).run(sec(Date.now() - msAgo));
const silence = async () =>
  assessHeartbeatSilence(
    {
      probe,
      enabledAt: new Date(
        (raw.prepare(`SELECT enabled_at FROM heartbeat_probes`).get() as { enabled_at: number })
          .enabled_at * 1000
      ),
      lastEvidenceAt: await probe.lastEvidenceAt(db),
    },
    new Date()
  );

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(`
    CREATE TABLE inbound_emails (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL,
      status TEXT NOT NULL, reply_kind TEXT, resulting_event_id TEXT);
    CREATE TABLE admin_actions (id TEXT PRIMARY KEY, action TEXT NOT NULL, actor_user_id TEXT,
      target_type TEXT NOT NULL, target_id TEXT NOT NULL, payload_json TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE heartbeat_probes (probe_name TEXT PRIMARY KEY, enabled_at INTEGER, note TEXT, updated_at INTEGER);
  `);
  raw.exec(MIGRATION);
  db = drizzle(raw, { schema });
});

describe("OPE-1903 inbound-60d-expiry probe", () => {
  it("the migration seeds exactly this probe, armed, and re-running it changes nothing", () => {
    const before = raw.prepare(`SELECT probe_name, enabled_at FROM heartbeat_probes`).all();
    raw.exec(MIGRATION);
    expect(raw.prepare(`SELECT probe_name, enabled_at FROM heartbeat_probes`).all()).toEqual(
      before
    );
    expect(before).toHaveLength(1);
    expect(
      (before[0] as { probe_name: string; enabled_at: number | null }).enabled_at
    ).not.toBeNull();
  });

  it("nothing overdue: healthy", async () => {
    arm(30 * DAY);
    row({ ageDays: 59 });
    row({ ageDays: 400, status: "awaiting_human" });
    row({ ageDays: 400, eventId: "e1" });
    row({ ageDays: 400, status: "expired" });
    expect(isNow(await probe.lastEvidenceAt(db))).toBe(true);
    expect(await silence()).toBeNull();
  });

  it("the ship-date backlog is not red before the first run (clock starts at enablement)", async () => {
    arm(6 * 3_600_000); // armed 6h ago
    row({ ageDays: 200 });
    expect(await silence()).toBeNull();
  });

  it("goes red when a qualifying row stays open 48h past its due date", async () => {
    arm(30 * DAY);
    row({ ageDays: 63, status: "failed", replyKind: "extract-failed" }); // due 3 days ago
    const red = await silence();
    expect(red).not.toBeNull();
    expect(red!.refKey).toBe("heartbeat:inbound-60d-expiry");
  });

  it("a row due 1 day ago is still within the window", async () => {
    arm(30 * DAY);
    row({ ageDays: 61 });
    expect(await silence()).toBeNull();
  });

  it("a reopened row (it has an inbound.expired audit row) never makes it red", async () => {
    arm(30 * DAY);
    const id = row({ ageDays: 90 });
    raw
      .prepare(
        `INSERT INTO admin_actions VALUES ('a1','inbound.expired',NULL,'inbound_email',?,'{}',?)`
      )
      .run(id, sec(Date.now() - 20 * DAY));
    expect(await silence()).toBeNull();
  });
});
