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

/** OPE-1970 — how recent a scan-route row must be to prove the scan ran today. */
export const SCAN_RAN_TODAY_HOURS = 12;

/**
 * OPE-1976 — rows written by one scan run land within this many seconds of
 * each other (a run is bounded by the Worker's CPU limit; observed runs log
 * their rows under a minute apart). A summary row older than the newest row by
 * more than this is from a different run.
 */
export const SAME_RUN_WINDOW_S = 10 * 60;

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

    // OPE-1969 — since OPE-1968 a failed snapshot write no longer stops the
    // scan completing, so stale snapshots alone no longer prove the scan is
    // dead. If the scan completed recently, only the snapshot write is failing:
    // say that, instead of sending the operator to debug a cron that is fine.
    // A failure reading it must not cost the DEAD alarm: treat it as unknown.
    const completeAt = await readLastCompleteAt(env).catch(() => null);
    result.lastCompleteAt = completeAt;
    if (
      completeAt != null &&
      (now.getTime() - completeAt.getTime()) / 3_600_000 <= CPI_SCAN_STALE_HOURS
    ) {
      await alertSnapshotsOnly(env, result, ageH, lastIso, completeAt, SOURCE, sessionId);
      return result;
    }

    // OPE-1970 — neither snapshots nor a complete run, but that is not proof
    // the scan is dead: if `gatherQueueFlows` throws every morning, no snapshot
    // is written AND the run is degraded, so both clocks go stale while the
    // cron fires on time. Any row the route logged in the last
    // SCAN_RAN_TODAY_HOURS proves it ran today (the internal-key gate logs nothing on a
    // refused call, so only a real run can write one). Quote it instead of
    // sending the operator to debug a cron that is fine. A failed read stays
    // "unknown" → DEAD.
    // The window, not "since the last snapshot": the snapshot is already older
    // than the window here, and the last real run can log a few seconds after
    // its own snapshot — if the cron then died, that row is newer than the
    // snapshot while proving nothing about the days since.
    // 12h, not the 30h staleness threshold: the scan runs at 07:35 and this at
    // 08:00, so TODAY's run logs < 1h before we look. A 30h window would still
    // hold yesterday's 07:35 row (~24.4h old) the morning after the cron died,
    // and call a dead cron "firing" for a day (#2062 review).
    const windowStart = new Date(now.getTime() - SCAN_RAN_TODAY_HOURS * 3_600_000);
    const ranRow = await readNewestScanRow(env, windowStart).catch(() => null);
    if (ranRow) {
      await alertRunningButFailing(
        env,
        result,
        ageH,
        lastIso,
        completeAt,
        ranRow,
        SOURCE,
        sessionId
      );
      return result;
    }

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
  const completeAt = await readLastCompleteAt(env);
  result.lastCompleteAt = completeAt;
  // Never written: an empty row means "not started", not "degraded" — same
  // reasoning as the leg above.
  if (completeAt == null) return;
  const ageHours = (now.getTime() - completeAt.getTime()) / 3_600_000;
  result.degraded = ageHours > CPI_SCAN_STALE_HOURS;
  if (!result.degraded) return;

  // Name what failed. OPE-1969: only rows written SINCE the last complete run
  // (an older row describes a run that was followed by a good one), and every
  // message that leaves a run incomplete, not only the degraded-checks one:
  //   - `scan degraded (…)`        a check failed (OPE-1967)
  //   - `steady-state write failed` checks passed, the completing write failed
  //   - `stale-red scan failed`    the route threw before finishing
  // The per-check "… load failed" rows are left out on purpose: the
  // `scan degraded (…)` row from the same run names all of them at once.
  const why = await env.DB.prepare(
    "SELECT message FROM error_logs WHERE source = 'cpi:stale-red-scan' " +
      "AND (message LIKE 'scan degraded (%' OR message LIKE 'steady-state write failed%' " +
      "OR message LIKE 'stale-red scan failed%') " +
      "AND timestamp > ? ORDER BY timestamp DESC LIMIT 1"
  )
    .bind(Math.floor(completeAt.getTime() / 1000))
    .first<{ message: string }>();
  const reason =
    why?.message ?? "no failure row logged since the last complete run (check error_logs)";

  const ageH = ageHours.toFixed(1);
  const lastIso = completeAt.toISOString();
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

