/**
 * OPE-477 — the stored form of `findDuplicate`'s `stagesSkipped`, for
 * `events.dedup_stages_skipped` (drizzle/0464).
 *
 * Shared so the main app and the MCP Worker write the same encoding. The stage
 * names are the ones `src/lib/duplicates/find-duplicate.ts` emits; that file's
 * `SkippedStage` type is pinned to this list by a test.
 */
export const DEDUP_SKIPPED_STAGES = [
  "exact_url:no-source-url",
  "venue_date:venue-unresolved",
  "city_state_date:no-city-state",
  "similar_name_date:no-name",
  "all:no-date",
] as const;

export type DedupSkippedStage = (typeof DEDUP_SKIPPED_STAGES)[number];

const KNOWN = new Set<string>(DEDUP_SKIPPED_STAGES);

/**
 * null/undefined → null ("no dedup check on record"). An array → its known
 * stage names, de-duplicated and sorted, as JSON; `[]` means every stage ran.
 * Unknown names are dropped rather than stored, so a caller cannot write
 * arbitrary text through this column.
 */
export function encodeDedupStagesSkipped(
  stages: ReadonlyArray<string> | null | undefined
): string | null {
  if (!stages) return null;
  return JSON.stringify([...new Set(stages.filter((s) => KNOWN.has(s)))].sort());
}
