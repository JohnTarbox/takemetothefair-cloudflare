/**
 * OPE-2017 item 2 — the email-ledger prune is not `undelivered_auth_email`
 * draining.
 *
 * A bounced auth email never leaves the ledger except by age: `outranks()`
 * never downgrades a bounce, and nothing resends or retires one yet. So the
 * 365-day prune (`pruneEmailLedger`) was the queue's only real exit, and the
 * depth-delta fill (OPE-1556) would book each pruned row as a day's outflow,
 * quieting FROZEN for a week every time one crossed the line.
 *
 * Depth now stops at UNDELIVERED_AUTH_AGE_CAP_DAYS (360), and the rows that age
 * past it between two snapshots — still in the ledger then — are subtracted.
 * These tests run the REAL producer and the REAL fill over real tables.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../../db/schema";
import { emailSendLedger, emailDeliveryEvents } from "../../db/schema";
import {
  UNDELIVERED_AUTH_AGE_CAP_DAYS,
  fillDepthDeltaFlow,
  undeliveredAuthEmailFlow,
} from "../queue-drain";

const SCHEMA_SQL = `
  CREATE TABLE email_send_ledger (
    message_id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL, recipient TEXT,
    source TEXT, provider_message_id TEXT, status TEXT NOT NULL DEFAULT 'sent',
    error TEXT, subject TEXT, inbound_email_id TEXT, provider TEXT,
    body_html TEXT, body_text TEXT,
    attachments_json TEXT,
    delivery_status TEXT, delivery_updated_at INTEGER, delivery_detail TEXT
  );
  CREATE TABLE email_delivery_events (
    event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL, status TEXT NOT NULL,
    provider_message_id TEXT, recipient TEXT, sender TEXT, subject TEXT,
    terminal INTEGER, smtp_status_code TEXT, smtp_response TEXT,
    bounce_type TEXT, bounce_classification TEXT, event_timestamp INTEGER,
    received_at INTEGER NOT NULL, ledger_message_id TEXT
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

const NOW = new Date("2027-12-20T07:35:00Z");
const DAY_MS = 86_400_000;
const daysAgo = (d: number) => new Date(NOW.getTime() - d * DAY_MS);

let raw: Database.Database;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;

beforeEach(async () => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
  await db.insert(emailDeliveryEvents).values({
    eventId: "evt-first",
    eventType: "cf.email.sending.message.delivered",
    status: "delivered",
    receivedAt: daysAgo(400),
  });
});

async function bounce(messageId: string, sentDaysAgo: number) {
  await db.insert(emailSendLedger).values({
    messageId,
    sentAt: daysAgo(sentDaysAgo),
    recipient: "someone@example.com",
    source: "auth.register",
    status: "sent",
    provider: "cf-email",
    deliveryStatus: "bounced" as never,
  });
}

function yesterdaysSnapshot(depth: number) {
  raw
    .prepare(
      "INSERT INTO queue_drain_snapshots (queue_name, snapshot_date, depth, inflow_1d, outflow_1d, created_at) VALUES ('undelivered_auth_email', ?, ?, 0, 0, ?)"
    )
    .run(daysAgo(1).toISOString().slice(0, 10), depth, Math.floor(daysAgo(1).getTime() / 1000));
}

describe("undelivered_auth_email — ageing out is not drain (OPE-2017)", () => {
  it("a bounce crossing the age cap overnight is not booked as outflow", async () => {
    // Yesterday: 3 stuck people, one of them 359.5 days old. Today that one is
    // 360.5 days old and out of depth; nobody was helped.
    await bounce("old", UNDELIVERED_AUTH_AGE_CAP_DAYS + 0.5);
    await bounce("a", 10);
    await bounce("b", 12);
    yesterdaysSnapshot(3);

    const produced = await undeliveredAuthEmailFlow(db, NOW);
    expect(produced.depth).toBe(2);
    const row = await fillDepthDeltaFlow(db, produced, NOW);
    expect(row.outflow1d).toBe(0);
  });

  it("still books a real exit as outflow beside an aged-out one", async () => {
    // Yesterday 4 (the old one plus three recent); today only "a" is left. One
    // aged out, so two were real exits.
    await bounce("old", UNDELIVERED_AUTH_AGE_CAP_DAYS + 0.5);
    await bounce("a", 10);
    yesterdaysSnapshot(4);

    const row = await fillDepthDeltaFlow(db, await undeliveredAuthEmailFlow(db, NOW), NOW);
    expect(row.depth).toBe(1);
    expect(row.outflow1d).toBe(2);
  });

  it("the age cap sits inside the email ledger's prune age", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "..", "..", "mcp-server", "src", "queue-consumers.ts"),
      "utf8"
    );
    const m = src.match(/const EMAIL_LEDGER_TTL_MS = (\d+) \* 24 \* 60 \* 60 \* 1000;/);
    expect(m, "EMAIL_LEDGER_TTL_MS declaration not found").not.toBeNull();
    const ttlDays = Number(m![1]);
    expect(ttlDays).toBe(365);
    expect(UNDELIVERED_AUTH_AGE_CAP_DAYS).toBeLessThan(ttlDays);
  });
});
