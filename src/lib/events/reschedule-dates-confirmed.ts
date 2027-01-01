/**
 * OPE-2024 — the admin lifecycle route's RESCHEDULED branch wrote
 * `dates_confirmed = true` with no gate. This loads what the shared
 * `gateRescheduledDatesConfirmed` rule needs: the event's start_date citations
 * and its promoter's website (OPE-1231: the organizer's own host qualifies even
 * when it is also an aggregator).
 */
import { and, eq } from "drizzle-orm";
import {
  gateRescheduledDatesConfirmed,
  organizerHostsFrom,
  type DatesConfirmedGateResult,
} from "@takemetothefair/utils";
import { eventDataCitations, events, promoters } from "@/lib/db/schema";
import type { getCloudflareDb } from "@/lib/cloudflare";

type Db = ReturnType<typeof getCloudflareDb>;

export async function rescheduledDatesConfirmed(
  db: Db,
  eventId: string,
  newStartDate: Date | null
): Promise<DatesConfirmedGateResult> {
  const citations = await db
    .select({
      fieldName: eventDataCitations.fieldName,
      state: eventDataCitations.state,
      sourceType: eventDataCitations.sourceType,
      sourceUrl: eventDataCitations.sourceUrl,
      value: eventDataCitations.value,
    })
    .from(eventDataCitations)
    .where(
      and(eq(eventDataCitations.eventId, eventId), eq(eventDataCitations.fieldName, "start_date"))
    );
  const [promoter] = await db
    .select({ website: promoters.website })
    .from(events)
    .leftJoin(promoters, eq(promoters.id, events.promoterId))
    .where(eq(events.id, eventId))
    .limit(1);
  return gateRescheduledDatesConfirmed({
    newStartDate,
    citations,
    organizerHosts: organizerHostsFrom([promoter?.website]),
  });
}
