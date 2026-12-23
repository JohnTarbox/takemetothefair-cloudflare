/**
 * OPE-308 (alert diet E2) — one Monday inventory email instead of daily ones.
 *
 * Measured on 2026-08-03 from `email_send_ledger` (30d): the operator received
 * automation mail on essentially every single day — promoter-enrichment 22/22,
 * roster-research 16/16, plus the goodwill canary and two others. Individually
 * each was defensible; together they were a daily stream nobody could act on,
 * which is how a channel stops being read.
 *
 * Inventories answer "how big is the backlog" — a question with a weekly
 * rhythm, not a daily one. So they fold into a single Monday summary carrying
 * the count AND the week-over-week delta, which is the part that actually tells
 * an operator whether to care.
 *
 * SCOPE, deliberately narrower than the ticket in one place: the goodwill
 * canary's THRESHOLD ALARM is left intact. The ticket lists "goodwill queue
 * count" among the inventories to fold, and its open count does appear below —
 * but that sender is a conditional RED/YELLOW growth alarm, and it fired 23/23
 * days only because the OPE-305 duplicate explosion made the queue grow every
 * single day. With that fixed (7,193 → 199 open) it should fall quiet on its
 * own. Folding it away would delete a working alarm to solve a problem that no
 * longer exists. Reported here as inventory; still able to shout on real growth.
 */
import {
  formatDarkCapabilitiesSection,
  readCapabilityFlags,
} from "./inventory-dark-capabilities.js";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
  dedupSweepSnapshots,
  events,
  inboundEmails,
  promoters,
  eventDiscrepancies,
  tunableThresholds,
} from "./schema.js";
import type { Env } from "./index.js";
import { getDb, type Db } from "./db.js";
import { logError } from "./logger.js";
import { vendorCategoryWatchRuns, weeklyInventoryState } from "./schema.js";
import { formatWatchSection, readLatestWatch } from "./vendor-category-watch.js";
import { countUnterminatedCrossings } from "./inbound/unterminated-crossings.js";
import { readOperatorQueues, totalWaiting } from "./operator-queue-notice.js";
import { salvageCandidateWhere } from "./inbound-exception-notice.js";
import { sendEmailJob } from "./email-jobs.js";

const SOURCE = "mcp:schedule:weekly-inventory";
const STATE_KEY = "default";

/** Monday. `getUTCDay()` is 0=Sunday, so Monday is 1. */
const MONDAY = 1;

export interface InventoryCounts {
  rosterResearch: number;
  promoterEnrichment: number;
  goodwillOpen: number;
  /**
   * OPE-308 — stale CPI reds still standing. NOT queried here: the main-app
   * scan computes it (it owns the action-queue half, which this Worker cannot
   * see) and parks it on the state row. Counting only the half visible from
   * MCP would produce a number labelled "reds" that silently excludes some —
   * worse than no number at all.
   */
  staleRed: number;
  /**
   * OPE-366 — crossings that entered a membrane and never came out, older than
   * the age threshold. A standing line even at zero: the whole defect this
   * closes is that the number existed and nobody was looking at it, so "0" has
   * to be something the operator SEES being reported, not an absence.
   */
  unterminatedCrossings: number;
}

/**
 * The three backlog counts. Predicates mirror the daily notices they replace —
 * deliberately the SAME conditions, so the weekly number is comparable with
 * what the operator has been reading, not a subtly different one.
 */
