/**
 * OPE-1830 — `merge_series`: join two `event_series` rows that are one fair.
 *
 * Nine of the top 300 fairs of 2026 had their 2027 edition under a second
 * series, so the two years were not linked and the hub showed one of them.
 * `create_series` only attaches events with no series, and `merge_events` joins
 * two copies of one edition; nothing joined two series.
 *
 * ── The duplicate row is deleted, not kept as a tombstone ────────────────
 *
 * `series_slug_history.series_id` is ON DELETE CASCADE, so a series is normally
 * kept to protect its redirects. Here every history row is moved to the KEEPER
 * first, in the same batch, so the delete cascades onto nothing. The old hub
 * URL, its /<year> URLs and any earlier retired slug all go to the keeper in
 * one hop (src/middleware.ts walks the history on a miss).
 *
 * ── What it refuses (writes nothing) ─────────────────────────────────────
 *
 *   - the two series both hold a live edition of one year (annual), or rows with
 *     the same edition key: those are two copies of an edition, which is
 *     merge_events' job, and joining would put two rows on one URL
 *   - one series is annual and the other multi-edition
 *   - the duplicate's slug is already a retired slug of some third series
 *
 * DRY RUN BY DEFAULT. ⚠️ Applying retires a live hub URL, so a live merge needs
 * John's approval, like the first live rename (OPE-1541 notes).
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, eq, inArray, or } from "drizzle-orm";
import { getVenueZoneYear } from "@takemetothefair/datetime";
import {
  adminActions,
  eventSeries,
  events,
  pendingSearchPings,
  seriesEditionRedirects,
  seriesSlugHistory,
  seriesVenuePeriods,
} from "../schema.js";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";
import { jsonContent } from "../helpers.js";

/**
 * Every table with a foreign key to `event_series`, and all of them are moved
 * below. A test compares this with the schema, so a new one fails until it is
 * handled here: the delete would otherwise cascade it away or null it.
 */
export const SERIES_CHILD_TABLES = [
  "events",
  "series_edition_redirects",
  "series_slug_history",
  "series_venue_periods",
] as const;

/** Keeper fields filled from the duplicate when the keeper has none. */
const FILL = ["venueId", "promoterId", "recurrenceRule", "description", "imageUrl"] as const;

export interface MergeEdition {
  slug: string;
  status: string;
  startDate: Date | null;
  editionKey: string | null;
  mergedInto: string | null;
}

/** Pure: the editions the two series both hold. Non-empty means refuse. */
export function clashingEditions(
  keeper: readonly MergeEdition[],
  duplicate: readonly MergeEdition[],
  mode: string
): string[] {
  const clashes: string[] = [];
  // A REJECTED row or tombstone holds no public page, so it cannot clash on
  // YEAR. The edition-key index does not know that, so keys are compared on all.
  const live = (e: MergeEdition) => e.status !== "REJECTED" && !e.mergedInto;
  for (const d of duplicate) {
    for (const k of keeper) {
      if (d.editionKey && d.editionKey === k.editionKey) {
        clashes.push(`${k.slug} and ${d.slug} are both edition ${d.editionKey}`);
      } else if (mode !== "multi" && live(d) && live(k) && d.startDate && k.startDate) {
        const year = getVenueZoneYear(d.startDate);
        if (year === getVenueZoneYear(k.startDate))
          clashes.push(`${k.slug} and ${d.slug} are both ${year}`);
      }
    }
  }
  return clashes;
}

export interface MergeSeriesArgs {
  keeper_series_id: string;
  duplicate_series_id: string;
  reason: string;
  dry_run?: boolean;
}

export type MergeSeriesResult = Record<string, unknown> & { applied: boolean };

