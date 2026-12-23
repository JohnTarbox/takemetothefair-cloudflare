/**
 * OPE-1893 scope 3 — a year-less schedule keeps its year unresolved.
 *
 * The specimen is the stored "MV 1" body (inbound_emails 357d00e7…, received
 * 2026-08-17T23:52Z): five recurring Martha's Vineyard markets, every date
 * written without a year. Next-occurrence resolution (OPE-531) turns
 * "Sundays (June 14 – Sept 27)", read in December 2026, into 2027-06-14 —
 * a Monday. The source pins the weekday, so that year is contradicted.
 *
 * Pinned from both sides, like the OPE-465 suite: what must drop, and what a
 * correct date with the same shape must keep.
 */
import { describe, it, expect } from "vitest";
import { groundEventDates, sourceWeekdaysForDay } from "../field-grounding";

// Verbatim excerpt of the stored body (whitespace and markup as stored).
const MV1 = `Weekly Summer Craft Markets & Fairs

   - Vineyard Artisans Festivals: Held Sundays (June 14 – Sept 27) and
   Thursdays (July 2 – Aug 27) from 10:00 AM to 2:00 PM at *Grange Hall*;
   features over 70 local juried island makers with pottery, paintings,
   jewelry, and weaving.
   - Featherstone Flea & Fine Arts Markets: Takes place Tuesdays (late June
   through late August) from 9:30 AM to 2:00 PM on the *Featherstone*
   campus in *Oak Bluffs*.
   - Edgartown Village Market: Open on Tuesdays from 9:00 AM to 2:00 PM on Main
   Street in *Edgartown*.`;

const DEC_2026 = new Date("2026-12-23T11:00:00Z");
const AUG_2026 = new Date("2026-08-17T23:52:06Z");

function verdictOf(field: string, r: ReturnType<typeof groundEventDates>) {
  return r.find((x) => x.field === field)?.verdict;
}

describe("sourceWeekdaysForDay", () => {
  it("reads the weekday that governs both ends of a recurring range", () => {
    expect(sourceWeekdaysForDay("2027-06-14", MV1)).toEqual([0]); // Sunday
    expect(sourceWeekdaysForDay("2027-09-27", MV1)).toEqual([0]);
    expect(sourceWeekdaysForDay("2027-07-02", MV1)).toEqual([4]); // Thursday
    expect(sourceWeekdaysForDay("2027-08-27", MV1)).toEqual([4]);
  });

  it("reads a singular weekday before the day, abbreviated or not", () => {
    expect(sourceWeekdaysForDay("2026-11-07", "Saturday, November 7th, 9-3")).toEqual([6]);
    expect(sourceWeekdaysForDay("2026-11-07", "Sat. Nov 7")).toEqual([6]);
  });

  it("names no weekday when a sentence separates them", () => {
    expect(sourceWeekdaysForDay("2026-06-15", "Open every Sunday. The fair is June 15.")).toEqual(
      []
    );
    expect(sourceWeekdaysForDay("2026-06-15", "Our fair is June 15 at the Grange.")).toEqual([]);
  });

  it("does not read a weekday out of another word", () => {
    expect(sourceWeekdaysForDay("2026-06-15", "Thus June 15 it is.")).toEqual([]);
  });
});

describe("groundEventDates — OPE-1893 weekday contradiction", () => {
  it("drops a resolver-invented year: MV 1 read in December → 2027-06-14 is a Monday", () => {
    const r = groundEventDates({
      startDate: "2027-06-14",
      endDate: "2027-09-27",
      sources: [MV1],
      referenceDate: DEC_2026,
    });
    expect(verdictOf("start_date", r)).toBe("unsupported");
    expect(verdictOf("end_date", r)).toBe("unsupported");
    expect(r[0].reason).toMatch(/sunday/i);
    expect(r[0].reason).toMatch(/monday/i);
  });

  it("keeps the year that matches the stated weekday (MV 1 read in August 2026)", () => {
    // 2026-06-14 and 2026-09-27 are both Sundays: the source supports them.
    const r = groundEventDates({
      startDate: "2026-06-14",
      endDate: "2026-09-27",
      sources: [MV1],
      referenceDate: AUG_2026,
    });
    expect(verdictOf("start_date", r)).not.toBe("unsupported");
    expect(verdictOf("end_date", r)).not.toBe("unsupported");
  });

  it("the Thursday run drops in 2027 (a Friday) and holds in 2026", () => {
    const bad = groundEventDates({
      startDate: "2027-07-02",
      endDate: "2027-08-27",
      sources: [MV1],
      referenceDate: DEC_2026,
    });
    expect(verdictOf("start_date", bad)).toBe("unsupported");
    const good = groundEventDates({
      startDate: "2026-07-02",
      endDate: "2026-08-27",
      sources: [MV1],
      referenceDate: AUG_2026,
    });
    expect(verdictOf("start_date", good)).toBe("supported");
  });

  it("leaves a written year alone even when its weekday is the source's typo", () => {
    // 2026-11-07 is a Saturday; the organizer wrote Sunday. The year is the
    // source's own, so this check does not drop it.
    const r = groundEventDates({
      startDate: "2026-11-07",
      sources: ["Sunday, November 7, 2026 at the Grange"],
      referenceDate: AUG_2026,
    });
    expect(verdictOf("start_date", r)).toBe("supported");
  });

  it("a year-less single date with no weekday keeps OPE-531's next occurrence", () => {
    const r = groundEventDates({
      startDate: "2027-06-15",
      sources: ["Our fair is June 15 at the Grange, 9-3."],
      referenceDate: DEC_2026,
    });
    expect(verdictOf("start_date", r)).toBe("supported");
  });

  it("a year-less date whose weekday matches the resolved year is kept", () => {
    // 2027-06-13 is a Sunday.
    const r = groundEventDates({
      startDate: "2027-06-13",
      sources: ["Join us Sunday, June 13th for the strawberry festival."],
      referenceDate: DEC_2026,
    });
    expect(verdictOf("start_date", r)).toBe("supported");
  });
});
