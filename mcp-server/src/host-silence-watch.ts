/**
 * OPE-1637 step 6 + OPE-1889 — the hourly "are the lanes actually running?" alarm.
 *
 * The daily agent-silence watchdog (agent-silence-watchdog.ts) answers "are agent
 * SESSIONS running?" at a 26h threshold. That is too slow for "the developer
 * machine is down": on 2026-11-11 a Windows Update restart left Battleship at the
 * lock screen for 11h54m and 24 queue runs were missed before anyone noticed.
 *
 * `~/open-engine/host-heartbeat.sh <agent> [note] [kind]` posts to
 * `POST /host-heartbeat` for all five developer lanes (OPE-1876, installed
 * 2026-12-22). `kind` is one of:
 *   - `fire`    — every cron fire, including fires skipped by a long run;
 *   - `run`     — a real queue run that ended rc=0;
 *   - `refused` — `sync_worktree` refused the run (rc=3); the note says why.
 *
 * Three alarms, all emailed to John (ALERT_EMAIL_TECHNICAL), each once on the way
 * in and once on the way out:
 *   (a) no `fire` from ANY lane for 75 min → Battleship / WSL / cron is down;
 *   (b) a lane's first `refused` since its last `run` is over 2 h old → stuck,
 *       with the reason; repeated every 4 h while stuck; "cleared" on the next run;
 *   (c) a lane has had no `run` for 10 h. The pre-check forces a real run 6 h
 *       after the last one STARTED, cron adds up to 30 min, a run may take 3 h
 *       (RUN_TIMEOUT), and `run` is posted only when it ENDS, so a healthy lane can
 *       go 9.5 h (organize went 8.6 h on 2026-12-16). ONE alert covers all
 *       lanes (John, 2026-12-28): a usage limit stops all five together, at
 *       different hours. One mail opens it, an update goes out at most every 4 h
 *       when another lane joins, and one mail closes it once every named lane has
 *       completed a run. A lane that (b) already covers doesn't join.
 *
 * Specimen for (b)/(c): 2026-12-20 19:18 → 12-21 11:10 ET, every Organize run was
 * refused (33 × rc=3, dirty worktree) and nobody heard — cron kept firing, so (a)
 * stayed green the whole time.
 *
 * Rows (all `kind='host'`, which the daily watchdog never reads — it filters
 * `kind='agent'`, so this token can never keep THAT watchdog quiet):
 *   - `host:<lane>`          last post of any kind (any post proves cron fired)
 *   - `host-run:<lane>`      last `run`
 *   - `host-refused:<lane>`  FIRST `refused` since the last `run` (deleted by a run)
 * This watcher's own run stamp is `watchdog:host-silence`; its note carries the
 * alert state, which is how it mails exactly once per transition with no new table.
 */
import { eq, inArray } from "drizzle-orm";
import { agentHeartbeats } from "./schema.js";
import { getDb } from "./db.js";
import { logError } from "./logger.js";
import { sendEmailJob } from "./email-jobs.js";

/** The lanes whose host posts. Only these may be stamped (narrow token). */
export const HOST_WATCHED_LANES = [
  "developer-claude-code",
  "developer-cardworks",
  "developer-w1fca",
  "developer-organize",
  "developer-aprs",
] as const;
export type HostWatchedLane = (typeof HOST_WATCHED_LANES)[number];

export const HOST_POST_KINDS = ["fire", "run", "refused"] as const;
export type HostPostKind = (typeof HOST_POST_KINDS)[number];

export const HOST_KIND = "host";
export const hostCode = (lane: string) => `host:${lane}`;
export const hostRunCode = (lane: string) => `host-run:${lane}`;
export const hostRefusedCode = (lane: string) => `host-refused:${lane}`;

/** This watcher's own run stamp (OPE-246 evidence + alert state). */
export const HOST_WATCH_CODE = "watchdog:host-silence";

