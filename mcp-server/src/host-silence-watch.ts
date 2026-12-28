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
 *   (c) a lane has had no `run` for 7 h (the pre-check forces a real run at
 *       least every 6 h, so a healthy lane never gets there). Not mailed while
 *       (b) already covers the same lane.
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
/** (c) no real run for this long (pre-check HEARTBEAT = 6h, so 7h is never healthy). */
export const NO_RUN_THRESHOLD_MS = 7 * 60 * 60 * 1000;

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
  /** (c) ok | stale | dormant (fires seen, no run yet, under 7h) */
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
}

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
  const hostMail = transitionToMail(prev.get("host"), host.state);
  // When the machine comes back, (c) restarts every lane's clock from this minute:
  // an outage is (a)'s alarm, not five separate "no run" alarms (review, PR #1982).
  const prevHostUp = splitAt(prev.get("hostup")).at;
  const hostUpMin = prev.get("host") === "silent" && host.state === "ok" ? nowMin : prevHostUp;
  if (hostUpMin !== null) next.set("hostup", `up@${hostUpMin}`);
  const hostUpAt = hostUpMin !== null ? new Date(hostUpMin * 60_000) : null;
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

  // ── (b) + (c) per lane ───────────────────────────────────────────────────────
  const lanes: LaneVerdict[] = [];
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
    const latestRefused = (byCode.get(hostCode(lane))?.note ?? "").startsWith("refused");

    // (b) refused and stuck
    const refusedKey = `refused:${lane}`;
    const prevRefused = splitAt(prev.get(refusedKey));
    const stuck =
      refusedAt !== null && latestRefused && now.getTime() - refusedAt.getTime() > REFUSED_STUCK_MS;
    let refusedMailed = false;
    if (machineDown) {
      // (a) speaks for every lane while the machine is down; hold (b) as it was.
      next.set(refusedKey, prev.get(refusedKey) ?? "ok");
    } else if (stuck) {
      const due =
        prevRefused.state !== "stuck" ||
        prevRefused.at === null ||
        // One minute of slack: both times are floored to the minute.
        (nowMin - prevRefused.at) * 60_000 >= REFUSED_REPEAT_MS - 60_000;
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
            "Cron is still firing, so the Battleship alarm stays quiet; this one fires instead. Fix the worktree (or whatever the reason says) and the next run clears it. You'll get a reminder every 4 hours while it stays stuck, and one mail when it clears. (OPE-1876, OPE-1889)",
          ],
          onSent: [[refusedKey, `stuck@${nowMin}`]],
        });
        refusedMailed = true;
      }
    } else if (prevRefused.state === "stuck" && refusedAt === null) {
      // Was stuck; the refusal streak is gone (a run, or a fire that was not
      // refused, removed the row): cleared. While the row still exists but the
      // latest post is not a refusal (a race with the fire, or a skip before the
      // next fire breaks the streak), the state is carried below instead.
      next.set(refusedKey, prev.get(refusedKey)!);
      mails.push({
        lane,
        kind: "refused-cleared",
        subject: `✅ ${lane} is no longer being refused`,
        body: [
          `${lane}'s latest cron fires were not refused. Last real run: ${runAt?.toISOString() ?? "none recorded"}. (OPE-1889)`,
        ],
        onSent: [[refusedKey, "ok"]],
      });
    } else {
      // Refused but under 2h (or never refused): not stuck. Keep an unsent stuck
      // state if a run has not cleared it yet; otherwise ok.
      next.set(refusedKey, prevRefused.state === "stuck" ? prev.get(refusedKey)! : "ok");
    }

    // (c) no real run for 7h — a plain state machine over ok | stale | dormant[@since].
    const noRunKey = `norun:${lane}`;
    const prevNoRun = splitAt(prev.get(noRunKey));
    let noRun: LaneVerdict["noRun"];
    let cur: string; // the state this hour, before any mail decision
    let anchor: Date | null = runAt;
    if (runAt) {
      if (hostUpAt && hostUpAt > runAt) anchor = hostUpAt;
      noRun = now.getTime() - anchor!.getTime() > NO_RUN_THRESHOLD_MS ? "stale" : "ok";
      cur = noRun;
    } else if (!fireAt) {
      noRun = "dormant"; // nothing posted at all yet: deploy day must not page
      cur = "dormant";
    } else {
      // Fires but no run ever recorded: start the 7h clock the first hour we see
      // that, so a lane that never completes a run cannot stay dormant forever.
      let since = prevNoRun.state === "dormant" && prevNoRun.at !== null ? prevNoRun.at : nowMin;
      if (hostUpMin !== null && hostUpMin > since) since = hostUpMin;
      anchor = new Date(since * 60_000);
      noRun = now.getTime() - anchor.getTime() > NO_RUN_THRESHOLD_MS ? "stale" : "dormant";
      cur = noRun === "stale" ? "stale" : `dormant@${since}`;
    }
    const refusedClearing = mails.some((m) => m.lane === lane && m.kind === "refused-cleared");
    if (machineDown) {
      // (a) speaks for every lane; never "stale" on the way in, so no cleared mail later.
      next.set(noRunKey, prev.get(noRunKey) ?? (cur === "stale" ? "ok" : cur));
    } else if (cur === "stale" && prevNoRun.state !== "stale") {
      if (stuck) {
        next.set(noRunKey, "stale"); // (b) already speaks for this lane
      } else {
        next.set(noRunKey, prev.get(noRunKey) ?? "ok"); // until the mail is enqueued
        const hours = anchor ? Math.round((now.getTime() - anchor.getTime()) / 3_600_000) : null;
        mails.push({
          lane,
          kind: "norun",
          subject: `🚨 ${lane}: no completed queue run for ${hours ?? "7+"} h`,
          body: [
            `${lane} has not finished a queue run since ${runAt?.toISOString() ?? "this watch began tracking it"}. Cron is firing (last fire ${fireAt?.toISOString() ?? "none"}) and no refusal was reported, so runs are starting and not finishing, or exiting with an error.`,
            "The pre-check forces a real run at least every 6 hours, so a healthy lane never reaches 7. Check ~/logs/queue-<agent>.log on Battleship. You'll get one mail when a run completes. (OPE-1889)",
          ],
          onSent: [[noRunKey, "stale"]],
        });
      }
    } else if (cur === "ok" && prevNoRun.state === "stale") {
      if (refusedClearing || refusedMailed) {
        next.set(noRunKey, "ok"); // one "cleared" mail per recovery is enough
      } else {
        next.set(noRunKey, "stale"); // until the mail is enqueued
        mails.push({
          lane,
          kind: "norun-cleared",
          subject: `✅ ${lane} completed a queue run again`,
          body: [`${lane} finished a queue run at ${runAt?.toISOString()}. (OPE-1889)`],
          onSent: [[noRunKey, "ok"]],
        });
      }
    } else {
      next.set(noRunKey, cur);
    }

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

  // ── send; a mail that fails to enqueue leaves its state unchanged (retry) ────
  const mailed: HostWatchResult["mailed"] = [];
  for (const m of mails) {
    if (!env.ALERT_EMAIL_TECHNICAL || !env.EMAIL_JOBS) {
      await logError(env.DB, {
        level: "warn",
        source: "mcp:schedule:host-silence-watch",
        message: `[host-silence] would mail (${m.subject}) but ALERT_EMAIL_TECHNICAL/EMAIL_JOBS not configured`,
      });
      if (m.lane === "host") next.set("host", prev.get("host") ?? "dormant");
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
      mailed.push({ lane: m.lane, kind: m.kind, subject: m.subject });
    } catch (error) {
      await logError(env.DB, {
        source: "mcp:schedule:host-silence-watch",
        message: "[host-silence] alert enqueue failed",
        error,
      });
      if (m.lane === "host") next.set("host", prev.get("host") ?? "dormant"); // retry next hour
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
 * whose previous invocation was not refused ends the streak (deletes the row).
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
  if (kind === "fire") {
    // A fire whose previous invocation was NOT refused (it ran, skipped, or was
    // lock-held by a live run) ends any refusal streak, so the next refusal
    // starts a fresh 2h clock instead of inheriting an old first-refusal time.
    const [last] = await db
      .select({ note: agentHeartbeats.note })
      .from(agentHeartbeats)
      .where(eq(agentHeartbeats.agentCode, hostCode(lane)))
      .limit(1);
    if (!(last?.note ?? "").startsWith("refused")) {
      await db.delete(agentHeartbeats).where(eq(agentHeartbeats.agentCode, hostRefusedCode(lane)));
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
      .onConflictDoUpdate({ target: agentHeartbeats.agentCode, set: { note: capped } });
  }
}

export const isWatchedLane = (lane: unknown): lane is HostWatchedLane =>
  typeof lane === "string" && (HOST_WATCHED_LANES as readonly string[]).includes(lane);

export const isHostPostKind = (kind: unknown): kind is HostPostKind =>
  typeof kind === "string" && (HOST_POST_KINDS as readonly string[]).includes(kind);
