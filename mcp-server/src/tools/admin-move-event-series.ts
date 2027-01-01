/**
 * OPE-1941 — `move_event_to_series`: put ONE edition into a different series.
 *
 * The OPE-1834 step-4 cleanup ended with two rows no tool could place:
 *   - `concord-shriners-gun-show-2027` (November) sat in the JANUARY show's
 *     series. `create_series` never re-parents, `update_event` has no series
 *     field, and `merge_series` refuses (both series hold a 2026 row — and it is
 *     right to: January and November are two shows).
 *   - `maine-pottery-tour-2027` had no series at all and no venue, so
 *     `create_series` refused it.
 * Both took a hand-written `UPDATE events SET series_id=…` on prod D1.
 *
 * This tool is that UPDATE with the checks around it. It also takes an event
 * with NO series, so it doubles as "attach this row to that exact series" when
 * the name+venue resolver cannot find it.
 *
 * ── What it refuses (writes nothing) ─────────────────────────────────────
 *
 *   - the event is a merge tombstone (`merged_into` set)
 *   - the target series already holds a live edition of the same year (annual)
 *     or the same edition key: that is two copies of one edition, which is
 *     `merge_events`' job. Uses merge_series' own `clashingEditions`, so the two
 *     tools agree on what a clash is.
 *   - the target is a multi-edition series and the event has no edition key
 *     (it would have no URL under that hub)
 *
 * Moving the last edition out of a series leaves it empty. That is reported,
 * not acted on: removing a series is `merge_series`' job.
 *
 * DRY RUN BY DEFAULT: both series' editions before and after. `dry_run:false`
 * moves the row in one batch (one transaction; OPE-1943) with its field-history
 * row, an `admin_actions` row
 * (`event.move_series`) and search pings for both hubs, reads the stored
 * series_id back, then purges the event page and both hub pages.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import { buildFieldHistoryRows } from "@takemetothefair/db-schema/field-history";
import {
  adminActions,
  entityFieldHistory,
  eventSeries,
  events,
  pendingSearchPings,
  seriesEditionRedirects,
} from "../schema.js";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";
import { occurrencePath, parseOccurrenceSegment, resolveOccurrence } from "@takemetothefair/utils";
import { PUBLIC_EVENT_STATUSES } from "@takemetothefair/constants";
import { jsonContent } from "../helpers.js";
import { clashingEditions } from "./admin-merge-series.js";
import { purgeEdgePages, purgeInputFor, type PagePurgeBinding } from "../edge-purge.js";

export interface MoveEventToSeriesArgs {
  event_id: string;
  target_series_id: string;
  reason: string;
  dry_run?: boolean;
}

export type MoveEventToSeriesResult = Record<string, unknown> & { applied: boolean };

type PurgeEnv = { APP_PAGE_CACHE?: PagePurgeBinding; DB?: D1Database };

/** The tool body, exported for tests. Reports a refusal; never throws on one. */
export async function handleMoveEventToSeries(
  db: Db,
  auth: Pick<AuthContext, "userId">,
  args: MoveEventToSeriesArgs,
  env?: PurgeEnv
): Promise<MoveEventToSeriesResult> {
  const [event] = await db
    .select({
      id: events.id,
      slug: events.slug,
      name: events.name,
      status: events.status,
      seriesId: events.seriesId,
      mergedInto: events.mergedInto,
      startDate: events.startDate,
      editionKey: events.editionKey,
    })
    .from(events)
    .where(eq(events.id, args.event_id));
  if (!event) return { applied: false, error: "event_not_found", event_id: args.event_id };

  const [target] = await db
    .select()
    .from(eventSeries)
    .where(eq(eventSeries.id, args.target_series_id));
  if (!target)
    return { applied: false, error: "series_not_found", series_id: args.target_series_id };

  const sourceId = event.seriesId;
  const [source] = sourceId
    ? await db.select().from(eventSeries).where(eq(eventSeries.id, sourceId))
    : [];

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
  const list = (rows: Awaited<ReturnType<typeof editions>>) =>
    rows.map((e) => ({
      slug: e.slug,
      status: e.status,
      starts: e.startDate?.toISOString().slice(0, 10) ?? null,
    }));
  const seriesInfo = (s: typeof target | undefined) =>
    s ? { id: s.id, slug: s.canonicalSlug, name: s.name, edition_mode: s.editionMode } : null;

  const eventInfo = {
    id: event.id,
    slug: event.slug,
    status: event.status,
    starts: event.startDate?.toISOString().slice(0, 10) ?? null,
  };

  if (sourceId === target.id) {
    return {
      applied: false,
      no_op: true,
      dry_run: args.dry_run !== false,
      message: `${event.slug} is already in target series ${target.canonicalSlug}`,
      event: eventInfo,
      target: seriesInfo(target),
      target_editions: list(await editions(target.id)),
    };
  }

  const [targetEvents, sourceEvents] = await Promise.all([
    editions(target.id),
    sourceId ? editions(sourceId) : Promise.resolve([]),
  ]);

  const problems: string[] = [];
  if (event.mergedInto)
    problems.push(
      `${event.slug} is a merge tombstone (merged into ${event.mergedInto}); move the keeper instead`
    );
  const clashes = clashingEditions(targetEvents, [event], target.editionMode);
  const clashSlugs = targetEvents
    .filter((t) => clashes.some((c) => c.startsWith(`${t.slug} and `)))
    .map((t) => t.slug);
  if (clashes.length > 0)
    problems.push(
      ...clashes.map(
        (c) =>
          `target series already has this edition: ${c}. If they are the same edition, use merge_events on the two rows`
      )
    );
  // The hub URL /events/<series-slug> is resolved by EVENT slug first
  // (src/middleware.ts): its clean-slug member renders the landing because the
  // slug equals its own series' slug. Moved out, that URL would 301 to the
  // target series' year page and the source hub would be unreachable.
  if (source && event.slug === source.canonicalSlug)
    problems.push(
      `${event.slug} carries its source series' hub URL (/events/${source.canonicalSlug}); moving it would redirect that hub to the target series. Rename the event slug first, or rename the series with update_series`
    );
  if (target.editionMode === "multi" && !event.editionKey)
    problems.push(
      `target series is multi-edition and ${event.slug} has no edition_key, so it would have no URL under that hub`
    );

  const sourceAfter = sourceEvents.filter((e) => e.id !== event.id);
  // The edition's current canonical URL under the source hub (shared helper:
  // the UTC year of start_date, as `occurrenceYear` and the [year] page resolver
  // both compute it, or the edition key on a multi series).
  const oldPath = source
    ? occurrencePath(source.canonicalSlug, event.startDate, {
        editionMode: source.editionMode,
        editionKey: event.editionKey,
      })
    : null;
  // OPE-1943 — the move records that URL, and the middleware 301s it to the
  // edition's new home while the source series has no edition there.
  // Only when that URL actually showed THIS edition before the move: in the
  // misfiling case the source's year URL resolves to its own (earliest) edition
  // of that year, and a row pointing elsewhere would hijack it the day that
  // edition stops being public.
  const lastSegment = oldPath ? oldPath.slice(oldPath.lastIndexOf("/") + 1) : null;
  const parsedOld = lastSegment ? parseOccurrenceSegment(lastSegment) : null;
  const publicSource = sourceEvents.filter(
    (e) => (PUBLIC_EVENT_STATUSES as readonly string[]).includes(e.status) && !e.mergedInto
  );
  const oldSegment =
    source &&
    parsedOld &&
    resolveOccurrence(source.canonicalSlug, source.editionMode, publicSource, parsedOld)?.occurrence
      .id === event.id
      ? lastSegment
      : null;
  // OPE-1943 — the edition's URL under the target, pinged once the move lands.
  const newPath = occurrencePath(target.canonicalSlug, event.startDate, {
    editionMode: target.editionMode,
    editionKey: event.editionKey,
  });
  const warnings: string[] = [];
  const summary = {
    event: eventInfo,
    source: seriesInfo(source),
    target: seriesInfo(target),
    source_editions_before: list(sourceEvents),
    source_editions_after: list(sourceAfter),
    target_editions_before: list(targetEvents),
    target_editions_after: list([...targetEvents, event]),
    source_left_empty: sourceId ? sourceAfter.length === 0 : false,
    ...(clashSlugs.length ? { clashing_editions: clashSlugs } : {}),
    // OPE-1943 — the edition's former URL; the move keeps it as a 301.
    old_url_redirect: oldSegment ? oldPath : null,
    new_url: newPath,
    warnings,
    problems,
  };
  const dryRun = args.dry_run !== false;
  if (problems.length > 0 || dryRun) return { applied: false, dry_run: dryRun, ...summary };

  const now = new Date();
  const nowSecs = Math.floor(now.getTime() / 1000); // timestamp-mode columns store seconds
  const actor = auth.userId ?? "mcp:unknown";
  const requestId = crypto.randomUUID();
  // Guarded on the series the row had when we read it, so a concurrent move
  // makes this a no-op rather than overwriting it.
  const guard = sourceId ? eq(events.seriesId, sourceId) : isNull(events.seriesId);
  const pre = and(eq(events.id, event.id), guard);
  // OPE-1943 — ONE batch (one transaction). Every audit row is an INSERT …
  // SELECT … FROM events WHERE <the UPDATE's own predicate>, placed BEFORE the
  // UPDATE so it reads the same pre-state: the move and its audit land together
  // or not at all, and a lost race writes neither (the tentative-autopromote
  // pattern). They are query BUILDERS, never `db.run(sql…)`, which is eager on
  // the sync test driver and would execute outside the batch.
  const v = (value: unknown, column: string) =>
    (value === null || value === undefined ? sql`NULL` : sql`${value}`).as(column);
  const guardedFrom = <T extends Record<string, unknown>>(fields: T) =>
    db
      .select(fields as never)
      .from(events)
      .where(pre);
  const historyInserts = buildFieldHistoryRows({
    table: events,
    entityType: "event",
    entityId: event.id,
    before: { seriesId: sourceId },
    patch: { seriesId: target.id },
    actor,
    source: "mcp:move_event_to_series",
    requestId,
    at: now,
  }).map((r) =>
    db.insert(entityFieldHistory).select(
      guardedFrom({
        id: v(crypto.randomUUID(), "id"),
        entityType: v(r.entityType, "entity_type"),
        entityId: v(r.entityId, "entity_id"),
        field: v(r.field, "field"),
        oldValue: v(r.oldValue, "old_value"),
        newValue: v(r.newValue, "new_value"),
        actor: v(r.actor, "actor"),
        source: v(r.source, "source"),
        requestId: v(r.requestId, "request_id"),
        changedAt: v(nowSecs, "changed_at"),
      })
    )
  );
  // `slug` is the path under /events/: a hub slug, or `<series>/<year|key>`
  // (the flush builds https://…/events/<slug> verbatim).
  const ping = (entityId: string, slug: string) =>
    db.insert(pendingSearchPings).select(
      guardedFrom({
        id: v(crypto.randomUUID(), "id"),
        entityType: v("event", "entity_type"), // hubs live at /events/<slug>
        entityId: v(entityId, "entity_id"),
        entitySlug: v(slug, "entity_slug"),
        action: v("update", "action"),
        queuedAt: v(nowSecs, "queued_at"),
        flushedAt: v(null, "flushed_at"),
        flushedBatchId: v(null, "flushed_batch_id"),
      })
    );
  const stmts = [
    ...historyInserts,
    db.insert(adminActions).select(
      guardedFrom({
        id: v(crypto.randomUUID(), "id"),
        action: v("event.move_series", "action"),
        actorUserId: v(auth.userId ?? null, "actor_user_id"),
        targetType: v("event", "target_type"),
        targetId: v(event.id, "target_id"),
        payloadJson: v(
          JSON.stringify({
            from_series_id: sourceId,
            to_series_id: target.id,
            event_slug: event.slug,
            source_left_empty: summary.source_left_empty,
            reason: args.reason,
          }),
          "payload_json"
        ),
        createdAt: v(nowSecs, "created_at"),
      })
    ),
    ping(target.id, target.canonicalSlug),
    ...(source ? [ping(source.id, source.canonicalSlug)] : []),
    ...(newPath ? [ping(event.id, newPath.slice("/events/".length))] : []),
    ...(source && oldSegment
      ? [
          db
            .insert(seriesEditionRedirects)
            .select(
              guardedFrom({
                seriesId: v(source.id, "series_id"),
                segment: v(oldSegment, "segment"),
                eventId: v(event.id, "event_id"),
                createdAt: v(nowSecs, "created_at"),
              })
            )
            .onConflictDoUpdate({
              target: [seriesEditionRedirects.seriesId, seriesEditionRedirects.segment],
              set: {
                eventId: sql`excluded.event_id`,
                createdAt: sql`excluded.created_at`,
              },
            }),
        ]
      : []),
    // OPE-1943 — both hubs' validators read the series stamp, so a browser's
    // cached hub revalidates. Guarded like the rest; before the events UPDATE.
    db
      .update(eventSeries)
      .set({ updatedAt: now })
      .where(
        and(
          inArray(eventSeries.id, source ? [source.id, target.id] : [target.id]),
          exists(
            db
              .select({ one: sql`1` })
              .from(events)
              .where(pre)
          )
        )
      ),
    db.update(events).set({ seriesId: target.id, updatedAt: now }).where(pre),
  ];
  await db.batch(stmts as unknown as Parameters<typeof db.batch>[0]);

  // Read back the stored fact.
  const [after] = await db
    .select({ seriesId: events.seriesId })
    .from(events)
    .where(eq(events.id, event.id));
  const moved = after?.seriesId === target.id;

  const purge =
    env && moved
      ? await purgeEdgePages(
          env,
          purgeInputFor("event", [event.slug, target.canonicalSlug, source?.canonicalSlug], {
            listings: false,
          }),
          "move_event_to_series"
        )
      : null;

  return {
    applied: moved,
    dry_run: false,
    ...summary,
    ...(moved
      ? {}
      : {
          problems: [
            `series_id read back as ${after?.seriesId ?? "null"}, not ${target.id}: the row changed between read and write`,
          ],
        }),
    target_editions_after: list(await editions(target.id)),
    page_purge: purge,
    ...(summary.source_left_empty
      ? {
          note: `source series ${source?.canonicalSlug} now has no editions; fold or remove it with merge_series if it is the same fair`,
        }
      : {}),
  };
}

