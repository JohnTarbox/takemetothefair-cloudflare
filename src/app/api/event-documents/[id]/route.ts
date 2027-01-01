export const dynamic = "force-dynamic";
/**
 * OPE-1580 — public download of one posted vendor form.
 *
 * Goes through here rather than a CDN URL so that withdrawal and expiry take
 * effect on the next request: the status and expiry are read each time, and
 * nothing is cached. The R2 key is never shown to the visitor.
 *
 * OPE-1989 — the parent event must be publicly visible too
 * (`isPubliclyVisible`: editorial status AND lifecycle). A form on a
 * rejected, pending, merged-away, cancelled or no-show event is a 404 here,
 * the same as the event page itself.
 */
import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import {
  eventDocumentExtension,
  isEventDocumentLive,
  isEventDocumentMimeType,
} from "@takemetothefair/utils";
import { getCloudflareDb, getCloudflareEnv } from "@/lib/cloudflare";
import { eventDocuments, events } from "@/lib/db/schema";
import { isPubliclyVisible } from "@/lib/event-lifecycle";

const NOT_FOUND = () => NextResponse.json({ error: "Not found" }, { status: 404 });

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = getCloudflareDb();
  const [row] = await db
    .select({
      doc: eventDocuments,
      eventStatus: events.status,
      eventLifecycle: events.lifecycleStatus,
    })
    .from(eventDocuments)
    .innerJoin(events, eq(events.id, eventDocuments.eventId))
    .where(eq(eventDocuments.id, id))
    .limit(1);
  const doc = row?.doc;
  if (
    !row ||
    !doc ||
    !isEventDocumentLive(doc) ||
    !isEventDocumentMimeType(doc.mimeType) ||
    !isPubliclyVisible(row.eventStatus, row.eventLifecycle)
  ) {
    return NOT_FOUND();
  }
  const bucket = getCloudflareEnv().VENDOR_ASSETS;
  const object = await bucket?.get(doc.r2Key);
  if (!object) return NOT_FOUND();

  const filename = `${doc.displayName.replace(/[^\w .-]+/g, "_")}.${eventDocumentExtension(doc.mimeType)}`;
  return new NextResponse(object.body, {
    headers: {
      "Content-Type": doc.mimeType,
      "Content-Length": String(doc.sizeBytes),
      "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}
