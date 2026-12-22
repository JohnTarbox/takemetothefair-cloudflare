/**
 * OPE-1256 (John, 2026-12-22) — a day marked `hours_unpublished` reads
 * "Hours not published by the organizer"; every other hourless day keeps
 * "Hours not yet confirmed". A pair, so a renderer that says either thing
 * everywhere cannot pass. The Harmony Free Fair shape: 4 contiguous days, all
 * marked, no hours.
 */
import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { DailyScheduleDisplay } from "../DailyScheduleDisplay";
import { formatRange as printFormatRange } from "../../print/PrintEventSheet";
import type { EventDay } from "@/types";

const day = (date: string, extra: Partial<EventDay> = {}): EventDay =>
  ({
    id: date,
    date,
    openTime: null,
    closeTime: null,
    closed: false,
    vendorOnly: false,
    hoursUnpublished: 0,
    ...extra,
  }) as EventDay;

const HARMONY = ["2026-09-04", "2026-09-05", "2026-09-06", "2026-09-07"];

describe("DailyScheduleDisplay — OPE-1256", () => {
  it("days marked hours_unpublished say the organizer publishes none", () => {
    const days = HARMONY.map((d) => day(d, { hoursUnpublished: 1 }));
    const { container } = render(<DailyScheduleDisplay days={days} discontinuousDates={false} />);
    expect(container.textContent).toContain("Hours not published by the organizer");
    expect(container.textContent).not.toContain("Hours not yet confirmed");
  });

  it("unmarked hourless days keep 'Hours not yet confirmed'", () => {
    const days = HARMONY.map((d) => day(d));
    const { container } = render(<DailyScheduleDisplay days={days} discontinuousDates={false} />);
    expect(container.textContent).toContain("Hours not yet confirmed");
    expect(container.textContent).not.toContain("not published by the organizer");
  });

  it("a mix lists per day, each with its own wording", () => {
    const days = [day("2026-09-04", { hoursUnpublished: 1 }), day("2026-09-05")];
    const { container } = render(<DailyScheduleDisplay days={days} discontinuousDates={false} />);
    expect(container.textContent).toContain("Hours not published by the organizer");
    expect(container.textContent).toContain("Hours not yet confirmed");
  });

  it("the printable sheet's formatter uses the same wording, on marked days only", () => {
    expect(printFormatRange(null, null, 1)).toBe("Hours not published by the organizer");
    expect(printFormatRange(null, null, 0)).toBe("Hours not yet confirmed");
    expect(printFormatRange(null, null)).toBe("Hours not yet confirmed");
    // Real hours always win over the flag.
    expect(printFormatRange("09:00", "17:00", 1)).toBe("9am – 5pm");
  });
});
