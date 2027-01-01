/**
 * OPE-975 — scripts/check-heartbeat-probes.ts, driven to failure on real files.
 *
 * The check is only worth anything if it goes red for the thing it claims to
 * catch. Each refusal below is paired with the clean run on the real tree, and
 * the seed-row case deletes a REAL seed from a copy of drizzle/ rather than
 * feeding the checker a list written to fail.
 */
import { describe, expect, it } from "vitest";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkIntegrity,
  discoverPaths,
  registryNames,
  runCheck,
  seededNames,
} from "../../../scripts/check-heartbeat-probes";
import { parseWranglerConfig, readWranglerConfig } from "../../../scripts/lib/wrangler-config";
import { HEARTBEAT_PROBES } from "@/lib/heartbeat";
import { GRANDFATHERED_UNREVIEWED, HEARTBEAT_INVENTORY } from "@/lib/heartbeat-inventory";

const ROOT = join(__dirname, "../../..");
const base = () => ({
  registry: ["a", "b"],
  seeded: ["a", "b"],
  paths: ["queue:x", "cron:runY"],
  inventory: { "queue:x": { probes: ["a"] }, "cron:runY": { probes: ["b"] } } as Record<
    string,
    Parameters<typeof checkIntegrity>[0]["inventory"][string]
  >,
  grandfathered: new Set<string>(),
});

describe("OPE-975 — the real tree", () => {
  it("LANDMARK: passes, and says what it examined", () => {
    const r = runCheck(ROOT);
    expect(r.errors).toEqual([]);
    expect(r.summary).toMatch(
      /\d+ registered, \d+ seeded\. execution paths: \d+ examined, \d+ probed/
    );
  });

  it("parses the registry exactly as the code sees it", () => {
    const parsed = registryNames(readFileSync(join(ROOT, "src/lib/heartbeat.ts"), "utf8"));
    expect(parsed).toEqual(HEARTBEAT_PROBES.map((p) => p.name));
  });

  it("discovers the declared paths: 7 queue consumers, 4 Workflows, and the scheduled jobs", () => {
    const paths = discoverPaths(
      readWranglerConfig("mcp", ROOT),
      readFileSync(join(ROOT, "mcp-server/src/index.ts"), "utf8")
    );
    expect(paths.filter((p) => p.startsWith("queue:"))).toHaveLength(7);
    expect(paths.filter((p) => p.startsWith("workflow:"))).toHaveLength(4);
    expect(paths).toContain("cron:runScheduledBurstCapSelfTest");
    expect(paths).toContain("cron:main-app:/api/admin/venues/geocode-venues");
    expect(Object.keys(HEARTBEAT_INVENTORY).sort()).toEqual(paths);
  });

  it("OPE-1292: a comment or an array value inside a queue/workflow block hides no path", () => {
    // The regexes this replaced needed `queue = ` on the line right after
    // `[[queues.consumers]]`, and stopped a workflow scan at any `[`. Both
    // reformattings below are legal TOML that the old discovery silently lost.
    const text = readFileSync(join(ROOT, "mcp-server/wrangler.toml"), "utf8")
      .replace(/\[\[queues\.consumers\]\]\n/g, "[[queues.consumers]]\n# a reviewer's note\n")
      .replace(/\[\[workflows\]\]\n/g, '[[workflows]]\ntags = ["x"]\n');
    expect(text).toContain("# a reviewer's note"); // the mutation landed
    expect(text).toContain('tags = ["x"]');
    const index = readFileSync(join(ROOT, "mcp-server/src/index.ts"), "utf8");
    expect(discoverPaths(parseWranglerConfig(text), index)).toEqual(
      discoverPaths(readWranglerConfig("mcp", ROOT), index)
    );
  });

  it("the grandfathered set only ever shrinks: every member is still an unreviewed entry", () => {
    for (const p of GRANDFATHERED_UNREVIEWED) {
      expect(HEARTBEAT_INVENTORY[p], p).toEqual({ unreviewed: "grandfathered-2026-09-13" });
    }
  });
});

