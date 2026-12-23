/**
 * OPE-1693 — Browser Run `/snapshot`: several formats from ONE page load.
 *
 * `/content` (browser-rendering.ts) returns rendered HTML only. `/snapshot`
 * captures any two or more of content / markdown / links / screenshot / pdf
 * (and accessibilityTree, scrape, json) from a single prepared page, and its
 * envelope carries `meta.finalUrl`, `meta.status` and `meta.title`, which the
 * `/content` path never gave us (no post-redirect URL on the browser path).
 *
 * John's ruling on OPE-1693 (2026-12-22, option A): the browser is used ONLY
 * when a plain page read fails, or to save proof of an event's details. This
 * module is the client; callers decide when to spend browser time.
 *
 * Two platform rules shape it (Cloudflare API spec, read 2026-12-23):
 *  - `/snapshot` needs at least TWO formats.
 *  - If ANY one format fails, the WHOLE request fails. So a request that asks
 *    for a screenshot or PDF on top of the text is retried ONCE with only the
 *    essential formats (markdown + links), and the result says which formats
 *    were dropped and why the first attempt failed (scope step 5).
 *
 * `json` is deliberately not in `SnapshotFormat`: it runs Workers AI, is billed,
 * and the ticket STOP-gates it on John. A caller cannot ask for it by type.
 */
import { isBlockedSsrfHost } from "./ssrf-guard";
import { detectChallengePage, CHALLENGE_USER_MESSAGE } from "./challenge-page";
import {
  BROWSER_RENDERING_GOTO,
  readApiErrorDetail,
  type BrowserRenderingEnv,
  type FetchOutcome,
} from "./browser-rendering";

export type SnapshotFormat = "content" | "markdown" | "links" | "screenshot" | "pdf";

/** What the retry keeps: enough to read the page and follow its links. */
export const SNAPSHOT_ESSENTIAL_FORMATS: readonly SnapshotFormat[] = ["markdown", "links"];

/**
 * Our own abort. A PDF is captured last, after the other formats, so a
 * snapshot runs longer than a `/content` call (25 s). Kept above the
 * `gotoOptions.timeout` (20 s) so the API can still tell us why it failed.
 */
export const SNAPSHOT_TIMEOUT = 45000;

export interface SnapshotCapture {
  content?: string;
  markdown?: string;
  links?: string[];
  /** Base64, as the API returns it. */
  screenshot?: string;
  /** Base64, as the API returns it. */
  pdf?: string;
}

export type SnapshotOutcome =
  | ({
      ok: true;
      /** The formats this capture actually holds. */
      formats: SnapshotFormat[];
      finalUrl?: string;
      status?: number;
      title?: string;
      /** `X-Browser-Ms-Used` summed over both attempts; null if never sent. */
      browserMsUsed: number | null;
      /**
       * Set when the first attempt failed and the retry with the essential
       * formats succeeded: which formats were dropped and the first error.
       */
      degraded?: { droppedFormats: SnapshotFormat[]; firstError: string };
    } & SnapshotCapture)
  | {
      ok: false;
      status: number | null;
      error: string;
      userMessage: string;
      browserMsUsed: number | null;
      /** Present when a retry was attempted: the first attempt's error. */
      firstError?: string;
    };

const FAIL_MESSAGE = "Could not fetch page. Try pasting the content manually.";

type Attempt =
  | { ok: true; capture: SnapshotCapture; meta: SnapshotMeta; ms: number | null }
  | { ok: false; status: number | null; error: string; userMessage: string; ms: number | null };

interface SnapshotMeta {
  finalUrl?: string;
  status?: number;
  title?: string;
}

/** Normalize: de-duplicate, keep order, and refuse anything under two formats. */
export function normalizeSnapshotFormats(formats: readonly SnapshotFormat[]): SnapshotFormat[] {
  const seen = new Set<SnapshotFormat>();
  for (const f of formats) seen.add(f);
  const out = [...seen];
  if (out.length < 2) {
    // The API rejects a single format. Pad with the essentials rather than
    // spend a call on a guaranteed 400.
    for (const f of SNAPSHOT_ESSENTIAL_FORMATS) if (!seen.has(f)) out.push(f);
  }
  return out;
}

