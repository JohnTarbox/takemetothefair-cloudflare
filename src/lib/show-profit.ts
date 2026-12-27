/**
 * OPE-1913 — the show-profit calculator's arithmetic, kept pure so the
 * formulas are unit-tested apart from the page.
 *
 * Every money value is in DOLLARS; percentages are whole numbers (30 = 30%).
 * Each output that can be undefined for some inputs (margin with no sales,
 * pay with no hours, break-even when the percentages eat every dollar) comes
 * back as a `{ ok: false, reason }` result instead of NaN or Infinity, so the
 * page always has a plain sentence to show.
 */

export interface ShowProfitInputs {
  boothFee: number;
  otherFees: number;
  oneWayMiles: number;
  costPerMile: number;
  lodging: number;
  meals: number;
  supplies: number;
  expectedSales: number;
  /** Cost of goods as a percent of sales, e.g. 30. */
  costOfGoodsPct: number;
  /** Card processing as a percent of sales, e.g. 3. */
  cardFeePct: number;
  /** Hours worked, including setup, teardown and travel. */
  hours: number;
}

export type Derived = { ok: true; value: number } | { ok: false; reason: string };

export interface ShowProfitResult {
  /** Costs that don't depend on sales: fees, round-trip travel, lodging, meals, supplies. */
  fixedCosts: number;
  travelCost: number;
  /** Cost of goods + card fees at the expected sales figure. */
  variableCosts: number;
  totalCosts: number;
  profit: number;
  /** Profit ÷ sales, as a fraction (0.389 = 38.9%). */
  margin: Derived;
  breakEvenSales: Derived;
  payPerHour: Derived;
}

export const NO_SALES_REASON = "Enter your expected sales to see a margin.";
export const NO_HOURS_REASON = "Enter your hours to see your pay per hour.";
export const PCT_TOO_HIGH_REASON =
  "Cost of goods plus card fees take every dollar of sales, so no amount of sales breaks even.";

/** Blank, negative, or non-numeric input counts as 0. */
export function cleanNumber(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function computeShowProfit(raw: ShowProfitInputs): ShowProfitResult {
  const i = Object.fromEntries(
    Object.entries(raw).map(([k, v]) => [k, cleanNumber(v as number)])
  ) as unknown as ShowProfitInputs;

  const travelCost = 2 * i.oneWayMiles * i.costPerMile;
  const fixedCosts = i.boothFee + i.otherFees + travelCost + i.lodging + i.meals + i.supplies;
  const variableRate = (i.costOfGoodsPct + i.cardFeePct) / 100;
  const variableCosts = i.expectedSales * variableRate;
  const totalCosts = fixedCosts + variableCosts;
  const profit = i.expectedSales - totalCosts;

  const margin: Derived =
    i.expectedSales > 0
      ? { ok: true, value: profit / i.expectedSales }
      : { ok: false, reason: NO_SALES_REASON };

  const breakEvenSales: Derived =
    variableRate < 1
      ? { ok: true, value: fixedCosts / (1 - variableRate) }
      : { ok: false, reason: PCT_TOO_HIGH_REASON };

  const payPerHour: Derived =
    i.hours > 0 ? { ok: true, value: profit / i.hours } : { ok: false, reason: NO_HOURS_REASON };

  return {
    fixedCosts,
    travelCost,
    variableCosts,
    totalCosts,
    profit,
    margin,
    breakEvenSales,
    payPerHour,
  };
}

/** Largest booth fee a link may pre-fill; anything bigger is ignored as bad input. */
export const MAX_PREFILL_FEE = 100_000;
export const MAX_PREFILL_EVENT_NAME = 120;

export interface ShowProfitPrefill {
  boothFee?: number;
  /** Upper end when the listing publishes a fee range. */
  boothFeeMax?: number;
  eventName?: string;
}

/**
 * Read `?fee=`, `?feeMax=` and `?event=` from a calculator link (OPE-1913
 * scope 4). Values that are missing, non-numeric, negative, or absurdly large
 * are dropped rather than guessed at.
 */
export function parseShowProfitPrefill(params: URLSearchParams): ShowProfitPrefill {
  const out: ShowProfitPrefill = {};
  const money = (key: string): number | undefined => {
    const s = params.get(key);
    if (s == null || s.trim() === "") return undefined;
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 && n <= MAX_PREFILL_FEE ? n : undefined;
  };
  const fee = money("fee");
  if (fee !== undefined) out.boothFee = fee;
  const feeMax = money("feeMax");
  if (fee !== undefined && feeMax !== undefined && feeMax > fee) out.boothFeeMax = feeMax;
  const event = params.get("event")?.replace(/\s+/g, " ").trim();
  if (event) out.eventName = event.slice(0, MAX_PREFILL_EVENT_NAME);
  return out;
}

/**
 * Build the calculator link an event page offers. Fees are stored in cents;
 * the link carries dollars. Returns null when the listing publishes no fee,
 * so a page never offers "Is this show worth it?" with nothing to fill in.
 */
export function buildShowProfitHref(
  eventName: string,
  feeMinCents: number | null | undefined,
  feeMaxCents: number | null | undefined
): string | null {
  const min = feeMinCents ?? feeMaxCents;
  if (min == null || min < 0) return null;
  const params = new URLSearchParams();
  params.set("fee", String(min / 100));
  if (feeMaxCents != null && feeMaxCents > min) params.set("feeMax", String(feeMaxCents / 100));
  params.set("event", eventName);
  return `/tools/show-profit-calculator?${params.toString()}`;
}