describe("OPE-975 — driven to failure", () => {
  it("ACCEPTANCE: removing a REAL seed row (burst-cap-selftest, drizzle/0282) turns it red", () => {
    const dir = mkdtempSync(join(tmpdir(), "ope975-"));
    cpSync(join(ROOT, "drizzle"), dir, { recursive: true });
    const f = join(dir, "0282_ope951_burst_cap_selftest_probe.sql");
    const before = readFileSync(f, "utf8");
    const after = before.replace(/INSERT INTO heartbeat_probes[\s\S]*?;/, "SELECT 1;");
    expect(after).not.toBe(before); // the mutation landed
    writeFileSync(f, after);

    const seeded = seededNames(dir).names;
    expect(seeded).not.toContain("burst-cap-selftest");
    const registry = registryNames(readFileSync(join(ROOT, "src/lib/heartbeat.ts"), "utf8"));
    const r = checkIntegrity({ ...base(), registry, seeded, paths: [], inventory: {} });
    expect(r.errors).toEqual([expect.stringContaining('probe "burst-cap-selftest"')]);
  });

  it("catches an orphan seed — the rename-leaves-the-old-row case", () => {
    const r = checkIntegrity({ ...base(), seeded: ["a", "b", "old-name"] });
    expect(r.errors).toEqual([expect.stringContaining('seed row "old-name"')]);
  });

  it("ACCEPTANCE: a new path with no probe and no waiver fails, naming the path and BOTH remedies", () => {
    const r = checkIntegrity({ ...base(), paths: ["queue:x", "cron:runY", "cron:runNewWriter"] });
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain("cron:runNewWriter");
    expect(r.errors[0]).toContain("probes");
    expect(r.errors[0]).toContain("waiver");
  });

  it("a new path cannot defer the decision by marking itself unreviewed", () => {
    const b = base();
    b.paths.push("cron:runZ");
    b.inventory["cron:runZ"] = { unreviewed: "grandfathered-2026-09-13" };
    expect(checkIntegrity(b).errors).toEqual([
      expect.stringContaining('"cron:runZ" is marked unreviewed'),
    ]);
  });

  it("an entry naming a probe that does not exist fails — a probe-shaped name is not coverage", () => {
    const b = base();
    b.inventory["queue:x"] = { probes: ["a", "typo-probe"] };
    expect(checkIntegrity(b).errors).toEqual([expect.stringContaining('"typo-probe"')]);
  });

  it("a stale inventory entry for a removed path fails", () => {
    const b = base();
    b.inventory["queue:gone"] = { probes: ["a"] };
    expect(checkIntegrity(b).errors).toEqual([
      expect.stringContaining('"queue:gone" matches no current'),
    ]);
  });

  it("a waiver needs a reason and an owner", () => {
    const b = base();
    b.inventory["queue:x"] = { waiver: { reason: " ", decided: "2026-09-13", ope: "OPE-1" } };
    expect(checkIntegrity(b).errors).toEqual([expect.stringContaining("waiver with no reason")]);
  });
});

