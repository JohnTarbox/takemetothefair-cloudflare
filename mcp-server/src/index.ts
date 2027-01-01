import { opaqueErrorResponse } from "./error-response.js";
import { lastGeocodeSweepCursor, sweepGeocodePages } from "./venues/geocode-sweep-pager.js";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { mcpOAuthProviderOptions } from "./oauth/provider-options";
import { bindMcpSessionsToUser } from "./mcp-session-binding.js";
import { guardClientRegistration } from "./oauth/register-throttle.js";
import type { EmailGateEnv } from "./email-gates.js";
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { withMainAppSlot, isWorkerOom, classifyCronFailure } from "./main-app-gate.js";
import { LoginHandler } from "./oauth/login-handler.js";
import {
  internalKeyAccepted,
  timingSafeEqualString,
  internalKeyToSend,
} from "@takemetothefair/utils";
import { getDb } from "./db.js";
import { runRequestSampleRetention } from "./request-sample-retention.js";
import { runErrorLogRetention, runIndexNowSubmissionRetention } from "./log-table-retention.js";
import { authenticateToken } from "./auth.js";
import { applyToolParamPolicy } from "./tool-param-policy.js";
import { registerPublicTools } from "./tools/public.js";
import { registerUserTools } from "./tools/user.js";
import { registerVendorTools } from "./tools/vendor.js";
import { registerPromoterTools } from "./tools/promoter.js";
import { registerAdminTools } from "./tools/admin.js";
import { registerMarketPlayerTools } from "./tools/admin-market-players.js";
import { registerInboundReadTools } from "./tools/admin-inbound-read.js";
import {
  registerDismissInboundTool,
  type WorkflowInstanceBinding,
} from "./tools/admin-dismiss-inbound.js";
import { registerAdminEventReadTools } from "./tools/admin-event-read.js";
import { registerAdminVendorReadTools } from "./tools/admin-vendor-read.js";
import { registerAdminProblemReportTools } from "./tools/admin-problem-reports.js";
import { correlateProblemReportCore } from "./problem-reports/correlate.js";
import { registerMergeEntitiesTools } from "./tools/admin-merge-entities.js";
import { registerMergeVendorTool } from "./tools/admin-merge-vendor.js";
import { registerVendorHierarchyTools } from "./tools/admin-vendor-hierarchy.js";
import { registerDeployMetricsTools } from "./tools/admin-deploy-metrics.js";
import { registerVendorProgramTools } from "./tools/admin-vendor-programs.js";
import { registerVendorRosterTools } from "./tools/admin-vendor-roster.js";
import { registerSyndicationTools } from "./tools/admin-syndication.js";
import { registerEnrichVendorTool } from "./tools/admin-enrich-vendor.js";
import { registerEnrichPromoterTool } from "./tools/admin-enrich-promoter.js";
// OPE-1693 — snapshot_organizer_page (plain read first, Browser Run /snapshot fallback).
import { registerOrganizerPageTools } from "./tools/admin-organizer-page.js";
import { registerCitationEvidenceTools } from "./tools/admin-citation-evidence.js";
import { runCitationEvidenceCapture } from "./citations/evidence-capture.js";
import { registerPromoterBlastRadiusTool } from "./tools/admin-promoter-blast-radius.js";
import { registerEnrichPerformerTool } from "./tools/admin-enrich-performer.js";
import { registerSendVendorEmailTool } from "./tools/admin-send-vendor-email.js";
import { registerSendTestEmailTool } from "./tools/admin-send-test-email.js";
import { registerSendPromoterEmailTool } from "./tools/admin-send-promoter-email.js";
import { registerPromoterOutreachQueueTool } from "./tools/admin-promoter-outreach-queue.js";
import { registerPromoterOutreachMetricsTool } from "./tools/admin-promoter-outreach-metrics.js";
import { registerContactScorecardTool } from "./tools/admin-contact-scorecard.js";
import { registerPromoterOutreachLifecycleTools } from "./tools/admin-promoter-outreach-lifecycle.js";
import { registerPromoterReplyIngestTools } from "./tools/admin-promoter-reply-ingest.js";
import { registerGalleryPhotoTools } from "./tools/admin-gallery-photos.js";
import { registerSendNewsletterBroadcastTool } from "./tools/admin-send-newsletter-broadcast.js";
import { registerSendGatesTool } from "./tools/admin-send-gates.js";
import { registerApiTokenTools } from "./tools/admin-api-tokens.js";

// OPE-772 / OPE-950 — both `registerSendGatesTool` call sites must stay on ONE
// line each. The OPE-469 CI guard matches a register call and its server
// argument on a single line, so a call wrapped across lines reads to it as a
// tool registered on the legacy path only. (A `GateEnv` alias used to exist to
// keep the `as unknown as` cast short enough; OPE-950 removed the cast.)
import { registerCreateClaimInviteTool } from "./tools/admin-claim-invite.js";
import { registerClaimReviewTools, type ClaimReviewEnv } from "./tools/admin-claim-review.js";
import { registerResolveHeldPhotosTool } from "./tools/admin-resolve-held-photos.js";
import { registerReplayInboundAttachmentTool } from "./tools/admin-replay-inbound-attachment.js";
import { registerBackfillSkippedAttachmentsTool } from "./tools/admin-backfill-skipped-attachments.js";
import { registerEventDocumentTools } from "./tools/admin-event-documents.js";
import {
  registerReplayInboundEmailTool,
  type WorkflowCreateBinding,
} from "./tools/admin-replay-inbound-email.js";
import { registerReadEventPosterTool } from "./tools/read-event-poster.js";
import { registerAnalyticsTools } from "./tools/analytics.js";
import { mainAppFetch } from "./main-app-fetch.js";
import { registerBlogTools } from "./tools/blog.js";
import { registerContentLinksTools } from "./tools/content-links.js";
import { handleInboundEmail, type ForwardableEmailMessage } from "./email-handler.js";
import {
  runInboundEmailStaleSweep,
  runScheduledInboundEmailStaleSweep,
} from "./inbound-email-stale-sweep.js";
import { runScheduledDedupSweepCanary } from "./dedup-sweep-canary.js";
import { runScheduledNearDuplicateSweep } from "./near-duplicate-sweep-cron.js";
import { runScheduledFullDuplicateSweep } from "./full-duplicate-sweep-cron.js";
import { runScheduledCiTriggerWatchdog } from "./ci-trigger-watchdog.js";
import { runScheduledSyncStaleSweep } from "./sync-stale-sweep.js";
import { runScheduledUncitedConfirmedSweep } from "./uncited-confirmed-sweep.js";
import { runScheduledPendingContactAttach } from "./inbound/pending-promoter-contact-attach.js";
import { runScheduledFeedPoll, runScheduledPingedFeedPass } from "./feeds/schedule.js";
import { ensureWeeklyDropSample } from "@takemetothefair/db-schema/feed-quality";
import { runFeedDiscoverySlice } from "./feeds/discovery-run.js";
import { fillDueRuleChangeFollowups } from "@takemetothefair/db-schema/feed-backtest";
import { sendEmailJob } from "./email-jobs.js";
import { WEBSUB_CALLBACK_PATH, handleWebSubCallback } from "./feeds/websub.js";
import { runScheduledPromoterOnboarding } from "./inbound/promoter-onboarding.js";
import { runScheduledRepliedLedgerCheck } from "./inbound/replied-without-ledger.js";
import { runScheduledCpiStaleRedCanary } from "./cpi-stale-red-canary.js";
import { runScheduledNewsletterListBalanceCanary } from "./newsletter-list-balance-canary.js";
import { runScheduledBurstCapSelfTest } from "./burst-cap-selftest-canary.js";
import { runScheduledOperatorQueueNotice } from "./operator-queue-notice.js";
import { runAgentSilenceWatchdog } from "./agent-silence-watchdog.js";
import {
  isHostPostKind,
  isWatchedLane,
  NOTE_MAX,
  recordHostHeartbeat,
  runHostSilenceWatch,
} from "./host-silence-watch.js";
import { runDeployLagWatch } from "./deploy-lag-watch.js";
import { runScheduledCpiScanWatchdog } from "./cpi-scan-watchdog.js";
import {
  runScheduledHeroProposals,
  runScheduledImageUrlHealthSweep,
  runScheduledPhotoCoverageScan,
} from "./photo-coverage-canary.js";
import { runScheduledCompletenessRecompute } from "./completeness-recompute-canary.js";
import { runScheduledPageErrorCanary } from "./page-error-canary.js";
import { runScheduledStandingFailureCanary } from "./standing-failure-canary.js";
import { runScheduledStalePageRadar } from "./goodwill/stale-page-radar.js";
import { runOccurredTransitionSweep } from "./event-occurred-sweep.js";
import { runTentativeAutopromote } from "./events/tentative-autopromote.js";
import { runElapsedPendingExpiry } from "./events/elapsed-pending-expiry.js";
import { runClassifierRollup } from "./inbound/classifier-health.js";

import { runInboundExceptionNotice } from "./inbound-exception-notice.js";
import { runUnterminatedCrossingNotice } from "./inbound/unterminated-crossing-notice.js";
import { runWeeklyInventoryNotice } from "./weekly-inventory-notice.js";
import { runScheduledVendorCategoryWatch } from "./vendor-category-watch.js";
import { runScheduledSelfConsistencyCron } from "./goodwill/self-consistency-cron.js";
import { runScheduledQueueRerank } from "./goodwill/queue-ranking.js";
import { runScheduledGoodwillHealthCanary } from "./goodwill/health-canary.js";
import { runScheduledHoldoutSampling } from "./goodwill/holdout-sampling.js";
import { logError } from "./logger.js";
import { sequenceCronTasks, settleCronTasks, staggerCronTasks } from "./cron-tasks.js";
import { inboundEmails } from "./schema.js";
import { eq, inArray } from "drizzle-orm";
import { resolveHeldPhotoEmail } from "./photo/resolve-held-photos.js";
import { ingestSnap, type SnapClientMeta } from "./photo/snap-intake.js";
import type { SchemaOrgSyncParams } from "./workflows/schema-org-sync.js";
import type { RecommendationsScanParams } from "./workflows/recommendations-scan.js";
import type { EventDateDriftParams } from "./workflows/event-date-drift.js";
import type { InboundEmailParams } from "./workflows/inbound-email.js";
import type { AuthContext } from "./auth.js";
import type { UserProps } from "./oauth/utils.js";

// ---------------------------------------------------------------------------
// Env
// ---------------------------------------------------------------------------
// OPE-626 — the worker Env now declares BOTH email gates, via the shared
// EmailGateEnv. It previously declared neither, which is a large part of why
// EMAIL_REPLY_ENABLED had no single enforcement point: three modules each read
// it through a local interface of their own and nothing tied them together.
/**
 * OPE-906 — the hand-written half of this Worker's env.
 *
 * `WorkerEnv` is GENERATED from mcp-server/wrangler.toml (`npm run cf:typegen`)
 * and is the source of truth for every binding and `[vars]` entry. Extending it
 * means a binding added to the config appears here without anyone remembering
 * to mirror it — which is exactly what had stopped happening.
 *
 * The drift this replaced, reported by tsc the moment the hand-written version
 * was checked against the real config: it was missing SIX real bindings —
 * AI, PROMOTER_OUTREACH_ENABLED, OPERATOR_OUTBOUND_ENABLED,
 * SPAM_EVENT_RECOVERY_ENABLED, and two more. Code reaching for any of those got
 * a type error or an `as unknown as` cast, which is how the casts accumulated.
 *
 * What stays hand-written below is only what wrangler cannot know: SECRETS
 * (never in wrangler.toml) and optional vars that may be unset.
 */
