"use client";

import { Fragment, useState } from "react";
import { Clock, ChevronDown, ChevronRight } from "lucide-react";
import type { EventDay } from "@/types";
import { formatDateOnly } from "@/lib/datetime";
import { cadenceLabel, findNextUpcoming, inferCadence } from "@/lib/recurring-display";
import { areDatesContiguous } from "@takemetothefair/utils";

interface DailyScheduleDisplayProps {
  days: EventDay[];
  discontinuousDates?: boolean;
  className?: string;
  showVendorDays?: "hide" | "badge" | "all";
}

// Threshold above which the date list collapses by default to keep the
// sidebar compact. Below this we render every row inline — the analyst's
// 16-biweekly case was the trigger; ~6 is the boundary where the list
// becomes visually noisy in a sidebar card.
const COLLAPSE_DATE_THRESHOLD = 6;

/** DQ4 (2026-06-08) — event_days.openTime/closeTime are now nullable.
 *  NULL means "hours not yet confirmed" — render with a muted fallback
 *  instead of crashing on .split(":") of null. Returns null when the
 *  input is missing so callers can decide where to splice the fallback
 *  copy in. */
function formatTime(time24: string | null | undefined): string | null {
  if (!time24) return null;
  const [hours, minutes] = time24.split(":").map(Number);
  const period = hours >= 12 ? "pm" : "am";
  const hour12 = hours % 12 || 12;
  return minutes === 0
    ? `${hour12}${period}`
    : `${hour12}:${minutes.toString().padStart(2, "0")}${period}`;
}

/** DQ4 — uniform copy for the "no hours captured at ingest" state.
 *  Lives at module scope so PR 3's print sheet can re-import. */
const HOURS_UNKNOWN_COPY = "Hours not yet confirmed";

/** OPE-1256 (John, 2026-12-22) — a day marked `hours_unpublished` (the
 *  organizer publishes no hours for it; someone checked and noted where) says
 *  so, instead of implying the hours are still coming. Only those days. */
const HOURS_UNPUBLISHED_COPY = "Hours not published by the organizer";

/** True for either no-hours line — the note joins it with " — ". */
const isNoHoursCopy = (range: string) =>
  range === HOURS_UNKNOWN_COPY || range === HOURS_UNPUBLISHED_COPY;

/** OPE-1069 — the organizer publishes no closing time: say so, rather than
 *  rendering a bare opening time the visitor cannot tell from missing data. */
const NO_PUBLISHED_CLOSE_COPY = "no published closing time";

/** DQ4 — format a single day's open–close range for inline rendering.
 *  Either or both can be null. `closeUnpublished` (OPE-1069) turns an
 *  open-only day into an honest statement instead of a silent gap. */
function formatRange(
  open: string | null | undefined,
  close: string | null | undefined,
  closeUnpublished?: boolean | number | null,
  hoursUnpublished?: boolean | number | null
): string {
  const o = formatTime(open);
  const c = formatTime(close);
  if (o && c) return `${o} - ${c}`;
  if (o && closeUnpublished) return `Opens ${o} (${NO_PUBLISHED_CLOSE_COPY})`;
  if (o) return o; // half-known, surface what we have
  if (c) return c;
  return hoursUnpublished ? HOURS_UNPUBLISHED_COPY : HOURS_UNKNOWN_COPY;
}

function formatDateShort(dateStr: string): string {
  // OPE-482: hand the "YYYY-MM-DD" string to the formatter directly. It
  // anchors bare calendar dates at NOON UTC, so the displayed date matches the
  // input in any zone. The previous `parseDateOnly` round-trip anchored at
  // midnight UTC, which is 8pm Eastern the previous day.
  return formatDateOnly(dateStr);
}

function allSameHours(days: EventDay[]): boolean {
  if (days.length <= 1) return true;
  const openDays = days.filter((d) => !d.closed);
  if (openDays.length === 0) return true;
  const first = openDays[0];
  // Two NULLs are "the same" (both unknown — render uniform fallback);
  // a NULL paired with a real time is NOT the same — those events should
  // surface per-day so the operator sees the gap.
  return openDays.every(
    (d) =>
      d.openTime === first.openTime &&
      d.closeTime === first.closeTime &&
      Boolean(d.closeTimeUnpublished) === Boolean(first.closeTimeUnpublished) &&
      Boolean(d.hoursUnpublished) === Boolean(first.hoursUnpublished)
  );
}

