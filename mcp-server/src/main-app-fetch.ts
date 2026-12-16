import { internalKeyToSend } from "@takemetothefair/utils";
/**
 * OPE-258 — the one way the MCP Worker talks to the main app.
 *
 * ## The bug this exists to fix
 *
 * MCP→main-app subrequests carrying `X-Internal-Key` returned **401 only when
 * issued from the `fetch()` handler** (the legacy `mmatf_` tool path), while
 * byte-identical calls from `scheduled()` / workflows / the OAuth Durable
 * Object were accepted. Verified across three investigation cycles:
 *
 *   - the key value is IDENTICAL across entrypoints (sha256 prefix `fb5f62c4`,
 *     len 64 from both `fetch` and `scheduled`) — not an env divergence
 *   - no `[vars]` shadows the secret; both hold it as `secret_text`
 *   - it reproduces on a freshly-deployed isolate — not a stale isolate
 *   - the failing and working routes share ONE comparison (`internalKeyMatches`
 *     in the main app) — not an endpoint or middleware difference
 *   - crons are demonstrably healthy: the `*​/10` kpi cron wrote
 *     `admin_actions` at 2026-07-28T00:30:05Z, and there are zero
 *     `mcp:schedule:*` auth errors in 7 days
 *
 * The only remaining variable is the Cloudflare execution context: the fetch
 * handler issues its subrequest while handling an inbound client request; the
 * scheduled handler has no ambient inbound request.
 *
 * ## The fix
 *
 * Stop depending on that context. A **service binding** is a direct
 * Worker-to-Worker invocation — it never traverses DNS, the edge, or any
 * routing layer that could differ between entrypoints. It is also faster and
 * cheaper than a public round-trip on our own zone.
 *
 * The binding was previously commented out in `mcp-server/wrangler.toml` with
 * the reason: *"our main app is on Pages, which needs a different binding
 * syntax that's still TBD."* **That blocker is obsolete** — since the
 * 2026-06-10 OpenNext cutover the main app is the `meetmeatthefair-app`
 * Worker (confirmed present in the account), which is an ordinary service
 * binding target.
 *
 * ## Belt and braces
 *
 * A binding failure falls back to the public URL rather than throwing, so this
 * is strictly safer than the previous `env.MAIN_APP ? binding : fetch` with no
 * fallback. And every call stamps `X-MMATF-Entrypoint`, so if a 401 ever
 * recurs the main app's `api-auth:internal-key-refused` log names the
 * entrypoint that produced it instead of leaving us to guess again.
 */

/**
 * OPE-1031 — the one way to build a Request for the MAIN_APP service binding.
 *
 * A `new Request(url)` carries NO `Host` header: a public `fetch()` adds one on
 * the wire, but a service binding hands the Request object across as-is. On the
 * main app, OpenNext's edge converter re-issues the request with
 * `{ ...headers, "x-forwarded-host": headers.host }`, `new Headers()` coerces
 * that `undefined` to the STRING "undefined", and the request handler copies
 * `x-forwarded-host` into `host`. Every route therefore saw
 * `request.url === "https://undefined/..."` — which OPE-314's upload slot
 * minted into its URLs 21 times after #798 papered over it with a fallback.
 *
 * So the host is set here, from the URL the caller already names, and a base
 * URL without a real host throws instead of minting one. Bypassing this helper
 * is blocked by `__tests__/main-app-binding-host-ope1031.test.ts`.
 */
export function mainAppBindingRequest(url: string, init?: RequestInit): Request {
  const host = realHostOf(url);
  if (!host) {
    throw new Error(
      `mainAppBindingRequest: "${url}" has no usable host — MAIN_APP_URL is unset or malformed on the MCP Worker.`
    );
  }
  const headers = new Headers(init?.headers);
  if (!headers.has("host")) headers.set("host", host);
  return new Request(url, { ...init, headers });
}

/** The URL's host, or null when it is missing or a stringified nullish. */
export function realHostOf(url: string | undefined | null): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const hostname = parsed.hostname;
  if (!hostname || hostname === "undefined" || hostname === "null") return null;
  return parsed.host;
}

/** Which Worker entrypoint issued the call. The dimension OPE-258 lacked. */
export type McpEntrypoint = "fetch" | "scheduled" | "queue" | "workflow" | "durable-object";

export interface MainAppEnv {
  MAIN_APP_URL?: string;
  INTERNAL_API_KEY?: string;
  MAIN_APP?: { fetch: (req: Request) => Promise<Response> };
}

export interface MainAppFetchOptions {
  method?: string;
  /** Extra headers. `X-Internal-Key` and the entrypoint stamp are added here. */
  headers?: Record<string, string>;
  body?: BodyInit | null;
}

/**
 * Call a main-app route with internal-key auth.
 *
 * `path` is an absolute path (`/api/admin/...`). Returns the raw Response so
 * callers keep their own status/parse handling.
 *
 * Throws only if neither transport is configured — an unconfigured worker is a
 * deployment error worth surfacing, unlike a transient binding hiccup.
 */
export async function mainAppFetch(
  env: MainAppEnv,
  path: string,
  entrypoint: McpEntrypoint,
  options: MainAppFetchOptions = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
    "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY) ?? "",
    "X-MMATF-Entrypoint": entrypoint,
  };
  // Hostname is irrelevant to a service binding, but Request requires a valid
  // URL — use the public host so the route resolves identically either way.
  const url = `${env.MAIN_APP_URL || "https://meetmeatthefair.com"}${path}`;
  const init: RequestInit = {
    method: options.method ?? "GET",
    headers,
    ...(options.body != null ? { body: options.body } : {}),
  };

  if (env.MAIN_APP) {
    // Built outside the try: a hostless base URL is a config error to surface,
    // not a binding blip to fall through.
    const bindingRequest = mainAppBindingRequest(url, init);
    try {
      return await env.MAIN_APP.fetch(bindingRequest);
    } catch {
      // Fall through to the public path — a binding blip must not take out a
      // working call. The previous code had no such fallback.
    }
  }

  if (!env.INTERNAL_API_KEY) {
    throw new Error("mainAppFetch: INTERNAL_API_KEY is not configured on the MCP Worker.");
  }
  return fetch(url, init);
}

/**
 * OPE-1832 — a drop-in for `fetch(url, init)` on a main-app URL that takes the
 * service binding when there is one. For call sites that build their own URL,
 * headers and timeout; new code should use {@link mainAppFetch}.
 *
 * If the binding throws, only a read (GET/HEAD) is retried on the public URL. A
 * write may already have run on the other side, and a second POST could create a
 * second event or send a newsletter twice, so it throws, as `fetch` would.
 *
 * `env` is loosely typed because many tools declare only the fields they read;
 * the object they are handed at run time is the Worker's whole env.
 */
export async function mainAppFetchUrl(
  env: object | undefined,
  url: string | URL,
  init: RequestInit = {}
): Promise<Response> {
  const binding = (env as MainAppEnv | undefined)?.MAIN_APP;
  if (!binding) return fetch(url, init);
  const request = mainAppBindingRequest(String(url), init);
  const method = request.method;
  try {
    return await binding.fetch(request);
  } catch (error) {
    // An abort is the caller's own timeout, not a binding fault.
    if ((method === "GET" || method === "HEAD") && !init.signal?.aborted) return fetch(url, init);
    throw error;
  }
}
