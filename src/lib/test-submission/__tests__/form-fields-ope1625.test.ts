/**
 * OPE-1625 phase 2, piece 1 — the Preview button's form → fields mapping, and
 * the approved on-screen wording (John, 2026-12-22, word for word).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  portalFormToFields,
  suggestFormToFields,
  type PortalFormValues,
  type SuggestFormValues,
} from "../form-fields";
import { parseHoursCell, TEMPLATE_COLUMNS } from "@/lib/promoter-import/rows";
import { PREVIEW_FOOTER, PREVIEW_HEADING } from "@/components/test-submission/preview-button";

const TEMPLATE_KEYS = new Set(TEMPLATE_COLUMNS.map((c) => c.key));

const suggest: SuggestFormValues = {
  name: "  Holidays at the Museum ",
  description: "Crafts and cocoa.",
  startDate: "2026-12-06",
  endDate: "2026-12-06",
  startTime: "11:00",
  endTime: "14:00",
  venueName: "Owls Head Transportation Museum",
  venueAddress: "117 Museum St",
  venueCity: "Owls Head",
  venueState: "ME",
  isStatewide: false,
  stateCode: null,
  ticketUrl: null,
  ticketPriceMin: 0,
  ticketPriceMax: null,
  imageUrl: null,
  categories: ["Holiday", "Craft"],
  vendorFeeMin: null,
  vendorFeeMax: null,
  applicationUrl: null,
};

const portal: PortalFormValues = {
  name: "Spring Craft Fair",
  description: "",
  isStatewide: false,
  stateCode: "",
  startDate: "2027-05-01",
  startTime: "09:00",
  endDate: "",
  endTime: "16:00",
  categories: "Craft",
  ticketUrl: "",
  ticketPriceMin: "5",
  ticketPriceMax: "10",
  imageUrl: "",
  vendorFeeMin: "75",
  vendorFeeMax: "",
  applicationDeadline: "",
  applicationUrl: "https://example.org/apply",
};

describe("suggestFormToFields", () => {
  it("maps the reviewed fields onto the template keys, trimmed, blanks left out", () => {
    const f = suggestFormToFields(suggest, "https://owlshead.org/event/holidays-at-the-museum/");
    expect(f).toEqual({
      name: "Holidays at the Museum",
      start_date: "2026-12-06",
      end_date: "2026-12-06",
      daily_hours: "11:00-14:00",
      venue_name: "Owls Head Transportation Museum",
      address: "117 Museum St",
      city: "Owls Head",
      state: "ME",
      description: "Crafts and cocoa.",
      categories: "Holiday, Craft",
      admission: "Free",
      event_url: "https://owlshead.org/event/holidays-at-the-museum/",
    });
    for (const k of Object.keys(f)) expect(TEMPLATE_KEYS.has(k as never)).toBe(true);
  });

  it("sends the hours in a shape the engine's hours parser reads", () => {
    expect(parseHoursCell(suggestFormToFields(suggest).daily_hours!)).toEqual({
      open: "11:00",
      close: "14:00",
    });
  });

  it("a statewide event sends only the state, never a stale venue", () => {
    const f = suggestFormToFields({ ...suggest, isStatewide: true, stateCode: "ME" });
    expect(f.state).toBe("ME");
    expect(f.venue_name).toBeUndefined();
    expect(f.city).toBeUndefined();
  });

  it("cuts every value to the endpoint's own limits, so a long form is never refused", () => {
    const f = suggestFormToFields({
      ...suggest,
      name: "x".repeat(900),
      description: "y".repeat(9000),
    });
    expect(f.name).toHaveLength(500);
    expect(f.description).toHaveLength(5000);
  });
});

describe("portalFormToFields", () => {
  it("takes the venue from the chosen venue and fills the end date from the start", () => {
    const f = portalFormToFields(portal, { name: "Town Hall", city: "Belfast", state: "ME" });
    expect(f).toMatchObject({
      name: "Spring Craft Fair",
      start_date: "2027-05-01",
      end_date: "2027-05-01",
      daily_hours: "09:00-16:00",
      venue_name: "Town Hall",
      city: "Belfast",
      state: "ME",
      admission: "$5–$10",
      booth_fee_min: "75",
      vendor_application_url: "https://example.org/apply",
    });
    expect(f.description).toBeUndefined();
    expect(f.booth_fee_max).toBeUndefined();
  });

  it("no venue chosen → no venue fields (the report then flags the location)", () => {
    const f = portalFormToFields(portal, null);
    expect(f.venue_name).toBeUndefined();
    expect(f.state).toBeUndefined();
  });
});

describe("Preview wording (approved by John 2026-12-22, word for word)", () => {
  const src = readFileSync(
    join(__dirname, "../../../components/test-submission/preview-button.tsx"),
    "utf8"
  );
  it("button, heading and footer are the approved text", () => {
    // Read the exported constants themselves — the file's header comment also
    // quotes the wording, so a plain substring check would pass on the comment.
    expect(PREVIEW_HEADING).toBe("Here's what we'd list. Nothing has been saved yet.");
    expect(PREVIEW_FOOTER).toBe(
      "Looks right? Press Submit. Want to change something? Edit the form and preview again."
    );
    expect(src).toMatch(/<h3[^>]*>\{PREVIEW_HEADING\}<\/h3>/);
    expect(src).toMatch(/<p[^>]*>\{PREVIEW_FOOTER\}<\/p>/);
    expect(src).toMatch(/<Eye [^>]*\/>\s*Preview\s*<\/Button>/);
  });
  it("both forms render it", () => {
    for (const p of [
      "../../../app/suggest-event/page.tsx",
      "../../../app/promoter/events/new/page.tsx",
    ]) {
      const page = readFileSync(join(__dirname, p), "utf8");
      expect(page).toMatch(/<PreviewButton\b/);
      expect(page).toMatch(/<PreviewPanel state=\{preview\.state\} \/>/);
    }
  });
});
