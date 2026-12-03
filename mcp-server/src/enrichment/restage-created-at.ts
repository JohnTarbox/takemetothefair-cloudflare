/**
 * OPE-1744 — a restage is not an arrival.
 *
 * Every enrichment re-run deletes the entity's `pending` candidates and
 * re-inserts them (honouring the one-pending-per-field partial unique index).
 * The re-insert used to stamp `created_at = now`, so `queue_drain_snapshots`
 * (`timestampQueueFlow` in src/lib/analytics-overview/queue-drain.ts, which
 * counts `created_at` in the window as inflow) read every re-run of an
 * unchanged proposal as new work. vendor_enrichment showed inflow 155–285/day
 * while depth moved by single digits (OPE-1740 audit, 2026-12-01). The same
 * restage also reset "oldest open age" to the latest run.
 *
 * Fix (option (a) in the ticket): an unchanged (field, value) proposal keeps
 * the `created_at` of the pending row it replaces. Only a proposal that was
 * NOT pending before the run (a new field, or a new value for a field) gets
 * `now`, so inflow counts net-new proposals only.
 *
 * Read the prior pending rows BEFORE the delete; a read after it sees nothing.
 *
 * Not counted as outflow, deliberately: a pending proposal that a re-run no
 * longer makes (the site changed) leaves the table without a `reviewed_at`.
 * It is withdrawn, not reviewed, and nobody drained it. It is NOT declared
 * via `flowExclusion` either: `assessQueueFreeze` (src/lib/queue-freeze.ts)
 * returns null for any row carrying one, which would silence the frozen-queue
 * alarm on a queue that genuinely is not being reviewed.
 */

export interface PriorPendingStamp {
  field: string;
  value: string | null;
  createdAt: Date | null;
}

const key = (field: string, value: string | null) => `${field}\u0000${value ?? ""}`;

/**
 * Returns `createdAtFor(field, value)`: the prior pending row's `created_at`
 * when this exact (field, value) was already pending, else `now`.
 */
export function restageCreatedAt(
  priorPending: ReadonlyArray<PriorPendingStamp>,
  now: Date
): (field: string, value: string | null) => Date {
  const kept = new Map<string, Date>();
  for (const p of priorPending) {
    if (!p.createdAt) continue;
    const k = key(p.field, p.value);
    const seen = kept.get(k);
    // Oldest wins if a (field, value) somehow appears twice.
    if (!seen || p.createdAt < seen) kept.set(k, p.createdAt);
  }
  return (field, value) => kept.get(key(field, value)) ?? now;
}
