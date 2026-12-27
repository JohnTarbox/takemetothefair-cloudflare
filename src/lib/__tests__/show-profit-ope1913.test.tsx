/**
 * OPE-1913 — show-profit calculator. The formulas, the "plain message instead
 * of NaN/Infinity" rule, the link prefill, and the rendered page text.
 */
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import {
  computeShowProfit,
  parseShowProfitPrefill,
  buildShowProfitHref,
  NO_SALES_REASON,
  NO_HOURS_REASON,
  PCT_TOO_HIGH_REASON,
  type ShowProfitInputs,
} from "@/lib/show-profit";
import { ShowProfitCalculator } from "@/components/tools/ShowProfitCalculator";

const WORKED: ShowProfitInputs = {
  boothFee: 150,
  otherFees: 0,
  oneWayMiles: 40,
  costPerMile: 0.5,
  lodging: 0,
  meals: 15,
  supplies: 20,
  expectedSales: 800,
  costOfGoodsPct: 30,
  cardFeePct: 3,
  hours: 10,
};

const ZERO: ShowProfitInputs = {
  boothFee: 0,
  otherFees: 0,
  oneWayMiles: 0,
  costPerMile: 0,
  lodging: 0,
  meals: 0,
  supplies: 0,
  expectedSales: 0,
  costOfGoodsPct: 0,
  cardFeePct: 0,
  hours: 0,
};

describe("computeShowProfit — the ticket's worked example", () => {
  const r = computeShowProfit(WORKED);

  it("total costs $489 (travel counts the round trip: 2 × 40 × $0.50 = $40)", () => {
    expect(r.travelCost).toBe(40);
    expect(r.fixedCosts).toBe(225);
    expect(r.variableCosts).toBeCloseTo(264, 10);
    expect(r.totalCosts).toBeCloseTo(489, 10);
  });

  it("profit $311, margin 38.9%", () => {
    expect(r.profit).toBeCloseTo(311, 10);
    expect(r.margin.ok && r.margin.value).toBeCloseTo(0.38875, 10);
    expect(r.margin.ok && (r.margin.value * 100).toFixed(1)).toBe("38.9");
  });

  it("break-even $335.82 = fixed $225 ÷ (1 − 0.30 − 0.03)", () => {
    expect(r.breakEvenSales.ok && r.breakEvenSales.value.toFixed(2)).toBe("335.82");
  });

  it("pay $31.10 an hour", () => {
    expect(r.payPerHour.ok && r.payPerHour.value.toFixed(2)).toBe("31.10");
  });

  it("each input moves the total it should (guards a dropped term)", () => {
    const base = computeShowProfit(WORKED).totalCosts;
    const bump = (k: keyof ShowProfitInputs, by: number) =>
      computeShowProfit({ ...WORKED, [k]: WORKED[k] + by }).totalCosts - base;
    expect(bump("boothFee", 10)).toBeCloseTo(10);
    expect(bump("otherFees", 10)).toBeCloseTo(10);
    expect(bump("oneWayMiles", 10)).toBeCloseTo(10); // 2 × 10 × 0.5
    expect(bump("lodging", 10)).toBeCloseTo(10);
    expect(bump("meals", 10)).toBeCloseTo(10);
    expect(bump("supplies", 10)).toBeCloseTo(10);
    expect(bump("costOfGoodsPct", 10)).toBeCloseTo(80); // 10% of 800
    expect(bump("cardFeePct", 1)).toBeCloseTo(8);
    expect(bump("hours", 5)).toBe(0);
  });
});

