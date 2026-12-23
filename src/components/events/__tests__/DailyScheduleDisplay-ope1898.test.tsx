/**
 * OPE-1898 — John's ruling A on OPE-443 (2026-09-30): "Collapse runs of
 * consecutive identical days into one line, and keep one structured-data entry
 * per day."
 *
 * The schedule block's per-day list now renders one line per RUN: calendar-
 * consecutive days that would render identically (hours, closed, the two
 * "unpublished" flags, vendor-only, and the note). A different day breaks the
 * run. JSON-LD is a separate component (EventSchema) and is not touched here.
 */
import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { DailyScheduleDisplay, formatRunDates, groupScheduleRuns } from "../DailyScheduleDisplay";
import type { EventDay } from "@/types";

const day = (date: string, open: string, close: string, notes?: string): EventDay =>
  ({
    id: date,
    date,
    openTime: open,
    closeTime: close,
    closed: false,
    vendorOnly: false,
    notes,
  }) as EventDay;

/** Every line of the per-day list (date cell + what follows). */
function listRows(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("div.flex.items-start")).map(
    (el) => el.textContent ?? ""
  );
}

describe("groupScheduleRuns", () => {
  it("merges calendar-consecutive identical days and breaks on a different day", () => {
    const runs = groupScheduleRuns([
      day("2026-09-03", "10:00", "23:00"),
      day("2026-09-04", "10:00", "23:00"),
      day("2026-09-05", "10:00", "23:00"),
      day("2026-09-06", "10:00", "18:00"),
    ]);
    expect(runs.map((r) => r.days.length)).toEqual([3, 1]);
  });

  it("does NOT merge identical days that are not calendar-consecutive (weekly market)", () => {
    const runs = groupScheduleRuns([
      day("2026-06-06", "08:00", "13:00"),
      day("2026-06-13", "08:00", "13:00"),
      day("2026-06-20", "08:00", "13:00"),
    ]);
    expect(runs.map((r) => r.days.length)).toEqual([1, 1, 1]);
  });

  it("a different note breaks the run even when hours match", () => {
    const runs = groupScheduleRuns([
      day("2026-09-03", "10:00", "18:00", "Parade at noon."),
      day("2026-09-04", "10:00", "18:00", "Parade at noon."),
      day("2026-09-05", "10:00", "18:00", "Fireworks at 9."),
    ]);
    expect(runs.map((r) => r.days.length)).toEqual([2, 1]);
  });

  it("closed and vendor-only days never merge with open public days", () => {
    const closed = { ...day("2026-09-04", "10:00", "18:00"), closed: true } as EventDay;
    const vendor = { ...day("2026-09-02", "10:00", "18:00"), vendorOnly: true } as EventDay;
    const runs = groupScheduleRuns([
      vendor,
      day("2026-09-03", "10:00", "18:00"),
      closed,
      day("2026-09-05", "10:00", "18:00"),
    ]);
    expect(runs.map((r) => r.days.length)).toEqual([1, 1, 1, 1]);
  });
});

describe("formatRunDates", () => {
  it("names both end dates and says a shared year once", () => {
    const runs = groupScheduleRuns([
      day("2026-09-03", "10:00", "23:00"),
      day("2026-09-04", "10:00", "23:00"),
      day("2026-09-05", "10:00", "23:00"),
    ]);
    expect(formatRunDates(runs[0])).toBe("Thu, Sep 3 – Sat, Sep 5, 2026");
  });

  it("keeps both years across a year boundary", () => {
    const runs = groupScheduleRuns([
      day("2026-12-31", "10:00", "16:00"),
      day("2027-01-01", "10:00", "16:00"),
    ]);
    expect(formatRunDates(runs[0])).toBe("Thu, Dec 31, 2026 – Fri, Jan 1, 2027");
  });

  it("a run of one is the plain date, as before", () => {
    const [run] = groupScheduleRuns([day("2026-09-06", "10:00", "18:00")]);
    expect(formatRunDates(run)).toBe("Sun, Sep 6, 2026");
  });
});

describe("DailyScheduleDisplay — OPE-1898 acceptance", () => {
  it("a fair whose last day differs renders two lines (Thu–Sat, Sun)", () => {
    const { container } = render(
      <DailyScheduleDisplay
        days={[
          day("2026-09-03", "10:00", "23:00"),
          day("2026-09-04", "10:00", "23:00"),
          day("2026-09-05", "10:00", "23:00"),
          day("2026-09-06", "10:00", "18:00"),
        ]}
      />
    );
    expect(listRows(container)).toEqual([
      "Thu, Sep 3 – Sat, Sep 5, 2026:10am - 11pm",
      "Sun, Sep 6, 2026:10am - 6pm",
    ]);
  });

  it("a long uniform fair WITH a shared note renders one line, not a collapsed 10-row list", () => {
    const days = Array.from({ length: 10 }, (_, i) =>
      day(`2026-08-${String(20 + i).padStart(2, "0")}`, "10:00", "22:00", "Rain or shine.")
    );
    const { container } = render(<DailyScheduleDisplay days={days} />);
    const rows = listRows(container);
    // Positive landmark: the list rendered (expanded, since one line is short).
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("Thu, Aug 20 – Sat, Aug 29, 2026");
    expect(rows[0]).toContain("Rain or shine.");
    expect(container.textContent).toContain("Open 10am - 10pm");
    expect(container.textContent).not.toContain("Show all");
  });

  it("a long uniform fair without notes still takes the one-line Daily: path", () => {
    const days = Array.from({ length: 9 }, (_, i) =>
      day(`2026-08-${String(20 + i).padStart(2, "0")}`, "10:00", "22:00")
    );
    const { container } = render(<DailyScheduleDisplay days={days} />);
    expect(container.textContent).toBe("Daily: 10am - 10pm");
  });

  it("a weekly market keeps one row per date", () => {
    const days = ["2026-06-06", "2026-06-13", "2026-06-20"].map((d) => day(d, "08:00", "13:00"));
    const { container } = render(<DailyScheduleDisplay days={days} />);
    expect(listRows(container)).toHaveLength(3);
    expect(container.textContent).not.toContain("–");
  });

  it("a single-day event renders as before", () => {
    const { container } = render(
      <DailyScheduleDisplay days={[day("2026-09-06", "10:00", "18:00")]} />
    );
    expect(container.textContent).toBe("Daily: 10am - 6pm");
  });
});
