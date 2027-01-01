/**
 * OPE-1977 — the security check after the form comes back on screen, a press
 * made before the check finishes, and a check that never finishes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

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

type Opts = {
  callback: (t: string) => void;
  "expired-callback": () => void;
  "error-callback": () => void;
};

/**
 * A fake Turnstile that behaves like the real one where it matters here: a
 * widget lives in the element it was rendered into, and a widget whose element
 * has left the page can never deliver a token to the visitor.
 */
function installTurnstile() {
  const widgets = new Map<string, { el: HTMLElement; opts: Opts; removed: boolean }>();
  let n = 0;
  const api = {
    render: vi.fn((el: HTMLElement, opts: Opts) => {
      const id = `w${++n}`;
      widgets.set(id, { el, opts, removed: false });
      return id;
    }),
    reset: vi.fn(),
    remove: vi.fn((id: string) => {
      const w = widgets.get(id);
      if (w) w.removed = true;
    }),
    getResponse: vi.fn(),
  };
  (window as { turnstile?: unknown }).turnstile = api;
  /** The widget the visitor can actually see, if any. */
  const visible = () => [...widgets.values()].filter((w) => !w.removed && w.el.isConnected);
  return {
    api,
    visible,
    /** The visible widget finishes its check. */
    pass: (token: string) => {
      const [w] = visible();
      if (!w) throw new Error("no visible security check on the page");
      act(() => w.opts.callback(token));
    },
    fail: () => {
      const [w] = visible();
      if (!w) throw new Error("no visible security check on the page");
      act(() => w.opts["error-callback"]());
    },
  };
}

type Reply = { status?: number; body: unknown };
let replies: Record<string, Reply>;
const fetchSpy = vi.fn(async (url: string, _init?: RequestInit) => {
  const key = Object.keys(replies).find((k) => url.includes(k));
  const r = key ? replies[key] : { body: {} };
  return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
});
const submits = () =>
  fetchSpy.mock.calls
    .filter(([u]) => String(u).includes("suggest-event/submit"))
    .map(([, init]) => JSON.parse(String(init?.body)));
const outcomes = () =>
  trackSpy.mock.calls.filter(([n]) => n === "list_submit_outcome").map(([, p]) => p);

function field(container: HTMLElement, name: string) {
  const el = container.querySelector<HTMLInputElement>(`[name="${name}"]`);
  if (!el) throw new Error(`no field ${name}`);
  return el;
}
function fill(container: HTMLElement, name = "Example Harvest Fair") {
  const year = new Date().getUTCFullYear() + 1;
  const values: Record<string, string> = {
    name,
    startDate: `${year}-06-12`,
    town: "Exampleton",
    state: "ME",
    email: "organizer@example.com",
  };
  for (const [k, v] of Object.entries(values)) {
    fireEvent.change(field(container, k), { target: { value: v } });
  }
}
const press = () => fireEvent.click(screen.getByRole("button", { name: /list my event/i }));

beforeEach(() => {
  trackSpy.mockClear();
  fetchSpy.mockClear();
  vi.stubGlobal("fetch", fetchSpy);
  vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "key");
  replies = {
    "check-duplicate": { body: { success: true, isDuplicate: false } },
    "suggest-event/submit": { body: { success: true, event: { id: "e1", slug: "s", name: "X" } } },
  };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as { turnstile?: unknown }).turnstile;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("OPE-1977 — the check comes back with the form", () => {
  it("'List another event': a second listing gets a new check and is stored", async () => {
    const ts = installTurnstile();
    const { container } = render(<ListEventForm />);
    fill(container);
    ts.pass("token-1");
    press();
    fireEvent.click(await screen.findByRole("button", { name: /list another event/i }));

    // The form is back. A check the visitor can see must be on it.
    expect(ts.visible()).toHaveLength(1);
    fill(container, "Example Second Fair");
    ts.pass("token-2");
    press();
    await screen.findByRole("button", { name: /list another event/i });
    expect(submits().map((b) => b.turnstileToken)).toEqual(["token-1", "token-2"]);
    expect(outcomes().map((o) => o.outcome)).toEqual(["stored", "stored"]);
  });

  it("'Back to the form' from the duplicate panel: a visible check is on the form", async () => {
    replies["check-duplicate"] = {
      body: {
        success: true,
        isDuplicate: true,
        identifiesSameEvent: true,
        existingEvent: { id: "e", name: "Old", slug: "old", status: "APPROVED" },
      },
    };
    const ts = installTurnstile();
    const { container } = render(<ListEventForm />);
    fill(container);
    ts.pass("token-1");
    press();
    fireEvent.click(await screen.findByRole("button", { name: /back to the form/i }));
    expect(ts.visible()).toHaveLength(1);
    // No widget is left behind off the page.
    expect(ts.api.remove).toHaveBeenCalled();
  });

  it("a refused submit from the duplicate panel comes back to a form with a visible check", async () => {
    replies["check-duplicate"] = {
      body: {
        success: true,
        isDuplicate: true,
        identifiesSameEvent: true,
        existingEvent: { id: "e", name: "Old", slug: "old", status: "APPROVED" },
      },
    };
    replies["suggest-event/submit"] = { status: 400, body: { success: false, error: "no" } };
    const ts = installTurnstile();
    const { container } = render(<ListEventForm />);
    fill(container);
    ts.pass("token-1");
    press();
    fireEvent.click(await screen.findByRole("button", { name: /different event/i }));
    await screen.findByRole("button", { name: /list my event/i });
    expect(ts.visible()).toHaveLength(1);
  });
});

