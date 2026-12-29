/**
 * OPE-1938 — the D1 side of the monthly AI-referral count: outbound ticket +
 * application clicks grouped by UTC month and trafficSource, synthetic rows and
 * other event names excluded. Run against real SQLite so the JSON / strftime
 * SQL is exercised, not mocked.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../../db/schema";
import { readOutboundClicksBySourceMonth } from "../ai-referrals-read";
import { groupAiReferralsByMonth } from "../ai-referrals";

type Db = Parameters<typeof readOutboundClicksBySourceMonth>[0];

let raw: InstanceType<typeof Database>;
let db: Db;

const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function insert(id: string, name: string, iso: string, props: Record<string, unknown>) {
  raw
    .prepare(
      "INSERT INTO analytics_events (id, event_name, event_category, timestamp, properties, source) VALUES (?, ?, 'conversion', ?, ?, 'client_beacon')"
    )
    .run(id, name, secs(iso), JSON.stringify(props));
}

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(`CREATE TABLE analytics_events (
    id TEXT PRIMARY KEY, event_name TEXT NOT NULL, event_category TEXT NOT NULL,
    timestamp INTEGER NOT NULL, properties TEXT DEFAULT '{}', user_id TEXT, source TEXT
  );`);
  db = drizzle(raw, { schema }) as unknown as Db;

  insert("a", "outbound_ticket_click", "2026-11-03T10:00:00Z", { trafficSource: "chatgpt.com" });
  insert("b", "outbound_ticket_click", "2026-11-30T23:59:00Z", { trafficSource: "chatgpt.com" });
  insert("c", "outbound_application_click", "2026-12-01T00:00:30Z", {
    trafficSource: "perplexity",
  });
  insert("d", "outbound_ticket_click", "2026-12-02T00:00:00Z", { trafficSource: "google" });
  // Excluded: synthetic, other event names, no source, before the window.
  insert("e", "outbound_ticket_click", "2026-12-02T00:00:00Z", {
    trafficSource: "chatgpt.com",
    synthetic: true,
  });
  insert("f", "outbound_ticket_click_scanner", "2026-12-02T00:00:00Z", {
    trafficSource: "chatgpt.com",
  });
  insert("g", "filter_applied", "2026-12-02T00:00:00Z", { trafficSource: "chatgpt.com" });
  insert("h", "outbound_ticket_click", "2026-12-02T00:00:00Z", {});
  insert("i", "outbound_ticket_click", "2026-10-31T23:59:59Z", { trafficSource: "claude.ai" });
});

describe("OPE-1938 readOutboundClicksBySourceMonth", () => {
  it("groups by UTC month and source, excluding synthetic / non-outbound / unsourced / old rows", async () => {
    const rows = await readOutboundClicksBySourceMonth(db, new Date("2026-11-01T00:00:00Z"));
    const sorted = [...rows].sort((a, b) =>
      `${a.month}${a.source}`.localeCompare(`${b.month}${b.source}`)
    );
    expect(sorted).toEqual([
      { month: "2026-11", source: "chatgpt.com", clicks: 2 },
      { month: "2026-12", source: "google", clicks: 1 },
      { month: "2026-12", source: "perplexity", clicks: 1 },
    ]);

    const grouped = groupAiReferralsByMonth({
      months: ["2026-11", "2026-12"],
      visitorRows: null,
      clickRows: rows,
    });
    expect(grouped.map((m) => [m.month, m.clicks])).toEqual([
      ["2026-11", 2],
      ["2026-12", 1],
    ]);
  });
});
