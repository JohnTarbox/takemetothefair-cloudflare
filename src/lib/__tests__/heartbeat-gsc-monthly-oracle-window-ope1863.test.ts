/**
 * OPE-1863 — the `gsc-monthly-oracle` probe must stay green across the longest
 * honest gap between two ingests, and still go red when a month is truly missing.
 *
 * Google's monthly emails arrived 28/35/28/28/35 days apart (2026), and the
 * analyst lane drains them weekly, so two prompt ingests can be 42 days apart.
 * The 40-day window went red on that; 49 days (35 + 7 + 7) does not.
 */
import { describe, expect, it } from "vitest";
import { HEARTBEAT_PROBES, assessHeartbeatSilence } from "@/lib/heartbeat";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-21T12:00:00Z");

function probe() {
  const p = HEARTBEAT_PROBES.find((x) => x.name === "gsc-monthly-oracle");
  if (!p) throw new Error("gsc-monthly-oracle is not registered");
  return p;
}

function assessDaysSilent(days: number) {
  return assessHeartbeatSilence(
    {
      probe: probe(),
      enabledAt: new Date("2026-08-09T00:00:00Z"),
      lastEvidenceAt: new Date(NOW.getTime() - days * DAY_MS),
    },
    NOW
  );
}

describe("gsc-monthly-oracle window (OPE-1863)", () => {
  it("is 49 days", () => {
    expect(probe().expectedWindowHours).toBe(49 * 24);
  });

  it("stays green 42 days after the last ingest (35d gap + 7d weekly drain)", () => {
    expect(assessDaysSilent(42)).toBeNull();
  });

  it("stays green at exactly 49 days", () => {
    expect(assessDaysSilent(49)).toBeNull();
  });

  it("goes red 50 days after the last ingest", () => {
    const red = assessDaysSilent(50);
    expect(red).not.toBeNull();
    expect(red?.refKey).toBe("heartbeat:gsc-monthly-oracle");
    expect(red?.title).toMatch(/expected within 49d/);
  });
});
