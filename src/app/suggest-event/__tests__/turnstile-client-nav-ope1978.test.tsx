/**
 * OPE-1978 — arriving at /suggest-event by in-app navigation after another
 * page (e.g. /list-your-event) already loaded the Turnstile script. next/script
 * does not call `onLoad` again for a script that has loaded, so a page that
 * renders its widget only from `onLoad` shows no check, and the submit route
 * refuses every submit. Reproduced in Chromium before the fix.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

// The loaded-script case: the Script component never calls onLoad.
vi.mock("next/script", () => ({ default: () => null }));

import SuggestEventPage from "../page";

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "key");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 200 }))
  );
});
afterEach(() => {
  cleanup();
  delete (window as { turnstile?: unknown }).turnstile;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("OPE-1978 — the check renders when the script is already loaded", () => {
  it("renders exactly one widget on mount", () => {
    const render_ = vi.fn((_el: HTMLElement, _opts: { sitekey: string }) => "w1");
    (window as { turnstile?: unknown }).turnstile = {
      render: render_,
      reset: vi.fn(),
      remove: vi.fn(),
      getResponse: vi.fn(),
    };
    render(<SuggestEventPage />);
    expect(render_).toHaveBeenCalledTimes(1);
    expect(render_.mock.calls[0][1]).toMatchObject({ sitekey: "key" });
  });

  it("a render that throws leaves the page on screen", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    (window as { turnstile?: unknown }).turnstile = {
      render: () => {
        throw new Error("bad param");
      },
      reset: vi.fn(),
      remove: vi.fn(),
      getResponse: vi.fn(),
    };
    render(<SuggestEventPage />);
    expect(screen.getByLabelText("Event Page URL")).toBeTruthy();
    err.mockRestore();
  });

  it("does nothing before the script has loaded (onLoad renders it then)", () => {
    expect(() => render(<SuggestEventPage />)).not.toThrow();
  });
});
