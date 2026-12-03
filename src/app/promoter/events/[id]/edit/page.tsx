import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { requireRole } from "@/lib/require-role";
import { getCloudflareDb } from "@/lib/cloudflare";
import { loadPromoterListing } from "@/lib/listing-edits";
import { ListingEditForm } from "./listing-edit-form";

/** OPE-1560 — the promoter proposes changes to its OWN listing; an admin approves them. */
export default async function PromoterListingEditPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  // OPE-1397 — the role guard is the first statement, before any read.
  const session = await requireRole("PROMOTER", "/promoter/events");
  const { id } = await params;
  const listing = await loadPromoterListing(getCloudflareDb(), session.user.id, id);
  if (!listing) notFound();

  return (
    <div className="max-w-2xl space-y-6">
      <Link
        href="/promoter/events"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="w-4 h-4" /> My Events
      </Link>
      <div>
        <h1 className="text-2xl font-bold text-foreground">Edit event</h1>
        <p className="text-muted-foreground">{listing.view.name}</p>
      </div>
      <p className="text-sm text-muted-foreground">
        We review changes before they appear on the site. Booth fees, deadlines and vendor
        categories are on the{" "}
        <Link href={`/promoter/events/${id}/vendor-call`} className="underline">
          vendor call
        </Link>{" "}
        page.
      </p>
      <ListingEditForm initial={listing.view} />
    </div>
  );
}