export function registerMoveEventToSeriesTool(
  server: McpServer,
  db: Db,
  auth: AuthContext,
  env?: PurgeEnv
) {
  if (auth.role !== "ADMIN") return;

  server.tool(
    "move_event_to_series",
    [
      "Move ONE edition (event row) into a different event series, or attach an event that",
      "has no series to a specific one. Use when a row sits in the wrong series (e.g. a",
      "November show filed under the January show's series) and merge_series does not apply",
      "because the two series are different fairs. Refuses, writing nothing: a merge",
      "tombstone; a target series that already holds a live edition of the same year or the",
      "same edition key (returns that slug; use merge_events if they are one edition); a",
      "multi-edition target when the event has no edition_key. Reports, and does not remove,",
      "a source series left with no editions. DRY RUN by default: returns both series'",
      "editions before and after; pass dry_run:false to apply. Audited (event.move_series).",
    ].join(" "),
    {
      event_id: z.string().min(1).describe("The event (edition) to move."),
      target_series_id: z.string().min(1).describe("event_series id to move it into."),
      reason: z.string().min(1).max(500).describe("Why. Recorded in admin_actions."),
      dry_run: z.boolean().optional().describe("Default true: return the plan, write nothing."),
    },
    async (params) => {
      const result = await handleMoveEventToSeries(db, auth, params, env);
      return {
        content: [jsonContent(result)],
        ...(result.error ? { isError: true } : {}),
      };
    }
  );
}