function readMs(response: Response): number | null {
  const raw = response.headers.get("X-Browser-Ms-Used");
  if (raw == null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function sumMs(a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return a + b;
}

async function attemptSnapshot(
  url: string,
  env: Required<BrowserRenderingEnv>,
  formats: SnapshotFormat[],
  fetchImpl: typeof fetch
): Promise<Attempt> {
  const apiUrl = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/browser-rendering/snapshot`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), SNAPSHOT_TIMEOUT);
  let response: Response;
  try {
    response = await fetchImpl(apiUrl, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${env.CLOUDFLARE_BROWSER_RENDERING_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url, formats, gotoOptions: BROWSER_RENDERING_GOTO }),
    });
  } catch (err) {
    clearTimeout(timeoutId);
    if (err instanceof Error && err.name === "AbortError") {
      return {
        ok: false,
        status: null,
        error: "browser-snapshot-timeout",
        userMessage: "Page took too long to load. Try pasting the content manually.",
        ms: null,
      };
    }
    return {
      ok: false,
      status: null,
      error: `browser-snapshot-network: ${err instanceof Error ? err.message : String(err)}`,
      userMessage: FAIL_MESSAGE,
      ms: null,
    };
  }
  clearTimeout(timeoutId);
  const ms = readMs(response);
  if (!response.ok) {
    const detail = await readApiErrorDetail(response);
    return {
      ok: false,
      status: response.status,
      error: `browser-snapshot-http-${response.status}${detail ? `: ${detail}` : ""}`,
      userMessage: FAIL_MESSAGE,
      ms,
    };
  }
  type Envelope = {
    success?: boolean;
    result?: Record<string, unknown>;
    meta?: { finalUrl?: unknown; status?: unknown; title?: unknown };
    errors?: Array<{ message?: string }>;
  };
  const body = (await response.json().catch(() => null)) as Envelope | null;
  if (!body || !body.success || !body.result || typeof body.result !== "object") {
    return {
      ok: false,
      status: response.status,
      error: `browser-snapshot-envelope: ${body?.errors?.[0]?.message ?? "no-body"}`,
      userMessage: FAIL_MESSAGE,
      ms,
    };
  }
  const r = body.result;
  const capture: SnapshotCapture = {};
  if (typeof r.content === "string") capture.content = r.content;
  if (typeof r.markdown === "string") capture.markdown = r.markdown;
  if (Array.isArray(r.links))
    capture.links = r.links.filter((l): l is string => typeof l === "string");
  if (typeof r.screenshot === "string") capture.screenshot = r.screenshot;
  if (typeof r.pdf === "string") capture.pdf = r.pdf;

  // Same lesson as /content: the browser renders an interstitial and reports
  // it as a success. Check whichever page text we have.
  const pageText = capture.content ?? capture.markdown ?? "";
  const challenge = detectChallengePage(pageText);
  if (challenge.isChallenge) {
    return {
      ok: false,
      status: response.status,
      error: `browser-snapshot-challenge-page:${challenge.vendor}`,
      userMessage: CHALLENGE_USER_MESSAGE,
      ms,
    };
  }
  const meta: SnapshotMeta = {};
  if (typeof body.meta?.finalUrl === "string") meta.finalUrl = body.meta.finalUrl;
  if (typeof body.meta?.status === "number") meta.status = body.meta.status;
  if (typeof body.meta?.title === "string") meta.title = body.meta.title;
  return { ok: true, capture, meta, ms };
}

/** A failure the essential-only retry cannot fix. */
function isRetryable(a: Extract<Attempt, { ok: false }>): boolean {
  // A challenge page or an auth/rate refusal will refuse the retry too, and a
  // timeout already spent the budget. Anything else may be one format failing.
  if (a.error.includes("challenge-page")) return false;
  if (a.error === "browser-snapshot-timeout") return false;
  if (a.status === 401 || a.status === 403 || a.status === 429) return false;
  return true;
}

/**
 * Capture `formats` from one page load. On failure, when the request asked for
 * more than the essentials, retry ONCE with the essentials only (markdown +
 * links unless the caller names its own).
 *
 * The first hop is SSRF-checked here; later hops happen inside Cloudflare's
 * browser and cannot be (same documented residual as `/content`).
 */
export async function snapshotViaBrowserRendering(
  url: string,
  env: BrowserRenderingEnv,
  formats: readonly SnapshotFormat[],
  opts: {
    fetchImpl?: typeof fetch;
    /**
     * What the one retry keeps (default markdown + links). A caller that
     * extracts from the rendered HTML passes `["content", "links"]`, so a
     * failed extra format never costs it the page source (OPE-1693 step 2).
     */
    essentialFormats?: readonly SnapshotFormat[];
  } = {}
): Promise<SnapshotOutcome> {
  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_BROWSER_RENDERING_TOKEN) {
    return {
      ok: false,
      status: null,
      error: "browser-rendering-unconfigured",
      userMessage: FAIL_MESSAGE,
      browserMsUsed: null,
    };
  }
  try {
    const target = new URL(url);
    if (
      (target.protocol !== "http:" && target.protocol !== "https:") ||
      isBlockedSsrfHost(target.hostname)
    ) {
      return {
        ok: false,
        status: null,
        error: "blocked_host",
        userMessage: FAIL_MESSAGE,
        browserMsUsed: null,
      };
    }
  } catch {
    return {
      ok: false,
      status: null,
      error: "invalid_url",
      userMessage: FAIL_MESSAGE,
      browserMsUsed: null,
    };
  }
  const creds = {
    CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_BROWSER_RENDERING_TOKEN: env.CLOUDFLARE_BROWSER_RENDERING_TOKEN,
  };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const essentials = normalizeSnapshotFormats(opts.essentialFormats ?? SNAPSHOT_ESSENTIAL_FORMATS);
  const wanted = normalizeSnapshotFormats(formats);

  const first = await attemptSnapshot(url, creds, wanted, fetchImpl);
  if (first.ok) {
    return { ok: true, formats: wanted, ...first.capture, ...first.meta, browserMsUsed: first.ms };
  }
  const dropped = wanted.filter((f) => !essentials.includes(f));
  if (dropped.length === 0 || !isRetryable(first)) {
    return {
      ok: false,
      status: first.status,
      error: first.error,
      userMessage: first.userMessage,
      browserMsUsed: first.ms,
    };
  }
  const second = await attemptSnapshot(url, creds, essentials, fetchImpl);
  const ms = sumMs(first.ms, second.ms);
  if (second.ok) {
    return {
      ok: true,
      formats: essentials,
      ...second.capture,
      ...second.meta,
      browserMsUsed: ms,
      degraded: { droppedFormats: dropped, firstError: first.error },
    };
  }
  return {
    ok: false,
    status: second.status,
    error: second.error,
    userMessage: second.userMessage,
    browserMsUsed: ms,
    firstError: first.error,
  };
}

/** The formats the HTML-reading escalation asks for, and keeps on a retry. */
export const SNAPSHOT_HTML_FORMATS: readonly SnapshotFormat[] = ["content", "links"];

/**
 * OPE-1693 step 2 — the Browser-Rendering escalation as ONE `/snapshot` call,
 * shaped like `fetchViaBrowserRendering` (`/content`) so the extraction that
 * reads its HTML is unchanged. What it adds: the post-redirect `finalUrl`
 * (the `/content` path never had one) and the browser time used.
 *
 * Asks for `content` + `links` and keeps both on a retry, so nothing can be
 * dropped and a page costs one browser load, as `/content` did. No screenshot:
 * nothing reads one yet, and under `/snapshot` an extra format is an extra way
 * for the whole request to fail.
 */
export async function fetchViaBrowserSnapshot(
  url: string,
  env: BrowserRenderingEnv,
  opts: { fetchImpl?: typeof fetch } = {}
): Promise<FetchOutcome & { browserMsUsed?: number | null }> {
  const snap = await snapshotViaBrowserRendering(url, env, SNAPSHOT_HTML_FORMATS, {
    fetchImpl: opts.fetchImpl,
    essentialFormats: SNAPSHOT_HTML_FORMATS,
  });
  if (!snap.ok) {
    return {
      ok: false,
      status: snap.status,
      error: snap.error,
      userMessage: snap.userMessage,
      browserMsUsed: snap.browserMsUsed,
    };
  }
  if (typeof snap.content !== "string") {
    return {
      ok: false,
      status: snap.status ?? null,
      error: "browser-snapshot-no-content",
      userMessage: "Could not fetch page. Try pasting the content manually.",
      browserMsUsed: snap.browserMsUsed,
    };
  }
  return {
    ok: true,
    html: snap.content,
    finalUrl: snap.finalUrl,
    browserMsUsed: snap.browserMsUsed,
  };
}
