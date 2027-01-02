/**
 * OPE-1680 — the promoter portal stores a vendor fee or application deadline
 * only together with a citation saying where it came from.
 *
 * Three routes write these fields from the organizer's own UI:
 *   - POST  /api/promoter/events                 (one-shot create)
 *   - POST  /api/promoter/events/draft           (wizard: create a DRAFT, then
 *                                                 update it on every later save)
 *   - PATCH /api/promoter/events/[id]/vendor-call (OPE-1513 vendor-call editor)
 *
 * The organizer is the source. So the citation is `user_submitted`, named after
 * the promoter, at a synthesized `submission://promoter-portal/<eventId>`: the
 * form has no source URL, and `source_url` is NOT NULL. That's the convention
 * the suggest-event route already uses (`submission://suggest-event/<id>`).
 *
 * A draft is saved many times. A re-save must not leave two ACTIVE citations
 * for one field, so writes go through `writeVendorCitationsSuperseding`, which
 * applies `update_event`'s rule: prior active citations for the same
 * (event, field, year IS NULL) bucket become `superseded`. A re-save that does
 * not change a stored value writes nothing (`changedVendorFields`).
 */
import { and, eq } from "drizzle-orm";
import { citationSupersedeScope, eventDataCitations } from "@/lib/db/schema";
import {
  buildSubmissionVendorCitations,
  submissionCitationSourceUrl,
} from "@/lib/events/submission-vendor-citations";
import type { getCloudflareDb } from "@/lib/cloudflare";
import { logError } from "@/lib/logger";

type Db = ReturnType<typeof getCloudflareDb>;
type NewCitation = typeof eventDataCitations.$inferInsert;

export const PROMOTER_PORTAL_CHANNEL = "promoter-portal";

export interface PromoterVendorValues {
  eventId: string;
  promoterName: string | null | undefined;
  userId: string | null | undefined;
  /** Which route, for the notes text. */
  route: "events" | "draft" | "events/[id]/vendor-call";
  vendorFeeMin: { submitted: number | null | undefined; storedCents: number | null };
  vendorFeeMax: { submitted: number | null | undefined; storedCents: number | null };
  applicationDeadline: { submitted: string | null | undefined; stored: Date | null };
  now: Date;
}

export function buildPromoterVendorCitations(v: PromoterVendorValues): NewCitation[] {
  return buildSubmissionVendorCitations({
    eventId: v.eventId,
    sourceUrl: null,
    sourceName: v.promoterName ?? null,
    ingestionMethod: "promoter_portal",
    createdBy: v.userId,
    vendorFeeMin: v.vendorFeeMin,
    vendorFeeMax: v.vendorFeeMax,
    applicationDeadline: v.applicationDeadline,
    now: v.now,
    channel: PROMOTER_PORTAL_CHANNEL,
    notes: `Supplied by the organizer via the promoter portal (api/promoter/${v.route}).`,
  });
}

/**
 * Which of the three vendor fields a draft re-save actually changes. A field
 * counts only if the caller sent it AND the stored value differs from the row's
 * current value, so an autosave that repeats the same fee writes no citation.
 */
export function changedVendorFields(
  sent: (key: string) => boolean,
  next: {
    vendorFeeMinCents?: number | null;
    vendorFeeMaxCents?: number | null;
    applicationDeadline?: Date | null;
  },
  existing: {
    vendorFeeMinCents: number | null;
    vendorFeeMaxCents: number | null;
    applicationDeadline: Date | null;
  }
): { vendorFeeMin: boolean; vendorFeeMax: boolean; applicationDeadline: boolean } {
  const time = (d: Date | null | undefined) => (d ? d.getTime() : null);
  return {
    vendorFeeMin:
      sent("vendorFeeMin") && (next.vendorFeeMinCents ?? null) !== existing.vendorFeeMinCents,
    vendorFeeMax:
      sent("vendorFeeMax") && (next.vendorFeeMaxCents ?? null) !== existing.vendorFeeMaxCents,
    applicationDeadline:
      sent("applicationDeadline") &&
      time(next.applicationDeadline) !== time(existing.applicationDeadline),
  };
}

/**
 * Insert the rows, first marking any prior ACTIVE citation in each row's
 * (event, field, year IS NULL) bucket as `superseded`, the rule `update_event`
 * applies. Sequential statements, no `db.batch` (route test DBs lack it).
 */
export async function writeVendorCitationsSuperseding(db: Db, rows: NewCitation[]): Promise<void> {
  for (const row of rows) {
    await db
      .update(eventDataCitations)
      .set({ state: "superseded", updatedAt: row.createdAt ?? new Date() })
      .where(
        and(
          citationSupersedeScope(row.eventId, row.fieldName, null),
          eq(eventDataCitations.state, "active")
        )
      );
  }
  if (rows.length > 0) await db.insert(eventDataCitations).values(rows);
}

