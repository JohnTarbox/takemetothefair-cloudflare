/**
 * OPE-1894 — one disposition per source found in an inbound email.
 *
 * Every OPE-459 defect (a link truncated to `https://go/`, four links never
 * seen, a cap nobody recorded) was found by diffing a sent body against its
 * ack BY HAND. Nothing stored said "this email carried 12 links; we tried 10,
 * skipped 2 for the cap, and one of the 10 failed to fetch". This module is
 * that record, so a lost source is a query instead of an investigation.
 *
 * A disposition is one string:
 *   - `attempted`              — handed to a path that will try it; the outcome
 *                                 is written over it if the multi-source fan-out
 *                                 runs (the only path that reports per source)
 *   - `extracted`              — produced at least one candidate event
 *   - `no-event`               — read cleanly, produced nothing usable
 *   - `failed:<reason>`        — fetch-failed, extract-failed:<why>, ocr-empty
 *   - `skipped:<reason>`       — never tried: over-cap, denylisted, ai-answer,
 *                                 free-text-intent, no-prose, or the OPE-467
 *                                 attachment skip reason as stored.
 *
 * Pure: no DB, no env. The workflow builds the list once routing is known and
 * persists it to `inbound_emails.source_dispositions`.
 */
import { isAiAnswerLink } from "@takemetothefair/utils";

export type SourceKind = "url" | "body" | "attachment";

export interface SourceDisposition {
  kind: SourceKind;
  /** The url, the attachment filename, or "body". */
  ref: string;
  disposition: string;
}

export interface ScannedUrl {
  url: string;
  denylisted: boolean;
}

export interface DispositionInputs {
  /** Every URL in the body, in text order, deduped, NOT capped — from
   *  scanAllBodyUrls. Denylisted entries included and marked. */
  scanned: ScannedUrl[];
  /** The cap the routing applied (extractAllUrls' `cap`). */
  cap: number;
  isFreeTextIntent: boolean;
  /** True when the body pseudo-source is used (prose substance, or a free-text
   *  intent that routes the body itself). */
  bodyUsed: boolean;
  /** Stored attachments (attachment_refs). */
  attachmentRefs: Array<{ name: string; ocrSkipped?: boolean }>;
  /** Attachments refused at capture (attachment_skips, OPE-467 vocabulary). */
  attachmentSkips: Array<{ name: string; reason: string }>;
  /** Filenames of the attachments OCR turned into sources. */
  ocrSourceNames: string[];
}

export function buildSourceDispositions(input: DispositionInputs): SourceDisposition[] {
  const out: SourceDisposition[] = [];
  // Mirrors extractAllUrls exactly: denylisted links never count toward the
  // cap, so the first `cap` NON-denylisted links are the ones routing saw.
  let eligibleIndex = 0;
  for (const { url, denylisted } of input.scanned) {
    if (denylisted) {
      out.push({ kind: "url", ref: url, disposition: "skipped:denylisted" });
      continue;
    }
    const withinCap = eligibleIndex < input.cap;
    eligibleIndex++;
    let disposition: string;
    if (!withinCap) disposition = "skipped:over-cap";
    else if (isAiAnswerLink(url)) disposition = "skipped:ai-answer";
    else if (input.isFreeTextIntent) disposition = "skipped:free-text-intent";
    else disposition = "attempted";
    out.push({ kind: "url", ref: url, disposition });
  }

  out.push({
    kind: "body",
    ref: "body",
    disposition: input.bodyUsed ? "attempted" : "skipped:no-prose",
  });

  const ocrNames = new Set(input.ocrSourceNames);
  for (const ref of input.attachmentRefs) {
    let disposition: string;
    if (ref.ocrSkipped) disposition = "skipped:ocr-skipped:over-count-cap";
    else if (ocrNames.has(ref.name)) disposition = "attempted";
    else disposition = "failed:ocr-empty";
    out.push({ kind: "attachment", ref: ref.name, disposition });
  }
  for (const skip of input.attachmentSkips) {
    out.push({ kind: "attachment", ref: skip.name, disposition: `skipped:${skip.reason}` });
  }
  return out;
}

/** Outcome of one source that the multi-source fan-out actually ran. */
export interface SourceOutcome {
  kind: SourceKind;
  ref: string;
  outcome: string;
}

/**
 * Write the fan-out's per-source outcomes over the `attempted` entries. Only an
 * `attempted` entry is replaced: a skip stays a skip even if a same-named
 * source somehow ran, so the record never claims a skipped source succeeded.
 * An outcome with no matching entry is appended — a source the fan-out ran
 * that the scan did not predict is exactly the drift this record must show.
 */
export function applySourceOutcomes(
  dispositions: SourceDisposition[],
  outcomes: SourceOutcome[]
): SourceDisposition[] {
  const next = dispositions.map((d) => ({ ...d }));
  for (const o of outcomes) {
    const hit = next.find(
      (d) => d.kind === o.kind && d.ref === o.ref && d.disposition === "attempted"
    );
    if (hit) hit.disposition = o.outcome;
    else if (!next.some((d) => d.kind === o.kind && d.ref === o.ref)) {
      next.push({ kind: o.kind, ref: o.ref, disposition: o.outcome });
    }
  }
  return next;
}

/** Per-disposition counts, for the read tool and the ack accounting. */
export function summarizeDispositions(dispositions: SourceDisposition[]): {
  urls_found: number;
  urls_attempted: number;
  urls_skipped_over_cap: string[];
  by_disposition: Record<string, number>;
} {
  const urls = dispositions.filter((d) => d.kind === "url");
  const by: Record<string, number> = {};
  for (const d of dispositions) by[d.disposition] = (by[d.disposition] ?? 0) + 1;
  return {
    urls_found: urls.length,
    urls_attempted: urls.filter((d) => !d.disposition.startsWith("skipped:")).length,
    urls_skipped_over_cap: urls
      .filter((d) => d.disposition === "skipped:over-cap")
      .map((d) => d.ref),
    by_disposition: by,
  };
}

/** Parse a stored JSON array column; anything else (NULL, bad JSON, an object)
 *  reads as empty. The record is observability and must never throw. */
export function safeParseArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

type FanoutSource =
  { kind: "body" } | { kind: "url"; url: string } | { kind: "attachment"; name: string };

function refOf(source: FanoutSource): string {
  return source.kind === "url" ? source.url : source.kind === "attachment" ? source.name : "body";
}

/**
 * The fan-out's Phase A result, per source. A source is `extracted` when a
 * candidate carries it (by object identity — Phase A pushes the same source
 * object it iterated), `failed:<kind>[:<reason>]` when Phase A recorded a
 * failure for its url, and `no-event` when it was read and yielded nothing
 * usable (prose with no event, a poster under the minimum-fields gate).
 */
export function phaseASourceOutcomes(
  sources: readonly FanoutSource[],
  candidates: ReadonlyArray<{ source: FanoutSource }>,
  failures: ReadonlyArray<{ url: string; kind: string; reason?: string }>
): SourceOutcome[] {
  return sources.map((source) => {
    const ref = refOf(source);
    let outcome = "no-event";
    if (candidates.some((c) => c.source === source)) outcome = "extracted";
    else if (source.kind === "url") {
      const f = failures.find((x) => x.url === source.url);
      if (f) outcome = `failed:${f.kind}${f.reason ? `:${f.reason}` : ""}`;
    }
    return { kind: source.kind, ref, outcome };
  });
}
