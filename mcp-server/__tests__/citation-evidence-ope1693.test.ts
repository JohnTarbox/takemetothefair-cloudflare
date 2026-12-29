/**
 * OPE-1693 step 3 — the nightly citation-evidence PDF capture, against the
 * test DDL for event_data_citations. The browser and the bucket are fakes that
 * record their calls; nothing touches the network.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import type { SnapshotOutcome } from "@takemetothefair/site-fetch";
import { createTestDb } from "./setup-db.js";
import {
  EVIDENCE_FORMATS,
  EVIDENCE_LOOKBACK_DAYS,
  readCitationEvidence,
  runCitationEvidenceCapture,
  selectOwedPairs,
} from "../src/citations/evidence-capture.js";

let raw: Database.Database;
const NOW = new Date("2026-12-30T08:30:00Z");
const secs = (d: Date) => Math.floor(d.getTime() / 1000);
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86400_000);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]); // "%PDF-1"
const PDF_B64 = btoa(String.fromCharCode(...PDF_BYTES));

/**
 * Minimal D1 over better-sqlite3: prepare → bind → all / first / run. D1 binds
 * `?1`-style numbered parameters positionally; better-sqlite3 binds them as
 * named keys, so the shim passes `{1: a, 2: b, …}`.
 */
function d1(db: Database.Database): D1Database {
  return {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) {
          args = [Object.fromEntries(a.map((v, i) => [String(i + 1), v]))];
          return stmt;
        },
        async all() {
          return { results: db.prepare(sql).all(...args) };
        },
        async first() {
          return db.prepare(sql).get(...args) ?? null;
        },
        async run() {
          return db.prepare(sql).run(...args);
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
}

function fakeBucket() {
  const puts: Array<{ key: string; bytes: Uint8Array; meta: R2PutOptions | undefined }> = [];
  const bucket = {
    async put(key: string, bytes: Uint8Array, meta?: R2PutOptions) {
      puts.push({ key, bytes, meta });
      return {};
    },
    async get(key: string) {
      const p = puts.find((x) => x.key === key);
      if (!p) return null;
      return {
        size: p.bytes.byteLength,
        arrayBuffer: async () => p.bytes.buffer.slice(0),
      };
    },
  } as unknown as R2Bucket;
  return { bucket, puts };
}

function citation(
  id: string,
  o: {
    eventId?: string;
    url?: string;
    type?: string;
    state?: string;
    created?: Date;
    attempted?: Date;
  } = {}
) {
  raw
    .prepare(
      `INSERT INTO event_data_citations
        (id, event_id, field_name, value, source_url, source_type, state,
         evidence_attempted_at, created_at, updated_at)
       VALUES (?, ?, 'start_date', '2027-06-01', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      o.eventId ?? "evt1",
      o.url ?? "https://examplefair.org/",
      o.type ?? "official_website",
      o.state ?? "active",
      o.attempted ? secs(o.attempted) : null,
      secs(o.created ?? daysAgo(1)),
      secs(o.created ?? daysAgo(1))
    );
}

const row = (id: string) =>
  raw.prepare("SELECT * FROM event_data_citations WHERE id = ?").get(id) as Record<string, unknown>;

const okSnapshot = (): SnapshotOutcome => ({
  ok: true,
  formats: [...EVIDENCE_FORMATS],
  markdown: "# Example Fair",
  pdf: PDF_B64,
  finalUrl: "https://examplefair.org/",
  title: "Example Fair",
  browserMsUsed: 3000,
});

beforeEach(() => {
  raw = createTestDb().raw;
});

describe("OPE-1693 step 3 — which citations are owed a capture", () => {
  it("selects only active, unattempted official_website rows inside the lookback, one per (event, url), newest first", async () => {
    citation("a1", { url: "https://a.org/", created: daysAgo(3) });
    citation("a2", { url: "https://a.org/", created: daysAgo(2) }); // same pair as a1
    citation("b", { eventId: "evt2", url: "https://b.org/", created: daysAgo(1) });
    citation("news", { url: "https://news.org/", type: "news_article" });
    citation("superseded", { url: "https://c.org/", state: "superseded" });
    citation("tried", { url: "https://d.org/", attempted: daysAgo(1) });
    citation("old", { url: "https://e.org/", created: daysAgo(EVIDENCE_LOOKBACK_DAYS + 1) });

    const pairs = await selectOwedPairs(d1(raw), NOW, 20);
    expect(pairs).toEqual([
      { eventId: "evt2", sourceUrl: "https://b.org/" },
      { eventId: "evt1", sourceUrl: "https://a.org/" },
    ]);
  });
});

describe("OPE-1693 step 3 — the capture", () => {
  it("stores one PDF per pair in the bucket and stamps every owed row of that pair", async () => {
    citation("a1", { url: "https://a.org/" });
    citation("a2", { url: "https://a.org/" });
    const { bucket, puts } = fakeBucket();
    const calls: Array<{ url: string }> = [];
    const res = await runCitationEvidenceCapture(
      { DB: d1(raw), CITATION_EVIDENCE: bucket },
      {
        now: () => NOW,
        snapshot: async (url) => {
          calls.push({ url });
          return okSnapshot();
        },
      }
    );
    expect(res).toMatchObject({ owed: 1, captured: 1, failed: 0, browserMsUsed: 3000 });
    expect(calls).toEqual([{ url: "https://a.org/" }]);
    expect(puts).toHaveLength(1);
    expect(Array.from(puts[0].bytes)).toEqual(Array.from(PDF_BYTES));
    expect(puts[0].key).toMatch(/^citations\/evt1\/[0-9a-f]{16}\/2026-12-30T08:30:00\.000Z\.pdf$/);
    expect(puts[0].meta?.httpMetadata).toEqual({ contentType: "application/pdf" });
    for (const id of ["a1", "a2"]) {
      expect(row(id)).toMatchObject({
        evidence_pdf_key: puts[0].key,
        evidence_captured_at: secs(NOW),
        evidence_attempted_at: secs(NOW),
        evidence_error: null,
      });
    }
    // A second run finds nothing owed and spends no browser time.
    const again = await runCitationEvidenceCapture(
      { DB: d1(raw), CITATION_EVIDENCE: bucket },
      {
        now: () => NOW,
        snapshot: async () => {
          throw new Error("should not be called");
        },
      }
    );
    expect(again.owed).toBe(0);
  });

  it("records a failed snapshot once, stores nothing, and does not retry it the next night", async () => {
    citation("x", { url: "https://blocked.org/" });
    const { bucket, puts } = fakeBucket();
    const res = await runCitationEvidenceCapture(
      { DB: d1(raw), CITATION_EVIDENCE: bucket },
      {
        now: () => NOW,
        snapshot: async () => ({
          ok: false,
          status: 403,
          error: "http_403",
          userMessage: "x",
          browserMsUsed: 1200,
        }),
      }
    );
    expect(res).toMatchObject({ captured: 0, failed: 1, browserMsUsed: 1200 });
    expect(puts).toHaveLength(0);
    expect(row("x")).toMatchObject({
      evidence_pdf_key: null,
      evidence_captured_at: null,
      evidence_attempted_at: secs(NOW),
      evidence_error: "http_403",
    });
    expect(await selectOwedPairs(d1(raw), NOW)).toEqual([]);
  });

  it("treats a snapshot without a PDF as a failure, not a capture", async () => {
    citation("x");
    const { bucket, puts } = fakeBucket();
    const res = await runCitationEvidenceCapture(
      { DB: d1(raw), CITATION_EVIDENCE: bucket },
      { now: () => NOW, snapshot: async () => ({ ...okSnapshot(), pdf: undefined }) }
    );
    expect(res.failed).toBe(1);
    expect(puts).toHaveLength(0);
    expect(row("x").evidence_error).toBe("no_pdf_in_snapshot");
  });

  it("throws without the bucket binding, so the cron runner logs it", async () => {
    citation("x");
    await expect(runCitationEvidenceCapture({ DB: d1(raw) })).rejects.toThrow(/CITATION_EVIDENCE/);
    expect(row("x").evidence_attempted_at).toBeNull();
  });

  it("uses the real snapshot client by default, and records why it could not run", async () => {
    // No deps.snapshot: the default goes through snapshotViaBrowserRendering
    // with markdown + pdf. Without browser credentials it refuses before any
    // network call, and the refusal is recorded on the row.
    expect([...EVIDENCE_FORMATS]).toEqual(["markdown", "pdf"]);
    citation("x");
    const { bucket, puts } = fakeBucket();
    const res = await runCitationEvidenceCapture(
      { DB: d1(raw), CITATION_EVIDENCE: bucket },
      { now: () => NOW }
    );
    expect(res).toMatchObject({ owed: 1, captured: 0, failed: 1 });
    expect(puts).toHaveLength(0);
    expect(row("x").evidence_error).toBe("browser-rendering-unconfigured");
  });
});

describe("OPE-1693 step 3 — get_citation_evidence read", () => {
  it("returns the stored PDF and its capture time", async () => {
    citation("a1");
    const { bucket } = fakeBucket();
    const env = { DB: d1(raw), CITATION_EVIDENCE: bucket };
    await runCitationEvidenceCapture(env, { now: () => NOW, snapshot: async () => okSnapshot() });
    const { meta, pdfBase64 } = await readCitationEvidence(env, "a1");
    expect(meta).toMatchObject({
      citation_id: "a1",
      evidence_captured_at: NOW.toISOString(),
      pdf_bytes: PDF_BYTES.byteLength,
      note: null,
    });
    expect(pdfBase64).toBe(PDF_B64);
  });

  it("says why there is no PDF", async () => {
    citation("never");
    citation("failed", { url: "https://f.org/", attempted: daysAgo(1) });
    const env = { DB: d1(raw), CITATION_EVIDENCE: fakeBucket().bucket };
    expect((await readCitationEvidence(env, "never")).meta.note).toMatch(/no capture yet/);
    expect((await readCitationEvidence(env, "failed")).meta.note).toMatch(/failed/);
    expect((await readCitationEvidence(env, "missing")).meta.note).toBe("citation not found");
  });
});
