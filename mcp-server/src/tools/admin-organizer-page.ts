/**
 * OPE-1693 step 4 — `snapshot_organizer_page`: read an organizer's page through
 * the server, so a scheduled run that has no web fetch of its own can still
 * read it (today those runs leave thin events tagged `needs-enrichment`).
 *
 * John's ruling on OPE-1693 (2026-12-22, option A): use Cloudflare's browser
 * ONLY when a plain page read fails. So this tries the ordinary fetch first
 * (SSRF-guarded on every redirect hop, body capped) and falls back to ONE
 * Browser Run `/snapshot` (markdown + links) only when the plain read is
 * refused, times out, or comes back with no readable text.
 *
 * Read-only: nothing is stored. What it returns is page text for a person or
 * an agent to read, never organizer evidence on its own (the evidence rulings
 * still apply: date, name and venue changes go to John).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  FETCH_TIMEOUT,
  fetchStandard,
  isBlockedSsrfHost,
  isEmptyExtraction,
  shouldEscalate,
  snapshotViaBrowserRendering,
  type BrowserRenderingEnv,
  type FetchOutcome,
  type SnapshotOutcome,
} from "@takemetothefair/site-fetch";
import { htmlToPlainText } from "@takemetothefair/utils";
import { jsonContent } from "../helpers.js";
import type { AuthContext } from "../auth.js";

/** Cap on returned page text: enough for any event page, bounded for the MCP reply. */
export const ORGANIZER_PAGE_TEXT_CAP = 20_000;
/** Cap on returned links. */
export const ORGANIZER_PAGE_LINK_CAP = 200;

export interface OrganizerPageRead {
  url: string;
  ok: boolean;
  /** "standard" = plain fetch; "browser" = Browser Run /snapshot; "failed". */
  method: "standard" | "browser" | "failed";
  final_url: string | null;
  title: string | null;
  text: string | null;
  text_truncated: boolean;
  links: string[];
  /** Browser time this call spent (ms), from `X-Browser-Ms-Used`. Null when the browser was not used. */
  browser_ms_used: number | null;
  /** Why the plain read was not used, when it was not. */
  standard_error: string | null;
  /** Why nothing could be read, when ok is false. */
  error: string | null;
}

export interface OrganizerPageDeps {
  fetchStandard?: (url: string, signal: AbortSignal) => Promise<FetchOutcome>;
  snapshot?: (url: string, env: BrowserRenderingEnv) => Promise<SnapshotOutcome>;
}

function titleOf(html: string): string | null {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const t = m?.[1]?.replace(/\s+/g, " ").trim();
  return t ? t : null;
}

/** Absolute http(s) hrefs from the page, resolved against where it landed, de-duplicated. */
export function linksOf(html: string, base: string): string[] {
  const out = new Set<string>();
  const re = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.size < ORGANIZER_PAGE_LINK_CAP) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw || raw.startsWith("#")) continue;
    try {
      const u = new URL(raw, base);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      u.hash = "";
      out.add(u.href);
    } catch {
      /* not a URL */
    }
  }
  return [...out];
}

function capText(text: string): { text: string; truncated: boolean } {
  if (text.length <= ORGANIZER_PAGE_TEXT_CAP) return { text, truncated: false };
  return { text: text.slice(0, ORGANIZER_PAGE_TEXT_CAP), truncated: true };
}

/**
 * Plain read first; Browser Run `/snapshot` (markdown + links) only when the
 * plain read failed in a way a real browser can fix, or returned no text.
 */
export async function readOrganizerPage(
  rawUrl: string,
  env: BrowserRenderingEnv,
  deps: OrganizerPageDeps = {}
): Promise<OrganizerPageRead> {
  const base: OrganizerPageRead = {
    url: rawUrl,
    ok: false,
    method: "failed",
    final_url: null,
    title: null,
    text: null,
    text_truncated: false,
    links: [],
    browser_ms_used: null,
    standard_error: null,
    error: null,
  };
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ...base, error: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ...base, error: "blocked_protocol" };
  }
  if (isBlockedSsrfHost(parsed.hostname)) {
    return { ...base, error: "blocked_host" };
  }

  const doFetch = deps.fetchStandard ?? fetchStandard;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  let standard: FetchOutcome;
  try {
    standard = await doFetch(parsed.href, controller.signal);
  } finally {
    clearTimeout(timer);
  }

  let escalate: boolean;
  if (standard.ok) {
    const text = htmlToPlainText(standard.html);
    if (!isEmptyExtraction(text)) {
      const landed = standard.finalUrl ?? parsed.href;
      const capped = capText(text);
      return {
        ...base,
        ok: true,
        method: "standard",
        final_url: landed,
        title: titleOf(standard.html),
        text: capped.text,
        text_truncated: capped.truncated,
        links: linksOf(standard.html, landed),
      };
    }
    // OPE-537: a 200 with no readable text is a failed read (a JS-only shell).
    base.standard_error = "empty-extraction";
    escalate = true;
  } else {
    base.standard_error = standard.error;
    escalate = shouldEscalate(standard);
  }
  if (!escalate) {
    return { ...base, error: base.standard_error };
  }

  const snap = await (
    deps.snapshot ?? ((u, e) => snapshotViaBrowserRendering(u, e, ["markdown", "links"]))
  )(parsed.href, env);
  if (!snap.ok) {
    return { ...base, browser_ms_used: snap.browserMsUsed, error: snap.error };
  }
  const text = (snap.markdown ?? "").trim();
  if (isEmptyExtraction(text)) {
    return { ...base, browser_ms_used: snap.browserMsUsed, error: "empty-extraction" };
  }
  const capped = capText(text);
  const landed = snap.finalUrl ?? parsed.href;
  const links = new Set<string>();
  for (const l of snap.links ?? []) {
    if (links.size >= ORGANIZER_PAGE_LINK_CAP) break;
    try {
      const u = new URL(l, landed);
      if (u.protocol === "http:" || u.protocol === "https:") {
        u.hash = "";
        links.add(u.href);
      }
    } catch {
      /* not a URL */
    }
  }
  return {
    ...base,
    ok: true,
    method: "browser",
    final_url: landed,
    title: snap.title ?? null,
    text: capped.text,
    text_truncated: capped.truncated,
    links: [...links],
    browser_ms_used: snap.browserMsUsed,
  };
}

export function registerOrganizerPageTools(
  server: McpServer,
  auth: AuthContext,
  env: BrowserRenderingEnv | undefined
) {
  if (auth.role !== "ADMIN") return;
  server.tool(
    "snapshot_organizer_page",
    "OPE-1693 — read an organizer's web page through the server and return its text, title, where it landed (final_url) and its links. Tries a plain page read first; only when that is refused (401/403/429, a bot challenge), times out, or has no readable text does it use Cloudflare's browser (one Browser Run /snapshot, markdown + links; browser_ms_used says what it cost). Read-only: stores nothing. The text is for reading, not evidence on its own — date, name and venue changes still go to John for review.",
    { url: z.string().url().max(2048) },
    async (p) => ({ content: [jsonContent(await readOrganizerPage(p.url, env ?? {}))] })
  );
}
