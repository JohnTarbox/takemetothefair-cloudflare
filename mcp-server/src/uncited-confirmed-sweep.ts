/**
 * OPE-2024 — a daily safety net for the dates_confirmed gate.
 *
 * OPE-1200's gate works where it runs: every row set to confirmed through
 * `update_event` since 2026-11-21 carries a date citation. New uncited rows
 * still arrived by routes it doesn't cover: direct D1 inserts (the column's DDL
 * default is still `true`), the promoter portal (cited from OPE-2024 on), and
 * a lifecycle RESCHEDULED (gated from OPE-2024 on). Closing every writer is not
 * enough on its own, because the next writer nobody gated is the one that leaks.
 *
 * Daily: every not-yet-over APPROVED or TENTATIVE row (both render a public
 * page) that claims `dates_confirmed = 1` with NO active start_date or end_date
 * citation is set to `dates_confirmed = 0`. This is the same population
 * `src/lib/uncited-confirmed-dates.ts` counts for the alert, so the sweep drives
 * that count to zero and the two never disagree about which rows are wrong.
 *
 * Any active date citation exempts a row, organizer-entered ones included: the
 * promoter portal now records the organizer as the source of its dates
 * (`user_submitted`, `submission://promoter-portal/<id>`). This sweep asks "did
 * anyone state these dates?", not the stricter OPE-1200 question of whether the
 * source can CONFIRM them; that stays the write gate's job.
 *
 * ## Dry run until John flips it
 *
 * The ticket's STOP: John sees the list before the first live run. So the sweep
 * writes only when `tunable_thresholds.uncited_confirmed_sweep_live` is exactly
 * 1 (seeded 0 in drizzle/0471). Missing, malformed or unreadable means DRY RUN:
 * this fails closed to not writing. A dry run still records its run row, with
 * the slugs it WOULD change, so the list John approves is the sweep's own output.
 *
 * ## Bulk-mutation discipline (docs/bulk-mutation-discipline.md)
 *
 * - Single writer: one daily cron entry.
 * - Idempotent: the UPDATE re-checks "still confirmed AND still uncited", so a
 *   re-run changes nothing and a citation added meanwhile wins.
 * - Read-back: `.returning()` counts only rows that actually changed.
 * - Rollback: one `admin_actions` row per change (set them back from that list),
 *   plus the field-history row.
 * - Bounded: at most MAX_WRITES_PER_RUN per day; the rest wait for tomorrow and
 *   the run row says how many.
 */
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import {
  buildFieldHistoryRows,
  recordFieldHistory,
  systemActor,
} from "@takemetothefair/db-schema/field-history";
import { adminActions, events, tunableThresholds } from "./schema.js";
import { getDb, type Db } from "./db.js";
import type { Env } from "./index.js";
import { logError } from "./logger.js";

export const UNCITED_SWEEP_LIVE_KEY = "uncited_confirmed_sweep_live";
export const UNCITED_SWEEP_RUN_ACTION = "event.uncited_confirmed_sweep";
export const UNCITED_SWEEP_DOWNGRADE_ACTION = "event.dates_confirmed_downgraded_uncited";
export const MAX_WRITES_PER_RUN = 200;
/** How many candidate slugs a run row carries, so the payload stays small. */
const MAX_IDS_IN_RUN_ROW = 200;

/** Live only on an explicit 1. Anything else, including a read error, is a dry run. */
export async function loadUncitedSweepLive(db: Db): Promise<boolean> {
  try {
    const [t] = await db
      .select({ value: tunableThresholds.value })
      .from(tunableThresholds)
      .where(eq(tunableThresholds.key, UNCITED_SWEEP_LIVE_KEY))
      .limit(1);
    return t?.value === 1;
  } catch {
    return false;
  }
}

/** The shared predicate: no ACTIVE start_date / end_date citation on the row. */
const uncited = sql`NOT EXISTS (
  SELECT 1 FROM event_data_citations c
  WHERE c.event_id = ${events.id}
    AND c.state = 'active'
    AND c.field_name IN ('start_date', 'end_date')
)`;

export interface UncitedSweepResult {
  live: boolean;
  candidates: Array<{ id: string; slug: string }>;
  downgraded: string[];
  deferred: number;
}

