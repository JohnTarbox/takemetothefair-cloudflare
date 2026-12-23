/**
 * OPE-1625 piece 2 — the "Start from a flyer or link" box: which input it
 * reads, how each source is read and labelled, what it refuses, and how what
 * it read fills the promoter portal's form.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtractedEventData } from "@/lib/url-import/types";
import {
  PREFILL_SOURCE_LABEL,
  classifyPrefillInput,
  runPrefill,
  singleUrl,
  type FlyerFile,
  type PrefillDeps,
} from "../prefill";
import { extractedToPortalPrefill, matchVenue } from "../prefill-portal";
import type { ItemReport } from "../types";
import {
  PREFILL_BUTTON,
  PREFILL_HEADING,
  PREFILL_HELPER,
} from "@/components/test-submission/prefill-box";

const OHTM_URL = "https://owlshead.org/event/holidays-at-the-museum/";

const blank: ExtractedEventData = {
  name: null,
  description: null,
  startDate: null,
  endDate: null,
  startTime: null,
  endTime: null,
  hoursVaryByDay: false,
  hoursNotes: null,
  specificDates: null,
  venueName: null,
  venueAddress: null,
  venueCity: null,
  venueState: null,
  isStatewide: false,
  stateCode: null,
  ticketUrl: null,
  ticketPriceMin: null,
  ticketPriceMax: null,
  imageUrl: null,
  categories: null,
  vendorFeeMin: null,
  vendorFeeMax: null,
  vendorFeeNotes: null,
  indoorOutdoor: null,
  estimatedAttendance: null,
  applicationUrl: null,
  walkInsAllowed: null,
};

const ohtm: ExtractedEventData = {
  ...blank,
  name: "Holidays at the Museum",
  startDate: "2026-12-06",
  endDate: "2026-12-06",
  startTime: "11:00",
  endTime: "14:00",
  venueName: "Owls Head Transportation Museum",
  venueCity: "Owls Head",
  venueState: "ME",
  ticketPriceMin: 0,
  ticketPriceMax: 0,
};

const flyer = (over: Partial<FlyerFile> = {}): FlyerFile => ({
  name: "flyer.jpg",
  type: "image/jpeg",
  size: 1000,
  blob: new Blob(["x"]),
  ...over,
});

const report = {
  title: "x",
  external_id: null,
  read: [],
  outcome: { kind: "new", summary: "" },
  problems: [],
} as unknown as ItemReport;

function deps(extracted: ExtractedEventData = ohtm) {
  return {
    fetchPage: vi.fn<PrefillDeps["fetchPage"]>(async () => ({
      content: "page text",
      metadata: { title: "T" },
    })),
    ocr: vi.fn<PrefillDeps["ocr"]>(async () => "flyer text"),
    extract: vi.fn<PrefillDeps["extract"]>(async () => ({ ...extracted })),
    assess: vi.fn<PrefillDeps["assess"]>(async () => report),
  } satisfies PrefillDeps;
}

describe("approved wording (John, 2026-12-22, comment 8b8e0128 item 2), word for word", () => {
  it("heading, helper, button and field tags", () => {
    expect(PREFILL_HEADING).toBe("Start from a flyer or link");
    expect(PREFILL_HELPER).toBe(
      "Paste a link to your event page, paste your announcement, or upload a flyer (photo or PDF). We'll fill in the form below for you to check. Nothing is saved until you press Submit."
    );
    expect(PREFILL_BUTTON).toBe("Fill in the form");
    expect(PREFILL_SOURCE_LABEL).toEqual({
      flyer: "from your flyer",
      page: "from the linked page",
      text: "from your text",
    });
  });
});

describe("classifyPrefillInput", () => {
  it("a lone link is a page; anything else is text", () => {
    expect(singleUrl(`  ${OHTM_URL}\n`)).toBe(OHTM_URL);
    expect(classifyPrefillInput({ text: OHTM_URL })).toEqual({ kind: "page", url: OHTM_URL });
    expect(classifyPrefillInput({ text: `See ${OHTM_URL} for details` })).toMatchObject({
      kind: "text",
    });
    expect(classifyPrefillInput({ text: "javascript:alert(1)" })).toMatchObject({ kind: "text" });
  });

  it("takes a photo or a PDF, nothing else, up to 10 MB", () => {
    expect(classifyPrefillInput({ file: flyer() })).toMatchObject({ kind: "flyer" });
    expect(classifyPrefillInput({ file: flyer({ type: "application/pdf" }) })).toMatchObject({
      kind: "flyer",
    });
    expect(classifyPrefillInput({ file: flyer({ type: "text/html" }) })).toMatchObject({
      ok: false,
      status: 415,
    });
    expect(classifyPrefillInput({ file: flyer({ size: 10 * 1024 * 1024 + 1 }) })).toMatchObject({
      ok: false,
      status: 413,
    });
  });

  it("refuses nothing, two inputs at once, and over-long text", () => {
    expect(classifyPrefillInput({ text: "   " })).toMatchObject({ ok: false, code: "empty" });
    expect(classifyPrefillInput({ text: "x", file: flyer() })).toMatchObject({
      ok: false,
      code: "one_input",
    });
    expect(classifyPrefillInput({ text: "x".repeat(20_001) })).toMatchObject({
      ok: false,
      status: 413,
    });
    // An empty file field (a form with no file chosen) is "no file".
    expect(
      classifyPrefillInput({ text: "Fair on Saturday", file: flyer({ size: 0 }) })
    ).toMatchObject({ kind: "text" });
  });
});

describe("runPrefill", () => {
  it("a link: fetches, extracts, and judges it as 'from the linked page' with the URL as the event page", async () => {
    const d = deps();
    const r = await runPrefill(d, { kind: "page", url: OHTM_URL });
    expect(r).toMatchObject({ ok: true, kind: "page" });
    expect(d.fetchPage).toHaveBeenCalledWith(OHTM_URL);
    expect(d.extract).toHaveBeenCalledWith("page text", { title: "T" });
    expect(d.ocr).not.toHaveBeenCalled();
    const [cells, source] = d.assess.mock.calls[0];
    expect(source).toBe("from the linked page");
    expect(cells).toMatchObject({
      name: "Holidays at the Museum",
      start_date: "2026-12-06",
      daily_hours: "11:00-14:00",
      venue_name: "Owls Head Transportation Museum",
      admission: "Free",
      event_url: OHTM_URL,
    });
    expect(r.ok && r.extracted.ticketUrl).toBe(OHTM_URL);
  });

  it("a flyer: OCR, then the same extractor, judged 'from your flyer'", async () => {
    const d = deps();
    const r = await runPrefill(d, { kind: "flyer", file: flyer() });
    expect(r).toMatchObject({ ok: true, kind: "flyer" });
    expect(d.extract).toHaveBeenCalledWith("flyer text", {});
    expect(d.fetchPage).not.toHaveBeenCalled();
    expect(d.assess.mock.calls[0][1]).toBe("from your flyer");
  });

  it("pasted text goes straight to the extractor, judged 'from your text'", async () => {
    const d = deps();
    await runPrefill(d, { kind: "text", text: "Holidays at the Museum, Dec 6, 11-2" });
    expect(d.extract).toHaveBeenCalledWith("Holidays at the Museum, Dec 6, 11-2", {});
    expect(d.assess.mock.calls[0][1]).toBe("from your text");
  });

  it("says why when it cannot read anything, and never calls the engine", async () => {
    const unreadable = deps();
    unreadable.ocr.mockResolvedValueOnce("  ");
    expect(await runPrefill(unreadable, { kind: "flyer", file: flyer() })).toMatchObject({
      ok: false,
      code: "unreadable_flyer",
    });

    const blocked = deps();
    blocked.fetchPage.mockResolvedValueOnce({ error: "nope" });
    expect(await runPrefill(blocked, { kind: "page", url: OHTM_URL })).toMatchObject({
      ok: false,
      code: "fetch_failed",
      message: "nope",
    });

    const empty = deps(blank);
    expect(await runPrefill(empty, { kind: "text", text: "hello" })).toMatchObject({
      ok: false,
      code: "nothing_found",
    });
    for (const d of [unreadable, blocked, empty]) expect(d.assess).not.toHaveBeenCalled();
  });
});

describe("extractedToPortalPrefill", () => {
  const venues = [
    { id: "v-ohtm", name: "Owls Head Transportation Museum", city: "Owls Head", state: "ME" },
    { id: "v-other", name: "Grange Hall", city: "Union", state: "ME" },
  ];

  it("fills the OHTM acceptance fields and picks the venue on an exact name match", () => {
    const { patch, filled, venueNote } = extractedToPortalPrefill(
      { ...ohtm, ticketUrl: OHTM_URL },
      venues
    );
    expect(patch).toEqual({
      name: "Holidays at the Museum",
      venueId: "v-ohtm",
      startDate: "2026-12-06",
      startTime: "11:00",
      endDate: "2026-12-06",
      endTime: "14:00",
      ticketUrl: OHTM_URL,
      ticketPriceMin: "0",
      ticketPriceMax: "0",
    });
    expect(filled).toEqual(Object.keys(patch));
    expect(venueNote).toBeNull();
  });

  it("never sends a blank or malformed value, so a fill can't erase what was typed", () => {
    const { patch } = extractedToPortalPrefill(
      { ...blank, name: "  ", startDate: "Dec 6", startTime: "11am", ticketPriceMin: -1 },
      venues
    );
    expect(patch).toEqual({});
  });

  it("an unknown venue becomes a note to pick or add, not a guess", () => {
    const r = extractedToPortalPrefill(
      { ...ohtm, venueName: "Rockland Elks", venueCity: "Rockland" },
      venues
    );
    expect(r.patch.venueId).toBeUndefined();
    expect(r.venueNote).toBe("Rockland Elks, Rockland, ME");
  });

  it("matchVenue: needs the same town when one was read, and refuses a tie", () => {
    expect(
      matchVenue({ venueName: "Grange Hall", venueCity: "Hope", venueState: "ME" }, venues)
    ).toBeNull();
    expect(
      matchVenue({ venueName: "grange hall", venueCity: null, venueState: null }, [
        ...venues,
        { id: "v-2", name: "Grange Hall", city: "Hope", state: "ME" },
      ])
    ).toBeNull();
  });

  it("a statewide event sets the state, not a venue", () => {
    const { patch } = extractedToPortalPrefill(
      { ...ohtm, isStatewide: true, stateCode: "me" },
      venues
    );
    expect(patch).toMatchObject({ isStatewide: true, stateCode: "ME" });
    expect(patch.venueId).toBeUndefined();
  });
});

describe("the route records its run with the REAL database, after a read-only dry run", () => {
  const src = readFileSync(
    join(__dirname, "..", "..", "..", "app", "api", "v1", "prefill-event", "route.ts"),
    "utf8"
  );
  it("channel prefill, plain db", () => {
    expect(src).toMatch(/recordTestRun\(db, "prefill"/);
  });
  it("the engine only ever gets the read-only handle", () => {
    expect(src).toMatch(/const ro = readOnlyDb\(db\)/);
    expect(src).toMatch(/assessFormFields\(ro,/);
  });
  it("is rate-limited per IP before anything else", () => {
    expect(src.indexOf("publicRateLimit(")).toBeLessThan(src.indexOf("request.formData()"));
  });
});
