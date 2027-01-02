// @vitest-environment node
/**
 * OPE-2055 — the spreadsheet/API import stores `dates_confirmed = 1`, so its
 * date citation must land WITH the event INSERT, or a failure in between leaves
 * the confirmed-and-uncited row OPE-2024's uncited sweep downgrades.
 *
 * Real `commitRows` against the MCP suite's full schema. `db.batch` is shimmed
 * as ONE better-sqlite3 transaction (what D1's batch is); the shared sequential
 * shim cannot show a rollback. Failures are injected with SQLite triggers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb } from "../../../../mcp-server/__tests__/setup-db";

/** Set to make the pre-batch duplicate check throw once (a D1 overload, say). */
const failDupCheck = { on: false };
vi.mock("@/lib/duplicates/venue-date-collision", async (orig) => {
  const real = await orig<typeof import("@/lib/duplicates/venue-date-collision")>();
  return {
    ...real,
    detectPossibleDuplicate: async (...a: Parameters<typeof real.detectPossibleDuplicate>) => {
      if (failDupCheck.on) {
        failDupCheck.on = false;
        throw new Error("boom_dupcheck");
      }
      return real.detectPossibleDuplicate(...a);
    },
  };
});
import { parseCsv } from "../spreadsheet";
import { parseRows } from "../rows";
import { commitRows } from "../run";

let raw: Database.Database;
let db: ReturnType<typeof createTestDb>["db"];

const CSV = [
  "Event name,Start date,End date,Daily hours,Venue name,City,State,Booth fee min",
  "Harvest Craft Fair,2027-09-12,2027-09-13,9am-4pm,Grange Hall,Concord,NH,60",
].join("\n");
const ctx = {
  promoterId: "p-joyce",
  fileHash: "h-2055",
  fileName: "season.csv",
  uploadedBy: "u-joyce",
  channel: "portal" as const,
  now: new Date("2026-11-10T22:00:00Z"),
};
const rows = () => parseRows(parseCsv(CSV)).rows;
const commit = () => commitRows(db as never, ctx, rows(), new Set([2]));
const n = (sql: string) => (raw.prepare(sql).get() as { n: number }).n;

/** Rows the uncited sweep would downgrade: confirmed, with no ACTIVE date citation. */
const confirmedUncited = () =>
  n(`SELECT count(*) n FROM events e WHERE e.dates_confirmed = 1 AND NOT EXISTS (
       SELECT 1 FROM event_data_citations c WHERE c.event_id = e.id
         AND c.state = 'active' AND c.field_name IN ('start_date','end_date'))`);
const failOn = (name: string, table: string, when = "1") =>
  raw.exec(
    `CREATE TRIGGER ${name} BEFORE INSERT ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, '${name}'); END;`
  );

beforeEach(() => {
  ({ raw, db } = createTestDb());
  raw.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_event_days_event_date_vendor ON event_days(event_id, date, vendor_only)"
  );
  raw
    .prepare(
      "INSERT INTO users (id, email, role) VALUES ('u-joyce','joyce@example.org','PROMOTER')"
    )
    .run();
  raw
    .prepare(
      "INSERT INTO promoters (id, company_name, slug, user_id, claimed) VALUES ('p-joyce','Joyce','joyce','u-joyce',1)"
    )
    .run();
  (db as unknown as { batch: (s: Array<{ run: () => unknown }>) => Promise<unknown[]> }).batch =
    async (statements) => raw.transaction(() => statements.map((s) => s.run()))();
});
afterEach(() => raw.close());

describe("OPE-2055: import date citations land with the event", () => {
  it("landmark: a clean import stores a confirmed event WITH active start/end citations", async () => {
    const [res] = await commit();
    expect(res.outcome).toBe("created");
    expect(n("SELECT count(*) n FROM events WHERE dates_confirmed = 1")).toBe(1);
    expect(
      n(
        "SELECT count(*) n FROM event_data_citations WHERE state='active' AND field_name IN ('start_date','end_date')"
      )
    ).toBe(2);
    expect(confirmedUncited()).toBe(0);
  });

  it("a date-citation insert that fails leaves NO event (not a confirmed, uncited one)", async () => {
    failOn("boom_cite", "event_data_citations", "NEW.field_name = 'start_date'");
    await expect(commit()).rejects.toThrow(/boom_cite/);
    expect(n("SELECT count(*) n FROM events")).toBe(0);
    expect(confirmedUncited()).toBe(0);
  });

  it("after a failed batch the ledger claim is released, so re-uploading the row creates it", async () => {
    failOn("boom_cite", "event_data_citations", "NEW.field_name = 'start_date'");
    await expect(commit()).rejects.toThrow(/boom_cite/);
    expect(n("SELECT count(*) n FROM promoter_import_rows")).toBe(0);
    raw.exec("DROP TRIGGER boom_cite");
    const [res] = await commit();
    expect(res.outcome).toBe("created");
    expect(n("SELECT count(*) n FROM events")).toBe(1);
    expect(confirmedUncited()).toBe(0);
  });

  it("a throw between the claim and the batch (duplicate check) also releases the claim", async () => {
    failDupCheck.on = true;
    await expect(commit()).rejects.toThrow(/boom_dupcheck/);
    expect(n("SELECT count(*) n FROM events")).toBe(0);
    expect(n("SELECT count(*) n FROM promoter_import_rows")).toBe(0);
    const [res] = await commit();
    expect(res.outcome).toBe("created");
    expect(confirmedUncited()).toBe(0);
  });

  it("a failure AFTER the batch (event days) keeps the event cited and the claim held — no duplicate on re-upload", async () => {
    failOn("boom_days", "event_days");
    await expect(commit()).rejects.toThrow(/boom_days/);
    expect(n("SELECT count(*) n FROM events WHERE dates_confirmed = 1")).toBe(1);
    expect(confirmedUncited()).toBe(0);
    expect(n("SELECT count(*) n FROM promoter_import_rows WHERE event_id IS NOT NULL")).toBe(1);
    raw.exec("DROP TRIGGER boom_days");
    const [again] = await commit();
    expect(again).toMatchObject({ outcome: "skipped", reason: "already_imported" });
    expect(n("SELECT count(*) n FROM events")).toBe(1);
  });
});
