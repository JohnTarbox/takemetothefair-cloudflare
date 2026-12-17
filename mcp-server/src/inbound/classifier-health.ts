/**
 * OPE-1615 item 6 — daily figures for the intent classifier's retry loop.
 *
 * Reads what the loop already records (`classify-retry/attempt` and
 * `classify-retry/fallback` step rows) and writes ONE
 * `inbound.classifier_rollup` admin_actions row per day: how many emails
 * reached the classifier, how many errored first time, which retry recovered
 * them, how many ended in the fallback, and the median delay to first reply.
 *
 * The alert: fallbacks above FALLBACK_ALERT_RATE of the last WINDOW_DAYS, and
 * at least FALLBACK_ALERT_MIN of them. Only ~80–110 emails a month reach the
 * classifier (prod, Sep–Dec 2026), so 1% is about ONE email; without the
 * minimum a single bad afternoon would read as a sustained rate.
 * When it trips, a `classifier-fallback-rate:` error is logged (matched by
 * FAM-CLASSIFIER-UNAVAILABLE, so CPI can file the follow-up) and the operator
 * digest counts it as one item.
 */
import { and, eq, gte, inArray, isNotNull, min, sql } from "drizzle-orm";
import { chunkIds } from "@takemetothefair/utils";
import {
  adminActions,
  agentHeartbeats,
  emailSendLedger,
  inboundEmails,
  workflowRunSteps,
} from "../schema.js";
import type { Db } from "../db.js";
import { logError } from "../logger.js";

export const WINDOW_DAYS = 30;
export const FALLBACK_ALERT_RATE = 0.01;
export const FALLBACK_ALERT_MIN = 2;

export const ROLLUP_ACTION = "inbound.classifier_rollup";
export const ROLLUP_HEARTBEAT_CODE = "watchdog:classifier-rollup";
/** Message prefix of the alert row; FAM-CLASSIFIER-UNAVAILABLE matches it. */
export const FALLBACK_RATE_FAULT = "classifier-fallback-rate:";
const SOURCE = "mcp/classifier-health";

export interface ClassifierHealth {
  days: number;
  /** Emails that got a verdict, or used up every retry. The denominator. */
  reached: number;
  /** Of those, emails whose first classification errored. */
  errored: number;
  /** Recoveries keyed by the retry attempt that succeeded. */
  recoveredByAttempt: Record<string, number>;
  /** Emails every retry failed on. */
  fallbacks: number;
  /** Median minutes from arrival to first sent reply, over errored emails that got one. */
  medianFirstReplyMin: number | null;
}

