import { Clock } from "lucide-react";

/**
 * OPE-1893 / OPE-1956 — the organizer's recurring schedule in their own words
 * ("Sundays June 14 – September 27"), from `events.schedule_text`. Never turned
 * into dates; shown as stated. Renders nothing when there is none.
 */
export function EventScheduleText({ scheduleText }: { scheduleText: string | null | undefined }) {
  if (!scheduleText) return null;
  return (
    <p
      className="text-sm text-foreground flex items-start gap-1 mt-1"
      data-testid="event-schedule-text"
    >
      <Clock className="w-4 h-4 mt-0.5 shrink-0" />
      {scheduleText}
    </p>
  );
}