/** The tool body, exported for tests. Reports a refusal; never throws on one. */
export async function handleMergeSeries(
  db: Db,
  auth: Pick<AuthContext, "userId">,
  args: MergeSeriesArgs
): Promise<MergeSeriesResult> {
  const keeperId = args.keeper_series_id;
  const dupId = args.duplicate_series_id;
  if (keeperId === dupId) return { applied: false, error: "same_series" };
  const found = await db
    .select()
    .from(eventSeries)
    .where(inArray(eventSeries.id, [keeperId, dupId]));
  const keeper = found.find((s) => s.id === keeperId);
  const dup = found.find((s) => s.id === dupId);
  if (!keeper || !dup)
    return { applied: false, error: "series_not_found", series_id: keeper ? dupId : keeperId };

  const editions = (seriesId: string) =>
    db
      .select({
        id: events.id,
        slug: events.slug,
        status: events.status,
        startDate: events.startDate,
        editionKey: events.editionKey,
        mergedInto: events.mergedInto,
      })
      .from(events)
      .where(eq(events.seriesId, seriesId));
  const [keeperEvents, dupEvents, dupHistory, dupPeriods, slugTaken] = await Promise.all([
    editions(keeperId),
    editions(dupId),
    db.select().from(seriesSlugHistory).where(eq(seriesSlugHistory.seriesId, dupId)),
    db
      .select({ id: seriesVenuePeriods.id })
      .from(seriesVenuePeriods)
      .where(eq(seriesVenuePeriods.seriesId, dupId)),
    db
      .select({ seriesId: seriesSlugHistory.seriesId })
      .from(seriesSlugHistory)
      .where(eq(seriesSlugHistory.oldSlug, dup.canonicalSlug)),
  ]);

  const problems = clashingEditions(keeperEvents, dupEvents, keeper.editionMode);
  if (keeper.editionMode !== dup.editionMode)
    problems.push(
      `edition modes differ (keeper ${keeper.editionMode}, duplicate ${dup.editionMode}): align them with set_series_edition_mode first`
    );
  const third = slugTaken.find((r) => r.seriesId !== keeperId && r.seriesId !== dupId);
  if (third) problems.push(`"${dup.canonicalSlug}" is a retired slug of series ${third.seriesId}`);

  const fills = Object.fromEntries(
    FILL.filter((f) => keeper[f] == null && dup[f] != null).map((f) => [f, dup[f]])
  );
  const warnings: string[] = [];
  if (keeper.venueId && dup.venueId && keeper.venueId !== dup.venueId)
    warnings.push("the two series have different venues: confirm this is one fair that moved");
  if (keeper.promoterId && dup.promoterId && keeper.promoterId !== dup.promoterId)
    warnings.push("the two series have different promoters: the keeper's stays");

  const dryRun = args.dry_run !== false;
  const list = (rows: typeof dupEvents) =>
    rows.map((e) => ({
      slug: e.slug,
      status: e.status,
      starts: e.startDate?.toISOString().slice(0, 10) ?? null,
    }));
  const summary = {
    keeper: { id: keeperId, slug: keeper.canonicalSlug, name: keeper.name },
    duplicate: { id: dupId, slug: dup.canonicalSlug, name: dup.name },
    keeper_editions: list(keeperEvents),
    editions_moved: list(dupEvents),
    venue_periods_moved: dupPeriods.length,
    redirect: `${dup.canonicalSlug} → ${keeper.canonicalSlug}`,
    earlier_slugs_repointed: dupHistory.map((h) => h.oldSlug),
    keeper_fields_filled: fills,
    warnings,
    problems,
  };
  if (problems.length > 0 || dryRun) return { applied: false, dry_run: dryRun, ...summary };

  const now = new Date();
  const actor = auth.userId ?? null;
  const ping = (entitySlug: typeof keeper.canonicalSlug) =>
    db.insert(pendingSearchPings).values({
      entityType: "event", // the hub lives at /events/<slug>, the events URL kind
      entityId: keeperId,
      entitySlug,
      action: "update",
      queuedAt: now,
    });
  const stmts = [
    db.update(events).set({ seriesId: keeperId }).where(eq(events.seriesId, dupId)),
    db
      .update(seriesVenuePeriods)
      .set({ seriesId: keeperId })
      .where(eq(seriesVenuePeriods.seriesId, dupId)),
    // OPE-1943 — an edition moved out of the duplicate keeps its old URL: the
    // retired slug walks to /events/<keeper>/<segment>, where the keeper's own
    // row answers. A keeper row for the same segment wins (PK series+segment).
    db
      .delete(seriesEditionRedirects)
      .where(
        and(
          eq(seriesEditionRedirects.seriesId, dupId),
          inArray(
            seriesEditionRedirects.segment,
            db
              .select({ s: seriesEditionRedirects.segment })
              .from(seriesEditionRedirects)
              .where(eq(seriesEditionRedirects.seriesId, keeperId))
          )
        )
      ),
    db
      .update(seriesEditionRedirects)
      .set({ seriesId: keeperId })
      .where(eq(seriesEditionRedirects.seriesId, dupId)),
    // Rows about either live slug would become loops or break the insert below.
    db
      .delete(seriesSlugHistory)
      .where(
        and(
          or(eq(seriesSlugHistory.seriesId, keeperId), eq(seriesSlugHistory.seriesId, dupId)),
          or(
            eq(seriesSlugHistory.oldSlug, dup.canonicalSlug),
            eq(seriesSlugHistory.oldSlug, keeper.canonicalSlug)
          )
        )
      ),
    db
      .update(seriesSlugHistory)
      .set({ seriesId: keeperId, newSlug: keeper.canonicalSlug })
      .where(eq(seriesSlugHistory.seriesId, dupId)),
    db.insert(seriesSlugHistory).values({
      seriesId: keeperId,
      oldSlug: dup.canonicalSlug,
      newSlug: keeper.canonicalSlug,
      changedAt: now,
      changedBy: actor,
    }),
    db
      .update(eventSeries)
      .set({ ...fills, updatedAt: now })
      .where(eq(eventSeries.id, keeperId)),
    // Last: by now nothing refers to it.
    db.delete(eventSeries).where(eq(eventSeries.id, dupId)),
    db.insert(adminActions).values({
      id: crypto.randomUUID(),
      action: "series.merge",
      actorUserId: actor,
      targetType: "event_series",
      targetId: keeperId,
      // Enough to undo by hand: the deleted row and every id that moved.
      payloadJson: JSON.stringify({
        duplicate: dup,
        event_ids: dupEvents.map((e) => e.id),
        venue_period_ids: dupPeriods.map((p) => p.id),
        slug_history: dupHistory,
        keeper_fields_filled: Object.keys(fills),
        reason: args.reason,
      }),
      createdAt: now,
    }),
    ping(keeper.canonicalSlug),
    ping(dup.canonicalSlug),
  ];
  await db.batch(stmts as unknown as Parameters<typeof db.batch>[0]);

  // Read back the stored fact.
  const after = await editions(keeperId);
  return {
    applied: true,
    dry_run: false,
    ...summary,
    keeper_editions_after: list(after),
  };
}

