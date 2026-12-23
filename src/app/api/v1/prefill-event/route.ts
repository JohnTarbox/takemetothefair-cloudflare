export const dynamic = "force-dynamic";
/**
 * OPE-1625 phase 2, piece 2 — `POST /api/v1/prefill-event`, the backend for the
 * "Start from a flyer or link" box on the promoter portal's event form and the
 * public suggest form.
 *
 * multipart/form-data with ONE of:
 *   `text` — a link to the event's page, or the pasted announcement
 *   `file` — a flyer, image/* or application/pdf, ≤ 10 MB
 *
 * Returns `{ dry_run: true, kind, extracted, item }`: the extractor's fields
 * (for the form to fill) and the same report every test channel returns.
 *
 * Public and unauthenticated, like /api/v1/preview-event, so: a per-IP cap
 * (fail-closed BurstCounter, tighter than Preview's because this one fetches
 * and runs the model), the suggest form's guarded fetch (SSRF guard on every
 * redirect hop, size cap, one timeout), and NO WRITES — the engine gets a
 * read-only database. The one write is the piece-4 `test_submission_runs` note
 * (no personal data), made with the real handle after the dry run. Failures go
 * to the Worker log, not error_logs.
 */
import { NextResponse } from "next/server";
import { getCloudflareAi, getCloudflareDb } from "@/lib/cloudflare";
import { clientIp, publicRateLimit } from "@/lib/test-submission/check-calendar";
import { assessFormFields } from "@/lib/test-submission/engine";
import {
  PREFILL_EVENT_RATE,
  classifyPrefillInput,
  runPrefill,
  type FlyerFile,
  type PrefillDeps,
} from "@/lib/test-submission/prefill";
import { readOnlyDb } from "@/lib/test-submission/read-only-db";
import { recordTestRun } from "@/lib/test-submission/record-run";
import { extractEventData } from "@/lib/url-import/ai-extractor";
import { extractMetadata, extractTextFromHtml } from "@/lib/url-import/html-parser";
import { guardedFetch, isGuardedFetchError } from "@takemetothefair/site-fetch";
import { toMarkdownWithRetry, type ToMarkdownAi } from "@takemetothefair/utils";

const FETCH_TIMEOUT_MS = 15_000;
const FETCH_MAX_BYTES = 3 * 1024 * 1024;
/** Matches the image lane: a cold-start OCR miss deserves one retry. */
const OCR_MAX_ATTEMPTS = 2;

const error = (status: number, code: string, message: string, headers?: Record<string, string>) =>
  NextResponse.json({ error: { code, message } }, { status, headers });

async function fetchPage(url: string): ReturnType<PrefillDeps["fetchPage"]> {
  try {
    const res = await guardedFetch(url, {
      maxBytes: FETCH_MAX_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; MeetMeAtTheFair/1.0; +https://meetmeatthefair.com)",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });
    if (!res.ok) {
      res.cancel();
      return {
        error: `That page didn't open for us (${res.status}). Paste the event's details instead.`,
      };
    }
    const type = res.headers.get("content-type") || "";
    if (!type.includes("text/html") && !type.includes("text/plain")) {
      res.cancel();
      return { error: "That link isn't a web page. Paste the event's details instead." };
    }
    const html = await res.text();
    return { content: extractTextFromHtml(html), metadata: extractMetadata(html) };
  } catch (e) {
    if (isGuardedFetchError(e) && (e.code === "blocked_host" || e.code === "blocked_protocol"))
      return { error: "That link can't be used. Use the public address of your event's page." };
    if (isGuardedFetchError(e) && e.code === "timeout")
      return { error: "That page took too long to load. Paste the event's details instead." };
    if (isGuardedFetchError(e) && e.code === "too_large")
      return { error: "That page is too large for us. Paste the event's details instead." };
    console.error("[prefill-event] fetch failed", e);
    return { error: "We couldn't open that page. Paste the event's details instead." };
  }
}

export async function POST(request: Request) {
  const limit = await publicRateLimit("prefill-event", PREFILL_EVENT_RATE, clientIp(request));
  if (!limit.allowed)
    return error(
      limit.status,
      limit.status === 429 ? "rate_limited" : "unavailable",
      limit.status === 429
        ? "Too many tries from your address. Try again later, or fill in the form yourself."
        : "This is unavailable right now. Fill in the form yourself, or try again shortly.",
      { "Retry-After": String(limit.retryAfterSeconds) }
    );

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return error(400, "invalid_body", "Send a link, your text or a flyer.");
  }
  const rawText = form.get("text");
  const rawFile = form.get("file");
  const file: FlyerFile | null =
    rawFile instanceof File
      ? { name: rawFile.name || "flyer", type: rawFile.type, size: rawFile.size, blob: rawFile }
      : null;
  const input = classifyPrefillInput({
    text: typeof rawText === "string" ? rawText : null,
    file,
  });
  if ("ok" in input) return error(input.status, input.code, input.message);

  const ai = getCloudflareAi();
  if (!ai)
    return error(503, "unavailable", "This is unavailable right now. Fill in the form yourself.");

  try {
    const db = getCloudflareDb();
    const ro = readOnlyDb(db);
    const now = new Date();
    const deps: PrefillDeps = {
      fetchPage,
      ocr: async (f) =>
        (
          await toMarkdownWithRetry(
            ai as unknown as ToMarkdownAi,
            { name: f.name, blob: f.blob },
            OCR_MAX_ATTEMPTS
          )
        ).text,
      extract: async (content, metadata) =>
        (await extractEventData(ai, content, metadata)).extracted,
      assess: (cells, source) => assessFormFields(ro, cells, { now, source }),
    };
    const result = await runPrefill(deps, input);
    if (!result.ok) return error(result.status, result.code, result.message);
    // OPE-1625 piece 4 — a note that a fill happened, with the real db. The
    // engine above only ever saw the read-only handle.
    await recordTestRun(db, "prefill", [result.item], {
      sourceUrl: input.kind === "page" ? input.url : undefined,
    });
    return NextResponse.json(
      { dry_run: true, kind: result.kind, extracted: result.extracted, item: result.item },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    console.error("[prefill-event] failed", e);
    return error(
      500,
      "internal_error",
      "Something went wrong on our side. Fill in the form yourself."
    );
  }
}