export interface ClassifierRollup {
  day: ClassifierHealth;
  window: ClassifierHealth;
  alert: boolean;
  summary: string;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export async function readClassifierHealth(
  db: Db,
  now: Date,
  days: number
): Promise<ClassifierHealth> {
  const since = new Date(now.getTime() - days * 86400_000);

  const steps = await db
    .select({
      emailId: inboundEmails.id,
      receivedAt: inboundEmails.receivedAt,
      classifiedAt: inboundEmails.classifiedAt,
      stepName: workflowRunSteps.stepName,
      status: workflowRunSteps.status,
      attempt: sql<number | null>`json_extract(${workflowRunSteps.detail}, '$.attempt')`,
    })
    .from(workflowRunSteps)
    .innerJoin(inboundEmails, eq(workflowRunSteps.inboundEmailId, inboundEmails.id))
    .where(
      and(
        inArray(workflowRunSteps.stepName, ["classify-retry/attempt", "classify-retry/fallback"]),
        gte(inboundEmails.receivedAt, since)
      )
    );

  // Keyed by email, so a replayed workflow's second step row is not counted twice.
  const errored = new Map<string, Date>();
  const fallbacks = new Set<string>();
  const unverdicted = new Set<string>();
  const recoveredOn = new Map<string, number>();
  for (const s of steps) {
    errored.set(s.emailId, s.receivedAt);
    if (s.stepName === "classify-retry/fallback") {
      fallbacks.add(s.emailId);
      if (!s.classifiedAt) unverdicted.add(s.emailId);
    } else if (s.status === "ok") {
      recoveredOn.set(s.emailId, Number(s.attempt ?? 0));
    }
  }

  const [verdicts] = await db
    .select({ n: sql<number>`count(*)` })
    .from(inboundEmails)
    .where(and(gte(inboundEmails.receivedAt, since), isNotNull(inboundEmails.classifiedAt)));

  const delays: number[] = [];
  for (const chunk of chunkIds([...errored.keys()])) {
    const firsts = await db
      .select({ emailId: emailSendLedger.inboundEmailId, at: min(emailSendLedger.sentAt) })
      .from(emailSendLedger)
      .where(
        and(inArray(emailSendLedger.inboundEmailId, chunk), eq(emailSendLedger.status, "sent"))
      )
      .groupBy(emailSendLedger.inboundEmailId);
    for (const f of firsts) {
      const received = f.emailId ? errored.get(f.emailId) : undefined;
      if (received && f.at) delays.push((f.at.getTime() - received.getTime()) / 60_000);
    }
  }

  const recoveredByAttempt: Record<string, number> = {};
  for (const attempt of recoveredOn.values()) {
    recoveredByAttempt[attempt] = (recoveredByAttempt[attempt] ?? 0) + 1;
  }
  const mid = median(delays);
  return {
    days,
    reached: Number(verdicts?.n ?? 0) + unverdicted.size,
    errored: errored.size,
    recoveredByAttempt,
    fallbacks: fallbacks.size,
    medianFirstReplyMin: mid === null ? null : Math.round(mid * 10) / 10,
  };
}

export function shouldAlertFallbackRate(h: ClassifierHealth): boolean {
  return (
    h.fallbacks >= FALLBACK_ALERT_MIN &&
    h.reached > 0 &&
    h.fallbacks / h.reached > FALLBACK_ALERT_RATE
  );
}

export function summarizeClassifierHealth(h: ClassifierHealth): string {
  const pct = (n: number) => (h.reached ? `${((100 * n) / h.reached).toFixed(1)}%` : "n/a");
  const recovered = Object.entries(h.recoveredByAttempt)
    .map(([attempt, n]) => `${n} on retry ${attempt}`)
    .join(", ");
  return (
    `${h.errored} of ${h.reached} emails errored in ${h.days}d (${pct(h.errored)}); ` +
    `recovered: ${recovered || "none"}; every retry failed: ${h.fallbacks} (${pct(h.fallbacks)})` +
    (h.medianFirstReplyMin === null ? "" : `; median first reply ${h.medianFirstReplyMin} min`)
  );
}

/** One daily run. Never throws: the operator digest is sequenced after it. */
export async function runClassifierRollup(
  db: Db,
  opts: { now?: Date } = {}
): Promise<ClassifierRollup | null> {
  const now = opts.now ?? new Date();
  try {
    const day = await readClassifierHealth(db, now, 1);
    const window = await readClassifierHealth(db, now, WINDOW_DAYS);
    const alert = shouldAlertFallbackRate(window);
    const summary = summarizeClassifierHealth(window);

    await db.insert(adminActions).values({
      action: ROLLUP_ACTION,
      actorUserId: null,
      targetType: "system",
      targetId: "classifier-rollup",
      payloadJson: JSON.stringify({ summary, alert, day, window }),
      createdAt: now,
    });
    if (alert) {
      await logError(db, {
        level: "error",
        source: SOURCE,
        message: `${FALLBACK_RATE_FAULT} ${summary}`,
        context: { window },
      });
    }
    const note = `reached=${window.reached} errored=${window.errored} fallbacks=${window.fallbacks} alert=${alert}`;
    await db
      .insert(agentHeartbeats)
      .values({
        id: crypto.randomUUID(),
        agentCode: ROLLUP_HEARTBEAT_CODE,
        kind: "watchdog",
        lastSeenAt: now,
        note,
      })
      .onConflictDoUpdate({
        target: agentHeartbeats.agentCode,
        set: { lastSeenAt: now, kind: "watchdog", note },
      });
    console.log(`[cron] classifier-rollup — ${summary}`);
    return { day, window, alert, summary };
  } catch (error) {
    await logError(db, { source: SOURCE, message: "[classifier-rollup] run failed", error });
    return null;
  }
}

/** The newest rollup within `withinHours`, for the operator digest. */
export async function readLatestClassifierRollup(
  db: Db,
  now: Date,
  withinHours = 26
): Promise<{ summary: string; alert: boolean; erroredToday: number } | null> {
  const [row] = await db
    .select({ payload: adminActions.payloadJson })
    .from(adminActions)
    .where(
      and(
        eq(adminActions.action, ROLLUP_ACTION),
        gte(adminActions.createdAt, new Date(now.getTime() - withinHours * 3600_000))
      )
    )
    .orderBy(sql`${adminActions.createdAt} DESC`)
    .limit(1);
  if (!row?.payload) return null;
  const p = JSON.parse(row.payload) as Partial<ClassifierRollup>;
  return {
    summary: p.summary ?? "",
    alert: p.alert === true,
    erroredToday: p.day?.errored ?? 0,
  };
}
