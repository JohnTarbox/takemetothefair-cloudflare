/**
 * OPE-247 — "a work queue is frozen / draining too slowly" detector.
 *
 * The failure this exists for: the event-discrepancy queue grew 4,774 → 5,890
 * over 14 days with ONE lifetime resolution — a six-week freeze no dashboard
 * surfaced, because every existing tile measures detection (inflow), not
 * drainage (outflow). Same blindness on vendor enrichment (3,039 pending vs 304
 * decided) and site-health (resolve/snooze never used).
 *
 * This module is the pure, testable decision: given each queue's depth + inflow
 * + outflow over trailing windows, return the ones a human has stopped draining
 * — shaped as StaleRed so they merge into the SAME OPE-75 operator digest that
 * already reaches John (see src/app/api/internal/cpi/stale-red-scan). No new
 * alerter, no new cron — mirrors OPE-243's integration-silence exactly.
 *
 * Two red conditions (per the ticket):
 *   - FROZEN: depth > 0 AND zero outflow across the last N days (default 7).
 *   - SLOW DRAIN: draining < THRESHOLD of the inflow rate across 14 days.
 * A queue whose outflow can't yet be computed (the inbound exception queue
 * before it has snapshot history) returns null — silence beats a false alarm.
 */
import type { StaleRed } from "@/lib/cpi/stale-reds";

/** Days of zero outflow (with a non-empty queue) before FROZEN fires. */
export const FROZEN_ZERO_OUTFLOW_DAYS = 7;
/** Trailing-14d outflow÷inflow below which SLOW-DRAIN fires. */
export const SLOW_DRAIN_RATIO_THRESHOLD = 0.5;

/**
 * OPE-497 scope 5 — the gates, overridable from `tunable_thresholds`.
 *
 * These governed a live alert while existing only as constants in this file, so
 * an operator inspecting the database could not see what the alert was even
 * checking. The caller loads them from D1 and passes them in; the defaults here
 * remain the source of truth when a row is absent, so a missing threshold row
 * degrades to today's behaviour rather than to no alerting.
 */
export interface QueueFreezeThresholds {
  frozenZeroOutflowDays?: number;
  slowDrainRatio?: number;
}

const MS_PER_HOUR = 3_600_000;

export interface QueueFlow {
  /** Stable key, e.g. "event_discrepancies". */
  queueName: string;
  /** Human display, e.g. "Event discrepancies". */
  label: string;
  /** Dashboard deep-link (the tile anchor) for the digest. */
  href: string;
  /** Current open/pending backlog. */
  depth: number;
  inflow7d: number;
  /** Rows decided/closed in the trailing 7d. null = not computable (skip). */
  outflow7d: number | null;
  inflow14d: number;
  outflow14d: number | null;
  /**
   * Age of the oldest still-open item, in hours — a proxy for how long the
   * backlog has been stuck, used as the digest's `hoursInRed`. null → fall back
   * to the freeze window so the digest can still say roughly how long.
   */
  oldestOpenAgeHours: number | null;
  /**
   * OPE-1556 — WHY `outflow7d` is null, when it is null on purpose.
   *
   * A null outflow used to mean two different things that the alarm read the
   * same way: "this queue has no definable exit event" (a deliberate exclusion)
   * and "the probe that should count exits is broken or missing". Both went
   * silent. Set this to the reason for the first; leave it unset and a non-empty
   * queue with a null outflow raises a probe-gap RED instead of hiding.
   */
  flowExclusion?: string;
  /**
   * OPE-1556 — a queue whose flows ARE measured but which must never raise a
   * drain RED, with the reason. Distinct from `flowExclusion` (which says why
   * there is no number): this says why the number does not alarm. Only
   * `venues_geocode_parked` uses it — OPE-1741 split those venues out because
   * only a person can move them, and a RED only a person can clear is the
   * 185-day alarm that split retired. Its outflow is still recorded daily.
   */
  alarmExemption?: string;
}