/** DQ4 — true when every open day has both NULL openTime AND closeTime.
 *  When this holds, the simplified-path branch renders one "Hours not
 *  yet confirmed" line instead of repeating it per row. */
function allHoursUnknown(days: EventDay[]): boolean {
  const open = days.filter((d) => !d.closed);
  if (open.length === 0) return false;
  return open.every((d) => d.openTime == null && d.closeTime == null);
}

/** DQ-HOURS1 (2026-06-21) — true when the OPEN days form a gap-free,
 *  day-after-day run (each date is exactly one calendar day after the
 *  previous). The "Daily:" simplified label must reflect ACTUAL date
 *  contiguity computed from event_days, not the `discontinuous_dates` flag:
 *  a Saturdays-only market ingested as a single span with
 *  discontinuous_dates=0 was rendering "Daily:" despite week-long gaps. A
 *  closed day inside the range also breaks the run (it's not open daily).
 *
 *  OPE-47 (2026-07) — the contiguity math now lives in the shared, pure
 *  `areDatesContiguous` helper in @takemetothefair/utils so this display
 *  label and the ingest paths that set `events.discontinuous_dates` agree by
 *  construction (the stored flag is `!areDatesContiguous(dates)`). This
 *  wrapper keeps the EventDay-shaped call site and passes only the OPEN days'
 *  dates through. */
/** OPE-1063 — a day's PUBLIC note, trimmed; null when there is nothing to
 *  show. `notes` is visitor-facing (OPE-572 moved provenance to
 *  `internal_notes`), so a non-empty note must always reach the page. */
export function dayNote(day: EventDay): string | null {
  const n = day.notes?.trim();
  return n ? n : null;
}

/** OPE-1063 — true when any visible open day carries a public note. The
 *  collapsed one-line "Daily: …" summary has nowhere to put a per-day note,
 *  so it is only allowed when this is false; otherwise the per-day breakout
 *  renders and every note reaches the reader. */
export function hasAnyDayNote(days: EventDay[]): boolean {
  return days.some((d) => !d.closed && dayNote(d) !== null);
}

export function isContiguousDaily(openDays: EventDay[]): boolean {
  return areDatesContiguous(openDays.map((d) => d.date));
}

/** OPE-1898 (John's ruling A on OPE-443, 2026-09-30) — one rendered line of the
 *  per-day list: a run of CALENDAR-consecutive days that would render
 *  identically. A run of one is a plain day row, unchanged. */
export interface ScheduleRun {
  key: string;
  days: EventDay[];
  first: EventDay;
  last: EventDay;
}

/** Everything a schedule row shows for a day. Two days merge only when this
 *  matches, so a merged line never hides a difference the per-day row showed. */
function displayKey(d: EventDay): string {
  return JSON.stringify([
    Boolean(d.closed),
    d.openTime ?? null,
    d.closeTime ?? null,
    Boolean(d.closeTimeUnpublished),
    Boolean(d.hoursUnpublished),
    Boolean(d.vendorOnly),
    dayNote(d),
  ]);
}

/** OPE-1898 — group sorted days into runs. A run continues only while the next
 *  day is exactly one calendar day later AND displays the same. Calendar
 *  contiguity is required, not just list adjacency: merging a Saturdays-only
 *  market into "Sat, Jun 6 – Sat, Oct 31" would imply the weekdays between are
 *  open, and a visitor must be able to read the hours for any one date. */
export function groupScheduleRuns(sortedDays: EventDay[]): ScheduleRun[] {
  const runs: ScheduleRun[] = [];
  for (const day of sortedDays) {
    const prev = runs[runs.length - 1];
    if (
      prev &&
      displayKey(prev.last) === displayKey(day) &&
      areDatesContiguous([prev.last.date, day.date])
    ) {
      prev.days.push(day);
      prev.last = day;
    } else {
      runs.push({ key: day.id, days: [day], first: day, last: day });
    }
  }
  return runs;
}

/** OPE-1898 — the date cell of a run: both end dates, so any date's hours are
 *  readable. The year is said once when both ends share it:
 *  "Thu, Aug 13 – Sat, Aug 15, 2026". */
export function formatRunDates(run: Pick<ScheduleRun, "first" | "last">): string {
  return formatRunDateParts(run).join(" – ");
}