type Env = WorkerEnv &
  EmailGateEnv & {
    INTERNAL_API_KEY: string;
    // OPE-1758 — rotation slots, see packages/utils/src/internal-key.ts.
    INTERNAL_API_KEY_NEXT?: string;
    INTERNAL_API_KEY_SEND_NEXT?: string;
    // K36 (2026-06-25) — outbound CAN-SPAM footer. MAILING_ADDRESS is the
    // physical postal address (§5(a)(5)); UNSUBSCRIBE_SECRET signs the one-click
    // unsubscribe token (falls back to INTERNAL_API_KEY when unset). Both
    // optional — set MAILING_ADDRESS before sending real outbound mail at volume.
    MAILING_ADDRESS?: string;
    UNSUBSCRIBE_SECRET?: string;
    // Optional Pages service binding — bound in production via wrangler.toml,
    // typically absent in local dev. When present, internal API calls (IndexNow
    // ping, future cross-Worker calls) skip the public-internet round-trip.
    MAIN_APP?: Fetcher;
    // OPE-1865 — the app's CachedPages entrypoint (purge-on-edit). See
    // src/edge-purge.ts; optional because purge is fail-soft.
    APP_PAGE_CACHE?: import("./edge-purge.js").PagePurgeBinding;
    // Cloudflare Queues — producer side. Same bindings as the main app, so
    // MCP tools can enqueue work to the same consumer (this Worker, below).
    EMAIL_JOBS?: Queue;
    /**
     * OPE-357 — the STOP-gate on mailing STRANGERS.
     *
     * Deliberately separate from EMAIL_REPLY_ENABLED. That flag governs replies to
     * people who wrote to a lane we understood; this one governs asking someone we
     * could not place "which fair did you mean?". Sharing a flag would mean the day
     * somebody enables ordinary replies, we also silently start mailing unknown
     * senders — a customer-facing behaviour change nobody asked for, arriving as a
     * side effect. When not "true" the mail is still stored, queued and forwarded
     * to admin; only the outbound question is withheld.
     */
    UNROUTED_ASK_ENABLED?: string;
    /** OPE-1586 — "false" stops the daily TENTATIVE → SCHEDULED auto-promotion. */
    TENTATIVE_AUTOPROMOTE_ENABLED?: string;
    /** OPE-1596 — "false" stops the nightly elapsed-PENDING expiry. */
    ELAPSED_PENDING_EXPIRY_ENABLED?: string;
    /** OPE-1617 — scheduled organizer-feed polling. On since OPE-1626 (the OHTM pilot). */
    FEED_POLLING_ENABLED?: string;
    /** OPE-1626 — WebSub subscribe/renew; needs FEED_POLLING_ENABLED too. Ships "false". */
    WEBSUB_ENABLED?: string;
    INDEXNOW_PINGS?: Queue;
    // GW1.1 (2026-06-03) — ingest_addverify discrepancy capture. Producer
    // here is used by the /api/admin/internal/enqueue-discrepancy proxy
    // (Pages → MCP HTTP hop); consumer drains and writes via captureDiscrepancy.
    EVENT_DISCREPANCIES?: Queue;
    // SYN1 (2026-06-12) — syndication change triggers. Producer (MCP update_*
    // tools + main-app PATCH routes) and consumer (handleSyndicationBatch) both
    // bound here.
    SYNDICATION_CHANGES?: Queue;
    // I1 (2026-06-13) — vendor-enrichment jobs. Producer (nightly cron selector +
    // enrich_vendor tool) and consumer (handleEnrichmentBatch) both bound here.
    VENDOR_ENRICHMENT?: Queue;
    // OPE-36 (2026-07-01) — promoter-enrichment jobs. Producer (nightly selector +
    // enrich_promoter tool) and consumer (handlePromoterEnrichmentBatch) bound here.
    PROMOTER_ENRICHMENT?: Queue;
    // I1 — Browser-Rendering REST credentials for the enrichment fetch path.
    // Account id is a [vars] entry; the token is a secret (same value the main
    // app holds). When the token is unset the BR escalation no-ops cleanly.
    CLOUDFLARE_ACCOUNT_ID?: string;
    CLOUDFLARE_BROWSER_RENDERING_TOKEN?: string;
    // I1 — "false" enables Phase-2 auto-merge; anything else (incl. unset) keeps
    // the Phase-1 dry-run-only behavior.
    ENRICHMENT_DRY_RUN?: string;
    // OPE-1712 — the promoter cron's own dry-run switch ("false" = auto-apply);
    // unset falls back to ENRICHMENT_DRY_RUN. See promoter-select.ts.
    PROMOTER_ENRICHMENT_DRY_RUN?: string;
    // Cloudflare Email Service outbound binding (public beta). The EMAIL_JOBS
    // consumer uses this to send transactional/auto-reply mail. Bound via
    // `[[send_email]]` in wrangler.toml — no API key needed.
    EMAIL?: SendEmail;
    // IndexNow API key — same pattern, for the queue consumer to call
    // api.indexnow.org directly without going through the main app.
    INDEXNOW_KEY?: string;
    // Where inbound emails are forwarded when we can't process them
    // (parse failure, no URL, extract/submit failure). Must be a verified
    // destination address in Cloudflare Email Routing. Set via
    // `wrangler secret put SUBMIT_ADMIN_FORWARD` (or as a [vars] entry).
    SUBMIT_ADMIN_FORWARD?: string;
    // Cloudflare Workflows bindings. SCHEMA_ORG_SYNC is also reachable
    // from Pages via the HTTP escape hatch at
    // /api/admin/workflows/schema-org-sync/*. The other two are
    // cron-only (fired from scheduled() below).
    SCHEMA_ORG_SYNC: Workflow<SchemaOrgSyncParams>;
    RECOMMENDATIONS_SCAN: Workflow<RecommendationsScanParams>;
    EVENT_DATE_DRIFT: Workflow<EventDateDriftParams>;
    /** Inbound email orchestrator. Created from email() entrypoint, one
     *  instance per received message. See workflows/inbound-email.ts. */
    INBOUND_EMAIL: Workflow<InboundEmailParams>;
    // Build fingerprint — injected by `wrangler deploy --var` at deploy time.
    // Empty in local dev; populated in production so `whoami` can answer
    // "which bundle is the server running?" without a client round-trip.
    GIT_SHA?: string;
    BUILD_TIME?: string;
    /**
     * OPE-370 — override for the pending-search-ping retention window (days).
     * ⚠️ OPE-950 FINDING: read by the cron prune, bound NOWHERE — absent from
     * mcp-server/wrangler.toml (grep -c → 0) and from docs/. Until someone sets
     * it (a deployed secret is UNVERIFIED), `searchPingRetentionDays` returns
     * its built-in default. Previously reachable only through a cast.
     */
    SEARCH_PING_RETENTION_DAYS?: string;
    // A3 / PR-6 (2026-06-01 EVE) — Slack incoming-webhook URL for technical
    // alerts (KPI alerts + dedup-sweep canary). Set via
    // `wrangler secret put SLACK_WEBHOOK_URL_TECHNICAL` on the MCP Worker.
    // Same channel as the main app's SLACK_WEBHOOK_URL_TECHNICAL secret
    // (which feeds src/lib/kpi-alerts.ts); they're independently bound
    // per-artifact per [[feedback_pages_secret_requires_redeploy]]. When
    // unset, the dedup canary no-ops cleanly (logs configuration note,
    // never throws), so local dev / CI without secrets keeps working.
    SLACK_WEBHOOK_URL_TECHNICAL?: string;
    // PR-8 (2026-06-02) — Email alternative to Slack for the dedup-sweep
    // canary. Set to a destination email address via
    // `wrangler secret put ALERT_EMAIL_TECHNICAL` on the MCP Worker. When
    // set, RED/YELLOW canary transitions push to env.EMAIL_JOBS for
    // delivery via the same queue-consumer path that handles every other
    // outbound MCP email. Independent of the Slack webhook — set either,
    // both, or neither.
    ALERT_EMAIL_TECHNICAL?: string;
    // OPE-1637 — the ONE credential Battleship's queue-cron.sh holds. It can only
    // upsert a `host:<watched lane>` heartbeat row (kind='host') via
    // POST /host-heartbeat. Set with `wrangler secret put HOST_HEARTBEAT_TOKEN`;
    // revoke with `wrangler secret delete HOST_HEARTBEAT_TOKEN`. Unset → 503.
    HOST_HEARTBEAT_TOKEN?: string;
    // OPE-366 — recipient for the unterminated-crossing E2 alarm (committed
    // [vars]; John's 2026-09-30 ruling named john@pimboat.com).
    UNTERMINATED_CROSSING_ALERT_EMAIL?: string;
    // OPE-366 — hours a crossing may sit destination-less before it counts.
    UNTERMINATED_CROSSING_AGE_HOURS?: string;
    // OPE-1239 — optional read-only GitHub token for the CI-trigger watchdog.
    // The repo is public, so the watchdog works without it; set it only to lift
    // the shared unauthenticated rate limit (`wrangler secret put GITHUB_TOKEN`).
    GITHUB_TOKEN?: string;
    // OPE-68 (2026-07-03) — shared vendor-assets R2 bucket (same bucket the main
    // app binds as VENDOR_ASSETS). The email() entrypoint persists inbound
    // poster/PDF attachment bytes here at receive-time; the inbound-email
    // Workflow reads them back to OCR via env.AI.toMarkdown. Optional so unit
    // tests / non-R2 environments can omit it — capture + OCR no-op gracefully
    // when unbound.
  };

// Re-export for the canary helper, which needs the same Env type.
export type { Env };

// ---------------------------------------------------------------------------
// Durable Object — MCP agent with OAuth-provided user props
// ---------------------------------------------------------------------------
export class MeetMeAtTheFairMCP extends McpAgent<Env, Record<string, never>, UserProps> {
  // Type assertion needed: @modelcontextprotocol/sdk and agents bundle separate
  // copies of McpServer with incompatible private fields but identical public API.
  // OPE-1132 — the param policy wraps `tool()` on THIS instance, so it must be
  // applied before init() registers anything. Same call on the legacy path.
  server = applyToolParamPolicy(
    new McpServer({
      name: "MeetMeAtTheFair",
      version: "1.0.0",
    })
  ) as any;

  async init() {
    const db = getDb(this.env.DB);

    // Track which tools each register*() call added, so `whoami` can report
    // counts and names sourced from the live McpServer registry — the same
    // registry that `tools/list` iterates. Hardcoded counts drift silently;
    // this can't.
    const snapshot = (): Set<string> =>
      new Set(Object.keys((this.server as any)._registeredTools ?? {}));
    const diff = (before: Set<string>): string[] => [...snapshot()].filter((n) => !before.has(n));
    const groups: Record<string, string[]> = {};

    // Public tools — always available
    let before = snapshot();
    registerPublicTools(this.server, db);
    groups.public = diff(before);

    // Diagnostic tool — registered before role-gated tools, but reads `groups`
    // at call time via closure, so later register*() calls populate it.
    const props = this.props;
    const env = this.env;
    const build = {
      serverName: "MeetMeAtTheFair",
      serverVersion: "1.0.0",
      gitSha: env.GIT_SHA || "unknown",
      buildTime: env.BUILD_TIME || "unknown",
    };
    before = snapshot();
    this.server.tool(
      "whoami",
      "Check your authentication status and see which tools are available.",
      {},
      async () => {
        if (!props) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ authenticated: false, build }, null, 2),
              },
            ],
          };
        }
        const toolSets: string[] = [
          `public tools (${groups.public.length})`,
          `user tools (${groups.user?.length ?? 0})`,
        ];
        if (groups.vendor?.length) {
          toolSets.push(
            props.vendorId
              ? `vendor tools (${groups.vendor.length})`
              : `vendor tools (${groups.vendor.length} — suggest_event only, no vendor profile)`
          );
        }
        if (groups.promoter?.length) toolSets.push(`promoter tools (${groups.promoter.length})`);
        if (groups.admin?.length) toolSets.push(`admin tools (${groups.admin.length})`);
        if (groups.analytics?.length) toolSets.push(`analytics tools (${groups.analytics.length})`);
        if (groups.blog?.length) toolSets.push(`blog tools (${groups.blog.length})`);
        if (groups.contentLinks?.length)
          toolSets.push(`content-links tools (${groups.contentLinks.length})`);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  authenticated: true,
                  userId: props.userId,
                  email: props.email,
                  role: props.role,
                  vendorId: props.vendorId || null,
                  promoterId: props.promoterId || null,
                  build,
                  toolSets,
                  tools: {
                    public: groups.public,
                    diagnostic: groups.diagnostic ?? [],
                    user: groups.user ?? [],
                    vendor: groups.vendor ?? [],
                    promoter: groups.promoter ?? [],
                    admin: groups.admin ?? [],
                    analytics: groups.analytics ?? [],
                    blog: groups.blog ?? [],
                    contentLinks: groups.contentLinks ?? [],
                  },
                },
                null,
                2
              ),
            },
          ],
        };
      }
    );
    groups.diagnostic = diff(before);

    // Role-specific tools based on OAuth props
    if (this.props) {
      const auth: AuthContext = {
        userId: this.props.userId,
        role: this.props.role as AuthContext["role"],
        vendorId: this.props.vendorId,
        promoterId: this.props.promoterId,
      };

      before = snapshot();
      registerUserTools(this.server, db, auth);
      groups.user = diff(before);

      if (auth.role === "VENDOR" || auth.role === "ADMIN") {
        console.log(
          `[INIT] Registering vendor tools for role=${auth.role} vendorId=${auth.vendorId || "none"}`
        );
        before = snapshot();
        registerVendorTools(this.server, db, auth, this.env);
        groups.vendor = diff(before);
      }
      if (auth.role === "PROMOTER" || auth.role === "ADMIN") {
        before = snapshot();
        registerPromoterTools(this.server, db, auth);
        groups.promoter = diff(before);
      }
      if (auth.role === "ADMIN") {
        before = snapshot();
        registerAdminTools(this.server, db, auth, this.env);
        // UR1 C5 (2026-06-04) — problem-report triage tools.
        registerAdminProblemReportTools(this.server, db);
        // OPE-499 — inbound-correspondence read surface (input side of a submission).
        registerInboundReadTools(this.server, db, auth, this.env);
        // OPE-1251 — the inbound lane's one WRITER, kept out of the read registrar.
        registerDismissInboundTool(
          this.server,
          db,
          auth,
          this.env.INBOUND_EMAIL as unknown as WorkflowInstanceBinding | undefined
        );
        // OPE-500 — read an event at ANY status (the public reader is APPROVED-only).
        registerAdminEventReadTools(this.server, db, auth);
        registerAdminVendorReadTools(this.server, db, auth);
        // OPE-414 — market-player register (competitors, aggregators, and the
        // civic citation sources that are deliberately NOT competitors).
        registerMarketPlayerTools(this.server, db, auth);
        // DQ1 follow-up (2026-06-05) — merge_venue + merge_promoter.
        registerMergeEntitiesTools(this.server, db, auth);
        registerMergeVendorTool(this.server, db, auth);
        // EH1 Phase 1 (2026-06-05) — set_vendor_relationship + set_vendor_display_policy + set_vendor_alias.
        registerVendorHierarchyTools(this.server, db, auth);
        // OPE-1743 — get_deploy_metrics (DORA read path for the CPI retro).
        registerDeployMetricsTools(this.server, db, auth);
        // OPE-1742 — vendor program memberships (Maine Made first).
        registerVendorProgramTools(this.server, db, auth);
        // OPE-13 (2026-06-28) — set_vendor_roster_status (analyst sweep write path).
        registerVendorRosterTools(this.server, db, auth);
        // SYN1 (2026-06-12) — syndication subscriber registry tools.
        registerSyndicationTools(this.server, db, auth);
        // I1 (2026-06-13) — synchronous one-off vendor enrichment trigger.
        registerEnrichVendorTool(this.server, db, auth, this.env);
        registerEnrichPromoterTool(this.server, db, auth, this.env);
        registerOrganizerPageTools(this.server, auth, this.env);
        // OPE-1693 step 3 — citation evidence PDFs (private bucket).
        registerCitationEvidenceTools(this.server, auth, this.env);
        registerPromoterBlastRadiusTool(this.server, db, auth);
        // OPE-116 — synchronous one-off performer enrichment trigger.
        registerEnrichPerformerTool(this.server, db, auth, this.env);
        // K31 (2026-06-21) — send_vendor_email (claim invites + outreach).
        registerSendVendorEmailTool(this.server, db, auth, this.env);
        // K32 (2026-06-21) — send_test_email (no-side-effects deliverability test).
        registerSendTestEmailTool(this.server, db, auth, this.env);
        registerSendPromoterEmailTool(this.server, db, auth, this.env);
        registerPromoterOutreachQueueTool(this.server, db, auth);
        registerPromoterOutreachMetricsTool(this.server, db, auth);
        registerContactScorecardTool(this.server, db, auth);
        registerPromoterOutreachLifecycleTools(this.server, db, auth);
        registerPromoterReplyIngestTools(this.server, db, auth);
        registerGalleryPhotoTools(this.server, auth, this.env);
        // OPE-190 (2026-07-13) — send_newsletter_broadcast (wraps the OPE-169
        // broadcast endpoint; STOP-gated real broadcast, unattended test/preview).
        registerSendNewsletterBroadcastTool(this.server, db, auth, this.env);
        registerSendGatesTool(this.server, db, auth, this.env);
        registerApiTokenTools(this.server, db, auth);
        // OPE-67 (2026-07-02) — claim tooling: create_claim_invite (cold invite)
        // + list_claims / approve_claim / reject_claim (review queue).
        registerCreateClaimInviteTool(this.server, db, auth, this.env);
        registerClaimReviewTools(this.server, db, auth, this.env as unknown as ClaimReviewEnv);
        // OPE-254 (2026-07-18) — resolve_held_photos (recover held photo batches).
        registerResolveHeldPhotosTool(this.server, db, auth, this.env);
        // OPE-469 (2026-08-18) — replay_inbound_attachment. Re-runs a RETAINED
        // attachment through the real pipeline, dry-run by default, so the
        // photo lane can be tested against the 87 stored originals instead of
        // by attending a fair.
        registerReplayInboundAttachmentTool(this.server, db, auth, this.env);
        registerBackfillSkippedAttachmentsTool(this.server, db, auth, this.env);
        registerEventDocumentTools(this.server, db, auth, this.env);
        // OPE-954 — replay a failed submission with every send held.
        registerReplayInboundEmailTool(
          this.server,
          db,
          auth,
          this.env.INBOUND_EMAIL as unknown as WorkflowCreateBinding | undefined
        );
        registerReadEventPosterTool(this.server, db, auth, this.env);
        groups.admin = diff(before);

        before = snapshot();
        registerAnalyticsTools(this.server, auth, this.env);
        groups.analytics = diff(before);

        before = snapshot();
        registerBlogTools(this.server, db, auth, this.env);
        groups.blog = diff(before);

        before = snapshot();
        registerContentLinksTools(this.server, db, auth, this.env);
        groups.contentLinks = diff(before);
      }
    }
  }

  // OPE-900 step 1 (2026-09-13) — the onStart transport wrap for upstream MCP
  // TS SDK #1186 / our #121 ("Zombie Task Collision": a response written to
  // the wrong client's socket when two in-flight requests share a JSON-RPC id)
  // is REMOVED, on the removal condition it named: agents upgraded past the
  // upstream fix. Read from agents@0.23.0 `StreamableHTTPServerTransport
  // .sendForRequest`: it routes to the ORIGINATING connection via
  // getCurrentAgent() (our K19 send-time signal), falls back to a single
  // match, and on true ambiguity sends a JSON-RPC internal error to every
  // candidate instead of guessing. Keeping the wrap would have been harmful,
  // not redundant: its direct-write path bypassed the new `sendOnStream`
  // (event-store cleanup) and depended on `_requestResponseMap`, which 0.23
  // no longer has.
}

