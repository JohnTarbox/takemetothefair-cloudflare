/**
 * OPE-1967 — a stale-red scan where a check FAILED must not report that
 * check's reds as cleared: no resolve pass, no count overwrite, no digest.
 * Also pins the OPE-1690 overload retry on each of the five steps that lost
 * their work on 2026-12-30/31 (one failure, then success → a complete run).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StaleRed } from "@/lib/cpi/stale-reds";

const red = (key: string): StaleRed => ({
  priority: "P1",
  title: `red ${key}`,
  refKey: `cpi:test:${key}`,
  href: "https://meetmeatthefair.com/admin",
  firstDetectedAt: "2026-12-01T00:00:00Z",
  hoursInRed: 48,
});

const h = vi.hoisted(() => ({
  kv: new Map<string, string>(),
  inserts: [] as string[],
  failNextInventoryWrite: false,
  logs: [] as { level?: string; message: string }[],
}));

// Fake drizzle db: every builder returns the chain; awaiting resolves to [].
// `insert(table)` records the table so the weekly_inventory_state write is
// observable, and can be made to fail once.
vi.mock("@/lib/api/with-auth", async () => {
  const { weeklyInventoryState } = await import("@/lib/db/schema");
  const chain = (table?: unknown): unknown =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "then") {
            return (res: (v: unknown) => void, rej: (e: unknown) => void) => {
              if (table === weeklyInventoryState) {
                if (h.failNextInventoryWrite) {
                  h.failNextInventoryWrite = false;
                  return rej(new Error("D1_ERROR: D1 DB is overloaded. Too many resources"));
                }
                h.inserts.push("weekly_inventory_state");
              }
              res([]);
            };
          }
          if (prop === "insert") return (t: unknown) => chain(t);
          return () => chain(table);
        },
      }
    );
  return {
    withInternalKey:
      (
        _opts: unknown,
        handler: (c: { db: unknown; request: unknown; params: unknown }) => unknown
      ) =>
      (request: unknown) =>
        handler({ db: chain(), request, params: {} }),
  };
});

vi.mock("@/lib/cloudflare", () => ({
  getCloudflareEnv: () => ({ ALERT_EMAIL_TECHNICAL: "ops@example.com" }),
  getCloudflareRateLimitKv: () => ({
    get: async (k: string) => h.kv.get(k) ?? null,
    put: async (k: string, v: string) => void h.kv.set(k, v),
    delete: async (k: string) => void h.kv.delete(k),
  }),
}));
vi.mock("@/lib/logger", () => ({
  logError: vi.fn(async (_db: unknown, e: { level?: string; message: string }) => {
    h.logs.push({ level: e.level, message: e.message });
  }),
}));
vi.mock("@/lib/queues/producers", () => ({ enqueueEmail: vi.fn(async () => {}) }));
vi.mock("@/lib/cpi/stale-red-persistence", () => ({
  persistStaleRedSignals: vi.fn(async () => {}),
}));
// Retry once, immediately, on ANY error: the real delays are 3 s / 8 s.
vi.mock("@/lib/d1-overload", () => ({
  retryOnD1Overload: vi.fn(async (fn: () => Promise<unknown>) => {
    try {
      return await fn();
    } catch {
      return await fn();
    }
  }),
}));
vi.mock("@/lib/kpi-states", () => ({ getLatestKpiStates: vi.fn(async () => []) }));
vi.mock("@/lib/analytics-overview/activity", () => ({ loadActionQueue: vi.fn(async () => []) }));
vi.mock("@/lib/bing-webmaster", () => ({ getIndexNowQuota: vi.fn(async () => ({})) }));
vi.mock("@/lib/integration-silence", () => ({ assessAllIntegrationSilence: vi.fn(() => []) }));
vi.mock("@/lib/queue-freeze", () => ({ assessAllQueueFreeze: vi.fn(() => []) }));
vi.mock("@/lib/queue-freeze-thresholds", () => ({
  loadQueueFreezeThresholds: vi.fn(async () => ({})),
}));
vi.mock("@/lib/analytics-overview/queue-drain", () => ({
  gatherQueueFlows: vi.fn(async () => []),
  persistQueueSnapshots: vi.fn(async () => {}),
}));
vi.mock("@/lib/heartbeat", () => ({ assessAllHeartbeat: vi.fn() }));
vi.mock("@/lib/photo-effectiveness/load", () => ({
  assessPhotoEffectiveness: vi.fn(async () => []),
}));
vi.mock("@/lib/photo-intake-reconcile", () => ({
  assessPhotoIntakeStorage: vi.fn(async () => []),
}));
vi.mock("@/lib/uncited-confirmed-dates", () => ({ assessAllUncitedConfirmedDates: vi.fn() }));
vi.mock("@/lib/events/projected-date-attestation", () => ({
  assessAllProjectedDateAttestation: vi.fn(),
}));
vi.mock("@/lib/duplicates/flag-queue", () => ({ assessAllDuplicateFlagDeadlines: vi.fn() }));
vi.mock("@/lib/cpi/stale-reds", async (orig) => {
  const real = await orig<typeof import("@/lib/cpi/stale-reds")>();
  return {
    ...real,
    formatStaleRedDigest: vi.fn(real.formatStaleRedDigest),
    selectStaleReds: vi.fn(() => []),
    selectStaleFaultReds: vi.fn(() => []),
  };
});

import { POST } from "../route";
import { persistStaleRedSignals } from "@/lib/cpi/stale-red-persistence";
import { enqueueEmail } from "@/lib/queues/producers";
import { assessAllHeartbeat } from "@/lib/heartbeat";
import { gatherQueueFlows, persistQueueSnapshots } from "@/lib/analytics-overview/queue-drain";
import { assessAllQueueFreeze } from "@/lib/queue-freeze";
import { assessAllUncitedConfirmedDates } from "@/lib/uncited-confirmed-dates";
import { assessAllProjectedDateAttestation } from "@/lib/events/projected-date-attestation";
import { assessAllDuplicateFlagDeadlines } from "@/lib/duplicates/flag-queue";
import { formatStaleRedDigest } from "@/lib/cpi/stale-reds";

const FP_KEY = "cpi:stale-red:last-fingerprint";
const overload = () => new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed");
type ScanBody = { count: number; sent: boolean; degraded: string[] };
const run = async (): Promise<ScanBody> =>
  (await (POST as unknown as (r: unknown) => Promise<Response>)(new Request("https://x/"))).json();

beforeEach(() => {
  vi.mocked(persistStaleRedSignals).mockReset().mockResolvedValue(undefined);
  vi.mocked(enqueueEmail).mockClear();
  vi.mocked(assessAllHeartbeat)
    .mockReset()
    .mockResolvedValue([red("heartbeat")]);
  vi.mocked(assessAllUncitedConfirmedDates)
    .mockReset()
    .mockResolvedValue([red("uncited")]);
  vi.mocked(assessAllProjectedDateAttestation)
    .mockReset()
    .mockResolvedValue([red("projected")]);
  vi.mocked(assessAllDuplicateFlagDeadlines)
    .mockReset()
    .mockResolvedValue([red("dupflag")]);
  h.kv.clear();
  h.inserts.length = 0;
  h.logs.length = 0;
  h.failNextInventoryWrite = false;
});

const persistOpts = () => vi.mocked(persistStaleRedSignals).mock.calls.at(-1)?.[3];
const failedLogs = () => h.logs.filter((l) => /failed/.test(l.message)).map((l) => l.message);

describe("OPE-1967 a complete run", () => {
  it("resolves, writes the count and sends the digest (positive control)", async () => {
    const body = await run();
    expect(body.degraded).toEqual([]);
    expect(body.count).toBe(4);
    expect(persistOpts()).toEqual({ resolve: true });
    expect(h.inserts).toEqual(["weekly_inventory_state"]);
    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    expect(h.kv.get(FP_KEY)).toBeTruthy();
  });
});

describe("OPE-1967 a degraded run", () => {
  it("one check failed: its red is not resolved, the count is not overwritten, nothing is sent", async () => {
    h.kv.set(FP_KEY, "previous-fingerprint");
    vi.mocked(assessAllHeartbeat).mockRejectedValue(new Error("no such table: heartbeat_probes"));

    const body = await run();

    expect(body.degraded).toEqual(["heartbeat"]);
    expect(body.count).toBe(3); // the reds it did see are still reported
    expect(vi.mocked(persistStaleRedSignals).mock.calls[0][1]).toHaveLength(3); // ...and upserted
    expect(persistOpts()).toEqual({ resolve: false });
    expect(h.inserts).toEqual([]);
    expect(enqueueEmail).not.toHaveBeenCalled();
    expect(h.kv.get(FP_KEY)).toBe("previous-fingerprint");
    expect(h.logs.some((l) => /scan degraded \(heartbeat\)/.test(l.message))).toBe(true);
  });

  it("a degraded run that sees zero reds does not forget the fingerprint", async () => {
    h.kv.set(FP_KEY, "previous-fingerprint");
    vi.mocked(assessAllHeartbeat).mockRejectedValue(new Error("boom"));
    vi.mocked(assessAllUncitedConfirmedDates).mockResolvedValue([]);
    vi.mocked(assessAllProjectedDateAttestation).mockResolvedValue([]);
    vi.mocked(assessAllDuplicateFlagDeadlines).mockResolvedValue([]);

    const body = await run();

    expect(body.count).toBe(0);
    expect(h.kv.get(FP_KEY)).toBe("previous-fingerprint");
  });
});

describe("OPE-1690 each of the five lost steps retries an overload", () => {
  it.each([
    [
      "uncited confirmed-dates",
      () => vi.mocked(assessAllUncitedConfirmedDates).mockRejectedValueOnce(overload()),
    ],
    [
      "projected-date attestation",
      () => vi.mocked(assessAllProjectedDateAttestation).mockRejectedValueOnce(overload()),
    ],
    [
      "duplicate-flag deadline",
      () => vi.mocked(assessAllDuplicateFlagDeadlines).mockRejectedValueOnce(overload()),
    ],
    ["weekly_inventory_state write", () => void (h.failNextInventoryWrite = true)],
    [
      "stale_red_signals persistence",
      () => vi.mocked(persistStaleRedSignals).mockRejectedValueOnce(overload()),
    ],
  ])("%s: fails once, then the run completes with nothing lost", async (_name, failOnce) => {
    failOnce();
    const body = await run();
    expect(failedLogs()).toEqual([]);
    expect(body.degraded).toEqual([]);
    expect(body.count).toBe(4);
    expect(h.inserts).toEqual(["weekly_inventory_state"]);
  });
});

describe("OPE-1968 a failed queue-snapshot write is not a failed check", () => {
  it("the queue reds were measured, so the run stays complete and the digest goes out", async () => {
    vi.mocked(persistQueueSnapshots).mockRejectedValue(
      new Error("no such table: queue_drain_snapshots")
    );
    try {
      const body = await run();
      expect(body.degraded).toEqual([]);
      expect(persistOpts()).toEqual({ resolve: true });
      expect(enqueueEmail).toHaveBeenCalledTimes(1);
      expect(h.logs.some((l) => /snapshot write failed; reds unaffected/.test(l.message))).toBe(
        true
      );
    } finally {
      vi.mocked(persistQueueSnapshots).mockReset().mockResolvedValue(undefined);
    }
  });
});

describe("OPE-1969 freeze assessment throws after the flows were measured", () => {
  it("the run is degraded, and the measured snapshot is still written (kept on purpose)", async () => {
    const flows = [{ name: "measured" }] as never;
    vi.mocked(gatherQueueFlows).mockResolvedValueOnce(flows);
    vi.mocked(assessAllQueueFreeze).mockImplementationOnce(() => {
      throw new Error("bad threshold row");
    });
    vi.mocked(persistQueueSnapshots).mockClear();
    const body = await run();
    expect(body.degraded).toEqual(["queue-drain"]);
    expect(persistQueueSnapshots).toHaveBeenCalledTimes(1);
    expect(vi.mocked(persistQueueSnapshots).mock.calls[0][1]).toBe(flows);
  });

  it("flows never measured: no snapshot is written", async () => {
    vi.mocked(gatherQueueFlows).mockRejectedValueOnce(new Error("boom"));
    vi.mocked(persistQueueSnapshots).mockClear();
    const body = await run();
    expect(body.degraded).toEqual(["queue-drain"]);
    expect(persistQueueSnapshots).not.toHaveBeenCalled();
  });
});

describe("OPE-1970 a digest formatting throw after a complete run", () => {
  it("is logged as its own failure, never as 'stale-red scan failed'", async () => {
    // cpi-scan-watchdog quotes the newest 'stale-red scan failed' row written
    // after stale_red_current_at as an outage's reason. This run completed, so
    // it must not leave one behind.
    vi.mocked(formatStaleRedDigest).mockImplementationOnce(() => {
      throw new Error("template bug");
    });
    const body = await run();
    expect(body.degraded).toEqual([]);
    expect(body.count).toBe(4);
    expect(body.sent).toBe(false);
    expect(h.inserts).toEqual(["weekly_inventory_state"]); // the run did complete
    expect(enqueueEmail).not.toHaveBeenCalled();
    expect(h.kv.get(FP_KEY)).toBeUndefined(); // not announced, so the next run retries
    expect(h.logs.some((l) => /^stale-red scan failed/.test(l.message))).toBe(false);
    expect(h.logs.find((l) => /digest formatting failed/.test(l.message))).toMatchObject({
      level: "error",
    });
  });
});