describe("OPE-975 — every probe's window is pinned", () => {
  // Changing a window is a decision about when silence becomes an alarm (the
  // OPE-830 72h-by-analogy error). It must show up as a deliberate edit here,
  // not ride along unnoticed in a larger diff.
  it("expectedWindowHours per probe", () => {
    expect(
      Object.fromEntries(HEARTBEAT_PROBES.map((p) => [p.name, p.expectedWindowHours]))
    ).toEqual({
      // OPE-1089 — 240h, measured against n=209 successful classifications:
      // largest gap between consecutive successes 167.6h all-time, 142.3h in
      // the last 90 days, mean 14.1h. Sized off the MAX rather than the mean
      // because inbound volume is lumpy and a quiet week is normal.
      "classifier-execution": 240,
      // OPE-1615 — demand-conditional on classifier errors: ~1 retried email
      // per 6 days (10% of ~1.7/day), so 30 days keeps a quiet-spell false
      // alarm near 0.7%. Re-size from real classify-retry/attempt rows.
      "classifier-retry": 720,
      // OPE-1496 — PLACEHOLDER, dormant until the first digest links through
      // /go/; its arming ticket measures the redirect-row inter-arrival then.
      // Two weekly sends, because scanners prefetch every link on each send.
      "go-click-redirect": 336,
      // OPE-1651 — PLACEHOLDER (no rows can exist before drizzle/0420 ships).
      // Sized on the claim that the analyst/discovery lanes edit events most
      // days; re-size from real entity_field_history inter-arrivals once a
      // month of rows exists.
      "entity-field-history": 168,
      // OPE-1558 — PLACEHOLDER window. Armed by OPE-1559 (drizzle/0391) with
      // the nav CTA, before any traffic existed to measure an inter-arrival
      // from; re-measure the list_view gap once ~2 weeks of rows exist.
      // OPE-1845 — demand-conditional; the clock starts at the 3rd unexplained press.
      "list-submit-outcome": 24,
      "list-your-event-view": 168,
      // OPE-1316 — PLACEHOLDER, dormant until its arming ticket measures the
      // success-row inter-arrival (none existed when it shipped).
      // OPE-1329 — measured: 33 rows, max gap 24.01h (daily holdout sampler) → 3 × max.
      "import-url-extract-success": 72,
      // OPE-1903 — overdue probe: a qualifying row open 48h past its 60-day close date (daily 06:00Z rail + a day of slack).
      "inbound-60d-expiry": 48,
      // OPE-1352 — an invariant, not a cadence: any inbound left on a loser for
      // a day is a writer that skipped the repoint. Dormant until the backfill.
      "inbound-follows-duplicate-keeper": 24,
      "extract-context-telemetry": 240,
      "roster-vendor-link": 6,
      "submit-secondary-page-crawl": 576,
      "spam-event-triple-detector": 504,
      "entity-write-log-writer": 336,
      "event-data-citations-writer": 72,
      "citation-source-snapshot": 6, // OPE-1926: owed-work probe
      "occurred-transition-sweep": 48,
      "tentative-autopromote": 48,
      "elapsed-pending-expiry": 48,
      "classifier-rollup": 48,
      "gsc-sweep-filler-tiers": 48,
      "agent-silence-watchdog": 48,
      // OPE-1637 — hourly cron; two missed runs plus slack.
      "host-silence-watch": 3,
      // OPE-1655 — hourly deploy-lag watch; two missed runs plus slack.
      "deploy-lag-watch": 3,
      "inbound-held-submissions-snapshot": 48,
      // OPE-1117 — written by the same daily stale-red scan as the row above.
      // Measured on that sibling (n=31 snapshots, 2026-08-25 → 09-23): max gap
      // 24.0h, mean 24.0h. 48h = two consecutive missed runs.
      "duplicate-flags-snapshot": 48,
      "gsc-daily-totals": 48,
      "gsc-milestone-derivation": 48,
      "funnel-canary": 48,
      "verification-threshold-tuner": 48,
      "photo-intake": 30 * 24,
      // OPE-1341 — demand-conditional: only a snap left in received/processing
      // starts the clock, so 6h cannot fire in the weeks between fairs.
      "snap-intake": 6,
      "free-text-extract-record": 24,
      "text-match-record": 24,
      "outreach-reply-link": 24,
      "enrich-auto-apply": 24,
      "contact-lane": 720,
      // OPE-1921 — out-of-state vendors write in a few times a month at most;
      // 60 days covers a quiet winter without hiding a dead lane all season.
      "out-of-region-vendor": 1440,
      "operator-draft-closes-obligation": 2,
      "photo-intake-storage-record": 30 * 24,
      // OPE-325 — demand-conditional: counts from an unanswered poster, not
      // from the last success, so a short window cannot cry wolf in a quiet month.
      "poster-evidence": 24,
      // OPE-1164 — weekly run; one late fire tolerated.
      "vendor-category-watch": 8 * 24,
      // OPE-1165 — demand-conditional on the newest outbound click.
      "click-traffic-attribution": 24,
      // OPE-1201 — daily cron, one run row each; two cycles before it pages.
      "near-duplicate-sweep": 48,
      // OPE-1597 — daily cron, oldest of four type rows; two cycles before it pages.
      "entity-duplicate-full-sweep": 48,
      // OPE-1205 — daily cron, one run row each; two cycles before it pages.
      "sync-stale-sweep": 48,
      "uncited-confirmed-sweep": 48,
      "pending-contact-attach": 3,
      // OPE-1617 — hourly poll, one info row per run even with the flag off.
      "organizer-feed-poll": 3,
      // OPE-1621 — oldest outstanding change ping; the pass runs every 10 min.
      "feed-change-ping": 1,
      // OPE-1626 — a deadline offset: evidence is (earliest feed deadline − 1h),
      // the deadline being 2× that feed's own interval after its last good read.
      "feed-reader": 1,
      // OPE-1633 — one evidence row per hourly poll; three missed runs before it pages.
      "feed-health-eval": 3,
      "promoter-onboarding": 3,
      "replied-ledger-check": 3,
      // OPE-1239 — */10 cron, run row at most hourly; three missed before it pages.
      "ci-trigger-watchdog": 3,
      "ocr-attachment": 21 * 24,
      "email-send": 72,
      "email-delivery-events": 72,
      // OPE-1152 — demand-conditional: the clock starts at an `already-exists`
      // reply, and the disposition row is written seconds before that reply.
      // 72h only absorbs a stuck workflow, never a quiet week.
      "enrich-on-match-disposition": 72,
      "venue-google-amenities": 72,
      "vendor-field-citations": 48,
      "inbound-submit": 21 * 24,
      "inbound-forward-analysis": 72,
      "inbound-email-event-links": 6, // OPE-1927: owed-work probe
      "newsletter-broadcast-weekend": 21 * 24,
      "newsletter-broadcast-vendor": 21 * 24,
      "promoter-url-health-sweep": 72,
      // OPE-1270 — same daily driver as the promoter sweep; three missed runs.
      "vendor-url-health-sweep": 72,
      // OPE-436 — same daily driver as the vendor sweep; three missed runs.
      "event-link-health-sweep": 72,
      // OPE-987 — run stamp of a pass on the daily 06:00Z drift workflow: one
      // missed run tolerated, two not.
      "organizer-cancellation-recheck": 48,
      // OPE-1034 — measured: 19 notices, p90 gap 124.1h, max 255.4h → 3 × p90.
      "owed-human-notice": 2, // OPE-1755: demand-conditioned, 2h after a qualifying reply
      "source-agreement-sweep": 72,
      "vendor-enrichment": 7 * 24,
      "image-coverage-scan": 48,
      "image-url-health-sweep": 72,
      "photo-flywheel-hero-proposals": 48,
      "photo-coverage-snapshot": 48,
      "vendor-claim-evidence": 30 * 24,
      "claim-corroboration-sweep": 48,
      "promoter-enrichment": 7 * 24,
      "promoter-contact-page-hop": 14 * 24, // OPE-1689
      "promoter-cron-auto-merge": 10 * 24, // OPE-1712
      // OPE-1722 — measured: 32 broadcasts since 07-31, max gap 5.1d since 08-14 → ~2×.
      "newsletter-broadcast-audit": 10 * 24,
      // OPE-1743 — 240h, measured: the largest gap between successful deploy
      // runs 2026-10-14 → 12-01 was 140.9h (282 successes); 240h ≈ 1.7× that.
      "production-deploy-record": 240,
      // OPE-1560 — PLACEHOLDER, dormant until real proposal rows can size it.
      "listing-edit-proposals": 720,
      // OPE-1894 — PLACEHOLDER: 48 submit routings in 90 days (gaps of days); re-size from real rows.
      "source-dispositions": 30 * 24,
      // OPE-1834 — 45d: January 2026 had 7 eligible events end, ~58% already
      // with a next-year page, so a shorter window could go quiet honestly.
      "rollover-drafts": 1080,
      // OPE-479 — PLACEHOLDER: no write has happened yet; re-size from real rows.
      "published-hours-write": 60 * 24,
      // OPE-1625 piece 4 — PLACEHOLDER: test traffic was never recorded before; re-size.
      "test-submission-runs": 30 * 24,
      // OPE-1625 piece 3 — PLACEHOLDER: armed when the help page announced the [TEST] route.
      "test-submission-email": 30 * 24,
      // OPE-1625 piece 2 — PLACEHOLDER: armed at ship; promoter use of the box is unmeasured.
      "test-submission-prefill": 30 * 24,
      // OPE-1503 — measured post-tuning: longest gap between new rows 102h.
      "discrepancy-detection": 240,
      // OPE-1083 armed it at 336h (longest gap 166h); OPE-1735 re-measured: gaps
      // reached 525h closed / 557h open after passes began fixing inline → ~2×.
      "citation-live-defect": 1128,
      "gw1d-scorer": 7 * 24,
      "booth-autowrite": 30 * 24,
      // OPE-1705 — the card lane shares the photo siblings' 30d; dormant until the first live card.
      "business-card-lane": 30 * 24,
      // OPE-1705 slice 2 — card↔booth pairing, same window; armed by drizzle/0449.
      "card-booth-pairing": 30 * 24,
      // OPE-1709 — served-ness: a Snap upload unrecorded for 24h (processing takes seconds).
      "photo-classify-step": 24,
      // OPE-1634 — a feed review action unlabelled for 24h; a missed weekly sample
      // (8 days); a non-empty sample no agent filed for 72h.
      "feed-review-labels": 24,
      "feed-drop-sample-built": 8 * 24,
      "feed-drop-sample-filed": 72,
      "feed-item-snapshot-history": 2,
      "feed-rule-change-followup": 3,
      // OPE-1636
      "feed-discovery-probing": 6,
      "feed-discovery-filed": 72,
      "series-write-path": 336,
      "venue-decision-writer": 336,
      "venue-geocode-sweep": 48,
      // OPE-1741 — a sweepable venue is pinned or parked within two nights.
      "venue-geocode-outcome": 7 * 24,
      // OPE-1952 — per-email demand, 24h per owed email.
      "inbound-citation-writer": 24,
      // OPE-1954 — demand-conditional: a 10-minute sleep + retry step owes its row within 2h.
      "ocr-deferred-retry": 2,
      "email-defect-candidate-detector": 240,
      "newsletter-list-balance-canary": 48,
      "burst-cap-selftest": 48,
      "fault-emitter-run": 6,
      "gsc-search-metrics-ingest": 48,
      "ga4-daily-metrics-ingest": 48,
      "recommendation-scan": 48,
      "bing-liveness": 48,
      "site-health-refresh": 48,
      "membrane-crossing-ledger": 72,
      "promoter-outreach-attempts": 9 * 24,
      // OPE-1863 — 35d longest gap + 7d weekly drain + 7d slack.
      "gsc-monthly-oracle": 49 * 24,
      "vendor-self-reported-events": 30 * 24,
      "performer-enrichment-producer": 7 * 24,
      "request-sample-retention": 48,
      // OPE-1951 — per-email demand: an owed email gets 24h (was OPE-1258's 336h global window).
      "self-announced-exhibitor": 24,
      "gemba-observation": 720,
      "event-document-post": 2160,
      // OPE-1613 — armed by OPE-1626 (0413); still a placeholder window.
      "organizer-feed-ingest": 720,
      // OPE-1620 — dormant placeholder until promoters use the signed API.
      "promoter-api-write": 720,
      // OPE-1265 — dormant placeholder, same stance as gemba-observation.
      "promoter-list-arrival": 720,
      // OPE-1264 — measured: the largest gap between workflow emails over 60 days was 50.5h.
      "newsletter-classify": 72,
      // OPE-1330 — same population as newsletter-classify (every workflow email), same measured 72h.
      "promoter-contact-capture": 72,
      // OPE-1285 — measured: 12 newsletters, largest gap 17.9 days.
      "newsletter-itemize": 720,
      // OPE-1286 — dormant placeholder (n=1 newsletter since OPE-1285); armed from real rows later.
      "newsletter-candidates": 720,
      "unterminated-crossing-notice": 6,
      "error-log-retention": 48,
      "error-log-buffer-replay": 2,
      "indexnow-submission-retention": 48,
      // OPE-1328 — armed 2026-10-06 at 270 days: a judgement at n=1 (one
      // multi-edition series, one member), not a measurement. See heartbeat.ts.
      "series-edition-key": 6480,
    });
  });
});