export async function runUncitedConfirmedSweep(
  db: Db,
  now: Date = new Date()
): Promise<UncitedSweepResult> {
  const live = await loadUncitedSweepLive(db);
  const nowSec = Math.floor(now.getTime() / 1000);

  const candidates = await db
    .select({ id: events.id, slug: events.slug })
    .from(events)
    .where(
      and(
        eq(events.datesConfirmed, true),
        isNull(events.mergedInto),
        inArray(events.status, ["APPROVED", "TENTATIVE"]),
        gt(sql`COALESCE(${events.endDate}, ${events.startDate})`, nowSec),
        uncited
      )
    );

  const downgraded: string[] = [];
  let deferred = 0;
  if (live) {
    for (const c of candidates) {
      if (downgraded.length >= MAX_WRITES_PER_RUN) {
        deferred++;
        continue;
      }
      // OPE-2030 — the rollback row is written BEFORE the UPDATE, so a D1 failure
      // after the UPDATE cannot leave an unset row off the rollback list. If the
      // guarded UPDATE then changes nothing, the row is removed again.
      //
      // OPE-2054 — a failure between the two (or on that DELETE) leaves an entry
      // for a row THIS sweep never changed. Setting it back is NOT a safe no-op:
      // someone else (a reschedule gate, an admin) may have set it FALSE on
      // purpose since, and a blind restore would re-confirm it. A rollback sets
      // back only entries that also have a matching `entity_field_history` row —
      // same event, `dates_confirmed` true→false, source
      // `mcp:schedule:uncited-confirmed-sweep`, written after the guarded UPDATE
      // landed. An entry WITHOUT one is either a row this sweep never changed
      // (skip it) or one whose UPDATE landed and whose history write then
      // failed: restore that kind only if the event still reads
      // `dates_confirmed = 0` and its history shows no other writer since the
      // entry's `created_at`. Otherwise skip it.
      const rollbackId = crypto.randomUUID();
      await db.insert(adminActions).values({
        id: rollbackId,
        action: UNCITED_SWEEP_DOWNGRADE_ACTION,
        actorUserId: null,
        targetType: "event",
        targetId: c.id,
        payloadJson: JSON.stringify({ slug: c.slug }),
        createdAt: now,
      });
      const res = await db
        .update(events)
        .set({ datesConfirmed: false })
        .where(and(eq(events.id, c.id), eq(events.datesConfirmed, true), uncited))
        .returning({ id: events.id });
      if (res.length === 0) {
        await db.delete(adminActions).where(eq(adminActions.id, rollbackId));
        continue;
      }
      downgraded.push(c.id);
      await recordFieldHistory(
        db,
        buildFieldHistoryRows({
          table: events,
          entityType: "event",
          entityId: c.id,
          before: { datesConfirmed: true },
          patch: { datesConfirmed: false },
          actor: systemActor("uncited-confirmed-sweep"),
          source: "mcp:schedule:uncited-confirmed-sweep",
          at: now,
        })
      );
    }
  }

  // Every run, live or dry, writes one run row: the heartbeat probe's evidence,
  // and in a dry run the list of rows a live run would change.
  await db.insert(adminActions).values({
    action: UNCITED_SWEEP_RUN_ACTION,
    actorUserId: null,
    targetType: "events",
    targetId: "uncited-confirmed-sweep",
    payloadJson: JSON.stringify({
      mode: live ? "live" : "dry_run",
      candidates: candidates.length,
      downgraded: downgraded.length,
      deferred,
      // OPE-2030 — these are slugs, so the key says so. Rows written before
      // 2027-01-02 carry the same list under `ids`; nothing in code reads it.
      slugs: candidates.slice(0, MAX_IDS_IN_RUN_ROW).map((c) => c.slug),
    }),
    createdAt: now,
  });

  return { live, candidates, downgraded, deferred };
}

/** Cron entry — failsoft, like the sibling daily jobs: logs, never throws. */
export async function runScheduledUncitedConfirmedSweep(env: Env): Promise<void> {
  try {
    await runUncitedConfirmedSweep(getDb(env.DB));
  } catch (err) {
    await logError(env.DB, {
      source: "mcp:schedule:uncited-confirmed-sweep",
      message: "uncited-confirmed sweep failed",
      error: err,
    }).catch(() => {});
  }
}
