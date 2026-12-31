/**
 * OPE-1845 — every press of "List my event" reports how it ended, and a visitor
 * whose press was refused is told which field, not "the highlighted fields".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const trackSpy = vi.fn();
vi.mock("@/lib/analytics", () => ({
  track: (...a: unknown[]) => trackSpy(...a),
  trackFunnelView: vi.fn(),
  trackFunnelInteracted: vi.fn(),
  makeSubmitAttemptTracker: () => {
    let n = 0;
    return () => ++n;
  },
}));
vi.mock("next/script", () => ({ default: () => null }));

import { ListEventForm } from "@/app/list-your-event/list-event-form";
import { findTrackedEvent, BEACON_EVENT_NAMES } from "@/lib/analytics/event-sinks";
import { invalidFields, invalidFieldsMessage } from "@/lib/list-your-event/submit-outcome";

type Reply = { status?: number; body: unknown } | Error;
let replies: Record<string, Reply>;
const fetchSpy = vi.fn(async (url: string) => {
  const key = Object.keys(replies).find((k) => url.includes(k));
  const r = key ? replies[key] : { body: {} };
  if (r instanceof Error) throw r;
  return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
});

const outcomes = () =>
  trackSpy.mock.calls.filter(([n]) => n === "list_submit_outcome").map(([, p]) => p);

function field(container: HTMLElement, name: string) {
  const el = container.querySelector<HTMLInputElement>(`[name="${name}"]`);
  if (!el) throw new Error(`no field ${name}`);
  return el;
}

function fillAll(container: HTMLElement) {
  const year = new Date().getUTCFullYear() + 1;
  const values: Record<string, string> = {
    name: "Example Harvest Fair",
    startDate: `${year}-06-12`,
    town: "Exampleton",
    state: "ME",
    venueName: "Example Hall",
    email: "organizer@example.com",
  };
  for (const [k, v] of Object.entries(values)) {
    fireEvent.change(field(container, k), { target: { value: v } });
  }
  const category = field(container, "category") as unknown as HTMLSelectElement;
  const option = [...category.options].find((o) => o.value);
  fireEvent.change(category, { target: { value: option!.value } });
}

const press = () => fireEvent.click(screen.getByRole("button", { name: /list my event/i }));

beforeEach(() => {
  trackSpy.mockClear();
  fetchSpy.mockClear();
  vi.stubGlobal("fetch", fetchSpy);
  vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "");
  replies = {
    "check-duplicate": { body: { success: true, isDuplicate: false } },
    "suggest-event/submit": { body: { success: true, event: { id: "e1", slug: "s", name: "X" } } },
  };
});
afterEach(() => {
  cleanup();
  delete (window as { turnstile?: unknown }).turnstile;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("OPE-1845 — refused in the browser", () => {
  it("an empty form: names the fields, sends nothing, and focuses the first one", () => {
    const { container } = render(<ListEventForm />);
    press();
    expect(outcomes()).toHaveLength(1);
    const [o] = outcomes();
    expect(o).toMatchObject({ attempt: 1, outcome: "invalid_fields" });
    expect(o.fields).toEqual(expect.arrayContaining(["name", "startDate", "email"]));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field(container, "name"));
    expect(screen.getByText(/Not sent yet\. Please check: Event name, First day/)).toBeTruthy();
  });

  it("carries field names, never what was typed", () => {
    const { container } = render(<ListEventForm />);
    fillAll(container);
    fireEvent.change(field(container, "email"), { target: { value: "private-typo" } });
    press();
    expect(outcomes()).toEqual([{ attempt: 1, outcome: "invalid_fields", fields: ["email"] }]);
    expect(JSON.stringify(trackSpy.mock.calls)).not.toContain("private-typo");
    expect(document.activeElement).toBe(field(container, "email"));
  });

  it("each press reports against its own attempt number", () => {
    render(<ListEventForm />);
    press();
    press();
    expect(outcomes().map((o) => o.attempt)).toEqual([1, 2]);
  });

  it("no Turnstile token: a held press and a failed check are told apart, in the beacon and on screen", () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "key");
    let opts: Record<string, () => void> = {};
    (window as { turnstile?: unknown }).turnstile = {
      render: (_el: unknown, o: typeof opts) => {
        opts = o;
        return "w1";
      },
      reset: vi.fn(),
      remove: vi.fn(),
    };
    const { container } = render(<ListEventForm />);
    fillAll(container);
    press();
    // OPE-1977 — a pending check now HOLDS the press (see
    // turnstile-remount-ope1977.test.tsx); the held press ends when the check
    // fails, and a later press on a failed check is refused outright.
    expect(screen.getByText(/sent as soon as the security check above finishes/)).toBeTruthy();
    expect(opts["error-callback"]).toBeTypeOf("function");
    fireEvent.focus(field(container, "name"));
    // The widget reports failure from outside React's event system.
    return waitFor(() => {
      opts["error-callback"]();
    })
      .then(() => waitFor(() => press()))
      .then(() => {
        expect(outcomes()).toEqual([
          { attempt: 1, outcome: "check_incomplete", check: "failed", held: true },
          { attempt: 2, outcome: "check_incomplete", check: "failed" },
        ]);
        expect(screen.getByText(/didn't load/)).toBeTruthy();
        expect(fetchSpy).not.toHaveBeenCalled();
      });
  });
});

describe("OPE-1845 — after the request", () => {
  async function submitWith(r: Reply) {
    replies["suggest-event/submit"] = r;
    const { container } = render(<ListEventForm />);
    fillAll(container);
    press();
    await waitFor(() => expect(outcomes()).toHaveLength(1));
    return outcomes()[0];
  }

  it("stored", async () => {
    expect(
      await submitWith({ body: { success: true, event: { id: "1", slug: "s", name: "Fair" } } })
    ).toEqual({ attempt: 1, outcome: "stored" });
    expect(await screen.findByText(/Thanks — we've got Fair\./)).toBeTruthy();
  });

  it("an edition we already hold is not reported, or worded, as received", async () => {
    expect(
      await submitWith({
        body: { success: true, routed: "occurrence_exists", event: { id: "1", name: "Fair" } },
      })
    ).toEqual({ attempt: 1, outcome: "already_listed" });
    expect(await screen.findByText(/We already have Fair\./)).toBeTruthy();
    expect(screen.queryByText(/we've got/)).toBeNull();
    expect(screen.queryByText(/checked by a person/)).toBeNull();
  });

  it("429, another refusal, and a dead connection are three different outcomes", async () => {
    expect(await submitWith({ status: 429, body: { success: false } })).toMatchObject({
      outcome: "rate_limited",
    });
    cleanup();
    trackSpy.mockClear();
    expect(await submitWith({ status: 400, body: { success: false, error: "no" } })).toEqual({
      attempt: 1,
      outcome: "refused",
      status: 400,
    });
    cleanup();
    trackSpy.mockClear();
    expect(await submitWith(new Error("offline"))).toMatchObject({ outcome: "unreachable" });
  });

  it("the duplicate panel is an outcome; choosing 'a different event' then adds `stored`", async () => {
    replies["check-duplicate"] = {
      body: {
        success: true,
        isDuplicate: true,
        identifiesSameEvent: true,
        existingEvent: { id: "e", name: "Old", slug: "old", status: "APPROVED" },
      },
    };
    const { container } = render(<ListEventForm />);
    fillAll(container);
    press();
    fireEvent.click(await screen.findByRole("button", { name: /different event/i }));
    await waitFor(() =>
      expect(outcomes()).toEqual([
        { attempt: 1, outcome: "duplicate_shown" },
        { attempt: 1, outcome: "stored" },
      ])
    );
  });
});

describe("OPE-1845 — declarations", () => {
  it("the event is on the beacon allow-list (an undeclared name is refused with 400)", () => {
    expect(findTrackedEvent("list_submit_outcome")?.sinks).toEqual(["beacon"]);
    expect(BEACON_EVENT_NAMES).toContain("list_submit_outcome");
  });

  it("fields are listed top of the form first, whatever order the validator used", () => {
    const errors = { email: "x", name: "y", town: "z" };
    expect(invalidFields(errors)).toEqual(["name", "town", "email"]);
    expect(invalidFieldsMessage(errors)).toBe(
      "Not sent yet. Please check: Event name, Town, Your email."
    );
  });
});
