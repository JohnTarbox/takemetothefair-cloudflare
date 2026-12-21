/**
 * Token-free reads of this PUBLIC repo that do not touch the GitHub REST API.
 *
 * The REST API's unauthenticated limit is 60/hour per egress IP, and a Worker
 * shares Cloudflare's egress IPs with every other tenant. Measured on the
 * ci-trigger-watchdog's own heartbeat rows, 2026-12-07 → 12-20: about three
 * of every four hourly samples read `commits HTTP 403`. The routes below are
 * served by github.com itself, not api.github.com, and answered 200 with no
 * x-ratelimit headers when measured (OPE-1739 on 2026-12-01, OPE-1239 on
 * 2026-12-21).
 *
 * Every reader returns null plus a reason on any failure or unexpected shape —
 * callers treat null as "could not tell", never as "no".
 *
 * Lives in its own module because deploy-lag-watch already imports from
 * ci-trigger-watchdog; sharing through either would make the import circular.
 */

export const GITHUB_REPO = "JohnTarbox/takemetothefair-cloudflare";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const USER_AGENT = "meetmeatthefair-mcp-github-public-read";

/**
 * OPE-1739 — git's smart-HTTP ref advertisement. Measured 2026-12-01: 200
 * `application/x-git-upload-pack-advertisement`, no x-ratelimit headers, and
 * the `refs/heads/main` line equal to `git rev-parse origin/main`.
 */
export const MAIN_REFS_URL = `https://github.com/${GITHUB_REPO}.git/info/refs?service=git-upload-pack`;

/** The `refs/heads/main` SHA in a pkt-line ref advertisement, or null. */
export function parseMainFromRefAdvertisement(body: string): string | null {
  // Each pkt-line is `<4 hex length><40 hex sha> <ref>`, ended by `\n` (or by
  // `\0` + capabilities on the first ref line).
  const m = /[0-9a-f]{4}([0-9a-f]{40}) refs\/heads\/main(?:\0|\n|$)/.exec(body);
  return m ? m[1] : null;
}

export async function readMainHeadViaGitRefs(
  fetchImpl: FetchLike
): Promise<{ sha: string | null; note: string }> {
  try {
    const r = await fetchImpl(MAIN_REFS_URL, { headers: { "User-Agent": USER_AGENT } });
    if (!r.ok) return { sha: null, note: `refs HTTP ${r.status}` };
    const sha = parseMainFromRefAdvertisement(await r.text());
    return sha ? { sha, note: "ok (git refs)" } : { sha: null, note: "refs shape" };
  } catch (err) {
    return {
      sha: null,
      note: `refs fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * OPE-1239 — main's commit Atom feed. Each `<entry>` carries
 * `<id>tag:github.com,2008:Grit::Commit/<sha></id>` and `<updated>`, which is
 * the committer date (measured 2026-12-21: 870ffed7 → 02:28:44Z, its squash
 * merge time).
 */
export const MAIN_COMMITS_ATOM_URL = `https://github.com/${GITHUB_REPO}/commits/main.atom`;

/** The `<updated>` time of the entry for `sha`, or null if the feed has no such entry. */
export function parseCommitDateFromAtom(body: string, sha: string): Date | null {
  for (const entry of body.split("<entry>").slice(1)) {
    if (!entry.includes(`Grit::Commit/${sha}<`)) continue;
    const m = /<updated>([^<]+)<\/updated>/.exec(entry);
    if (!m) return null;
    const d = new Date(m[1]);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export async function readCommitDateViaAtom(
  fetchImpl: FetchLike,
  sha: string
): Promise<{ committedAt: Date | null; note: string }> {
  try {
    const r = await fetchImpl(MAIN_COMMITS_ATOM_URL, { headers: { "User-Agent": USER_AGENT } });
    if (!r.ok) return { committedAt: null, note: `atom HTTP ${r.status}` };
    const committedAt = parseCommitDateFromAtom(await r.text(), sha);
    return committedAt
      ? { committedAt, note: "ok (atom)" }
      : { committedAt: null, note: "atom: no entry" };
  } catch (err) {
    return {
      committedAt: null,
      note: `atom fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * OPE-1239 — the ci.yml run list on github.com, filtered SERVER-side to push
 * runs on main. Measured 2026-12-21: with `event:push` every row carried
 * `"action":"pushed"` (23 of 23); with `event:pull_request` none did (20
 * `opened`, 5 `synchronize`). HEAD's push run is the newest one, so page 1
 * holds it whenever it exists.
 */
export const CI_PUSH_RUNS_URL = `https://github.com/${GITHUB_REPO}/actions/workflows/ci.yml?query=${encodeURIComponent("event:push branch:main")}`;

/**
 * Push runs for `sha` on the page, or null when the page shows no push-run row
 * at all. A row is `"linkUrl":"/<repo>/commit/<40 hex>","action":"pushed"`. If
 * GitHub changes that markup, NO row matches and the answer is null ("could
 * not tell"), so a layout change cannot read as a missing run.
 */
export function countPushRunsInActionsHtml(
  html: string,
  sha: string
): { pushRuns: number | null; rowsSeen: number } {
  const row = new RegExp(`/${GITHUB_REPO}/commit/([0-9a-f]{40})","action":"pushed"`, "g");
  let rowsSeen = 0;
  let pushRuns = 0;
  for (const m of html.matchAll(row)) {
    rowsSeen++;
    if (m[1] === sha) pushRuns++;
  }
  return { pushRuns: rowsSeen > 0 ? pushRuns : null, rowsSeen };
}

export async function readPushRunsViaActionsPage(
  fetchImpl: FetchLike,
  sha: string
): Promise<{ pushRuns: number | null; note: string }> {
  try {
    const r = await fetchImpl(CI_PUSH_RUNS_URL, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
    });
    if (!r.ok) return { pushRuns: null, note: `actions page HTTP ${r.status}` };
    const { pushRuns, rowsSeen } = countPushRunsInActionsHtml(await r.text(), sha);
    return pushRuns === null
      ? { pushRuns: null, note: "actions page: no push-run rows" }
      : { pushRuns, note: `ok (actions page, ${rowsSeen} rows)` };
  } catch (err) {
    return {
      pushRuns: null,
      note: `actions page fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
