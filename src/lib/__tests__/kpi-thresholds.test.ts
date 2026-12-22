/**
 * Threshold classification tests. Covers each of the 5 KPIs across the
 * three boundary regions (below-RED / between / above-GREEN) for both
 * higher_better and lower_better directions, plus null → INDETERMINATE
 * and STALE precedence over value-based classification.
 */
import { describe, it, expect } from "vitest";
import { classifyKpi, formatStaleAge, KPI_THRESHOLDS, KPI_NAMES } from "../kpi-thresholds";

const FRESH = 60; // 1m old data — never STALE for any KPI
const STALE_HOURS = (h: number) => h * 3600;

describe("classifyKpi", () => {
  it("returns INDETERMINATE for null and non-finite values when fresh", () => {
    expect(classifyKpi("site_ctr", null, FRESH)).toBe("INDETERMINATE");
    expect(classifyKpi("site_ctr", NaN, FRESH)).toBe("INDETERMINATE");
    expect(classifyKpi("site_ctr", Infinity, FRESH)).toBe("INDETERMINATE");
  });

  it("higher_better: GREEN at green boundary, RED below red", () => {
    // site_ctr: green=0.02, red=0.01
    expect(classifyKpi("site_ctr", 0.02, FRESH)).toBe("GREEN");
    expect(classifyKpi("site_ctr", 0.05, FRESH)).toBe("GREEN");
    expect(classifyKpi("site_ctr", 0.015, FRESH)).toBe("YELLOW");
    expect(classifyKpi("site_ctr", 0.01, FRESH)).toBe("YELLOW"); // boundary: not below red
    expect(classifyKpi("site_ctr", 0.0099, FRESH)).toBe("RED");
    expect(classifyKpi("site_ctr", 0, FRESH)).toBe("RED");
  });

  it("OPE-1658 — conversion_rate grades on John's 2026-12-22 pair: green ≥ 2.0%, red < 1.25%", () => {
    expect(KPI_THRESHOLDS.conversion_rate.awaitingRebaseline).toBeUndefined();
    expect(classifyKpi("conversion_rate", 0.025, FRESH)).toBe("GREEN");
    expect(classifyKpi("conversion_rate", 0.02, FRESH)).toBe("GREEN"); // boundary: green is inclusive
    expect(classifyKpi("conversion_rate", 0.0199, FRESH)).toBe("YELLOW");
    expect(classifyKpi("conversion_rate", 0.0127, FRESH)).toBe("YELLOW"); // the 11-17 reading
    expect(classifyKpi("conversion_rate", 0.0125, FRESH)).toBe("YELLOW"); // boundary: not below red
    expect(classifyKpi("conversion_rate", 0.0124, FRESH)).toBe("RED");
    // No KPI is held any more.
    for (const k of Object.keys(KPI_THRESHOLDS) as (keyof typeof KPI_THRESHOLDS)[]) {
      expect(KPI_THRESHOLDS[k].awaitingRebaseline).toBeUndefined();
    }
  });

  it("higher_better: covers sitemap_quality", () => {
    expect(classifyKpi("sitemap_quality", 0.9, FRESH)).toBe("GREEN");
    expect(classifyKpi("sitemap_quality", 0.7, FRESH)).toBe("YELLOW");
    expect(classifyKpi("sitemap_quality", 0.5, FRESH)).toBe("RED");
  });

  it("lower_better: brand_share — high values are RED", () => {
    // brand_share: green=0.4, red=0.6 (lower is better)
    expect(classifyKpi("brand_share", 0.3, FRESH)).toBe("GREEN");
    expect(classifyKpi("brand_share", 0.4, FRESH)).toBe("GREEN"); // boundary
    expect(classifyKpi("brand_share", 0.5, FRESH)).toBe("YELLOW");
    expect(classifyKpi("brand_share", 0.6, FRESH)).toBe("YELLOW"); // boundary
    expect(classifyKpi("brand_share", 0.61, FRESH)).toBe("RED");
    expect(classifyKpi("brand_share", 0.86, FRESH)).toBe("RED"); // current prod state
  });

  it("lower_better: time_to_index_h thresholds in hours", () => {
    expect(classifyKpi("time_to_index_h", 12, FRESH)).toBe("GREEN");
    expect(classifyKpi("time_to_index_h", 24, FRESH)).toBe("GREEN"); // boundary
    expect(classifyKpi("time_to_index_h", 48, FRESH)).toBe("YELLOW");
    expect(classifyKpi("time_to_index_h", 72, FRESH)).toBe("YELLOW"); // boundary
    expect(classifyKpi("time_to_index_h", 96, FRESH)).toBe("RED");
  });

  describe("STALE precedence", () => {
    // GSC has 2-3d natural reporting lag → SLA bumped to 120h (5d) in
    // Phase 2.1; below those values is healthy, above is STALE.
    it("returns STALE for site_ctr when GSC data > 120h old, regardless of value", () => {
      expect(classifyKpi("site_ctr", 0.05, STALE_HOURS(121))).toBe("STALE");
      expect(classifyKpi("site_ctr", 0.001, STALE_HOURS(200))).toBe("STALE");
    });

    it("site_ctr 120h boundary: 120h exact = healthy, 120h+1s = STALE", () => {
      expect(classifyKpi("site_ctr", 0.05, 120 * 3600)).toBe("GREEN");
      expect(classifyKpi("site_ctr", 0.05, 120 * 3600 + 1)).toBe("STALE");
    });

    it("conversion_rate has 96h SLA (GA4 finalization lag + grace)", () => {
      // Inside the SLA it grades normally; STALE wins past it.
      expect(classifyKpi("conversion_rate", 0.09, STALE_HOURS(95))).toBe("GREEN");
      expect(classifyKpi("conversion_rate", 0.09, STALE_HOURS(97))).toBe("STALE");
    });

    // OPE-295: was a 1h SLA, which fired on any quiet night and made STALE
    // this KPI's dominant recorded state (84.7% of trailing-30d passes).
    // Its age signal is max(vendors/events.updated_at) — content-edit
    // cadence, not feed health — so the SLA must clear a normal weekend.
    it("sitemap_quality has 72h SLA — tolerates normal content-edit gaps", () => {
      expect(classifyKpi("sitemap_quality", 0.9, 2 * 3600)).toBe("GREEN");
      expect(classifyKpi("sitemap_quality", 0.9, STALE_HOURS(41))).toBe("GREEN");
      expect(classifyKpi("sitemap_quality", 0.9, STALE_HOURS(73))).toBe("STALE");
    });

    /**
     * Calibration guard (OPE-295). The widest gap between content edits
     * observed across 30d of production history was 40.5h — a weekend with
     * no vendor or event touched. An SLA at or below that re-creates the
     * false-P0 storm this issue fixed, and the CPI rail auto-files a P0
     * ticket off the resulting STALE rows. Keep real headroom above it.
     */
    it("sitemap_quality SLA stays clear of the observed content-edit gap", () => {
      const OBSERVED_MAX_EDIT_GAP_HOURS = 40.5;
      expect(KPI_THRESHOLDS.sitemap_quality.staleSlaSeconds).toBeGreaterThan(
        OBSERVED_MAX_EDIT_GAP_HOURS * 3600 * 1.5
      );
      // A full quiet weekend must not read as a broken feed.
      expect(classifyKpi("sitemap_quality", 0.9, STALE_HOURS(48))).not.toBe("STALE");
    });

    it("time_to_index_h has 7d SLA — slow pipeline tolerance", () => {
      expect(classifyKpi("time_to_index_h", 12, 6 * 24 * 3600)).toBe("GREEN");
      expect(classifyKpi("time_to_index_h", 12, 8 * 24 * 3600)).toBe("STALE");
    });

    it("dataAgeSeconds=null bypasses STALE check (freshness unknown)", () => {
      // When we can't measure freshness, fall through to value-based classification.
      expect(classifyKpi("site_ctr", 0.05, null)).toBe("GREEN");
      expect(classifyKpi("site_ctr", null, null)).toBe("INDETERMINATE");
    });
  });

  it("KPI_NAMES enumerates exactly the keys of KPI_THRESHOLDS", () => {
    expect(new Set(KPI_NAMES)).toEqual(new Set(Object.keys(KPI_THRESHOLDS)));
  });

  it("every KPI has a non-empty effort, action description, target label, and SLA", () => {
    for (const name of KPI_NAMES) {
      const t = KPI_THRESHOLDS[name];
      expect(t.effort.length).toBeGreaterThan(0);
      expect(t.actionDescription.length).toBeGreaterThan(0);
      expect(t.targetLabel.length).toBeGreaterThan(0);
      expect(t.displayName.length).toBeGreaterThan(0);
      expect(t.staleSlaSeconds).toBeGreaterThan(0);
    }
  });
});

describe("formatStaleAge", () => {
  it("formats minutes for sub-hour ages", () => {
    expect(formatStaleAge(120)).toBe("2m");
    expect(formatStaleAge(1800)).toBe("30m");
  });
  it("formats hours for sub-day ages", () => {
    expect(formatStaleAge(7200)).toBe("2h");
    expect(formatStaleAge(23 * 3600)).toBe("23h");
  });
  it("formats days for ages >= 24h", () => {
    expect(formatStaleAge(2 * 86400)).toBe("2d");
    expect(formatStaleAge(7 * 86400)).toBe("7d");
    expect(formatStaleAge(73 * 3600)).toBe("3d"); // 73h crosses into day-display
  });
});