/** `weekly_inventory_state.stale_red_current_at` — written only by a complete scan run. */
async function readLastCompleteAt(env: WatchdogEnv): Promise<Date | null> {
  const row = await env.DB.prepare(
    "SELECT stale_red_current_at AS complete_at FROM weekly_inventory_state WHERE id = 'default'"
  ).first<{ complete_at: number | null }>();
  const at = row?.complete_at ?? null;
  return at == null ? null : new Date(Number(at) * 1000);
}

/**
 * OPE-1969 — snapshots are stale but the scan is completing: the reds, the
 * digest and the count are all fine. What is lost is the queue-drain history
 * (the outflow deltas and the admin trend read it), so this still alarms, at
 * the lower 🟠 level and pointing at the write rather than at the cron.
 */
async function alertSnapshotsOnly(
  env: WatchdogEnv,
  result: WatchdogResult,
  ageH: string,
  lastIso: string,
  completeAt: Date,
  source: string,
  sessionId: string
): Promise<void> {
  const completeIso = completeAt.toISOString();
  const subject = `🟠 CPI queue snapshots not written for ${ageH}h — scan otherwise completing`;
  const text =
    `The daily (07:35 UTC) CPI stale-red scan is completing (last complete run: ${completeIso}), ` +
    `but it has not written a queue_drain_snapshots row in ${ageH}h (last: ${lastIso}; threshold ${CPI_SCAN_STALE_HOURS}h).\n\n` +
    `The reds, the digest and the count are unaffected. The queue-drain history is not: ` +
    `outflow deltas and the admin trend read these rows.\n\n` +
    `Look for "queue-drain snapshot write failed" rows (source cpi:stale-red-scan) in error_logs.\n` +
    `Admin: https://meetmeatthefair.com/admin/analytics\n`;
  const html =
    `<p><strong>🟠 CPI queue snapshots not written</strong> for <strong>${ageH}h</strong> (last: ${lastIso}, threshold ${CPI_SCAN_STALE_HOURS}h), but the scan is completing (last complete run: ${completeIso}).</p>` +
    `<p>The reds, the digest and the count are unaffected. The queue-drain history is not: outflow deltas and the admin trend read these rows.</p>` +
    `<p>Look for <code>queue-drain snapshot write failed</code> rows (source <code>cpi:stale-red-scan</code>) in <code>error_logs</code>.<br>` +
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
      source,
      message: "CPI queue snapshots stale but ALERT_EMAIL_TECHNICAL/EMAIL_JOBS not configured",
      sessionId,
      context: { ageHours: result.ageHours },
    });
  }
  await logError(env.DB, {
    level: "error",
    source,
    message: `CPI queue snapshots stale (${ageH}h) while the scan completes`,
    sessionId,
    context: {
      ageHours: result.ageHours,
      lastSnapshotAt: lastIso,
      lastCompleteAt: completeIso,
      alerted: result.alerted,
    },
  });
}

/**
 * The error_logs row that best explains why the stale-red scan route is
 * failing, among those it wrote after `since`; null if it wrote none.
 *
 * OPE-1974 — prefers a row that says why the run did not complete, the same
 * three the completeness leg quotes: `scan degraded (…)` (names every failed
 * check), `steady-state write failed` (checks passed, the completing write
 * failed) and `stale-red scan failed` (the route threw). Plain
 * "newest row" could quote a side failure logged later in the same run, e.g.
 * `stale-red signal persistence failed`, and same-second rows have no defined
 * order. Falls back to the newest row of any kind, which still proves the
 * route ran.
 */
