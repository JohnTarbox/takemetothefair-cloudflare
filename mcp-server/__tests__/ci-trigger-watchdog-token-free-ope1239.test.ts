/**
 * OPE-1239 (John's 2026-12-20 send-back) — the CI-trigger watchdog must answer
 * without a GITHUB_TOKEN. Measured on prod D1 for 2026-12-07 → 12-20, about
 * three of every four hourly heartbeat rows read `commits HTTP 403`: the REST
 * API's unauthenticated 60/hour limit is shared with Cloudflare's other tenants.
 *
 * The watchdog now reads github.com routes outside that limit — git refs, the
 * commits Atom feed, and the push-filtered Actions page — and touches the REST
 * API only for a fact one of those could not give.
 *
 * Fixtures copy the shapes measured live on 2026-12-21 (870ffed7 on main).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, type TestDb } from "./setup-db.js";
import { runCiTriggerWatchdog, readMainHead } from "../src/ci-trigger-watchdog.js";
import {
  CI_PUSH_RUNS_URL,
  GITHUB_REPO,
  MAIN_COMMITS_ATOM_URL,
  MAIN_REFS_URL,
  countPushRunsInActionsHtml,
  parseCommitDateFromAtom,
} from "../src/github-public-read.js";

const NOW = new Date("2026-12-21T04:00:00Z");
const HEAD = "870ffed7d645446616b85913d9be750392d403fc";
const OLDER = "72f967dd0000000000000000000000000000beef";

const refs = (sha: string) =>
  `001e# service=git-upload-pack\n0000015b${sha} HEAD\0multi_ack side-band-64k\n003f${sha} refs/heads/main\n0000`;

const atomEntry = (sha: string, iso: string) => `
  <entry>
    <id>tag:github.com,2008:Grit::Commit/${sha}</id>
    <link type="text/html" rel="alternate" href="https://github.com/${GITHUB_REPO}/commit/${sha}"/>
    <title>commit</title>
    <updated>${iso}</updated>
  </entry>`;
const atom = (...entries: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><feed><updated>2026-12-21T02:28:44Z</updated>${entries.join("")}</feed>`;

const runRow = (sha: string, id: number) =>
  `{"workflowRunUrl":"/${GITHUB_REPO}/actions/runs/${id}/workflow"},"description":{"primaryText":"Commit","linkText":"${sha.slice(0, 7)}","linkUrl":"/${GITHUB_REPO}/commit/${sha}","action":"pushed","showActor":true}`;
const actionsPage = (...rows: string[]) => `<html><script>${rows.join(",")}</script></html>`;

function fake(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const fetchImpl = async (url: string) => {
    calls.push(url);
    for (const [prefix, respond] of Object.entries(routes))
      if (url.startsWith(prefix)) return respond();
    return new Response("nope", { status: 404 });
  };
  const restCalls = () => calls.filter((u) => u.startsWith("https://api.github.com/"));
  return { fetchImpl, calls, restCalls };
}

const text = (body: string) => () => new Response(body, { status: 200 });
const status = (code: number) => () => new Response("x", { status: code });
const minAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

let db: TestDb;
let sent: Array<{ subject: string }>;
const env = () => ({
  ALERT_EMAIL_TECHNICAL: "ops@example.com",
  EMAIL_JOBS: { send: async (m: { subject: string }) => void sent.push(m) } as never,
});
beforeEach(() => {
  ({ db } = createTestDb());
  sent = [];
});

describe("parsers, on the measured shapes", () => {
  it("Atom: the date of the entry for THAT sha, not the feed's or another entry's", () => {
    const body = atom(
      atomEntry(HEAD, "2026-12-21T02:28:44Z"),
      atomEntry(OLDER, "2026-12-21T01:10:00Z")
    );
    expect(parseCommitDateFromAtom(body, HEAD)?.toISOString()).toBe("2026-12-21T02:28:44.000Z");
    expect(parseCommitDateFromAtom(body, OLDER)?.toISOString()).toBe("2026-12-21T01:10:00.000Z");
    expect(parseCommitDateFromAtom(body, "f".repeat(40))).toBeNull();
  });

  it("Actions page: counts HEAD's push rows, and reports how many rows it examined", () => {
    const page = actionsPage(runRow(HEAD, 3), runRow(OLDER, 2), runRow(OLDER, 1));
    expect(countPushRunsInActionsHtml(page, HEAD)).toEqual({ pushRuns: 1, rowsSeen: 3 });
    expect(countPushRunsInActionsHtml(page, "f".repeat(40))).toEqual({ pushRuns: 0, rowsSeen: 3 });
  });

  it("Actions page with no recognisable row → null (could not tell), never 0", () => {
    expect(countPushRunsInActionsHtml("<html>redesigned</html>", HEAD)).toEqual({
      pushRuns: null,
      rowsSeen: 0,
    });
    // A pull_request row is not a push row.
    const pr = runRow(HEAD, 9).replace('"action":"pushed"', '"action":"opened"');
    expect(countPushRunsInActionsHtml(actionsPage(pr), HEAD).pushRuns).toBeNull();
  });

  it("the Actions URL asks GitHub for push runs on main", () => {
    expect(decodeURIComponent(CI_PUSH_RUNS_URL)).toContain("query=event:push branch:main");
  });
});

describe("readMainHead / runCiTriggerWatchdog without a token", () => {
  it("healthy HEAD is `ok` with ZERO REST API calls", async () => {
    const gh = fake({
      [MAIN_REFS_URL]: text(refs(HEAD)),
      [MAIN_COMMITS_ATOM_URL]: text(atom(atomEntry(HEAD, minAgo(90)))),
      [CI_PUSH_RUNS_URL]: text(actionsPage(runRow(HEAD, 2), runRow(OLDER, 1))),
    });
    const r = await runCiTriggerWatchdog(db as never, env(), { fetchImpl: gh.fetchImpl, now: NOW });
    expect(r).toMatchObject({ verdict: "ok", sha: HEAD, ageMinutes: 90, alerted: false });
    expect(gh.restCalls()).toEqual([]);
  });

  it("HEAD absent from a populated push-run list → `missing`, emailed on the confirming tick, still no REST", async () => {
    const gh = fake({
      [MAIN_REFS_URL]: text(refs(HEAD)),
      [MAIN_COMMITS_ATOM_URL]: text(atom(atomEntry(HEAD, minAgo(40)))),
      [CI_PUSH_RUNS_URL]: text(actionsPage(runRow(OLDER, 1))),
    });
    const first = await runCiTriggerWatchdog(db as never, env(), {
      fetchImpl: gh.fetchImpl,
      now: NOW,
    });
    const second = await runCiTriggerWatchdog(db as never, env(), {
      fetchImpl: gh.fetchImpl,
      now: new Date(NOW.getTime() + 10 * 60_000),
    });
    expect(first).toMatchObject({ verdict: "missing", alerted: false });
    expect(second).toMatchObject({ verdict: "missing", alerted: true });
    expect(sent).toHaveLength(1);
    expect(gh.restCalls()).toEqual([]);
  });

  it("a redesigned Actions page falls back to REST; REST throttled → `unknown`, no alert", async () => {
    const gh = fake({
      [MAIN_REFS_URL]: text(refs(HEAD)),
      [MAIN_COMMITS_ATOM_URL]: text(atom(atomEntry(HEAD, minAgo(400)))),
      [CI_PUSH_RUNS_URL]: text("<html>redesigned</html>"),
      "https://api.github.com/": status(403),
    });
    const r = await runCiTriggerWatchdog(db as never, env(), { fetchImpl: gh.fetchImpl, now: NOW });
    expect(r.verdict).toBe("unknown");
    expect(r.note).toContain("actions page: no push-run rows");
    expect(r.note).toContain("runs HTTP 403");
    expect(sent).toHaveLength(0);
  });

  it("a redesigned Actions page falls back to REST, and a REST answer is used", async () => {
    const gh = fake({
      [MAIN_REFS_URL]: text(refs(HEAD)),
      [MAIN_COMMITS_ATOM_URL]: text(atom(atomEntry(HEAD, minAgo(400)))),
      [CI_PUSH_RUNS_URL]: text("<html>redesigned</html>"),
      "https://api.github.com/": () => Response.json({ total_count: 1 }),
    });
    const r = await readMainHead(gh.fetchImpl);
    expect(r).toMatchObject({ sha: HEAD, pushRuns: 1 });
    expect(r.note).toBe("ok (REST runs) (after: actions page: no push-run rows)");
  });

  it("Atom without HEAD's entry, and REST says main has since moved → no date, `unknown`", async () => {
    const gh = fake({
      [MAIN_REFS_URL]: text(refs(HEAD)),
      [MAIN_COMMITS_ATOM_URL]: text(atom(atomEntry(OLDER, minAgo(400)))),
      [CI_PUSH_RUNS_URL]: text(actionsPage(runRow(OLDER, 1))),
      "https://api.github.com/": () =>
        Response.json({ sha: "a".repeat(40), commit: { committer: { date: minAgo(1) } } }),
    });
    const r = await runCiTriggerWatchdog(db as never, env(), { fetchImpl: gh.fetchImpl, now: NOW });
    expect(r.verdict).toBe("unknown");
    expect(r.note).toContain("atom: no entry");
    expect(r.note).toContain("commits: main moved");
    expect(sent).toHaveLength(0);
  });

  it("refs down → REST commits supplies SHA and date; Atom is not needed", async () => {
    const gh = fake({
      [MAIN_REFS_URL]: status(503),
      [CI_PUSH_RUNS_URL]: text(actionsPage(runRow(HEAD, 1))),
      "https://api.github.com/": () =>
        Response.json({ sha: HEAD, commit: { committer: { date: minAgo(60) } } }),
    });
    const r = await readMainHead(gh.fetchImpl);
    expect(r).toMatchObject({ sha: HEAD, pushRuns: 1 });
    expect(gh.calls.some((u) => u.startsWith(MAIN_COMMITS_ATOM_URL))).toBe(false);
  });
});