/** (a) 75 min = two missed 30-min cron fires plus 15 min of slack (John, OPE-1637). */
export const HOST_SILENCE_THRESHOLD_MS = 75 * 60 * 1000;
/** (b) a refusal older than this with no run since is "stuck" (OPE-1876). */
export const REFUSED_STUCK_MS = 2 * 60 * 60 * 1000;
/** (b) while stuck, mail again this often. */
export const REFUSED_REPEAT_MS = 4 * 60 * 60 * 1000;
/** (c) no completed run for this long. Healthy maximum is 9.5h, see above (John, 2026-12-28). */
export const NO_RUN_THRESHOLD_MS = 10 * 60 * 60 * 1000;

/** (c) while the alert is open, name newly stopped lanes at most this often. */
export const NO_RUN_UPDATE_MS = 4 * 60 * 60 * 1000;

/**
 * (c) opens or grows only if some lane fired this recently. The lanes' fires are at
 * most 6 min apart, so an older newest fire means cron may have just stopped, which
 * is (a)'s alarm once 75 min have passed.
 */
export const CRON_FRESH_MS = 15 * 60 * 1000;
/**
 * (b) a `fire` this recent may still be waiting for its own `refused` post (git
 * fetch, its 20 s retry, then the curl).
 */
export const FIRE_SETTLE_MS = 2 * 60 * 1000;
/** Every lane's queue-cron.sh fires every 30 minutes (OPE-1429). */
export const LANE_FIRE_PERIOD_MS = 30 * 60 * 1000;

/**
 * OPE-1937 — does this lane's fire land on the hourly watch's minute? Decided by the
 * LANE (where its fire posts sit in the half hour), not by the one read that sends a
 * mail. Such a lane's watch reads are settling, or (a late post) see its next fire as
 * due, every hour, so each reminder is held an hour: it gets one every 5 hours.
 *
 * Offset 0 is excluded on purpose: a post always lands 1-3 s after its fire (26 of 26
 * MMATF :00 fires, 2026-12-27 to 12-28, at :01 or :02), so a stamp exactly on the half
 * hour exists only on a test clock where the watch reads at that same instant, and
 * such a fire is never treated as settling (`fireAt < now`).
 */
export function firesOnWatchMinute(fireAt: Date | null): boolean {
  if (!fireAt) return false;
  const offset = fireAt.getTime() % LANE_FIRE_PERIOD_MS;
  return (offset > 0 && offset < FIRE_SETTLE_MS) || offset > LANE_FIRE_PERIOD_MS - FIRE_SETTLE_MS;
}

export const NOTE_MAX = 300;

export type HostState = "ok" | "silent" | "dormant";

export interface HostWatchEnv {
  DB: D1Database;
  EMAIL_JOBS?: Queue;
  ALERT_EMAIL_TECHNICAL?: string;
}

/** Pure: the machine-wide state (a) from the newest fire across all lanes. */
export function decideHostState(
  lastSeenAt: Date | null,
  now: Date,
  thresholdMs: number = HOST_SILENCE_THRESHOLD_MS
): { state: HostState; staleMinutes: number | null } {
  if (!lastSeenAt) return { state: "dormant", staleMinutes: null };
  const staleMs = now.getTime() - lastSeenAt.getTime();
  return {
    state: staleMs > thresholdMs ? "silent" : "ok",
    staleMinutes: Math.round(staleMs / 60_000),
  };
}

/**
 * The stamp note: `key=value` pairs joined by `;`. Values may carry `@<epoch
 * minutes>`. Unparseable parts are dropped, which never sends a "cleared" mail
 * for an alarm that was never raised.
 */
export function parseStampNote(note: string | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (note ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const key = part.slice(0, i);
    const value = part.slice(i + 1);
    if (/^[a-z0-9:-]+$/.test(key) && /^[a-z]+(@\d+)?$/.test(value)) out.set(key, value);
  }
  return out;
}

const splitAt = (v: string | undefined): { state: string | undefined; at: number | null } => {
  if (!v) return { state: undefined, at: null };
  const [state, at] = v.split("@");
  return { state, at: at ? Number(at) : null };
};
const toMin = (d: Date) => Math.floor(d.getTime() / 60_000);
const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Which (a) transitions mail John. Exactly two: into silent, and out of it. */
export function transitionToMail(
  prev: string | undefined,
  next: HostState
): "silent" | "cleared" | null {
  if (next === "silent" && prev !== "silent") return "silent";
  if (prev === "silent" && next === "ok") return "cleared";
  return null;
}

