/** OPE-1988 (INJ2) — a citation source URL renders through safeHref. */
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { Sources, type Footnotes } from "../venue-history";

function fn(sourceUrl: string): Footnotes {
  return {
    cite: () => null,
    list: [{ id: "c1", sourceUrl } as unknown as Footnotes["list"][number]],
  };
}

describe("venue history Sources (OPE-1988)", () => {
  it("renders no href for a javascript: source", () => {
    const { container } = render(<Sources fn={fn("javascript:alert(1)//")} />);
    expect(container.querySelector("a")?.getAttribute("href")).toBeNull();
  });

  it("keeps an http(s) source link (positive landmark)", () => {
    const { container } = render(<Sources fn={fn("https://town.test/history")} />);
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://town.test/history");
  });
});
