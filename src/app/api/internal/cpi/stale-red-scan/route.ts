export const dynamic = "force-dynamic";
import { NextResponse } from "next/server";
import { SITE_URL } from "@takemetothefair/constants";
import { withInternalKey } from "@/lib/api/with-auth";
import {
  getCloudflareEnv,
  getCloudflareRateLimitKv,
  type CloudflareStringEnvKey,
} from "@/lib/cloudflare";
import { getLatestKpiStates } from "@/lib/kpi-states";
import { loadActionQueue } from "@/lib/analytics-overview/activity";
import { enqueueEmail } from "@/lib/queues/producers";
import { logError } from "@/lib/logger";
import { persistStaleRedSignals } from "@/lib/cpi/stale-red-persistence";
import { retryOnD1Overload } from "@/lib/d1-overload";
import {
  faultSignatures,
  indexnowSubmissions,
  pendingSearchPings,
  weeklyInventoryState,
} from "@/lib/db/schema";
import { count, desc, eq, isNull } from "drizzle-orm";
import { getIndexNowQuota } from "@/lib/bing-webmaster";
import { assessAllIntegrationSilence, type IntegrationActivity } from "@/lib/integration-silence";
import { assessAllQueueFreeze } from "@/lib/queue-freeze";
import { assessAllDuplicateFlagDeadlines } from "@/lib/duplicates/flag-queue";
import { loadQueueFreezeThresholds } from "@/lib/queue-freeze-thresholds";
import { gatherQueueFlows, persistQueueSnapshots } from "@/lib/analytics-overview/queue-drain";
import { assessAllHeartbeat } from "@/lib/heartbeat";
import { assessPhotoEffectiveness } from "@/lib/photo-effectiveness/load";
import { assessPhotoIntakeStorage } from "@/lib/photo-intake-reconcile";
import { assessAllUncitedConfirmedDates } from "@/lib/uncited-confirmed-dates";
import { assessAllProjectedDateAttestation } from "@/lib/events/projected-date-attestation";
import {
  digestBytes,
  formatStaleRedDigest,
  selectStaleFaultReds,
  selectStaleReds,
  staleRedFingerprint,
  type StaleRed,
} from "@/lib/cpi/stale-reds";

/** OPE-308 — KV key holding the last-announced red set, so a persistent red
 *  stops re-mailing daily. See the change-detection block below. */
const STALE_RED_FINGERPRINT_KEY = "cpi:stale-red:last-fingerprint";

/**
 * OPE-1690 — how long a step waits before retrying after D1 refuses it for
 * load. On 12-30 and 12-31 the scan's last five steps (three checks, two writes)
 * all failed inside one ~3 s overload at 07:35:34–38Z and their work was lost.
 * D1's budget is a rolling 10-second window, so 3 s then 8 s lands the last try
 * after the window that refused the first. Worst case adds ~55 s to a cron run.
 */
const SCAN_OVERLOAD_RETRY_MS = [3000, 8000] as const;

/**
 * POST /api/internal/cpi/stale-red-scan  (OPE-75 — CPI Move 1)
 *
 * Turns the pull-only dashboard into a self-escalating loop. Rebuilds the §6.3
 * action queue via the same path the overview page uses (latest KPI states →
 * loadActionQueue), picks the P0/P1 signals that have been red past their
 * threshold, and — when any exist and ALERT_EMAIL_TECHNICAL is set — enqueues
 * ONE operator digest. Auth: X-Internal-Key (called by the MCP daily cron).
 *
 * Best-effort + defensive by contract: the email send is fire-and-forget (a
 * failure returns ok:true with sent:false and logs, never 500s) and the whole
 * scan is wrapped so it never throws. De-dup/cadence is inherent — the daily
 * cron fires this at most once/day, re-listing whatever is currently stale, so
 * a persistent problem keeps nagging daily (the whole point vs. the IndexNow
 * silence) without producing a per-run flood.
 */

/** Read a runtime env var via CF bindings; falls back to process.env for local/dev. */
function getRuntimeEnv(key: CloudflareStringEnvKey): string | undefined {
  try {
    return getCloudflareEnv()[key];
  } catch {
    return process.env[key];
  }
}