function toRed(priority: "P0" | "P1", title: string, flow: QueueFlow, now: Date): StaleRed {
  const hours = flow.oldestOpenAgeHours ?? FROZEN_ZERO_OUTFLOW_DAYS * 24;
  return {
    priority,
    title,
    refKey: `queue-freeze:${flow.queueName}`,
    href: flow.href,
    firstDetectedAt: new Date(now.getTime() - hours * MS_PER_HOUR).toISOString(),
    hoursInRed: hours,
  };
}

/**
 * Decide whether one queue is a drain RED. Returns null when the queue is
 * empty, when its outflow is unknown, or when it's draining acceptably. Never
 * throws. P1 (a backlog to fix, not a 3am page) — the digest re-lists it every
 * day it persists, which is the whole point vs the silent six-week freeze.
 */
export function assessQueueFreeze(
  flow: QueueFlow,
  now: Date,
  thresholds: QueueFreezeThresholds = {}
): StaleRed | null {
  const frozenDays = thresholds.frozenZeroOutflowDays ?? FROZEN_ZERO_OUTFLOW_DAYS;
  const slowRatio = thresholds.slowDrainRatio ?? SLOW_DRAIN_RATIO_THRESHOLD;
  if (flow.depth <= 0) return null; // an empty queue can't be frozen
  if (flow.alarmExemption) return null; // measured, deliberately never a RED
  if (flow.outflow7d === null) {
    // OPE-1556 — a DECLARED exclusion is skipped deliberately (the reason is on
    // the tile). An UNDECLARED null on a non-empty queue is a probe gap: the
    // alarm cannot fire because it has no input, and that must not read the
    // same as a healthy queue. Specimens: promoter_needs_enrichment (647 deep)
    // and undelivered_auth_email (6 people) sat 74/77 days with NULL outflow
    // and nothing anywhere said the alarm was blind to them.
    if (flow.flowExclusion) return null;
    return toRed(
      "P1",
      `${flow.label}: ${flow.depth} open, outflow NOT MEASURED and no exclusion declared (probe gap)`,
      flow,
      now
    );
  }

  // FROZEN — a real backlog with zero drainage in the last week.
  if (flow.outflow7d === 0) {
    return toRed(
      "P1",
      `${flow.label}: ${flow.depth} open, 0 closed in ${frozenDays}d (frozen)`,
      flow,
      now
    );
  }

  // SLOW DRAIN — over 14d, closing less than half of what's arriving.
  if (flow.outflow14d !== null && flow.inflow14d > 0) {
    const ratio = flow.outflow14d / flow.inflow14d;
    if (ratio < slowRatio) {
      return toRed(
        "P1",
        `${flow.label}: drain ratio ${ratio.toFixed(2)} over 14d ` +
          `(< ${slowRatio}); ${flow.depth} open, ${flow.inflow14d} in / ${flow.outflow14d} out`,
        flow,
        now
      );
    }
  }

  return null;
}

/**
 * OPE-1161 E17 — WHICH verdict `assessQueueFreeze` reached, for the tile.
 *
 * The dashboard printed "FROZEN" for any non-null verdict, so a queue that was
 * closing items — just fewer than half of what arrived — read the same as one
 * nobody had touched in a week. Same detector, split by cause: `frozen` is zero
 * outflow over the window; `slow` is the 14-day drain ratio under threshold.
 */
export function classifyQueueDrain(
  flow: QueueFlow,
  now: Date,
  thresholds: QueueFreezeThresholds = {}
): "frozen" | "slow" | null {
  if (!assessQueueFreeze(flow, now, thresholds)) return null;
  return flow.outflow7d === 0 ? "frozen" : "slow";
}

/** Assess every queue; returns the drain REDs (healthy ones drop out). */
export function assessAllQueueFreeze(
  flows: QueueFlow[],
  now: Date,
  thresholds: QueueFreezeThresholds = {}
): StaleRed[] {
  const out: StaleRed[] = [];
  for (const f of flows) {
    const red = assessQueueFreeze(f, now, thresholds);
    if (red) out.push(red);
  }
  return out;
}
