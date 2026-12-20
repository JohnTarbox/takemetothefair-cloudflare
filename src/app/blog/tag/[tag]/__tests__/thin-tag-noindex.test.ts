/**
 * A tag page with fewer than three posts is `noindex, follow` and is missing
 * from the blog sitemap. Both are read through the real page and the real
 * route over the same rows, so one cannot change without the other.
 */
import { describe, it, expect, vi } from "vitest";

const post = (slug: string, tags: string | null) => ({
  id: slug,
  slug,
  title: slug,
  tags,
  updatedAt: new Date("2026-12-01T00:00:00Z"),
});
const rows = [
  post("a", JSON.stringify(["Maine", "Craft Fairs", "Houlton"])),
  post("b", JSON.stringify(["maine", "craft fairs"])),
  // Three spellings of one tag page: this post must count once, not three times.
  post("c", JSON.stringify(["Maine", "Machias", "machias!", "MACHIAS"])),
  post("d", "not json"),
  post("e", null),
];

vi.mock("@/lib/cloudflare", () => ({
  getCloudflareDb: () => {
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "from", "leftJoin", "where", "orderBy"]) chain[m] = () => chain;
    chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve);
    return chain;
  },
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(async () => {}) }));
vi.mock("@/lib/sitemap-lastmod", () => ({
  getSitemapTypeLastMod: async () => new Date("2026-12-01T00:00:00Z"),
}));

const { generateMetadata } = await import("../page");
const { GET } = await import("@/app/sitemap-blog.xml/route");

async function robotsFor(tag: string) {
  return (await generateMetadata({ params: Promise.resolve({ tag }) })).robots;
}

describe("thin blog tag pages stay out of search", () => {
  it("hides one- and two-post tags, and leaves a three-post tag alone", async () => {
    expect(await robotsFor("houlton")).toEqual({ index: false, follow: true });
    expect(await robotsFor("craft-fairs")).toEqual({ index: false, follow: true });
    expect(await robotsFor("maine")).toBeUndefined();
  });

  it("lists exactly the indexable tags in the sitemap, and every post", async () => {
    const res = await GET(new Request("https://meetmeatthefair.com/sitemap-blog.xml"));
    const paths = [...(await res.text()).matchAll(/<loc>https:\/\/[^/]+([^<]+)/g)].map((m) => m[1]);
    expect(paths.filter((p) => p.startsWith("/blog/tag/"))).toEqual(["/blog/tag/maine"]);
    expect(paths.filter((p) => !p.startsWith("/blog/tag/"))).toHaveLength(rows.length);
  });

  it("counts a post once when its tags spell the same page twice", async () => {
    expect(await robotsFor("machias")).toEqual({ index: false, follow: true });
  });
});
