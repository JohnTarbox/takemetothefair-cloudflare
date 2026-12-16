/**
 * OPE-1821 — the "we projected these dates" notice, through the REAL public
 * query.
 *
 * `shouldShowProjectedDateCopy` was well tested with hand-built objects that
 * carried `ingestionMethod`. The public projection stopped selecting that
 * column (OPE-1387), every unit test stayed green, and the notice vanished from
 * production. So these rows go through `eventJoinProjection` itself.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { eq, getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { events, promoters, venues } from "@/lib/db/schema";
import {
  eventJoinProjection,
  eventVenueJoinProjection,
  toPublicEvent,
  type PublicEvent,
} from "@/lib/db/event-join-projection";
import { hasDerivedDate, shouldShowProjectedDateCopy } from "@/lib/events/derived-date";

let raw: InstanceType<typeof Database>;

const ddl = (t: SQLiteTable) =>
  `CREATE TABLE ${getTableName(t)} (${Object.values(getTableColumns(t))
    .map((c) => `"${c.name}"`)
    .join(", ")})`;

type Seed = {
  id: string;
  method: string | null;
  from: string | null;
  confirmed: 0 | 1;
  undated?: true;
};
const SEEDS: Array<Seed & { notice: boolean }> = [
  { id: "annual", method: "annual_rollover", from: null, confirmed: 0, notice: true },
  { id: "auto", method: "auto_rollover", from: "prior", confirmed: 0, notice: true },
  { id: "manual", method: "manual_rollover", from: null, confirmed: 0, notice: true },
  // Relabelled by a later source edit; the lineage still says projected.
  { id: "lineage", method: "direct_scrape", from: "prior", confirmed: 0, notice: true },
  { id: "confirmed", method: "annual_rollover", from: null, confirmed: 1, notice: false },
  { id: "ordinary", method: "web_research", from: null, confirmed: 0, notice: false },
  { id: "blank", method: null, from: "", confirmed: 0, notice: false },
  // OPE-1823: rolled forward with no date at all, so no date was projected.
  { id: "undated", method: null, from: "prior", confirmed: 0, undated: true, notice: false },
];

beforeEach(() => {
  raw = new Database(":memory:");
  for (const t of [events, venues, promoters]) raw.exec(ddl(t));
  const ins = raw.prepare(
    "INSERT INTO events (id, ingestion_method, rolled_from_event_id, dates_confirmed, start_date) VALUES (?,?,?,?,?)"
  );
  for (const s of SEEDS)
    ins.run(s.id, s.method, s.from, s.confirmed, s.undated ? null : 1818244800);
});

describe("OPE-1821 — projected-date notice survives the public projection", () => {
  it.each(SEEDS)("$id → notice $notice", ({ id, notice, method, from }) => {
    const db = drizzle(raw);
    const full = db
      .select(eventJoinProjection)
      .from(events)
      .leftJoin(venues, eq(events.venueId, venues.id))
      .leftJoin(promoters, eq(events.promoterId, promoters.id))
      .where(eq(events.id, id))
      .all();
    const lite = db
      .select(eventVenueJoinProjection)
      .from(events)
      .leftJoin(venues, eq(events.venueId, venues.id))
      .where(eq(events.id, id))
      .all();
    expect(full).toHaveLength(1);
    expect(lite).toHaveLength(1);

    for (const { events: ev } of [full[0], lite[0]]) {
      expect(shouldShowProjectedDateCopy(ev)).toBe(notice);
      // The SQL and the TypeScript predicate must give the same answer.
      expect(ev.datesProjected).toBe(
        hasDerivedDate({ ingestionMethod: method, rolledFromEventId: from })
      );
      expect(ev).not.toHaveProperty("ingestionMethod");
      expect(ev).not.toHaveProperty("rolledFromEventId");
    }
  });

  it("toPublicEvent carries the answer from a full row without the private columns", () => {
    const row = { id: "x", ingestionMethod: "annual_rollover" } as unknown as PublicEvent;
    const out = toPublicEvent(row);
    expect(shouldShowProjectedDateCopy(out)).toBe(true);
    expect(out).not.toHaveProperty("ingestionMethod");
  });
});
