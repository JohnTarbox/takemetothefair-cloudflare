/**
 * OPE-1693 step 3 — keep a dated PDF of the organizer page behind each
 * `official_website` citation, as proof of what the page said when we cited it.
 *
 * John's ruling (2026-12-29, option A, "save it"):
 *  - PDFs go to the PRIVATE R2 bucket `mmatf-citation-evidence` (binding
 *    `CITATION_EVIDENCE`). It has no public domain and r2.dev is off, so a
 *    stored page is never publicly fetchable. A bucket lifecycle rule expires
 *    objects after 730 days.
 *  - Capture runs in the background, never in the citation write, so a slow
 *    organizer page cannot delay a write. It is a nightly sweep keyed on the
 *    CONDITION (an active official_website citation with no attempt yet), not on
 *    the ten writers of `event_data_citations`, so a writer added later is
 *    covered without being wired.
 *  - If it turns out to cost money, stop and ask him. The per-night cap below
 *    keeps it inside Workers Paid's 10 included browser-hours (see the cap).
 *
 * One capture per (event, source_url): every owed row of that pair gets the
 * same key. `evidence_attempted_at` is written on every attempt, success or
 * not, so a page that cannot be captured costs one browser load, not one a
 * night forever.
 */
import {
  snapshotViaBrowserRendering,
  type BrowserRenderingEnv,
  type SnapshotFormat,
  type SnapshotOutcome,
} from "@takemetothefair/site-fetch";

/** The two formats one load captures. `/snapshot` needs at least two. */
export const EVIDENCE_FORMATS: readonly SnapshotFormat[] = ["markdown", "pdf"];

/**
 * Pairs captured per night. Cost bound: 20/night ≈ 600 loads a month; at the
 * measured ~4 s (and a 45 s worst case) per load that is ~0.7 h (worst ~7.5 h)
 * of browser time, inside the 10 h Workers Paid includes alongside today's
 * ~0.75 h. Raising this changes that sum.
 */
export const EVIDENCE_CAPTURES_PER_RUN = 20;
/** Loads in flight at once — keeps a run of 20 to a few minutes. */
export const EVIDENCE_CONCURRENCY = 4;
/** Only citations written in this window are owed a capture (no deep backfill). */
export const EVIDENCE_LOOKBACK_DAYS = 30;
/** A PDF over this is not stored (recorded as `pdf_too_large`). */
export const EVIDENCE_MAX_PDF_BYTES = 10 * 1024 * 1024;

export interface EvidenceCaptureEnv extends BrowserRenderingEnv {
  DB: D1Database;
  CITATION_EVIDENCE?: R2Bucket;
}

export interface OwedPair {
  eventId: string;
  sourceUrl: string;
}

export interface EvidenceCaptureResult {
  owed: number;
  captured: number;
  failed: number;
  browserMsUsed: number;
  errors: Array<{ eventId: string; sourceUrl: string; error: string }>;
}

type Snapshot = (url: string, env: BrowserRenderingEnv) => Promise<SnapshotOutcome>;

const defaultSnapshot: Snapshot = (url, env) =>
  // essentialFormats = the full request: a retry without the PDF would spend a
  // second browser load on something that is not evidence.
  snapshotViaBrowserRendering(url, env, EVIDENCE_FORMATS, {
    essentialFormats: EVIDENCE_FORMATS,
  });

/**
 * The (event, url) pairs still owed a capture, NEWEST first. The first nights
 * after ship face a 30-day backlog; newest-first means a fresh citation never
 * queues behind it (the heartbeat probe watches only post-ship rows), and the
 * backlog drains on the nights with spare slots or ages out of the window.
 */
