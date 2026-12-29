"use client";

/**
 * OPE-1913 — free show-profit calculator for vendors. Everything is computed
 * in the browser; nothing is sent or stored. The arithmetic lives in
 * `@/lib/show-profit` so it is unit-tested apart from this component.
 */
import { useId, useMemo, useState, useSyncExternalStore } from "react";
import {
  computeShowProfit,
  parseShowProfitPrefill,
  type Derived,
  type ShowProfitInputs,
} from "@/lib/show-profit";

type FieldKey = keyof ShowProfitInputs;

interface FieldDef {
  key: FieldKey;
  label: string;
  unit: "$" | "%" | "mi" | "hr";
  hint?: string;
  step?: string;
}

const GROUPS: { title: string; fields: FieldDef[] }[] = [
  {
    title: "Show fees",
    fields: [
      { key: "boothFee", label: "Booth fee", unit: "$" },
      {
        key: "otherFees",
        label: "Other show fees",
        unit: "$",
        hint: "Jury, electricity, table rental, permits.",
      },
    ],
  },
  {
    title: "Getting there",
    fields: [
      { key: "oneWayMiles", label: "Miles, one way", unit: "mi", step: "1" },
      {
        key: "costPerMile",
        label: "Your cost per mile",
        unit: "$",
        hint: "Use your own figure, such as fuel plus wear on your vehicle. We count the round trip.",
        step: "0.01",
      },
      { key: "lodging", label: "Lodging", unit: "$" },
      { key: "meals", label: "Meals", unit: "$" },
    ],
  },
  {
    title: "Selling",
    fields: [
      {
        key: "supplies",
        label: "Supplies for this show",
        unit: "$",
        hint: "Bags, receipt paper, display repairs.",
      },
      { key: "expectedSales", label: "Expected sales", unit: "$" },
      {
        key: "costOfGoodsPct",
        label: "Cost of goods",
        unit: "%",
        hint: "What your stock costs you, as a percent of its selling price.",
        step: "1",
      },
      { key: "cardFeePct", label: "Card processing fee", unit: "%", step: "0.1" },
      {
        key: "hours",
        label: "Hours, including setup, teardown and travel",
        unit: "hr",
        step: "0.5",
      },
    ],
  },
];

const EMPTY: Record<FieldKey, string> = {
  boothFee: "",
  otherFees: "",
  oneWayMiles: "",
  costPerMile: "",
  lodging: "",
  meals: "",
  supplies: "",
  expectedSales: "",
  costOfGoodsPct: "",
  cardFeePct: "",
  hours: "",
};

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function money(n: number): string {
  // Avoid "-$0.00" when a tiny negative rounds to zero.
  return usd.format(Math.abs(n) < 0.005 ? 0 : n);
}

function toInputs(values: Record<FieldKey, string>): ShowProfitInputs {
  const out = {} as ShowProfitInputs;
  for (const k of Object.keys(values) as FieldKey[]) out[k] = Number(values[k]);
  return out;
}

function DerivedValue({ d, format }: { d: Derived; format: (n: number) => string }) {
  if (d.ok) return <>{format(d.value)}</>;
  return <span className="text-sm font-normal text-stone-600">{d.reason}</span>;
}

// The query string never changes while the page is open, so there is nothing
// to subscribe to. Server snapshot "" keeps the static HTML prefill-free.
const noSubscribe = () => () => {};
const readSearch = () => window.location.search;
const serverSearch = () => "";

