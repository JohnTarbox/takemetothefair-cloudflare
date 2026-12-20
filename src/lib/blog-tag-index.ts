/**
 * Which /blog/tag/<tag> pages belong in search results.
 *
 * A tag page with one or two posts repeats those posts' cards and adds nothing
 * of its own. In December 2026, 336 of our 473 tag pages listed a single post.
 * Google's spam policies call many pages like that "scaled content". Such pages
 * stay open to visitors but carry `noindex, follow` and are left out of the
 * sitemap. The page and the sitemap both use this file so they cannot disagree.
 */
export const MIN_POSTS_FOR_INDEXED_TAG = 3;

export function blogTagSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function isBlogTagIndexable(postCount: number): boolean {
  return postCount >= MIN_POSTS_FOR_INDEXED_TAG;
}

/** The distinct tag slugs on one post, so a repeated tag counts the post once. */
export function postTagSlugs(tagsJson: string | null): string[] {
  let tags: unknown;
  try {
    tags = JSON.parse(tagsJson || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(tags)) return [];
  const slugs = tags.filter((t): t is string => typeof t === "string").map(blogTagSlug);
  return [...new Set(slugs.filter(Boolean))];
}
