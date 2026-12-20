export const dynamic = "force-dynamic";
import { getSitemapTypeLastMod } from "@/lib/sitemap-lastmod";
import { eq } from "drizzle-orm";
import { getCloudflareDb } from "@/lib/cloudflare";
import { blogPosts } from "@/lib/db/schema";
import {
  SITEMAP_BASE_URL,
  safeLastMod,
  conditionalXmlResponse,
  serializeUrlset,
  sitemapXmlHeaders,
  type SitemapUrl,
} from "@/lib/sitemap-xml";
import { isBlogTagIndexable, postTagSlugs } from "@/lib/blog-tag-index";

async function buildBlogUrls(): Promise<SitemapUrl[]> {
  const db = getCloudflareDb();
  const posts = await db
    .select({
      slug: blogPosts.slug,
      updatedAt: blogPosts.updatedAt,
      tags: blogPosts.tags,
    })
    .from(blogPosts)
    .where(eq(blogPosts.status, "PUBLISHED"));

  const postPages: SitemapUrl[] = posts.map((post) => ({
    url: `${SITEMAP_BASE_URL}/blog/${post.slug}`,
    lastModified: safeLastMod(post.updatedAt),
    changeFrequency: "weekly",
    priority: 0.6,
  }));

  // One URL per tag page that search engines may index, dated by its newest
  // post. Tags below the floor are `noindex` on the page, so they stay out here.
  const tagPagesBySlug = new Map<string, { count: number; lastMod: Date }>();
  for (const post of posts) {
    const postMod = safeLastMod(post.updatedAt);
    for (const slug of postTagSlugs(post.tags)) {
      const seen = tagPagesBySlug.get(slug);
      tagPagesBySlug.set(slug, {
        count: (seen?.count ?? 0) + 1,
        lastMod: seen && seen.lastMod >= postMod ? seen.lastMod : postMod,
      });
    }
  }

  const tagPages: SitemapUrl[] = Array.from(tagPagesBySlug.entries())
    .filter(([, { count }]) => isBlogTagIndexable(count))
    .map(([slug, { lastMod }]) => ({
      url: `${SITEMAP_BASE_URL}/blog/tag/${slug}`,
      lastModified: lastMod,
      changeFrequency: "weekly",
      priority: 0.4,
    }));

  return [...postPages, ...tagPages];
}

export async function GET(request: Request): Promise<Response> {
  try {
    // OPE-333 — emit ETag + Last-Modified and honour a conditional GET, so an
    // unchanged sitemap costs a crawler a 304 instead of a full re-download.
    return await conditionalXmlResponse({
      request,
      body: serializeUrlset(await buildBlogUrls()),
      lastModified: await getSitemapTypeLastMod("blog"),
    });
  } catch (error) {
    console.error("sitemap-blog: D1 query failed", error);
    return new Response(serializeUrlset([]), { headers: sitemapXmlHeaders(60) });
  }
}
