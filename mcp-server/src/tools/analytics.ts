import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { jsonContent } from "../helpers.js";
import { buildUtmUrl } from "../utm.js";
import type { AuthContext } from "../auth.js";
import { mainAppFetchUrl, mainAppFetch } from "../main-app-fetch.js";
import { internalKeyToSend } from "@takemetothefair/utils";

interface Env {
  MAIN_APP_URL: string;
  INTERNAL_API_KEY: string;
  /** OPE-258 — service binding to meetmeatthefair-app, preferred transport. */
  MAIN_APP?: { fetch: (req: Request) => Promise<Response> };
}

export function registerAnalyticsTools(server: McpServer, auth: AuthContext, env?: Env) {
  // Defense-in-depth: guard even though registration is already gated in index.ts
  if (auth.role !== "ADMIN") return;

  // ── Analytics tools (read-only, proxy to Next.js API) ───────────
  // All tools call the main app's admin analytics endpoints with an
  // X-Internal-Key header. MAIN_APP_URL + INTERNAL_API_KEY must both
  // be set in the MCP worker environment.

  async function fetchAnalyticsJson(path: string): Promise<unknown> {
    if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
      throw new Error(
        "Analytics requires MAIN_APP_URL and INTERNAL_API_KEY to be configured in the MCP server environment."
      );
    }
    // OPE-258 — go through the shared caller: service binding first (which
    // bypasses the edge context that made this exact call 401 from the fetch
    // handler), public fetch as fallback, entrypoint stamped either way.
    const response = await mainAppFetch(env, path, "fetch", { method: "GET" });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(
        `Analytics API returned non-JSON (${response.status}): ${text.slice(0, 200)}`
      );
    }
    if (!response.ok) {
      const errObj = parsed as { error?: string; message?: string };
      throw new Error(
        `Analytics API error (${response.status}): ${errObj.message ?? errObj.error ?? "unknown"}`
      );
    }
    return parsed;
  }

  // Shared Zod schemas for analytics date-range + filter params
  const PRESET_LABELS = [
    "last_7d",
    "last_28d",
    "last_30d",
    "last_90d",
    "last_365d",
    "mtd",
    "ytd",
    "prev_7d",
    "prev_28d",
  ] as const;
  const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
  const dateRangeFields = {
    startDate: z
      .string()
      .regex(ISO_DATE_REGEX)
      .optional()
      .describe("Inclusive start date, ISO YYYY-MM-DD. Mutually exclusive with preset."),
    endDate: z
      .string()
      .regex(ISO_DATE_REGEX)
      .optional()
      .describe("Inclusive end date, ISO YYYY-MM-DD. Defaults to yesterday."),
    preset: z
      .enum(PRESET_LABELS)
      .optional()
      .describe(
        "Named date range. Use instead of startDate/endDate. Options: last_7d, last_28d, last_30d, last_90d, last_365d, mtd, ytd, prev_7d, prev_28d."
      ),
  };

  function buildDateQuery(params: {
    startDate?: string;
    endDate?: string;
    preset?: string;
    refresh?: boolean;
  }): URLSearchParams {
    const qs = new URLSearchParams();
    if (params.startDate) qs.set("startDate", params.startDate);
    if (params.endDate) qs.set("endDate", params.endDate);
    if (params.preset) qs.set("preset", params.preset);
    if (params.refresh) qs.set("refresh", "1");
    return qs;
  }

  server.tool(
    "get_analytics_overview",
    "Site-wide GA4 overview: active users, top pages, top events, top traffic sources. Default window is last 28 days ending yesterday; pass preset or startDate/endDate to override. Pass comparePreviousPeriod:true for delta vs the prior equal-length period. Admin only.",
    {
      ...dateRangeFields,
      comparePreviousPeriod: z
        .boolean()
        .optional()
        .describe(
          "When true, response adds previousTotals for the period immediately preceding the requested range. Default false."
        ),
      pathPrefix: z
        .string()
        .optional()
        .describe("Filter topPages array to paths starting with this prefix (e.g. '/blog/')."),
      rowLimit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Max rows in topPages (default 20, max 200)."),
      orderBy: z
        .enum(["views", "users", "sessions", "engagementRate"])
        .optional()
        .describe("Sort order for topPages (default views)."),
      minViews: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Drop topPages rows with fewer views than this."),
      refresh: z.boolean().optional().describe("Bypass the 10-minute cache (default false)."),
    },
    async (params) => {
      try {
        const qs = buildDateQuery(params);
        if (params.comparePreviousPeriod) qs.set("comparePreviousPeriod", "true");
        if (params.pathPrefix) qs.set("pathPrefix", params.pathPrefix);
        if (params.rowLimit !== undefined) qs.set("rowLimit", String(params.rowLimit));
        if (params.orderBy) qs.set("orderBy", params.orderBy);
        if (params.minViews !== undefined) qs.set("minViews", String(params.minViews));
        const q = qs.toString();
        const data = await fetchAnalyticsJson(`/api/admin/analytics/ga4${q ? "?" + q : ""}`);
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown error fetching overview",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "list_top_pages",
    "Top pages by traffic over a date window. Defaults to top 20 for the last 28 days; use pathPrefix to scope to a subtree (e.g. '/blog/'), rowLimit to fetch more, orderBy to sort differently. Admin only.",
    {
      ...dateRangeFields,
      pathPrefix: z
        .string()
        .optional()
        .describe("Filter to paths starting with this (e.g. '/blog/', '/events/')."),
      rowLimit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Max rows to return (default 20, max 200)."),
      orderBy: z
        .enum(["views", "users", "sessions", "engagementRate"])
        .optional()
        .describe("Sort order (default views)."),
      minViews: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Drop rows with fewer views than this."),
      refresh: z.boolean().optional().describe("Bypass the 10-minute cache (default false)."),
    },
    async (params) => {
      try {
        const qs = buildDateQuery(params);
        if (params.pathPrefix) qs.set("pathPrefix", params.pathPrefix);
        if (params.rowLimit !== undefined) qs.set("rowLimit", String(params.rowLimit));
        if (params.orderBy) qs.set("orderBy", params.orderBy);
        if (params.minViews !== undefined) qs.set("minViews", String(params.minViews));
        const q = qs.toString();
        const data = (await fetchAnalyticsJson(`/api/admin/analytics/ga4${q ? "?" + q : ""}`)) as {
          success: boolean;
          metrics?: { topPages?: unknown; dateRange?: unknown; generatedAt?: string };
        };
        return {
          content: [
            jsonContent({
              topPages: data.metrics?.topPages ?? [],
              dateRange: data.metrics?.dateRange,
              generatedAt: data.metrics?.generatedAt,
            }),
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown error listing top pages",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_page_analytics",
    "Detailed analytics for a single page path: totals with period-over-period deltas, daily views series, traffic sources, device breakdown, and GA4 events fired on that page. Defaults to last 28 days; pass preset or startDate/endDate to override. Admin only.",
    {
      path: z
        .string()
        .startsWith("/")
        .describe("URL path, must begin with '/'. Example: '/events' or '/blog/my-post'"),
      ...dateRangeFields,
      refresh: z.boolean().optional().describe("Bypass the 10-minute cache (default false)."),
    },
    async (params) => {
      try {
        const qs = buildDateQuery(params);
        qs.set("path", params.path);
        const data = await fetchAnalyticsJson(`/api/admin/analytics/page?${qs.toString()}`);
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error ? error.message : "Unknown error fetching page analytics",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_search_queries",
    "Top Google Search Console queries that led to a specific page. Returns query text, clicks, impressions, CTR, and average SERP position. Default window is last 30 days ending 3 days ago (to account for GSC reporting lag). Admin only.",
    {
      path: z
        .string()
        .startsWith("/")
        .describe("URL path, must begin with '/'. Example: '/events' or '/blog/my-post'"),
      ...dateRangeFields,
      rowLimit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Max rows to return (default 15, max 500)."),
      include_export_rows: z
        .boolean()
        .optional()
        .describe(
          "OPE-1255 — include queries that are rows of someone else's GSC CSV export typed into Google (e.g. 'craft fairs on cape cod this weekend,410,3051,13.44%,3.16'). Excluded by default; 0 clicks, ~7k impressions May–Sep 2026."
        ),
      refresh: z.boolean().optional().describe("Bypass the 15-minute cache (default false)."),
    },
    async (params) => {
      try {
        const qs = buildDateQuery(params);
        qs.set("path", params.path);
        if (params.include_export_rows) qs.set("include_export_rows", "1");
        if (params.rowLimit !== undefined) qs.set("rowLimit", String(params.rowLimit));
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/search-queries?${qs.toString()}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error ? error.message : "Unknown error fetching search queries",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_top_search_queries",
    "Site-wide top Google Search Console queries aggregated across all pages. Each query row includes its top 3 ranking pages. Filter by pathPrefix (e.g. '/blog/') to scope to a subtree. Default window is last 28 days ending 3 days ago. Use this to find SEO opportunities without walking each page individually. Admin only.",
    {
      ...dateRangeFields,
      pathPrefix: z
        .string()
        .optional()
        .describe(
          "Only include queries where at least one impression came from a path starting with this prefix (e.g. '/blog/')."
        ),
      rowLimit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Max queries to return (default 50, max 500)."),
      minImpressions: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Drop queries with fewer impressions than this."),
      orderBy: z
        .enum(["impressions", "clicks", "position", "ctr"])
        .optional()
        .describe("Sort order (default impressions desc; position sorts ascending)."),
      include_export_rows: z
        .boolean()
        .optional()
        .describe(
          "OPE-1255 — include queries that are rows of someone else's GSC CSV export typed into Google (e.g. 'craft fairs on cape cod this weekend,410,3051,13.44%,3.16'). Excluded by default; 0 clicks, ~7k impressions May–Sep 2026."
        ),
      refresh: z.boolean().optional().describe("Bypass the 15-minute cache (default false)."),
    },
    async (params) => {
      try {
        const qs = buildDateQuery(params);
        if (params.pathPrefix) qs.set("pathPrefix", params.pathPrefix);
        if (params.rowLimit !== undefined) qs.set("rowLimit", String(params.rowLimit));
        if (params.minImpressions !== undefined)
          qs.set("minImpressions", String(params.minImpressions));
        if (params.orderBy) qs.set("orderBy", params.orderBy);
        if (params.include_export_rows) qs.set("include_export_rows", "1");
        const q = qs.toString();
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/search-queries/site${q ? "?" + q : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error
                  ? error.message
                  : "Unknown error fetching site-wide search queries",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_query_pages",
    "Reverse lookup: given a search query, return every page that ranks for it with per-page clicks, impressions, CTR, and average position. Use to detect keyword cannibalization (multiple pages competing for the same query — none wins). Default window is last 28 days ending 3 days ago. Admin only.",
    {
      query: z
        .string()
        .min(1)
        .describe("The exact search query to look up (e.g. 'fairs in maine')."),
      ...dateRangeFields,
      rowLimit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Max pages to return (default 50, max 500)."),
      refresh: z.boolean().optional().describe("Bypass the 15-minute cache (default false)."),
    },
    async (params) => {
      try {
        const qs = buildDateQuery(params);
        qs.set("query", params.query);
        if (params.rowLimit !== undefined) qs.set("rowLimit", String(params.rowLimit));
        const data = await fetchAnalyticsJson(`/api/admin/analytics/query-pages?${qs.toString()}`);
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown error fetching query pages",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_event_analytics",
    "Analytics for a single MMATF event: looks up the event record, then returns GA4 page analytics + Search Console queries for its public path (/events/<slug>). Provide either eventId or slug. Default window is last 28 days. Admin only.",
    {
      eventId: z.string().optional().describe("The MMATF event UUID. Use this OR slug, not both."),
      slug: z
        .string()
        .optional()
        .describe(
          "The event slug (e.g. '2026-orono-easter-craft-and-vendor-fair'). Use this OR eventId."
        ),
      ...dateRangeFields,
      refresh: z.boolean().optional().describe("Bypass the 10-minute cache (default false)."),
    },
    async (params) => {
      if (!params.eventId && !params.slug) {
        return {
          content: [{ type: "text", text: "Provide either eventId or slug." }],
          isError: true,
        };
      }
      try {
        const qs = buildDateQuery(params);
        if (params.eventId) qs.set("eventId", params.eventId);
        else if (params.slug) qs.set("slug", params.slug);
        const data = await fetchAnalyticsJson(`/api/admin/analytics/event?${qs.toString()}`);
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error ? error.message : "Unknown error fetching event analytics",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_ga4_event_detail",
    "Top parameter-value combinations for a specific GA4 event (e.g. api_error, view_search_results, scroll_depth, form_submit). IMPORTANT: parameters must be registered as custom dimensions in GA4 Admin -> Custom Definitions before they will populate — unregistered params return empty rows even if the event fires them. Use to answer 'which endpoint is erroring most?' or 'what search terms return 0 results?'. Admin only.",
    {
      eventName: z
        .string()
        .min(1)
        .describe(
          "Exact GA4 event name (case-insensitive), e.g. 'api_error', 'view_search_results'."
        ),
      topParameters: z
        .array(z.string().min(1))
        .max(9)
        .optional()
        .describe(
          "Custom event parameter names to break down by (max 9). E.g. ['endpoint','status_code','error_message']. Must be registered as custom dimensions in GA4."
        ),
      path: z
        .string()
        .startsWith("/")
        .optional()
        .describe("Optional: scope to one page path. Must begin with '/' if provided."),
      topN: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Number of top parameter-value combinations to return (default 20, max 100)."),
      ...dateRangeFields,
      refresh: z.boolean().optional().describe("Bypass the 10-minute cache (default false)."),
    },
    async (params) => {
      try {
        const qs = buildDateQuery(params);
        qs.set("eventName", params.eventName);
        if (params.topParameters && params.topParameters.length > 0) {
          qs.set("topParameters", params.topParameters.join(","));
        }
        if (params.path) qs.set("path", params.path);
        if (params.topN !== undefined) qs.set("topN", String(params.topN));
        const data = await fetchAnalyticsJson(`/api/admin/analytics/ga4-event?${qs.toString()}`);
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error ? error.message : "Unknown error fetching GA4 event detail",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_internal_search_queries",
    "Top site-search queries that users entered into the MMATF search box, with per-query event counts. Built on the view_search_results GA4 event (fires from the global search component). Default window is last 28 days. Note: the 'search_term' event parameter must be registered as a custom dimension in GA4 Admin for query text to populate — otherwise rows show blank search terms. Admin only.",
    {
      ...dateRangeFields,
      rowLimit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Number of distinct queries to return (default 50, max 100)."),
      refresh: z.boolean().optional().describe("Bypass the 10-minute cache (default false)."),
    },
    async (params) => {
      try {
        const qs = buildDateQuery(params);
        qs.set("eventName", "view_search_results");
        qs.set("topParameters", "search_term,results_count");
        if (params.rowLimit !== undefined) qs.set("topN", String(params.rowLimit));
        const data = (await fetchAnalyticsJson(
          `/api/admin/analytics/ga4-event?${qs.toString()}`
        )) as {
          success: boolean;
          eventName?: string;
          totalCount?: number;
          dateRange?: unknown;
          topValues?: Array<{ parameters: Record<string, string>; count: number }>;
          generatedAt?: string;
        };
        const queries = (data.topValues ?? []).map((row) => ({
          searchTerm: row.parameters["search_term"] ?? "",
          resultsReturned: row.parameters["results_count"]
            ? Number(row.parameters["results_count"])
            : undefined,
          count: row.count,
        }));
        return {
          content: [
            jsonContent({
              queries,
              totalSearches: data.totalCount ?? 0,
              dateRange: data.dateRange,
              generatedAt: data.generatedAt,
            }),
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error
                  ? error.message
                  : "Unknown error fetching internal search queries",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_sitemap_status",
    "Lists all sitemaps submitted to Google Search Console with per-sitemap indexed-vs-submitted counts, errors, and warnings. Fast aggregate view for 'how many of our pages are indexed?'. For per-URL diagnosis use get_url_inspection. Data cached 24h. Admin only.",
    {
      refresh: z.boolean().optional().describe("Bypass the 24h cache (default false)."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.refresh) qs.set("refresh", "1");
        const q = qs.toString();
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/sitemap-status${q ? "?" + q : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error ? error.message : "Unknown error fetching sitemap status",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_url_inspection",
    "Inspects a single URL via Search Console's URL Inspection API. Returns index verdict, coverage state, last-crawl time, canonicalization, sitemap membership, mobile usability, and rich-results status. Rate-limited by Google to ~2000/day per property; cache 6h. Use to diagnose 'why isn't this page indexed?' — not for bulk audits. Pass persist=true to also refresh the gsc_inspection_state table (source='mcp-tool'). Admin only.",
    {
      path: z
        .string()
        .startsWith("/")
        .describe(
          "URL path to inspect, must begin with '/'. Example: '/events' or '/blog/my-post'"
        ),
      refresh: z.boolean().optional().describe("Bypass the 6h cache (default false)."),
      persist: z
        .boolean()
        .optional()
        .describe(
          "Also upsert the result into gsc_inspection_state (source='mcp-tool'). Default false (pure read)."
        ),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams({ path: params.path });
        if (params.refresh) qs.set("refresh", "1");
        if (params.persist) qs.set("persist", "1");
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/url-inspection?${qs.toString()}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown error inspecting URL",
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── Bing Webmaster Tools ─────────────────────────────────────────

  server.tool(
    "get_bing_search_queries",
    "Bing search performance for the site: queries with clicks, impressions, average click position, and average impression position. Cached 15 minutes. Admin only.",
    {
      refresh: z.boolean().optional().describe("Bypass the 15-minute cache."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.refresh) qs.set("refresh", "1");
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/bing/queries${qs.toString() ? `?${qs}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown Bing query error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_bing_top_pages",
    "Bing top-performing pages by impressions and clicks. Cached 15 minutes. Admin only.",
    {
      refresh: z.boolean().optional().describe("Bypass the 15-minute cache."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.refresh) qs.set("refresh", "1");
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/bing/top-pages${qs.toString() ? `?${qs}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown Bing top-pages error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_bing_crawl_stats",
    "Bing crawl stats time series: pages crawled, crawl errors, in-links, total pages in index per day. Cached 15 minutes. Admin only.",
    {
      refresh: z.boolean().optional().describe("Bypass the 15-minute cache."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.refresh) qs.set("refresh", "1");
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/bing/crawl-stats${qs.toString() ? `?${qs}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown Bing crawl stats error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_bing_site_scan_issues",
    "Bing CRAWL issues (GetCrawlIssues): URLs where Bingbot hit 404 / blocked-by-robots / 5xx / DNS errors, grouped by type with severity + affected-URL lists. An empty list means no crawl errors were found (healthy), NOT a failure. NOTE: the BWT UI 'Site Scan' on-page SEO analysis (short metas / missing alt / H1 counts) is a SEPARATE product surface that Microsoft does NOT expose via the Webmaster API — it cannot be fetched here; read it from bing.com/webmasters. Cached 60 minutes. Admin only.",
    {
      refresh: z.boolean().optional().describe("Bypass the 60-minute cache."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.refresh) qs.set("refresh", "1");
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/bing/site-scan${qs.toString() ? `?${qs}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown Bing site scan error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_bing_url_info",
    "Per-URL inspection from Bing Webmaster: indexed status, last crawl date, crawl errors, link counts. Cached 15 minutes. Pass persist=true to also refresh the bing_inspection_state table. Admin only.",
    {
      url: z.string().url().describe("Absolute URL to inspect."),
      refresh: z.boolean().optional().describe("Bypass the 15-minute cache."),
      persist: z
        .boolean()
        .optional()
        .describe("Also upsert the result into bing_inspection_state. Default false (pure read)."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams({ url: params.url });
        if (params.refresh) qs.set("refresh", "1");
        if (params.persist) qs.set("persist", "1");
        const data = await fetchAnalyticsJson(`/api/admin/analytics/bing/url-info?${qs}`);
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown Bing URL info error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_bing_sitemaps",
    "Submitted sitemap status as Bing sees it: URLs, submission/last-crawled dates, URL counts, status. Cached 60 minutes. Admin only.",
    {
      refresh: z.boolean().optional().describe("Bypass the 60-minute cache."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.refresh) qs.set("refresh", "1");
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/bing/sitemaps${qs.toString() ? `?${qs}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown Bing sitemap error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_bing_indexnow_quota",
    "Bing's view of remaining IndexNow / URL-submission quota: daily and monthly limits and remaining counts. Useful for capacity planning the backfill job. Cached 60 minutes. Admin only.",
    {
      refresh: z.boolean().optional().describe("Bypass the 60-minute cache."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.refresh) qs.set("refresh", "1");
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/bing/indexnow-quota${qs.toString() ? `?${qs}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown Bing quota error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_bing_traffic_stats",
    "Bing daily impressions/clicks time-series (GetRankAndTrafficStats) — the Bing counterpart to GSC daily clicks. One row per day. Cached 15 minutes. Admin only.",
    {
      refresh: z.boolean().optional().describe("Bypass the 15-minute cache."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.refresh) qs.set("refresh", "1");
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/bing/traffic-stats${qs.toString() ? `?${qs}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown Bing traffic stats error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_bing_backlinks",
    "Referring domains + backlink counts imported from the Bing Webmaster Tools 'Referring Domains' CSV export (stored in D1) — NOT a live Bing API call. Bing's API exposes no backlink data (GetLinkCounts/GetUrlLinks/GetConnectedPages all return empty), so the operator imports the BWT CSV via import_bing_backlinks and this returns the most-recent snapshot (domain + count, sorted by count desc). Admin only.",
    {},
    async () => {
      try {
        const data = await fetchAnalyticsJson(`/api/admin/analytics/bing/backlinks`);
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown Bing backlinks error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "import_bing_backlinks",
    'Import a Bing Webmaster Tools \'Referring Domains\' CSV export into D1. Paste the raw CSV (header `"Domain","Backlinks Count"` + quoted rows); domains are normalised to bare hosts and upserted keyed on (domain, snapshot_date) — re-importing the same snapshot updates in place. `snapshot_date` defaults to today (UTC YYYY-MM-DD). Read the result back with get_bing_backlinks. Admin only.',
    {
      csv: z.string().min(1).describe("Raw BWT 'Referring Domains' CSV text (header + rows)."),
      snapshot_date: z
        .string()
        .regex(ISO_DATE_REGEX)
        .optional()
        .describe("Snapshot date, ISO YYYY-MM-DD. Defaults to today (UTC)."),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [{ type: "text", text: "Import requires MAIN_APP_URL and INTERNAL_API_KEY." }],
          isError: true,
        };
      }
      try {
        const response = await mainAppFetchUrl(
          env,
          `${env.MAIN_APP_URL}/api/admin/analytics/bing/backlinks/import`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
            },
            body: JSON.stringify(params),
          }
        );
        const data = (await response.json()) as Record<string, unknown>;
        if (!response.ok) {
          return {
            content: [
              {
                type: "text",
                text: `Import failed (${response.status}): ${JSON.stringify(data)}`,
              },
            ],
            isError: true,
          };
        }
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown Bing backlinks import error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_bing_crawled_urls",
    "Bing bulk crawled-URL list for a directory (GetChildrenUrlInfo): per-URL indexed status, last-crawled + discovery dates, child counts. `dir` defaults to the site root; `page` is Bing's pagination index. This is the bulk list (GetUrlInfo is single-URL) used to find crawl-budget leaks. Cached 60 minutes. Admin only.",
    {
      dir: z.string().url().optional().describe("Directory URL to enumerate (default: site root)."),
      page: z.number().int().min(0).optional().describe("Pagination index (0-based)."),
      refresh: z.boolean().optional().describe("Bypass the 60-minute cache."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.dir) qs.set("dir", params.dir);
        if (params.page) qs.set("page", String(params.page));
        if (params.refresh) qs.set("refresh", "1");
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/bing/crawled-urls${qs.toString() ? `?${qs}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown Bing crawled-urls error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_gsc_trend",
    "GSC clicks/impressions/CTR/avg-position OVER TIME from the persisted trend store (gsc_search_metrics in D1) — NOT a live GSC call. Use this for history the live tools can't answer (GSC retains only ~16 months): WoW movement, attributing a lift to a ship, or deriving a milestone like '1.5K clicks/28d'. Optionally scope to an exact query and/or a page (full URL or a path like '/events/x'), and a date window. Returns a daily series + window totals (position is impression-weighted). Admin only.",
    {
      query: z.string().optional().describe("Exact GSC query to scope to."),
      page: z
        .string()
        .optional()
        .describe("Page to scope to — full URL (exact) or a path like '/events/x' (suffix match)."),
      startDate: z
        .string()
        .regex(ISO_DATE_REGEX)
        .optional()
        .describe("Inclusive window start, ISO YYYY-MM-DD."),
      endDate: z
        .string()
        .regex(ISO_DATE_REGEX)
        .optional()
        .describe("Inclusive window end, ISO YYYY-MM-DD."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.query) qs.set("query", params.query);
        if (params.page) qs.set("page", params.page);
        if (params.startDate) qs.set("startDate", params.startDate);
        if (params.endDate) qs.set("endDate", params.endDate);
        const q = qs.toString();
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/gsc-metrics/trend${q ? `?${q}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown GSC trend error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── Site Health ───────────────────────────────────────────────────

  server.tool(
    "get_site_health_issues",
    [
      "Unified Bing + GSC site health issues with snooze state. Filter by source",
      "(BING_SCAN | BING_SITEMAP | GSC_SITEMAP | GSC_URL_INSPECTION | URL_HEALTH), severity, or hideSnoozed.",
      "URL_HEALTH (OPE-1280) = an outbound website we store on a promoter/vendor that reads",
      "domain_takeover / closure_notice (ERROR) or http_error / unreachable (WARNING) on its daily",
      "re-check; the message names the field and the date it was last checked, and the row closes",
      "itself when a re-check reads ok.",
      "Severities actually present are ERROR | WARNING | INFO — NOT 'NOTICE', which this",
      "description claimed for months and which has never existed in the table.",
      "",
      "OPE-567 — a GSC_RICH_RESULT_FAIL row at INFO whose message begins STALE VERDICT is a",
      "verdict about a version of the page that no longer exists: Google last crawled before",
      "the row was updated. It is reported, not suppressed, so you can see that Google still",
      "thinks the page is broken and has not looked since. Do not action it; it clears on the",
      "next crawl. Measured 2026-08-26, 52 of 52 rows in that class were false positives.",
      "Admin only.",
    ].join(" "),
    {
      source: z
        .enum(["BING_SCAN", "BING_SITEMAP", "GSC_SITEMAP", "GSC_URL_INSPECTION", "URL_HEALTH"])
        .optional(),
      severity: z.enum(["ERROR", "WARNING", "NOTICE"]).optional(),
      hideSnoozed: z.boolean().optional(),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.source) qs.set("source", params.source);
        if (params.severity) qs.set("severity", params.severity);
        if (params.hideSnoozed) qs.set("hideSnoozed", "1");
        const data = await fetchAnalyticsJson(
          `/api/admin/site-health${qs.toString() ? `?${qs}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown site health error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "snooze_site_health_issue",
    "Snooze a site health issue for N days (1-365). Use the fingerprint from get_site_health_issues. Optional note for context. Admin only.",
    {
      fingerprint: z.string().min(8).describe("Issue fingerprint from get_site_health_issues"),
      days: z.number().int().min(1).max(365).describe("Days to snooze"),
      note: z.string().max(500).optional().describe("Why this is being snoozed"),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [{ type: "text", text: "Snooze requires MAIN_APP_URL and INTERNAL_API_KEY." }],
          isError: true,
        };
      }
      try {
        const response = await mainAppFetchUrl(
          env,
          `${env.MAIN_APP_URL}/api/admin/site-health/snooze`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
            },
            body: JSON.stringify(params),
          }
        );
        const data = (await response.json()) as Record<string, unknown>;
        if (!response.ok) {
          return {
            content: [
              {
                type: "text",
                text: `Snooze failed (${response.status}): ${JSON.stringify(data)}`,
              },
            ],
            isError: true,
          };
        }
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown snooze error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "resolve_site_health_issue",
    "Explicitly resolve (close) a site health issue — the durable counterpart to snooze, for defects you've actually fixed. Use the fingerprint from get_site_health_issues. If the tiered sweep re-detects the same defect later it will re-open the row automatically. Admin only.",
    {
      fingerprint: z.string().min(8).describe("Issue fingerprint from get_site_health_issues"),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [{ type: "text", text: "Resolve requires MAIN_APP_URL and INTERNAL_API_KEY." }],
          isError: true,
        };
      }
      try {
        const response = await mainAppFetchUrl(
          env,
          `${env.MAIN_APP_URL}/api/admin/site-health/resolve`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
            },
            body: JSON.stringify(params),
          }
        );
        const data = (await response.json()) as Record<string, unknown>;
        if (!response.ok) {
          return {
            content: [
              {
                type: "text",
                text: `Resolve failed (${response.status}): ${JSON.stringify(data)}`,
              },
            ],
            isError: true,
          };
        }
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown resolve error",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_first_party_events",
    "Query first-party analytics events stored in D1. Includes server-side admin actions (event_status_change, vendor_status_change) and beacon-captured client events (outbound_application_click, outbound_ticket_click, filter_applied, internal_search_performed). Filter by category or event name; default window is the last 30 days. Synthetic rows (properties.synthetic=true: the funnel canary, production-verify, self-declared crawlers) are EXCLUDED unless include_synthetic=true (OPE-1498; marker exists from 2026-10-19). Admin only.",
    {
      category: z
        .string()
        .optional()
        .describe("Filter by category (e.g. 'admin', 'conversion', 'engagement')."),
      name: z
        .string()
        .optional()
        .describe("Filter by exact event name (e.g. 'outbound_application_click')."),
      days: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .describe("Days back to include. Default 30, max 365."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Max recent rows returned. Default 100, max 500."),
      include_synthetic: z
        .boolean()
        .optional()
        .describe(
          "Include synthetic rows (funnel canary, production-verify, crawlers). Default false."
        ),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.category) qs.set("category", params.category);
        if (params.include_synthetic) qs.set("include_synthetic", "true");
        if (params.name) qs.set("name", params.name);
        if (params.days) qs.set("days", String(params.days));
        if (params.limit) qs.set("limit", String(params.limit));
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/events${qs.toString() ? `?${qs}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown error fetching events",
            },
          ],
          isError: true,
        };
      }
    }
  );

  // OPE-1938 — monthly AI-assistant referral count (visitors + outbound clicks).
  server.tool(
    "get_ai_assistant_referrals",
    "Monthly visitors and outbound clicks whose traffic source is an AI assistant: ChatGPT (chatgpt.com, chat.openai.com, utm chatgpt), Perplexity, Gemini, Copilot, Claude. visitors = GA4 activeUsers by sessionSource (live, cached 10 min; null with ga4Error when GA4 is unavailable); clicks = first-party D1 outbound_ticket_click + outbound_application_click whose landing trafficSource is an AI assistant (synthetic rows excluded). One row per UTC calendar month, oldest first, with a per-assistant breakdown; the current month is partial. Admin only.",
    {
      months: z
        .number()
        .int()
        .min(1)
        .max(24)
        .optional()
        .describe("Calendar months to return, ending with the current month. Default 6, max 24."),
      refresh: z.boolean().optional().describe("Bypass the 10-minute GA4 cache (default false)."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams();
        if (params.months !== undefined) qs.set("months", String(params.months));
        if (params.refresh) qs.set("refresh", "1");
        const data = await fetchAnalyticsJson(
          `/api/admin/analytics/ai-referrals${qs.toString() ? `?${qs}` : ""}`
        );
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Unknown error fetching AI referrals",
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_admin_action_log",
    "Recent admin actions captured in first-party analytics: event approvals/rejections, vendor status changes. Filtered to category='admin'. Useful for auditing who did what when. Default window is the last 30 days. Admin only.",
    {
      days: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .describe("Days back to include. Default 30, max 365."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Max rows. Default 100, max 500."),
    },
    async (params) => {
      try {
        const qs = new URLSearchParams({ category: "admin" });
        if (params.days) qs.set("days", String(params.days));
        if (params.limit) qs.set("limit", String(params.limit));
        const data = await fetchAnalyticsJson(`/api/admin/analytics/events?${qs}`);
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error ? error.message : "Unknown error fetching admin action log",
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── build_utm_url ────────────────────────────────────────────
  server.tool(
    "build_utm_url",
    "Compose a UTM-tagged URL for outbound posts (Facebook, newsletter, partner links, etc.) so GA4 can distinguish manual posts from organic referrals. Only meetmeatthefair.com URLs are accepted. UTM param values are auto-slugified for GA4 consistency. Existing utm_* params on the input URL are replaced (not appended).",
    {
      url: z.string().url().describe("Destination URL on meetmeatthefair.com (http or https)"),
      source: z
        .string()
        .min(1)
        .max(100)
        .describe(
          "utm_source — origin of the link (e.g. 'facebook', 'newsletter', 'partner-fryeburg')"
        ),
      medium: z
        .string()
        .min(1)
        .max(100)
        .describe("utm_medium — channel type (e.g. 'social', 'email', 'display', 'referral')"),
      campaign: z
        .string()
        .min(1)
        .max(100)
        .describe("utm_campaign — campaign identifier (e.g. 'weekend-roundup-2026-05-12')"),
      content: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe("utm_content — differentiates links within one campaign (optional)"),
      term: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe("utm_term — paid keyword tracking, usually unused for organic posts (optional)"),
    },
    async (params) => {
      const result = buildUtmUrl(params);
      if (!result.ok) {
        return {
          content: [{ type: "text", text: result.error }],
          isError: true,
        };
      }
      return {
        content: [
          jsonContent({
            url: result.url,
            source: result.source,
            medium: result.medium,
            campaign: result.campaign,
            content: result.content,
            term: result.term,
          }),
        ],
      };
    }
  );

  // ── get_roster_coverage (OPE-13 Part 3) ────────────────────────
  server.tool(
    "get_roster_coverage",
    [
      "Vendor-roster coverage metric (OPE-13). For PAST producer-class events:",
      "share with a roster (coveragePct), the NEEDS_RESEARCH queue size, the",
      "NO_PUBLIC_LIST un-backfillable tail, PARTIAL count (rows a run can",
      "genuinely RESUME), the OPE-498 NEEDS_RENDERED_FETCH count (a public",
      "roster that is not in the served HTML — reachable only with a rendering",
      "fetcher we do not have), and an 8-week",
      "links-added trend. Use this to see how the vendor-roster backfill system",
      "is converging over time.",
      "",
      "READ `unevaluated` BEFORE CONCLUDING THE QUEUE IS THE WORKLIST (OPE-547).",
      "`producerClass` is scoped to PAST + producer-class + OCCURRED, and `queue`",
      "counts only the four queue statuses — so a row with NO status at all was",
      "invisible to both, and `producerClass.unevaluated` read 0 while 651",
      "research targets carried none. A drain that sets terminal verdicts on",
      "those rows moves `needsResearchTotal` by ZERO; that is the metric being",
      "narrow, not the work not counting.",
      "`unevaluated.past` is the real gap (the event is over and nothing was ever",
      "decided). `unevaluated.upcoming` is expected and fine — there is nothing",
      "to research yet. `unevaluated.withRosterGradeLinks` is the sharp one:",
      "rows already holding >= rosterGradeLinkThreshold non-sponsor vendor links",
      "that no status records, i.e. finished work with no receipt.",
      "",
      "PRODUCER-CLASS MEMBERSHIP KEYS ON `categories`, NOT SCALE (OPE-713).",
      "`producerClassDefinition` returns the exact predicate — read it BEFORE a",
      "pass, not after, so you know whether your target will register. A drain",
      "on 2026-08-31 added 530 links and moved `coveragePct` 0.4pp because the",
      "two largest rosters it completed (93 and 81 exhibitors) carried EMPTY",
      "categories, and two more carried Festival/Community Event. Scale was",
      "suspected and is not in the predicate at all.",
      "`producerClassExcluded` reports those rows and splits them by CAUSE,",
      "because the remedies are opposite: `emptyCategories` is a DATA gap that",
      "no metric change can reach (categorise the event and it joins the",
      "denominator), while the rest are the definition working as written.",
      "`allPastOccurred` is the same frame with the category filter dropped —",
      "the number a drain can actually move. `producerClass` is deliberately",
      "unchanged so a published series does not silently restate its own history.",
      "Read-only, admin only.",
    ].join(" "),
    {},
    async () => {
      try {
        const data = await fetchAnalyticsJson("/api/admin/analytics/roster-coverage");
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error ? error.message : "Unknown error fetching roster coverage",
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── get_photo_coverage (OPE-225) ───────────────────────────────
  server.tool(
    "get_photo_coverage",
    [
      "Photo/image coverage rails (OPE-225) — the photo analog of",
      "get_roster_coverage. Per entity type (EVENT/VENDOR/VENUE/PROMOTER/PERFORMER):",
      "total, withImage, imageless, coveragePct, hotlinked, addedSinceBaseline, and a",
      "`byTier` breakdown across demand tiers T1-T4 (28-day GSC impressions:",
      "T1>=500, T2>=100, T3>=1, T4=no recorded demand). ALWAYS read byTier, not just",
      "coveragePct — the finding that started this rail was that the six",
      "highest-traffic events were all imageless while overall coverage looked fine.",
      "Also returns `urlHealth` counts (owned vs hotlinked vs missing) and",
      "`imagelessByDemand`, the demand-ranked backlog (highest search demand first)",
      "for photo sourcing. `lastScanAt` is the freshest observation — if it is stale,",
      "the numbers are stale too, so check it before quoting coverage. Optional",
      "`limit` caps the backlog list (default 25, max 200); tier rollups always cover",
      "every row. Read-only, admin only.",
    ].join(" "),
    { limit: z.number().int().min(1).max(200).optional() },
    async ({ limit }) => {
      try {
        const qs = limit ? `?limit=${limit}` : "";
        const data = await fetchAnalyticsJson(`/api/admin/analytics/photo-coverage${qs}`);
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error ? error.message : "Unknown error fetching photo coverage",
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── get_photo_effectiveness (OPE-226) ──────────────────────────
  server.tool(
    "get_photo_effectiveness",
    [
      "Photo-effectiveness scorecard (OPE-226) — 'are the photos actually working?',",
      "the measurement counterpart to get_photo_coverage's 'who is missing one'.",
      "Returns: `coverage` (coverage TREND by demand tier per entity type, with",
      "deltaPp across the window), `lift` (the core metric), `jsonLdImagePct`, and",
      "`health` (hotlinked/unreachable).",
      "",
      "READ THESE THREE FIELDS BEFORE QUOTING ANY NUMBER:",
      "1. `unmeasuredTypes` — entity types absent from the newest snapshot. An",
      "absent type is NOT 0% coverage, it was never measured; the two demand",
      "opposite responses and a plain rollup renders them identically.",
      "2. `scanComplete` / `incompleteDays` — false means the underlying scan",
      "truncated and the percentages exclude whatever it never reached.",
      "3. `lift.note` — the sample-size statement, in words. Quote it WITH the",
      "lift figure, never the figure alone.",
      "",
      "`lift` is deliberately WITHIN-PAGE: each page's GSC CTR in the 28 days",
      "before its own image_set_at vs the 28 days after, aggregated over pages",
      "whose after-window has fully elapsed (`matured`). It is not a with-photo vs",
      "without-photo comparison — the highest-traffic pages here are the imageless",
      "ones, so a cross-sectional read is confounded and would argue against ever",
      "adding a photo. Pages that already had an image when the rail was installed",
      "are baseline (image_set_at NULL) and can never carry a lift claim, so",
      "`eligible` starts at 0 and grows only as photos are added.",
      "Optional `days` sets the trend window (default 90, max 365).",
      "Read-only, admin only.",
    ].join(" "),
    { days: z.number().int().min(1).max(365).optional() },
    async ({ days }) => {
      try {
        const qs = days ? `?days=${days}` : "";
        const data = await fetchAnalyticsJson(`/api/admin/analytics/photo-effectiveness${qs}`);
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error
                  ? error.message
                  : "Unknown error fetching photo effectiveness",
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── get_promoter_enrichment_coverage (OPE-35 Part 3 + OPE-38) ──
  server.tool(
    "get_promoter_enrichment_coverage",
    [
      "Promoter-enrichment coverage + flywheel telemetry (OPE-35/OPE-38). Per-field",
      "fill rates (hero/logo/description/socials/contact), the enrichment-status",
      "breakdown (NEEDS_ENRICHMENT/IN_PROGRESS/ENRICHED/NO_SOURCE/BLOCKED/EXHAUSTED + unassessed; queue depth excludes EXHAUSTED),",
      "the NEEDS_ENRICHMENT queue depth, plus OPE-38 flywheel metrics: `autoApply`",
      "(auto-apply share = auto_merged / (auto_merged + approved)), `blocked`",
      "(blocked-rate grouped by enrichment_blocked_reason), `candidatesTrend`",
      "(candidates created per week), and `ruleAgreement` (per field+method agreement",
      "% with a `promotable` flag). OPE-1279: `queueAppliableGap` is the NEEDS_ENRICHMENT",
      "queue's appliable-gap distribution (gtZero/gtTwo) — a drain yielding 0 on a gtTwo-heavy",
      "queue means the extractor is failing; on a gap-0/1 queue it means the head is",
      "already full — plus `exhausted` and `queueEmptyAttempts` (rows one empty live run from",
      "EXHAUSTED). Use this to track how promoter enrichment is",
      "converging and which extraction rules are safe to auto-apply. Read-only, admin only.",
    ].join(" "),
    {},
    async () => {
      try {
        const data = await fetchAnalyticsJson("/api/admin/analytics/promoter-enrichment-coverage");
        return { content: [jsonContent(data)] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error
                  ? error.message
                  : "Unknown error fetching promoter enrichment coverage",
            },
          ],
          isError: true,
        };
      }
    }
  );

  // ── get_promoter_enrichment_rule_agreement (OPE-38) ────────────
  server.tool(
    "get_promoter_enrichment_rule_agreement",
    [
      "Promoter-enrichment rule-agreement view (OPE-38). For each",
      "(proposed_field, extraction_method) pair, over settled candidates",
      "(approved/rejected/auto_merged), returns agreements (approved+auto_merged),",
      "disagreements (rejected), agreementPct, sampleSize, plus the HUMAN-only figures",
      "(humanApproved, humanRejected, humanSampleSize, humanAgreementPct — auto_merged",
      "excluded, OPE-963; system:* closes such as system:promoter-merge excluded and reported",
      "as systemClosed, OPE-249) and a `promotable` flag gated on the CLEAN human figure",
      "(cleanHumanAgreementPct ≥95% over ≥20 decisions on unflagged candidates — the only rows",
      "auto-merge ever applies, OPE-249). agreementPct counts a rule's own auto-applies",
      "as agreement, so do not use it to judge a rule. Use this to decide which extraction",
      "rules are reliable enough to raise to auto-apply. Sorted by sample size.",
      "Read-only, admin only.",
    ].join(" "),
    {},
    async () => {
      try {
        const data = (await fetchAnalyticsJson(
          "/api/admin/analytics/promoter-enrichment-coverage"
        )) as {
          generatedAt?: string;
          ruleAgreement?: unknown;
          autoApply?: unknown;
        };
        return {
          content: [
            jsonContent({
              generatedAt: data.generatedAt,
              autoApply: data.autoApply,
              ruleAgreement: data.ruleAgreement ?? [],
            }),
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text:
                error instanceof Error
                  ? error.message
                  : "Unknown error fetching promoter enrichment rule agreement",
            },
          ],
          isError: true,
        };
      }
    }
  );
}