export interface LaneVerdict {
  lane: string;
  lastFireAt: string | null;
  lastRunAt: string | null;
  refusedSince: string | null;
  refusedReason: string | null;
  /** (b) ok | stuck */
  refused: "ok" | "stuck";
  /** (c) ok | stale (no run for 10h, or named in the open alert) | dormant (nothing posted yet) */
  noRun: "ok" | "stale" | "dormant";
}

export interface HostWatchResult {
  host: { state: HostState; lastFireAt: string | null; staleMinutes: number | null };
  lanes: LaneVerdict[];
  note: string;
  mailed: Array<{ lane: string; kind: string; subject: string }>;
}

interface Mail {
  lane: string;
  kind: string;
  subject: string;
  body: string[];
  /** Note entries to write if (and only if) the mail is enqueued. */
  onSent: Array<[string, string]>;
  /** Note entries to drop if (and only if) the mail is enqueued. */
  onSentDelete?: string[];
}

/** The open (c) alert: `open@<minute of its last mail>`. */
const NO_RUN_ALERT_KEY = "norun-alert";

interface StoppedLane {
  lane: string;
  runAt: Date | null;
  fireAt: Date | null;
  /** Epoch ms the 10h clock started from. */
  clockStart: number | null;
}

const noRunHours = (l: StoppedLane, now: Date) =>
  Math.floor((now.getTime() - (l.runAt?.getTime() ?? l.clockStart ?? now.getTime())) / 3_600_000);

function noRunSubject(stopped: StoppedLane[], now: Date, update: boolean): string {
  if (stopped.length === 1) {
    return `🚨 ${stopped[0].lane}: no completed queue run for ${noRunHours(stopped[0], now)} h`;
  }
  const names = stopped.map((l) => l.lane.replace(/^developer-/, "")).join(", ");
  return `🚨 ${update ? "Now " : ""}${stopped.length} lanes with no completed queue run: ${names}`;
}

const noRunLine = (l: StoppedLane, now: Date) => {
  const laneCronDead =
    l.fireAt !== null && now.getTime() - l.fireAt.getTime() > HOST_SILENCE_THRESHOLD_MS;
  return `${l.lane}: last completed run ${l.runAt?.toISOString() ?? "none recorded"}, last cron fire ${l.fireAt?.toISOString() ?? "none"}${laneCronDead ? " (this lane's own cron has stopped firing)" : ""}.`;
};

