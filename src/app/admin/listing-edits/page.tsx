/**
 * OPE-1560 — edits organizers have proposed to their listings. Each row compares
 * the listing as it is NOW with what was proposed; nothing changes until approved.
 */
import Link from "next/link";
import { asc, eq, inArray } from "drizzle-orm";
import { chunkedInArray } from "@takemetothefair/utils";
import { ListingEditActions } from "@/components/admin/ListingEditActions";
import { Card, CardContent } from "@/components/ui/card";
import { getCloudflareDb } from "@/lib/cloudflare";
import { eventEditProposals, promoters, users, venues } from "@/lib/db/schema";
import { loadListing, type ListingChanges, type ListingDay } from "@/lib/listing-edits";
import { requireAdmin } from "@/lib/require-admin";
import { formatDate } from "@/lib/utils";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

const LABELS: Record<keyof ListingChanges, string> = {
  name: "Name",
  description: "Description",
  startDate: "First day",
  endDate: "Last day",
  venueId: "Venue",
  stateCode: "State",
  ticketUrl: "Ticket / website link",
  imageUrl: "Image link",
  eventDays: "Hours",
  promoterId: "Organizer (claim)",
};

const dayText = (d: ListingDay) =>
  `${d.date} ${d.closed ? "closed" : `${d.openTime ?? "?"}–${d.closeTime ?? "?"}`}${
    d.vendorOnly ? " (vendors only)" : ""
  }${d.notes ? ` · ${d.notes}` : ""}`;

export default async function AdminListingEditsPage() {
  await requireAdmin();
  const db = getCloudflareDb();
  const rows = await db
    .select({
      id: eventEditProposals.id,
      eventId: eventEditProposals.eventId,
      source: eventEditProposals.source,
      changes: eventEditProposals.changes,
      note: eventEditProposals.note,
      createdAt: eventEditProposals.createdAt,
      submitter: users.email,
    })
    .from(eventEditProposals)
    .leftJoin(users, eq(eventEditProposals.submittedBy, users.id))
    .where(eq(eventEditProposals.decision, "pending"))
    .orderBy(asc(eventEditProposals.createdAt))
    .limit(PAGE_SIZE);

  const proposals = await Promise.all(
    rows.map(async (r) => ({
      ...r,
      changes: JSON.parse(r.changes) as ListingChanges,
      listing: await loadListing(db, r.eventId),
    }))
  );
  const venueIds = proposals.flatMap((p) =>
    p.changes.venueId ? [p.changes.venueId, p.listing?.fields.venueId ?? ""].filter(Boolean) : []
  );
  const venueRows = await chunkedInArray([...new Set(venueIds)], (batch) =>
    db
      .select({ id: venues.id, name: venues.name, city: venues.city, state: venues.state })
      .from(venues)
      .where(inArray(venues.id, batch))
  );
  const promoterIds = proposals.flatMap((p) => p.changes.promoterId ?? []);
  const promoterRows = await chunkedInArray([...new Set(promoterIds)], (batch) =>
    db
      .select({ id: promoters.id, name: promoters.companyName })
      .from(promoters)
      .where(inArray(promoters.id, batch))
  );
  const promoterName = new Map(promoterRows.map((r) => [r.id, r.name]));
  const venueName = new Map(venueRows.map((v) => [v.id, `${v.name}, ${v.city} ${v.state}`]));
  const show = (key: keyof ListingChanges, value: unknown): string => {
    if (Array.isArray(value)) return value.length ? value.map(dayText).join("\n") : "none";
    if (value == null || value === "") return "none";
    if (key === "promoterId") return promoterName.get(String(value)) ?? String(value);
    return key === "venueId" ? (venueName.get(String(value)) ?? String(value)) : String(value);
  };

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      <header>
        <h1 className="text-2xl font-bold text-foreground">Listing edits</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Changes organizers have sent for their own listings. <strong>Approve</strong> applies them
          as an admin edit. <strong>Reject</strong> changes nothing. Your note is shown to the
          promoter. Neither sends email.
        </p>
      </header>
      {proposals.length === 0 ? (
        <Card>
          <CardContent className="p-6 text-sm text-muted-foreground">
            No listing edits are waiting.
          </CardContent>
        </Card>
      ) : (
        <ul className="space-y-3">
          {proposals.map((p) => (
            <li key={p.id}>
              <Card>
                <CardContent className="p-4 space-y-3">
                  <div>
                    <Link
                      prefetch={false}
                      href={`/admin/events/${p.eventId}/edit`}
                      className="font-semibold text-foreground underline"
                    >
                      {p.listing?.fields.name ?? "Merged into another listing"}
                    </Link>
                    <p className="text-sm text-muted-foreground">
                      {p.listing?.status} ·{" "}
                      {p.source === "promoter_portal"
                        ? `promoter ${p.submitter ?? ""}`
                        : "correction link (no account)"}{" "}
                      · {formatDate(p.createdAt)}
                    </p>
                  </div>
                  {Object.keys(p.changes).length > 0 ? (
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="text-left text-muted-foreground">
                          <tr>
                            <th className="pr-4 font-medium">Field</th>
                            <th className="pr-4 font-medium">Now</th>
                            <th className="font-medium">Proposed</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(Object.keys(p.changes) as (keyof ListingChanges)[]).map((key) => (
                            <tr key={key} className="border-t border-border align-top">
                              <td className="py-2 pr-4 whitespace-nowrap">{LABELS[key]}</td>
                              <td className="py-2 pr-4 whitespace-pre-wrap break-words text-muted-foreground">
                                {key === "promoterId"
                                  ? "Community Suggestions"
                                  : show(key, p.listing?.fields[key])}
                              </td>
                              <td className="py-2 whitespace-pre-wrap break-words">
                                {show(key, p.changes[key])}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                  {p.note ? (
                    <p className="text-sm whitespace-pre-wrap">
                      <strong>Also asked:</strong> {p.note}
                    </p>
                  ) : null}
                  <ListingEditActions proposalId={p.id} />
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
