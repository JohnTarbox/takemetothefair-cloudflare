/**
 * OPE-1625 (John, 2026-12-23) — the public suggest form can start from a flyer
 * photo or PDF, through the same prefill endpoint as the promoter portal, and
 * the help page tells organizers how to send a test first.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("next/script", () => ({ default: () => null }));

import SuggestEventPage from "../page";
import { singleDayHours } from "@/lib/url-import/single-day-hours";
import { getHelpArticle } from "@/lib/help-articles";

const EXTRACTED = {
  name: "Spring Craft Fair",
  description: "Forty crafters.",
  startDate: "2027-05-01",
  venueName: null,
  venueCity: "Augusta",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;
let prefill: () => Response;

beforeEach(() => {
  prefill = () => json({ dry_run: true, kind: "flyer", extracted: EXTRACTED, item: {} });
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/v1/prefill-event") return prefill();
    if (path === "/api/suggest-event/check-duplicate")
      return json({ success: true, isDuplicate: false, stagesSkipped: [] });
    return json({ success: true });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const callTo = (path: string) => fetchMock.mock.calls.find(([u]) => String(u) === path);

function upload() {
  const file = new File(["%PDF"], "flyer.pdf", { type: "application/pdf" });
  fireEvent.change(screen.getByLabelText("Upload a flyer (photo or PDF)"), {
    target: { files: [file] },
  });
  fireEvent.click(screen.getByRole("button", { name: "Fill in the form" }));
  return file;
}

describe("OPE-1625 start a suggestion from a flyer", () => {
  it("offers the link, paste and flyer ways side by side", () => {
    render(<SuggestEventPage />);
    expect(screen.getByLabelText("Event Page URL")).toBeTruthy();
    expect(screen.getByText(/Enter details manually instead/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fill in the form" })).toHaveProperty(
      "disabled",
      true
    );
  });

  it("sends the file, checks for duplicates without the typed link, and fills in the review step", async () => {
    render(<SuggestEventPage />);
    fireEvent.change(screen.getByLabelText("Event Page URL"), {
      target: { value: "https://stale.example.org/other" },
    });
    const file = upload();

    const name = await screen.findByDisplayValue("Spring Craft Fair");
    const sent = callTo("/api/v1/prefill-event")![1].body as FormData;
    expect((sent.get("file") as File).name).toBe(file.name);
    expect(sent.get("text")).toBeNull();
    const dup = JSON.parse(callTo("/api/suggest-event/check-duplicate")![1].body);
    expect(dup).toEqual({ name: "Spring Craft Fair", startDate: "2027-05-01" });

    // Tagged until the person changes it.
    const tags = () => screen.queryAllByText("(from your flyer)").length;
    const before = tags();
    expect(before).toBeGreaterThan(0);
    fireEvent.change(name, { target: { value: "Spring Craft Fair and Sale" } });
    expect(tags()).toBe(before - 1);
  });

  it("starts the hours box at the flyer's own hours, submits them, and keeps them when the date is corrected", async () => {
    prefill = () =>
      json({
        dry_run: true,
        kind: "flyer",
        extracted: {
          ...EXTRACTED,
          endDate: "2027-05-01",
          startTime: "09:00",
          endTime: "16:00",
          hoursVaryByDay: false,
        },
        item: {},
      });
    render(<SuggestEventPage />);
    upload();
    await screen.findByDisplayValue("Spring Craft Fair");
    expect(screen.getByLabelText("Open")).toHaveProperty("value", "09:00");
    expect(screen.getByLabelText("Close")).toHaveProperty("value", "16:00");

    fireEvent.change(screen.getByLabelText(/^End Date/), { target: { value: "2027-05-08" } });
    fireEvent.change(screen.getByLabelText(/^Start Date/), { target: { value: "2027-05-08" } });
    await waitFor(() => expect(screen.getByLabelText("Close")).toHaveProperty("value", "16:00"));

    fireEvent.click(screen.getByRole("button", { name: /Submit Event/ }));
    await waitFor(() => expect(callTo("/api/suggest-event/submit")).toBeTruthy());
    const body = JSON.parse(callTo("/api/suggest-event/submit")![1].body);
    expect(body.eventDays).toMatchObject([
      { date: "2027-05-08", openTime: "09:00", closeTime: "16:00" },
    ]);
  });

  it("does not turn one time range into hours for a multi-day run", () => {
    const run = {
      startDate: "2027-05-01",
      endDate: "2027-05-02",
      startTime: "09:00",
      endTime: "16:00",
      hoursVaryByDay: false,
      specificDates: null,
    };
    expect(singleDayHours(run)).toEqual([]);
    expect(singleDayHours({ ...run, endDate: null, endTime: null })).toEqual([]);
    expect(singleDayHours({ ...run, endDate: null })).toHaveLength(1);
  });

  it("shows why a flyer could not be read and returns to the first step", async () => {
    prefill = () =>
      json({ error: { code: "unreadable_flyer", message: "We couldn't read any text." } }, 422);
    render(<SuggestEventPage />);
    upload();
    await waitFor(() => expect(screen.getByText("We couldn't read any text.")).toBeTruthy());
    expect(screen.getByLabelText("Event Page URL")).toBeTruthy();
    expect(callTo("/api/suggest-event/check-duplicate")).toBeUndefined();
  });
});

describe("OPE-1625 'Send a test first' help line", () => {
  it("is on the organizer page, in the approved words", () => {
    const body = JSON.stringify(getHelpArticle("list-an-event"));
    expect(body).toContain("**Not sure how it will look? Send a test first.** Email ");
    expect(body).toContain(
      " with **[TEST]** at the start of the subject, or press **Preview** on the form. We'll show you exactly what we'd list. Nothing goes live."
    );
  });
});
