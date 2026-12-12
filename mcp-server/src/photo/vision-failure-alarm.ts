/**
 * OPE-1780 — make a systemic vision failure loud.
 *
 * On 2026-12-12 every Snap photo from one fair (20 of 20) failed vision with the
 * same Workers AI 8007 error, and nothing alerted: each failure wrote only a
 * `warn` row under `mcp:photo-intake:vision-failed`, one photo per run, which is
 * the shape of "one bad frame" and indistinguishable from it.
 *
 * This reads the day's photo outcomes from `admin_actions` — every photo the
 * pipeline handles writes one of PHOTO_OUTCOME_ACTIONS, and a failed read
 * carries `failure_reason` in its payload — and, when more than half of at
 * least VISION_ALARM_MIN_PHOTOS photos failed in the current UTC day, writes ONE
 * `error`-level error_logs row under VISION_FAILURE_ALARM_SOURCE. The fault
 * scanner picks up error-level rows by source; the per-day debounce keeps one
 * outage to one row a day.
 *
 * Never throws: an alarm that breaks the intake it is watching is worse than
 * no alarm.
 */
import { logError } from "../logger.js";

export const VISION_FAILURE_ALARM_SOURCE = "mcp:photo-intake:vision-failure-rate";
export const VISION_ALARM_MIN_PHOTOS = 5;

/** One row per photo outcome. Mirrors the action constants in booth-pipeline.ts / auto-write.ts. */
export const PHOTO_OUTCOME_ACTIONS = [
  "vendor.photo_proposed",
  "vendor.photo_autowritten",
  "performer.photo_proposed",
  "performer.photo_confirmed",
  "photo.gallery_attached",
  "photo.signage_not_presence",
  "vendor.card_proposed",
  "vendor.card_applied",
] as const;

/** Pure: does this day's tally warrant the alarm? Strictly more than half. */
export function visionAlarmShouldFire(total: number, failed: number): boolean {
  return total >= VISION_ALARM_MIN_PHOTOS && failed * 2 > total;
}

export interface VisionAlarmResult {
  total: number;
  failed: number;
  fired: boolean;
  alreadyAlerted: boolean;
}

/** Start of the UTC day containing `now`, in epoch SECONDS (D1 timestamp columns are seconds). */
export function utcDayStartSeconds(now: Date): number {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return Math.floor(d.getTime() / 1000);
}

export async function checkVisionFailureRate(
  d1: D1Database,
  now: Date = new Date()
): Promise<VisionAlarmResult | null> {
  try {
    const since = utcDayStartSeconds(now);
    const placeholders = PHOTO_OUTCOME_ACTIONS.map(() => "?").join(",");
    const tally = await d1
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN json_extract(payload_json, '$.failure_reason') IS NOT NULL THEN 1 ELSE 0 END), 0) AS failed,
                MIN(json_extract(payload_json, '$.failure_reason')) AS sample
           FROM admin_actions
          WHERE action IN (${placeholders}) AND created_at >= ?`
      )
      .bind(...PHOTO_OUTCOME_ACTIONS, since)
      .first<{ total: number; failed: number; sample: string | null }>();
    const total = Number(tally?.total ?? 0);
    const failed = Number(tally?.failed ?? 0);
    if (!visionAlarmShouldFire(total, failed)) {
      return { total, failed, fired: false, alreadyAlerted: false };
    }
    const prior = await d1
      .prepare(`SELECT 1 AS hit FROM error_logs WHERE source = ? AND timestamp >= ? LIMIT 1`)
      .bind(VISION_FAILURE_ALARM_SOURCE, since)
      .first<{ hit: number }>();
    if (prior) return { total, failed, fired: false, alreadyAlerted: true };
    await logError(d1, {
      level: "error",
      source: VISION_FAILURE_ALARM_SOURCE,
      message: `booth-photo vision failed on ${failed} of ${total} photos today (UTC) — systemic, not one bad frame`,
      context: {
        total,
        failed,
        threshold: `>50% of >=${VISION_ALARM_MIN_PHOTOS}`,
        sampleFailure: (tally?.sample ?? "").slice(0, 300),
        dayStartUtc: new Date(since * 1000).toISOString(),
      },
    });
    return { total, failed, fired: true, alreadyAlerted: false };
  } catch (e) {
    console.error("[vision-failure-alarm] check failed:", e);
    return null;
  }
}