export function registerMergeSeriesTool(server: McpServer, db: Db, auth: AuthContext) {
  if (auth.role !== "ADMIN") return;

  server.tool(
    "merge_series",
    [
      "Join two event series that are the same fair, e.g. when the 2026 and 2027 editions",
      "were filed under separate series. Moves every edition, venue period and retired slug",
      "to the keeper, then removes the duplicate series, in one atomic batch. The old hub",
      "URL and its /<year> URLs 301 to the keeper's. Keeper fields stay; its empty venue,",
      "promoter, recurrence, description and image are filled from the duplicate. Refuses,",
      "writing nothing, when both series hold the same year or edition key (use merge_events",
      "on those two rows first) or when their edition modes differ. It does not judge whether",
      "the two are one fair: read `warnings` and both edition lists. DRY RUN by default:",
      "pass dry_run:false to apply. Applying retires a public URL. Audited (series.merge).",
    ].join(" "),
    {
      keeper_series_id: z.string().min(1).describe("event_series id to keep."),
      duplicate_series_id: z.string().min(1).describe("event_series id to fold into it."),
      reason: z.string().min(1).max(500).describe("Why. Recorded in admin_actions."),
      dry_run: z.boolean().optional().describe("Default true: return the plan, write nothing."),
    },
    async (params) => {
      const result = await handleMergeSeries(db, auth, params);
      return {
        content: [jsonContent(result)],
        ...(result.error ? { isError: true } : {}),
      };
    }
  );
}
