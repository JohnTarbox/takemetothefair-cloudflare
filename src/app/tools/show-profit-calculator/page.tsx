import type { Metadata } from "next";
import Link from "next/link";
import { ShowProfitCalculator } from "@/components/tools/ShowProfitCalculator";

// OPE-1913 — free, no sign-in. Static: the ?fee=&event= prefill is read in
// the browser, so every event's link is served from one cached page.
const title = "Show Profit Calculator for Vendors | Meet Me at the Fair";
const description =
  "Is this show worth the booth fee? Enter your fees, travel, cost of goods and expected sales to estimate profit, break-even sales and your pay per hour. Free, no sign-in.";
const url = "https://meetmeatthefair.com/tools/show-profit-calculator";
const ogImage = "https://meetmeatthefair.com/og-default.png";

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: url },
  openGraph: {
    title: "Show Profit Calculator for Vendors",
    description,
    url,
    siteName: "Meet Me at the Fair",
    type: "website",
    images: [{ url: ogImage, width: 1200, height: 630, alt: "Show Profit Calculator" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "Show Profit Calculator for Vendors",
    description,
    images: [ogImage],
  },
};

export default function ShowProfitCalculatorPage() {
  return (
    <div className="mx-auto max-w-2xl px-4 py-10">
      <header className="mb-8">
        <h1 className="font-display text-heading-lg text-navy">Is this show worth it?</h1>
        <p className="mt-2 text-stone-600">
          Before you pay a booth fee, add up what the day will really cost you. Enter your numbers
          below to estimate your profit, the sales you need to break even, and what you&apos;d earn
          per hour.
        </p>
      </header>

      <ShowProfitCalculator />

      <section className="mt-10 space-y-3 text-sm text-stone-600">
        <h2 className="font-display text-lg text-navy">How we work it out</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong>Total costs</strong> are your show fees, round-trip travel (miles each way × 2 ×
            your cost per mile), lodging, meals and supplies, plus your cost of goods and card fees
            on the sales you expect.
          </li>
          <li>
            <strong>Profit</strong> is expected sales minus total costs, and <strong>margin</strong>{" "}
            is profit as a share of sales.
          </li>
          <li>
            <strong>Break-even sales</strong> is how much you need to sell to cover your fixed costs
            after cost of goods and card fees come out of each sale.
          </li>
          <li>
            <strong>Pay per hour</strong> is profit divided by all the hours the show takes,
            including setup, teardown and travel.
          </li>
        </ul>
        <p>
          Planning how much stock to bring? Try the{" "}
          <Link href="/tools/inventory-calculator" className="text-royal hover:underline">
            inventory calculator
          </Link>
          . Looking for shows?{" "}
          <Link href="/for-vendors" className="text-royal hover:underline">
            Start here
          </Link>
          .
        </p>
      </section>
    </div>
  );
}
