/**
 * OPE-1693 step 2 — when the plain fetch of a promoter's site is refused, the
 * browser fallback is ONE `/snapshot` call (content + links), never `/content`,
 * and the extraction reads the same rendered HTML it always did.
 */
import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./setup-db.js";
import { promoters, promoterEnrichmentCandidates } from "../src/schema.js";
import {
  processPromoterEnrichmentJob,
  type PromoterEnrichmentEnv,
} from "../src/enrichment/promoter-dispatch.js";

const ENV = {
  CLOUDFLARE_ACCOUNT_ID: "acct",
  CLOUDFLARE_BROWSER_RENDERING_TOKEN: "tok",
  MAIN_APP_URL: "https://x",
  INTERNAL_API_KEY: "k",
} as unknown as PromoterEnrichmentEnv;

const RENDERED =
  `<meta name="description" content="Acme Promotions runs the best regional fairs.">` +
  `<script type="application/ld+json">${JSON.stringify({
    "@type": "Organization",
    telephone: "(207) 555-0100",
    email: "hello@acmepromotions.com",
  })}</script>`;

interface Seen {
  url: string;
  formats?: string[];
}

/** The origin refuses plain fetches; only the Cloudflare browser API serves the page. */
function mockWafSite(): { seen: Seen[]; restore: () => void } {
  const orig = globalThis.fetch;
  const seen: Seen[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/browser-rendering/snapshot")) {
      const body = JSON.parse(String(init?.body)) as { formats: string[] };
      seen.push({ url, formats: body.formats });
      return new Response(
        JSON.stringify({
          success: true,
          result: { content: RENDERED, links: [] },
          meta: { finalUrl: "https://www.acmepromotions.com/", status: 200 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json", "X-Browser-Ms-Used": "1500" },
        }
      );
    }
    seen.push({ url });
    if (url.includes("/browser-rendering/")) {
      return new Response("{}", { status: 500 }); // /content must not be reached
    }
    return new Response("Forbidden", { status: 403, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  return { seen, restore: () => (globalThis.fetch = orig) };
}

async function insertPromoter(db: TestDb): Promise<string> {
  const id = `p-${Math.floor(Math.random() * 1e9)}`;
  await db.insert(promoters).values({
    id,
    companyName: "Acme Promotions",
    slug: `slug-${id}`,
    website: "https://acmepromotions.com",
  } as never);
  return id;
}

describe("OPE-1693 step 2 — promoter browser fallback via /snapshot", () => {
  let restore: (() => void) | null = null;
  afterEach(() => restore?.());

  it("a WAF-refused site is read through ONE /snapshot call and its HTML extracted as before", async () => {
    const { db } = createTestDb();
    const id = await insertPromoter(db);
    const mock = mockWafSite();
    restore = mock.restore;

    const summary = await processPromoterEnrichmentJob(db, ENV, {
      promoterId: id,
      jobRunId: "j-snap",
      dryRun: true,
    });

    expect(summary.outcome).toBe("staged");
    const snaps = mock.seen.filter((s) => s.url.includes("/browser-rendering/snapshot"));
    expect(snaps).toHaveLength(1);
    expect(snaps[0].formats).toEqual(["content", "links"]);
    expect(mock.seen.some((s) => s.url.includes("/browser-rendering/content"))).toBe(false);

    const staged = await db
      .select()
      .from(promoterEnrichmentCandidates)
      .where(eq(promoterEnrichmentCandidates.promoterId, id));
    expect(staged.map((s) => s.proposedField).sort()).toEqual([
      "contact_email",
      "contact_phone",
      "description",
    ]);
  });
});