describe("computeShowProfit — undefined outputs are messages, never NaN/Infinity", () => {
  it("zero sales → margin message; profit is minus the fixed costs", () => {
    const r = computeShowProfit({ ...WORKED, expectedSales: 0 });
    expect(r.margin).toEqual({ ok: false, reason: NO_SALES_REASON });
    expect(r.profit).toBe(-225);
    expect(r.payPerHour.ok && r.payPerHour.value).toBe(-22.5);
  });

  it("zero hours → pay message", () => {
    expect(computeShowProfit({ ...WORKED, hours: 0 }).payPerHour).toEqual({
      ok: false,
      reason: NO_HOURS_REASON,
    });
  });

  it.each([
    { cogs: 97, card: 3 },
    { cogs: 100, card: 0 },
    { cogs: 90, card: 15 },
  ])("cost of goods $cogs + card $card percent (≥ 100) → break-even message", ({ cogs, card }) => {
    const r = computeShowProfit({ ...WORKED, costOfGoodsPct: cogs, cardFeePct: card });
    expect(r.breakEvenSales).toEqual({ ok: false, reason: PCT_TOO_HIGH_REASON });
  });

  it("just under 100% still computes", () => {
    const r = computeShowProfit({ ...WORKED, costOfGoodsPct: 96, cardFeePct: 3 });
    expect(r.breakEvenSales.ok && r.breakEvenSales.value).toBeCloseTo(22500);
  });

  it("all blank → every number finite, every ratio a message", () => {
    const r = computeShowProfit(ZERO);
    for (const v of [r.fixedCosts, r.variableCosts, r.totalCosts, r.profit, r.travelCost]) {
      expect(Number.isFinite(v)).toBe(true);
    }
    expect(r.margin.ok).toBe(false);
    expect(r.payPerHour.ok).toBe(false);
    // With no percentages, break-even is just the fixed costs: $0.
    expect(r.breakEvenSales).toEqual({ ok: true, value: 0 });
  });

  it("NaN and negative inputs count as 0", () => {
    const r = computeShowProfit({ ...WORKED, boothFee: NaN, otherFees: -50, hours: -3 });
    expect(r.fixedCosts).toBe(75);
    expect(r.payPerHour.ok).toBe(false);
  });
});

describe("parseShowProfitPrefill", () => {
  const p = (q: string) => parseShowProfitPrefill(new URLSearchParams(q));

  it("reads fee, range and event name", () => {
    expect(p("fee=150&feeMax=200&event=Fryeburg%20Fair")).toEqual({
      boothFee: 150,
      boothFeeMax: 200,
      eventName: "Fryeburg Fair",
    });
  });

  it("drops bad values instead of guessing", () => {
    expect(p("fee=abc&event=")).toEqual({});
    expect(p("fee=-5")).toEqual({});
    expect(p("fee=1e9")).toEqual({});
    expect(p("feeMax=200")).toEqual({}); // a max without a fee is not a fee
    expect(p("fee=200&feeMax=100")).toEqual({ boothFee: 200 });
    expect(p("fee=0")).toEqual({ boothFee: 0 });
  });

  it("caps and tidies the event name", () => {
    const long = "A".repeat(500);
    expect(p(`event=${long}`).eventName).toHaveLength(120);
    expect(p("event=%20%20Big%0A%20Fair%20").eventName).toBe("Big Fair");
  });
});

describe("buildShowProfitHref", () => {
  it("no published fee → no link", () => {
    expect(buildShowProfitHref("X", null, null)).toBeNull();
    expect(buildShowProfitHref("X", undefined, undefined)).toBeNull();
  });

  it("converts cents to dollars and round-trips through the parser", () => {
    const href = buildShowProfitHref("Common Ground & Co", 15000, 22550)!;
    expect(href.startsWith("/tools/show-profit-calculator?")).toBe(true);
    const back = parseShowProfitPrefill(new URLSearchParams(href.split("?")[1]));
    expect(back).toEqual({ boothFee: 150, boothFeeMax: 225.5, eventName: "Common Ground & Co" });
  });

  it("only a max published → it becomes the fee, no range", () => {
    const href = buildShowProfitHref("X", null, 5000)!;
    expect(new URLSearchParams(href.split("?")[1]).get("feeMax")).toBeNull();
    expect(new URLSearchParams(href.split("?")[1]).get("fee")).toBe("50");
  });
});

