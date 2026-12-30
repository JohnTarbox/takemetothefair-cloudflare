/**
 * OPE-1956 item 3 — the event page shows the stored schedule. Before this,
 * the page block could be deleted with every test green.
 */
import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventScheduleText } from "../EventScheduleText";

describe("EventScheduleText", () => {
  it("renders the stated schedule verbatim", () => {
    const { getByTestId } = render(
      <EventScheduleText scheduleText="Sundays June 14 – September 27" />
    );
    expect(getByTestId("event-schedule-text").textContent).toBe("Sundays June 14 – September 27");
  });

  it("renders nothing when there is no schedule", () => {
    const { container } = render(<EventScheduleText scheduleText={null} />);
    expect(container.innerHTML).toBe("");
  });

  it("the event page renders it with the event's column (anchored on JSX, not the import)", () => {
    const page = readFileSync(join(process.cwd(), "src/app/events/[slug]/page.tsx"), "utf8");
    expect(page).toMatch(/<EventScheduleText scheduleText=\{event\.scheduleText\} \/>/);
  });
});