describe("OPE-1977 — a press made before the check finishes", () => {
  const held = () => trackSpy.mock.calls.filter(([n]) => n === "list_submit_held");

  it("is held, shown as waiting, and sent exactly once when the token arrives", async () => {
    const ts = installTurnstile();
    const { container } = render(<ListEventForm />);
    fill(container);
    press();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByText(/sent as soon as the security check above finishes/)).toBeTruthy();
    const button = screen.getByRole("button", { name: /waiting for the security check/i });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(held().map(([, p]) => p)).toEqual([{ attempt: 1 }]);
    // No outcome yet: the press is not over.
    expect(outcomes()).toEqual([]);

    ts.pass("token-late");
    await screen.findByRole("button", { name: /list another event/i });
    expect(submits().map((b) => b.turnstileToken)).toEqual(["token-late"]);
    expect(outcomes()).toEqual([{ attempt: 1, outcome: "stored", held: true }]);
  });

  it("sends what is on screen when the token arrives, re-validated", async () => {
    const ts = installTurnstile();
    const { container } = render(<ListEventForm />);
    fill(container);
    press();
    fireEvent.change(field(container, "name"), { target: { value: "Example Renamed Fair" } });
    ts.pass("token-late");
    await screen.findByRole("button", { name: /list another event/i });
    expect(submits().map((b) => b.name)).toEqual(["Example Renamed Fair"]);
  });

  it("a field emptied while waiting is reported, not sent", async () => {
    const ts = installTurnstile();
    const { container } = render(<ListEventForm />);
    fill(container);
    press();
    fireEvent.change(field(container, "town"), { target: { value: "" } });
    ts.pass("token-late");
    await waitFor(() => expect(outcomes()).toHaveLength(1));
    expect(outcomes()[0]).toEqual({
      attempt: 1,
      outcome: "invalid_fields",
      fields: ["town"],
      held: true,
    });
    expect(submits()).toEqual([]);
  });

  it("a check that fails while waiting says so and keeps what was typed", async () => {
    const ts = installTurnstile();
    const { container } = render(<ListEventForm />);
    fill(container);
    press();
    ts.fail();
    expect(await screen.findByText(/didn't load/)).toBeTruthy();
    expect(outcomes()).toEqual([
      { attempt: 1, outcome: "check_incomplete", check: "failed", held: true },
    ]);
    expect(field(container, "name").value).toBe("Example Harvest Fair");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a check that never finishes gives up with a clear message and loses nothing", async () => {
    vi.useFakeTimers();
    installTurnstile();
    const { container } = render(<ListEventForm />);
    fill(container);
    press();
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText(/finish the security check above, then press/)).toBeTruthy();
    expect(outcomes()).toEqual([
      { attempt: 1, outcome: "check_incomplete", check: "pending", held: true },
    ]);
    expect(field(container, "name").value).toBe("Example Harvest Fair");
    expect(field(container, "email").value).toBe("organizer@example.com");
    expect(fetchSpy).not.toHaveBeenCalled();
    // The button is usable again.
    expect(
      (screen.getByRole("button", { name: /list my event/i }) as HTMLButtonElement).disabled
    ).toBe(false);
  });

  it("a held press that meets the duplicate panel keeps `held` on its final outcome", async () => {
    replies["check-duplicate"] = {
      body: {
        success: true,
        isDuplicate: true,
        identifiesSameEvent: true,
        existingEvent: { id: "e", name: "Old", slug: "old", status: "APPROVED" },
      },
    };
    const ts = installTurnstile();
    const { container } = render(<ListEventForm />);
    fill(container);
    press();
    ts.pass("token-late");
    fireEvent.click(await screen.findByRole("button", { name: /different event/i }));
    await waitFor(() =>
      expect(outcomes()).toEqual([
        { attempt: 1, outcome: "duplicate_shown", held: true },
        { attempt: 1, outcome: "stored", held: true },
      ])
    );
  });

  it("a press with the token already in hand is not held", async () => {
    const ts = installTurnstile();
    const { container } = render(<ListEventForm />);
    fill(container);
    ts.pass("token-1");
    press();
    await screen.findByRole("button", { name: /list another event/i });
    expect(held()).toEqual([]);
    expect(outcomes()).toEqual([{ attempt: 1, outcome: "stored" }]);
  });
});

describe("OPE-1977 — a check that cannot render", () => {
  it("keeps the form on screen and tells a press the check didn't load", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    (window as { turnstile?: unknown }).turnstile = {
      render: () => {
        throw new Error("bad param");
      },
      reset: vi.fn(),
      remove: vi.fn(),
      getResponse: vi.fn(),
    };
    const { container } = render(<ListEventForm />);
    fill(container);
    press();
    expect(await screen.findByText(/didn't load/)).toBeTruthy();
    expect(outcomes()).toEqual([{ attempt: 1, outcome: "check_incomplete", check: "failed" }]);
    expect(fetchSpy).not.toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("OPE-1977 — declarations", () => {
  it("list_submit_held is on the beacon allow-list", async () => {
    const { findTrackedEvent, BEACON_EVENT_NAMES } = await import("@/lib/analytics/event-sinks");
    expect(findTrackedEvent("list_submit_held")?.sinks).toEqual(["beacon"]);
    expect(BEACON_EVENT_NAMES).toContain("list_submit_held");
  });
});
