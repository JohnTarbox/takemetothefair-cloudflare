/** OPE-1894 scope 2 — an email over the link cap gets its likeliest event pages read. */
import { describe, expect, it } from "vitest";
import { scanAllBodyUrls } from "../src/email-handler.js";
import { selectLinks, skippedLinkParams } from "../src/link-ranking.js";
import { buildSourceDispositions } from "../src/source-dispositions.js";

const HOME = "https://news.example.org/";
const LISTICLE = "https://blog.example.org/best-fall-fairs-2027";
const PLAIN = "https://town.example.org/about/parking";
const EVENTS = Array.from(
  { length: 9 },
  (_, i) => `https://org${i}.example.org/events/spring-${i}`
);
// Low-value links first: under the old rule they took three of the ten slots.
const BODY = [HOME, LISTICLE, PLAIN, ...EVENTS].join("\n");

describe("OPE-1894 selectLinks", () => {
  it("over the cap: event pages first, home and listicle pages last", () => {
    const sel = selectLinks(scanAllBodyUrls(BODY));
    expect(sel.read).toEqual([...EVENTS, PLAIN]);
    expect(sel.skipped).toEqual([HOME, LISTICLE]);
  });

  it("the stored record names the same skipped links", () => {
    const d = buildSourceDispositions({
      scanned: scanAllBodyUrls(BODY),
      isFreeTextIntent: false,
      bodyUsed: false,
      attachmentRefs: [],
      attachmentSkips: [],
      ocrSourceNames: [],
    }).filter((x) => x.kind === "url");
    expect(d).toHaveLength(12);
    expect(d.filter((x) => x.disposition === "skipped:over-cap").map((x) => x.ref)).toEqual([
      HOME,
      LISTICLE,
    ]);
  });

  it("at the cap: every link, in email order, and nothing to report", () => {
    const ten = [HOME, ...EVENTS];
    const sel = selectLinks(scanAllBodyUrls(ten.join("\n")));
    expect(sel).toEqual({ read: ten, skipped: [] });
    expect(skippedLinkParams(sel)).toEqual({});
  });

  it("a shared AI answer takes no slot and is not reported as skipped", () => {
    const ai = "https://share.google/aimode/abc123";
    const sel = selectLinks(scanAllBodyUrls([ai, HOME, ...EVENTS].join("\n")));
    expect(sel).toEqual({ read: [HOME, ...EVENTS], skipped: [] });
  });

  it("a listicle about fairs is still a listicle; 'best' inside a word is not", () => {
    const filler = EVENTS.concat(PLAIN);
    const read = (u: string) =>
      selectLinks(scanAllBodyUrls([...filler, u].join("\n"))).read.includes(u);
    expect(read("https://x.example.org/top-10-craft-shows")).toBe(false);
    expect(read("https://x.example.org/bestow/fair")).toBe(true);
  });

  it("gives the reply JSON-safe counts and names", () => {
    expect(skippedLinkParams(selectLinks(scanAllBodyUrls(BODY)))).toEqual({
      linksTotal: 12,
      linksRead: 10,
      skippedLinksText: `${HOME}\n${LISTICLE}`,
    });
  });
});
