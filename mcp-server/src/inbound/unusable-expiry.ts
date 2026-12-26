/**
 * OPE-1903 — close unusable inbound emails after 60 days (John, 2026-12-22).
 *
 * A row qualifies when ALL hold:
 *   - no event came of it (`resulting_event_id IS NULL`);
 *   - `reply_kind` is one of INBOUND_UNUSABLE_EXPIRY_REPLY_KINDS;
 *   - `status` is one of INBOUND_UNUSABLE_EXPIRY_OPEN_STATUSES ('replied' /
 *     'failed'). `awaiting_human` is never named, so it is never touched,
 *     whatever its age;
 *   - `received_at` is more than INBOUND_UNUSABLE_EXPIRY_DAYS ago;
 *   - it has never been expired before. A reopened row carries its old
 *     `inbound.expired` audit row, so a reopen sticks instead of being undone
 *     by the next morning's pass.
 *
 * Each close is one atomic batch: the status write (guarded on the status we
 * read, so a row that moved in between is left alone) and an `admin_actions`
 * row holding the reason, the time and the previous status. Nothing else on the
 * row changes — body, subject and reply kind stay readable.
 *
 * ── Reopening a closed row (documented SQL) ─────────────────────────────
 *
 *   UPDATE inbound_emails
 *   SET status = (
 *     SELECT json_extract(a.payload_json, '$.previousStatus')
 *     FROM admin_actions a
 *     WHERE a.action = 'inbound.expired'
 *       AND a.target_type = 'inbound_email'
 *       AND a.target_id = inbound_emails.id
 *     ORDER BY a.created_at DESC LIMIT 1
 *   )
 *   WHERE id = '<inbound_email_id>' AND status = 'expired';
 *
 * The audit row stays, which is what keeps the pass from closing it again.
 * `REOPEN_EXPIRED_INBOUND_SQL` below is the same statement, and the tests run it.
 */
import { and, eq, inArray, isNull, lt, sql, asc } from "drizzle-orm";
import {
  INBOUND_UNUSABLE_EXPIRY_REPLY_KINDS,
  INBOUND_UNUSABLE_EXPIRY_DAYS,
  INBOUND_UNUSABLE_EXPIRY_OPEN_STATUSES,
  INBOUND_EXPIRED_STATUS,
  INBOUND_EXPIRED_ACTION,
  INBOUND_EXPIRED_REASON,
} from "@takemetothefair/constants";
import { adminActions, inboundEmails } from "../schema.js";
import type { Db } from "../db.js";

/** Per-run cap. The first run closes the standing backlog (~40 rows); after
 *  that only a few rows a month age in. A cap keeps a surprise from writing
 *  thousands of rows in one cron tick — the rest close on the next run. */
export const MAX_EXPIRES_PER_RUN = 200;

/** received_at before this instant is past the bound. */
export function unusableExpiryCutoff(now: Date, days: number = INBOUND_UNUSABLE_EXPIRY_DAYS): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

/** The qualifying-row predicate, shared by the pass and its tests. */
export function unusableExpiryWhere(now: Date) {
  return and(
    isNull(inboundEmails.resultingEventId),
    inArray(inboundEmails.replyKind, [...INBOUND_UNUSABLE_EXPIRY_REPLY_KINDS]),
    inArray(inboundEmails.status, [...INBOUND_UNUSABLE_EXPIRY_OPEN_STATUSES]),
    lt(inboundEmails.receivedAt, unusableExpiryCutoff(now)),
    sql`NOT EXISTS (
      SELECT 1 FROM ${adminActions}
      WHERE ${adminActions.action} = ${INBOUND_EXPIRED_ACTION}
        AND ${adminActions.targetType} = 'inbound_email'
        AND ${adminActions.targetId} = ${inboundEmails.id}
    )`
  );
}

export interface UnusableExpiryResult {
  /** Rows that matched the rule this run (capped at MAX_EXPIRES_PER_RUN). */
  candidates: number;
  /** Rows actually closed. */
  closed: number;
  /** Rows whose status changed between the read and the write — left alone. */
  skippedMoved: number;
}

export async function expireUnusableInbound(db: Db, now: Date): Promise<UnusableExpiryResult> {
  const rows = await db
    .select({
      id: inboundEmails.id,
      status: inboundEmails.status,
      replyKind: inboundEmails.replyKind,
      receivedAt: inboundEmails.receivedAt,
    })
    .from(inboundEmails)
    .where(unusableExpiryWhere(now))
    .orderBy(asc(inboundEmails.receivedAt))
    .limit(MAX_EXPIRES_PER_RUN);

  const result: UnusableExpiryResult = { candidates: rows.length, closed: 0, skippedMoved: 0 };

  for (const row of rows) {
    // Re-check inside the batch: the UPDATE only lands on the status AND reply
    // kind we read, and the audit row is written by INSERT … SELECT off the
    // SAME guard, so a row that moved in between gets neither write.
    // OPE-1907 — reply kind too: `reply_to_inbound_email` sets
    // status='replied', reply_kind='manual', so a `replied` row an operator
    // answered by hand between the read and this batch keeps its status and
    // would still match a status-only guard.
    const guard = and(
      eq(inboundEmails.id, row.id),
      eq(inboundEmails.status, row.status),
      row.replyKind === null
        ? isNull(inboundEmails.replyKind)
        : eq(inboundEmails.replyKind, row.replyKind),
      isNull(inboundEmails.resultingEventId)
    );
    const payload = JSON.stringify({
      reason: INBOUND_EXPIRED_REASON,
      previousStatus: row.status,
      replyKind: row.replyKind,
      receivedAt: row.receivedAt instanceof Date ? row.receivedAt.toISOString() : null,
      ruleDays: INBOUND_UNUSABLE_EXPIRY_DAYS,
    });
    const nowSecs = Math.floor(now.getTime() / 1000);
    const auditId = crypto.randomUUID();
    await db.batch([
      // Audit first, while the guard still matches the old status. A query
      // BUILDER, not `db.run(sql…)` — see tentative-autopromote.ts: `run` is
      // eager on the sync test driver and would execute outside the batch.
      db.insert(adminActions).select(
        db
          .select({
            id: sql<string>`${auditId}`.as("id"),
            action: sql<string>`${INBOUND_EXPIRED_ACTION}`.as("action"),
            actorUserId: sql<null>`NULL`.as("actor_user_id"),
            targetType: sql<string>`'inbound_email'`.as("target_type"),
            targetId: sql<string>`${row.id}`.as("target_id"),
            payloadJson: sql<string>`${payload}`.as("payload_json"),
            createdAt: sql<number>`${nowSecs}`.as("created_at"),
          })
          .from(inboundEmails)
          .where(guard)
      ),
      db.update(inboundEmails).set({ status: INBOUND_EXPIRED_STATUS }).where(guard),
    ]);
    // Read back rather than trust a driver-specific `changes` shape.
    const [landed] = await db
      .select({ id: adminActions.id })
      .from(adminActions)
      .where(eq(adminActions.id, auditId))
      .limit(1);
    if (landed) result.closed += 1;
    else result.skippedMoved += 1;
  }

  return result;
}

/** The reopen statement from the header, with `?` for the row id. */
export const REOPEN_EXPIRED_INBOUND_SQL = `UPDATE inbound_emails
SET status = (
  SELECT json_extract(a.payload_json, '$.previousStatus')
  FROM admin_actions a
  WHERE a.action = 'inbound.expired'
    AND a.target_type = 'inbound_email'
    AND a.target_id = inbound_emails.id
  ORDER BY a.created_at DESC LIMIT 1
)
WHERE id = ? AND status = 'expired'`;
