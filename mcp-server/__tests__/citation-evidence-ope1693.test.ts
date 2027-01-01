/**
 * OPE-1693 step 3 — the nightly citation-evidence PDF capture, against the
 * test DDL for event_data_citations. The browser and the bucket are fakes that
 * record their calls; nothing touches the network.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import type { SnapshotOutcome } from "@takemetothefair/site-fetch";
import { CapturingMcpServer, createTestDb } from "./setup-db.js";
import { registerCitationTools } from "../src/tools/admin-citations.js";
import {
  EVIDENCE_DAILY_ATTEMPT_CAP,
  EVIDENCE_FORMATS,
  EVIDENCE_LOOKBACK_DAYS,
  EVIDENCE_MAX_ATTEMPTS,
  readCitationEvidence,
  runCitationEvidenceCapture,
  selectOwedPairs,
} from "../src/citations/evidence-capture.js";

let raw: Database.Database;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let tdb: any;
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
  const deletes: string[] = [];
  const bucket = {
    async put(key: string, bytes: Uint8Array, meta?: R2PutOptions) {
      puts.push({ key, bytes, meta });
      return {};
    },
    async delete(key: string) {
      deletes.push(key);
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
  return { bucket, puts, deletes };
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
    attempts?: number;
    key?: string;
  } = {}
) {
  raw
    .prepare(
      `INSERT INTO event_data_citations
        (id, event_id, field_name, value, source_url, source_type, state,
         evidence_attempted_at, evidence_attempts, evidence_pdf_key, created_at, updated_at)
       VALUES (?, ?, 'start_date', '2027-06-01', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      o.eventId ?? "evt1",
      o.url ?? "https://examplefair.org/",
      o.type ?? "official_website",
      o.state ?? "active",
      o.attempted ? secs(o.attempted) : null,
      o.attempts ?? 0,
      o.key ?? null,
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
  ({ raw, db: tdb } = createTestDb());
});

describe("OPE-1693 step 3 — which citations are owed a capture", () => {
  it("selects active official_website rows without a PDF, not given up on, not tried in the last 6 h, one per (event, url), ranked by the pair's NEWEST row", async () => {
    const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000);
    citation("a1", { url: "https://a.org/", created: daysAgo(20) });
    citation("a2", { url: "https://a.org/", created: hoursAgo(1) }); // same pair, newest row
    citation("b", { eventId: "evt2", url: "https://b.org/", created: daysAgo(1) });
    citation("due", {
      eventId: "evt3",
      url: "https://d.org/",
      created: daysAgo(2),
      attempted: hoursAgo(7),
      attempts: 1,
    });
    citation("news", { url: "https://news.org/", type: "news_article" });
    citation("superseded", { url: "https://c.org/", state: "superseded" });
    citation("recent-try", { url: "https://r.org/", attempted: hoursAgo(1), attempts: 1 });
    citation("exhausted", { url: "https://x.org/", attempted: daysAgo(2), attempts: 3 });
    citation("done", { url: "https://k.org/", attempted: daysAgo(2), attempts: 1, key: "k" });
    citation("old", { url: "https://e.org/", created: daysAgo(EVIDENCE_LOOKBACK_DAYS + 1) });

    const pairs = await selectOwedPairs(d1(raw), NOW, 20);
    expect(pairs).toEqual([
      { eventId: "evt1", sourceUrl: "https://a.org/" },
      { eventId: "evt2", sourceUrl: "https://b.org/" },
      { eventId: "evt3", sourceUrl: "https://d.org/" },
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

  it("a FINAL failure (403) is recorded once, stores nothing, and is never retried", async () => {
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
    expect(res.errors[0].final).toBe(true);
    expect(puts).toHaveLength(0);
    expect(row("x")).toMatchObject({
      evidence_pdf_key: null,
      evidence_captured_at: null,
      evidence_attempted_at: secs(NOW),
      evidence_error: "http_403",
      evidence_attempts: EVIDENCE_MAX_ATTEMPTS,
    });
    const later = new Date(NOW.getTime() + 2 * 86400_000);
    expect(await selectOwedPairs(d1(raw), later)).toEqual([]);
  });

  it("a TEMPORARY failure (timeout) is retried 6 h later, up to 3 attempts, then given up", async () => {
    citation("x");
    const { bucket } = fakeBucket();
    const timeout = async (): Promise<SnapshotOutcome> => ({
      ok: false,
      status: null,
      error: "browser-snapshot-timeout",
      userMessage: "x",
      browserMsUsed: 45000,
    });
    const at = (h: number) => new Date(NOW.getTime() + h * 3600_000);
    const env = { DB: d1(raw), CITATION_EVIDENCE: bucket };

    expect(
      (await runCitationEvidenceCapture(env, { now: () => at(0), snapshot: timeout })).failed
    ).toBe(1);
    expect(row("x").evidence_attempts).toBe(1);
    // Within the 6 h spacing it is not tried again.
    expect(
      (await runCitationEvidenceCapture(env, { now: () => at(1), snapshot: timeout })).owed
    ).toBe(0);
    expect(
      (await runCitationEvidenceCapture(env, { now: () => at(7), snapshot: timeout })).failed
    ).toBe(1);
    expect(
      (await runCitationEvidenceCapture(env, { now: () => at(14), snapshot: timeout })).failed
    ).toBe(1);
    expect(row("x").evidence_attempts).toBe(EVIDENCE_MAX_ATTEMPTS);
    expect(
      (await runCitationEvidenceCapture(env, { now: () => at(30), snapshot: timeout })).owed
    ).toBe(0);
  });

  it("a temporary failure followed by a good load captures the PDF", async () => {
    citation("x");
    const { bucket, puts } = fakeBucket();
    const env = { DB: d1(raw), CITATION_EVIDENCE: bucket };
    await runCitationEvidenceCapture(env, {
      now: () => NOW,
      snapshot: async () => ({
        ok: false,
        status: 429,
        error: "http_429",
        userMessage: "x",
        browserMsUsed: 0,
      }),
    });
    const later = new Date(NOW.getTime() + 7 * 3600_000);
    const res = await runCitationEvidenceCapture(env, {
      now: () => later,
      snapshot: async () => okSnapshot(),
    });
    expect(res.captured).toBe(1);
    expect(puts).toHaveLength(1);
    expect(row("x")).toMatchObject({ evidence_pdf_key: puts[0].key, evidence_error: null });
  });

  it("stops at 20 pair attempts in any rolling 24 h", async () => {
    for (let i = 0; i < 19; i++) {
      citation(`t${i}`, {
        url: `https://t${i}.org/`,
        attempted: new Date(NOW.getTime() - 3600_000),
        attempts: 3,
      });
    }
    for (let i = 0; i < 5; i++) citation(`n${i}`, { url: `https://n${i}.org/` });
    const calls: string[] = [];
    const res = await runCitationEvidenceCapture(
      { DB: d1(raw), CITATION_EVIDENCE: fakeBucket().bucket },
      { now: () => NOW, snapshot: async (u) => (calls.push(u), okSnapshot()) }
    );
    expect(res.budget).toBe(EVIDENCE_DAILY_ATTEMPT_CAP - 19);
    expect(calls).toHaveLength(1);
  });

  it("never throws: a D1 error after the PDF is stored deletes the PDF and reports the failure", async () => {
    citation("x");
    const { bucket, puts, deletes } = fakeBucket();
    const real = d1(raw);
    const failingUpdates = {
      prepare(sql: string) {
        const stmt = real.prepare(sql);
        if (!sql.includes("UPDATE")) return stmt;
        return {
          bind: () => ({
            run: async () => {
              throw new Error("D1_ERROR: overloaded");
            },
          }),
        } as unknown as D1PreparedStatement;
      },
    } as unknown as D1Database;
    const res = await runCitationEvidenceCapture(
      { DB: failingUpdates, CITATION_EVIDENCE: bucket },
      { now: () => NOW, snapshot: async () => okSnapshot() }
    );
    expect(res).toMatchObject({ captured: 0, failed: 1 });
    expect(res.errors[0].error).toMatch(/D1_ERROR.*not recorded/);
    expect(res.errors[0].final).toBe(false);
    expect(deletes).toEqual([puts[0].key]);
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

describe("OPE-1693 step 3 — update_event_citation and the stored PDF", () => {
  async function update(params: Record<string, unknown>) {
    const server = new CapturingMcpServer();
    registerCitationTools(server as never, tdb, { userId: "u-admin", role: "ADMIN" } as never);
    return server.invoke("update_event_citation", params);
  }

  const CID = "0b8a3c2e-1f4d-4c6a-9e7b-2d5f8a1c3e90";

  it("a corrected source_url drops the old page's PDF and makes the row owed again", async () => {
    citation(CID, {
      url: "https://old.org/",
      attempted: daysAgo(1),
      attempts: 1,
      key: "citations/evt1/old.pdf",
    });
    raw
      .prepare("UPDATE event_data_citations SET evidence_captured_at = ? WHERE id = ?")
      .run(secs(daysAgo(1)), CID);
    const res = (await update({ citation_id: CID, source_url: "https://new.org/" })) as {
      isError?: boolean;
    };
    expect(res.isError).toBeFalsy();
    expect(row(CID)).toMatchObject({
      source_url: "https://new.org/",
      evidence_pdf_key: null,
      evidence_captured_at: null,
      evidence_attempted_at: null,
      evidence_error: null,
      evidence_attempts: 0,
    });
    expect(await selectOwedPairs(d1(raw), NOW)).toEqual([
      { eventId: "evt1", sourceUrl: "https://new.org/" },
    ]);
  });

  it("an edit that keeps the same URL keeps the PDF", async () => {
    citation(CID, {
      url: "https://same.org/",
      attempted: daysAgo(1),
      attempts: 1,
      key: "citations/evt1/same.pdf",
    });
    const res = (await update({
      citation_id: CID,
      source_url: "https://same.org/",
      notes: "checked",
    })) as { isError?: boolean };
    expect(res.isError).toBeFalsy();
    expect(row(CID).evidence_pdf_key).toBe("citations/evt1/same.pdf");
  });
});
