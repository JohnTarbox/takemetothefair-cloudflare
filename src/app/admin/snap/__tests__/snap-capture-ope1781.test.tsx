/**
 * OPE-1781 — the page keeps asking the worker to send while shots wait: on a
 * backoff timer, on becoming visible, and on "Send now"; and it says why the
 * last try failed. Specimen: 2026-12-12, 5 shots sat for up to 8 h with the page
 * open on a working connection, sending only when a new photo was taken.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const WAITING = {
  clientId: "c-1438",
  blob: new Blob(["x"]),
  fileName: "1438.jpg",
  thumb: "",
  createdAt: 1,
  meta: {},
  lastError: "HTTP 503",
  lastTryAt: 5,
  tries: 4,
};

vi.mock("../snap-queue", () => ({
  SNAP_SYNC_TAG: "snap-flush",
  retryDelayMs: (n: number) => Math.min(300_000, 30_000 * 2 ** n),
  localDate: () => "2026-12-12",
  newClientId: () => "client-1",
  prepareImage: async () => ({ blob: new Blob(["x"]), thumb: "" }),
  queue: { put: async () => undefined, all: async () => [WAITING], remove: async () => undefined },
}));

import { SnapCapture } from "../snap-capture";

let postMessage: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  postMessage = vi.fn();
  const reg = { active: { postMessage }, sync: { register: async () => undefined } };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      register: async () => reg,
      ready: Promise.resolve(reg),
      controller: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
  });
  Object.defineProperty(navigator, "geolocation", {
    configurable: true,
    value: {
      watchPosition: () => 1,
      getCurrentPosition: () => undefined,
      clearWatch: () => undefined,
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ events: [], statuses: [] })))
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flushes = () => postMessage.mock.calls.filter((c) => c[0]?.type === "snap-flush").length;

describe("Snap retries the waiting queue on its own (OPE-1781)", () => {
  it("shows the waiting count, the last failure, and a Send now button", async () => {
    render(<SnapCapture />);
    expect(await screen.findByText("1 waiting to send")).toBeTruthy();
    expect(await screen.findByText("Last try failed: HTTP 503")).toBeTruthy();
    expect(screen.getByTestId("snap-send-now")).toBeTruthy();
  });

  it("flushes on open, again on the 30 s timer with no new photo, and on Send now", async () => {
    render(<SnapCapture />);
    await screen.findByText("1 waiting to send");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    const onOpen = flushes();
    expect(onOpen).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(flushes()).toBeGreaterThan(onOpen);

    const beforeTap = flushes();
    await act(async () => {
      fireEvent.click(screen.getByTestId("snap-send-now"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(flushes()).toBeGreaterThan(beforeTap);
  });

  it("flushes when the app comes back to the foreground", async () => {
    render(<SnapCapture />);
    await screen.findByText("1 waiting to send");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    const before = flushes();
    await act(async () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(flushes()).toBeGreaterThan(before);
  });
});