/** OPE-2029 — the same date cell as its one or two ends, so each end can be
 *  rendered as its own unbreakable span. A run that crosses a year,
 *  "Thu, Dec 31, 2026 – Sat, Jan 2, 2027:", is ~252px against a ~248px card at
 *  1024px, so the cell may break at the " – " between the ends. It must never
 *  break inside one date (OPE-442). */
export function formatRunDateParts(run: Pick<ScheduleRun, "first" | "last">): string[] {
  const end = formatDateShort(run.last.date);
  if (run.first.date === run.last.date) return [end];
  const start = formatDateShort(run.first.date);
  const sameYear = run.first.date.slice(0, 4) === run.last.date.slice(0, 4);
  return [sameYear ? start.replace(/, \d{4}$/, "") : start, end];
}

/** OPE-1993 — the hours/note cell of a schedule row. The date cell beside it
 *  never shrinks or wraps (OPE-442), and an OPE-1898 run date such as
 *  "Sat, Mar 13 – Mon, Mar 15, 2027:" is ~215px of a ~256px sidebar at
 *  1024–1100px, leaving less than one word of room. A flex item's default
 *  `min-width: auto` cannot shrink below its longest word, so the note ran out
 *  of the card (53px past it at 1040px on production).
 *
 *  `flex-1` (basis 0) + `min-w-24`: the cell sits beside the date whenever 6rem
 *  remains, and otherwise the row's `flex-wrap` drops it to its own full-width
 *  line. A plain auto basis would drop every long note below its date at every
 *  width.
 *
 *  OPE-2029 — `overflow-wrap: anywhere`, not `break-words`. `break-word` only
 *  breaks a word once it overflows; it does not lower the cell's min-content
 *  width, so a note that is one unbroken token (a URL of ~38+ characters) still
 *  pushed the page's `flex-1` wrapper past the card. `anywhere` does lower it. */
const ROW_DETAIL_CELL = "flex-1 min-w-24 [overflow-wrap:anywhere]";

export function DailyScheduleDisplay({
  days,
  discontinuousDates = false,
  className = "",
  showVendorDays = "hide",
}: DailyScheduleDisplayProps) {
  if (!days || days.length === 0) {
    return null;
  }

  // Sort days by date
  const sortedDays = [...days].sort((a, b) => a.date.localeCompare(b.date));

  // Filter based on vendor-only visibility
  const visibleDays =
    showVendorDays === "hide" ? sortedDays.filter((d) => !d.vendorOnly) : sortedDays;
  const openDays = visibleDays.filter((d) => !d.closed);

  if (visibleDays.length === 0) {
    return null;
  }

  // OPE-1063 — a single open day that carries a note keeps a one-line form,
  // "Sat, Oct 10, 2026: 10am - 4pm (Rain or shine.)", instead of falling to the
  // per-day list below (an "Open …" summary plus a one-row "Dates:" list).
  // Without a note it still takes the "Daily:" line below, unchanged.
  if (
    visibleDays.length === 1 &&
    openDays.length === 1 &&
    !openDays[0].vendorOnly && // a lone vendor-only day keeps its badge (list view)
    hasAnyDayNote(openDays)
  ) {
    const only = openDays[0];
    const range = formatRange(
      only.openTime,
      only.closeTime,
      only.closeTimeUnpublished,
      only.hoursUnpublished
    );
    const note = dayNote(only);
    return (
      <div className={className}>
        <p className="text-sm text-muted-foreground flex items-start gap-1">
          <Clock className="w-4 h-4 mt-0.5 shrink-0" />
          {/* OPE-2053 — a flex item defaults to min-width:auto, so a note that is
              one unbroken token (a URL) pushed this line past the sidebar card.
              Same fix OPE-2029 gave the list's ROW_DETAIL_CELL. */}
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="whitespace-nowrap">{formatDateShort(only.date)}:</span>{" "}
            <span className="text-foreground">{range}</span>
            {isNoHoursCopy(range) ? ` — ${note}` : ` (${note})`}
          </span>
        </p>
      </div>
    );
  }

  // For discontinuous events, always show per-day listing (users need to see which dates)
  // For contiguous events with same hours, show simplified display.
  // DQ-HOURS1: gate on COMPUTED contiguity (isContiguousDaily), not just the
  // discontinuous_dates flag — the flag is wrong on some ingested spans. The
  // flag stays as an additional suppressor so an explicitly-flagged event never
  // shows "Daily:" even if its stored dates happen to look contiguous.
  if (
    !discontinuousDates &&
    isContiguousDaily(openDays) &&
    allSameHours(visibleDays) &&
    openDays.length > 0 &&
    // OPE-1063 — the one-line summary has no slot for a per-day note, so it
    // silently discarded every one (most visibly on all-hours-unknown events,
    // where the note is often the only per-day information we have).
    !hasAnyDayNote(visibleDays)
  ) {
    // Only use simplified display if no visible vendor-only days need badges
    const hasVendorDays = showVendorDays !== "hide" && visibleDays.some((d) => d.vendorOnly);
    if (!hasVendorDays) {
      const first = openDays[0];
      // DQ4: when all hours are null, render uniform "Hours not yet
      // confirmed" instead of "Daily: null - null". formatRange already
      // handles the partial-known case (e.g. open known, close null).
      return (
        <div className={className}>
          <p className="text-sm text-muted-foreground flex items-center gap-1">
            <Clock className="w-4 h-4" />
            Daily:{" "}
            {formatRange(
              first.openTime,
              first.closeTime,
              first.closeTimeUnpublished,
              first.hoursUnpublished
            )}
          </p>
        </div>
      );
    }
  }

  return (
    <RecurringScheduleView
      visibleDays={visibleDays}
      openDays={openDays}
      showVendorDays={showVendorDays}
      className={className}
    />
  );
}

