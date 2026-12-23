/**
 * OPE-1625 piece 4 — `get_test_submission_metrics`: the internal measures of
 * test submissions John approved on 2026-12-22 (tests per channel, tests
 * followed by a real submission within 7 days, the most common problems).
 *
 * Read-only. The numbers come from `computeTestSubmissionMetrics`
 * (@takemetothefair/utils), so any other reader computes the same values.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { and, gte, isNull, notInArray, or } from "drizzle-orm";
import { computeTestSubmissionMetrics } from "@takemetothefair/utils";
import { jsonContent } from "../helpers.js";
import { events, testSubmissionRuns } from "../schema.js";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";

/**
 * Ways an event gets created that are NOT an organizer's own submission. A
 * follow-up only counts a row the organizer could have sent; NULL (the promoter
 * portal and API today) is kept.
 */
export const NOT_A_SUBMISSION = [
  "discovery",
  "web_research",
  "auto_rollover",
  "direct_scrape",
  "aggregator_import",
  "admin_manual",
];

export function registerTestSubmissionTools(
  server: McpServer,
  db: Db,
  auth: AuthContext,
  opts: { now?: () => Date } = {}
) {
  if (auth.role !== "ADMIN") return;
  const now = opts.now ?? (() => new Date());

  server.tool(
    "get_test_submission_metrics",
    'OPE-1625 — internal measures of organizers\' TEST submissions (nothing is published by a test): tests per channel (preview_form = the Preview button, check_calendar = Check my calendar, api_dry_run = promoter API dry run or test key, email = the [TEST] email route, prefill = the "Start from a flyer or link" box), how many were followed by a real submission within 7 days (same promoter, same source domain, or same event name; an association, not proof of cause; only tests ≥7 days old count, younger ones are follow_up_pending), and the most common problems the reports raised. Stores and returns no personal data. Read-only.',
    { days: z.number().int().min(1).max(180).default(30) },
    async (p) => {
      const until = now();
      const since = new Date(until.getTime() - p.days * 86_400_000);
      const runs = await db
        .select({
          channel: testSubmissionRuns.channel,
          createdAt: testSubmissionRuns.createdAt,
          promoterId: testSubmissionRuns.promoterId,
          sourceDomain: testSubmissionRuns.sourceDomain,
          problemCodes: testSubmissionRuns.problemCodes,
          nameKeys: testSubmissionRuns.nameKeys,
          items: testSubmissionRuns.items,
        })
        .from(testSubmissionRuns)
        .where(gte(testSubmissionRuns.createdAt, since));
      const real =
        runs.length === 0
          ? []
          : await db
              .select({
                createdAt: events.createdAt,
                name: events.name,
                promoterId: events.promoterId,
                sourceDomain: events.sourceDomain,
              })
              .from(events)
              .where(
                and(
                  gte(events.createdAt, since),
                  isNull(events.mergedInto),
                  or(
                    isNull(events.ingestionMethod),
                    notInArray(events.ingestionMethod, NOT_A_SUBMISSION)
                  )
                )
              );
      return {
        content: [jsonContent(computeTestSubmissionMetrics(runs, real, since, until))],
      };
    }
  );
}
