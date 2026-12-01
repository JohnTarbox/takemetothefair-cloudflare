/**
 * OPE-1739 — the deploy-lag watch reads main's HEAD from git's smart-HTTP ref
 * advertisement first, so it no longer spends the 60/hour unauthenticated REST
 * quota it shares with every tenant on Cloudflare's egress (prod: `main=?(403)`
 * on most ticks for 13 days, `tokenConfigured: false`).
 *
 * The fixture copies the real advertisement's framing, captured 2026-12-01:
 * service header, flush, the HEAD line carrying `\0` + capabilities, then one
 * pkt-line per ref. A decoy `refs/heads/main-old` and a HEAD line with a
 * different SHA make sure the parser reads exactly `refs/heads/main`.
 */
import { describe, expect, it } from "vitest";
import {
  MAIN_REFS_URL,
  headFailureReason,
  parseMainFromRefAdvertisement,
  readMainHeadSha,
} from "../src/deploy-lag-watch.js";

const MAIN = "6c225218d3e8511a03cb4421e14540b9cf844250";
const HEAD_OTHER = "1111111111111111111111111111111111111111";
const DECOY = "2222222222222222222222222222222222222222";
const API_SHA = "3333333333333333333333333333333333333333";

const ADVERTISEMENT =
  "001e# service=git-upload-pack\n0000" +
  `0159${HEAD_OTHER} HEAD\0multi_ack thin-pack side-band symref=HEAD:refs/heads/main agent=git/github\n` +
  `0041${DECOY} refs/heads/main-old\n` +
  `003d${MAIN} refs/heads/main\n` +
  `0040${DECOY} refs/heads/feature-x\n` +
  "0000";

type Route = { status: number; body: string };

function fakeFetch(routes: { refs?: Route; api?: Route }) {
  const calls: string[] = [];
  const impl = async (url: string): Promise<Response> => {
    calls.push(url);
    if (url === MAIN_REFS_URL) {
      const r = routes.refs ?? { status: 404, body: "" };
      return new Response(r.body, { status: r.status });
    }
    if (url.endsWith("/commits/main")) {
      const r = routes.api ?? { status: 404, body: "{}" };
      return new Response(r.body, { status: r.status });
    }
    return new Response("{}", { status: 404 });
  };
  return { impl, calls };
}

describe("OPE-1739 — parseMainFromRefAdvertisement", () => {
  it("reads exactly refs/heads/main, not HEAD and not refs/heads/main-old", () => {
    expect(parseMainFromRefAdvertisement(ADVERTISEMENT)).toBe(MAIN);
  });

  it("returns null when the advertisement has no main branch", () => {
    expect(
      parseMainFromRefAdvertisement(
        "001e# service=git-upload-pack\n0000" + `0041${DECOY} refs/heads/main-old\n0000`
      )
    ).toBeNull();
  });

  it("the refs URL is the public repo's git endpoint, not the REST API", () => {
    expect(MAIN_REFS_URL).toBe(
      "https://github.com/JohnTarbox/takemetothefair-cloudflare.git/info/refs?service=git-upload-pack"
    );
    expect(MAIN_REFS_URL).not.toContain("api.github.com");
  });
});

describe("OPE-1739 — readMainHeadSha prefers the git refs route", () => {
  it("returns main from the refs route and makes NO REST API call (the quota is untouched)", async () => {
    const f = fakeFetch({
      refs: { status: 200, body: ADVERTISEMENT },
      api: { status: 403, body: '{"message":"API rate limit exceeded"}' },
    });
    const head = await readMainHeadSha(f.impl);
    expect(head).toEqual({ sha: MAIN, note: "ok (git refs)" });
    expect(f.calls).toEqual([MAIN_REFS_URL]);
  });

  it("falls back to the REST API when the refs route fails", async () => {
    const f = fakeFetch({
      refs: { status: 500, body: "" },
      api: { status: 200, body: JSON.stringify({ sha: API_SHA }) },
    });
    const head = await readMainHeadSha(f.impl);
    expect(head).toEqual({ sha: API_SHA, note: "ok" });
    expect(f.calls.length).toBe(2);
  });

  it("falls back when the refs body has no main line", async () => {
    const f = fakeFetch({
      refs: { status: 200, body: "001e# service=git-upload-pack\n0000" },
      api: { status: 200, body: JSON.stringify({ sha: API_SHA }) },
    });
    expect((await readMainHeadSha(f.impl)).sha).toBe(API_SHA);
  });

  it("when both fail, the note keeps both reasons and still compacts to an HTTP code", async () => {
    const f = fakeFetch({
      refs: { status: 503, body: "" },
      api: { status: 403, body: '{"message":"API rate limit exceeded"}' },
    });
    const head = await readMainHeadSha(f.impl);
    expect(head.sha).toBeNull();
    expect(head.note).toBe("refs HTTP 503; commits HTTP 403");
    expect(headFailureReason(head.note)).toBe("503");
  });
});
