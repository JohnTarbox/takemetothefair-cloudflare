import type { EventDayInput } from "@/components/events/DailyScheduleInput";
import type { ExtractedEventData } from "./types";

/**
 * OPE-1625 — the hours we read for a ONE-day event, as the daily-schedule
 * input's starting value.
 *
 * That input starts a one-day event at 10:00-18:00 and reports it as the
 * event's hours, which the submit route takes over `startTime` / `endTime`. So
 * a flyer saying "10 AM to 4 PM" was read correctly and then listed as closing
 * at 6 PM. Both times must be known; anything else leaves the input alone, and
 * a multi-day run gets nothing, because one range says nothing about each day.
 */
export function singleDayHours(
  e: Pick<
    ExtractedEventData,
    "startDate" | "endDate" | "startTime" | "endTime" | "hoursVaryByDay" | "specificDates"
  >
): EventDayInput[] {
  const date = e.startDate?.slice(0, 10);
  if (!date || !e.startTime || !e.endTime) return [];
  if (e.endDate && e.endDate.slice(0, 10) !== date) return [];
  if (e.hoursVaryByDay || (e.specificDates?.length ?? 0) > 1) return [];
  return [
    {
      date,
      openTime: e.startTime,
      closeTime: e.endTime,
      notes: "",
      closed: false,
      vendorOnly: false,
    },
  ];
}
