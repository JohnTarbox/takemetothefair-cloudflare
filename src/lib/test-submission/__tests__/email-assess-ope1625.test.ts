/**
 * OPE-1625 piece 3 — the main app's half of the `[TEST]` email route: an
 * extracted event maps to the event form's fields through the suggest form's
 * own mapper, each source kind gets its label, and the body is capped.
 */
import { describe, expect, it } from "vitest";
import {
  MAX_EMAIL_TEST_EVENTS,
  SOURCE_LABEL_FOR_KIND,
  emailTestBodySchema,
  extractedToCells,
} from "../email-assess";

describe("extractedToCells", () => {
  it("maps the extractor's fields to the form's", () => {
    const cells = extractedToCells(
      {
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
        categories: ["Holiday"],
        vendorFeeMin: 25,
      },
      "https://owlshead.org/event/holidays-at-the-museum/"
    );
    expect(cells).toEqual({
      name: "Holidays at the Museum",
      start_date: "2026-12-06",
      end_date: "2026-12-06",
      daily_hours: "11:00-14:00",
      venue_name: "Owls Head Transportation Museum",
      city: "Owls Head",
      state: "ME",
      categories: "Holiday",
      admission: "Free",
      booth_fee_min: "25",
      event_url: "https://owlshead.org/event/holidays-at-the-museum/",
    });
  });

  it("a statewide event is placed by its state, not a venue", () => {
    const cells = extractedToCells(
      { name: "Open Lighthouse Day", isStatewide: true, stateCode: "ME", venueName: "ignored" },
      null
    );
    expect(cells.state).toBe("ME");
    expect(cells.venue_name).toBeUndefined();
  });
});

describe("the request body", () => {
  const one = { kind: "flyer", event: { name: "Fair" } };

  it("accepts 1 to MAX events of a known kind", () => {
    expect(emailTestBodySchema.safeParse({ events: [one] }).success).toBe(true);
    expect(emailTestBodySchema.safeParse({ events: [] }).success).toBe(false);
    expect(
      emailTestBodySchema.safeParse({ events: Array(MAX_EMAIL_TEST_EVENTS + 1).fill(one) }).success
    ).toBe(false);
    expect(emailTestBodySchema.safeParse({ events: [{ ...one, kind: "fax" }] }).success).toBe(
      false
    );
  });

  it("labels each source kind in the promoter's words", () => {
    expect(SOURCE_LABEL_FOR_KIND).toEqual({
      flyer: "from your flyer",
      page: "from the linked page",
      email: "from your email",
    });
  });
});