export function ShowProfitCalculator() {
  const idBase = useId();
  // Only fields the visitor has edited. Anything absent falls back to the
  // link's prefill (booth fee) or blank.
  const [edits, setEdits] = useState<Partial<Record<FieldKey, string>>>({});

  // Read ?fee=&feeMax=&event= in the browser rather than through the page's
  // searchParams, so the page itself stays static and cached.
  const search = useSyncExternalStore(noSubscribe, readSearch, serverSearch);
  const link = useMemo(() => parseShowProfitPrefill(new URLSearchParams(search)), [search]);
  const prefill = { eventName: link.eventName, fee: link.boothFee, feeMax: link.boothFeeMax };

  const values: Record<FieldKey, string> = { ...EMPTY };
  if (link.boothFee !== undefined) values.boothFee = String(link.boothFee);
  Object.assign(values, edits);
  const setValues = (key: FieldKey, value: string) => setEdits((e) => ({ ...e, [key]: value }));

  const r = computeShowProfit(toInputs(values));
  const hasSales = Number(values.expectedSales) > 0;
  const profitWord = r.profit < 0 ? "Loss" : "Profit";

  return (
    <div className="space-y-8">
      {(prefill.eventName || prefill.fee !== undefined) && (
        <div className="rounded-lg border border-amber/40 bg-amber-light/60 p-4 text-sm text-stone-900">
          {prefill.eventName && (
            <p>
              Checking: <strong>{prefill.eventName}</strong>
            </p>
          )}
          {prefill.fee !== undefined && (
            <p className="mt-1">
              {prefill.feeMax !== undefined ? (
                <>
                  The listing gives a booth fee of {money(prefill.fee)} to {money(prefill.feeMax)}.
                  We filled in the lowest. Change it if your booth costs more.
                </>
              ) : (
                <>We filled in the booth fee from the listing. Change it if yours differs.</>
              )}
            </p>
          )}
        </div>
      )}

      <form
        className="space-y-8"
        onSubmit={(e) => e.preventDefault()}
        aria-describedby={`${idBase}-privacy`}
      >
        <p id={`${idBase}-privacy`} className="text-sm text-stone-600">
          Results update as you type. Your numbers stay in your browser. Nothing is saved or sent.
        </p>
        {GROUPS.map((g) => (
          <fieldset key={g.title} className="space-y-4">
            <legend className="mb-2 font-display text-lg text-navy">{g.title}</legend>
            {g.fields.map((f) => {
              const id = `${idBase}-${f.key}`;
              const hintId = f.hint ? `${id}-hint` : undefined;
              return (
                <div key={f.key}>
                  <label htmlFor={id} className="block text-sm font-semibold text-stone-900">
                    {f.label}
                    <span className="sr-only">
                      {f.unit === "$"
                        ? ", in dollars"
                        : f.unit === "%"
                          ? ", percent"
                          : f.unit === "mi"
                            ? ", in miles"
                            : ", in hours"}
                    </span>
                  </label>
                  {f.hint && (
                    <p id={hintId} className="text-xs text-stone-600">
                      {f.hint}
                    </p>
                  )}
                  <div className="relative mt-1">
                    {f.unit === "$" && (
                      <span
                        aria-hidden
                        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-stone-600"
                      >
                        $
                      </span>
                    )}
                    <input
                      id={id}
                      name={f.key}
                      type="number"
                      inputMode="decimal"
                      min={0}
                      step={f.step ?? "0.01"}
                      value={values[f.key]}
                      aria-describedby={hintId}
                      onChange={(e) => setValues(f.key, e.target.value.replace(/^-+/, ""))}
                      className={`w-full rounded-lg border border-stone-300 py-3 text-lg focus:border-amber focus:outline-none focus:ring-2 focus:ring-amber ${
                        f.unit === "$" ? "pl-8 pr-4" : "pl-4 pr-12"
                      }`}
                    />
                    {f.unit !== "$" && (
                      <span
                        aria-hidden
                        className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-stone-600"
                      >
                        {f.unit}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </fieldset>
        ))}
      </form>

      <section
        aria-labelledby={`${idBase}-results`}
        className="rounded-xl border border-amber/40 bg-amber-light/60 p-5"
      >
        <h2 id={`${idBase}-results`} className="font-display text-xl text-navy">
          Your estimate
        </h2>
        <p className="mt-1 text-xs text-stone-600">
          An estimate from the numbers you entered, not a promise of what the show will bring in.
        </p>

        <p role="status" className="mt-4 text-base text-stone-900" data-testid="profit-summary">
          {hasSales ? (
            <>
              {profitWord} of <strong>{money(Math.abs(r.profit))}</strong> on{" "}
              {money(Number(values.expectedSales))} of sales.
            </>
          ) : (
            <>Enter your expected sales to see your profit.</>
          )}
        </p>

        <dl className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="rounded-lg bg-card p-4 shadow-sm">
            <dt className="text-xs text-stone-600">Total costs</dt>
            <dd className="text-2xl font-bold text-navy" data-testid="total-costs">
              {money(r.totalCosts)}
            </dd>
            <dd className="mt-1 text-xs text-stone-600">
              {money(r.fixedCosts)} fixed (fees, {money(r.travelCost)} round-trip travel, lodging,
              meals, supplies) + {money(r.variableCosts)} cost of goods and card fees
            </dd>
          </div>
          <div className="rounded-lg bg-card p-4 shadow-sm">
            <dt className="text-xs text-stone-600">{profitWord}</dt>
            <dd
              className={`text-2xl font-bold ${r.profit < 0 ? "text-red-700" : "text-navy"}`}
              data-testid="profit"
            >
              {r.profit < 0 ? `−${money(-r.profit)}` : money(r.profit)}
            </dd>
          </div>
          <div className="rounded-lg bg-card p-4 shadow-sm">
            <dt className="text-xs text-stone-600">Margin</dt>
            <dd className="text-2xl font-bold text-navy" data-testid="margin">
              <DerivedValue d={r.margin} format={(n) => `${(n * 100).toFixed(1)}%`} />
            </dd>
          </div>
          <div className="rounded-lg bg-card p-4 shadow-sm">
            <dt className="text-xs text-stone-600">Sales needed to break even</dt>
            <dd className="text-2xl font-bold text-navy" data-testid="break-even">
              <DerivedValue d={r.breakEvenSales} format={money} />
            </dd>
          </div>
          <div className="rounded-lg bg-card p-4 shadow-sm sm:col-span-2">
            <dt className="text-xs text-stone-600">Your pay per hour</dt>
            <dd className="text-2xl font-bold text-navy" data-testid="pay-per-hour">
              <DerivedValue
                d={r.payPerHour}
                format={(n) => (n < 0 ? `−${money(-n)} an hour` : `${money(n)} an hour`)}
              />
            </dd>
          </div>
        </dl>
      </section>
    </div>
  );
}
