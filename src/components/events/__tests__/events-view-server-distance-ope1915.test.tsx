/**
 * OPE-1915 review finding (round 2): the whole-list distance search belongs to
 * /events only. EventsView is also mounted on state, category, facet and past
 * pages, which scope their list by PATH; the nearby endpoint only knows the
 * /events query string, so calling it there would swap a "Maine" page for
 * New England-wide results. A radius saved in sessionStorage on /events must
 * not trigger that on those pages either.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, waitFor } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@johntarbox/calendar-grid", () => ({
  MonthCalendar: () => <div data-testid="month-calendar" />,
}));
vi.mock("../event-card", () => ({
  EventCard: () => <article data-testid="event-card" />,
}));
vi.mock("../event-popover", () => ({
  EventPopover: () => null,
  DayEventsPopover: () => null,
}));
vi.mock("@/lib/analytics", () => ({
  trackFilterApplied: vi.fn(),
}));

import { EventsView } from "../events-view";

type EventsProp = React.ComponentProps<typeof EventsView>["events"];

const sampleEvents = [
  {
    id: "ev-1",
    name: "Fryeburg Fair",
    slug: "fryeburg-fair",
    startDate: new Date("2027-10-04T12:00:00Z"),
    endDate: new Date("2027-10-11T12:00:00Z"),
    categories: null,
    venue: { latitude: 44.0, longitude: -70.9 },
    promoter: null,
  },
] as unknown as EventsProp;

const fetchMock = vi.fn();

beforeEach(() => {
  window.sessionStorage.setItem(
    "mmatf.events.nearCoords",
    JSON.stringify({ lat: 44.31, lng: -69.78 })
  );
  window.sessionStorage.setItem("mmatf.events.radiusMiles", "25");
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ events: [], total: 0, totalPages: 1, page: 1 }),
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

function nearbyCalls() {
  return fetchMock.mock.calls.filter((c) => String(c[0]).includes("/api/events/nearby"));
}

describe("EventsView whole-list distance search is opt-in (OPE-1915)", () => {
  it("a page that does not opt in (state/category/past) never calls the nearby endpoint", async () => {
    render(<EventsView events={sampleEvents} view="cards" basePath="/events/maine" />);
    // Give any effect a chance to fire.
    await new Promise((r) => setTimeout(r, 20));
    expect(nearbyCalls()).toHaveLength(0);
  });

  it("the /events listing (serverDistance) restores the saved radius and searches the whole list", async () => {
    render(<EventsView events={sampleEvents} view="cards" serverDistance />);
    await waitFor(() => expect(nearbyCalls()).toHaveLength(1));
    const body = JSON.parse(nearbyCalls()[0][1].body);
    expect(body.radiusMiles).toBe(25);
    expect(body.lat).toBe(44.31);
  });
});
