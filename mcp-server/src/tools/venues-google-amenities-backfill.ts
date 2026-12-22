/**
 * OPE-1480 — `venues_google_amenities_backfill`: run the Google accessibility +
 * parking backfill (`POST /api/admin/venues/google-amenities-backfill`) from MCP.
 *
 * The route shipped in #1648 behind X-Internal-Key, and the only holders of that
 * key are the two Workers — so the backfill John approved on 2026-12-22
 * ("upcoming", ≤120 calls / $3) had no way to be run by an agent. This is a thin
 * proxy, same shape as `venues_geocode`.
 *
 * Safe by default: `dry_run` defaults to TRUE in the tool AND in the route, and a
 * dry run makes no Google call — it reports the candidate count (= the number of
 * Places calls a real run would make). Writes never blank existing data and log
 * before/after to admin_actions (see the route).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mainAppBindingRequest } from "../main-app-fetch.js";
import { z } from "zod";
import { jsonContent } from "../helpers.js";
import type { AuthContext } from "../auth.js";
import { internalKeyToSend } from "@takemetothefair/utils";

interface Env {
  MAIN_APP?: { fetch: typeof fetch };
  MAIN_APP_URL?: string;
  INTERNAL_API_KEY?: string;
}

export function registerVenuesGoogleAmenitiesBackfillTool(
  server: McpServer,
  auth: AuthContext,
  env?: Env
) {
  if (auth.role !== "ADMIN") return;

  server.tool(
    "venues_google_amenities_backfill",
    "Fill venues.accessibility / venues.parking from Google Places for venues that have a " +
      "google_place_id but no stored value. dry_run defaults to TRUE: it makes NO Google call and " +
      "returns the candidate count (= Places calls a real run would make, each billed). Pass " +
      "dry_run:false to write. scope 'upcoming' limits it to venues behind an APPROVED event that has " +
      "not ended. Pages of up to 50: pass the response's next_after back as `after` until it is null. " +
      "Never replaces existing data with an empty answer; every write is logged to admin_actions. Admin only.",
    {
      dry_run: z
        .boolean()
        .optional()
        .default(true)
        .describe("Default true: count candidates, call nothing. false = real run (Places calls)."),
      scope: z
        .enum(["all", "upcoming"])
        .optional()
        .describe("'upcoming' = venues behind an APPROVED, not-yet-ended event. Default all."),
      limit: z.number().int().min(1).max(50).optional().describe("Venues this page (cap 50)."),
      after: z.string().optional().describe("Resume after this venue id (previous next_after)."),
      refetch_empty: z
        .boolean()
        .optional()
        .describe("Also re-ask Google for columns holding '{}' (Google had none last time)."),
    },
    async (params) => {
      if (!env?.MAIN_APP_URL || !env?.INTERNAL_API_KEY) {
        return {
          content: [
            jsonContent({
              error: "MAIN_APP_URL + INTERNAL_API_KEY must be configured on the MCP Worker.",
            }),
          ],
          isError: true,
        };
      }
      let response: Response;
      try {
        const url = `${env.MAIN_APP_URL}/api/admin/venues/google-amenities-backfill`;
        const init: RequestInit = {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Key": internalKeyToSend(env, env.INTERNAL_API_KEY),
          },
          body: JSON.stringify({
            dry_run: params.dry_run !== false,
            scope: params.scope ?? undefined,
            limit: params.limit ?? undefined,
            after: params.after ?? undefined,
            refetch_empty: params.refetch_empty ?? undefined,
          }),
        };
        response = env.MAIN_APP
          ? await env.MAIN_APP.fetch(mainAppBindingRequest(url, init))
          : await fetch(url, init);
      } catch (err) {
        return {
          content: [
            jsonContent({
              error: "main_app_fetch_failed",
              detail: err instanceof Error ? err.message : "unknown",
            }),
          ],
          isError: true,
        };
      }
      const text = await response.text();
      if (!response.ok) {
        return {
          content: [jsonContent({ error: "backfill_failed", status: response.status, body: text })],
          isError: true,
        };
      }
      try {
        return { content: [jsonContent(JSON.parse(text))] };
      } catch {
        return { content: [jsonContent({ error: "bad_response", body: text })], isError: true };
      }
    }
  );
}
