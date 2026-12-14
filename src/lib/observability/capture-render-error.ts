/**
 * OPE-80 — server-side render-error capture core.
 *
 * The OPE-25 client pipeline persists what the browser sees, but React redacts
 * a server render error to an opaque `digest` before it reaches the client, so
 * the user-reported row never carries the REAL message or stack. This module is
 * the testable core wired to Next's stable `onRequestError` hook
 * (src/instrumentation.ts): it writes ONE `error_logs` row with the true
 * message + stack + digest, plus the queryable `route` column — so a client row
 * (source='client') and the server row (source='server-render') for the same
 * failure are JOINABLE on `digest` and both filterable by `route`.
 *
 * Invariants:
 *   - DEFENSIVE: the whole body is wrapped so a logging failure NEVER throws —
 *     a broken log write must not compound the render failure that triggered it.
 *   - SECURITY: only message / stack / digest / route / method / user-agent are
 *     persisted. NEVER request bodies, cookies, or auth headers. The UA is the
 *     one header read (OPE-1738): without it a server-render row cannot say
 *     whether its sender is a current client or a stale tab on an old build.
 */
import { errorLogs } from "@/lib/db/schema";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { errorCauseMessages } from "@takemetothefair/utils";
import { getCloudflareRateLimitKv } from "@/lib/cloudflare";
import { bufferFailedErrorLog, type ErrorLogRow } from "@/lib/observability/error-log-buffer";
import { isReadOnlyDb } from "@/lib/test-submission/read-only-db";

/** Truncation caps — keep a single row bounded even for pathological errors. */
const MAX_MESSAGE_CHARS = 4_000;
const MAX_STACK_CHARS = 8_000;
const MAX_DIGEST_CHARS = 256;
const MAX_USER_AGENT_CHARS = 512;

/** Next passes request headers as a plain record (Node IncomingHttpHeaders shape). */
type RequestHeaders = Record<string, string | string[] | undefined>;

/**
 * OPE-1738 — read the request's User-Agent, and only that header. Next's
 * `onRequestError` hands us `request.headers`; a header value may be an array.
 */
export function userAgentFromHeaders(headers: RequestHeaders | undefined): string | null {
  if (!headers || typeof headers !== "object") return null;
  const value = headers["user-agent"];
  const ua = Array.isArray(value) ? value[0] : value;
  return typeof ua === "string" && ua.length > 0 ? truncate(ua, MAX_USER_AGENT_CHARS) : null;
}

export interface CaptureServerRenderErrorArgs {
  /** The thrown value from `onRequestError` — usually an Error, but not guaranteed. */
  error: unknown;
  /** The Next `onRequestError` request descriptor (path, method and the user-agent header are read). */
  request?: { path?: string; method?: string; headers?: RequestHeaders };
  /** The Next `onRequestError` context descriptor. */
  context?: { routePath?: string; routerKind?: string; routeType?: string };
}

/**
 * OPE-1601 — error objects already written. A page's `generateMetadata` and its
 * component read through one cached fetcher, so a failed read rejects both with
 * the SAME object and Next reports it twice: 74 same-second pairs of
 * `server-render` rows in the 2026-11-09 D1 burst. Identity rather than message,
 * so two visitors hitting the same fault still write two rows.
 */
const capturedErrors = new WeakSet<object>();

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…[truncated]` : value;
}

/**
 * Persist one `error_logs` row describing a server render/route error. Never
 * throws: on any failure it falls back to `console.error` only.
 *
 * `db` is nullable so a missing binding (off-CF / partial context) is a no-op
 * rather than a crash.
 */
export async function captureServerRenderError(
  db: DrizzleD1Database<Record<string, unknown>> | null,
  args: CaptureServerRenderErrorArgs
): Promise<void> {
  let row: ErrorLogRow | null = null;
  try {
    const { error, request, context } = args;

    if (typeof error === "object" && error !== null) {
      if (capturedErrors.has(error)) return;
      capturedErrors.add(error);
    }

    const err = error as
      { message?: unknown; stack?: unknown; digest?: unknown } | null | undefined;

    // OPE-1030 — with the cause chain, and truncation applied to the wrapper
    // text rather than the cause: 225 `/blog` render errors on 2026-09-12 were
    // stored as `Failed query: … params: …` with the D1 error only on `.cause`.
    const rawMessage =
      err && typeof err.message === "string" && err.message.length > 0
        ? err.message
        : String(error);
    const causeTail = errorCauseMessages(error)
      .filter((c) => !rawMessage.includes(c))
      .map((c) => `\ncause: ${c}`)
      .join("");
    // No cause → byte-identical to the old `truncate(rawMessage, MAX)`.
    const message =
      truncate(rawMessage, Math.max(0, MAX_MESSAGE_CHARS - causeTail.length)) + causeTail;

    const stackTrace =
      err && typeof err.stack === "string" && err.stack.length > 0
        ? truncate(err.stack, MAX_STACK_CHARS)
        : null;

    const digest =
      err && typeof err.digest === "string" && err.digest.length > 0
        ? truncate(err.digest, MAX_DIGEST_CHARS)
        : null;

    const route = request?.path ?? context?.routePath ?? null;
    const method = request?.method ?? null;
    const userAgent = userAgentFromHeaders(request?.headers);

    // Always surface to `wrangler tail` regardless of whether the D1 write lands.
    console.error(
      `[server-render] ${message}${route ? ` (route=${route})` : ""}${digest ? ` digest=${digest}` : ""}`
    );

    if (!db) return;

    row = {
      id: crypto.randomUUID(),
      timestamp: new Date(),
      level: "error",
      source: "server-render",
      message,
      stackTrace,
      digest,
      route,
      method,
      userAgent,
      // Mirror route into `url` so existing url-based error queries also find it.
      url: route,
      // SECURITY: context holds only routing metadata — no bodies/cookies/headers.
      context: JSON.stringify({
        routerKind: context?.routerKind ?? null,
        routeType: context?.routeType ?? null,
        routePath: context?.routePath ?? null,
      }),
    };
    await db.insert(errorLogs).values(row as typeof errorLogs.$inferInsert);
  } catch (captureErr) {
    // A logging failure must never compound the render failure that caused it.
    console.error("[captureServerRenderError] failed to persist render error:", captureErr);
    // OPE-1664 — the row was built and only the D1 write failed (usually an
    // overload): keep it in KV for the */10 replay cron. Never throws.
    // Not for a dry-run (OPE-1625 readOnlyDb) handle, which refuses on purpose.
    if (row && !isReadOnlyDb(db)) await bufferFailedErrorLog(getCloudflareRateLimitKv, row);
  }
}
