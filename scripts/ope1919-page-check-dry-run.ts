/**
 * OPE-1919 — DRY RUN of the extended page-check rule. Reads nothing from D1 and
 * writes nothing anywhere except the two report files: the listing rows come
 * from a JSON file exported read-only beforehand, and each organizer page is
 * fetched fresh and run through `checkOrganizerPage` (the same pure code the
 * live rule would use).
 *
 * Usage:
 *   npx tsx scripts/ope1919-page-check-dry-run.ts <rows.json> <out-dir>
 *
 * rows.json: [{ id, slug, name, start, end (unix seconds), city, venue?, lc, dc,
 *               urls (comma-separated), promoterWebsite? }]
 *
 * `promoterWebsite` lets the shared aggregator rule accept the organizer's own
 * page on a host that is otherwise a tourism/aggregator site (OPE-1231).
 *
 * Dates only (John, 2026-12-28, option A): proposes `dates_confirmed` and the
 * TENTATIVE → SCHEDULED lifecycle move, nothing else.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { organizerHostsFrom } from "../packages/utils/src/dates-confirmed-gate";
import {
  checkOrganizerPage,
  pageSourceRefusal,
  pagesDisagree,
  type PageCheck,
  type ListingFacts,
} from "../mcp-server/src/events/page-fact-check";

interface Row {
  id: string;
  slug: string;
  name: string;
  start: number;
  end: number | null;
  city: string | null;
  venue?: string | null;
  lc: string | null;
  dc: number | null;
  urls: string | null;
  promoterWebsite?: string | null;
}

const MAX_URLS = 3;
const CONCURRENCY = 6;
const TIMEOUT_MS = 20000;

async function fetchHtml(
  url: string
): Promise<{ ok: true; html: string } | { ok: false; why: string }> {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "user-agent":
          "Mozilla/5.0 (compatible; MeetMeAtTheFairBot/1.0; +https://meetmeatthefair.com)",
        accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) return { ok: false, why: `HTTP ${res.status}` };
    const type = res.headers.get("content-type") ?? "";
    if (!/html|xml|text\/plain/i.test(type))
      return { ok: false, why: `not html (${type.split(";")[0]})` };
    return { ok: true, html: await res.text() };
  } catch (e) {
    return {
      ok: false,
      why: e instanceof Error ? e.name + ": " + e.message.slice(0, 80) : String(e),
    };
  }
}

interface Outcome {
  slug: string;
  name: string;
  start: string;
  end: string;
  lifecycle: string | null;
  verdict: "agrees" | "held";
  holdReason?: string;
  holdDetail?: string;
  url?: string;
  proposals: PageCheck["proposals"];
  pages: { url: string; result: string }[];
}

async function checkRow(r: Row): Promise<Outcome> {
  const listing: ListingFacts = {
    name: r.name,
    city: r.city,
    venue: r.venue ?? null,
    startDate: new Date(r.start * 1000),
    endDate: r.end ? new Date(r.end * 1000) : null,
    lifecycle: r.lc,
    datesConfirmed: r.dc === 1,
  };
  const urls = (r.urls ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean)
    .slice(0, MAX_URLS);
  const base = {
    slug: r.slug,
    name: r.name,
    start: new Date(r.start * 1000).toISOString().slice(0, 10),
    end: new Date((r.end ?? r.start) * 1000).toISOString().slice(0, 10),
    lifecycle: r.lc,
  };
  const checks: { url: string; check: PageCheck }[] = [];
  const pages: Outcome["pages"] = [];
  let lastFail = "no_url";
  const organizerHosts = organizerHostsFrom([r.promoterWebsite]);
  for (const url of urls) {
    const refused = pageSourceRefusal(url, organizerHosts);
    if (refused) {
      pages.push({ url, result: `not_organizer_page: ${refused}` });
      lastFail = "aggregator";
      continue;
    }
    const page = await fetchHtml(url);
    if (!page.ok) {
      pages.push({ url, result: `fetch_failed: ${page.why}` });
      lastFail = "fetch_failed";
      continue;
    }
    const check = checkOrganizerPage(page.html, listing);
    checks.push({ url, check });
    pages.push({
      url,
      result: check.datesAgree
        ? "agrees"
        : `${check.hold?.reason}${check.hold?.detail ? ` (${check.hold.detail})` : ""}`,
    });
  }
  const disagree = pagesDisagree(checks.map((c) => c.check));
  const agreeing = checks.find((c) => c.check.datesAgree);
  if (disagree) {
    return {
      ...base,
      verdict: "held",
      holdReason: "pages_disagree",
      holdDetail: disagree,
      proposals: [],
      pages,
    };
  }
  if (agreeing) {
    return {
      ...base,
      verdict: "agrees",
      url: agreeing.url,
      proposals: agreeing.check.proposals,
      pages,
    };
  }
  const firstHeld = checks[0]?.check.hold;
  return {
    ...base,
    verdict: "held",
    holdReason: firstHeld?.reason ?? lastFail,
    holdDetail: firstHeld?.detail,
    proposals: [],
    pages,
  };
}

async function main() {
  const [inFile, outDir] = process.argv.slice(2);
  if (!inFile || !outDir) throw new Error("usage: <rows.json> <out-dir>");
  const rows: Row[] = JSON.parse(readFileSync(inFile, "utf8"));
  const out: Outcome[] = new Array(rows.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (i < rows.length) {
        const k = i++;
        out[k] = await checkRow(rows[k]);
      }
    })
  );
  writeFileSync(join(outDir, "dry-run.json"), JSON.stringify(out, null, 1));

  const tally = (xs: string[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
    return [...m.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k} ×${v}`)
      .join(", ");
  };
  const agrees = out.filter((o) => o.verdict === "agrees");
  const held = out.filter((o) => o.verdict === "held");
  const props = agrees.flatMap((o) => o.proposals.map((p) => ({ o, p })));
  const lines: string[] = [];
  lines.push(
    `Listings checked: ${out.length}. Dates agree: ${agrees.length}. Held: ${held.length}.`
  );
  lines.push(`Held by reason: ${tally(held.map((o) => o.holdReason ?? "?"))}`);
  lines.push(`Proposed writes: ${props.length} (${tally(props.map((x) => x.p.field))})`);
  lines.push("");
  lines.push("| # | listing | field | proposed | quote | page |");
  lines.push("| -- | -- | -- | -- | -- | -- |");
  props.forEach(({ o, p }, n) => {
    const q = p.quote.replace(/\|/g, "/").slice(0, 160);
    lines.push(`| ${n + 1} | ${o.slug} | ${p.field} | ${p.value} | "${q}" | ${o.url} |`);
  });
  lines.push("");
  lines.push("| held listing | reason | detail |");
  lines.push("| -- | -- | -- |");
  for (const o of held)
    lines.push(
      `| ${o.slug} | ${o.holdReason} | ${(o.holdDetail ?? o.pages.map((p) => p.result).join("; ")).replace(/\|/g, "/").slice(0, 120)} |`
    );
  writeFileSync(join(outDir, "dry-run.md"), lines.join("\n"));
  console.log(lines.slice(0, 4).join("\n"));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
