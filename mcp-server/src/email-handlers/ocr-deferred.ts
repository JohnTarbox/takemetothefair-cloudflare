/**
 * OPE-1954 — a deferred retry for attachment OCR that failed on a TRANSIENT
 * Workers AI error (capacity, overload, timeout, rate limit).
 *
 * `toMarkdownWithRetry` already retries in place, but its three attempts run
 * back to back. When Workers AI is out of capacity for minutes, all three hit
 * the same blip: inbound f67a2509 (2026-12-23, two Bunny Bash flyers) lost
 * both to `3040: Capacity temporarily exceeded` at T+0, and nothing tried
 * again. The attachments stay stored in R2, so a later read can recover them.
 *
 * These helpers are pure so the workflow's wiring stays small and the
 * selection rule is testable on its own.
 */
import { isTransientAiError } from "./ocr-retry.js";

/** How long the workflow waits before the one deferred retry. */
export const OCR_DEFERRED_RETRY_DELAY = "10 minutes";

/**
 * How much longer a live run can take because of the deferred retry: the
 * 10-minute sleep, plus the retry step (200s timeout, one 10s-delayed step
 * retry → ~410s), rounded up. The stale sweep (inbound-email-stale-sweep.ts)
 * adds this to its `processing` threshold for emails with attachments, so it
 * never re-runs — and re-replies to — a workflow that is only waiting.
 */
export const OCR_DEFERRED_WINDOW_SEC = 20 * 60;

/** Outcome prefix for an attachment record rewritten by the deferred retry. */
export const OCR_DEFERRED_OUTCOME_PREFIX = "deferred-retry:";

type OcrRecord = { key?: unknown; chars?: unknown; outcome?: unknown };

/**
 * Keys of the attachments in `inbound_emails.attachment_ocr` that produced no
 * text and whose terminal outcome is transient. A permanent failure (bad
 * file, object missing, under the text threshold) is not retried: a retry
 * cannot change it. A record already rewritten by a deferred retry is never
 * selected again, so the retry runs at most once per attachment.
 */
export function transientOcrKeys(attachmentOcrJson: string | null | undefined): string[] {
  if (!attachmentOcrJson) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(attachmentOcrJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const keys: string[] = [];
  for (const r of parsed as OcrRecord[]) {
    if (!r || typeof r.key !== "string" || typeof r.outcome !== "string") continue;
    if (typeof r.chars === "number" && r.chars > 0) continue;
    if (r.outcome.startsWith("ok:")) continue;
    if (r.outcome.startsWith(OCR_DEFERRED_OUTCOME_PREFIX)) continue;
    if (!isTransientAiError(r.outcome)) continue;
    keys.push(r.key);
  }
  return keys;
}

/** The attachment refs JSON narrowed to `keys`, order preserved. */
export function refsJsonForKeys(refsJson: string, keys: readonly string[]): string {
  const want = new Set(keys);
  try {
    const parsed = JSON.parse(refsJson);
    if (!Array.isArray(parsed)) return "[]";
    return JSON.stringify(
      parsed.filter(
        (r: unknown) =>
          !!r &&
          typeof (r as { key?: unknown }).key === "string" &&
          want.has((r as { key: string }).key)
      )
    );
  } catch {
    return "[]";
  }
}

/**
 * The stored OCR records with the deferred retry's records swapped in by key.
 * Records the retry did not touch are kept as they were, so the first pass's
 * reads are never lost. Each swapped record's outcome is prefixed so the
 * history (first pass failed, deferred pass did X) stays visible.
 */
export function mergeOcrRecords<T extends { key: string; outcome: string }>(
  existingJson: string | null | undefined,
  retried: readonly T[]
): unknown[] {
  let existing: unknown[] = [];
  try {
    const parsed = existingJson ? JSON.parse(existingJson) : [];
    if (Array.isArray(parsed)) existing = parsed;
  } catch {
    existing = [];
  }
  const byKey = new Map(retried.map((r) => [r.key, r]));
  const merged = existing.map((r) => {
    const key = (r as { key?: unknown })?.key;
    if (typeof key !== "string" || !byKey.has(key)) return r;
    const n = byKey.get(key)!;
    byKey.delete(key);
    return { ...n, outcome: `${OCR_DEFERRED_OUTCOME_PREFIX}${n.outcome}` };
  });
  for (const n of byKey.values()) {
    merged.push({ ...n, outcome: `${OCR_DEFERRED_OUTCOME_PREFIX}${n.outcome}` });
  }
  return merged;
}
