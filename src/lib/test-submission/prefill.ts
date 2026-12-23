/**
 * OPE-1625 phase 2, piece 2 — the "Start from a flyer or link" box.
 *
 * A promoter pastes a link or their announcement, or uploads a flyer (photo or
 * PDF). We read it with the SAME pieces every other channel uses — the public
 * suggest form's guarded fetch, the image lane's `toMarkdown` OCR, and the
 * single-event extractor — and judge the result with the same dry-run engine
 * as the Preview button. The form is then filled in for the person to check.
 *
 * Nothing is saved: the engine sees a read-only database, and the only write is
 * the piece-4 `test_submission_runs` note, made by the route after the dry run.
 *
 * Pure orchestration over injected deps, so every branch is testable without
 * Workers AI, the network or D1.
 */
import type { ExtractedEventData, PageMetadata } from "@/lib/url-import/types";
import type { Cells } from "./engine";
import { extractedToCells } from "./email-assess";
import type { ItemReport, SourceLabel } from "./types";

/** Where the box's input came from. */
export type PrefillKind = "flyer" | "page" | "text";

/** The field tags John approved on 2026-12-22, word for word. */
export const PREFILL_SOURCE_LABEL: Record<PrefillKind, SourceLabel> = {
  flyer: "from your flyer",
  page: "from the linked page",
  text: "from your text",
};

/** Pasted text longer than this is refused, not silently cut. */
export const PREFILL_MAX_TEXT_CHARS = 20_000;
/** Same ceiling as the admin image lane: a phone photo is ~1-3 MB. */
export const PREFILL_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Each fill fetches a page and/or runs OCR + the model, so the cap is per hour, per IP. */
export const PREFILL_EVENT_RATE = { max: 20, periodSeconds: 3600 } as const;

export function isAcceptedFlyerType(type: string): boolean {
  const t = type.toLowerCase();
  return t.startsWith("image/") || t === "application/pdf";
}

/** The whole input is one http(s) link (surrounding whitespace allowed). */
export function singleUrl(s: string): string | null {
  const t = s.trim();
  if (!t || /\s/.test(t)) return null;
  try {
    const u = new URL(t);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

export interface FlyerFile {
  name: string;
  type: string;
  size: number;
  blob: Blob;
}

export type PrefillInput =
  | { kind: "page"; url: string }
  | { kind: "text"; text: string }
  | { kind: "flyer"; file: FlyerFile };

export interface PrefillFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
}

/** What the person sent → one input, or the reason it cannot be read. */
export function classifyPrefillInput(raw: {
  text?: string | null;
  file?: FlyerFile | null;
}): PrefillInput | PrefillFailure {
  const text = raw.text?.trim() ?? "";
  const file = raw.file && raw.file.size > 0 ? raw.file : null;
  if (file && text)
    return fail(400, "one_input", "Send a link, your text or a flyer, one at a time.");
  if (file) {
    if (!isAcceptedFlyerType(file.type))
      return fail(415, "unsupported_file", "Upload a photo or a PDF of your flyer.");
    if (file.size > PREFILL_MAX_FILE_BYTES)
      return fail(413, "file_too_large", "That file is larger than 10 MB. Try a smaller photo.");
    return { kind: "flyer", file };
  }
  if (!text) return fail(400, "empty", "Paste a link or your announcement, or upload a flyer.");
  if (text.length > PREFILL_MAX_TEXT_CHARS)
    return fail(413, "text_too_long", "That text is too long. Paste just the event's details.");
  const url = singleUrl(text);
  return url ? { kind: "page", url } : { kind: "text", text };
}

export interface PrefillDeps {
  /** Guarded public fetch → page text, or a message for the person. */
  fetchPage(url: string): Promise<{ content: string; metadata: PageMetadata } | { error: string }>;
  /** OCR of an image or PDF → text, or null when nothing could be read. */
  ocr(file: FlyerFile): Promise<string | null>;
  /** The single-event extractor. */
  extract(content: string, metadata: PageMetadata): Promise<ExtractedEventData>;
  /** The dry-run engine on a read-only database. */
  assess(cells: Cells, source: SourceLabel): Promise<ItemReport>;
}

export interface PrefillResult {
  ok: true;
  kind: PrefillKind;
  extracted: ExtractedEventData;
  item: ItemReport;
}

/** True when the extractor found nothing a form could be filled from. */
export function extractedIsEmpty(e: ExtractedEventData): boolean {
  return !e.name && !e.startDate && !e.venueName && !e.description;
}

export async function runPrefill(
  deps: PrefillDeps,
  input: PrefillInput
): Promise<PrefillResult | PrefillFailure> {
  let content: string;
  let metadata: PageMetadata = {};
  let sourceUrl: string | null = null;
  if (input.kind === "page") {
    const page = await deps.fetchPage(input.url);
    if ("error" in page) return fail(422, "fetch_failed", page.error);
    content = page.content;
    metadata = page.metadata;
    sourceUrl = input.url;
  } else if (input.kind === "flyer") {
    const text = await deps.ocr(input.file);
    if (!text?.trim())
      return fail(
        422,
        "unreadable_flyer",
        "We couldn't read any text on that flyer. A sharper photo usually works, or paste the details instead."
      );
    content = text;
  } else {
    content = input.text;
  }

  const extracted = await deps.extract(content, metadata);
  // The suggest form's own rule: a linked page with no ticket link of its own
  // is the event's page.
  if (sourceUrl && !extracted.ticketUrl) extracted.ticketUrl = sourceUrl;
  if (extractedIsEmpty(extracted))
    return fail(
      422,
      "nothing_found",
      "We couldn't find an event in that. Check it's the event's own page or flyer, or fill in the form yourself."
    );

  const item = await deps.assess(
    extractedToCells(extracted, sourceUrl),
    PREFILL_SOURCE_LABEL[input.kind]
  );
  return { ok: true, kind: input.kind, extracted, item };
}

function fail(status: number, code: string, message: string): PrefillFailure {
  return { ok: false, status, code, message };
}