/**
 * Build and write the citations for what a promoter route just stored.
 * Best-effort, like the suggest-event route: the event row is already durable,
 * a failure is logged at error level, and the vendor-field-citations probe is
 * what notices a value left uncited.
 */
export async function citePromoterVendorFields(
  db: Db,
  values: PromoterVendorValues
): Promise<void> {
  const rows = buildPromoterVendorCitations(values);
  if (rows.length === 0) return;
  try {
    await writeVendorCitationsSuperseding(db, rows);
  } catch (err) {
    await logError(db, {
      source: `api/promoter/${values.route}:vendor-citations`,
      message: "vendor fee/deadline citation insert failed",
      error: err,
      context: { eventId: values.eventId, fields: rows.map((r) => r.fieldName) },
    }).catch(() => {});
  }
}

/**
 * OPE-2024 — the organizer is also the source of the DATES it enters.
 *
 * Both promoter create routes store `dates_confirmed = true` (OPE-433: a
 * promoter entering its own event is the strongest provenance we have), but
 * nothing recorded that provenance. So the row looked exactly like a date nobody
 * vouched for: it counted in the "confirmed with no citation" alert, and the
 * daily uncited-confirmed sweep would unset it.
 *
 * Same shape as the vendor fields above: `user_submitted`, named after the
 * promoter, at `submission://promoter-portal/<eventId>`. That source type does
 * NOT qualify under the OPE-1200 write gate, deliberately, so an operator still
 * can't mark other people's events confirmed on the strength of it. It only
 * records that the organizer stated these dates.
 */
export interface PromoterDateValues {
  eventId: string;
  promoterName: string | null | undefined;
  userId: string | null | undefined;
  route: "events" | "draft";
  /** Only the dates this write stored; pass null to skip a field. */
  startDate: Date | null;
  endDate: Date | null;
  /**
   * OPE-2054 (item 5) — date fields this write CLEARED to null. Their active
   * citation is superseded with no replacement, so provenance stops naming a
   * date the row no longer stores.
   */
  cleared?: Array<"start_date" | "end_date">;
  now: Date;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

export function buildPromoterDateCitations(v: PromoterDateValues): NewCitation[] {
  const sourceUrl = submissionCitationSourceUrl(v.eventId, null, PROMOTER_PORTAL_CHANNEL);
  const fields: Array<{ fieldName: string; value: string }> = [];
  if (v.startDate) fields.push({ fieldName: "start_date", value: ymd(v.startDate) });
  if (v.endDate) fields.push({ fieldName: "end_date", value: ymd(v.endDate) });
  return fields.map((f) => ({
    id: crypto.randomUUID(),
    eventId: v.eventId,
    fieldName: f.fieldName,
    value: f.value,
    year: null,
    sourceUrl,
    sourceName: v.promoterName ?? null,
    sourceType: "user_submitted" as const,
    state: "active" as const,
    notes: `Dates entered by the organizer via the promoter portal (api/promoter/${v.route}).`,
    createdBy: v.userId || null,
    createdAt: v.now,
  }));
}

/**
 * OPE-2054 (item 3) — the date citation statements, UNEXECUTED, for the caller
 * to put in the SAME `db.batch` as its event INSERT/UPDATE.
 *
 * This used to be `citePromoterDates`, awaited after the event write and
 * best-effort: a failed insert was logged and the event stayed stored with
 * `dates_confirmed = true` and no date citation — the exact row OPE-2024's
 * uncited sweep downgrades once it goes live. In one batch (D1 runs a batch as
 * one transaction) the event and its citation land together or not at all, and
 * a failure surfaces as a failed save the organizer can retry.
 *
 * For each cited or cleared field: supersede the prior ACTIVE citation (same
 * scope as `writeVendorCitationsSuperseding`), then one INSERT of the new rows.
 * Returns [] when there is nothing to write.
 */
export function promoterDateCitationStatements(db: Db, values: PromoterDateValues) {
  const rows = buildPromoterDateCitations(values);
  const fields = [...rows.map((r) => r.fieldName), ...(values.cleared ?? [])];
  const supersede = fields.map((fieldName) =>
    db
      .update(eventDataCitations)
      .set({ state: "superseded", updatedAt: values.now })
      .where(
        and(
          citationSupersedeScope(values.eventId, fieldName, null),
          eq(eventDataCitations.state, "active")
        )
      )
  );
  return rows.length > 0 ? [...supersede, db.insert(eventDataCitations).values(rows)] : supersede;
}
