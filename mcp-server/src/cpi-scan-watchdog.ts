/**
 * OPE-259 — dead-man's switch for the 06:00 CPI scan.
 *
 * ## Why this exists
 *
 * On 2026-07-19 the 06:00 scan skipped the day entirely and **nothing
 * noticed**: no stale-red digest, no `health_issues.last_detected_at` updates,
 * no goodwill-red email — while the separate 06:01 vendor-roster email DID
 * send, so it was not a platform-wide cron outage. One skipped day,
 * self-recovered, zero alarms.
 *
 * That matters more than a normal missed job, because the scan is the
 * EVALUATOR for every heartbeat probe, queue-freeze and integration-silence
 * red. When it dies, the entire sensing layer goes dark — and every alarm that
 * would have told us is downstream of the thing that died.
 *
 * ## Why it is not a heartbeat probe
 *
 * The obvious move is a `cpi-scan` probe on `max(queue_drain_snapshots.created_at)`.
 * That would be **circular**: heartbeat probes are evaluated *by the scan*
 * (`assessAllHeartbeat` runs inside stale-red-scan), so a probe watching the
 * scan only ever runs when the scan is alive, and reports green precisely when
 * it has nothing to say. A monitor downstream of the thing it monitors is not a
 * monitor.
 *
 * So this is a genuinely independent leg:
 *   - different trigger  — the 08:00 cron, not the 06:00 one
 *   - different worker   — MCP, whereas the scan is a main-app route
 *   - different evidence — reads D1 directly, not the scan's own output
 *   - different delivery — enqueues its own email
 *
 * It shares only D1 and the email queue with what it guards. If EITHER 06:00
 * cron delivery or the main-app route is broken, this still fires.
 */
import { logError } from "./logger.js";
import { sendEmailJob } from "./email-jobs.js";

/**
 * How stale the newest snapshot may get before we alarm.
 *
 * 30h, not 24h: the scan runs daily (07:35 UTC since OPE-1690; 06:00 before),
 * so a healthy gap is ~24h and a 24h threshold would false-fire on ordinary
 * jitter. 30h means "you missed a day" and cannot be produced by a merely-late
 * run. The watchdog itself runs at 08:00, 25 minutes after the scan.
 */
export const CPI_SCAN_STALE_HOURS = 30;

interface WatchdogEnv {
  DB: D1Database;
  EMAIL_JOBS?: { send: (msg: Record<string, unknown>) => Promise<unknown> };
  ALERT_EMAIL_TECHNICAL?: string;
}

export interface WatchdogResult {
  lastSnapshotAt: Date | null;
  ageHours: number | null;
  stale: boolean;
  alerted: boolean;
  /** OPE-1968 — last COMPLETE scan (weekly_inventory_state.stale_red_current_at). */
  lastCompleteAt?: Date | null;
  /** OPE-1968 — the scan is running but has not completed for > CPI_SCAN_STALE_HOURS. */
  degraded?: boolean;
  degradedAlerted?: boolean;
}

/**
 * Check that the CPI scan produced evidence recently; alert if not.
 *
 * Failsoft: logs and returns, never throws into the cron branch. A watchdog
 * that can crash its own scheduler is worse than none.
 */
