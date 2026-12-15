/**
 * OPE-1809 — a registered feed's read is tried once more when the origin answers
 * a gateway-type 5xx, and a TEC error's HTTP status reaches the read log.
 *
 * Fake timers: the pause is asserted by what has (not) been fetched before and
 * after it elapses, so a retry that skipped the pause would go red.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "./setup-db.js";
import { fetchConditional, TRANSIENT_RETRY_DELAY_MS } from "../src/feeds/fetch-feed.js";
import { readTecFeed } from "../src/feeds/tec.js";
import { runFeedRead } from "../src/feeds/run.js";

const ICS = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nEND:VCALENDAR\r\n";
const FEED = "https://examplefair.org/events.ics";
const TEC = "https://examplefair.org/wp-json/tribe/events/v1/events";

/** Answers each call with the next response; the last one repeats. */
function scripted(...responses: Array<() => Response>) {
  const urls: string[] = [];
  const impl = (async (u: RequestInfo | URL) => {
    urls.push(String(u));
    return responses[Math.min(urls.length, responses.length) - 1]();
  }) as typeof fetch;
  return { impl, urls };
}
const status = (code: number, headers?: Record<string, string>) => () =>
  new Response("down", { status: code, headers });
const ics = () => new Response(ICS);
const tecPage = () => Response.json({ events: [], total: 0, total_pages: 1 });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** Settle `p`, stepping fake time past the pause. */
async function settle<T>(p: Promise<T>): Promise<T | Error> {
  const out = p.catch((e: Error) => e);
  await vi.advanceTimersByTimeAsync(TRANSIENT_RETRY_DELAY_MS + 1);
  return out;
}

describe("one retry on a transient 5xx", () => {
  for (const code of [502, 503, 504, 522, 524]) {
    it(`calendar read: ${code} then 200 is a good read`, async () => {
      const web = scripted(status(code), ics);
      const r = await settle(fetchConditional(FEED, { fetchImpl: web.impl, retryTransient: true }));
      expect(r).toMatchObject({ status: "ok", body: ICS });
      expect(web.urls).toEqual([FEED, FEED]);
    });
  }

  it("waits for the pause before the second request", async () => {
    const web = scripted(status(503), ics);
    const p = fetchConditional(FEED, { fetchImpl: web.impl, retryTransient: true });
    await vi.advanceTimersByTimeAsync(TRANSIENT_RETRY_DELAY_MS - 1);
    expect(web.urls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect((await p).status).toBe("ok");
    expect(web.urls).toHaveLength(2);
  });

  it("an origin that stays down is still an error, after exactly two requests", async () => {
    const web = scripted(status(522));
    const r = await settle(readTecFeed(TEC, { ...WINDOW, fetchImpl: web.impl }));
    expect((r as Error).message).toBe("feed HTTP 522 on page 1");
    expect(web.urls).toHaveLength(2);
  });

  it("TEC read: 503 then 200 is a good read", async () => {
    const web = scripted(status(503), tecPage);
    const r = await settle(readTecFeed(TEC, { ...WINDOW, fetchImpl: web.impl }));
    expect(r).toMatchObject({ pages: 1, events: [] });
    expect(web.urls).toHaveLength(2);
  });

  for (const [name, respond] of [
    ["403", status(403)],
    ["404", status(404)],
    ["500", status(500)],
    ["503 with a Retry-After longer than our pause", status(503, { "retry-after": "120" })],
    [
      "503 with a Retry-After date",
      status(503, { "retry-after": "Wed, 16 Dec 2026 07:28:00 GMT" }),
    ],
  ] as const) {
    it(`no retry: ${name}`, async () => {
      const web = scripted(respond);
      const r = await settle(fetchConditional(FEED, { fetchImpl: web.impl, retryTransient: true }));
      expect((r as Error).message).toMatch(/^HTTP \d{3}$/);
      expect(web.urls).toHaveLength(1);
    });
  }

  it("a caller that did not ask for it (feed discovery, event pages) makes one request", async () => {
    const web = scripted(status(503), ics);
    const r = await settle(fetchConditional(FEED, { fetchImpl: web.impl }));
    expect((r as Error).message).toBe("HTTP 503");
    expect(web.urls).toHaveLength(1);
  });
});

const WINDOW = { startDate: "2026-12-15", endDate: "2027-12-15" };

describe("runFeedRead", () => {
  const NOW = new Date("2026-12-15T15:00:00Z");
  const setup = (kind: string, url: string) => {
    const { db, raw } = createTestDb();
    raw.exec("INSERT INTO promoters (id, company_name, slug) VALUES ('p','Fair','fair')");
    raw
      .prepare(
        `INSERT INTO promoter_event_feeds (id, promoter_id, feed_url, kind, enabled, created_at, updated_at)
         VALUES ('f','p',?,?,1,1,1)`
      )
      .run(url, kind);
    const log = () =>
      raw.prepare("SELECT outcome, http_status, error FROM promoter_feed_reads").all();
    const read = (impl: typeof fetch) =>
      settle(
        runFeedRead(db, { feedId: "f", now: NOW, dryRun: false, actor: "t", fetchImpl: impl })
      );
    return { log, read };
  };

  it("a TEC error logs its HTTP status (it was null for every TEC error before)", async () => {
    const { log, read } = setup("tec_rest", TEC);
    await read(scripted(status(522)).impl);
    expect(log()).toEqual([
      { outcome: "error", http_status: 522, error: "feed HTTP 522 on page 1" },
    ]);
  });

  it("the calendar path asks for the retry: a blip logs one ok read and no error", async () => {
    const { log, read } = setup("ical", FEED);
    const web = scripted(status(503), ics);
    await read(web.impl);
    expect(web.urls).toHaveLength(2);
    expect(log()).toMatchObject([{ outcome: "ok" }]);
  });
});