export async function runHostSilenceWatch(
  env: HostWatchEnv,
  options: { now?: Date; thresholdMs?: number } = {}
): Promise<HostWatchResult> {
  const now = options.now ?? new Date();
  const nowMin = toMin(now);
  const db = getDb(env.DB);

  const codes = [
    ...HOST_WATCHED_LANES.flatMap((l) => [hostCode(l), hostRunCode(l), hostRefusedCode(l)]),
    HOST_WATCH_CODE,
  ];
  const rows = await db
    .select({
      agentCode: agentHeartbeats.agentCode,
      lastSeenAt: agentHeartbeats.lastSeenAt,
      note: agentHeartbeats.note,
    })
    .from(agentHeartbeats)
    .where(inArray(agentHeartbeats.agentCode, codes));
  const byCode = new Map(rows.map((r) => [r.agentCode, r]));
  const prev = parseStampNote(byCode.get(HOST_WATCH_CODE)?.note);
  const next = new Map<string, string>();
  const mails: Mail[] = [];

  // ── (a) machine-wide: newest fire across every lane ──────────────────────────
  const fires = HOST_WATCHED_LANES.map((l) => byCode.get(hostCode(l))?.lastSeenAt ?? null).filter(
    (d): d is Date => d !== null
  );
  const newestFire = fires.length ? new Date(Math.max(...fires.map((d) => d.getTime()))) : null;
  const host = decideHostState(newestFire, now, options.thresholdMs);
  next.set("host", host.state);
  // Before OPE-1889 the note had one key, the MMATF lane's own code.
  const prevHost = prev.get("host") ?? prev.get("developer-claude-code");
  const hostMail = transitionToMail(prevHost, host.state);
  const hostCameBack = prevHost === "silent" && host.state === "ok";
  const machineDown = host.state === "silent";
  if (hostMail) {
    const subject =
      hostMail === "silent"
        ? `🚨 Battleship silent ${host.staleMinutes} min: no cron fire from any lane`
        : `✅ Battleship is back (cron firing again)`;
    mails.push({
      lane: "host",
      kind: hostMail,
      subject,
      body:
        hostMail === "silent"
          ? [
              `No cron fire from any of the ${HOST_WATCHED_LANES.length} lanes for ${host.staleMinutes} minutes (threshold 75). Newest fire: ${newestFire?.toISOString()}.`,
              "Every lane's queue-cron.sh posts on every 30-minute fire, including fires skipped by a long run, so this means cron itself is not running: Battleship is off, at the lock screen after a restart, or WSL is stopped.",
              "You'll get one more mail when it clears. (OPE-1637, OPE-1889)",
            ]
          : [`A lane posted again at ${newestFire?.toISOString()}. The cron is firing.`],
      onSent: [],
    });
  }

  // ── (b) per lane, and what (c) needs to know about each lane ──────────────────
  const lanes: LaneVerdict[] = [];
  /** Named in the open (c) alert and no run since. */
  const stillStopped: StoppedLane[] = [];
  /** Over 10h without a run and not yet named. */
  const newlyStopped: StoppedLane[] = [];
  /** Every lane the open alert has named, recovered or not. */
  const named: string[] = [];
  for (const lane of HOST_WATCHED_LANES) {
    const fireAt = byCode.get(hostCode(lane))?.lastSeenAt ?? null;
    const runAt = byCode.get(hostRunCode(lane))?.lastSeenAt ?? null;
    const refusedRow = byCode.get(hostRefusedCode(lane));
    // A refusal row older than the last run is stale (its delete may have failed).
    const refusedAt =
      refusedRow?.lastSeenAt && (!runAt || refusedRow.lastSeenAt > runAt)
        ? refusedRow.lastSeenAt
        : null;
    const reason = refusedAt ? (refusedRow?.note ?? null) : null;
    // The latest post from this lane was a refusal. A fire that then passed the
    // worktree sync and skipped (rc=4) posts no run, so without this a single
    // refusal followed by quiet skips read as "stuck" (review finding, PR #1982).
    // A fire seconds old has not said yet: the MMATF lane fires at :00, as this watch
    // reads. The row still existing then means every earlier invocation was refused.
    const fireSettling = fireAt !== null && now.getTime() - fireAt.getTime() < FIRE_SETTLE_MS;
    // A post older than the silence threshold says nothing about now: the machine may
    // have been down since, and this lane has not fired yet.
    const laneFresh =
      fireAt !== null && now.getTime() - fireAt.getTime() <= HOST_SILENCE_THRESHOLD_MS;
    const latestRefused =
      laneFresh && (fireSettling || (byCode.get(hostCode(lane))?.note ?? "").startsWith("refused"));

    // (b) refused and stuck
    const refusedKey = `refused:${lane}`;
    const prevRefused = splitAt(prev.get(refusedKey));
    // While a fire is settling, all we know is that every invocation BEFORE it was
    // refused, so the streak is measured to that fire, not to now. Otherwise a lane
    // fixed just before the fire 2 h into its streak is mailed as stuck while its good
    // run is starting (2026-11-24: refused 18:00-19:30 UTC, the 20:00 fire ran; OPE-1935).
    // Less FIRE_SETTLE_MS: stamps are whole seconds and a refusal posts 1-3 s after its
    // fire, so the fire 2 h on can land a second "later" than the first refusal.
    //
    // OPE-1937 — the same holds when the watch reads BEFORE a due fire has posted (a
    // late post: the latest fire row is the previous half hour's). That fire may be
    // the fixed one, so the streak is known only to just before it, as when settling.
    const sinceFire = fireAt !== null ? now.getTime() - fireAt.getTime() : null;
    const fireDue =
      !fireSettling &&
      sinceFire !== null &&
      sinceFire >= LANE_FIRE_PERIOD_MS - FIRE_SETTLE_MS &&
      sinceFire < LANE_FIRE_PERIOD_MS + FIRE_SETTLE_MS;
    const knownRefusedUntil =
      fireSettling && fireAt && fireAt < now
        ? new Date(fireAt.getTime() - FIRE_SETTLE_MS)
        : fireDue
          ? new Date(now.getTime() - FIRE_SETTLE_MS)
          : now;
    // Inline (not a helper) so TypeScript keeps `refusedAt` narrowed where `stuck` is true.
    const stuck =
      refusedAt !== null &&
      latestRefused &&
      knownRefusedUntil.getTime() - refusedAt.getTime() > REFUSED_STUCK_MS;
    // Over 2h by the clock but not yet known stuck: (b) may mail next hour, so (c) holds.
    const stuckPending =
      !stuck &&
      refusedAt !== null &&
      latestRefused &&
      now.getTime() - refusedAt.getTime() > REFUSED_STUCK_MS;
    // A run since the last (b) mail ends that alarm, even if a new streak has begun.
    const ranSinceMail =
      prevRefused.state === "stuck" &&
      prevRefused.at !== null &&
      runAt !== null &&
      toMin(runAt) >= prevRefused.at;
    if (machineDown) {
      // (a) speaks for every lane while the machine is down; hold (b) as it was.
      next.set(refusedKey, prev.get(refusedKey) ?? "ok");
    } else if (stuck && !ranSinceMail) {
      const due =
        prevRefused.state !== "stuck" ||
        prevRefused.at === null ||
        // One minute of slack: both times are floored to the minute. Measured to the
        // same point as `stuck`: a settling fire 4h on may be the one that was fixed,
        // so the reminder waits an hour rather than land on its good run (OPE-1936).
        (toMin(knownRefusedUntil) - prevRefused.at) * 60_000 >= REFUSED_REPEAT_MS - 60_000;
      // Until a mail is enqueued, carry the previous state forward (retry next hour).
      next.set(refusedKey, prev.get(refusedKey) ?? "ok");
      if (due) {
        const hours = Math.round(((now.getTime() - refusedAt.getTime()) / 3_600_000) * 10) / 10;
        const repeat = prevRefused.state === "stuck";
        mails.push({
          lane,
          kind: repeat ? "refused-repeat" : "refused",
          subject: `🚨 ${lane} ${repeat ? "still " : ""}refused for ${hours} h: no queue run since`,
          body: [
            `Every run of ${lane} since ${refusedAt.toISOString()} was refused before it started, and no run has succeeded since. Reason from the latest refusal: ${reason ?? "(none given)"}.`,
            `Last real run: ${runAt?.toISOString() ?? "none recorded"}.`,
            // A lane whose fire lands on the watch minute has its reminder held an hour
            // every cycle (OPE-1936): say 5, not 4. Decided by the lane, not by this
            // read, which may be the one late or early read of the streak (OPE-1937).
            `Cron is still firing, so the Battleship alarm stays quiet; this one fires instead. Fix the worktree (or whatever the reason says) and the next run clears it. You'll get a reminder every ${firesOnWatchMinute(fireAt) ? 5 : 4} hours while it stays stuck, and one mail when it clears. (OPE-1876, OPE-1889)`,
          ],
          onSent: [[refusedKey, `stuck@${nowMin}`]],
        });
      }
    } else if (prevRefused.state === "stuck" && (refusedAt === null || ranSinceMail)) {
      // Was stuck; the refusal streak is gone (a run, or a fire that was not
      // refused, removed the row): cleared. While the row still exists but the
      // latest post is not a refusal (a race with the fire, or a skip before the
      // next fire breaks the streak), the state is carried below instead.
      next.set(refusedKey, prev.get(refusedKey)!);
      mails.push({
        lane,
        kind: "refused-cleared",
        subject: refusedAt
          ? `✅ ${lane} completed a queue run after being refused`
          : `✅ ${lane} is no longer being refused`,
        body: [
          refusedAt
            ? `${lane} completed a run at ${runAt?.toISOString()}. It has been refused again since ${refusedAt.toISOString()}; you'll get a new mail if that lasts over 2 hours. (OPE-1889)`
            : `${lane}'s latest cron fires were not refused. Last real run: ${runAt?.toISOString() ?? "none recorded"}. (OPE-1889)`,
        ],
        onSent: [[refusedKey, "ok"]],
      });
    } else {
      // Refused but under 2h (or never refused): not stuck. Keep an unsent stuck
      // state if a run has not cleared it yet; otherwise ok.
      next.set(refusedKey, prevRefused.state === "stuck" ? prev.get(refusedKey)! : "ok");
    }

    // (c) The 10h clock starts at the last run, or at `clock:<lane>` if that is later:
    // when the machine came back, when a (b) alarm cleared, or, for a lane that has
    // never posted a run, the first hour the watch saw it fire. Those give the lane
    // time to finish a run before (c) speaks. They never count as a recovery.
    const clockKey = `clock:${lane}`;
    const refusalCleared = prevRefused.state === "stuck" && refusedAt === null;
    // (b) goes quiet about a lane whose own cron has died, so (c) must not wait for it.
    const refusalOpen = stuck || stuckPending || (prevRefused.state === "stuck" && laneFresh);
    let clockMin = splitAt(prev.get(clockKey)).at;
    if (!machineDown && (hostCameBack || refusalCleared)) clockMin = nowMin;
    if (!runAt && fireAt && clockMin === null) clockMin = nowMin;
    if (clockMin !== null && (!runAt || clockMin > toMin(runAt))) {
      next.set(clockKey, `from@${clockMin}`);
    } else {
      clockMin = null;
    }
    const clockStart = clockMin !== null ? clockMin * 60_000 : (runAt?.getTime() ?? null);
    const overdue = clockStart !== null && now.getTime() - clockStart > NO_RUN_THRESHOLD_MS;

    // Named in the open alert: only a run recorded since then takes the lane out of it.
    const namedKey = `norun:${lane}`;
    const namedAt = splitAt(prev.get(namedKey)).at;
    const stopped = namedAt !== null && !(runAt && toMin(runAt) >= namedAt);
    if (namedAt !== null) {
      next.set(namedKey, prev.get(namedKey)!);
      named.push(lane);
    }
    const info: StoppedLane = { lane, runAt, fireAt, clockStart };
    if (stopped) stillStopped.push(info);
    else if (overdue && !refusalOpen) newlyStopped.push(info);
    const noRun: LaneVerdict["noRun"] =
      stopped || overdue ? "stale" : clockStart === null ? "dormant" : "ok";

    lanes.push({
      lane,
      lastFireAt: fireAt?.toISOString() ?? null,
      lastRunAt: runAt?.toISOString() ?? null,
      refusedSince: refusedAt?.toISOString() ?? null,
      refusedReason: reason,
      refused: stuck && !machineDown ? "stuck" : "ok",
      noRun,
    });
  }

  // ── (c) one alert for every lane ─────────────────────────────────────────────
  // While the machine is down (a) speaks for every lane, so the alert is held as it was.
  const prevAlert = prev.get(NO_RUN_ALERT_KEY);
  const lastAlertMin = splitAt(prevAlert).at;
  if (prevAlert) next.set(NO_RUN_ALERT_KEY, prevAlert);
  const cronFresh = newestFire !== null && now.getTime() - newestFire.getTime() <= CRON_FRESH_MS;
  if (!machineDown) {
    if (newlyStopped.length > 0) {
      const update = lastAlertMin !== null;
      // One minute of slack: both times are floored to the minute.
      const due = !update || (nowMin - lastAlertMin) * 60_000 >= NO_RUN_UPDATE_MS - 60_000;
      if (cronFresh && due) {
        const all = [...stillStopped, ...newlyStopped];
        mails.push({
          lane: "lanes",
          kind: update ? "norun-update" : "norun",
          subject: noRunSubject(all, now, update),
          body: [
            ...all.map((l) => noRunLine(l, now)),
            all.length > 1
              ? "Battleship's cron is firing, but these lanes have not completed a run. More than one lane usually means a shared cause, such as the weekly usage limit."
              : "Battleship's cron is firing, but this lane has not completed a run: its runs may be failing, being killed, or not starting.",
            "A healthy lane completes a run at least every 9.5 hours. Check ~/logs/queue-<agent>.log on Battleship. You'll get an update at most every 4 hours if another lane stops, and one mail when every lane named has completed a run. (OPE-1889)",
          ],
          onSent: [
            [NO_RUN_ALERT_KEY, `open@${nowMin}`],
            ...newlyStopped.map((l): [string, string] => [`norun:${l.lane}`, `alert@${nowMin}`]),
          ],
        });
      }
    } else if (prevAlert && stillStopped.length === 0) {
      mails.push({
        lane: "lanes",
        kind: "norun-cleared",
        subject:
          named.length === 1
            ? `✅ ${named[0]} completed a queue run again`
            : `✅ All ${named.length} stopped lanes have completed a queue run again`,
        body: [`Completed a run since the alert: ${named.join(", ")}. (OPE-1889)`],
        onSent: [],
        onSentDelete: [NO_RUN_ALERT_KEY, ...named.map((l) => `norun:${l}`)],
      });
    }
  }

  // ── send; a mail that fails to enqueue leaves its state unchanged (retry) ────
  const mailed: HostWatchResult["mailed"] = [];
  for (const m of mails) {
    if (!env.ALERT_EMAIL_TECHNICAL || !env.EMAIL_JOBS) {
      await logError(env.DB, {
        level: "warn",
        source: "mcp:schedule:host-silence-watch",
        message: `[host-silence] would mail (${m.subject}) but ALERT_EMAIL_TECHNICAL/EMAIL_JOBS not configured`,
      });
      if (m.lane === "host") next.set("host", prevHost ?? "dormant");
      continue;
    }
    try {
      await sendEmailJob(env.EMAIL_JOBS, env.DB, {
        to: env.ALERT_EMAIL_TECHNICAL,
        subject: m.subject,
        text: `${m.body.join("\n\n")}\n\nSent by the Cloudflare host-silence watch, which does not run on Battleship.\n`,
        html: `<p><strong>${escapeHtml(m.subject)}</strong></p>${m.body.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}`,
        source: "host-silence-watch",
      });
      for (const [k, v] of m.onSent) next.set(k, v);
      for (const k of m.onSentDelete ?? []) next.delete(k);
      mailed.push({ lane: m.lane, kind: m.kind, subject: m.subject });
    } catch (error) {
      await logError(env.DB, {
        source: "mcp:schedule:host-silence-watch",
        message: "[host-silence] alert enqueue failed",
        error,
      });
      if (m.lane === "host") next.set("host", prevHost ?? "dormant"); // retry next hour
    }
  }

  const note = [...next.entries()].map(([k, v]) => `${k}=${v}`).join(";");
  // Stamp LAST, so a crash above never looks like a healthy run.
  await db
    .insert(agentHeartbeats)
    .values({
      id: crypto.randomUUID(),
      agentCode: HOST_WATCH_CODE,
      kind: "watchdog",
      lastSeenAt: now,
      note,
    })
    .onConflictDoUpdate({
      target: agentHeartbeats.agentCode,
      set: { lastSeenAt: now, kind: "watchdog", note },
    });

  console.log(`[cron] host-silence ${note}; mailed ${mailed.length}`);
  return {
    host: {
      state: host.state,
      lastFireAt: newestFire?.toISOString() ?? null,
      staleMinutes: host.staleMinutes,
    },
    lanes,
    note,
    mailed,
  };
}