async function readNewestScanRow(
  env: WatchdogEnv,
  since: Date
): Promise<{ message: string; at: Date } | null> {
  const sinceS = Math.floor(since.getTime() / 1000);
  const toRow = (r: { message: string; timestamp: number } | null) =>
    r ? { message: r.message, at: new Date(Number(r.timestamp) * 1000) } : null;
  const cause = await env.DB.prepare(
    "SELECT message, timestamp FROM error_logs WHERE source = 'cpi:stale-red-scan' " +
      "AND (message LIKE 'scan degraded (%' OR message LIKE 'steady-state write failed%' " +
      "OR message LIKE 'stale-red scan failed%') " +
      "AND timestamp > ? ORDER BY timestamp DESC LIMIT 1"
  )
    .bind(sinceS)
    .first<{ message: string; timestamp: number }>();
  const any = await env.DB.prepare(
    "SELECT message, timestamp FROM error_logs WHERE source = 'cpi:stale-red-scan' " +
      "AND timestamp > ? ORDER BY timestamp DESC LIMIT 1"
  )
    .bind(sinceS)
    .first<{ message: string; timestamp: number }>();
  // OPE-1976 — the summary row explains the run only if it came from the SAME
  // run as the newest row. When today's run was killed before writing its own
  // summary, the newest summary in the window is an earlier (hand-)run's, and
  // it names the wrong failing check. Rows from one run are seconds apart.
  if (cause && any && Number(any.timestamp) - Number(cause.timestamp) > SAME_RUN_WINDOW_S) {
    return toRow(any);
  }
  return toRow(cause ?? any);
}

/**
 * OPE-1970 — no snapshot and no complete run for > threshold, but the route
 * has logged within SCAN_RAN_TODAY_HOURS: the scan RUNS and fails every time.
 * Still 🔴 (nothing is being measured or announced), but pointing at the
 * failure the route logged, not at the cron.
 */
async function alertRunningButFailing(
  env: WatchdogEnv,
  result: WatchdogResult,
  ageH: string,
  lastIso: string,
  completeAt: Date | null,
  row: { message: string; at: Date },
  source: string,
  sessionId: string
): Promise<void> {
  const completeIso = completeAt?.toISOString() ?? "unknown";
  const rowIso = row.at.toISOString();
  const subject = `🔴 CPI scan running but FAILING — no snapshot or complete run for ${ageH}h`;
  const text =
    `The CPI stale-red scan ran (it logged at ${rowIso}) but has written ` +
    `no queue_drain_snapshots row in ${ageH}h (last: ${lastIso}; threshold ${CPI_SCAN_STALE_HOURS}h) ` +
    `and has not completed since ${completeIso}.\n\n` +
    `Newest row it logged: ${row.message}\n\n` +
    `It ran, by its daily 07:35 UTC cron or by hand (this alarm cannot tell which; a hand-run with a dead cron looks the same), and a check inside it fails. While it does, the scan sends no ` +
    `stale-red digest and resolves nothing (OPE-1967), so new reds from EVERY check are held back. ` +
    `Look at the error_logs rows with source cpi:stale-red-scan (a "queue-drain load failed" row ` +
    `means gatherQueueFlows is throwing).\n` +
    `Admin: https://meetmeatthefair.com/admin/analytics\n`;
  const html =
    `<p><strong>🔴 CPI scan running but FAILING</strong>: it ran (logged at ${rowIso}), but no <code>queue_drain_snapshots</code> row in <strong>${ageH}h</strong> (last: ${lastIso}, threshold ${CPI_SCAN_STALE_HOURS}h) and no complete run since ${completeIso}.</p>` +
    `<p>Newest row it logged: <code>${escapeHtml(row.message)}</code></p>` +
    `<p>It ran, by its daily 07:35 UTC cron or by hand (this alarm cannot tell which), and a check inside it fails. While it does, the scan sends no stale-red digest and resolves nothing (OPE-1967), so new reds from <em>every</em> check are held back. Look at the <code>error_logs</code> rows with source <code>cpi:stale-red-scan</code>.<br>` +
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
      source,
      message: "CPI scan failing but ALERT_EMAIL_TECHNICAL/EMAIL_JOBS not configured",
      sessionId,
      context: { ageHours: result.ageHours },
    });
  }
  await logError(env.DB, {
    level: "error",
    source,
    message: `CPI scan running but failing: no snapshot or complete run in ${ageH}h`,
    sessionId,
    context: {
      ageHours: result.ageHours,
      lastSnapshotAt: lastIso,
      lastCompleteAt: completeIso,
      newestRow: row.message,
      newestRowAt: rowIso,
      alerted: result.alerted,
    },
  });
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
