import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { containsCI } from "@takemetothefair/db-schema";
import { z } from "zod";
import { mainAppFetchUrl, mainAppFetch, type MainAppEnv } from "../main-app-fetch.js";
import { eq, and, desc } from "drizzle-orm";
import { blogPosts, users } from "../schema.js";
import {
  parseJsonArray,
  formatDate,
  jsonContent,
  sanitizeProse,
  unsafeSlug,
  decodeHtmlEntities,
} from "../helpers.js";
import { blogFaqSource, detectFaqIncoherence, internalKeyToSend } from "@takemetothefair/utils";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";

interface Env {
  MAIN_APP_URL: string;
  INTERNAL_API_KEY: string;
  /** OPE-1684 — the service binding mainAppFetch prefers (OPE-258). */
  MAIN_APP?: MainAppEnv["MAIN_APP"];
}

const BLOG_STATUS_ENUM = ["DRAFT", "PUBLISHED"] as const;

// FAQ pairs attached to a blog post. When >= FAQ_MIN_ITEMS pairs are
// provided, they override the markdown-extracted `## Q: ...` headings on
// the public detail page. Decode at boundary so dedup/JSON-LD see literals.
const blogFaqInputSchema = z.array(
  z.object({
    question: z.string().min(1).max(500).transform(decodeHtmlEntities),
    answer: z.string().min(1).max(5000).transform(decodeHtmlEntities),
  })
);

