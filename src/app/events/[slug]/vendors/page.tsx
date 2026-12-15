"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { Store, Search, Grid, List, ArrowLeft, CheckCircle } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ItemListSchema } from "@/components/seo/ItemListSchema";

interface Vendor {
  id: string;
  businessName: string;
  /** EH2.1 brand display override; null falls back to businessName. */
  displayName?: string | null;
  slug: string;
  vendorType: string | null;
  logoUrl: string | null;
  description: string | null;
  verified: boolean;
  products: string[];
  /** OPE-1805 — listed by the organizer, not yet confirmed for this edition. */
  tentative?: boolean;
}

// Kept in sync with TENTATIVE_VENDOR_NOTE in src/lib/vendor-status.ts (that
// module imports server-only Drizzle code, so this client page can't import it).
const TENTATIVE_NOTE = "Tentative: listed by the organizer but not yet confirmed for this year.";

interface EventInfo {
  id: string;
  name: string;
  slug: string;
}

export default function EventVendorsPage() {
  const params = useParams();
  const slug = params.slug as string;

  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [eventInfo, setEventInfo] = useState<EventInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedType, setSelectedType] = useState<string>("all");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");

  useEffect(() => {
    fetchVendors();
  }, [slug]);

  const fetchVendors = async () => {
    try {
      const res = await fetch(`/api/events/${slug}/vendors`);
      if (res.ok) {
        const data = (await res.json()) as { vendors?: Vendor[]; event?: EventInfo | null };
        setVendors(data.vendors || []);
        setEventInfo(data.event || null);
      }
    } catch (error) {
      console.error("Failed to fetch vendors:", error);
    } finally {
      setLoading(false);
    }
  };

  // Get unique vendor types for filter
  const vendorTypes = Array.from(
    new Set(vendors.map((v) => v.vendorType).filter(Boolean))
  ) as string[];

  // Filter vendors
  const filteredVendors = vendors.filter((vendor) => {
    // EH2.1 — search matches against either business_name or the brand
    // display_name override so a user typing the brand surface ("LeafFilter")
    // finds the office even when only the override stores the surface.
    const q = searchQuery.toLowerCase();
    const matchesSearch =
      vendor.businessName.toLowerCase().includes(q) ||
      vendor.displayName?.toLowerCase().includes(q) ||
      vendor.vendorType?.toLowerCase().includes(q) ||
      vendor.description?.toLowerCase().includes(q);
    const matchesType = selectedType === "all" || vendor.vendorType === selectedType;
    return matchesSearch && matchesType;
  });

  if (loading) {
    return (
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-8">
        <div className="animate-pulse space-y-4">
          <div className="h-8 bg-muted rounded w-1/4"></div>
          <div className="h-12 bg-muted rounded"></div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {[...Array(6)].map((_, i) => (
              <div key={i} className="h-48 bg-muted rounded"></div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-8">
      {eventInfo && vendors.some((v) => !v.tentative) && (
        <ItemListSchema
          name={`Vendors at ${eventInfo.name}`}
          description={`Vendors participating in ${eventInfo.name}`}
          // OPE-1805 — tentative exhibitors are shown, but never asserted
          // as participants in structured data.
          items={vendors
            .filter((vendor) => !vendor.tentative)
            .map((vendor) => ({
              name: vendor.displayName ?? vendor.businessName,
              url: `https://meetmeatthefair.com/vendors/${vendor.slug}`,
              image: vendor.logoUrl,
            }))}
        />
      )}
      {/* Header */}
      <div className="mb-8">
        <Link
          href={`/events/${slug}`}
          className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-navy mb-4"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Event
        </Link>
        <h1 className="text-3xl font-bold text-foreground">
          Vendors at {eventInfo?.name || "Event"}
        </h1>
        <p className="mt-2 text-muted-foreground">
          {vendors.length} vendor{vendors.length !== 1 ? "s" : ""} participating
        </p>
        {vendors.some((v) => v.tentative) && (
          <p className="mt-1 text-sm text-muted-foreground">{TENTATIVE_NOTE}</p>
        )}
      </div>

      {/* Filters */}
      <div className="mb-6 flex flex-col sm:flex-row gap-4">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-muted-foreground" />
          <input
            type="text"
            placeholder="Search vendors..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-10 pr-4 py-2 border border-border rounded-lg focus:ring-2 focus:ring-royal focus:border-royal"
          />
        </div>
        <select
          value={selectedType}
          onChange={(e) => setSelectedType(e.target.value)}
          className="px-4 py-2 border border-border rounded-lg focus:ring-2 focus:ring-royal focus:border-royal"
        >
          <option value="all">All Types</option>
          {vendorTypes.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
        <div className="flex gap-1 border border-border rounded-lg p-1">
          <button
            onClick={() => setViewMode("grid")}
            className={`p-2 rounded ${
              viewMode === "grid"
                ? "bg-amber-light text-amber-bg-fg"
                : "text-muted-foreground hover:bg-muted"
            }`}
            aria-label="Grid view"
          >
            <Grid className="w-5 h-5" />
          </button>
          <button
            onClick={() => setViewMode("list")}
            className={`p-2 rounded ${
              viewMode === "list"
                ? "bg-amber-light text-amber-bg-fg"
                : "text-muted-foreground hover:bg-muted"
            }`}
            aria-label="List view"
          >
            <List className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Results */}
      {filteredVendors.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <Store className="w-12 h-12 text-muted-foreground mx-auto mb-4" />
            <h3 className="text-lg font-medium text-foreground">No vendors found</h3>
            <p className="mt-1 text-muted-foreground">
              Try adjusting your search or filter criteria
            </p>
          </CardContent>
        </Card>
      ) : viewMode === "grid" ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
          {filteredVendors.map((vendor) => (
            <Link key={vendor.id} href={`/vendors/${vendor.slug}`}>
              <Card className="h-full hover:shadow-lg transition-shadow">
                <CardContent className="p-6">
                  <div className="flex items-start gap-4">
                    <div className="w-16 h-16 rounded-lg bg-muted flex items-center justify-center flex-shrink-0">
                      {vendor.logoUrl ? (
                        <img
                          src={vendor.logoUrl}
                          alt={vendor.displayName ?? vendor.businessName}
                          className="w-16 h-16 rounded-lg object-cover"
                        />
                      ) : (
                        <Store className="w-8 h-8 text-muted-foreground" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <h3 className="font-semibold text-foreground truncate">
                          {vendor.displayName ?? vendor.businessName}
                        </h3>
                        {vendor.verified && (
                          <CheckCircle className="w-4 h-4 text-royal flex-shrink-0" />
                        )}
                        {vendor.tentative && <Badge variant="info">Tentative</Badge>}
                      </div>
                      {vendor.vendorType && (
                        <Badge variant="default" className="mt-1">
                          {vendor.vendorType}
                        </Badge>
                      )}
                    </div>
                  </div>
                  {vendor.description && (
                    <p className="mt-3 text-sm text-muted-foreground line-clamp-2">
                      {vendor.description}
                    </p>
                  )}
                  {vendor.products && vendor.products.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-1">
                      {vendor.products.slice(0, 3).map((product) => (
                        <span
                          key={product}
                          className="px-2 py-0.5 bg-muted text-muted-foreground text-xs rounded"
                        >
                          {product}
                        </span>
                      ))}
                      {vendor.products.length > 3 && (
                        <span className="px-2 py-0.5 text-muted-foreground text-xs">
                          +{vendor.products.length - 3} more
                        </span>
                      )}
                    </div>
                  )}
                </CardContent>
              </Card>
            </Link>
          ))}
        </div>
      ) : (
        <div className="space-y-4">
          {filteredVendors.map((vendor) => (
            <Link key={vendor.id} href={`/vendors/${vendor.slug}`}>
              <Card className="hover:shadow-md transition-shadow">
                <CardContent className="p-4 flex items-center gap-4">
                  <div className="w-16 h-16 rounded-lg bg-muted flex items-center justify-center flex-shrink-0">
                    {vendor.logoUrl ? (
                      <img
                        src={vendor.logoUrl}
                        alt={vendor.businessName}
                        className="w-16 h-16 rounded-lg object-cover"
                      />
                    ) : (
                      <Store className="w-8 h-8 text-muted-foreground" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="font-semibold text-foreground">
                        {vendor.displayName ?? vendor.businessName}
                      </h3>
                      {vendor.verified && <CheckCircle className="w-4 h-4 text-royal" />}
                      {vendor.tentative && <Badge variant="info">Tentative</Badge>}
                      {vendor.vendorType && <Badge variant="default">{vendor.vendorType}</Badge>}
                    </div>
                    {vendor.description && (
                      <p className="mt-1 text-sm text-muted-foreground line-clamp-1">
                        {vendor.description}
                      </p>
                    )}
                    {vendor.products && vendor.products.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {vendor.products.slice(0, 5).map((product) => (
                          <span
                            key={product}
                            className="px-2 py-0.5 bg-muted text-muted-foreground text-xs rounded"
                          >
                            {product}
                          </span>
                        ))}
                        {vendor.products.length > 5 && (
                          <span className="px-2 py-0.5 text-muted-foreground text-xs">
                            +{vendor.products.length - 5} more
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