export async function runScheduledCpiScanWatchdog(
  env: WatchdogEnv,
  now: Date = new Date()
): Promise<WatchdogResult> {
  const SOURCE = "mcp:schedule:cpi-scan-watchdog";
  const sessionId = crypto.randomUUID();
  const result: WatchdogResult = {
    lastSnapshotAt: null,
    ageHours: null,
    stale: false,
    alerted: false,
  };

  try {
    // Raw D1 rather than drizzle: this table is main-app-owned and absent from
    // the MCP schema. A one-column freshness read does not justify duplicating
    // the table definition here, which would be a drift risk of its own.
    const row = await env.DB.prepare(
      "SELECT MAX(created_at) AS last_at FROM queue_drain_snapshots"
    ).first<{ last_at: number | null }>();

    const lastAt = row?.last_at ?? null;
    result.lastSnapshotAt = lastAt != null ? new Date(Number(lastAt) * 1000) : null;
    result.ageHours =
      result.lastSnapshotAt != null
        ? (now.getTime() - result.lastSnapshotAt.getTime()) / 3_600_000
        : null;

    // A table that has NEVER been written is not treated as stale: the drain
    // snapshots shipped recently (OPE-247), so an empty table on a fresh
    // environment means "not started yet", not "the scan died". Alarming on it
    // would train the operator to ignore this alert before it ever matters.
    if (result.ageHours == null) {
      await logError(env.DB, {
        level: "warn",
        source: SOURCE,
        message: "no queue_drain_snapshots rows yet — watchdog idle, not alarming",
        sessionId,
      });
      return result;
    }

    result.stale = result.ageHours > CPI_SCAN_STALE_HOURS;
    if (!result.stale) {
      console.log(`[cron] cpi-scan-watchdog ok age=${result.ageHours.toFixed(1)}h`);
      // Alive is not the same as complete — see checkScanCompleteness.
      await checkScanCompleteness(env, now, result, SOURCE, sessionId);
      return result;
    }

    const ageH = result.ageHours.toFixed(1);
    const lastIso = result.lastSnapshotAt?.toISOString() ?? "never";
    const subject = `🔴 CPI scan appears DEAD — no evidence for ${ageH}h`;
    const text =
      `The daily (07:35 UTC) CPI stale-red scan has not written a queue_drain_snapshots row in ${ageH}h ` +
      `(last: ${lastIso}; threshold ${CPI_SCAN_STALE_HOURS}h).\n\n` +
      `This matters more than one missed job: the scan EVALUATES every heartbeat probe, ` +
      `queue-freeze and integration-silence red. While it is down, those alarms cannot fire — ` +
      `the dashboard will look calm because nothing is being measured, not because nothing is wrong.\n\n` +
      `Check the MCP Worker's 35 7 * * * cron and POST /api/internal/cpi/stale-red-scan.\n` +
      `Admin: https://meetmeatthefair.com/admin/analytics\n`;
    const html =
      `<p><strong>🔴 CPI scan appears DEAD</strong> — no <code>queue_drain_snapshots</code> row in <strong>${ageH}h</strong> (last: ${lastIso}, threshold ${CPI_SCAN_STALE_HOURS}h).</p>` +
      `<p>The scan <em>evaluates</em> every heartbeat probe, queue-freeze and integration-silence red. While it is down those alarms cannot fire — the dashboard looks calm because nothing is being measured, not because nothing is wrong.</p>` +
      `<p>Check the MCP Worker 35 7 * * * cron and <code>POST /api/internal/cpi/stale-red-scan</code>.<br>` +
      `<a href="https://meetmeatthefair.com/admin/analytics">Open admin analytics</a></p>`;

    if (env.ALERT_EMAIL_TECHNICAL && env.EMAIL_JOBS) {
      await sendEmailJob(env.EMAIL_JOBS, env.DB, {
        to: env.ALERT_EMAIL_TECHNICAL,
        subject,
        text,
        html,
        source: "cpi-scan-watchdog",
      });
      result.alerted = true;
    } else {
      await logError(env.DB, {
        level: "warn",
        source: SOURCE,
        message: "CPI scan stale but ALERT_EMAIL_TECHNICAL/EMAIL_JOBS not configured",
        sessionId,
        context: { ageHours: result.ageHours },
      });
    }

    // Logged as well as emailed: the OPE-73 lesson is that an alert delivered
    // to exactly one channel is an alert that can be missed entirely.
    await logError(env.DB, {
      level: "error",
      source: SOURCE,
      message: `CPI scan stale: no snapshot in ${ageH}h`,
      sessionId,
      context: { ageHours: result.ageHours, lastSnapshotAt: lastIso, alerted: result.alerted },
    });
  } catch (error) {
    await logError(env.DB, {
      source: SOURCE,
      message: "cpi scan watchdog threw",
      error,
      sessionId,
    });
  }

  return result;
}

