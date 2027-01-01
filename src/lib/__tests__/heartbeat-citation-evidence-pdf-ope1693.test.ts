/**
 * OPE-1693 step 3 — the `citation-evidence-pdf` probe: red when a post-ship
 * official_website citation has waited more than 7 days for its PDF, or when
 * the capture keeps trying and never stores anything. Runs the probe's REAL
 * evidence query on SQLite and the real silence assessor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import {
  CITATION_EVIDENCE_FAILING_MIN,
  CITATION_EVIDENCE_SHIPPED_AT,
  HEARTBEAT_PROBES,
  assessHeartbeatSilence,
} from "@/lib/heartbeat";

const SCHEMA_SQL = `
  CREATE TABLE event_data_citations (
    id TEXT PRIMARY KEY, event_id TEXT NOT NULL, source_url TEXT NOT NULL,
    source_type TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active',
    evidence_pdf_key TEXT, evidence_attempted_at INTEGER,
    evidence_attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );
`;
const probe = HEARTBEAT_PROBES.find((p) => p.name === "citation-evidence-pdf")!;
const H = 3_600_000;
const T = (d: Date) => Math.floor(d.getTime() / 1000);
const NOW = new Date("2027-01-20T12:00:00Z");
const ago = (h: number) => new Date(NOW.getTime() - h * H);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
let seq = 0;

const cite = (o: {
  created: Date;
  url?: string;
  type?: string;
  state?: string;
  key?: string | null;
  attempted?: Date | null;
  attempts?: number;
}) =>
  raw
    .prepare(
      `INSERT INTO event_data_citations (id, event_id, source_url, source_type, state, evidence_pdf_key, evidence_attempted_at, evidence_attempts, created_at)
       VALUES (?, 'evt', ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      `c${++seq}`,
      o.url ?? `https://p${seq}.org/`,
      o.type ?? "official_website",
      o.state ?? "active",
      o.key ?? null,
      o.attempted ? T(o.attempted) : null,
      o.attempts ?? 0,
      T(o.created)
    );

async function silent() {
  vi.setSystemTime(NOW);
  const v = assessHeartbeatSilence(
    {
      probe,
      enabledAt: CITATION_EVIDENCE_SHIPPED_AT,
      lastEvidenceAt: await probe.lastEvidenceAt(db),
    },
    NOW
  );
  return v !== null;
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

describe("OPE-1693 citation-evidence-pdf probe", () => {
  it("is green with nothing owed, and ignores other source types and pre-ship rows", async () => {
    cite({ created: ago(500), type: "news_article" });
    cite({ created: new Date(CITATION_EVIDENCE_SHIPPED_AT.getTime() - 24 * H) });
    expect(await silent()).toBe(false);
  });

  it("is green while the oldest owed citation is under 7 days old, red past it", async () => {
    cite({ created: ago(100) });
    expect(await silent()).toBe(false);
    cite({ created: ago(170) });
    expect(await silent()).toBe(true);
  });

  it("does not count a captured or given-up citation as owed", async () => {
    cite({ created: ago(200), key: "k", attempted: ago(199), attempts: 1 });
    cite({ created: ago(200), attempted: ago(150), attempts: 3 });
    // One capture in the week, so the all-failing branch stays quiet too.
    cite({ created: ago(10), key: "k2", attempted: ago(9), attempts: 1 });
    expect(await silent()).toBe(false);
  });

  it(`is red when ${CITATION_EVIDENCE_FAILING_MIN}+ pairs were tried this week and none was captured`, async () => {
    for (let i = 0; i < CITATION_EVIDENCE_FAILING_MIN; i++) {
      cite({ created: ago(30), attempted: ago(20), attempts: 3 });
    }
    expect(await silent()).toBe(true);
    // One success in the week clears it.
    cite({ created: ago(30), key: "k", attempted: ago(5), attempts: 1 });
    expect(await silent()).toBe(false);
  });

  it(`stays green with fewer than ${CITATION_EVIDENCE_FAILING_MIN} failures`, async () => {
    for (let i = 0; i < CITATION_EVIDENCE_FAILING_MIN - 1; i++) {
      cite({ created: ago(30), attempted: ago(20), attempts: 3 });
    }
    expect(await silent()).toBe(false);
  });
});