describe("<ShowProfitCalculator /> rendered text", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  const type = (label: RegExp, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it("blank form shows messages and no NaN/Infinity", () => {
    const { container } = render(<ShowProfitCalculator />);
    expect(container.textContent).not.toMatch(/NaN|Infinity/);
    expect(screen.getByTestId("margin").textContent).toBe(NO_SALES_REASON);
    expect(screen.getByTestId("pay-per-hour").textContent).toBe(NO_HOURS_REASON);
  });

  it("the worked example renders the ticket's figures", () => {
    render(<ShowProfitCalculator />);
    type(/^Booth fee/, "150");
    type(/^Miles, one way/, "40");
    type(/^Your cost per mile/, "0.50");
    type(/^Meals/, "15");
    type(/^Supplies/, "20");
    type(/^Expected sales/, "800");
    type(/^Cost of goods/, "30");
    type(/^Card processing/, "3");
    type(/^Hours/, "10");
    expect(screen.getByTestId("total-costs").textContent).toBe("$489.00");
    expect(screen.getByTestId("profit").textContent).toBe("$311.00");
    expect(screen.getByTestId("margin").textContent).toBe("38.9%");
    expect(screen.getByTestId("break-even").textContent).toBe("$335.82");
    expect(screen.getByTestId("pay-per-hour").textContent).toBe("$31.10 an hour");
    expect(screen.getByRole("status").textContent).toMatch(/Profit of \$311\.00 on \$800\.00/);
  });

  it("percentages ≥ 100% show the plain message", () => {
    const { container } = render(<ShowProfitCalculator />);
    type(/^Booth fee/, "100");
    type(/^Cost of goods/, "98");
    type(/^Card processing/, "3");
    expect(screen.getByTestId("break-even").textContent).toBe(PCT_TOO_HIGH_REASON);
    expect(container.textContent).not.toMatch(/NaN|Infinity/);
  });

  it("a loss reads as a loss", () => {
    render(<ShowProfitCalculator />);
    type(/^Booth fee/, "500");
    type(/^Expected sales/, "100");
    type(/^Hours/, "4");
    expect(screen.getByTestId("profit").textContent).toBe("−$400.00");
    expect(screen.getByTestId("pay-per-hour").textContent).toBe("−$100.00 an hour");
    expect(screen.getByRole("status").textContent).toMatch(/^Loss of \$400\.00/);
  });

  it("a typed minus sign is dropped, so the box never shows a value the maths ignores", () => {
    render(<ShowProfitCalculator />);
    type(/^Booth fee/, "-50");
    expect((screen.getByLabelText(/^Booth fee/) as HTMLInputElement).value).toBe("50");
    expect(screen.getByTestId("total-costs").textContent).toBe("$50.00");
  });

  it("every input has an accessible name", () => {
    render(<ShowProfitCalculator />);
    const inputs = screen.getAllByRole("spinbutton");
    expect(inputs).toHaveLength(11);
    for (const el of inputs) expect(el.getAttribute("id")).toBeTruthy();
    for (const el of inputs) {
      const id = el.getAttribute("id")!;
      expect(document.querySelector(`label[for="${CSS.escape(id)}"]`)).not.toBeNull();
    }
  });

  it("prefills the booth fee and event from the link", () => {
    window.history.replaceState(null, "", "/?fee=150&feeMax=200&event=Blue%20Hill%20Fair");
    render(<ShowProfitCalculator />);
    expect((screen.getByLabelText(/^Booth fee/) as HTMLInputElement).value).toBe("150");
    expect(screen.getByText("Blue Hill Fair")).toBeTruthy();
    expect(screen.getByText(/\$150\.00 to \$200\.00/)).toBeTruthy();
  });
});