interface RecurringScheduleViewProps {
  visibleDays: EventDay[];
  openDays: EventDay[];
  showVendorDays: "hide" | "badge" | "all";
  className: string;
}

/** Polished schedule for discontinuous / multi-date events (analyst P7b).
 *  Leads with a plain-language cadence line, states uniform hours once when
 *  all days share them, surfaces the next upcoming date, and collapses long
 *  date lists behind a toggle. Falls back to the previous full-listing UI
 *  when none of those shortcuts apply. */
function RecurringScheduleView({
  visibleDays,
  openDays,
  showVendorDays,
  className,
}: RecurringScheduleViewProps) {
  const cadence = inferCadence(openDays.map((d) => d.date));
  const cadenceText = cadenceLabel(cadence, openDays.length);
  const uniformHours = allSameHours(visibleDays);
  const hasVendorBadges = showVendorDays !== "hide" && visibleDays.some((d) => d.vendorOnly);
  // OPE-1898 — the list renders one line per run, so "long" counts lines.
  const runs = groupScheduleRuns(visibleDays);
  const longList = runs.length > COLLAPSE_DATE_THRESHOLD;
  const nextUpcoming = findNextUpcoming(openDays.map((d) => d.date));

  // The full per-date list is kept in a useState-driven toggle so admins/
  // vendors can still see every date when needed without dominating the
  // sidebar by default. SSR renders collapsed (matches initial state) so
  // hydration is consistent.
  const [expanded, setExpanded] = useState(!longList);

  // DQ4: if every open day has unknown hours, surface "Hours not yet
  // confirmed" instead of "Open null – null". formatRange handles partial
  // information too (e.g. open known, close not).
  //
  // OPE-1063 — when every day's hours are unknown AND some day has a note,
  // each row states it inline ("Thu, Sep 17: Hours not yet confirmed —
  // <note>"), so a summary line would only repeat it.
  const hoursUnknownWithNotes = allHoursUnknown(openDays) && hasAnyDayNote(visibleDays);
  const summaryUniformHoursLabel =
    uniformHours && openDays.length > 0 && !hoursUnknownWithNotes
      ? allHoursUnknown(openDays)
        ? openDays.every((d) => d.hoursUnpublished)
          ? HOURS_UNPUBLISHED_COPY
          : HOURS_UNKNOWN_COPY
        : `Open ${formatRange(openDays[0].openTime, openDays[0].closeTime, openDays[0].closeTimeUnpublished)}`
      : null;

  return (
    <div className={className}>
      {cadenceText && (
        <p className="text-sm font-medium text-foreground flex items-center gap-1">
          <Clock className="w-4 h-4 text-royal" />
          {cadenceText}
        </p>
      )}
      {summaryUniformHoursLabel && (
        <p className="text-sm text-muted-foreground mt-0.5">{summaryUniformHoursLabel}</p>
      )}
      {nextUpcoming && (
        <p className="text-sm text-muted-foreground mt-0.5">
          Next: <span className="font-medium text-foreground">{formatDateShort(nextUpcoming)}</span>
        </p>
      )}

      {/* Toggle is only useful when the list is long; otherwise render
          inline without the expander chrome. */}
      {longList && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="mt-2 text-sm text-royal hover:text-navy flex items-center gap-1"
        >
          {expanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          {expanded ? "Hide all dates" : `Show all ${visibleDays.length} dates`}
        </button>
      )}

      {expanded && (
        <div className="mt-2">
          {!cadenceText && (
            // Only show the legacy "Hours:" header when we have no cadence
            // line above; otherwise it's a redundant label for a list that
            // really shows dates, not hours.
            <p className="text-sm font-medium text-foreground mb-1">Dates:</p>
          )}
          <div className="space-y-1">
            {runs.map((run) => {
              // Every day in a run displays identically, so the first one
              // stands for the whole line.
              const day = run.first;
              const showHours =
                !uniformHours || hasVendorBadges || day.closed || hoursUnknownWithNotes;
              const note = dayNote(day);
              const range = formatRange(
                day.openTime,
                day.closeTime,
                day.closeTimeUnpublished,
                day.hoursUnpublished
              );
              return (
                <div
                  key={run.key}
                  className={`flex flex-wrap items-start text-sm ${day.vendorOnly && showVendorDays === "badge" ? "text-amber-700" : ""}`}
                >
                  {/* OPE-442 — `w-28` (7rem) was narrower than "Thu, Aug 13, 2026:",
                      so the date wrapped onto four lines and its last fragment
                      collided with the notes column: "2026:at 9 PM", with no
                      separating space. It read as corrupted data rather than a
                      layout bug.

                      `whitespace-nowrap` is the actual fix — it removes the wrap
                      that created the collision. `shrink-0` stops flex squeezing
                      the cell back below its content, and `pr-3` guarantees a gap
                      even at the narrowest viewport. `min-w-` keeps the old
                      column alignment for short dates instead of ragged rows. */}
                  {/* OPE-2029 — each end of a run is its own nowrap span, so a
                      date still never wraps inside itself, but a run too wide
                      for the card (one crossing a year) breaks at the " – ".
                      `max-w-full` is what lets that happen: a `shrink-0` item
                      is otherwise sized to its one-line width and overflows. */}
                  <span
                    className={`min-w-28 max-w-full shrink-0 pr-3 ${day.vendorOnly && showVendorDays === "badge" ? "text-amber-600" : "text-muted-foreground"}`}
                  >
                    {formatRunDateParts(run).map((part, i, parts) => (
                      <Fragment key={i}>
                        {i > 0 && " "}
                        <span className="whitespace-nowrap">
                          {part}
                          {i < parts.length - 1 ? " –" : showHours ? ":" : ""}
                        </span>
                      </Fragment>
                    ))}
                  </span>
                  {day.closed ? (
                    <span className="text-muted-foreground">Closed</span>
                  ) : showHours ? (
                    <span
                      className={`${ROW_DETAIL_CELL} ${
                        day.vendorOnly && showVendorDays === "badge"
                          ? "text-amber-700"
                          : "text-foreground"
                      }`}
                    >
                      {/* DQ4: formatRange handles all four cases
                          (both known / either-known / neither). The "hours
                          not yet confirmed" fallback lands on the same
                          baseline so the column alignment is stable. */}
                      {range}
                      {/* UX-R3 (2026-06-07) — semantic-token migration. Shape kept
                          (text-xs, rounded not rounded-full) to match the inline
                          time-row layout; color pair moves to amber-light +
                          amber-bg-fg (~17:1 contrast vs the prior ~5:1). */}
                      {day.vendorOnly && showVendorDays === "badge" && (
                        <span className="ml-2 inline-flex items-center text-xs bg-amber-light text-amber-bg-fg px-1.5 py-0.5 rounded">
                          Vendor Setup
                        </span>
                      )}
                      {day.vendorOnly && showVendorDays === "all" && (
                        <span className="ml-2 text-xs text-amber-600">[Vendor Only]</span>
                      )}
                      {/* OPE-1063 — an unknown-hours day reads as one
                          sentence: "Hours not yet confirmed — <note>". */}
                      {note &&
                        (isNoHoursCopy(range) ? (
                          <span className="text-muted-foreground"> — {note}</span>
                        ) : (
                          <span className="text-muted-foreground ml-2">({note})</span>
                        ))}
                    </span>
                  ) : (
                    note && (
                      <span className={`${ROW_DETAIL_CELL} text-muted-foreground text-sm`}>
                        ({note})
                      </span>
                    )
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