/**
 * OPE-1968 — the second leg: the scan is RUNNING but not COMPLETING.
 *
 * Since OPE-1967, a scan run in which any check fails ("degraded") still writes
 * its queue snapshots — so the leg above stays green — but sends no digest,
 * resolves nothing and keeps the previous `weekly_inventory_state` count. That
 * is right for one bad morning. A check that fails EVERY morning would hold
 * back every digest indefinitely, with only a daily warn row to show for it.
 *
 * `stale_red_current_at` is written only by a complete run, so its age is the
 * time since the scan last told the truth. Same threshold as above: the scan
 * runs at 07:35 and this at 08:00, so one degraded morning reads ~24h (quiet)
 * and two in a row ~48h (alarm). Not a heartbeat probe, for the same reason as
 * the leg above: probes are evaluated by the scan itself.
 */
async function checkScanCompleteness(
  env: WatchdogEnv,
  now: Date,
  result: WatchdogResult,
  source: string,
  sessionId: string
): Promise<void> {
  const row = await env.DB.prepare(
    "SELECT stale_red_current_at AS complete_at FROM weekly_inventory_state WHERE id = 'default'"
  ).first<{ complete_at: number | null }>();
  const completeAt = row?.complete_at ?? null;
  // Never written: the count columns predate nothing we rely on, but an empty
  // row means "not started", not "degraded" — same reasoning as the leg above.
  if (completeAt == null) {
    result.lastCompleteAt = null;
    return;
  }
  result.lastCompleteAt = new Date(Number(completeAt) * 1000);
  const ageHours = (now.getTime() - result.lastCompleteAt.getTime()) / 3_600_000;
  result.degraded = ageHours > CPI_SCAN_STALE_HOURS;
  if (!result.degraded) return;

  // Name what failed: the scan logs one row per degraded run (OPE-1967).
  // Bounded to 3 days so the read stays on idx_error_logs_timestamp.
  const why = await env.DB.prepare(
    "SELECT message FROM error_logs WHERE source = 'cpi:stale-red-scan' " +
      "AND message LIKE 'scan degraded (%' AND timestamp >= ? ORDER BY timestamp DESC LIMIT 1"
  )
    .bind(Math.floor(now.getTime() / 1000) - 3 * 86_400)
    .first<{ message: string }>();
  const reason =
    why?.message ?? "no 'scan degraded' row in the last 3 days (a final write may have failed)";

  const ageH = ageHours.toFixed(1);
  const lastIso = result.lastCompleteAt.toISOString();
  const subject = `🟠 CPI scan DEGRADED — no complete run for ${ageH}h, digests held back`;
  const text =
    `The daily (07:35 UTC) CPI stale-red scan is running but has not COMPLETED in ${ageH}h ` +
    `(last complete: ${lastIso}; threshold ${CPI_SCAN_STALE_HOURS}h).\n\n` +
    `Newest reason: ${reason}\n\n` +
    `While any check fails, the scan deliberately sends no stale-red digest and resolves nothing ` +
    `(OPE-1967), so new reds from EVERY check are being held back, not only the failing one's. ` +
    `Fix the failing check; the next complete run sends the digest.\n` +
    `Admin: https://meetmeatthefair.com/admin/analytics\n`;
  const html =
    `<p><strong>🟠 CPI scan DEGRADED</strong>: running, but no <em>complete</em> run in <strong>${ageH}h</strong> (last complete: ${lastIso}, threshold ${CPI_SCAN_STALE_HOURS}h).</p>` +
    `<p>Newest reason: <code>${escapeHtml(reason)}</code></p>` +
    `<p>While any check fails the scan sends no stale-red digest and resolves nothing (OPE-1967), so new reds from <em>every</em> check are held back. Fix the failing check; the next complete run sends the digest.</p>` +
    `<p><a href="https://meetmeatthefair.com/admin/analytics">Open admin analytics</a></p>`;

  if (env.ALERT_EMAIL_TECHNICAL && env.EMAIL_JOBS) {
    await sendEmailJob(env.EMAIL_JOBS, env.DB, {
      to: env.ALERT_EMAIL_TECHNICAL,
      subject,
      text,
      html,
      source: "cpi-scan-watchdog",
    });
    result.degradedAlerted = true;
  }
  await logError(env.DB, {
    level: "error",
    source,
    message: `CPI scan degraded: no complete run in ${ageH}h`,
    sessionId,
    context: { ageHours, lastCompleteAt: lastIso, reason, alerted: !!result.degradedAlerted },
  });
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