/**
 * OPE-243 — build the outbound-integration activity table the silence detector
 * reads. Today: IndexNow (Bing). cf-email deliverability (OPE-177) and the Bing
 * sitemap resubmit are the next slots — add a record here, no other change.
 *
 * IndexNow silence signal:
 *   - lastSuccessAt : most recent indexnow_submissions row with status='success'
 *     (NOT the most recent attempt — the pause writes `skipped` rows hourly, and
 *     a skip is a deferral, never a success).
 *   - shouldBeActive: there are unflushed pending_search_pings — i.e. real URLs
 *     queued and waiting. Silence with an empty queue is legitimately idle.
 *   - activeReason  : queue depth + Bing monthly quota remaining, for the digest.
 */
async function gatherIntegrationActivity(
  db: Parameters<typeof loadActionQueue>[0]
): Promise<IntegrationActivity[]> {
  const [lastSuccess] = await db
    .select({ timestamp: indexnowSubmissions.timestamp })
    .from(indexnowSubmissions)
    .where(eq(indexnowSubmissions.status, "success"))
    .orderBy(desc(indexnowSubmissions.timestamp))
    .limit(1);

  const [pendingRow] = await db
    .select({ n: count() })
    .from(pendingSearchPings)
    .where(isNull(pendingSearchPings.flushedAt));
  const pendingCount = Number(pendingRow?.n ?? 0);

  const [oldestPending] = await db
    .select({ queuedAt: pendingSearchPings.queuedAt })
    .from(pendingSearchPings)
    .where(isNull(pendingSearchPings.flushedAt))
    .orderBy(pendingSearchPings.queuedAt)
    .limit(1);

  let quotaNote = "quota unknown";
  try {
    const env = getCloudflareEnv();
    const quota = await getIndexNowQuota(env);
    quotaNote = `Bing monthly quota ${quota.monthlyRemaining}/${quota.monthlyQuota} unspent`;
  } catch {
    // Quota is a nice-to-have detail for the digest body — never block the
    // silence check on the Bing API being reachable.
  }

  return [
    {
      name: "IndexNow (Bing)",
      refKey: "integration-silence:indexnow",
      href: `${SITE_URL}/admin/analytics?tab=site-health`,
      lastSuccessAt: lastSuccess?.timestamp ?? null,
      silentSinceAt: oldestPending?.queuedAt ?? null,
      // Only red when there's real queued work — an empty queue is idle, not silent.
      shouldBeActive: pendingCount > 0,
      activeReason: `${pendingCount} URL(s) queued and unsubmitted; ${quotaNote}`,
    },
  ];
}

