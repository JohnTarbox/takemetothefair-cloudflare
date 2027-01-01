/**
 * OPE-1954 — the deferred OCR retry's selection and merge rules, plus the
 * wiring that makes the workflow use them.
 *
 * Specimen: inbound f67a2509 (2026-12-23) — two flyers, both ending
 * `toMarkdown-error: conversion temporarily unavailable: 3040: Capacity
 * temporarily exceeded (attempts=3)` and never read again.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OCR_DEFERRED_OUTCOME_PREFIX,
  mergeOcrRecords,
  refsJsonForKeys,
  transientOcrKeys,
} from "../src/email-handlers/ocr-deferred.js";

const CAPACITY =
  "toMarkdown-error:conversion temporarily unavailable: 3040: Capacity temporarily exceeded(attempts=3)";
const rec = (key: string, outcome: string, chars = 0) => ({
  key,
  name: key,
  chars,
  outcome,
  markdown: null,
});

describe("OPE-1954 transientOcrKeys", () => {
  it("selects the specimen's two capacity failures", () => {
    const json = JSON.stringify([rec("a.png", CAPACITY), rec("b.png", CAPACITY)]);
    expect(transientOcrKeys(json)).toEqual(["a.png", "b.png"]);
  });

  it("skips reads that worked, permanent failures, and records already deferred-retried", () => {
    const json = JSON.stringify([
      rec("ok.png", "ok:812chars(attempts=1)", 812),
      rec("missing.png", "object-not-found"),
      rec("short.png", "under-threshold:12chars(min=40)", 12),
      rec("bad.pdf", "toMarkdown-error:unsupported file format(attempts=1)"),
      rec("again.png", `${OCR_DEFERRED_OUTCOME_PREFIX}${CAPACITY}`),
      rec("cap.png", CAPACITY),
    ]);
    // Positive landmark: 6 records examined, exactly the one live transient picked.
    expect(JSON.parse(json)).toHaveLength(6);
    expect(transientOcrKeys(json)).toEqual(["cap.png"]);
  });

  it("is empty on null, bad JSON, or a non-array", () => {
    expect(transientOcrKeys(null)).toEqual([]);
    expect(transientOcrKeys("{nope")).toEqual([]);
    expect(transientOcrKeys('{"key":"a"}')).toEqual([]);
  });
});

describe("OPE-1954 refsJsonForKeys / mergeOcrRecords", () => {
  it("narrows the refs to the retried keys, order kept", () => {
    const refs = JSON.stringify([{ key: "a" }, { key: "b" }, { key: "c" }]);
    expect(JSON.parse(refsJsonForKeys(refs, ["c", "a"]))).toEqual([{ key: "a" }, { key: "c" }]);
  });

  it("swaps retried records in by key, keeps the rest, and marks the swap", () => {
    const existing = JSON.stringify([
      rec("ok.png", "ok:812chars(attempts=1)", 812),
      rec("cap.png", CAPACITY),
    ]);
    const merged = mergeOcrRecords(existing, [
      rec("cap.png", "ok:400chars(attempts=1)", 400),
    ]) as Array<ReturnType<typeof rec>>;
    expect(merged).toHaveLength(2);
    expect(merged[0].outcome).toBe("ok:812chars(attempts=1)");
    expect(merged[1]).toMatchObject({ key: "cap.png", chars: 400 });
    expect(merged[1].outcome).toBe(`${OCR_DEFERRED_OUTCOME_PREFIX}ok:400chars(attempts=1)`);
    // ...and a swapped record is never selected for a second deferred retry.
    expect(
      transientOcrKeys(JSON.stringify([rec("x", `${OCR_DEFERRED_OUTCOME_PREFIX}${CAPACITY}`)]))
    ).toEqual([]);
  });
});

describe("OPE-1954 workflow wiring", () => {
  const SRC = readFileSync(join(__dirname, "../src/workflows/inbound-email.ts"), "utf8");

  it("runs the deferred retry after a successful ocr-attachments step", () => {
    expect([...SRC.matchAll(/this\.deferredOcrRetry\(/g)]).toHaveLength(1);
    expect(SRC).toMatch(
      /\} else \{\s*attachmentSources = \[\s*\.\.\.attachmentSources,\s*\.\.\.\(await this\.deferredOcrRetry\(/
    );
    // ...and a whole-step failure is flagged for human salvage instead.
    expect(SRC).toMatch(
      /if \(ocrError\) \{[\s\S]{0,900}"ocr-attachments\/failed-flag"[\s\S]{0,400}flaggedForReview: 1/
    );
  });

  it("waits durably, retries only the transient keys in merge mode, and flags what is still unread", () => {
    expect(SRC).toMatch(
      /step\.sleep\("ocr-attachments\/deferred-wait", OCR_DEFERRED_RETRY_DELAY\)/
    );
    expect(SRC).toMatch(
      /refsJsonForKeys\(refsJson, keys\), messageRowId, \{\s*mergeRecords: true,?\s*\}/
    );
    expect(SRC).toMatch(/"ocr-attachments\/deferred-flag"[\s\S]{0,300}flaggedForReview: 1/);
    expect(SRC).toMatch(/toStore = mergeOcrRecords\(cur\?\.ocr \?\? null, ocrRecords\)/);
  });
});
