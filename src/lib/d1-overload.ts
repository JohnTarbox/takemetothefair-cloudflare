/**
 * OPE-1690 — recognise D1 refusing work for load, and wait it out.
 *
 * D1 rejects with "D1 DB is overloaded. Too many resources consumed within a
 * 10 second window" (a rolling budget) or "...Requests queued for too long"
 * (a backed-up queue). Both clear by themselves within seconds, so a scheduled
 * job that hits one should pause and try again rather than lose its work.
 *
 * Moved here from `duplicates/full-sweep.ts` (11-21) when the 07:35 stale-red
 * scan started losing five steps a day to the same refusal (12-30, 12-31).
 */

/** True when an error (or any `cause` beneath it) is D1 refusing for load. */
export function isD1OverloadError(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; depth++) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/D1 DB is overloaded|too many resources consumed|queued for too long/i.test(msg))
      return true;
    e = e instanceof Error ? (e as Error & { cause?: unknown }).cause : undefined;
  }
  return false;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Run `fn`; if it fails with a D1 overload, wait `delaysMs[i]` and try again,
 * once per delay. Any other error, or an overload after the last delay, is
 * rethrown unchanged. Only use for work that is safe to repeat (reads, upserts).
 */
export async function retryOnD1Overload<T>(
  fn: () => Promise<T>,
  delaysMs: readonly number[],
  sleep: (ms: number) => Promise<void> = realSleep
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!isD1OverloadError(error) || attempt >= delaysMs.length) throw error;
      await sleep(delaysMs[attempt]);
    }
  }
}