export function registerBlogTools(server: McpServer, db: Db, auth: AuthContext, env?: Env) {
  if (auth.role !== "ADMIN") return;

  // ── create_blog_post ─────────────────────────────────────────────
  server.tool(
    "create_blog_post",
    "Create a new blog post. Body should be Markdown. Posts default to DRAFT status unless explicitly published.",
    {
      title: z.string().min(1).max(200).transform(sanitizeProse).describe("Post title"),
      body: z.string().min(1).transform(sanitizeProse).describe("Post body in Markdown format"),
      excerpt: z
        .string()
        .max(500)
        .transform(sanitizeProse)
        .optional()
        .describe("Short excerpt/summary"),
      tags: z.array(z.string()).optional().describe("Array of tag strings"),
      categories: z.array(z.string()).optional().describe("Array of category strings"),
      faqs: blogFaqInputSchema
        .optional()
        .describe(
          "Array of {question, answer} pairs. When >= 3 pairs are set, overrides the markdown `## Q: ...` extraction for FAQPage JSON-LD. Use for non-pillar posts that should still emit FAQ schema, or to clean up rough pillar Q&A authoring."
        ),
      featured_image_url: z.string().url().optional().describe("URL of the featured image"),
      // F1 (drizzle/0119, 2026-06-08) — focal point for the featured image.
      // Drives the gravity arg the BlogPostCard srcset uses so the editor's
      // "place the dot" gesture survives card crops at every responsive
      // width. Defaults to 0.5/0.5 (center) when omitted.
      image_focal_x: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Featured image focal X (0.0–1.0). Default 0.5 (center)."),
      image_focal_y: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Featured image focal Y (0.0–1.0). Default 0.5 (center)."),
      status: z.enum(BLOG_STATUS_ENUM).optional().describe("DRAFT (default) or PUBLISHED"),
      publish_date: z
        .string()
        .optional()
        .describe("ISO 8601 publish date (auto-set when publishing if omitted)"),
      meta_title: z.string().max(70).optional().describe("SEO meta title (max 70 chars)"),
      meta_description: z
        .string()
        .max(160)
        .optional()
        .describe("SEO meta description (max 160 chars)"),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [
            {
              type: "text",
              text: "Blog post creation requires MAIN_APP_URL and INTERNAL_API_KEY to be configured.",
            },
          ],
          isError: true,
        };
      }

      try {
        const response = await mainAppFetchUrl(env, `${env.MAIN_APP_URL}/api/blog-posts`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
          },
          body: JSON.stringify({
            title: params.title,
            body: params.body,
            excerpt: params.excerpt,
            authorId: auth.userId,
            tags: params.tags || [],
            categories: params.categories || [],
            faqs: params.faqs ?? [],
            featuredImageUrl: params.featured_image_url,
            // F1: forward focal-point args; omitted → backend default (0.5).
            ...(params.image_focal_x !== undefined && { imageFocalX: params.image_focal_x }),
            ...(params.image_focal_y !== undefined && { imageFocalY: params.image_focal_y }),
            status: params.status || "DRAFT",
            publishDate: params.publish_date,
            metaTitle: params.meta_title,
            metaDescription: params.meta_description,
          }),
        });

        if (!response.ok) {
          const errorData = (await response.json().catch(() => ({}))) as Record<string, string>;
          return {
            content: [
              {
                type: "text",
                text: `Failed to create blog post (${response.status}): ${errorData.error || response.statusText}`,
              },
            ],
            isError: true,
          };
        }

        const result = await response.json();
        return { content: [jsonContent(result)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Create blog post failed: ${error instanceof Error ? error.message : "Unknown error"}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── get_blog_post ────────────────────────────────────────────────
  server.tool(
    "get_blog_post",
    "Retrieve a single blog post by its slug. Returns full post including Markdown body, tags, categories, author info, and a computed `faq_source` ('column' | 'markdown' | 'none') indicating which source is currently driving the post's FAQPage JSON-LD emission on the public detail page, plus `faq_coherence` ({incoherent, conflicts[]}) flagging a body-vs-column contradiction: route miles, attendance, admission price, free-vs-paid admission, or a column claiming ALL events share a venue the body places elsewhere (OPE-280, OPE-1015). A clean result means none of those typed checks fired, not that the post was verified.",
    {
      slug: z.string().min(1).describe("The URL slug of the blog post"),
    },
    async (params) => {
      const [post] = await db
        .select({
          id: blogPosts.id,
          title: blogPosts.title,
          slug: blogPosts.slug,
          body: blogPosts.body,
          excerpt: blogPosts.excerpt,
          authorId: blogPosts.authorId,
          authorName: users.name,
          tags: blogPosts.tags,
          categories: blogPosts.categories,
          faqs: blogPosts.faqs,
          featuredImageUrl: blogPosts.featuredImageUrl,
          // E.1 (Dev-Email-2026-06-09 §E, 2026-06-09) — surface focal-
          // point columns through the read side. Write side (create +
          // update tools) already forwards image_focal_x/y per PR #396;
          // PR #413 wired persistence. Without this, MCP-side editors
          // couldn't read back what they wrote — silent drift hazard.
          imageFocalX: blogPosts.imageFocalX,
          imageFocalY: blogPosts.imageFocalY,
          status: blogPosts.status,
          publishDate: blogPosts.publishDate,
          metaTitle: blogPosts.metaTitle,
          metaDescription: blogPosts.metaDescription,
          createdAt: blogPosts.createdAt,
          updatedAt: blogPosts.updatedAt,
        })
        .from(blogPosts)
        .leftJoin(users, eq(blogPosts.authorId, users.id))
        .where(eq(blogPosts.slug, unsafeSlug(params.slug)))
        .limit(1);

      if (!post) {
        return {
          content: [{ type: "text", text: `No blog post found with slug "${params.slug}"` }],
          isError: true,
        };
      }

      return {
        content: [
          jsonContent({
            ...post,
            tags: parseJsonArray(post.tags),
            categories: parseJsonArray(post.categories),
            faqs: parseJsonArray(post.faqs),
            faq_source: blogFaqSource(post.faqs, post.body),
            faq_coherence: detectFaqIncoherence(post.faqs, post.body),
            publishDate: formatDate(post.publishDate),
            createdAt: formatDate(post.createdAt),
            updatedAt: formatDate(post.updatedAt),
          }),
        ],
      };
    }
  );

  // ── list_blog_posts ──────────────────────────────────────────────
  server.tool(
    "list_blog_posts",
    "List blog posts with optional filters for status and tag. Returns posts ordered by publish date (newest first). Admin sees all posts including drafts. Each row includes a computed `faq_source` ('column' | 'markdown' | 'none') so FAQPage emission drift after an edit is visible at a glance, plus `faq_coherence` ({incoherent, conflicts[]}) flagging posts whose body and `faqs` column assert conflicting typed claims (route miles, attendance counts, admission prices, free-vs-paid admission, an all-events venue) — the column emits as JSON-LD while the stale body is what readers see (OPE-280).",
    {
      status: z.enum(BLOG_STATUS_ENUM).optional().describe("Filter by status: DRAFT or PUBLISHED"),
      tag: z.string().optional().describe("Filter by tag name"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Number of posts to return (default 20, max 100)"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Number of results to skip for pagination (default 0)"),
    },
    async (params) => {
      const limit = params.limit || 20;
      const conditions = [];

      if (params.status) {
        conditions.push(eq(blogPosts.status, params.status));
      }

      if (params.tag) {
        // Same family as the two app-side tag filters — see OPE-1030. The MCP
        // Worker is a separate artifact, so a fix in `src/` does not reach it
        // (that is precisely what OPE-630 found); containsCI lives in the
        // shared package for this reason.
        const safeTag = params.tag.replace(/["\\]/g, "");
        conditions.push(containsCI(blogPosts.tags, `"${safeTag}"`));
      }

      const where = conditions.length > 0 ? and(...conditions) : undefined;

      const posts = await db
        .select({
          id: blogPosts.id,
          title: blogPosts.title,
          slug: blogPosts.slug,
          excerpt: blogPosts.excerpt,
          body: blogPosts.body,
          faqs: blogPosts.faqs,
          authorName: users.name,
          tags: blogPosts.tags,
          categories: blogPosts.categories,
          status: blogPosts.status,
          publishDate: blogPosts.publishDate,
          createdAt: blogPosts.createdAt,
        })
        .from(blogPosts)
        .leftJoin(users, eq(blogPosts.authorId, users.id))
        .where(where)
        .orderBy(desc(blogPosts.publishDate))
        .limit(limit)
        .offset(params.offset ?? 0);

      const offset = params.offset ?? 0;

      return {
        content: [
          jsonContent({
            count: posts.length,
            offset,
            has_more: posts.length === limit,
            posts: posts.map(({ body, faqs, ...rest }) => ({
              ...rest,
              tags: parseJsonArray(rest.tags),
              categories: parseJsonArray(rest.categories),
              publishDate: formatDate(rest.publishDate),
              createdAt: formatDate(rest.createdAt),
              faq_source: blogFaqSource(faqs, body),
              faq_coherence: detectFaqIncoherence(faqs, body),
            })),
          }),
        ],
      };
    }
  );

  // ── update_blog_post ─────────────────────────────────────────────
  server.tool(
    "update_blog_post",
    "Update an existing blog post by slug. Only provided fields are changed. Body should be Markdown. A PUBLISHED post keeps its slug when the title changes (OPE-1202) — pass new_slug to move its URL deliberately; a DRAFT's slug still follows its title. When the slug does change, the response carries slugChange { old, new, linkingPublishedPosts } — the old URL 301s, but those posts still link it until repointed.",
    {
      slug: z.string().min(1).describe("Current slug of the post to update"),
      title: z
        .string()
        .min(1)
        .max(200)
        .transform(sanitizeProse)
        .optional()
        .describe("New title. Does NOT change a published post's URL — use new_slug for that."),
      new_slug: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe(
          "Move the post to this URL slug (normalized). The old slug 301s via blog_slug_history; the response lists published posts still linking the old one."
        ),
      repoint_links: z
        .boolean()
        .optional()
        .describe(
          "OPE-1684 — with new_slug: after the move, also repoint every other post's internal links from the old slug to the new one (repoint_blog_links, real run). The response carries repointLinks with the per-post result."
        ),
      body: z
        .string()
        .min(1)
        .transform(sanitizeProse)
        .optional()
        .describe("New body in Markdown format"),
      excerpt: z
        .string()
        .max(500)
        .transform(sanitizeProse)
        .optional()
        .describe("New excerpt/summary"),
      tags: z.array(z.string()).optional().describe("New tags array (replaces existing)"),
      categories: z
        .array(z.string())
        .optional()
        .describe("New categories array (replaces existing)"),
      faqs: blogFaqInputSchema
        .optional()
        .describe(
          "Replace the post's faqs array. Pass [] to clear and revert to markdown extraction. Omit to leave unchanged."
        ),
      featured_image_url: z.string().url().optional().describe("New featured image URL"),
      // F1 (drizzle/0119, 2026-06-08) — focal point. See create_blog_post
      // for the contract. Pass to recenter the card crop; omit to leave
      // current values unchanged.
      image_focal_x: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Featured image focal X (0.0–1.0). Default 0.5 (center)."),
      image_focal_y: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Featured image focal Y (0.0–1.0). Default 0.5 (center)."),
      status: z.enum(BLOG_STATUS_ENUM).optional().describe("New status: DRAFT or PUBLISHED"),
      featured: z
        .boolean()
        .optional()
        .describe(
          "Editorial pin for the homepage 'Latest from the Blog' section. true gives the post a strong ranking boost (it usually surfaces in the top 3, but a very timely + popular post can still edge it out). false unpins."
        ),
      publish_date: z.string().optional().describe("New publish date (ISO 8601)"),
      meta_title: z.string().max(70).optional().describe("New SEO meta title"),
      meta_description: z.string().max(160).optional().describe("New SEO meta description"),
      allow_broken_links: z
        .boolean()
        .optional()
        .describe(
          "Override the publish-time broken-link gate (K43). A PUBLISHED save that introduces an internal /events,/vendors,/venues,/blog link that doesn't resolve is rejected unless this is true. Set true only for a deliberate forward-reference (e.g. a cluster guide published before its pillar)."
        ),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [
            {
              type: "text",
              text: "Blog post update requires MAIN_APP_URL and INTERNAL_API_KEY to be configured.",
            },
          ],
          isError: true,
        };
      }

      try {
        // Build update payload with only provided fields
        const payload: Record<string, unknown> = {};
        if (params.title !== undefined) payload.title = params.title;
        if (params.body !== undefined) payload.body = params.body;
        if (params.excerpt !== undefined) payload.excerpt = params.excerpt;
        if (params.tags !== undefined) payload.tags = params.tags;
        if (params.categories !== undefined) payload.categories = params.categories;
        if (params.faqs !== undefined) payload.faqs = params.faqs;
        if (params.featured_image_url !== undefined)
          payload.featuredImageUrl = params.featured_image_url;
        if (params.image_focal_x !== undefined) payload.imageFocalX = params.image_focal_x;
        if (params.image_focal_y !== undefined) payload.imageFocalY = params.image_focal_y;
        if (params.status !== undefined) payload.status = params.status;
        if (params.featured !== undefined) payload.featured = params.featured;
        if (params.publish_date !== undefined) payload.publishDate = params.publish_date;
        if (params.meta_title !== undefined) payload.metaTitle = params.meta_title;
        if (params.meta_description !== undefined)
          payload.metaDescription = params.meta_description;
        if (params.allow_broken_links !== undefined)
          payload.allowBrokenLinks = params.allow_broken_links;
        if (params.new_slug !== undefined) payload.newSlug = params.new_slug;

        const response = await mainAppFetchUrl(
          env,
          `${env.MAIN_APP_URL}/api/blog-posts/${encodeURIComponent(params.slug)}`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
            },
            body: JSON.stringify(payload),
          }
        );

        if (!response.ok) {
          const errorData = (await response.json().catch(() => ({}))) as Record<string, unknown>;
          // K43 — surface the broken-link gate's needs_fix list (with suggested
          // canonical slugs) so the caller can fix the body or re-send with
          // allow_broken_links: true.
          if (response.status === 422 && errorData.error === "broken_content_links") {
            return {
              content: [
                jsonContent({
                  error: "broken_content_links",
                  message: errorData.message,
                  needs_fix: errorData.needs_fix,
                  hint: "Fix the listed links, or re-send with allow_broken_links: true to publish anyway.",
                }),
              ],
              isError: true,
            };
          }
          return {
            content: [
              {
                type: "text",
                text: `Failed to update blog post (${response.status}): ${(errorData.error as string) || response.statusText}`,
              },
            ],
            isError: true,
          };
        }

        const result = (await response.json()) as {
          slugChange?: { old: string; new: string } | null;
        } & Record<string, unknown>;
        if (params.repoint_links && result.slugChange?.old && result.slugChange?.new) {
          result.repointLinks = await callRepointBlogLinks(env, {
            fromSlug: result.slugChange.old,
            toSlug: result.slugChange.new,
            dryRun: false,
          });
        } else if (params.repoint_links) {
          result.repointLinks = {
            skipped: "the slug did not change, so no links needed repointing",
          };
        }
        return { content: [jsonContent(result)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Update blog post failed: ${error instanceof Error ? error.message : "Unknown error"}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── repoint_blog_links (OPE-1684) ────────────────────────────────
  server.tool(
    "repoint_blog_links",
    "OPE-1684 — after a blog post moves to a new slug, rewrite the internal links to its OLD slug in every other post to the new one, server-side (no body resend). Matches /blog/<from_slug> links — relative or absolute, with any ?query or #fragment kept — boundary-safely (/blog/x never touches /blog/x-2026). Changes only the link target: anchor text and every other byte stay; each post's status, title, tags, categories and faqs are untouched, and updated_at moves as on any edit. Refreshes content_links for the touched posts. Refuses when to_slug is not a blog post's current slug (would create broken links) or when from_slug is still a live post's slug. dry_run (DEFAULT true) writes nothing and returns, per post, the replacement count, a before/after snippet and the length change; run again with dry_run: false to apply.",
    {
      from_slug: z.string().min(1).max(200).describe("The OLD slug the links still point at"),
      to_slug: z.string().min(1).max(200).describe("The post's CURRENT slug"),
      dry_run: z.boolean().default(true).describe("Default true: report only, write nothing"),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [
            {
              type: "text",
              text: "repoint_blog_links requires MAIN_APP_URL and INTERNAL_API_KEY to be configured.",
            },
          ],
          isError: true,
        };
      }
      const r = await callRepointBlogLinks(env, {
        fromSlug: params.from_slug,
        toSlug: params.to_slug,
        dryRun: params.dry_run,
      });
      return { content: [jsonContent(r)], isError: r.ok === false };
    }
  );

  // ── update_blog_post_status ──────────────────────────────────────
  server.tool(
    "update_blog_post_status",
    "Publish or unpublish a blog post. Convenience wrapper that toggles the status field. When publishing, the publish date is auto-set if not already set.",
    {
      slug: z.string().min(1).describe("Slug of the blog post"),
      status: z.enum(BLOG_STATUS_ENUM).describe("New status: DRAFT or PUBLISHED"),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [
            {
              type: "text",
              text: "Blog post status update requires MAIN_APP_URL and INTERNAL_API_KEY to be configured.",
            },
          ],
          isError: true,
        };
      }

      try {
        const response = await mainAppFetchUrl(
          env,
          `${env.MAIN_APP_URL}/api/blog-posts/${encodeURIComponent(params.slug)}`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
            },
            body: JSON.stringify({ status: params.status }),
          }
        );

        if (!response.ok) {
          const errorData = (await response.json().catch(() => ({}))) as Record<string, string>;
          return {
            content: [
              {
                type: "text",
                text: `Failed to update status (${response.status}): ${errorData.error || response.statusText}`,
              },
            ],
            isError: true,
          };
        }

        const result = (await response.json()) as Record<string, unknown>;
        return {
          content: [
            {
              type: "text",
              text: `Blog post "${result.title}" status changed to ${params.status}. Slug: ${result.slug}`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Status update failed: ${error instanceof Error ? error.message : "Unknown error"}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── delete_blog_post ────────────────────────────────────────────
  server.tool(
    "delete_blog_post",
    "Permanently delete a blog post by slug. Pass `successor_slug` to install a 301 redirect from the deleted slug to a different living post (the consolidation case — the deleted URL will redirect via blog_slug_history instead of 404ing). content_links rows authored by or pointing at the deleted post are cascade-removed. Admin only.",
    {
      slug: z.string().min(1).describe("Slug of the blog post to delete"),
      successor_slug: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Optional slug of a living blog post that the deleted URL should 301-redirect to. Used during consolidation (two posts merged into one). The successor must already exist; the delete fails if it does not."
        ),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [
            {
              type: "text",
              text: "Blog post deletion requires MAIN_APP_URL and INTERNAL_API_KEY to be configured.",
            },
          ],
          isError: true,
        };
      }

      try {
        const url = new URL(`/api/blog-posts/${encodeURIComponent(params.slug)}`, env.MAIN_APP_URL);
        if (params.successor_slug) {
          url.searchParams.set("successor", params.successor_slug);
        }
        const response = await mainAppFetchUrl(env, url.toString(), {
          method: "DELETE",
          headers: {
            "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
          },
        });

        if (!response.ok) {
          const errorData = (await response.json().catch(() => ({}))) as Record<string, string>;
          return {
            content: [
              {
                type: "text",
                text: `Failed to delete blog post (${response.status}): ${errorData.error || response.statusText}`,
              },
            ],
            isError: true,
          };
        }

        // Surface the redirect target from the API so the caller knows
        // the slug-history row was installed (or wasn't, if no
        // successor was requested).
        const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        return {
          content: [
            jsonContent({
              deleted: true,
              slug: params.slug,
              ...(body.redirect_to ? { redirect_to: body.redirect_to } : {}),
            }),
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `Delete blog post failed: ${error instanceof Error ? error.message : "Unknown error"}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}

/**
 * OPE-1684 — call the main app's repoint-links route. Returns the route's JSON
 * with `ok`; never throws (a failed repoint must not fail an already-applied
 * slug move — the caller sees the error in the response instead).
 */
async function callRepointBlogLinks(
  env: MainAppEnv | undefined,
  args: { fromSlug: string; toSlug: string; dryRun: boolean }
): Promise<Record<string, unknown> & { ok: boolean }> {
  if (!env?.INTERNAL_API_KEY) {
    return { ok: false, error: "INTERNAL_API_KEY is not configured" };
  }
  try {
    // OPE-258 — through mainAppFetch (the MAIN_APP service binding, public URL
    // as fallback). A raw same-zone fetch() from the legacy fetch handler
    // returned 522 in prod on this route's first call (2026-11-18).
    const res = await mainAppFetch(env, "/api/admin/blog-posts/repoint-links", "fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, ...data };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "repoint request failed" };
  }
}