export async function selectOwedPairs(
  db: D1Database,
  now: Date,
  limit = EVIDENCE_CAPTURES_PER_RUN
): Promise<OwedPair[]> {
  const since = Math.floor(now.getTime() / 1000) - EVIDENCE_LOOKBACK_DAYS * 86400;
  const { results } = await db
    .prepare(
      `SELECT event_id AS eventId, source_url AS sourceUrl, MIN(created_at) AS firstAt
         FROM event_data_citations
        WHERE evidence_attempted_at IS NULL
          AND source_type = 'official_website'
          AND state = 'active'
          AND created_at >= ?1
        GROUP BY event_id, source_url
        ORDER BY firstAt DESC
        LIMIT ?2`
    )
    .bind(since, limit)
    .all<OwedPair & { firstAt: number }>();
  return (results ?? []).map((r) => ({ eventId: r.eventId, sourceUrl: r.sourceUrl }));
}

/** First 16 hex chars of sha256(url): keeps the key short and URL-free. */
async function urlHash16(url: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

/** R2 key: `citations/<eventId>/<url-hash16>/<capture time, ISO>.pdf`. */
export async function evidenceKey(eventId: string, sourceUrl: string, at: Date): Promise<string> {
  return `citations/${eventId}/${await urlHash16(sourceUrl)}/${at.toISOString()}.pdf`;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function recordAttempt(
  db: D1Database,
  pair: OwedPair,
  at: Date,
  outcome: { key: string } | { error: string }
): Promise<void> {
  const t = Math.floor(at.getTime() / 1000);
  const ok = "key" in outcome;
  // Only rows still owed: a row a concurrent run already handled is left alone.
  await db
    .prepare(
      `UPDATE event_data_citations
          SET evidence_pdf_key = ?1,
              evidence_captured_at = ?2,
              evidence_attempted_at = ?3,
              evidence_error = ?4,
              updated_at = ?3
        WHERE event_id = ?5
          AND source_url = ?6
          AND source_type = 'official_website'
          AND state = 'active'
          AND evidence_attempted_at IS NULL`
    )
    .bind(
      ok ? outcome.key : null,
      ok ? t : null,
      t,
      ok ? null : outcome.error.slice(0, 200),
      pair.eventId,
      pair.sourceUrl
    )
    .run();
}

/** Capture one pair. Never throws: every failure becomes a recorded error code. */
export async function captureOne(
  env: EvidenceCaptureEnv,
  bucket: R2Bucket,
  pair: OwedPair,
  now: () => Date,
  snapshot: Snapshot
): Promise<{ ok: true; ms: number } | { ok: false; error: string; ms: number }> {
  let error: string;
  let ms = 0;
  try {
    const snap = await snapshot(pair.sourceUrl, env);
    ms = snap.browserMsUsed ?? 0;
    if (!snap.ok) {
      error = snap.error || "snapshot_failed";
    } else if (!snap.pdf) {
      error = "no_pdf_in_snapshot";
    } else {
      const bytes = base64ToBytes(snap.pdf);
      if (bytes.byteLength > EVIDENCE_MAX_PDF_BYTES) {
        error = "pdf_too_large";
      } else {
        const at = now();
        const key = await evidenceKey(pair.eventId, pair.sourceUrl, at);
        await bucket.put(key, bytes, {
          httpMetadata: { contentType: "application/pdf" },
          customMetadata: {
            sourceUrl: pair.sourceUrl.slice(0, 1024),
            finalUrl: (snap.finalUrl ?? "").slice(0, 1024),
            title: (snap.title ?? "").slice(0, 256),
            capturedAt: at.toISOString(),
          },
        });
        await recordAttempt(env.DB, pair, at, { key });
        return { ok: true, ms };
      }
    }
  } catch (e) {
    error = `exception: ${e instanceof Error ? e.message : String(e)}`;
  }
  await recordAttempt(env.DB, pair, now(), { error });
  return { ok: false, error, ms };
}

/**
 * The nightly sweep. Without the bucket binding it does nothing and says so
 * (thrown, so the cron task runner logs it to error_logs rather than the run
 * reading as a quiet success).
 */
export async function runCitationEvidenceCapture(
  env: EvidenceCaptureEnv,
  deps: { now?: () => Date; snapshot?: Snapshot; limit?: number } = {}
): Promise<EvidenceCaptureResult> {
  const bucket = env.CITATION_EVIDENCE;
  if (!bucket) throw new Error("CITATION_EVIDENCE bucket binding missing");
  const now = deps.now ?? (() => new Date());
  const snapshot = deps.snapshot ?? defaultSnapshot;
  const pairs = await selectOwedPairs(env.DB, now(), deps.limit);
  const result: EvidenceCaptureResult = {
    owed: pairs.length,
    captured: 0,
    failed: 0,
    browserMsUsed: 0,
    errors: [],
  };
  for (let i = 0; i < pairs.length; i += EVIDENCE_CONCURRENCY) {
    const batch = pairs.slice(i, i + EVIDENCE_CONCURRENCY);
    const outcomes = await Promise.all(batch.map((p) => captureOne(env, bucket, p, now, snapshot)));
    outcomes.forEach((o, j) => {
      result.browserMsUsed += o.ms;
      if (o.ok) result.captured++;
      else {
        result.failed++;
        result.errors.push({
          eventId: batch[j].eventId,
          sourceUrl: batch[j].sourceUrl,
          error: o.error,
        });
      }
    });
  }
  console.log(
    `[cron] citation evidence capture — owed=${result.owed} captured=${result.captured} failed=${result.failed} browser_ms=${result.browserMsUsed}`
  );
  return result;
}

/** Cap on a PDF returned through the admin tool (base64 grows it by a third). */
export const EVIDENCE_TOOL_MAX_BYTES = 8 * 1024 * 1024;

export interface CitationEvidenceRead {
  citation_id: string;
  event_id: string | null;
  source_url: string | null;
  evidence_pdf_key: string | null;
  evidence_captured_at: string | null;
  evidence_attempted_at: string | null;
  evidence_error: string | null;
  pdf_bytes: number | null;
  /** Why the PDF is not attached, when it is not. */
  note: string | null;
}

/** Admin read: the citation's evidence metadata, plus the PDF bytes when present and small enough. */
export async function readCitationEvidence(
  env: { DB: D1Database; CITATION_EVIDENCE?: R2Bucket },
  citationId: string
): Promise<{ meta: CitationEvidenceRead; pdfBase64: string | null }> {
  const row = await env.DB.prepare(
    `SELECT event_id, source_url, evidence_pdf_key, evidence_captured_at,
            evidence_attempted_at, evidence_error
       FROM event_data_citations WHERE id = ?1`
  )
    .bind(citationId)
    .first<{
      event_id: string;
      source_url: string;
      evidence_pdf_key: string | null;
      evidence_captured_at: number | null;
      evidence_attempted_at: number | null;
      evidence_error: string | null;
    }>();
  const iso = (t: number | null | undefined) => (t ? new Date(t * 1000).toISOString() : null);
  const meta: CitationEvidenceRead = {
    citation_id: citationId,
    event_id: row?.event_id ?? null,
    source_url: row?.source_url ?? null,
    evidence_pdf_key: row?.evidence_pdf_key ?? null,
    evidence_captured_at: iso(row?.evidence_captured_at),
    evidence_attempted_at: iso(row?.evidence_attempted_at),
    evidence_error: row?.evidence_error ?? null,
    pdf_bytes: null,
    note: null,
  };
  if (!row) return { meta: { ...meta, note: "citation not found" }, pdfBase64: null };
  if (!row.evidence_pdf_key) {
    meta.note = row.evidence_attempted_at
      ? "capture attempted and failed; see evidence_error"
      : "no capture yet (only official_website citations are captured, nightly)";
    return { meta, pdfBase64: null };
  }
  if (!env.CITATION_EVIDENCE)
    return { meta: { ...meta, note: "bucket binding missing" }, pdfBase64: null };
  const obj = await env.CITATION_EVIDENCE.get(row.evidence_pdf_key);
  if (!obj)
    return {
      meta: { ...meta, note: "PDF missing from the bucket (expired after 730 days?)" },
      pdfBase64: null,
    };
  meta.pdf_bytes = obj.size;
  if (obj.size > EVIDENCE_TOOL_MAX_BYTES) {
    meta.note = "PDF too large to return through the tool";
    return { meta, pdfBase64: null };
  }
  const bytes = new Uint8Array(await obj.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return { meta, pdfBase64: btoa(bin) };
}