export const POST = withInternalKey({ source: "cpi:stale-red-scan" }, async ({ db }) => {
  try {
    const now = new Date();
    // OPE-1967 — the checks below that fell into their catch this run. A check
    // that failed contributes no reds, so its signals are ABSENT, not cleared:
    // while this is non-empty the scan must not resolve, recount or announce.
    const degraded: string[] = [];
    const kpiStates = await getLatestKpiStates(db);
    const actionQueue = await loadActionQueue(db, kpiStates);
    const reds = selectStaleReds(actionQueue, now);

    // OPE-83 — merge persistent render-fault reds so a crash-on-every-load page
    // escalates through the same digest instead of waiting on a human report.
    // Defensive: a failure loading the fault ledger degrades to action-queue
    // reds only, so it never breaks the existing KPI stale-red scan.
    let faultReds: StaleRed[] = [];
    try {
      const faultRows = await db
        .select({
          signature: faultSignatures.signature,
          route: faultSignatures.route,
          status: faultSignatures.status,
          firstSeen: faultSignatures.firstSeen,
          // OPE-1096 — `lastSeen` decides whether the fault is still happening
          // and `errorClass` is what the digest groups by. Neither was selected
          // before, so the digest could only age a signature from its FIRST
          // occurrence and could only print it per-route.
          lastSeen: faultSignatures.lastSeen,
          errorClass: faultSignatures.errorClass,
        })
        .from(faultSignatures);
      faultReds = selectStaleFaultReds(
        faultRows.map((r) => ({
          signature: r.signature,
          route: r.route,
          status: r.status,
          firstSeen: r.firstSeen.getTime(),
          lastSeen: r.lastSeen.getTime(),
          errorClass: r.errorClass,
        })),
        now
      );
    } catch (err) {
      degraded.push("fault-reds");
      await logError(db, {
        level: "warn",
        source: "cpi:stale-red-scan",
        message: "fault-red load failed; degrading to action-queue reds",
        error: err,
      });
    }

    // OPE-243 — merge outbound-integration SILENCE reds so a "0 successes while
    // there's queued work" integration (IndexNow silent for 20 days behind
    // Bing's rate latch) escalates through THIS digest instead of a warn log
    // nobody reads. Defensive: any failure gathering integration state degrades
    // to KPI + fault reds only, never breaking the existing scan.
    let integrationReds: StaleRed[] = [];
    try {
      const integrations = await gatherIntegrationActivity(db);
      integrationReds = assessAllIntegrationSilence(integrations, now);
    } catch (err) {
      degraded.push("integration-silence");
      await logError(db, {
        level: "warn",
        source: "cpi:stale-red-scan",
        message: "integration-silence load failed; degrading to KPI + fault reds",
        error: err,
      });
    }

    // OPE-247 — merge frozen/slow-draining WORK-QUEUE reds (event discrepancies,
    // the three enrichment-review queues, site-health, inbound exceptions) and
    // persist today's drain snapshot for the /admin/analytics tile + trend. The
    // failure this catches: the discrepancy queue grew to 5,890 with 0 daily
    // resolutions and no tile showed it. Defensive: any failure degrades to the
    // prior reds, never breaking the scan.
    let queueReds: StaleRed[] = [];
    let flows: Awaited<ReturnType<typeof gatherQueueFlows>> | null = null;
    try {
      flows = await gatherQueueFlows(db, now);
      // OPE-497 scope 5 — the frozen/slow-drain gates were code constants, so an
      // operator inspecting the database could not see what the alert checked.
      // Absent rows fall back to the same constants, so a missing threshold
      // degrades to today's behaviour rather than to silence.
      queueReds = assessAllQueueFreeze(flows, now, await loadQueueFreezeThresholds(db));
    } catch (err) {
      degraded.push("queue-drain");
      await logError(db, {
        level: "warn",
        source: "cpi:stale-red-scan",
        message: "queue-drain load failed; degrading to KPI + fault + integration reds",
        error: err,
      });
    }
    // Persist AFTER assessing so the inbound queue's outflow delta reads the
    // prior day's row, not today's.
    //
    // OPE-1968 — its own try, outside the degraded set: a failed snapshot write
    // happens after the queue reds were measured, so the red set is complete and
    // holding back the digest for it would be wrong. A snapshot write that keeps
    // failing is still caught: it is the evidence cpi-scan-watchdog reads.
    //
    // OPE-1969 — kept on purpose: if `gatherQueueFlows` succeeded but the
    // freeze assessment above threw, the run counts as degraded (`queue-drain`)
    // AND the snapshot is still written. The flows were measured, so the row is
    // true; skipping it would only open a gap in the outflow history.
    if (flows) {
      const measured = flows;
      try {
        await retryOnD1Overload(
          () => persistQueueSnapshots(db, measured, now),
          SCAN_OVERLOAD_RETRY_MS
        );
      } catch (err) {
        await logError(db, {
          level: "warn",
          source: "cpi:stale-red-scan",
          message: "queue-drain snapshot write failed; reds unaffected",
          error: err,
        });
      }
    }

    // OPE-246 — merge post-ship first-evidence heartbeat reds: a shipped write/
    // cron path that has gone SILENT (0 evidence rows past its window) escalates
    // through this digest instead of a human noticing weeks later. Dormant/gated
    // probes (enabled_at NULL) never fire. Defensive: degrades to the prior reds.
    let heartbeatReds: StaleRed[] = [];
    try {
      heartbeatReds = await assessAllHeartbeat(db, now);
    } catch (err) {
      degraded.push("heartbeat");
      await logError(db, {
        level: "warn",
        source: "cpi:stale-red-scan",
        message: "heartbeat load failed; degrading to KPI + fault + integration + queue reds",
        error: err,
      });
    }

    // OPE-226 — merge photo-effectiveness regressions. The one that matters is
    // the COMPLETENESS assertion, and it is not redundant with OPE-225's
    // `image-coverage-scan` heartbeat probe: that probe reads max(checked_at),
    // and a truncated scan still stamps checked_at on every row it DID write,
    // so it reads fresh evidence and stays green while entire entity types go
    // unmeasured. A liveness probe cannot see a partial write. Defensive:
    // degrades to the prior reds.
    let photoReds: StaleRed[] = [];
    try {
      photoReds = await assessPhotoEffectiveness(db, now);
    } catch (err) {
      degraded.push("photo-effectiveness");
      await logError(db, {
        level: "warn",
        source: "cpi:stale-red-scan",
        message: "photo-effectiveness load failed; degrading to the prior reds",
        error: err,
      });
    }

    // OPE-403 — merge the photo-intake storage reconciliation. Same reasoning as
    // the OPE-226 block above, one lane over: the `photo-intake` heartbeat probe
    // reads max(received_at) and stayed GREEN through the 2026-08-15 failure,
    // because the emails kept arriving — it is the write at the far end that
    // stopped. A liveness probe cannot see a partial write, so this compares
    // what we acknowledged against what we stored. Defensive: degrades to the
    // prior reds.
    let photoIntakeReds: StaleRed[] = [];
    try {
      photoIntakeReds = await assessPhotoIntakeStorage(db, now);
    } catch (err) {
      degraded.push("photo-intake");
      await logError(db, {
        level: "warn",
        source: "cpi:stale-red-scan",
        message: "photo-intake reconciliation failed; degrading to the prior reds",
        error: err,
      });
    }

    // OPE-384 stage 5 — the Dartmouth failure, escalated rather than counted.
    //
    // `dates_confirmed = 1` with no citation behind it looks exactly like a
    // date somebody verified, and stage 6 already counts these. Counting is not
    // escalation: a number on a dashboard is the same pull-only posture that
    // let IndexNow sit dead for two weeks in plain sight. One red for the
    // condition, not one per event. Defensive, like every block above.
    let uncitedDateReds: StaleRed[] = [];
    try {
      uncitedDateReds = await retryOnD1Overload(
        () => assessAllUncitedConfirmedDates(db, now),
        SCAN_OVERLOAD_RETRY_MS
      );
    } catch (err) {
      degraded.push("uncited-confirmed-dates");
      await logError(db, {
        level: "warn",
        source: "cpi:stale-red-scan",
        message: "uncited confirmed-dates scan failed; degrading to the prior reds",
        error: err,
      });
    }

    // OPE-740 scope 5 — projected dates nothing can ever check.
    //
    // The sibling of the block above, and deliberately a narrower claim. A
    // rolled-forward date is now visibly labelled "Projected from last year",
    // which is honest, and for 99 of the 124 the hedge is temporary: OPE-814
    // widened the drift sweep to reach TENTATIVE promoter-domain rows outside
    // the forward window, which is exactly what these 2027-dated rows needed.
    //
    // The 23 with no citation, no event_days and no source_url have no such
    // path. There is nowhere to look, so no sweep resolves them and they do not
    // age out — they age IN, as 2027 approaches. Defensive, like every block
    // above: a failure here degrades to the prior reds rather than the scan.
    let projectedDateReds: StaleRed[] = [];
    try {
      projectedDateReds = await retryOnD1Overload(
        () => assessAllProjectedDateAttestation(db, now),
        SCAN_OVERLOAD_RETRY_MS
      );
    } catch (err) {
      degraded.push("projected-date-attestation");
      await logError(db, {
        level: "warn",
        source: "cpi:stale-red-scan",
        message: "projected-date attestation scan failed; degrading to the prior reds",
        error: err,
      });
    }

    // OPE-1117 — a duplicate flag nobody has read, on an event about to happen
    // or already under way. Keyed on the EVENT's own start date, not on queue
    // depth: both misses that produced this were a flag expiring unread, one of
    // them flagged the day before its fair. Defensive, like every block above.
    let duplicateFlagReds: StaleRed[] = [];
    try {
      duplicateFlagReds = await retryOnD1Overload(
        () => assessAllDuplicateFlagDeadlines(db, now),
        SCAN_OVERLOAD_RETRY_MS
      );
    } catch (err) {
      degraded.push("duplicate-flag-deadlines");
      await logError(db, {
        level: "warn",
        source: "cpi:stale-red-scan",
        message: "duplicate-flag deadline scan failed; degrading to the prior reds",
        error: err,
      });
    }

    const allReds = [
      ...reds,
      ...duplicateFlagReds,
      ...faultReds,
      ...integrationReds,
      ...queueReds,
      ...heartbeatReds,
      ...photoReds,
      ...photoIntakeReds,
      ...uncitedDateReds,
      ...projectedDateReds,
    ];

    // OPE-308 — push on CHANGE, not on existence.
    //
    // This fired on `allReds.length > 0`, so a red that persists mailed the
    // operator every single day: 27 sends across 27 days. That is the same
    // "re-notify a persistent condition daily" pattern OPE-305 removed from the
    // discrepancy queue, in a different system — and it is what turns a digest
    // nobody can ignore into one nobody reads.
    //
    // A NEW red, or one clearing, is news and still pushes immediately. A red
    // that is simply still red is inventory, and belongs in the Monday summary.
    // The fingerprint is the sorted refKey set of the NON-VOLATILE reds: it
    // changes when the membership changes and not when hoursInRed ticks up,
    // which is exactly the distinction between news and steady state.
    //
    // Render-fault reds are deliberately not part of it (OPE-308 follow-up) —
    // they rotate on their own and were re-triggering this mail near-daily on
    // their own. They are still in `allReds`, so they still appear in the
    // digest body and still count toward the subject line; they just do not
    // decide when it is sent. See `staleRedFingerprint`.
    const fingerprint = staleRedFingerprint(allReds);
    const kv = getCloudflareRateLimitKv();
    const lastFingerprint = kv ? await kv.get(STALE_RED_FINGERPRINT_KEY) : null;
    const changed = fingerprint !== (lastFingerprint ?? "");

    // OPE-1967 — a degraded run sees only part of the red set. Absence there
    // means "not measured", not "cleared", so this run must not resolve
    // signals, overwrite the count, forget the fingerprint or send a digest:
    // each of those would report a missing red as recovered (and the next full
    // run would re-announce it as new). Seen reds are still upserted below.
    const complete = degraded.length === 0;
    if (!complete) {
      await logError(db, {
        level: "warn",
        source: "cpi:stale-red-scan",
        message: `scan degraded (${degraded.join(", ")}); held back resolve, count and digest`,
        context: { degraded, seen: allReds.length },
      });
    }

    // When everything clears, forget the fingerprint — the next red to appear
    // is genuinely new and must page, not be suppressed as "same as last time".
    if (complete && allReds.length === 0 && kv && lastFingerprint) {
      await kv.delete(STALE_RED_FINGERPRINT_KEY);
    }

    // OPE-308 — record the steady state for Monday's inventory. This is the
    // mitigation for pushing on change only: a red that persists for weeks would
    // otherwise never be mentioned again after its first announcement.
    //
    // We write ONLY the two `current` columns. The MCP weekly inventory owns
    // every snapshot column on this same row; writing outside our own set would
    // clobber its Δ baseline on the next scan. Best-effort — the scan's job is
    // the digest, and a bookkeeping failure must not fail it.
    // OPE-1967 — skipped on a degraded run: a partial count is an undercount,
    // and the Monday inventory would print it as a real drop.
    if (complete) {
      try {
        await retryOnD1Overload(
          () =>
            db
              .insert(weeklyInventoryState)
              .values({
                id: "default",
                staleRedCurrent: allReds.length,
                staleRedCurrentAt: new Date(),
              })
              .onConflictDoUpdate({
                target: weeklyInventoryState.id,
                set: { staleRedCurrent: allReds.length, staleRedCurrentAt: new Date() },
              }),
          SCAN_OVERLOAD_RETRY_MS
        );
      } catch (err) {
        await logError(db, {
          level: "warn",
          source: "cpi:stale-red-scan",
          message: "steady-state write failed; digest unaffected",
          error: err,
        });
      }
    }

    // OPE-497 — persist WHICH signals are red, not only how many.
    //
    // The count above (`staleRedCurrent`) was the only trace this scan left, so
    // "is the promoter enrichment queue red?" could not be answered from the
    // database at all. On 2026-08-19 an analyst with full D1 access checked
    // `health_issues` and `tunable_thresholds`, found nothing, and concluded the
    // frozen-queue alert had never been built — while it had been firing daily
    // into an email for two weeks. The detector was fine; it was unauditable.
    //
    // Upsert the current set, then resolve everything the scan no longer sees,
    // so `resolved_at IS NULL` is the answer to "what is red right now".
    // Best-effort, like the count write: the scan's job is the digest.
    try {
      // Same `seenAt` on every attempt: the upserts and the resolve pass are
      // keyed on it, so a retry repeats the same writes rather than adding any.
      const seenAt = new Date();
      await retryOnD1Overload(
        () => persistStaleRedSignals(db, allReds, seenAt, { resolve: complete }),
        SCAN_OVERLOAD_RETRY_MS
      );
    } catch (err) {
      await logError(db, {
        level: "warn",
        source: "cpi:stale-red-scan",
        // OPE-1029 — "digest unaffected" was true of delivery and false of what
        // the digest says: a failure here freezes resolution state, so reds that
        // have cleared keep reporting as open.
        message:
          "stale-red signal persistence failed — resolution state did NOT advance (digest delivery unaffected)",
        error: err,
      });
    }

    let sent = false;
    if (complete && allReds.length > 0 && changed) {
      const to = getRuntimeEnv("ALERT_EMAIL_TECHNICAL");
      // OPE-1970 — formatting gets its own try. It runs after the steady-state
      // write, so a throw falling through to the outer catch would log
      // "stale-red scan failed" with a timestamp later than
      // `stale_red_current_at`, and cpi-scan-watchdog would quote that row as
      // the reason for a later, unrelated outage. This run DID complete; only
      // the digest is lost, and that is the alert going missing, so `error`.
      let digest: ReturnType<typeof formatStaleRedDigest> | null = null;
      if (to) {
        try {
          digest = formatStaleRedDigest(allReds, SITE_URL);
        } catch (err) {
          await logError(db, {
            level: "error",
            source: "cpi:stale-red-scan",
            message: "stale-red digest formatting failed; scan completed, digest not sent",
            error: err,
            context: { count: allReds.length },
          });
        }
      }
      if (to && digest) {
        try {
          // Recipient is the OPERATOR only (ALERT_EMAIL_TECHNICAL) — never a customer.
          await enqueueEmail({
            to,
            subject: digest.subject,
            html: digest.html,
            text: digest.text,
            source: "cpi.stale-red",
          });
          sent = true;
          // Only stamp after a SUCCESSFUL send: if the enqueue failed, the
          // next scan should retry rather than treat this set as announced.
          if (kv) {
            await kv.put(STALE_RED_FINGERPRINT_KEY, fingerprint, {
              expirationTtl: 30 * 24 * 60 * 60,
            });
          }
        } catch (err) {
          // A send failure must not fail the scan — but it is the ALERT itself
          // going missing, so it logs at `error`, not `warn` (OPE-1628: a
          // too-big digest was refused for five days as a quiet warn).
          await logError(db, {
            level: "error",
            source: "cpi:stale-red-scan",
            message: "stale-red digest enqueue failed; scan still ok",
            error: err,
            context: { count: allReds.length, bytes: digestBytes(digest) },
          });
        }
      }
    }

    return NextResponse.json({
      ok: true,
      count: allReds.length,
      sent,
      degraded,
      // No PII — priority, title, and age only.
      signals: allReds.map((r) => ({
        title: r.title,
        priority: r.priority,
        hoursInRed: Math.round(r.hoursInRed),
      })),
    });
  } catch (error) {
    // The scan must never throw / never 500 — a broken scan should be quiet,
    // not an outage. Log and return an empty, well-formed result.
    await logError(db, {
      source: "cpi:stale-red-scan",
      message: "stale-red scan failed",
      error,
    });
    return NextResponse.json({ ok: true, count: 0, sent: false, signals: [] });
  }
});
