/**
 * EH3 P3.1 — `create_occurrence` MCP tool. Thin X-Internal-Key wrapper over the
 * main-app POST /api/admin/occurrences/create (which owns the insert + series-
 * default inheritance + year-bucketed idempotency + audit). Mirrors the
 * merge_events / backfill_event_series wrapper pattern.
 *
 * Creates a new dated occurrence UNDER a series, never mutating a past one.
 * Skeleton posture (TENTATIVE, dates only if passed). Year is required and is
 * the idempotency key — a second call for the same (series, year) is a no-op.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { classifySource, unrecognisedSourceLabel } from "@takemetothefair/utils";
import { decodeHtmlEntities, jsonContent } from "../helpers.js";
import type { AuthContext } from "../auth.js";
import { mainAppFetch, type MainAppEnv } from "../main-app-fetch.js";

export function registerCreateOccurrenceTool(
  server: McpServer,
  auth: AuthContext,
  env?: MainAppEnv
) {
  if (auth.role !== "ADMIN") return;

  server.tool(
    "create_occurrence",
    [
      "Create a new dated occurrence (one year's edition) UNDER an event series,",
      "never mutating a past occurrence. Inherits venue/promoter/description/image/",
      "categories/audience from the series; pass overrides to change them. Year is",
      "required and is the idempotency key — calling twice for the same (series, year)",
      "is a no-op (returns created:false, reason:occurrence_exists). The occurrence is",
      "created TENTATIVE + flagged for review; dates are only set if you pass them",
      "(otherwise an operator fills them in later).",
      "EDITIONS (OPE-1327): on a MULTI-EDITION series (edition_mode='multi', e.g. one",
      "that runs in May AND October), the idempotency key is the EDITION, not the year:",
      "edition_key = YYYY-MM of start_date in the venue's time zone (derived when you",
      "pass start_date), or pass edition_key yourself — with a lowercase suffix for a",
      "same-month clash, e.g. 2027-05-xli. Two editions of one year are two",
      "occurrences. A multi-edition call with neither edition_key nor start_date",
      "returns edition_key_required. On an annual series edition_key is ignored.",
    ].join(" "),
    {
      series_id: z.string().min(1).describe("event_series id to create the occurrence under."),
      year: z.number().int().describe("Edition year (idempotency key)."),
      name: z.string().optional().describe("Override the series name for this edition."),
      venue_id: z.string().optional().describe("Override the series default venue."),
      promoter_id: z
        .string()
        .optional()
        .describe("Override/supply the promoter (required if the series has no default)."),
      start_date: z.string().optional().describe("YYYY-MM-DD; omit for a dates-TBD skeleton."),
      end_date: z.string().optional().describe("YYYY-MM-DD."),
      description: z.string().optional(),
      image_url: z
        .string()
        .nullable()
        .optional()
        .describe("Omit to inherit the series image; null to create the edition with no image."),
      categories: z.array(z.string()).optional().describe("Override the series categories."),
      tags: z.array(z.string()).optional().describe("Override the series tags."),
      rolled_from_event_id: z
        .string()
        .optional()
        .describe("Provenance: the source occurrence this was rolled from (K27)."),
      edition_key: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])(-[a-z0-9]+)*$/)
        .optional()
        .describe(
          "Multi-edition series only: the edition's URL key, YYYY-MM[-suffix]. Omit to derive it from start_date."
        ),
      source_label: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .optional()
        .describe(
          "How this edition was found, with the same labels as suggest_event: automated discovery passes 'daily-discovery' (stores ingestion_method='discovery'). An unrecognised label falls back to inference from source_url and is reported in warnings.source_label_unrecognised. Omit for operator-entered editions: ingestion_method stays 'admin_manual'."
        ),
      source_url: z
        .string()
        .url()
        .optional()
        .describe("Page this edition was found on. Does not change ingestion_method by itself."),
      source_name: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .transform(decodeHtmlEntities)
        .optional()
        .describe(
          "Name of the source we cite, e.g. the organizer's domain. Defaults to source_label, else 'series-occurrence'. Does not change ingestion_method."
        ),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [{ type: "text", text: "MAIN_APP_URL or INTERNAL_API_KEY not configured." }],
          isError: true,
        };
      }
      // OPE-1839 — the label says HOW the edition was found, so it alone sets
      // ingestion_method, through suggest_event's classifier. Without one the
      // route's default (admin_manual) stands, even when a URL is given: an
      // operator pasting a link is not a scrape.
      const { source_label: sourceLabel, ...rest } = params;
      const body = sourceLabel
        ? {
            ...rest,
            source_name: params.source_name ?? sourceLabel,
            ingestion_method: classifySource(sourceLabel, params.source_url).ingestionMethod,
          }
        : rest;
      const unrecognised = unrecognisedSourceLabel(sourceLabel, params.source_url);
      // The service binding, not the public URL: from the `mmatf_` token path a
      // public fetch to our own zone returned 522 (OPE-1823).
      const res = await mainAppFetch(env, "/api/admin/occurrences/create", "fetch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !data) {
        const err =
          (data?.error as string | undefined) ?? `create_occurrence failed: HTTP ${res.status}`;
        return { content: [{ type: "text", text: err }], isError: true };
      }
      return {
        content: [
          jsonContent(
            unrecognised && data.created
              ? {
                  ...data,
                  warnings: {
                    source_label_unrecognised: `source_label "${unrecognised.label}" is not a known provenance label; ingestion_method fell back to "${unrecognised.fellBackTo}".`,
                  },
                }
              : data
          ),
        ],
      };
    }
  );
}
