/**
 * OPE-1992 — `photo-intake:acked-unstored` counted photos the lane HAD accounted
 * for. The 2027-01-01 P0 read 63; every one of the 63 carried a recorded
 * decision (booth auto-written to a vendor, or a business card applied, proposed
 * or paired) that correctly stores 0 gallery photos. These tests run the REAL
 * query against sqlite, including the one shape that must still fire.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import { SNAP_DECISION_ACTIONS } from "@/lib/snap/status";
import {
  PHOTO_DECISION_ACTIONS,
  assessUnstoredPhotoIntakes,
  loadUnstoredPhotoIntakes,
} from "../photo-intake-reconcile";

const SCHEMA_SQL = `
  CREATE TABLE inbound_emails (
    id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, photos_stored INTEGER
  );
  CREATE TABLE admin_actions (
    id TEXT PRIMARY KEY, action TEXT NOT NULL, target_type TEXT NOT NULL DEFAULT 'inbound_email',
    target_id TEXT NOT NULL, created_at INTEGER
  );
`;

const NOW = new Date("2027-01-01T12:00:00Z");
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

function email(id: string, photosStored: number | null, hoursAgo = 24) {
  raw
    .prepare("INSERT INTO inbound_emails (id, received_at, photos_stored) VALUES (?, ?, ?)")
    .run(id, Math.floor(NOW.getTime() / 1000) - hoursAgo * 3600, photosStored);
}
function action(targetId: string, name: string) {
  raw
    .prepare("INSERT INTO admin_actions (id, action, target_id) VALUES (?, ?, ?)")
    .run(`a${++seq}`, name, targetId);
}

describe("photo-intake:acked-unstored — OPE-1992", () => {
  it("does not count an email whose photos went to a vendor or a card (the 63)", async () => {
    email("booth", 0);
    action("booth", "vendor.photo_autowritten");
    email("card", 0);
    action("card", "vendor.card_applied");
    email("paired", 0);
    action("paired", "vendor.card_paired");
    email("staged", 0);
    action("staged", "vendor.card_proposed");

    const state = await loadUnstoredPhotoIntakes(db);
    expect(state.count).toBe(0);
    expect(assessUnstoredPhotoIntakes(state, NOW)).toBeNull();
  });

  it("STILL FIRES on an acked email with no recorded decision (the OPE-403 defect)", async () => {
    email("lost", 0, 48);
    email("fine", 0);
    action("fine", "vendor.photo_proposed");
    // A decision on a DIFFERENT email must not cover this one.
    action("someone-else", "vendor.card_applied");

    const state = await loadUnstoredPhotoIntakes(db);
    expect(state.count).toBe(1);
    expect(assessUnstoredPhotoIntakes(state, NOW)?.priority).toBe("P0");
  });

  it("an unrelated admin action on the email does not account for its photos", async () => {
    email("x", 0);
    action("x", "photo_intake.repointed");
    expect((await loadUnstoredPhotoIntakes(db)).count).toBe(1);
  });

  it("ignores rows that never ran the attach path (photos_stored NULL)", async () => {
    email("other", null);
    expect((await loadUnstoredPhotoIntakes(db)).count).toBe(0);
  });

  it("accounts for every decision the snap status page knows, so a new one is covered", () => {
    expect(PHOTO_DECISION_ACTIONS.sort()).toEqual(Object.values(SNAP_DECISION_ACTIONS).sort());
    expect(PHOTO_DECISION_ACTIONS.length).toBeGreaterThanOrEqual(9);
  });
});
