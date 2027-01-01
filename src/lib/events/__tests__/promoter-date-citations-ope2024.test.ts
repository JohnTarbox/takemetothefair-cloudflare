/**
 * OPE-2024 — a promoter's own dates are cited when the portal stores them with
 * dates_confirmed = true, so the row is not read as an unsupported claim.
 */
import { describe, expect, it } from "vitest";
import { buildPromoterDateCitations } from "../promoter-vendor-citations";

const NOW = new Date("2027-01-01T17:00:00Z");
const base = {
  eventId: "ev1",
  promoterName: "Joyce's Craft Shows",
  userId: "u1",
  route: "events" as const,
  now: NOW,
};

describe("buildPromoterDateCitations", () => {
  it("cites both dates, as the organizer, at the portal's submission URL", () => {
    const rows = buildPromoterDateCitations({
      ...base,
      startDate: new Date("2027-03-13T12:00:00Z"),
      endDate: new Date("2027-03-15T12:00:00Z"),
    });
    expect(rows.map((r) => [r.fieldName, r.value])).toEqual([
      ["start_date", "2027-03-13"],
      ["end_date", "2027-03-15"],
    ]);
    for (const r of rows) {
      expect(r).toMatchObject({
        eventId: "ev1",
        state: "active",
        sourceType: "user_submitted",
        sourceUrl: "submission://promoter-portal/ev1",
        sourceName: "Joyce's Craft Shows",
        createdBy: "u1",
        year: null,
      });
    }
  });

  it("cites only the dates passed — a draft save that moved just the end date", () => {
    const rows = buildPromoterDateCitations({
      ...base,
      route: "draft",
      startDate: null,
      endDate: new Date("2027-03-16T12:00:00Z"),
    });
    expect(rows.map((r) => r.fieldName)).toEqual(["end_date"]);
  });

  it("writes nothing when no date was stored", () => {
    expect(buildPromoterDateCitations({ ...base, startDate: null, endDate: null })).toEqual([]);
  });
});
