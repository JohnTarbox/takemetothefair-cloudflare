/**
 * OPE-1690 — the 07:35Z stale-red scan lost five steps a day to a D1 overload
 * (12-30, 12-31). Two guards:
 *   1. retryOnD1Overload waits out an overload and gives up on anything else.
 *   2. gatherQueueFlows no longer starts every queue spec at once.
 */
import { describe, expect, it } from "vitest";
import { isD1OverloadError, retryOnD1Overload } from "@/lib/d1-overload";
import { isD1OverloadError as sweepReexport } from "@/lib/duplicates/full-sweep";
import { gatherQueueFlows, QUEUE_FLOW_CONCURRENCY } from "@/lib/analytics-overview/queue-drain";

const overload = () =>
  new Error("Failed query: insert into ...", {
    cause: new Error(
      "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window."
    ),
  });

describe("OPE-1690 retryOnD1Overload", () => {
  it("waits out an overload, then returns the result", async () => {
    const slept: number[] = [];
    let calls = 0;
    const out = await retryOnD1Overload(
      async () => {
        calls++;
        if (calls < 3) throw overload();
        return "ok";
      },
      [3000, 8000],
      async (ms) => {
        slept.push(ms);
      }
    );
    expect(out).toBe("ok");
    expect(calls).toBe(3);
    expect(slept).toEqual([3000, 8000]);
  });

  it("gives up after the last delay and rethrows the overload", async () => {
    let calls = 0;
    const err = overload();
    await expect(
      retryOnD1Overload(
        async () => {
          calls++;
          throw err;
        },
        [3000, 8000],
        async () => {}
      )
    ).rejects.toBe(err);
    expect(calls).toBe(3); // one try + one per delay, not forever
  });

  it("does not retry a non-overload error", async () => {
    let calls = 0;
    await expect(
      retryOnD1Overload(
        async () => {
          calls++;
          throw new Error("UNIQUE constraint failed: stale_red_signals.ref_key");
        },
        [3000, 8000],
        async () => {}
      )
    ).rejects.toThrow("UNIQUE");
    expect(calls).toBe(1);
  });

  it("recognises both D1 overload messages, and the sweep still exports the same detector", () => {
    expect(isD1OverloadError(overload())).toBe(true);
    expect(isD1OverloadError(new Error("D1 DB is overloaded. Requests queued for too long."))).toBe(
      true
    );
    expect(isD1OverloadError(new Error("no such table: x"))).toBe(false);
    expect(sweepReexport).toBe(isD1OverloadError);
  });
});

/**
 * A fake drizzle db: every builder call returns the same chainable proxy, and
 * awaiting it resolves to [] after a tick. Counts how many queries are awaiting
 * D1 at once.
 */
function countingDb() {
  const stats = { inFlight: 0, peak: 0, queries: 0 };
  const handler: ProxyHandler<object> = {
    get(_t, prop) {
      if (prop === "then") {
        return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
          stats.queries++;
          stats.inFlight++;
          stats.peak = Math.max(stats.peak, stats.inFlight);
          setTimeout(() => {
            stats.inFlight--;
            resolve([]);
          }, 1);
          void reject;
        };
      }
      return () => proxy;
    },
  };
  const proxy: object = new Proxy({}, handler);
  return { db: proxy, stats };
}

describe("OPE-1690 gatherQueueFlows bounds D1 fan-out", () => {
  it("keeps queries in flight within QUEUE_FLOW_CONCURRENCY specs' worth", async () => {
    const { db, stats } = countingDb();
    const rows = await gatherQueueFlows(db as never, new Date("2026-12-31T07:35:23Z"));
    expect(rows.length).toBe(16);
    // Landmark: the burst being bounded is real. Measured 2026-12-31: 98
    // queries per call, 76 of them in flight at once when every spec started
    // together; 19 at QUEUE_FLOW_CONCURRENCY = 3.
    expect(stats.queries).toBeGreaterThanOrEqual(90);
    expect(stats.inFlight).toBe(0);
    expect(stats.peak).toBeGreaterThan(QUEUE_FLOW_CONCURRENCY); // it did run in parallel
    // A literal, not `QUEUE_FLOW_CONCURRENCY * n`: a ceiling computed from the
    // constant rises with it, so raising the cap would pass its own guard.
    // (That is exactly what this test did on its first mutation run.)
    expect(stats.peak).toBeLessThanOrEqual(24);
  });
});
