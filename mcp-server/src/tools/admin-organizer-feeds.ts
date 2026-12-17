/**
 * OPE-1613 — organizer feed ingestion, field provenance and pins, over MCP.
 *
 * Every writer here is operator-invoked. Since OPE-1626 the MCP Worker also
 * reads due feeds on a schedule (FEED_POLLING_ENABLED), through the same
 * `runFeedRead`; `list_promoter_feeds` / `set_promoter_feed` are its controls.
 * `ingest_promoter_feed` and `compose_feed_discrepancy_batch` default to DRY
 * RUN. No tool here sends mail: a batch is an operator draft that only goes
 * out through `review_operator_draft`, and none is composed while the feed's
 * `questions_hold` is set.
 */
import { updateWithFieldHistory } from "@takemetothefair/db-schema/field-history";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  adminActions,
  feedHealthFlags,
  promoterEventFeeds,
  promoterFeedReads,
  promoters,
} from "../schema.js";
import { decodeHtmlEntities, jsonContent, publicEventWhere } from "../helpers.js";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";
import { runFeedRead } from "../feeds/run.js";
import { checkFeedOwnership } from "../feeds/ownership.js";
import { normalizeCalendarUrl } from "../feeds/ical.js";
import { DEFAULT_POLL_HOURS } from "../feeds/fetch-feed.js";
import {
  campsWorkshopsOptInActive,
  isRegisteredPromoter,
  parseInclusionRules,
} from "../feeds/inclusion.js";
import { getEventFieldProvenance } from "../feeds/provenance.js";
import { loadDiscoveryFunnel } from "../feeds/discovery-run.js";
import { recordContactAnswer } from "../feeds/contact-answer.js";
import { composeFeedDiscrepancyBatch, feedDiscrepancyMetrics } from "../feeds/batch.js";
import {
  feedRetroSection,
  loadFeedFaultFamilies,
  loadFeedLaneMetrics,
  loadFeedPreventionTicket,
} from "@takemetothefair/db-schema";

/** OPE-1682 — a promoter row's camps/workshops opt-in, as the feed reader would apply it. */
const optInView = (x: {
  includeCampsWorkshops: boolean | null;
  promoterClaimed: boolean | null;
  promoterUserId: string | null;
}) => {
  const p = {
    includeCampsWorkshops: x.includeCampsWorkshops,
    claimed: x.promoterClaimed,
    userId: x.promoterUserId,
  };
  return {
    setting: x.includeCampsWorkshops === true,
    promoter_registered: isRegisteredPromoter(p),
    active: campsWorkshopsOptInActive(p),
  };
};

const err = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

