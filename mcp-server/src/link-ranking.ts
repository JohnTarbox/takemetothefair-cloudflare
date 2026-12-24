/**
 * OPE-1894 scope 2 (John, 2026-12-23) — which links an over-long email gets
 * read. The pipeline opens at most LINK_CAP links per email. It used to open
 * the FIRST ten, so a newsletter whose footer or "best of" links came early
 * pushed real event pages out without a word. Now it opens the likeliest:
 *
 *   1. pages that look like one event (path names an event, calendar, tickets,
 *      show, fair or festival), in email order
 *   2. everything else, in email order
 *   3. home pages and "best of" / listicle pages
 *
 * At or under the cap nothing is reordered: every link is read, in email order.
 *
 * Pure and deterministic — the workflow recomputes it on every replay.
 */
import { isAiAnswerLink } from "@takemetothefair/utils";
import type { ScannedUrl } from "./source-dispositions.js";

export const LINK_CAP = 10;

const EVENT_PATH_RE = /event|calendar|tickets|show|fair|festival/i;
/** "best-fall-fairs", "top-10-shows", "things-to-do": about many events, not one. */
const LISTICLE_PATH_RE = /(?:^|[/_-])(?:best|top-?\d+|\d+-best|things-to-do|roundup)(?=$|[/_-])/i;

function linkRank(url: string): 0 | 1 | 2 {
  let path: string;
  let search: string;
  try {
    ({ pathname: path, search } = new URL(url));
  } catch {
    return 1;
  }
  if (path.replace(/\/+$/, "") === "" && !search) return 2;
  if (LISTICLE_PATH_RE.test(path)) return 2;
  return EVENT_PATH_RE.test(path) ? 0 : 1;
}

export interface LinkSelection {
  /** Links to open, likeliest first when over the cap. */
  read: string[];
  /** Links not opened because of the cap, in email order. */
  skipped: string[];
}

export const NO_LINKS: LinkSelection = { read: [], skipped: [] };

/** Links that are never candidates (denylisted hosts, shared AI answers) take
 *  no slot and are not reported as skipped: they have their own disposition. */
export function selectLinks(scanned: readonly ScannedUrl[], cap: number = LINK_CAP): LinkSelection {
  const eligible = scanned.filter((s) => !s.denylisted && !isAiAnswerLink(s.url)).map((s) => s.url);
  if (eligible.length <= cap) return { read: eligible, skipped: [] };
  const read = eligible
    .map((url, i) => ({ url, i, rank: linkRank(url) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .slice(0, cap)
    .map((x) => x.url);
  const chosen = new Set(read);
  return { read, skipped: eligible.filter((u) => !chosen.has(u)) };
}

/** What the reply needs to name the unread links. Primitives only: replyParams
 *  must survive JSON. Empty when nothing was skipped. */
export function skippedLinkParams(sel: LinkSelection): {
  linksTotal?: number;
  linksRead?: number;
  skippedLinksText?: string;
} {
  if (sel.skipped.length === 0) return {};
  return {
    linksTotal: sel.read.length + sel.skipped.length,
    linksRead: sel.read.length,
    skippedLinksText: sel.skipped.join("\n"),
  };
}