// ---------------------------------------------------------------------------
// OAuth provider — handles /register, /authorize, /token, and routes /mcp to DO
// ---------------------------------------------------------------------------
const oauthProvider = new OAuthProvider<Env>(
  mcpOAuthProviderOptions<Env>({
    // OPE-1391 — the session's Durable Object is named under the OAuth user,
    // so another user's token presenting this session id reaches a different
    // (uninitialized) object → 404. Both transports; see mcp-session-binding.ts.
    mcp: bindMcpSessionsToUser(MeetMeAtTheFairMCP.serve("/mcp")),
    sse: bindMcpSessionsToUser(MeetMeAtTheFairMCP.serveSSE("/sse")),
    login: LoginHandler,
  })
);

// ---------------------------------------------------------------------------
// CORS helpers (for legacy mmatf_ token requests)
// ---------------------------------------------------------------------------
const ALLOWED_ORIGINS = [
  "https://meetmeatthefair.com",
  "https://www.meetmeatthefair.com",
  "http://localhost:3000",
];

function getCorsOrigin(request: Request): string {
  const origin = request.headers.get("Origin") || "";
  if (!origin || ALLOWED_ORIGINS.includes(origin)) {
    return origin || ALLOWED_ORIGINS[0];
  }
  return ALLOWED_ORIGINS[0];
}

// ---------------------------------------------------------------------------
// Legacy stateless handler for mmatf_ Bearer tokens
// ---------------------------------------------------------------------------
async function handleLegacyMcpRequest(
  request: Request,
  env: Env,
  // OPE-903 — threaded through so the token's `last_used_at` write survives
  // the response instead of racing it.
  ctx?: ExecutionContext
): Promise<Response> {
  const { WebStandardStreamableHTTPServerTransport } =
    await import("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js");

  const corsOrigin = getCorsOrigin(request);

  if (request.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "Access-Control-Allow-Origin": corsOrigin,
        "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type, Authorization, mcp-session-id, mcp-protocol-version",
        "Access-Control-Expose-Headers": "mcp-session-id",
      },
    });
  }

  const db = getDb(env.DB);
  const server = applyToolParamPolicy(new McpServer({ name: "MeetMeAtTheFair", version: "1.0.0" }));

  registerPublicTools(server, db);

  const authHeader = request.headers.get("Authorization");
  const auth = await authenticateToken(db, authHeader, ctx);

  if (auth) {
    registerUserTools(server, db, auth);
    if (auth.role === "VENDOR" || auth.role === "ADMIN") registerVendorTools(server, db, auth, env);
    if (auth.role === "PROMOTER" || auth.role === "ADMIN") registerPromoterTools(server, db, auth);
    if (auth.role === "ADMIN") {
      registerAdminTools(server, db, auth, env);
      registerAdminProblemReportTools(server, db);
      registerInboundReadTools(server, db, auth, env);
      // OPE-1251 — the inbound lane's one WRITER, kept out of the read registrar.
      registerDismissInboundTool(
        server,
        db,
        auth,
        env.INBOUND_EMAIL as unknown as WorkflowInstanceBinding | undefined
      );
      registerAdminEventReadTools(server, db, auth);
      registerAdminVendorReadTools(server, db, auth);
      // OPE-478 — John's ruling (2026-09-30): the mmatf_ admin token reaches the
      // market-player and syndication tools too; they were left off by omission.
      registerMarketPlayerTools(server, db, auth);
      registerSyndicationTools(server, db, auth);
      registerMergeEntitiesTools(server, db, auth);
      registerMergeVendorTool(server, db, auth);
      registerVendorHierarchyTools(server, db, auth);
      registerDeployMetricsTools(server, db, auth);
      registerVendorProgramTools(server, db, auth);
      registerVendorRosterTools(server, db, auth);
      registerEnrichVendorTool(server, db, auth, env);
      registerEnrichPromoterTool(server, db, auth, env);
      registerOrganizerPageTools(server, auth, env);
      registerCitationEvidenceTools(server, auth, env);
      registerPromoterBlastRadiusTool(server, db, auth);
      registerEnrichPerformerTool(server, db, auth, env);
      registerSendVendorEmailTool(server, db, auth, env);
      registerSendTestEmailTool(server, db, auth, env);
      registerSendPromoterEmailTool(server, db, auth, env);
      registerPromoterOutreachQueueTool(server, db, auth);
      registerPromoterOutreachMetricsTool(server, db, auth);
      registerContactScorecardTool(server, db, auth);
      registerPromoterOutreachLifecycleTools(server, db, auth);
      registerPromoterReplyIngestTools(server, db, auth);
      registerGalleryPhotoTools(server, auth, env);
      registerSendNewsletterBroadcastTool(server, db, auth, env);
      registerSendGatesTool(server, db, auth, env);
      registerApiTokenTools(server, db, auth);
      registerCreateClaimInviteTool(server, db, auth, env);
      registerClaimReviewTools(server, db, auth, env as unknown as ClaimReviewEnv);
      registerResolveHeldPhotosTool(server, db, auth, env);
      // OPE-469 — MUST be registered here as well as in the OAuth path above.
      // This file has TWO registration lists: the McpAgent class (OAuth) and
      // this legacy stateless handler for `mmatf_` Bearer tokens. Registering
      // in one deploys green and leaves the tool invisible on the other — which
      // is what happened on the first ship, and the `mmatf_` path is exactly the
      // one an agent uses for direct curl when the tool registry is frozen.
      registerReplayInboundAttachmentTool(server, db, auth, env);
      registerBackfillSkippedAttachmentsTool(server, db, auth, env);
      registerEventDocumentTools(server, db, auth, env);
      registerReplayInboundEmailTool(
        server,
        db,
        auth,
        env.INBOUND_EMAIL as unknown as WorkflowCreateBinding | undefined
      );
      registerReadEventPosterTool(server, db, auth, env);
      registerAnalyticsTools(server, auth, env);
      registerBlogTools(server, db, auth, env);
      registerContentLinksTools(server, db, auth, env);
    }
  }

  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  const response = await transport.handleRequest(request);

  const corsHeaders = new Headers(response.headers);
  corsHeaders.set("Access-Control-Allow-Origin", corsOrigin);
  corsHeaders.set("Access-Control-Expose-Headers", "mcp-session-id");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: corsHeaders,
  });
}

// ---------------------------------------------------------------------------
/**
 * OPE-1690 — gap between task STARTS in the daily batch. ~30 tasks × 3 s puts
 * about three starts in any 10 s D1 window instead of all thirty, and adds
 * ~90 s to the batch's wall time, well inside a scheduled invocation's limit.
 */
const DAILY_BATCH_SPACING_MS = 3000;

// Cron Triggers — scheduled handler
// ---------------------------------------------------------------------------
//
// Wraps a few daily/hourly housekeeping tasks that previously required an
// admin to click a button or rely on an external scheduler. Each invocation
// fans out to main-app sweep endpoints via the MAIN_APP service binding so
// the work happens in the main app's request context (D1, KV, Bing/GSC
// secrets, etc.) — keeping the MCP worker focused on MCP and treating the
// main app as the system-of-record for sweeps.
//
// Conservative rollout: only the recommendations-scan task is wired today.
// site-health/sweep + vendors/sweep-enhanced use external secrets and have
// destructive surface area (Bing API quota, vendor flag flips); they'll be
// added incrementally once we trust the cron pattern.
//
// On schedule failure: cron-triggered errors don't surface to a user; they
// land in `wrangler tail` only. We log them to console.error for visibility
// and skip the failed task — never throw, otherwise Cloudflare retries the
// whole cron run on a tighter schedule.
/**
 * Shared executor for cron-driven main-app sweeps. Each task is a POST to a
 * `/api/admin/...` route with `X-Internal-Key`. Errors are logged and
 * swallowed — never thrown — so a single task failure doesn't trigger
 * Cloudflare's tighter-schedule cron retry.
 */