export function registerOrganizerFeedTools(
  server: McpServer,
  db: Db,
  auth: AuthContext,
  opts: { fetchImpl?: typeof fetch; now?: () => Date } = {}
) {
  if (auth.role !== "ADMIN") return;
  const actor = auth.userId ?? "admin";
  const now = opts.now ?? (() => new Date());

  server.tool(
    "register_promoter_feed",
    "OPE-1613 / OPE-1617 — register (or update) a promoter's own event feed. kind: 'tec_rest' = The Events Calendar WordPress REST API (site root or /wp-json/tribe/events/v1/events); 'ical' = any iCal/ICS URL (webcal:// accepted), including the public iCal address of a shared Google or Outlook/365 calendar; 'jsonld' = schema.org Event markup on an event page, a listing page (its event links are followed) or a sitemap. OWNERSHIP is checked here and refused if unproven: the feed's host must be on the promoter's domain list (OPE-1614), or — for a Google/Outlook/iCloud calendar address, whose host proves nothing — inbound_email_id must name a DMARC-passing message from a validated contact of this promoter that contains the address. inclusion_rules is JSON overriding the defaults. batch_min_interval_days is the feed-question limit per contact (default 7). poll_interval_hours is how often a scheduled read may run (default 6; the scheduler reads due feeds while FEED_POLLING_ENABLED is on). questions_hold (OPE-1838): a NEW feed starts with it TRUE, so no question batch is composed for the promoter's contact until it is cleared with set_promoter_feed; updating an existing feed keeps its current value unless questions_hold is passed. Reads nothing from the site.",
    {
      promoter_id: z.string().min(1),
      feed_url: z
        .string()
        .min(1)
        .refine((u) => {
          try {
            new URL(normalizeCalendarUrl(u));
            return true;
          } catch {
            return false;
          }
        }, "must be a URL (http, https or webcal)"),
      kind: z.enum(["tec_rest", "ical", "jsonld"]).default("tec_rest"),
      inclusion_rules: z.string().max(4000).optional(),
      batch_min_interval_days: z.number().int().min(1).max(90).default(7),
      poll_interval_hours: z.number().int().min(1).max(168).default(DEFAULT_POLL_HOURS),
      inbound_email_id: z.string().min(1).optional(),
      enabled: z.boolean().default(true),
      questions_hold: z.boolean().optional(),
    },
    async (p) => {
      const feedUrl = normalizeCalendarUrl(p.feed_url);
      try {
        parseInclusionRules(p.inclusion_rules);
      } catch (e) {
        return err(`inclusion_rules: ${(e as Error).message}`);
      }
      const [pr] = await db
        .select({ id: promoters.id })
        .from(promoters)
        .where(eq(promoters.id, p.promoter_id))
        .limit(1);
      if (!pr) return err("promoter not found");
      const own = await checkFeedOwnership(db, {
        promoterId: p.promoter_id,
        feedUrl,
        inboundEmailId: p.inbound_email_id ?? null,
      });
      if (!own.ok) return err(`ownership not proven: ${own.reason}`);
      const t = now();
      const [existing] = await db
        .select({ id: promoterEventFeeds.id, questionsHold: promoterEventFeeds.questionsHold })
        .from(promoterEventFeeds)
        .where(
          and(
            eq(promoterEventFeeds.promoterId, p.promoter_id),
            eq(promoterEventFeeds.feedUrl, feedUrl)
          )
        )
        .limit(1);
      const id = existing?.id ?? crypto.randomUUID();
      // OPE-1838 — new feeds start on hold; an update keeps the feed's own value.
      const questionsHold = p.questions_hold ?? existing?.questionsHold ?? true;
      const values = {
        kind: p.kind,
        inclusionRules: p.inclusion_rules ?? null,
        batchMinIntervalDays: p.batch_min_interval_days,
        pollIntervalHours: p.poll_interval_hours,
        enabled: p.enabled,
        questionsHold,
        ownershipBasis: own.basis,
        ownershipEvidence: own.evidence,
        ownershipInboundEmailId: own.inboundEmailId,
        updatedAt: t,
      };
      if (existing) {
        await db.update(promoterEventFeeds).set(values).where(eq(promoterEventFeeds.id, id));
      } else {
        await db.insert(promoterEventFeeds).values({
          id,
          promoterId: p.promoter_id,
          feedUrl,
          createdBy: actor,
          createdAt: t,
          ...values,
        });
      }
      await db.insert(adminActions).values({
        id: crypto.randomUUID(),
        action: existing ? "feed.updated" : "feed.registered",
        actorUserId: actor,
        targetType: "promoter",
        targetId: p.promoter_id,
        payloadJson: JSON.stringify({
          feed_id: id,
          ...p,
          feed_url: feedUrl,
          questions_hold: questionsHold,
          ownership: { basis: own.basis, evidence: own.evidence },
        }),
        createdAt: t,
      });
      return {
        content: [
          jsonContent({
            feed_id: id,
            created: !existing,
            feed_url: feedUrl,
            questions_hold: questionsHold,
            ownership: { basis: own.basis, evidence: own.evidence },
          }),
        ],
      };
    }
  );

  server.tool(
    "ingest_promoter_feed",
    "OPE-1613 / OPE-1617 — read a registered feed (tec_rest, ical or jsonld) and apply it: record items, link them to events, evaluate pins, and open organizer_feed discrepancies for events we publish — including a CANCELLATION signal when the feed marks an event cancelled or a later read no longer carries it (never a silent delete or status change). The feed WRITES NO event field — every disagreement is asked of the validated contact. A real read sends the feed's stored ETag / Last-Modified, so an unchanged feed answers 304 and nothing is parsed; it also sets the feed's next scheduled read (interval, or backoff after errors). dry_run defaults to TRUE (report only, no writes, no validators sent). New feed events are marked awaiting_review, not created.",
    {
      feed_id: z.string().min(1),
      start_date: ymd.optional(),
      end_date: ymd.optional(),
      dry_run: z.boolean().default(true),
    },
    async (p) => {
      const [feed] = await db
        .select({ id: promoterEventFeeds.id, enabled: promoterEventFeeds.enabled })
        .from(promoterEventFeeds)
        .where(eq(promoterEventFeeds.id, p.feed_id))
        .limit(1);
      if (!feed) return err("feed not found");
      if (!feed.enabled) return err("feed is disabled");
      const r = await runFeedRead(db, {
        feedId: feed.id,
        now: now(),
        dryRun: p.dry_run,
        actor,
        startDate: p.start_date,
        endDate: p.end_date,
        fetchImpl: opts.fetchImpl,
      });
      if (r.outcome === "error") return err(`feed read failed: ${r.error}`);
      // The ingest report stays at the top level (the OPE-1613 shape); the
      // read's own facts sit beside it. A 304 has no report.
      const { report, ...meta } = r;
      return { content: [jsonContent({ ...(report ?? {}), ...meta })] };
    }
  );

  server.tool(
    "get_event_field_provenance",
    "OPE-1613 — for one event: each tracked field (start/end date and time, venue, status) plus every other cited field, with its current value, the authority rung of the active citation (feed / organizer_website / validated_contact / operator / extraction; 'unclassified' = a citation written before provenance existed; 'none' = uncited), the citation, and any live pin. Read-only.",
    { event_id: z.string().min(1) },
    async (p) => {
      const rows = await getEventFieldProvenance(db, p.event_id);
      if (!rows) return err("event not found");
      return { content: [jsonContent({ event_id: p.event_id, fields: rows })] };
    }
  );

  server.tool(
    "record_feed_discrepancy_answer",
    "OPE-1613 — record ONE answer from an inbound reply to ONE organizer_feed discrepancy. If the sender is a validated contact of the event's promoter AND the message passed aligned DMARC, the value is written (date/time fields; venue and status are pinned and cited for an operator to apply), cited as validated_contact, and PINNED so the feed cannot overwrite it. Otherwise the answer is staged on the discrepancy and nothing is written. Sends nothing.",
    {
      discrepancy_id: z.string().min(1),
      answer: z.string().min(1).max(500),
      inbound_email_id: z.string().min(1),
    },
    async (p) => {
      const r = await recordContactAnswer(db, {
        discrepancyId: p.discrepancy_id,
        answer: p.answer,
        inboundEmailId: p.inbound_email_id,
        actor,
        now: now(),
      });
      if (r.outcome === "refused") return err(r.reason);
      return { content: [jsonContent(r)] };
    }
  );

  server.tool(
    "compose_feed_discrepancy_batch",
    "OPE-1613 — compose ONE batched question email for a promoter's validated contact from its open organizer_feed discrepancies, into the operator draft queue (status pending; John approves via review_operator_draft). Enforces the feed's own per-contact limit (default one batch per 7 days), independent of the pre-season outreach cap. dry_run defaults to TRUE (returns the draft text, writes nothing). Sends nothing.",
    { promoter_id: z.string().min(1), dry_run: z.boolean().default(true) },
    async (p) => {
      const r = await composeFeedDiscrepancyBatch(db, {
        promoterId: p.promoter_id,
        now: now(),
        dryRun: p.dry_run,
      });
      return { content: [jsonContent(r)] };
    }
  );

  server.tool(
    "get_feed_discrepancy_metrics",
    "OPE-1613 / OPE-1511 — feed lane metrics: discrepancies raised, questions sent (in a SENT batch draft), answered, answer rate, median hours to answer, pins created, pins released because the feed was fixed, third-value changes caught, batches composed/sent. Optional promoter_id. Read-only.",
    { promoter_id: z.string().optional() },
    async (p) => ({
      content: [jsonContent(await feedDiscrepancyMetrics(db, { promoterId: p.promoter_id }))],
    })
  );

  server.tool(
    "get_feed_lane_metrics",
    "OPE-1632 — the organizer-feed funnel, per feed and in total, over window_days (default 30): items read → included / dropped (by rule) → matched to an existing event (incl. matched_outside_filter: excluded items still linked and watched) / new (no match, awaiting review) → reviewed / approved / rejected (from the OPE-1630 review step: reviewed_at plus the latest feed_item.* audit action, since approve and link both leave an item linked) → published (linked event passes the public gate). Also: review backlog (count, oldest and median age, count past target_days, default 3), lead time (median days from first sighting to the event, share under 14 days), coverage (share of upcoming public events whose promoter has a healthy feed, share linked from a feed, mix by ingestion_method, 'new to us' events first seen on a feed with no listing), and change capture (feed-detected changes and cancellations, how many before the event). Every number carries its formula; an undefined one is null with a reason, never 0. Optional promoter_id. Read-only — changes nothing. OPE-1634 — `quality`: reviewer decisions as labels (approve → approved, reject → rejected, link → missed_match, unlink → wrong_match; analyst drop-sample verdicts correct_drop / false_drop): precision_by_rule (approved / (approved + rejected), included items only), false_drops by rule, matcher accuracy (automatic links later unlinked / automatic links; reviewer links as missed matches / items seen), and feed_vs_us (resolved organizer_feed discrepancies: feed right / our listing right / neither). Labels count from OPE-1634 on, not backfilled; an unmeasured rate is null with a reason, never 0. OPE-1635 — `rule_changes`: the newest 10 inclusion-rule / matcher changes from the change log (record_feed_rule_change), each with its PR, backtest summary, and the quality metrics at the change and 7 days on (metrics_after null until then). OPE-1636 — `fault_families`: the seven feed fault families the CPI drain counts (feed-fetch-failed, feed-format-drift, feed-false-drop, feed-missed-match, feed-wrong-match, feed-duplicate-created, feed-wrong-venue), each with its detector, owner lane, count over the last 30 days and per UTC week over 8 weeks; engine-wide, not narrowed by promoter_id. `top` names the family with the most occurrences, `fileable` once it reaches the auto-file threshold (3). retro: true adds `retro_section`, the CPI monthly retro's markdown \"Feeds\" section (funnel, quality, open flags, rule changes and their effect, fault families, top family and its prevention ticket from the CPI ledger). `discovery`: the monthly feed discovery funnel (probe_promoter_feeds / list_feed_discovery_runs), all months: probed → feed_found → registered → healthy → producing_new_to_us, each with its formula.",
    {
      window_days: z.number().int().min(1).max(365).default(30),
      target_days: z.number().int().min(1).max(60).default(3),
      promoter_id: z.string().min(1).optional(),
      retro: z.boolean().default(false),
    },
    async (p) => {
      const at = now();
      const metrics = await loadFeedLaneMetrics(db, {
        now: at,
        publicWhere: publicEventWhere(),
        windowDays: p.window_days,
        targetDays: p.target_days,
        promoterId: p.promoter_id,
      });
      const faults = await loadFeedFaultFamilies(db, { now: at });
      const out: Record<string, unknown> = {
        ...metrics,
        fault_families: faults,
        // OPE-1636 B — the monthly feed discovery funnel, all months, engine-wide.
        discovery: await loadDiscoveryFunnel(db, at),
      };
      if (p.retro) {
        const prevention = faults.top ? await loadFeedPreventionTicket(db, faults.top.id) : null;
        out.retro_section = feedRetroSection(metrics, faults, prevention);
      }
      return { content: [jsonContent(out)] };
    }
  );

  server.tool(
    "list_promoter_feeds",
    "OPE-1626 — every registered organizer feed and its scheduled-reader state: id, promoter, url, kind, enabled, disabled_reason / disabled_at (a feed is switched off after 5 consecutive failed reads), questions_hold (while true no question batch is composed for the promoter's contact), poll interval, last_read_at / last_read_status, last_ok_at, next_read_at, consecutive_errors, and the last run's counts from the run log (outcome, trigger, http status, items read / included / linked / awaiting review, discrepancies, third values, error). OPE-1633: open_flags — the feed's open health flags (check: freshness | volume_drop | format_drift | inclusion_swing, observed, baseline, detail, first/last seen); each clears itself when a later read is back within bounds. OPE-1682: camps_workshops_opt_in — the promoter's setting, whether the promoter is registered, and whether the opt-in is active (both). While active, the feed's camp/workshop items are kept for review with inclusion_reason 'camp/workshop opt-in: …'. Optional promoter_id. Read-only.",
    { promoter_id: z.string().min(1).optional() },
    async (p) => {
      const f = promoterEventFeeds;
      const feeds = await db
        .select({
          id: f.id,
          promoterId: f.promoterId,
          promoterName: promoters.companyName,
          includeCampsWorkshops: promoters.includeCampsWorkshops,
          promoterClaimed: promoters.claimed,
          promoterUserId: promoters.userId,
          feedUrl: f.feedUrl,
          kind: f.kind,
          enabled: f.enabled,
          disabledReason: f.disabledReason,
          disabledAt: f.disabledAt,
          questionsHold: f.questionsHold,
          pollIntervalHours: f.pollIntervalHours,
          lastReadAt: f.lastReadAt,
          lastReadStatus: f.lastReadStatus,
          lastOkAt: f.lastOkAt,
          nextReadAt: f.nextReadAt,
          consecutiveErrors: f.consecutiveErrors,
          pingRequestedAt: f.pingRequestedAt,
        })
        .from(f)
        .leftJoin(promoters, eq(promoters.id, f.promoterId))
        .where(p.promoter_id ? eq(f.promoterId, p.promoter_id) : undefined)
        .orderBy(asc(f.createdAt));
      // The newest run-log row per feed, in one query (no per-feed loop).
      const r = promoterFeedReads;
      const lastRuns = await db
        .select()
        .from(r)
        .where(
          sql`${r.id} = (SELECT r2.id FROM promoter_feed_reads r2 WHERE r2.feed_id = ${r.feedId} ORDER BY r2.started_at DESC, r2.id DESC LIMIT 1)`
        );
      const byFeed = new Map(lastRuns.map((x) => [x.feedId, x]));
      const iso = (d: Date | null) => d?.toISOString() ?? null;
      // OPE-1633 — every open health flag, in one query.
      const h = feedHealthFlags;
      const openFlags = await db
        .select()
        .from(h)
        .where(isNull(h.clearedAt))
        .orderBy(asc(h.firstSeenAt));
      const flagsByFeed = new Map<string, Array<Record<string, unknown>>>();
      for (const fl of openFlags) {
        const list = flagsByFeed.get(fl.feedId) ?? [];
        list.push({
          check: fl.checkName,
          observed: fl.observed,
          baseline: fl.baseline,
          detail: fl.detail,
          first_seen_at: iso(fl.firstSeenAt),
          last_seen_at: iso(fl.lastSeenAt),
        });
        flagsByFeed.set(fl.feedId, list);
      }
      return {
        content: [
          jsonContent({
            feeds: feeds.map((x) => {
              const run = byFeed.get(x.id);
              return {
                id: x.id,
                promoter_id: x.promoterId,
                promoter: x.promoterName,
                url: x.feedUrl,
                kind: x.kind,
                enabled: x.enabled,
                disabled_reason: x.disabledReason,
                disabled_at: iso(x.disabledAt),
                questions_hold: x.questionsHold,
                poll_interval_hours: x.pollIntervalHours,
                last_read_at: iso(x.lastReadAt),
                last_read_status: x.lastReadStatus,
                last_ok_at: iso(x.lastOkAt),
                next_read_at: iso(x.nextReadAt),
                consecutive_errors: x.consecutiveErrors,
                ping_outstanding_since: iso(x.pingRequestedAt),
                open_flags: flagsByFeed.get(x.id) ?? [],
                camps_workshops_opt_in: optInView(x),
                last_run: run
                  ? {
                      started_at: iso(run.startedAt),
                      trigger: run.triggeredBy,
                      outcome: run.outcome,
                      http_status: run.httpStatus,
                      items_read: run.itemsRead,
                      included: run.included,
                      linked: run.linked,
                      awaiting_review: run.awaitingReview,
                      discrepancies: run.discrepancies,
                      third_values: run.thirdValues,
                      error: run.error,
                    }
                  : null,
              };
            }),
          }),
        ],
      };
    }
  );

  server.tool(
    "set_promoter_feed",
    "OPE-1626 — change a registered feed's scheduled-reader settings. poll_interval_hours (1–168) sets how often a scheduled read may run, from the next read on. enabled: false switches the feed off (no scheduled or manual read; reason recorded); enabled: true switches it back on, clears disabled_reason and the error streak, and makes it due at the next scheduled pass. questions_hold: true stops any question batch / operator draft being composed for the promoter's contact while reads keep opening discrepancies; false lets the next batch ask them. Audit-logged (feed.settings_changed). Sends nothing.",
    {
      feed_id: z.string().min(1),
      poll_interval_hours: z.number().int().min(1).max(168).optional(),
      enabled: z.boolean().optional(),
      questions_hold: z.boolean().optional(),
      reason: z.string().max(300).optional(),
    },
    async (p) => {
      if (
        p.poll_interval_hours === undefined &&
        p.enabled === undefined &&
        p.questions_hold === undefined
      )
        return err("nothing to change: pass poll_interval_hours, enabled or questions_hold");
      const [feed] = await db
        .select()
        .from(promoterEventFeeds)
        .where(eq(promoterEventFeeds.id, p.feed_id))
        .limit(1);
      if (!feed) return err("feed not found");
      const t = now();
      const set: Partial<typeof promoterEventFeeds.$inferInsert> = { updatedAt: t };
      if (p.poll_interval_hours !== undefined) set.pollIntervalHours = p.poll_interval_hours;
      if (p.questions_hold !== undefined) set.questionsHold = p.questions_hold;
      if (p.enabled === true && !feed.enabled) {
        set.enabled = true;
        set.disabledReason = null;
        set.disabledAt = null;
        set.consecutiveErrors = 0;
        set.nextReadAt = null;
      } else if (p.enabled === false && feed.enabled) {
        set.enabled = false;
        set.disabledReason = `operator: ${p.reason ?? "switched off with set_promoter_feed"}`.slice(
          0,
          300
        );
        set.disabledAt = t;
      }
      await db.update(promoterEventFeeds).set(set).where(eq(promoterEventFeeds.id, feed.id));
      const before = {
        poll_interval_hours: feed.pollIntervalHours,
        enabled: feed.enabled,
        questions_hold: feed.questionsHold,
        disabled_reason: feed.disabledReason,
      };
      const [after] = await db
        .select({
          poll_interval_hours: promoterEventFeeds.pollIntervalHours,
          enabled: promoterEventFeeds.enabled,
          questions_hold: promoterEventFeeds.questionsHold,
          disabled_reason: promoterEventFeeds.disabledReason,
          next_read_at: promoterEventFeeds.nextReadAt,
        })
        .from(promoterEventFeeds)
        .where(eq(promoterEventFeeds.id, feed.id))
        .limit(1);
      await db.insert(adminActions).values({
        id: crypto.randomUUID(),
        action: "feed.settings_changed",
        actorUserId: actor,
        targetType: "promoter_event_feed",
        targetId: feed.id,
        payloadJson: JSON.stringify({ requested: p, before, after }),
        createdAt: t,
      });
      return {
        content: [
          jsonContent({
            feed_id: feed.id,
            before,
            after: { ...after, next_read_at: after.next_read_at?.toISOString() ?? null },
          }),
        ],
      };
    }
  );

  server.tool(
    "set_promoter_camps_workshops",
    "OPE-1682 — turn a promoter's camps/workshops feed opt-in on or off. While it is on AND the promoter is registered (claimed by a user account), its feed's items whose title or a category says camp or workshop are kept even when a kids'-program rule or an organizer exclusion (education@) would drop them; they go to awaiting_review like any other item (never auto-approved), with inclusion_reason \"camp/workshop opt-in: …\". Closures and every other program item are still dropped. Turning it ON is REFUSED for an unregistered promoter (John's ruling 2026-11-18); turning it off always works. If the promoter later stops being registered the setting stays stored but stops applying. Audit-logged (promoter.camps_workshops_opt_in). Takes effect from the next read; sends nothing.",
    {
      promoter_id: z.string().min(1),
      enabled: z.boolean(),
      reason: z.string().max(300).transform(decodeHtmlEntities).optional(),
    },
    async (p) => {
      const [pr] = await db
        .select({
          id: promoters.id,
          name: promoters.companyName,
          includeCampsWorkshops: promoters.includeCampsWorkshops,
          claimed: promoters.claimed,
          userId: promoters.userId,
        })
        .from(promoters)
        .where(eq(promoters.id, p.promoter_id))
        .limit(1);
      if (!pr) return err("promoter not found");
      if (p.enabled && !isRegisteredPromoter(pr)) {
        return err(
          `refused: ${pr.name} is not a registered promoter (no claimed account), and the camps/workshops opt-in applies only to registered promoters. Its camp items stay dropped; add them by hand until it claims its page.`
        );
      }
      const t = now();
      const before = pr.includeCampsWorkshops === true;
      if (before !== p.enabled) {
        // OPE-1653 — not on #1806's inventory: this tool shipped after it (OPE-1682).
        await updateWithFieldHistory(db, {
          table: promoters,
          entityType: "promoter",
          entityId: pr.id,
          before: pr,
          patch: { includeCampsWorkshops: p.enabled },
          actor: actor,
          source: "mcp:set_promoter_camps_workshops",
          at: t,
        });
      }
      const [after] = await db
        .select({
          includeCampsWorkshops: promoters.includeCampsWorkshops,
          promoterClaimed: promoters.claimed,
          promoterUserId: promoters.userId,
        })
        .from(promoters)
        .where(eq(promoters.id, pr.id))
        .limit(1);
      const view = optInView(after);
      await db.insert(adminActions).values({
        id: crypto.randomUUID(),
        action: "promoter.camps_workshops_opt_in",
        actorUserId: actor,
        targetType: "promoter",
        targetId: pr.id,
        payloadJson: JSON.stringify({ requested: p, before, after: view }),
        createdAt: t,
      });
      return {
        content: [
          jsonContent({
            promoter_id: pr.id,
            promoter: pr.name,
            changed: before !== p.enabled,
            before: { setting: before },
            after: view,
          }),
        ],
      };
    }
  );
}