async function upsertHostRow(d1: D1Database, code: string, note: string | null, now: Date) {
  await getDb(d1)
    .insert(agentHeartbeats)
    .values({ id: crypto.randomUUID(), agentCode: code, kind: HOST_KIND, lastSeenAt: now, note })
    .onConflictDoUpdate({
      target: agentHeartbeats.agentCode,
      set: { lastSeenAt: now, kind: HOST_KIND, note },
    });
}

/**
 * The write behind `POST /host-heartbeat`. Only `host*:<watched lane>` rows with
 * kind='host' can be written — the token cannot touch a `kind='agent'` row, so it
 * cannot keep the daily watchdog quiet.
 *
 * Every post (any kind) stamps the fire row: a run or a refusal also proves cron
 * fired. `run` stamps the run row and deletes the refusal row. `refused` keeps the
 * FIRST refusal of the current streak (time), refreshing only its reason. A `fire`
 * whose previous invocation was not refused ends the streak (deletes the row). A post
 * after more than 75 min of silence restarts the streak's clock.
 */
export async function recordHostHeartbeat(
  d1: D1Database,
  lane: HostWatchedLane,
  note: string | null,
  now: Date = new Date(),
  kind: HostPostKind = "fire"
): Promise<void> {
  let capped = note === null ? null : note.slice(0, NOTE_MAX);
  // The watch reads "the lane's latest post was a refusal" from this prefix.
  if (kind === "refused" && !(capped ?? "").startsWith("refused")) {
    capped = `refused: ${capped ?? ""}`.slice(0, NOTE_MAX);
  }
  const db = getDb(d1);
  // The lane's previous post, before this one replaces it.
  const [last] =
    kind === "run"
      ? []
      : await db
          .select({ note: agentHeartbeats.note, lastSeenAt: agentHeartbeats.lastSeenAt })
          .from(agentHeartbeats)
          .where(eq(agentHeartbeats.agentCode, hostCode(lane)))
          .limit(1);
  // After an outage a streak restarts from now: nothing was refused while cron was off.
  const afterGap =
    last !== undefined && now.getTime() - last.lastSeenAt.getTime() > HOST_SILENCE_THRESHOLD_MS;
  if (kind === "fire") {
    // A fire whose previous invocation was NOT refused (it ran, skipped, or was
    // lock-held by a live run) ends any refusal streak, so the next refusal
    // starts a fresh 2h clock instead of inheriting an old first-refusal time.
    if (!(last?.note ?? "").startsWith("refused")) {
      await db.delete(agentHeartbeats).where(eq(agentHeartbeats.agentCode, hostRefusedCode(lane)));
    } else if (afterGap) {
      // Kept, not deleted: this fire may be refused too, and a missing row reads as cleared.
      await db
        .update(agentHeartbeats)
        .set({ lastSeenAt: now })
        .where(eq(agentHeartbeats.agentCode, hostRefusedCode(lane)));
    }
  }
  await upsertHostRow(d1, hostCode(lane), capped, now);
  if (kind === "run") {
    await upsertHostRow(d1, hostRunCode(lane), capped, now);
    await db.delete(agentHeartbeats).where(eq(agentHeartbeats.agentCode, hostRefusedCode(lane)));
  } else if (kind === "refused") {
    await db
      .insert(agentHeartbeats)
      .values({
        id: crypto.randomUUID(),
        agentCode: hostRefusedCode(lane),
        kind: HOST_KIND,
        lastSeenAt: now,
        note: capped,
      })
      .onConflictDoUpdate({
        target: agentHeartbeats.agentCode,
        set: afterGap ? { note: capped, lastSeenAt: now } : { note: capped },
      });
  }
}

export const isWatchedLane = (lane: unknown): lane is HostWatchedLane =>
  typeof lane === "string" && (HOST_WATCHED_LANES as readonly string[]).includes(lane);

export const isHostPostKind = (kind: unknown): kind is HostPostKind =>
  typeof kind === "string" && (HOST_POST_KINDS as readonly string[]).includes(kind);