async function runMainAppSweep(
  env: Env,
  label: string,
  path: string,
  format: (result: Record<string, unknown>) => string = (r) => JSON.stringify(r),
  // OPE-408 — some sweeps need arguments (geocode wants `missing_only`).
  // Optional so every existing caller is byte-for-byte unchanged.
  body?: Record<string, unknown>
  // OPE-408 — returns the parsed result on success, null on failure, so a
  // caller that pages (the geocode sweep) can read `next_cursor`. Every
  // fire-and-forget caller ignores it and is unchanged.
): Promise<Record<string, unknown> | null> {
  const sessionId = crypto.randomUUID();
  try {
    // OPE-258 — shared caller: prefers the service binding, falls back to
    // public fetch on a binding blip (the previous inline ternary had no
    // fallback), and stamps the entrypoint so a future 401 names itself.
    //
    // OPE-489 — held behind the main-app slot gate. The daily batch fans ~12 of
    // these out of a single Promise.all; run together they shared one main-app
    // isolate's 128 MB and killed it, which is why four unrelated sweeps failed
    // at the identical second with "Worker exceeded memory limit."
    const response = await withMainAppSlot(() =>
      mainAppFetch(env, path, "scheduled", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    );
    if (!response.ok) {
      const text = (await response.text()).slice(0, 300);
      // OPE-489 §4 — an isolate OOM kill and a transient blip used to log
      // identically, which is why this read as flakiness for two weeks. Name it.
      const oom = isWorkerOom(text);
      // OPE-641 §1 — a 5xx with an EMPTY body is its own shape and must not be
      // filed as an ordinary non-2xx.
      //
      // gsc-metrics-sync failed 503-with-no-body on 2026-08-30, one day after a
      // confirmed `worker-oom`, same endpoint and same 06:02Z slot. It could not
      // be classified from the log, because an empty body matches neither
      // `isWorkerOom` nor anything else — so it landed in the same bucket as a
      // genuine upstream 500 that returned an error page. OPE-489 saw the same
      // ambiguity from the other side: two sweeps failed 503-shaped and later
      // CONVERGED onto the memory 500.
      //
      // This does not guess which it is. It stops the two from being
      // indistinguishable, so the next occurrence is classifiable instead of
      // being re-litigated from a transcript.
      const cause = classifyCronFailure(response.status, text);
      const emptyBody5xx = cause === "5xx-no-body";
      await logError(env.DB, {
        source: `mcp:schedule:${label.replace(/\s+/g, "-")}`,
        message: oom
          ? `cron task '${label}' killed by Worker memory limit`
          : emptyBody5xx
            ? `cron task '${label}' returned ${response.status} with no body (likely a Worker resource kill — check this invocation's outcome in Workers Logs; OPE-641, OPE-1600)`
            : `cron task '${label}' returned non-2xx`,
        statusCode: response.status,
        sessionId,
        context: {
          path,
          status: response.status,
          bodyExcerpt: text,
          cause,
        },
      });
      return null;
    }
    const result = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    console.log(`[cron] ${label} ok — ${format(result)}`);
    return result;
  } catch (error) {
    await logError(env.DB, {
      source: `mcp:schedule:${label.replace(/\s+/g, "-")}`,
      message: `cron task '${label}' threw unhandled exception`,
      error,
      sessionId,
      context: { path },
    });
    return null;
  }
}

// runScheduledRecommendationsScan was deleted in the Phase 2 Workflows
// migration. The chunked HTTP cursor loop is now durable per-chunk via
// RecommendationsScanWorkflow (mcp-server/src/workflows/recommendations-scan.ts),
// fired from the scheduled() handler below via
// env.RECOMMENDATIONS_SCAN.create({}).

/**
 * Fire a workflow create() from the cron handler. Catches binding/quota
 * failures so a single workflow's create error doesn't break the whole
 * cron Promise.all. The workflow's own internal errors are logged
 * inside the workflow class via logError to mcp:workflow:<name>.
 */
async function createWorkflowOrLog(
  env: Env,
  label: string,
  createFn: () => Promise<{ id: string }>
): Promise<void> {
  try {
    const instance = await createFn();
    console.log(`[cron] workflow '${label}' created — instance ${instance.id}`);
  } catch (error) {
    await logError(env.DB, {
      source: `mcp:schedule:${label}`,
      message: `failed to create workflow instance for cron task '${label}'`,
      error,
    });
  }
}

/**
 * §6.3 KPI state-machine recompute — fires every 10 min via the
 * star-slash-10 cron. Reads the 5 executive KPIs against the 48h-stable
 * window, classifies, and appends rows to kpi_state_history. Drives the
 * Overview tab's GREEN/YELLOW/RED card coloring + the action queue.
 */
async function runScheduledKpiRecompute(env: Env): Promise<void> {
  await runMainAppSweep(
    env,
    "kpi recompute",
    "/api/admin/kpi-recompute",
    (r) =>
      `written=${r.written} transitions=${r.transitions} resolved=${r.resolved} pruned=${r.pruned}`
  );
}

/**
 * GSC URL Inspection sweep — populates gsc_inspection_state which the
 * time-to-index reconcile then joins against. Daily cadence is enough for
 * MMATF's URL volume (~few hundred URLs/day in time_to_index_log).
 */
async function runScheduledGscSweep(env: Env): Promise<void> {
  await runMainAppSweep(
    env,
    "gsc sweep",
    "/api/admin/site-health/sweep",
    (r) => `inspected=${r.inspected ?? "?"}`
  );
}

/**
 * Bing URL Inspection sweep (OPE-91) — populates bing_inspection_state (the
 * Bing analogue of gsc_inspection_state) so the /admin/blog "Bing" column has
 * data. Runs right after the gsc sweep; blog-first, least-recently-checked, so
 * a modest daily batch rotates through the corpus. Failsoft via runMainAppSweep.
 */
async function runScheduledBingInspectionSweep(env: Env): Promise<void> {
  await runMainAppSweep(
    env,
    "bing inspection sweep",
    "/api/admin/analytics/bing/inspection-sweep",
    (r) => {
      const d = (r.data ?? r) as Record<string, unknown>;
      return `inspected=${d.inspected ?? "?"} skipped=${d.skipped ?? "?"} throttled=${d.throttled ?? "?"}`;
    }
  );
}

/**
 * OPE-1664 — drain the main app's KV buffer of `error_logs` rows whose D1 insert
 * failed (usually during an overload) back into `error_logs`, keeping their
 * original timestamps. Every 10 minutes, so a buffered row lands within ~10
 * minutes of D1 recovering. The endpoint stamps
 * `watchdog:error-log-buffer-replay` when a drain completes (empty included);
 * the `error-log-buffer-replay` probe watches that stamp. Failsoft via
 * runMainAppSweep.
 */
async function runScheduledErrorLogBufferReplay(env: Env): Promise<void> {
  await runMainAppSweep(
    env,
    "error-log-buffer replay",
    "/api/internal/error-log-buffer/replay",
    (r) =>
      `replayed=${r.replayed ?? "?"} present=${r.alreadyPresent ?? "?"} discarded=${r.discarded ?? "?"}` +
      ` stopped=${r.stoppedOnError ?? "?"} more=${r.more ?? "?"} drops=${JSON.stringify(r.recentDrops ?? {})}`
  );
}

/**
 * Render-fault emitter (OPE-93) — POSTs the OPE-81 detect→dedup→emit endpoint so
 * error_logs render faults actually flow into fault_signatures. OPE-81 shipped
 * the endpoint + reconcile but nothing SCHEDULED it, so the ledger sat empty
 * (this cron is the fix). Runs hourly (low volume; §7 open-config leaned hourly).
 * The endpoint writes the ledger + a `mcp:fault-signatures-emit` heartbeat and
 * returns the candidate buckets; the analyst scan (OPE-84) does the save_issue
 * filing separately. Failsoft via runMainAppSweep.
 */
async function runScheduledFaultCandidatesEmit(env: Env): Promise<void> {
  await runMainAppSweep(env, "fault-signatures emit", "/api/internal/faults/candidates", (r) =>
    // OPE-1554 — backlog + health on the log line. They were in the response
    // since OPE-811 and printed nowhere, so a starving rail logged as routine.
    {
      const h = (r.health ?? {}) as Record<string, unknown>;
      return (
        `toEmit=${(r.toEmit as unknown[])?.length ?? "?"} regressions=${(r.regressions as unknown[])?.length ?? "?"}` +
        ` backlog=${(r.backlog as unknown[])?.length ?? "?"} existing=${(r.existing as unknown[])?.length ?? "?"}` +
        ` healthy=${h.healthy ?? "?"} unfiled=${h.unfiledCandidates ?? "?"} stale=${h.staleUnfiled ?? "?"}` +
        ` oldestDays=${h.oldestUnfiledDays ?? "?"}`
      );
    }
  );
}

/**
 * Bing Site Scan + Bing/GSC sitemap issue refresh (OPE-49). `refreshIssues`
 * writes the BING_SCAN / BING_SITEMAP / GSC_SITEMAP half of
 * site_health_issues, but was only reachable via a manual POST to
 * /api/admin/site-health/refresh — no cron or button ever hit it, so the live
 * Site Health tab only ever showed GSC_URL_INSPECTION rows (populated by the
 * gsc sweep above). Wire it into the daily cron so Bing/sitemap defects
 * surface without an operator click. Failsoft via runMainAppSweep.
 */
async function runScheduledSiteHealthRefresh(env: Env): Promise<void> {
  await runMainAppSweep(env, "site-health refresh", "/api/admin/site-health/refresh", (r) => {
    const d = (r.data ?? r) as Record<string, unknown>;
    const failed = (d.failedSources as string[] | undefined) ?? [];
    return (
      `inserted=${d.inserted ?? "?"} updated=${d.updated ?? "?"} resolved=${d.resolved ?? "?"}` +
      ` failedSources=${failed.length ? failed.join("|") : "none"}`
    );
  });
}

/**
 * Time-to-index reconciliation — joins time_to_index_log unresolved rows
 * against gsc_inspection_state. Runs after the gsc sweep so freshly-fetched
 * inspection state can be picked up immediately.
 */
async function runScheduledTimeToIndexSweep(env: Env): Promise<void> {
  await runMainAppSweep(
    env,
    "time-to-index sweep",
    "/api/admin/sweep-time-to-index",
    (r) => `reconciled=${r.reconciled ?? "?"} avg_lag=${r.avg_lag_seconds ?? "?"}s`
  );
}

// runScheduledEventDateDrift was deleted in the Phase 2 Workflows
// migration. The chunked HTTP cursor loop is now durable per-chunk via
// EventDateDriftWorkflow (mcp-server/src/workflows/event-date-drift.ts),
// fired from the scheduled() handler below via
// env.EVENT_DATE_DRIFT.create({}).

/**
 * §6.3 Phase 2 GA4 liveness check — daily belt-and-suspenders detection
 * for the failure mode that caused the 2026-04-27 → 2026-05-05 silent
 * outage. Pings GA4 once a day; on 2 consecutive critical/degraded fires,
 * writes admin_actions.ga4.liveness_alert which surfaces as a P0 in the
 * action queue.
 */
async function runScheduledGa4LivenessCheck(env: Env): Promise<void> {
  await runMainAppSweep(
    env,
    "ga4 liveness check",
    "/api/admin/ga4-liveness",
    (r) =>
      `status=${r.status} maxDate=${r.maxDataDate ?? "null"} consecutive=${r.consecutiveFailures} alertFired=${r.alertFired}`
  );
}

/**
 * OPE-309 A5 — daily Bing Webmaster API liveness check, the Bing analogue of
 * the GA4 check above. Pings GetCrawlStats (read-only; it cannot reach IndexNow
 * or the OPE-243 breaker) and classifies freshness from the newest crawl-stats
 * day. Escalation reaches John through the `bing-liveness` heartbeat probe
 * rather than the admin_actions row, which nothing reads.
 */
async function runScheduledBingLivenessCheck(env: Env): Promise<void> {
  await runMainAppSweep(
    env,
    "bing liveness check",
    "/api/admin/bing-liveness",
    (r) =>
      `status=${r.status} maxDate=${r.maxDataDate ?? "null"} consecutive=${r.consecutiveFailures} alertFired=${r.alertFired} reachable=${r.reachable}`
  );
}

/**
 * A12 — persist GSC + GA4 search-performance time-series to D1.
 *
 * Daily incremental upsert of the trailing window into `gsc_search_metrics`
 * (date×query×page) + `ga4_daily_metrics` (daily site totals). The route
 * re-upserts the last several days so GSC's retroactive revisions to recent
 * dates are captured. The first-run ~16-month backfill is driven separately by
 * scripts/gsc-backfill.ts, range-by-range, to stay within Worker limits.
 */
async function runScheduledGscMetricsSync(env: Env): Promise<void> {
  await runMainAppSweep(env, "gsc-metrics sync", "/api/admin/analytics/gsc-metrics/sync", (r) => {
    const gsc = (r.gsc ?? {}) as Record<string, unknown>;
    const ga4 = (r.ga4 ?? {}) as Record<string, unknown>;
    const bing = (r.bing ?? {}) as Record<string, unknown>;
    return `gsc=${gsc.upserted ?? "?"} ga4=${ga4.upserted ?? "?"} bing=${bing.upserted ?? "?"} ok=${r.ok}`;
  });

  // OPE-456 — record click-milestone crossings from the dailies just synced.
  // Sequenced AFTER the sync (it reads `gsc_daily_totals`), and it only counts
  // days older than the sync's revision window, so a same-run revision cannot
  // move a crossing it writes.
  await runMainAppSweep(
    env,
    "gsc milestone derive",
    "/api/admin/analytics/gsc-milestones/derive",
    (r) =>
      `inserted=${Array.isArray(r.inserted) ? r.inserted.length : "?"} settledThrough=${r.settled_through ?? "?"} ok=${r.ok}`
  );

  // OPE-637 constraint 3 — self-tune the verification staleness window.
  //
  // Moves `verification_alert_threshold_hours` to the p90 of observed confirm
  // delays, clamped to [12,168], and refuses to move on under 20 samples. It
  // logs on every run whether or not the value changes, which is what the
  // heartbeat probe watches — the tuner writes only on a real move, so a stable
  // threshold and a dead cron are indistinguishable in the config table.
  await runMainAppSweep(
    env,
    "verification threshold tune",
    "/api/admin/thresholds/tune-verification",
    (r) =>
      `changed=${r.changed} previous=${r.previous ?? "?"} tuned=${r.tuned ?? "-"} n=${r.samples ?? 0}`
  );
}

/**
 * Hourly drain of pending_search_pings (deferred IndexNow outbox).
 *
 * Bulk-ingest workflows pair `defer_search_ping: true` writes with an
 * explicit `flush_pending_search_pings` call at end of batch. This cron is
 * the safety net: rows queued without a paired flush still drain within an
 * hour, so a forgotten flush doesn't silently leak entities from the index.
 * max_age_seconds=3600 means we only sweep rows that have been waiting at
 * least an hour — leaving fresh bulk-run drains to the explicit flush call.
 */
async function runScheduledPendingPingsFlush(env: Env): Promise<void> {
  const SOURCE = "mcp:schedule:pending-pings-flush";
  const sessionId = crypto.randomUUID();
  try {
    const { getDb } = await import("./db.js");
    const { claimAndFlush, prunePendingPings } = await import("./pending-pings.js");
    const { searchPingRetentionDays } = await import("@takemetothefair/constants");
    const db = getDb(env.DB);

    // OPE-370 — prune BEFORE flushing. The retention window is a decision that
    // already existed (John, 2026-07-18: discard >7d at breaker-clear); applying
    // it continuously means the flush never wastes a batch slot on a row we had
    // already condemned. Pruning after would submit rows on their way out.
    //
    // Deliberately does NOT touch the circuit breaker and submits nothing —
    // breaker-clear is John-owned per OPE-243.
    const retentionDays = searchPingRetentionDays(env);
    const pruned = await prunePendingPings(db, new Date(), retentionDays);
    // Logged every run, including zero: the point of the prune is that the
    // discard is VISIBLE. A silent delete is the defect class this repo keeps
    // finding, so "pruned=0" is a deliberate line, not noise.
    console.log(`[cron] pending-pings prune — pruned=${pruned} retentionDays=${retentionDays}`);

    const result = await claimAndFlush(db, env, {
      entityType: "all",
      maxAgeSeconds: 3600,
      source: "cron-flush",
    });
    console.log(
      `[cron] pending-pings flush ok — flushed=${result.flushedCount} batch=${result.batchId} indexnow=${result.indexnowResponse}`
    );
  } catch (error) {
    await logError(env.DB, {
      source: SOURCE,
      message: "pending-pings flush threw",
      error,
      sessionId,
    });
  }
}

// ---------------------------------------------------------------------------
// Workflow exports
// ---------------------------------------------------------------------------
//
// Cloudflare Workflows require the WorkflowEntrypoint class to be exported
// from the Worker entry module. The wrangler.toml [[workflows]] binding
// matches by `class_name`. See mcp-server/src/workflows/ for the impls.
export { SchemaOrgSyncWorkflow } from "./workflows/schema-org-sync.js";
export { RecommendationsScanWorkflow } from "./workflows/recommendations-scan.js";
export { EventDateDriftWorkflow } from "./workflows/event-date-drift.js";
export { InboundEmailWorkflow } from "./workflows/inbound-email.js";

// OPE-951 — the hard burst cap. Bound here as BURST_COUNTER and, cross-script,
// by the main app (its wrangler.toml names script_name = "meetmeatthefair-mcp").
export { BurstCounter } from "./burst-counter.js";

// ---------------------------------------------------------------------------
// Workflow trigger endpoints (HTTP escape hatch for Pages)
// ---------------------------------------------------------------------------
//
// Pages can't bind workflow classes directly via [[workflows]] in its
// wrangler.toml (see comment in main app's wrangler.toml). So Pages-side
// endpoints that need to start / poll workflows fetch these HTTP routes
// instead. Auth: X-Internal-Key, same pattern used by cron sweeps + email
// handler. Returns null if the path doesn't match — caller falls through
// to the OAuth provider.
/**
 * OPE-1637 — `POST /host-heartbeat`, called by `~/open-engine/queue-cron.sh` on
 * every cron fire. Body: `{ "agentCode": "developer-claude-code", "note"?: str }`.
 * Auth: `Authorization: Bearer <HOST_HEARTBEAT_TOKEN>`, compared in constant time.
 */
async function handleHostHeartbeat(request: Request, env: Env): Promise<Response> {
  const json = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  if (!env.HOST_HEARTBEAT_TOKEN) return json({ ok: false, error: "not_configured" }, 503);
  const presented = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!presented || !(await timingSafeEqualString(presented, env.HOST_HEARTBEAT_TOKEN))) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  let body: { agentCode?: unknown; note?: unknown; kind?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  if (!isWatchedLane(body.agentCode)) return json({ ok: false, error: "lane_not_watched" }, 400);
  // OPE-1889 — `kind` is fire (default) | run | refused.
  const kind = body.kind === undefined || body.kind === null ? "fire" : body.kind;
  if (!isHostPostKind(kind)) return json({ ok: false, error: "invalid_kind" }, 400);
  const note = typeof body.note === "string" ? body.note.slice(0, NOTE_MAX) : null;
  const now = new Date();
  await recordHostHeartbeat(env.DB, body.agentCode, note, now, kind);
  return json({ ok: true, agentCode: body.agentCode, kind, lastSeenAt: now.toISOString() }, 200);
}

async function handleWorkflowEndpoints(
  request: Request,
  env: Env,
  url: URL
): Promise<Response | null> {
  // X-Internal-Key gate.
  const internalKey = request.headers.get("x-internal-key");
  if (!(await internalKeyAccepted(internalKey, env))) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  // POST /api/admin/workflows/schema-org-sync/start
  if (url.pathname === "/api/admin/workflows/schema-org-sync/start" && request.method === "POST") {
    let body: { eventIds?: unknown; delayMs?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    if (!Array.isArray(body.eventIds) || body.eventIds.length === 0) {
      return jsonResponse({ error: "eventIds required (non-empty array)" }, 400);
    }
    const eventIds = body.eventIds.filter(
      (s): s is string => typeof s === "string" && s.length > 0
    );
    if (eventIds.length === 0) {
      return jsonResponse({ error: "eventIds contained no valid strings" }, 400);
    }
    const delayMs = typeof body.delayMs === "number" ? body.delayMs : undefined;
    try {
      const instance = await env.SCHEMA_ORG_SYNC.create({
        params: delayMs !== undefined ? { eventIds, delayMs } : { eventIds },
        retention: { successRetention: "7 days", errorRetention: "7 days" },
      });
      return jsonResponse({ workflowId: instance.id, eventCount: eventIds.length });
    } catch (err) {
      await logError(env.DB, {
        source: "mcp:workflows-api",
        message: "Failed to create schema-org-sync workflow instance",
        error: err,
        context: { eventCount: eventIds.length },
      });
      return jsonResponse({ error: "workflow_create_failed" }, 500);
    }
  }

  // GET /api/admin/workflows/schema-org-sync/status/:id
  const statusMatch = url.pathname.match(
    /^\/api\/admin\/workflows\/schema-org-sync\/status\/([A-Za-z0-9_-]+)$/
  );
  if (statusMatch && request.method === "GET") {
    const id = statusMatch[1];
    try {
      const instance = await env.SCHEMA_ORG_SYNC.get(id);
      const state = await instance.status();
      return jsonResponse({ workflowId: id, ...state });
    } catch (err) {
      return opaqueErrorResponse(env.DB, request, {
        source: "mcp:workflows-api",
        message: "schema-org-sync status lookup failed",
        err,
        code: "workflow_not_found",
        status: 404,
        context: { workflowId: id },
      });
    }
  }

  // GET /api/admin/workflows/inbound-email/status/:id
  // Inbound-email workflows are normally created from the email()
  // entrypoint, not from outside. This route exists for the future
  // admin inbox UI (PR #2) to poll status of a specific inbound message.
  const inboundStatusMatch = url.pathname.match(
    /^\/api\/admin\/workflows\/inbound-email\/status\/([A-Za-z0-9_-]+)$/
  );
  if (inboundStatusMatch && request.method === "GET") {
    const id = inboundStatusMatch[1];
    try {
      const instance = await env.INBOUND_EMAIL.get(id);
      const state = await instance.status();
      return jsonResponse({ workflowId: id, ...state });
    } catch (err) {
      return opaqueErrorResponse(env.DB, request, {
        source: "mcp:workflows-api",
        message: "inbound-email status lookup failed",
        err,
        code: "workflow_not_found",
        status: 404,
        context: { workflowId: id },
      });
    }
  }

  // POST /api/admin/workflows/inbound-email/start
  // Admin "retry this inbound email" trigger. Takes { messageRowId,
  // intent } — the inbound_emails row must already exist (the entrypoint
  // creates it before calling .create() normally). Useful for re-running
  // a workflow that errored out or for testing intent changes.
  if (url.pathname === "/api/admin/workflows/inbound-email/start" && request.method === "POST") {
    let body: { messageRowId?: unknown; intent?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    if (typeof body.messageRowId !== "string" || body.messageRowId.length === 0) {
      return jsonResponse({ error: "messageRowId required (non-empty string)" }, 400);
    }
    if (typeof body.intent !== "string") {
      return jsonResponse({ error: "intent required" }, 400);
    }
    const validIntents = new Set([
      "submit",
      "correction",
      "support",
      "press",
      "unsubscribe",
      "unknown",
    ]);
    if (!validIntents.has(body.intent)) {
      return jsonResponse({ error: "intent must be one of: " + [...validIntents].join(", ") }, 400);
    }
    try {
      const instance = await env.INBOUND_EMAIL.create({
        params: {
          messageRowId: body.messageRowId,
          intent: body.intent as InboundEmailParams["intent"],
        },
        retention: { successRetention: "7 days", errorRetention: "7 days" },
      });
      return jsonResponse({ workflowId: instance.id, messageRowId: body.messageRowId });
    } catch (err) {
      await logError(env.DB, {
        source: "mcp:workflows-api",
        message: "Failed to create inbound-email workflow instance",
        error: err,
        context: { messageRowId: body.messageRowId, intent: body.intent },
      });
      return jsonResponse({ error: "workflow_create_failed" }, 500);
    }
  }

  // POST /api/admin/workflows/inbound-email/sweep
  // Manually trigger the stale-row sweep for inbound_emails (rows in
  // status='received' AND workflow_instance_id IS NULL older than the
  // sweep's threshold). Useful for immediate recovery without waiting
  // for the next */10 cron firing. Returns the SweepResult with per-row
  // outcomes so admin can confirm exactly what was retried. No body
  // required.
  if (url.pathname === "/api/admin/workflows/inbound-email/sweep" && request.method === "POST") {
    try {
      const db = getDb(env.DB);
      const result = await runInboundEmailStaleSweep(db, env);
      return jsonResponse(result);
    } catch (err) {
      await logError(env.DB, {
        source: "mcp:workflows-api",
        message: "Manual inbound-email stale-sweep threw",
        error: err,
      });
      return jsonResponse({ error: "sweep_failed" }, 500);
    }
  }

  // Unknown sub-path under /api/admin/workflows/ — let it fall through.
  return null;
}

/**
 * Inbound-email admin endpoints — separate from /api/admin/workflows/
 * because they target the inbound_emails row (and its workflow instance
 * transitively), not the workflow binding directly. Currently:
 *   POST /api/admin/inbound-emails/:rowId/decide  — sends the
 *        admin-decision event to the in-flight InboundEmailWorkflow
 *        instance for correction/press intents.
 *
 * Auth: same X-Internal-Key gate as handleWorkflowEndpoints. Pages
 * proxies admin POSTs through to this route via the main app endpoint.
 */
async function handleInboundEmailsApi(
  request: Request,
  env: Env,
  url: URL
): Promise<Response | null> {
  const internalKey = request.headers.get("x-internal-key");
  if (!(await internalKeyAccepted(internalKey, env))) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  // POST /api/admin/inbound-emails/:rowId/decide
  const decideMatch = url.pathname.match(
    /^\/api\/admin\/inbound-emails\/([A-Za-z0-9_-]+)\/decide$/
  );
  if (decideMatch && request.method === "POST") {
    const rowId = decideMatch[1];
    let body: { action?: unknown; note?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const validActions = new Set(["applied", "rejected", "needs-more-info"]);
    if (typeof body.action !== "string" || !validActions.has(body.action)) {
      return jsonResponse(
        { error: "action must be one of: applied, rejected, needs-more-info" },
        400
      );
    }
    const note =
      typeof body.note === "string" && body.note.length > 0 ? body.note.slice(0, 500) : undefined;

    // Look up workflow_instance_id from the row. We require status='waiting'
    // because the workflow has only one waitForEvent in its run() — sending
    // an event when the instance is past that point silently no-ops, which
    // would be a confusing UX. Reject early instead.
    const db = getDb(env.DB);
    const rows = await db
      .select({
        workflowInstanceId: inboundEmails.workflowInstanceId,
        status: inboundEmails.status,
        intent: inboundEmails.intent,
      })
      .from(inboundEmails)
      .where(eq(inboundEmails.id, rowId))
      .limit(1);
    if (rows.length === 0) {
      return jsonResponse({ error: "row not found" }, 404);
    }
    const { workflowInstanceId, status: rowStatus, intent } = rows[0];
    if (rowStatus !== "waiting") {
      return jsonResponse({ error: `row not awaiting admin decision; status=${rowStatus}` }, 409);
    }
    if (intent !== "correction" && intent !== "press") {
      return jsonResponse(
        { error: `decide endpoint only supports correction/press intents; intent=${intent}` },
        400
      );
    }
    if (!workflowInstanceId) {
      return jsonResponse({ error: "row has no workflow_instance_id" }, 500);
    }

    try {
      const instance = await env.INBOUND_EMAIL.get(workflowInstanceId);
      await instance.sendEvent({
        type: "admin-decision",
        payload: { action: body.action, note },
      });
    } catch (err) {
      await logError(env.DB, {
        source: "mcp:inbound-emails-api",
        message: "Failed to send admin-decision event to workflow",
        error: err,
        context: { rowId, workflowInstanceId, action: body.action },
      });
      return jsonResponse({ error: "send_event_failed" }, 500);
    }

    return jsonResponse({ ok: true, rowId, action: body.action });
  }

  return null;
}

/**
 * Internal RPC-style endpoints called by the Pages app via HTTPS +
 * X-Internal-Key. Why this exists: Cloudflare Pages does not wire the
 * `[[queues.producers]]` block from wrangler.toml to the runtime queue
 * registry (the `deployment_configs.queue_producers` field populates,
 * but the queue's actual producer list stays empty). The MCP Worker
 * DOES have a working producer binding for EMAIL_JOBS, so Pages calls
 * here and we send the message on its behalf. Adds ~50-100ms HTTP hop
 * compared to a direct queue.send, but the actual SMTP/CF Email Sending
 * step is async anyway so user-visible flows are unaffected.
 *
 * Auth: same X-Internal-Key gate as the other handle*Api helpers.
 */
async function handleInternalApi(request: Request, env: Env, url: URL): Promise<Response | null> {
  const internalKey = request.headers.get("x-internal-key");
  if (!(await internalKeyAccepted(internalKey, env))) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  // POST /api/admin/internal/photo-intake/resolve-held — OPE-254 rescue.
  // The one-shot admin resolve for held `photo-intake-unresolved` batches whose
  // fair is now known: attach each email's photos to `eventId`'s gallery and
  // mark it resolved. Same shared core the reply→resolve handler uses; exists
  // for the already-stranded batches whose original replies predate that
  // handler. Idempotent per row via resulting_event_id.
  if (
    url.pathname === "/api/admin/internal/photo-intake/resolve-held" &&
    request.method === "POST"
  ) {
    let body: { emailIds?: unknown; eventId?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const eventId = typeof body.eventId === "string" ? body.eventId : "";
    const emailIds = Array.isArray(body.emailIds)
      ? body.emailIds.filter((s): s is string => typeof s === "string" && s.length > 0)
      : [];
    if (!eventId || emailIds.length === 0) {
      return jsonResponse({ error: "eventId and non-empty emailIds[] required" }, 400);
    }

    const db = getDb(env.DB);
    const rows = await db
      .select({
        id: inboundEmails.id,
        attachmentRefs: inboundEmails.attachmentRefs,
        resultingEventId: inboundEmails.resultingEventId,
        // OPE-403 — the skip decision keys off what was STORED, not off which
        // fair was decided. Omitting this made the rescue endpoint skip exactly
        // the acked-but-unstored rows it exists to recover.
        photosStored: inboundEmails.photosStored,
      })
      .from(inboundEmails)
      .where(inArray(inboundEmails.id, emailIds));
    const byId = new Map(rows.map((r) => [r.id, r]));

    const results: Array<Record<string, unknown>> = [];
    let totalAttached = 0;
    let totalFailed = 0;
    for (const id of emailIds) {
      const row = byId.get(id);
      if (!row) {
        results.push({ id, error: "not-found" });
        continue;
      }
      const r = await resolveHeldPhotoEmail(env, db, row, eventId);
      totalAttached += r.attached;
      totalFailed += r.failed;
      results.push({ id, ...r });
    }
    return jsonResponse({ eventId, totalAttached, totalFailed, results });
  }

  // POST /api/admin/internal/snap-intake — OPE-1341. One photo from the phone
  // capture page (/admin/snap), forwarded by the main app after it checked the
  // ADMIN session. Multipart: `file`, `meta` (JSON SnapClientMeta), `actor`.
  // Becomes an inbound row on the existing photo-intake Workflow; idempotent on
  // the client's UUID, so a retried upload returns the same row.
  if (url.pathname === "/api/admin/internal/snap-intake" && request.method === "POST") {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return jsonResponse({ error: "expected multipart/form-data" }, 400);
    }
    const file = form.get("file");
    const actor = form.get("actor");
    if (!(file instanceof File) || typeof actor !== "string" || !actor.includes("@")) {
      return jsonResponse({ error: "file and actor are required" }, 400);
    }
    let meta: SnapClientMeta;
    try {
      meta = JSON.parse(String(form.get("meta") ?? "")) as SnapClientMeta;
    } catch {
      return jsonResponse({ error: "meta must be JSON" }, 400);
    }
    if (!meta || typeof meta.clientId !== "string") {
      return jsonResponse({ error: "meta.clientId is required" }, 400);
    }
    const result = await ingestSnap(env, getDb(env.DB), {
      bytes: new Uint8Array(await file.arrayBuffer()),
      contentType: file.type,
      fileName: file.name,
      meta,
      actor,
    });
    if (!result.ok) return jsonResponse({ error: result.error }, result.status);
    if (!result.deduped && !result.workflowStarted) {
      await logError(env.DB, {
        level: "warn",
        source: "mcp:snap-intake",
        message:
          "snap stored but the workflow did not start; the stale-inbound sweep will retry it",
        context: { rowId: result.rowId },
      });
    }
    return jsonResponse(result, result.deduped ? 200 : 201);
  }

  // POST /api/admin/internal/enqueue-email — proxy for Pages' enqueueEmail().
  if (url.pathname === "/api/admin/internal/enqueue-email" && request.method === "POST") {
    if (!env.EMAIL_JOBS) {
      // Should never happen in production — the MCP wrangler.toml has the
      // binding. Defensive return so a misconfigured env doesn't silently
      // drop messages.
      await logError(env.DB, {
        level: "warn",
        source: "mcp:internal-api",
        message: "EMAIL_JOBS binding missing on MCP Worker; cannot proxy enqueue",
      });
      return jsonResponse({ error: "email_jobs_binding_missing" }, 500);
    }

    let body: {
      to?: unknown;
      subject?: unknown;
      html?: unknown;
      text?: unknown;
      from?: unknown;
      source?: unknown;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }

    // Required fields: to, subject, html, text. `from` and `source` are
    // optional (source defaults to a hint string so the stub-fallback
    // sweep can still attribute Pages-originated calls).
    if (
      typeof body.to !== "string" ||
      typeof body.subject !== "string" ||
      typeof body.html !== "string" ||
      typeof body.text !== "string"
    ) {
      return jsonResponse(
        { error: "missing_required_fields", required: ["to", "subject", "html", "text"] },
        400
      );
    }
    const from = typeof body.from === "string" ? body.from : undefined;
    const source = typeof body.source === "string" ? body.source : "pages-proxy";

    try {
      // OPE-1719 — same 128 KB rule as the main app's direct path: an
      // oversized body is spilled to D1 and the message carries `bodyRef`.
      await sendEmailJob(env.EMAIL_JOBS, env.DB, {
        to: body.to,
        subject: body.subject,
        html: body.html,
        text: body.text,
        from,
        source,
      });
    } catch (e) {
      await logError(env.DB, {
        source: "mcp:internal-api",
        message: "EMAIL_JOBS.send threw in enqueue-email proxy",
        error: e,
        context: { to: body.to, subject: body.subject, source },
      });
      return jsonResponse({ error: "queue_send_failed" }, 502);
    }

    return jsonResponse({ ok: true });
  }

  // GW1.1 (2026-06-03). POST /api/admin/internal/enqueue-discrepancy —
  // proxy for Pages' enqueueIngestDiscrepancy(). Same shape as the
  // enqueue-email proxy above. Pages's [[queues.producers]] binding for
  // EVENT_DISCREPANCIES no-ops at runtime, so the main-app producer
  // falls through to this endpoint, and we send the message on its
  // behalf via the MCP Worker's working producer binding.
  if (url.pathname === "/api/admin/internal/enqueue-discrepancy" && request.method === "POST") {
    if (!env.EVENT_DISCREPANCIES) {
      await logError(env.DB, {
        level: "warn",
        source: "mcp:internal-api",
        message: "EVENT_DISCREPANCIES binding missing on MCP Worker; cannot proxy enqueue",
      });
      return jsonResponse({ error: "event_discrepancies_binding_missing" }, 500);
    }

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }

    // Required string fields: eventId, fieldClass, detectedBy, notes.
    // Numeric: confidence. The *_value, *_source_key, *_source_url
    // halves are nullable per the table schema, so we accept null/
    // undefined and let the consumer pass through. Validation here is
    // shape-defensive — a single bad-shape message shouldn't be DLQ'd
    // for content-validation reasons we could catch upstream.
    if (
      typeof body.eventId !== "string" ||
      typeof body.fieldClass !== "string" ||
      typeof body.detectedBy !== "string" ||
      typeof body.notes !== "string" ||
      typeof body.confidence !== "number"
    ) {
      return jsonResponse(
        {
          error: "missing_required_fields",
          required: ["eventId", "fieldClass", "detectedBy", "notes", "confidence"],
        },
        400
      );
    }

    try {
      await env.EVENT_DISCREPANCIES.send(body);
    } catch (e) {
      await logError(env.DB, {
        source: "mcp:internal-api",
        message: "EVENT_DISCREPANCIES.send threw in enqueue-discrepancy proxy",
        error: e,
        context: { eventId: body.eventId, fieldClass: body.fieldClass },
      });
      return jsonResponse({ error: "queue_send_failed" }, 502);
    }

    return jsonResponse({ ok: true });
  }

  // D (Dev backlog 2026-06-05). POST /api/admin/internal/correlate-problem-report
  // — invoked by the main-app web-form route
  // (src/app/api/report-problem/route.ts) right after its insert, so a
  // user reporting a broken page during an error_logs burst gets the
  // severity bumped to HIGH within ~10s of submit. Shares
  // correlateProblemReportCore with the operator-side MCP tool
  // `correlate_problem_report` so the severity logic has a single audit.
  if (
    url.pathname === "/api/admin/internal/correlate-problem-report" &&
    request.method === "POST"
  ) {
    let body: { id?: unknown; bumpSeverity?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    if (typeof body.id !== "string" || body.id.length === 0) {
      return jsonResponse({ error: "missing_id" }, 400);
    }
    const bumpSeverity = typeof body.bumpSeverity === "boolean" ? body.bumpSeverity : true;

    try {
      const result = await correlateProblemReportCore(getDb(env.DB), body.id, { bumpSeverity });
      if (!result) {
        return jsonResponse({ error: "not_found", id: body.id }, 404);
      }
      return jsonResponse({ ok: true, result });
    } catch (e) {
      await logError(env.DB, {
        source: "mcp:internal-api",
        message: "correlateProblemReportCore threw in correlate-problem-report endpoint",
        error: e,
        context: { id: body.id, bumpSeverity },
      });
      return jsonResponse({ error: "correlation_failed" }, 502);
    }
  }

  return null;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// Queue consumer
// ---------------------------------------------------------------------------
//
// Two queues land here:
//   - email-jobs    → drain & send via Resend (fan-out, max_batch_size=10)
//   - indexnow-pings → aggregate URLs across batch, single Bing submit
//
// Dispatch by `batch.queue` since a single Worker can subscribe to multiple
// queues and the handler needs to know which one fired. Implementations
// live in queue-consumers.ts to keep this file focused on routing.
import {
  handleEmailBatch,
  handleIndexNowBatch,
  handleDiscrepancyBatch,
} from "./queue-consumers.js";
import { handleEmailDeliveryBatch, type EmailSendingEvent } from "./email-delivery.js";
import { handleSyndicationBatch } from "./syndication/dispatch.js";
import type { SyndicationChangeMessage } from "@takemetothefair/utils";
import { handleEnrichmentBatch, type VendorEnrichmentMessage } from "./enrichment/dispatch.js";
import { runScheduledVendorEnrichment } from "./enrichment/select-candidates.js";
import {
  handlePromoterEnrichmentBatch,
  type PromoterEnrichmentMessage,
} from "./enrichment/promoter-dispatch.js";
import { runScheduledPromoterEnrichment } from "./enrichment/promoter-select.js";

type EmailJobMessage = Parameters<typeof handleEmailBatch>[0]["messages"][number]["body"];
type IndexNowMessage = Parameters<typeof handleIndexNowBatch>[0]["messages"][number]["body"];

// ---------------------------------------------------------------------------
// Main fetch handler
// ---------------------------------------------------------------------------
export default {
  async queue(batch: MessageBatch<unknown>, env: Env, _ctx: ExecutionContext): Promise<void> {
    if (batch.queue === "email-jobs") {
      await handleEmailBatch(batch as MessageBatch<EmailJobMessage>, env);
      return;
    }
    if (batch.queue === "indexnow-pings") {
      await handleIndexNowBatch(batch as MessageBatch<IndexNowMessage>, env);
      return;
    }
    if (batch.queue === "event-discrepancies") {
      // GW1.1 (2026-06-03) — ingest_addverify discrepancy capture queue.
      // Producer is Pages's check-duplicate route (proxied through
      // /api/admin/internal/enqueue-discrepancy above).
      await handleDiscrepancyBatch(
        // The handler types its own message shape; cast bridges the
        // generic MessageBatch<unknown>.
        batch as MessageBatch<
          Parameters<typeof handleDiscrepancyBatch>[0]["messages"][number]["body"]
        >,
        env
      );
      return;
    }
    if (batch.queue === "syndication-changes") {
      // SYN1 (2026-06-12) — drain syndication triggers, fan out HMAC-signed
      // webhooks to subscribers. The handler retries/acks per message.
      await handleSyndicationBatch(batch as MessageBatch<SyndicationChangeMessage>, env);
      return;
    }
    if (batch.queue === "vendor-enrichment") {
      // I1 (2026-06-13) — render each vendor's site via Browser Rendering,
      // extract fill-empty-only contact fields, stage proposals (dry-run) or
      // auto-merge un-flagged fills (Phase 2). Per-message ack/retry.
      await handleEnrichmentBatch(batch as MessageBatch<VendorEnrichmentMessage>, env);
      return;
    }
    if (batch.queue === "promoter-enrichment") {
      // OPE-36 — per-promoter pre-extraction: fetch site, stage fill-empty-only
      // candidates (dry-run) or auto-apply confident fills. Per-message ack/retry.
      await handlePromoterEnrichmentBatch(batch as MessageBatch<PromoterEnrichmentMessage>, env);
      return;
    }
    if (batch.queue === "email-delivery-events") {
      // OPE-177 — Cloudflare Email Sending lifecycle events (delivered /
      // deferred / bounced / failed / rejected / complained) for the
      // meetmeatthefair.com sending domain. The producer is an account-level
      // event subscription, not this codebase. Per-message ack/retry.
      await handleEmailDeliveryBatch(batch as MessageBatch<EmailSendingEvent>, env, getDb(env.DB));
      return;
    }
    // Unknown queue — log to D1 so it's queryable later (silent acking
    // of an unexpected queue would mask configuration drift).
    await logError(env.DB, {
      level: "warn",
      source: "mcp:queue",
      message: "received batch from unknown queue; acking without action",
      context: { queue: batch.queue, batchSize: batch.messages.length },
    });
    for (const m of batch.messages) m.ack();
  },

  // Inbound email — dispatched by Cloudflare Email Routing rules that
  // target this Worker. Routes are configured in the Email Routing
  // dashboard (or via API), NOT in wrangler.toml. Today only submit@ is
  // wired; the handler validates and routes internally.
  //
  // The handler itself has its own top-level try/catch that logs to
  // error_logs and forwards the raw message to admin Gmail. This outer
  // try/catch is a second line of defense — if the inner one throws
  // (which it shouldn't), we still capture something. Re-throwing
  // surfaces the failure in CF's own metrics.
  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      await handleInboundEmail(message, env, ctx);
    } catch (err) {
      await logError(env.DB, {
        source: "mcp:email-entrypoint",
        message: "handleInboundEmail re-threw to entrypoint (outer catch)",
        error: err,
        context: { from: message.from, to: message.to, rawSize: message.rawSize },
      }).catch(() => {});
      throw err;
    }
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Dispatch by cron expression. wrangler.toml lists each cron; the
    // ScheduledController carries which one fired in `controller.cron`.
    //   - "5 6 * * *"     → daily heavy work (recs, gsc, time-to-index); was 06:00 (OPE-1690)
    //   - "10 6 * * *"    → GW1.3 holdout-sampling (added 2026-06-03)
    //   - "25 6 * * *"    → analytics ingest + photo coverage (OPE-1607)
    //   - "35 7 * * *"    → CPI stale-red scan, alone (OPE-1690, 12-26 rework)
    //   - "*/10 * * * *"  → §6.3 KPI state-machine recompute (light)
    //   - "0 * * * *"     → hourly: drain pending_search_pings older than 1h
    console.warn(
      `[cron] firing for cron='${controller.cron}' at ${new Date(controller.scheduledTime).toISOString()}`
    );
    if (controller.cron === "10 6 * * *") {
      // GW1.3 holdout-sampling cron — daily ~1% random sample of
      // high-trust source events re-checked against the live source
      // page. 10 minutes after the 06:00 batch so the heavy recs +
      // workflow inits aren't contending for D1 + AI throughput when
      // this fires. See src/goodwill/holdout-sampling.ts for the
      // cap rationale and per-event budget. Pass env directly so the
      // helper can call submitFetch/submitExtract via env.MAIN_APP_URL
      // + env.INTERNAL_API_KEY.
      ctx.waitUntil(
        runScheduledHoldoutSampling(getDb(env.DB), {
          DB: env.DB,
          MAIN_APP_URL: env.MAIN_APP_URL,
          INTERNAL_API_KEY: internalKeyToSend(env, env.INTERNAL_API_KEY), // OPE-1758 send rule
        }).then(() => undefined)
      );
      return;
    }
    if (controller.cron === "*/10 * * * *") {
      // Two parallel sweeps share this cadence:
      //   - KPI recompute (the original tenant)
      //   - Inbound-email stale-row recovery (added 2026-05-19 after the
      //     da76901e workflow-error incident — rows can land in
      //     status='received' with workflow_instance_id=NULL if D1 was
      //     transient during mark-processing, and without this sweep the
      //     submitter never gets an auto-reply)
      // Issue #326 (2026-06-04) — page-error canary joins this cron
      // tenant. ~1 COUNT query + 1 small SELECT + (rarely) 1 UPSERT;
      // adds negligible load to the */10 fire. See page-error-canary.ts
      // for thresholds, debounce, and scope rationale.
      // OPE-1374 — settleCronTasks, not Promise.all: every task is awaited and
      // each rejection is logged by name (see cron-tasks.ts).
      ctx.waitUntil(
        settleCronTasks(env.DB, controller.cron, [
          ["kpi-recompute", () => runScheduledKpiRecompute(env)],
          ["inbound-email-stale-sweep", () => runScheduledInboundEmailStaleSweep(env)],
          ["page-error-canary", () => runScheduledPageErrorCanary(env)],
          // OPE-1608 — enrich, draft, alert and follow up on onboarding requests.
          ["promoter-onboarding", () => runScheduledPromoterOnboarding(env)],
          // OPE-1239 — main's HEAD must have a push CI run (else it never deployed).
          ["ci-trigger-watchdog", () => runScheduledCiTriggerWatchdog(env)],
          // OPE-1621 — re-read feeds a change ping marked due; reads nothing
          // unless FEED_POLLING_ENABLED = "true" (pings stay recorded).
          ["pinged-feed-pass", () => runScheduledPingedFeedPass(env)],
          // OPE-1664 — replay error_logs rows a D1 overload kept out of the table.
          ["error-log-buffer-replay", () => runScheduledErrorLogBufferReplay(env)],
        ]).then(() => undefined)
      );
      return;
    }
    if (controller.cron === "0 * * * *") {
      ctx.waitUntil(
        settleCronTasks(env.DB, controller.cron, [
          ["pending-pings-flush", () => runScheduledPendingPingsFlush(env)],
          // OPE-93 — hourly render-fault emitter run (error_logs → fault_signatures).
          ["fault-candidates-emit", () => runScheduledFaultCandidatesEmit(env)],
          // OPE-366 — E2 conditional push: email when a NEW membrane crossing
          // has sat destination-less past the age threshold. The standing
          // backlog stays in the Monday inventory. Failsoft (catches its own).
          ["unterminated-crossing-notice", () => runUnterminatedCrossingNotice(env, getDb(env.DB))],
          // OPE-1610 — a pending contact joins its promoter once that row exists.
          ["pending-contact-attach", () => runScheduledPendingContactAttach(env)],
          // OPE-1609 — a `replied` row must have a ledger row behind it.
          ["replied-ledger-check", () => runScheduledRepliedLedgerCheck(env)],
          // OPE-1617 — organizer feed polling; reads nothing unless FEED_POLLING_ENABLED = "true".
          ["organizer-feed-poll", () => runScheduledFeedPoll(env)],
          // OPE-1634 — this week's feed drop sample for the analyst; one row per
          // week (unique week_start), so 167 of 168 hourly fires are one SELECT.
          ["feed-drop-sample", () => ensureWeeklyDropSample(getDb(env.DB), new Date())],
          // OPE-1636 — monthly feed discovery: probe a slice of promoters with a
          // website and no feed for a usable one (their own domains only, polite,
          // 403 = stop). Closes the month's run when none is left.
          ["feed-discovery", () => runFeedDiscoverySlice(getDb(env.DB), new Date())],
          // OPE-1635 — the feed rule change log's "after" metrics, 7 days on.
          // Idempotent; nothing owed is one SELECT.
          [
            "feed-rule-change-followup",
            () => fillDueRuleChangeFollowups(getDb(env.DB), new Date()),
          ],
          // OPE-1637 — Battleship host silence (75 min). Mails once on silent, once on clear.
          ["host-silence-watch", () => runHostSilenceWatch(env)],
          // OPE-1655 — production behind main for > 2h (both Workers' live SHA vs
          // main's HEAD). Mails once on lagging, once on caught-up.
          ["deploy-lag-watch", () => runDeployLagWatch(env)],
          // OPE-1693 step 3 — dated PDF of the organizer page behind each new
          // official_website citation, into the private CITATION_EVIDENCE bucket.
          // Hourly so a capture lands close to the citation write; ≤3 a run and
          // ≤20 a day (cost note in citations/evidence-capture.ts).
          ["citation-evidence-capture", () => runCitationEvidenceCapture(env)],
        ]).then(() => undefined)
      );
      return;
    }
    if (controller.cron === "30 8 * * *") {
      // OPE-408 — nightly venue-geocode safety net.
      //
      // Creation-path geocoding (src/lib/venues/geocode-one.ts) is now wired
      // into the main-app venue writers, but two writers live in THIS worker
      // (create_venue, event-ingest inline resolve) and a future writer could
      // forget again — which is exactly how OPE-207's "every future new venue"
      // went unwired for months. A sweep keyed on the CONDITION (latitude IS
      // NULL) rather than on call sites covers every writer, including ones
      // that do not exist yet.
      //
      // 08:30 UTC: after the 08:00 promoter-enrichment sweep so the two do not
      // contend for the main app. OPE-408 (bounce 09-23): this comment used to
      // say it "pages via the OPE-214 cursor" while making ONE call with no
      // `after_id` — so it re-read the same 25 refused rows for 14 nights.
      // It now resumes from last night's cursor and walks up to
      // GEOCODE_SWEEP_MAX_PAGES pages (see geocode-sweep-pager.ts).
      ctx.waitUntil(
        (async () => {
          const start = await lastGeocodeSweepCursor(env.DB).catch(() => null);
          const outcome = await sweepGeocodePages(
            (afterId) =>
              runMainAppSweep(
                env,
                "venue geocode",
                "/api/admin/venues/geocode-venues",
                (r) => {
                  const results = Array.isArray(r.results) ? r.results : [];
                  const ok = results.filter(
                    (x) => (x as { status?: string }).status === "ok"
                  ).length;
                  return `after=${afterId ?? "start"} attempted=${results.length} written=${ok} next_cursor=${r.next_cursor ?? "none"}`;
                },
                afterId ? { missing_only: true, after_id: afterId } : { missing_only: true }
              ),
            start
          );
          console.log(`[cron] venue geocode sweep — ${JSON.stringify(outcome)}`);
        })()
      );
      // OPE-237 — the vendor-registration corroboration pass. It shipped
      // 2026-08-20 as admin-triggered only and nobody triggered it: on
      // 2026-09-14, 22 evidence rows had a declared website and none had ever
      // been checked. Fetches only rows never attempted (≈1 new a day), each
      // through the SSRF guard; writes the realness row, never the public
      // profile. Behind the same main-app slot gate as the geocode sweep.
      ctx.waitUntil(
        runMainAppSweep(
          env,
          "claim corroboration",
          "/api/admin/claims/corroborate",
          (r) => `eligible=${r.eligible ?? "?"} corroborated=${r.corroborated ?? "?"}`,
          { limit: 20 }
        )
      );
      // OPE-489 — this `return` was MISSING. Every other cron branch has one;
      // without it, 08:30 ran the venue geocode and then FELL THROUGH into the
      // default daily batch, so the entire ~20-task daily fan-out executed a
      // SECOND time every day. That is why error_logs carries two identical
      // failure bursts per day, 06:01 and 08:31 — and it defeated this branch's
      // own stated intent ("after the 08:00 sweep so the two do not contend").
      return;
    }

    if (controller.cron === "55 6 * * *") {
      // OPE-1690 — the recommendations scan, on its own. As task 1 of the 06:05
      // batch it issued ~27k single-row refresh UPDATEs (~54k rows written) on
      // alternate mornings, in the 06:05–06:06 minutes — the same minute as the
      // 06:06:30 D1 overloads. D1 query analytics, 11-25 → 12-09: overloads on
      // 5 of 8 heavy-scan mornings vs 1 of 8 light ones. 06:55 is clear of the
      // 06:45 sweep (~35 s), the */10 fires (06:50, 07:00) and the 07:00 sweep.
      ctx.waitUntil(
        createWorkflowOrLog(env, "recommendations-scan", () =>
          env.RECOMMENDATIONS_SCAN.create({
            retention: { successRetention: "7 days", errorRetention: "7 days" },
          })
        ).then(() => undefined)
      );
      return;
    }

    if (controller.cron === "35 7 * * *") {
      // OPE-1690 (12-26 rework) — the CPI stale-red scan, on its own. In the
      // 06:05 batch it was the first source to fail in every 06:06Z D1 overload
      // from 12-15 to 12-25 (its uncited-dates / attestation / duplicate-flag
      // reads and its weekly_inventory_state + signal writes), always in the
      // same second as the event-date-drift sweep's url_health_checks insert.
      // 07:35 is clear of the */10 fires (07:30, 07:40), the 07:00 vendor and
      // 08:00 promoter sweeps, and runs before the 08:00 cpi-scan-watchdog.
      // Monday's weekly inventory (06:05 batch) now reads the previous
      // morning's stale_red_current; it read a racy same-morning value before.
      ctx.waitUntil(
        settleCronTasks(env.DB, controller.cron, [
          ["cpi-stale-red-canary", () => runScheduledCpiStaleRedCanary(env)],
        ]).then(() => undefined)
      );
      return;
    }

    if (controller.cron === "45 6 * * *") {
      // OPE-1690 — the full duplicate sweep, on its own. In the 06:00 batch its
      // multi-row pair inserts failed on D1 overload on 11-16, 11-18 and 11-19,
      // alongside ~30 siblings. It retries an overloaded type with backoff.
      ctx.waitUntil(
        settleCronTasks(env.DB, controller.cron, [
          ["full-duplicate-sweep", () => runScheduledFullDuplicateSweep(env)],
        ]).then(() => undefined)
      );
      return;
    }

    if (controller.cron === "25 6 * * *") {
      // OPE-1607 — analytics ingest and photo coverage, off the 06:00 batch.
      //
      // As siblings in that batch they lost a race for D1: on 2026-11-06, -09
      // and -10 they failed with "D1 DB is overloaded" at 06:00:27–30, while
      // ~30 sibling tasks were starting. All five heartbeat probes went red
      // together. 06:25 is clear of the 06:00 batch, the 06:10 holdout sample,
      // and the */10 and hourly fires.
      //
      // Sequenced so the two heaviest jobs (~2 min each) do not contend with
      // each other, and so the scan reads the GSC demand this sync just wrote.
      // sequenceCronTasks runs each stage even when the previous one failed.
      //
      // OPE-225 — coverage scan, THEN the rot sweep: the sweep reads rows the
      // scan writes (run as siblings on day one, it checked nothing). OPE-227 —
      // hero proposals read the scan's fresh demand ranking, so they follow it.
      // The scan is guarded by the `image-coverage-scan` heartbeat probe.
      ctx.waitUntil(
        sequenceCronTasks(env.DB, controller.cron, [
          // A12 — durable GSC+GA4 search-performance time-series. Incremental
          // daily upsert; the helper also runs the OPE-456 milestone derive,
          // which reads the dailies this sync writes. Failsoft via
          // runMainAppSweep (a sync failure logs, never crashes the run).
          ["gsc-metrics-sync", () => runScheduledGscMetricsSync(env)],
          ["photo-coverage-scan", () => runScheduledPhotoCoverageScan(env)],
          ["image-url-health-sweep", () => runScheduledImageUrlHealthSweep(env)],
          ["hero-proposals", () => runScheduledHeroProposals(env)],
        ]).then(() => undefined)
      );
      return;
    }

    if (controller.cron === "0 7 * * *") {
      // I1 (2026-06-13) — nightly vendor-enrichment sweep. Selects ≤100
      // population-1 vendors and enqueues one job each; the queue consumer does
      // the Browser-Rendering fetch + extract + stage. dry-run by default.
      const jobRunId = `cron-${new Date(controller.scheduledTime).toISOString().slice(0, 10)}-${crypto
        .randomUUID()
        .slice(0, 8)}`;
      ctx.waitUntil(runScheduledVendorEnrichment(env, jobRunId, controller.scheduledTime));
      return;
    }
    // OPE-191 §4 — Monday vendor digest. The main app owns the compose+send
    // (selection query, template, recipient rules, issue persistence all live
    // there); duplicating any of it here is how two senders drift until one
    // stops honouring the suppression list.
    // OPE-711 — the "0 11 * * 1" vendor-digest trigger was REMOVED on
    // 2026-09-01 under the OPE-710(a) ruling; composition moved to the curated
    // Monday desktop task. The dispatch branch is deleted with it, because a
    // branch keyed on a cron that is no longer registered reads as a live
    // schedule to the next person auditing this handler.
    //
    // The endpoint (/api/admin/newsletter/vendor-digest) and the
    // send_newsletter_broadcast path are UNTOUCHED and still serve the manual
    // Monday send. Only the unattended trigger is gone.
    //
    // ⚠️ It never fired on Monday anyway: Cloudflare's weekday field is 1-7
    // with 1 = SUNDAY. See mcp-server/wrangler.toml for the citation and the
    // three Sunday sends that prove it.

    if (controller.cron === "0 8 * * *") {
      // OPE-36 — nightly promoter-enrichment sweep (staggered 1h after vendors).
      // Selects ≤50 NEEDS_ENRICHMENT promoters, enqueues one job each; the queue
      // consumer does the fetch + extract + stage. OPE-1712: auto-applies under
      // PROMOTER_ENRICHMENT_DRY_RUN="false" (the live enrich_promoter gates).
      const jobRunId = `promoter-cron-${new Date(controller.scheduledTime)
        .toISOString()
        .slice(0, 10)}-${crypto.randomUUID().slice(0, 8)}`;
      // OPE-259 — dead-man's switch for the 06:00 CPI scan, which skipped
      // 2026-07-19 with nothing noticing. Deliberately on the 08:00 trigger and
      // reading D1 directly: a probe watching the scan would be evaluated BY
      // the scan, so it could only ever report green. See cpi-scan-watchdog.ts.
      ctx.waitUntil(runScheduledCpiScanWatchdog(env).then(() => undefined));
      // OPE-348 (URGENT) — agent-layer dead-man switch. Same reasoning as the
      // CPI watchdog above, one level up: during the 2026-08-05→09 quota outage
      // EVERY scheduled agent session died and nothing noticed, because every
      // check we had ran on the same Anthropic account. This one runs on
      // Cloudflare compute and the Cloudflare email queue, so it survives the
      // failure it exists to detect.
      ctx.waitUntil(runAgentSilenceWatchdog(env));
      ctx.waitUntil(runScheduledPromoterEnrichment(env, jobRunId, controller.scheduledTime));
      return;
    }
    // Default daily branch (covers "5 6 * * *" and any future daily crons).
    // One sweep here is a Workflow (event-date-drift; recommendations-scan
    // moved to its own 06:55 trigger, OPE-1690) — fired via .create() and the workflow
    // runs durably in the background, surviving Worker restarts and
    // recovering per-chunk failures via step.do retry. The remaining
    // three are single-call sweeps via runMainAppSweep (low score in
    // docs/cloudflare-workflows-audit.md, left as-is).
    //
    // OPE-1374 — settleCronTasks, not Promise.all. Promise.all settled on the
    // first rejection, so waitUntil's promise resolved while ~28 siblings were
    // still in flight and the rejection was logged nowhere. Now every task is
    // awaited and each rejection lands in error_logs as `mcp:schedule:<name>`.
    //
    // OPE-1690 — and STAGGERED: each task starts DAILY_BATCH_SPACING_MS after
    // the one before, so ~30 jobs no longer open D1 queries in one second.
    ctx.waitUntil(
      staggerCronTasks(
        env.DB,
        controller.cron,
        [
          // OPE-1690 — recommendations-scan moved OUT of this batch to its own
          // 06:55 trigger (below the 06:45 branch). Do not add it back here.
          ["gsc-sweep", () => runScheduledGscSweep(env)],
          ["bing-inspection-sweep", () => runScheduledBingInspectionSweep(env)],
          ["site-health-refresh", () => runScheduledSiteHealthRefresh(env)],
          ["time-to-index-sweep", () => runScheduledTimeToIndexSweep(env)],
          ["ga4-liveness-check", () => runScheduledGa4LivenessCheck(env)],
          ["bing-liveness-check", () => runScheduledBingLivenessCheck(env)],
          // OPE-1607 — gsc-metrics-sync and the photo-coverage sequence moved to
          // the "25 6 * * *" branch above. Do not add them back to this batch.
          [
            "event-date-drift",
            () =>
              createWorkflowOrLog(env, "event-date-drift", () =>
                env.EVENT_DATE_DRIFT.create({
                  retention: { successRetention: "7 days", errorRetention: "7 days" },
                })
              ),
          ],
          // A3 / PR-6 (2026-06-01 EVE) — daily Slack canary for dedup sweep
          // cluster count growth. Polls /api/admin/duplicates/sweep, snapshots
          // dedup_sweep_snapshots, alerts on RED (+1 day-over-day, always) or
          // YELLOW (>10% vs 7-day avg, 72h-debounced).
          //
          // B — DQ1 (2026-06-06) — venue + promoter parity. Runs the same
          // canary three times (events / venues / promoters), each writing
          // its own (snapshot_date, surface) row to dedup_sweep_snapshots
          // and producing its own RED/YELLOW dispatch with surface name in
          // the subject. Sequential within one Worker invocation — cheaper
          // than three separate cron registrations and the three sweeps
          // share the same internal-key auth round-trip cost.
          ["dedup-sweep-canary:events", () => runScheduledDedupSweepCanary(env, "events")],
          ["dedup-sweep-canary:venues", () => runScheduledDedupSweepCanary(env, "venues")],
          ["dedup-sweep-canary:promoters", () => runScheduledDedupSweepCanary(env, "promoters")],
          // OPE-1201 — daily near-duplicate CANDIDATE pass over existing events.
          // OPE-627's check only runs at insert, so rows that predate it (its own
          // PTTF / Scarborough fixtures) were never evaluated. Report-only: writes
          // possible_duplicate_of where NULL; the OPE-1117 queue is the reader.
          ["near-duplicate-sweep", () => runScheduledNearDuplicateSweep(env)],
          // OPE-1597's full-duplicate-sweep moved to its own "45 6 * * *" branch
          // (OPE-1690). Do not add it back to this batch.
          // OPE-1205 — a synced row whose source went quiet (> N days, tunable)
          // stops claiming confirmed dates unless a qualifying citation backs it.
          ["sync-stale-sweep", () => runScheduledSyncStaleSweep(env)],
          // OPE-2024 — any not-yet-over public row still claiming confirmed dates
          // with no date citation at all. Dry run until tunable
          // `uncited_confirmed_sweep_live` = 1 (John's go).
          ["uncited-confirmed-sweep", () => runScheduledUncitedConfirmedSweep(env)],
          // OPE-75's daily CPI stale-red canary moved to its own "35 7 * * *"
          // branch (OPE-1690, 12-26 rework). Do not add it back to this batch.
          // OPE-510 §3 (2026-08-28) — newsletter list-balance canary.
          //
          // Compares confirmed-and-active subscribers against members of any
          // active list; the gap IS the set of people who completed double
          // opt-in and receive nothing. The query already existed but its only
          // caller was the on-demand data-health report, so nothing ran it and
          // nothing alerted: four real signups sat unmailed for five to seven
          // days and were found by hand, chasing a preview_only recipient count.
          //
          // Nags once per DAY for as long as orphans exist — deliberately NOT
          // the sibling notices' "quiet unless the count changed" debounce. This
          // is an invariant violation, not a backlog, and a steady count of 4 is
          // four people still receiving nothing. Failsoft; never throws.
          ["newsletter-list-balance-canary", () => runScheduledNewsletterListBalanceCanary(env)],
          // OPE-951 (2026-09-13) — burst-cap self-test. The Workers Rate Limiting
          // binding it replaced was inert in production for its whole life while
          // every mocked test passed. This drives the REAL cap to a refusal once a
          // day and stamps a heartbeat only on a pass. Failsoft; never throws.
          ["burst-cap-self-test", () => runScheduledBurstCapSelfTest(env)],
          // OPE-599 (2026-08-28) — operator work queues with something waiting.
          //
          // A vendor's claim on his own listing sat PENDING for 36 DAYS in a
          // table that held two rows in its entire history, and was found only
          // because an unrelated sweep happened to read it. `list_claims` works
          // fine; it is passive, and an admin has to think to call it.
          //
          // Silent when both queues are clear — an alert that fires daily
          // regardless becomes wallpaper, which is how the sibling canaries on
          // this rail stay useful.
          //
          // OPE-1586 (2026-11-16) — TENTATIVE → SCHEDULED auto-promotion runs
          // FIRST, sequenced rather than parallel, so the digest it feeds lists
          // only what the rule could not confirm and carries its summary line.
          // Promotes only when a fresh read of the cited organizer page agrees
          // (John's option 2). Kill switch: TENTATIVE_AUTOPROMOTE_ENABLED="false".
          [
            "tentative-autopromote+elapsed-pending-expiry+classifier-rollup+operator-queue-notice",
            () =>
              sequenceCronTasks(env.DB, controller.cron, [
                [
                  "tentative-autopromote",
                  async () => {
                    if (env.TENTATIVE_AUTOPROMOTE_ENABLED === "false") {
                      console.log("[cron] tentative-autopromote — disabled by flag");
                      return;
                    }
                    await runTentativeAutopromote(getDb(env.DB), { env });
                  },
                ],
                // OPE-1596 (2026-11-16, John's option 1) — PENDING rows more than
                // 3 days past their end date → REJECTED `elapsed_unreviewed`.
                // Also before the digest, which carries its one summary line.
                // Kill switch: ELAPSED_PENDING_EXPIRY_ENABLED="false".
                [
                  "elapsed-pending-expiry",
                  async () => {
                    if (env.ELAPSED_PENDING_EXPIRY_ENABLED === "false") {
                      console.log("[cron] elapsed-pending-expiry — disabled by flag");
                      return;
                    }
                    await runElapsedPendingExpiry(getDb(env.DB));
                  },
                ],
                // OPE-1615 item 6 — the classifier's daily error/retry figures,
                // before the digest that reports them. Read-only over mail.
                [
                  "classifier-rollup",
                  async () => {
                    await runClassifierRollup(getDb(env.DB));
                  },
                ],
                ["operator-queue-notice", () => runScheduledOperatorQueueNotice(env)],
              ]),
          ],
          // GW1b (analyst, 2026-06-02) — Goodwill Engine Phase 1 capture
          // hooks. Both consume the foundations from GW1a (drizzle/0101)
          // and emit event_discrepancies rows for GW1c/d/e to score and
          // rank. Cosmetic-failsoft per
          // [[feedback_workflow_cosmetic_steps_failsoft]] — each helper
          // catches its own errors and returns a result struct so a
          // single bad row doesn't pull down the sibling crons. Pass the
          // wrapped Db directly per [[feedback_drizzle_d1_unit_test_inject_db]].
          ["stale-page-radar", () => runScheduledStalePageRadar(getDb(env.DB))],
          ["self-consistency", () => runScheduledSelfConsistencyCron(getDb(env.DB))],
          // OPE-245 (2026-07-17) — GW1d outreach-queue rank safety net. The
          // ranker shipped in PR #317 but nothing on the capture path ever
          // called it, so all 6,121 open discrepancies were NULL-scored from
          // ship (a FAM-silent-no-op instance). captureDiscrepancy now scores at
          // write time; this bounded onlyMissing pass catches anything that
          // slips through so the all-NULL queue can't silently return. NOT a full
          // view-count refresh (GW1d defers that) — processes ≈0 rows/night once
          // write-time scoring holds. Cosmetic-failsoft like its siblings.
          ["queue-rerank", () => runScheduledQueueRerank(getDb(env.DB))],
          // GW1e (2026-06-02) — daily goodwill-health canary mirrors the
          // dedup-sweep-canary pattern from PR #306. Writes the snapshot,
          // dispatches RED on +1 open growth day-over-day, YELLOW on
          // >10% weighted-priority growth (72h-debounced).
          [
            "goodwill-health-canary",
            () =>
              runScheduledGoodwillHealthCanary(getDb(env.DB), {
                slackWebhookUrl: env.SLACK_WEBHOOK_URL_TECHNICAL ?? null,
                alertEmail: env.ALERT_EMAIL_TECHNICAL ?? null,
                emailQueue: env.EMAIL_JOBS ?? null,
              }),
          ],
          // D — DQ3 safety-net (2026-06-06) — daily recompute of
          // completeness_score for rows touched in the last 24h. Catches
          // cache rot from ad-hoc D1 bulk-enrichment writes that bypass
          // recompute*Completeness. Cosmetic-failsoft: any per-row error
          // is swallowed inside the helper; the cron always resolves.
          ["completeness-recompute", () => runScheduledCompletenessRecompute(getDb(env.DB))],
          // A5 (2026-06-08, REL3 sibling) — standing-failure detector.
          // Catches "same error_logs.source recurring across ≥3 distinct
          // days in 7-day window" — the persistence signal the page-error
          // canary's 10-min rate window misses. REL3 itself ran silently
          // for 3 weeks because of this exact gap. See
          // mcp-server/src/standing-failure-canary.ts. Cosmetic-failsoft
          // by construction (the helper catches its own errors and only
          // logs).
          ["standing-failure-canary", () => runScheduledStandingFailureCanary(env)],
          // K27 (2026-06-15) — daily OCCURRED auto-transition + recurring-event
          // rollover. Pass 1 flips past-end APPROVED events SCHEDULED→OCCURRED
          // (the transition that had no cron before K27) and rolls FREQ=YEARLY
          // events into next year's TENTATIVE edition; Pass 2 backfills rolls for
          // already-OCCURRED recurring events. Cosmetic-failsoft by construction
          // (each row + each pass catches its own errors and logs to error_logs).
          // OPE-308 — the roster research-queue NOTICE no longer rides here.
          // It, and the promoter-enrichment notice below, folded into the weekly
          // Monday inventory (weekly-inventory-notice.ts): inventories answer
          // "how big is the backlog", which has a weekly rhythm, and daily sends
          // are how a channel stops being read. The sweep itself is unchanged.
          ["occurred-transition-sweep", () => runOccurredTransitionSweep(getDb(env.DB))],
          // OPE-971 — request_samples retention on a schedule (was a 1% dice roll
          // on the middleware's write path). Stamps watchdog:request-sample-retention.
          ["request-sample-retention", () => runRequestSampleRetention(getDb(env.DB))],
          // OPE-993 — error_logs + indexnow_submissions 30-day retention (were 1%
          // dice rolls on their write paths). Each is its own task, so a throw —
          // sync or async — cannot skip a sibling (and is now logged to
          // error_logs by name, OPE-1374). Each stamps
          // watchdog:<table>-retention ONLY on a successful run.
          ["error-log-retention", () => runErrorLogRetention(getDb(env.DB))],
          ["indexnow-submission-retention", () => runIndexNowSubmissionRetention(getDb(env.DB))],
          // OPE-17 (2026-06-29) — inbound-email exception rails. Reconciles
          // exception statuses (already-handled → salvaged; spam/unsubscribe →
          // reversible rejected) then notifies the operator when the human-triage
          // salvage queue is non-empty AND changed (≤1/day). Independent of the
          // occurred-sweep, so it runs as its own failsoft sibling here. See
          // mcp-server/src/inbound-exception-notice.ts.
          ["inbound-exception-notice", () => runInboundExceptionNotice(env)],
          // OPE-308 — ONE Monday inventory replacing the daily queue notices
          // (roster research + promoter enrichment + goodwill open count), with a
          // week-over-week delta. Self-gates to Monday, so it is safe to call on
          // the daily cron. Alarms are untouched and still push on condition.
          // OPE-1164 — the weekly vendor-category watch runs FIRST (Monday-gated,
          // once per Monday) so the inventory email can report its new values.
          // OPE-1374 — sequenced, NOT chained: a `.then` chain meant a rejection
          // in the watch silently skipped Monday's inventory notice.
          [
            "vendor-category-watch+weekly-inventory",
            () =>
              sequenceCronTasks(env.DB, controller.cron, [
                [
                  "vendor-category-watch",
                  () =>
                    runScheduledVendorCategoryWatch(getDb(env.DB), (message, error) =>
                      logError(env.DB, {
                        source: "mcp:schedule:vendor-category-watch",
                        message,
                        error,
                      })
                    ),
                ],
                ["weekly-inventory-notice", () => runWeeklyInventoryNotice(env)],
              ]),
          ],
          // A3.2 / K43 (2026-06-25) — nightly blog-link integrity audit. Sweeps
          // every PUBLISHED post and reports internal /events,/vendors,/venues,
          // /blog links that no longer resolve (drift a slug rename/merge left
          // behind). Writes an error_logs warn on any drift so the standing-
          // failure / page-error canaries alert. Failsoft via runMainAppSweep.
          [
            "blog-link-audit",
            () =>
              runMainAppSweep(
                env,
                "blog-link-audit",
                "/api/admin/content-links/audit",
                (r) => `affected=${r.posts_affected ?? "?"} unresolved=${r.unresolved_total ?? "?"}`
              ),
          ],
        ],
        DAILY_BATCH_SPACING_MS
      ).then(() => undefined)
    );
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const authHeader = request.headers.get("Authorization");

    // Log all requests for debugging
    console.log(`[MCP] ${request.method} ${url.pathname} auth=${authHeader ? "yes" : "no"}`);

    // Root URL health check — Claude.ai probes this before starting OAuth
    if (url.pathname === "/" && request.method === "GET") {
      return new Response(JSON.stringify({ name: "MeetMeAtTheFair", version: "1.0.0" }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // Public build-fingerprint endpoint — no auth, no MCP protocol. Any client
    // can curl this and compare gitSha to `git log` on the repo to verify they
    // are talking to the latest deployed bundle.
    if (url.pathname === "/version" && request.method === "GET") {
      return new Response(
        JSON.stringify({
          name: "MeetMeAtTheFair",
          serverVersion: "1.0.0",
          gitSha: env.GIT_SHA || "unknown",
          buildTime: env.BUILD_TIME || "unknown",
        }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    // OPE-1621 — WebSub callback for organizer-feed hubs. Public by design: the
    // GET only confirms a subscription we have pending, and a POST only marks a
    // feed due after its HMAC signature checks out (the body is never parsed).
    if (url.pathname.startsWith(WEBSUB_CALLBACK_PATH)) {
      return handleWebSubCallback(request, getDb(env.DB));
    }

    // OPE-1637 — host heartbeat from Battleship's cron wrapper. Its own narrow
    // token (HOST_HEARTBEAT_TOKEN), never INTERNAL_API_KEY or an mmatf_ token:
    // the only write it allows is the host row the hourly silence watch reads.
    if (url.pathname === "/host-heartbeat") {
      return handleHostHeartbeat(request, env);
    }

    // Legacy mmatf_ tokens bypass OAuth and use the stateless handler
    if (url.pathname === "/mcp" && authHeader?.includes("mmatf_")) {
      return handleLegacyMcpRequest(request, env, ctx);
    }

    // Internal endpoints — Pages (which can't bind workflows directly per
    // wrangler.toml comment) calls these to start / poll Workflow instances.
    // Auth via X-Internal-Key, matching the existing internal-call pattern
    // used by the cron sweeps + email handler.
    if (url.pathname.startsWith("/api/admin/workflows/")) {
      const response = await handleWorkflowEndpoints(request, env, url);
      if (response) return response;
    }

    if (url.pathname.startsWith("/api/admin/inbound-emails/")) {
      const response = await handleInboundEmailsApi(request, env, url);
      if (response) return response;
    }

    if (url.pathname.startsWith("/api/admin/internal/")) {
      const response = await handleInternalApi(request, env, url);
      if (response) return response;
    }

    // OPE-1391 — dynamic client registration is unauthenticated and writes to
    // OAUTH_KV; cap it per IP before the provider sees the request.
    const registrationRefused = await guardClientRegistration(request, env);
    if (registrationRefused) return registrationRefused;

    // Everything else goes through the OAuth provider
    try {
      const response = await oauthProvider.fetch(request, env, ctx);
      console.log(`[MCP] ${url.pathname} → ${response.status}`);
      return response;
    } catch (err) {
      // OPE-909 — this path is reachable unauthenticated; the thrown message is
      // logged under the request id and never returned.
      return opaqueErrorResponse(env.DB, request, {
        source: "mcp:oauth-provider",
        message: `OAuthProvider threw on ${request.method} ${url.pathname}`,
        err,
        code: "internal_error",
        status: 500,
      });
    }
  },
} satisfies ExportedHandler<Env>;