export async function readInventoryCounts(
  db: Db,
  opts: { now?: Date; unterminatedAgeHours?: number } = {}
): Promise<InventoryCounts> {
  const now = opts.now ?? new Date();
  const [roster, promoter, goodwill] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)` })
      .from(events)
      .where(
        and(
          eq(events.lifecycleStatus, "OCCURRED"),
          isNull(events.mergedInto),
          eq(events.vendorRosterStatus, "NEEDS_RESEARCH")
        )
      ),
    db
      .select({ n: sql<number>`count(*)` })
      .from(promoters)
      .where(eq(promoters.enrichmentStatus, "NEEDS_ENRICHMENT")),
    db
      .select({ n: sql<number>`count(*)` })
      .from(eventDiscrepancies)
      .where(eq(eventDiscrepancies.resolutionStatus, "open")),
  ]);
  // OPE-366 — queried here (not parked on the state row like staleRed) because
  // membrane_crossings lives in this Worker's D1 and is fully visible from MCP.
  const unterminated = await countUnterminatedCrossings(db, now, {
    ageHours: opts.unterminatedAgeHours,
  });

  return {
    rosterResearch: roster[0]?.n ?? 0,
    promoterEnrichment: promoter[0]?.n ?? 0,
    goodwillOpen: goodwill[0]?.n ?? 0,
    staleRed: 0, // filled from the state row by the caller — see the note above
    unterminatedCrossings: unterminated,
  };
}

/**
 * OPE-413 — the waiting-submissions block.
 *
 * Deliberately NOT another row in the counts table above. Those rows are
 * internal queues where a number is the whole story; this one has named members
 * of the public on the other end, and "pending_submissions: 9" hides the only
 * facts that matter — WHO is waiting, HOW LONG, and which rows can no longer be
 * approved at all because the fair already happened.
 *
 * Oldest first, addresses included, per the acceptance.
 */
export interface WaitingSubmission {
  name: string;
  ageDays: number;
  suggesterEmail: string | null;
  startDatePassed: boolean;
}

export async function readWaitingSubmissions(
  db: Db,
  now: Date = new Date()
): Promise<{ slaHours: number; waiting: WaitingSubmission[]; expired: WaitingSubmission[] }> {
  // Reads the SAME `tunable_thresholds` row the main app reads. One threshold,
  // two runtimes — a second copy of the number would drift the first time
  // somebody tuned one of them.
  let slaHours = 48;
  try {
    const [t] = await db
      .select({ value: tunableThresholds.value })
      .from(tunableThresholds)
      .where(eq(tunableThresholds.key, "pending_submission_sla_hours"))
      .limit(1);
    if (typeof t?.value === "number" && t.value > 0) slaHours = t.value;
  } catch {
    /* fall back to the published promise */
  }

  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

  const rows = await db
    .select({
      name: events.name,
      createdAt: events.createdAt,
      startDate: events.startDate,
      suggesterEmail: events.suggesterEmail,
    })
    .from(events)
    .where(
      and(
        eq(events.status, "PENDING"),
        isNull(events.mergedInto),
        // OPE-1834 — rollover DRAFTS are their own queue (a queue run reviews
        // and publishes them), not submissions awaiting review. NULL-safe:
        // most rows have no ingestion_method, and `<>` alone drops NULLs.
        sql`coalesce(${events.ingestionMethod}, '') <> 'auto_rollover'`
      )
    )
    .orderBy(events.createdAt);

  const shape = (r: (typeof rows)[number]): WaitingSubmission => ({
    name: r.name,
    ageDays: r.createdAt ? (now.getTime() - r.createdAt.getTime()) / 86_400_000 : 0,
    suggesterEmail: r.suggesterEmail ?? null,
    startDatePassed: r.startDate != null && r.startDate < todayStart,
  });

  const all = rows.map(shape);
  return {
    slaHours,
    // A person is waiting AND we are past the promise.
    waiting: all.filter(
      (r) => !r.startDatePassed && r.suggesterEmail && r.ageDays * 24 >= slaHours
    ),
    // Cannot be approved as-is at any age — a separate decision, not deeper backlog.
    expired: all.filter((r) => r.startDatePassed),
  };
}

/**
 * OPE-1585 — the standing items the daily digests no longer repeat. These
 * digests now send only when something changes, so this section is the one
 * place every still-open item is guaranteed to reappear each week.
 *
 * Each read fails soft to an "unavailable" line, never to a silent omission:
 * an inventory that quietly drops a section reads exactly like a clear queue.
 */
export async function readStandingItemsSection(db: Db, env: Env, now: Date): Promise<string> {
  const unavailable = "unavailable this week (read failed)";

  let operator: string;
  try {
    const counts = await readOperatorQueues(db, now, env as { EMAIL_REPLY_ENABLED?: string });
    const total = totalWaiting(counts);
    operator =
      total > 0
        ? `Operator queues: ${total} waiting (oldest ${counts.oldestDays}d)\n` +
          counts.lines.map((l) => ` • ${l}`).join("\n")
        : "Operator queues: 0 waiting";
  } catch {
    operator = `Operator queues: ${unavailable}`;
  }

  let inbound: string;
  try {
    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(inboundEmails)
      .where(salvageCandidateWhere);
    inbound = `Inbound-email triage: ${Number(row?.n ?? 0)} need a human to salvage`;
  } catch {
    inbound = `Inbound-email triage: ${unavailable}`;
  }

  let dedup: string;
  try {
    const rows = await db
      .select({
        surface: dedupSweepSnapshots.surface,
        clusters: dedupSweepSnapshots.totalClusters,
      })
      .from(dedupSweepSnapshots)
      .orderBy(desc(dedupSweepSnapshots.snapshotDate))
      .limit(3);
    dedup =
      rows.length > 0
        ? `Dedup clusters: ${rows.map((r) => `${r.surface} ${r.clusters}`).join(" · ")}`
        : `Dedup clusters: ${unavailable}`;
  } catch {
    dedup = `Dedup clusters: ${unavailable}`;
  }

  return `\n\nStanding items\n\n${operator}\n\n${inbound}\n\n${dedup}`;
}

/** `+12` / `-3` / `±0` — the delta is the part worth reading. */
export function formatDelta(current: number, prior: number | null): string {
  if (prior === null) return "—";
  const d = current - prior;
  if (d === 0) return "±0";
  return d > 0 ? `+${d}` : `${d}`;
}

/**
 * Should this run send? Monday only, and at most once per Monday.
 *
 * Date-keyed rather than "has 7 days elapsed" so a missed week doesn't shift
 * the cadence permanently — the operator gets Monday mail on Mondays.
 */
export function decideWeeklyInventory(today: Date, lastSentDate: string | null): boolean {
  if (today.getUTCDay() !== MONDAY) return false;
  return lastSentDate !== today.toISOString().slice(0, 10);
}

// Takes the worker `Env` directly, matching the sibling notices it replaces —
// the queue binding's message type is the union of every email job, so a local
// structural type would either couple this module to all of them or need a cast.
export async function runWeeklyInventoryNotice(env: Env): Promise<void> {
  const db = getDb(env.DB);
  const today = new Date();
  const todayIso = today.toISOString().slice(0, 10);

  let prior: {
    lastSentDate: string | null;
    /**
     * Prior counts are individually nullable, unlike the current ones. A column
     * added later has no history, and `formatDelta` renders a null prior as
     * "—". Typing this as `InventoryCounts` would force a 0 and fabricate a
     * delta on the first send after each new line is added.
     */
    counts: { [K in keyof InventoryCounts]: number | null } | null;
    staleRedCurrent: number;
  } = {
    lastSentDate: null,
    counts: null,
    staleRedCurrent: 0,
  };
  try {
    const row = await db.query.weeklyInventoryState.findFirst({
      where: eq(weeklyInventoryState.id, STATE_KEY),
    });
    if (row) {
      prior = {
        lastSentDate: row.lastSentDate,
        staleRedCurrent: row.staleRedCurrent ?? 0,
        counts: {
          rosterResearch: row.rosterResearchCount ?? 0,
          promoterEnrichment: row.promoterEnrichmentCount ?? 0,
          goodwillOpen: row.goodwillOpenCount ?? 0,
          staleRed: row.staleRedCount ?? 0,
          // OPE-366 — null (never snapshotted) must stay null so the Δ renders
          // as "—" rather than a fabricated ±0 on the first send.
          unterminatedCrossings: row.unterminatedCrossingsCount ?? null,
        },
      };
    }
  } catch (error) {
    await logError(env.DB, {
      source: SOURCE,
      message: "[weekly-inventory] state read failed",
      error,
    });
    return;
  }

  if (!decideWeeklyInventory(today, prior.lastSentDate)) {
    console.log(
      `[cron] weekly-inventory skip — day=${today.getUTCDay()} lastSent=${prior.lastSentDate ?? "never"}`
    );
    return;
  }

  let counts: InventoryCounts;
  try {
    counts = await readInventoryCounts(db);
    counts.staleRed = prior.staleRedCurrent;
  } catch (error) {
    await logError(env.DB, {
      source: SOURCE,
      message: "[weekly-inventory] count queries failed",
      error,
    });
    return;
  }

  const rows: { label: string; current: number; prior: number | null; href: string }[] = [
    {
      label: "Vendor-roster research",
      current: counts.rosterResearch,
      prior: prior.counts?.rosterResearch ?? null,
      href: "https://meetmeatthefair.com/admin/events",
    },
    {
      label: "Promoter enrichment",
      current: counts.promoterEnrichment,
      prior: prior.counts?.promoterEnrichment ?? null,
      href: "https://meetmeatthefair.com/admin/promoters",
    },
    {
      label: "Goodwill queue (open)",
      current: counts.goodwillOpen,
      prior: prior.counts?.goodwillOpen ?? null,
      href: "https://meetmeatthefair.com/admin/data-health",
    },
    {
      label: "CPI reds still standing",
      current: counts.staleRed,
      prior: prior.counts?.staleRed ?? null,
      href: "https://meetmeatthefair.com/admin/analytics",
    },
    {
      // OPE-366 — work that entered a membrane and never came out. Listed even
      // at zero: the defect being closed is that this number existed and had
      // no reader, so a visible 0 is the deliverable, not noise.
      label: "Unterminated crossings",
      current: counts.unterminatedCrossings,
      prior: prior.counts?.unterminatedCrossings ?? null,
      href: "https://meetmeatthefair.com/admin/data-health",
    },
  ];

  const total =
    counts.rosterResearch +
    counts.promoterEnrichment +
    counts.goodwillOpen +
    counts.staleRed +
    counts.unterminatedCrossings;
  const subject = `📋 MMATF Monday inventory — ${total} open across ${rows.length} queues`;
  // OPE-413 — people waiting, listed by name and age rather than counted.
  const submissions = await readWaitingSubmissions(db, today).catch(() => null);
  const waitingText =
    submissions && (submissions.waiting.length > 0 || submissions.expired.length > 0)
      ? `\n\nSubmissions waiting past the ${submissions.slaHours}h review promise` +
        (submissions.waiting.length > 0
          ? `:\n` +
            submissions.waiting
              .map(
                (w) =>
                  ` • ${Math.floor(w.ageDays)}d — ${w.name} — ${w.suggesterEmail ?? "no address"}`
              )
              .join("\n")
          : `: none`) +
        (submissions.expired.length > 0
          ? `\n\n⚠️ Past their event date — cannot be approved as-is, need a decision:\n` +
            submissions.expired.map((w) => ` • ${Math.floor(w.ageDays)}d — ${w.name}`).join("\n")
          : "")
      : "";

  // OPE-1164 — the vendor-category watch ran just before this (same cron,
  // chained); report today's run only, never a stale week.
  const watch = await readLatestWatch(db).catch(() => []);
  const watchRanToday = await db
    .select({ n: sql<number>`count(*)` })
    .from(vendorCategoryWatchRuns)
    .where(sql`${vendorCategoryWatchRuns.runAt} >= ${Math.floor(Date.parse(todayIso) / 1000)}`)
    .then((r) => (r[0]?.n ?? 0) > 0)
    .catch(() => false);
  const watchText = watchRanToday ? formatWatchSection(watch) : "";

  // OPE-1293 — the dark-capability inventory finally has a reader. Never
  // throws; a failed read renders as UNKNOWN, never as "all lit".
  const darkText = formatDarkCapabilitiesSection(
    await readCapabilityFlags(env as unknown as Parameters<typeof readCapabilityFlags>[0])
  );

  const standingText = await readStandingItemsSection(db, env, today);

  const textBody =
    `Backlog as of ${todayIso} (Δ vs last Monday):\n\n` +
    rows.map((r) => ` • ${r.label}: ${r.current} (${formatDelta(r.current, r.prior)})`).join("\n") +
    waitingText +
    standingText +
    watchText +
    darkText +
    `\n\nThis replaces the daily queue notices — alarms still push on condition.\n`;
  const htmlBody =
    `<p><strong>📋 MMATF Monday inventory</strong> — backlog as of ${todayIso}.</p>` +
    `<table cellpadding="6" style="border-collapse:collapse">` +
    `<tr><th align="left">Queue</th><th align="right">Open</th><th align="right">Δ week</th></tr>` +
    rows
      .map(
        (r) =>
          `<tr><td><a href="${r.href}">${r.label}</a></td>` +
          `<td align="right"><strong>${r.current}</strong></td>` +
          `<td align="right">${formatDelta(r.current, r.prior)}</td></tr>`
      )
      .join("") +
    `</table>` +
    `<pre style="white-space:pre-wrap;font-family:inherit">${standingText
      .trim()
      .replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] as string)}</pre>` +
    (watchText
      ? `<pre style="white-space:pre-wrap;font-family:inherit">${watchText
          .trim()
          .replace(
            /[&<>]/g,
            (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] as string
          )}</pre>`
      : "") +
    `<pre style="white-space:pre-wrap;font-family:inherit">${darkText
      .trim()
      .replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] as string)}</pre>` +
    `<p style="color:#666;font-size:12px">Replaces the daily queue notices. Alarms still push on condition.</p>`;

  const alertEmail = env.ALERT_EMAIL_TECHNICAL;
  if (alertEmail && env.EMAIL_JOBS) {
    try {
      await sendEmailJob(env.EMAIL_JOBS, env.DB, {
        to: alertEmail,
        subject,
        text: textBody,
        html: htmlBody,
        source: "weekly-inventory",
      });
      console.log(`[cron] weekly-inventory sent — total=${total} to=${alertEmail}`);
    } catch (error) {
      await logError(env.DB, {
        source: SOURCE,
        message: "[weekly-inventory] email enqueue failed",
        error,
        context: { counts },
      });
      // Do NOT stamp state on a failed send — next Monday's run should retry
      // rather than silently skip a week.
      return;
    }
  } else {
    await logError(env.DB, {
      level: "warn",
      source: SOURCE,
      message: `[weekly-inventory] would send (total=${total}) but ALERT_EMAIL_TECHNICAL/EMAIL_JOBS not configured`,
    });
  }

  try {
    await db
      .insert(weeklyInventoryState)
      .values({
        id: STATE_KEY,
        lastSentDate: todayIso,
        rosterResearchCount: counts.rosterResearch,
        promoterEnrichmentCount: counts.promoterEnrichment,
        goodwillOpenCount: counts.goodwillOpen,
        unterminatedCrossingsCount: counts.unterminatedCrossings,
        // Snapshot only. `staleRedCurrent` belongs to the main-app scan and is
        // deliberately absent from both branches of this upsert (OPE-308).
        staleRedCount: counts.staleRed,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: weeklyInventoryState.id,
        set: {
          lastSentDate: todayIso,
          rosterResearchCount: counts.rosterResearch,
          promoterEnrichmentCount: counts.promoterEnrichment,
          goodwillOpenCount: counts.goodwillOpen,
          unterminatedCrossingsCount: counts.unterminatedCrossings,
          staleRedCount: counts.staleRed,
          updatedAt: new Date(),
        },
      });
  } catch (error) {
    await logError(env.DB, {
      source: SOURCE,
      message: "[weekly-inventory] state write failed — next Monday may resend",
      error,
    });
  }
}
