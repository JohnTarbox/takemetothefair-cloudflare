import {
  sqliteTable,
  text,
  integer,
  real,
  index,
  uniqueIndex,
  primaryKey,
  type AnySQLiteColumn,
} from "drizzle-orm/sqlite-core";
import { relations, sql } from "drizzle-orm";
import type { Slug } from "@takemetothefair/utils";

// Users table
export const users = sqliteTable("users", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash"),
  /**
   * OPE-292 — how this row came to exist.
   *
   * `ingestion` rows are placeholder OWNER accounts minted by the vendor /
   * promoter creation tools (`pending+<slug>@meetmeatthefair.com`). They are
   * correct and intentional — an entity needs an owner — but they are NOT
   * registrations, and they outnumber real people ~32:1 (6,741 of 6,950 as of
   * 2026-08-17). Any metric that counts `users` without excluding them reports
   * roughly 33x the real figure.
   *
   * Before this column the only way to tell them apart was
   * `email LIKE 'pending+%@meetmeatthefair.com'` — a convention nothing
   * enforced and nothing documented as load-bearing. OPE-177 scope #3 (alert on
   * unconfirmed verification emails) would have fired constantly from day one,
   * because placeholders are permanently and correctly `email_verified = NULL`;
   * that was caught by accident rather than by the schema.
   *
   * Defaults to `registration` so a real signup that forgets to set it is
   * counted as a person — the safe direction. A placeholder that forgets is
   * merely miscounted, whereas a person marked `ingestion` would vanish from
   * every user surface.
   */
  origin: text("origin", { enum: ["registration", "ingestion", "invite"] })
    .notNull()
    .default("registration"),
  name: text("name"),
  // Primary role — kept for back-compat with the ~100 existing
  // `session.user.role === X` consumers. The canonical source of truth
  // for "what roles does this user have" is `user_roles` (drizzle/0089),
  // exposed via `session.user.roles[]` and the hasRole() helper. PR 2
  // (planned) will migrate the remaining consumers to use roles[].
  role: text("role", { enum: ["ADMIN", "PROMOTER", "VENDOR", "USER"] })
    .default("USER")
    .notNull(),
  emailVerified: integer("email_verified", { mode: "timestamp" }),
  image: text("image"),
  oauthProvider: text("oauth_provider"),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  /**
   * OPE-1366 — session generation (drizzle/0371). Bumped on an admin role
   * change and on a password reset; web JWTs and MCP OAuth grants carry the
   * value they were minted with and are ended when it no longer matches.
   * Bump with `bumpSessionVersion()` (`session_version + 1`), never an absolute.
   */
  sessionVersion: integer("session_version").notNull().default(0),
});

/**
 * Many-to-many role grants. A user can hold multiple roles
 * (e.g., VENDOR + PROMOTER for someone who runs a craft business AND
 * organizes a small show). Backfilled from users.role 1:1 in
 * drizzle/0089 so every existing user starts with exactly one grant
 * matching their primary role.
 *
 * Granting paths:
 *  - Email-match self-service claim: when a verified user clicks
 *    "Claim this listing" and the entity's contact_email matches
 *    their own, the claim API writes both the entity update AND a
 *    user_roles row for the corresponding role.
 *  - Admin override: planned MCP `set_user_roles` tool for cases
 *    self-service doesn't cover.
 *
 * UNIQUE(user_id, role) makes re-grants idempotent. CASCADE on
 * user_id deletion wipes the grants; SET NULL on granted_by keeps
 * the audit row when the granter is deleted.
 */
export const userRoles = sqliteTable(
  "user_roles",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["USER", "VENDOR", "PROMOTER", "ADMIN"] }).notNull(),
    grantedAt: integer("granted_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    grantedBy: text("granted_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => ({
    // OPE-1121 phase 1 — FK child columns with no index; every parent delete/merge scanned these.
    userRolesGrantedByIdx: index("idx_user_roles_granted_by").on(t.grantedBy),
    uniqueUserRole: uniqueIndex("user_roles_user_role_unique").on(t.userId, t.role),
    userIdIdx: index("idx_user_roles_user_id").on(t.userId),
    roleIdx: index("idx_user_roles_role").on(t.role),
  })
);

// Venues table
export const venues = sqliteTable(
  "venues",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text("name").notNull(),
    slug: text("slug").$type<Slug>().notNull().unique(),
    address: text("address").notNull(),
    city: text("city").notNull(),
    state: text("state").notNull(),
    zip: text("zip").notNull(),
    /** OPE-425 — resolved canonical municipality (drizzle/0207). Nullable and
     *  backfilled by alias match; the rows that do NOT resolve are the report
     *  that feeds OPE-421 (`city` holding a venue name rather than a town).
     *  Prefer this over the free-text `city` for any grouping, coverage
     *  denominator or region facet. */
    locationId: text("location_id"),
    /**
     * HOW `locationId` was resolved (OPE-425 review finding 2).
     *
     * The first backfill matched on name only, so "unmatched" conflated two
     * very different things: a venue whose `city` is genuinely junk (a real
     * OPE-421 defect), and a venue whose city string simply did not match (a
     * limitation of the join wearing a defect's clothes). The live specimen was
     * `MA | Cape Cod` — offered as proof the report worked, while carrying
     * coordinates that land squarely in Barnstable County.
     *
     * `exact` | `alias` | `coordinates` | NULL (unmatched). With this recorded,
     * "unmatched" means we have NEITHER a usable name NOR a usable point, which
     * is the thing actually worth a human's attention.
     */
    locationMatchedBy: text("location_matched_by"),
    /**
     * OPE-425 review finding 9 — how far the `coordinates` match reached, in km.
     *
     * Set only when `locationMatchedBy = 'coordinates'`. The centroid match is
     * bounded at ~25 km and is deliberately labelled an approximation, but
     * without the distance a 200 m match and a 22 km guess are the same row: an
     * identical positive `coordinates` result with nothing to separate them.
     *
     * Captured at WRITE time because that is the only moment it is known — it is
     * the loader's ORDER BY key. Re-deriving it afterwards would measure against
     * whatever `locations` holds then, which answers a different question.
     *
     * NULL for exact/alias matches: they have no distance, and a 0 would read as
     * "perfect" rather than "not applicable".
     */
    locationMatchKm: real("location_match_km"),
    latitude: real("latitude"),
    longitude: real("longitude"),
    // OPE-408 (drizzle/0353) — the nightly geocode sweep re-asked the same 45
    // refused venues every night, wrote nothing, and paid for each lookup. The
    // gate's answer is deterministic for an unchanged record, so after
    // GEOCODE_PARK_AFTER refusals the sweep parks a venue until its record is
    // edited (updated_at > geocode_last_refused_at). Written with RAW SQL only:
    // through Drizzle, `$onUpdateFn` would stamp updated_at — moving the ETag
    // and sitemap lastmod nightly (the #819 class) and un-parking it at once.
    geocodeRefusals: integer("geocode_refusals").notNull().default(0),
    geocodeLastRefusedAt: integer("geocode_last_refused_at", { mode: "timestamp" }),
    capacity: integer("capacity"),
    amenities: text("amenities").default("[]"),
    contactEmail: text("contact_email"),
    contactPhone: text("contact_phone"),
    website: text("website"),
    description: text("description"),
    // OPE-1061 (drizzle/0296) — the VENUE's own pet policy. Never displayed
    // as, merged into, or defaulted onto an event's answer. One labelled
    // exception (OPE-1479): the event page's Visiting box shows it as
    // "At this venue: …" when the event's own value is UNSET.
    petFriendly: text("pet_friendly", { enum: ["UNSET", "YES", "NO", "NOT_PUBLISHED"] })
      .notNull()
      .default("UNSET"),
    imageUrl: text("image_url"),
    googlePlaceId: text("google_place_id"),
    googleMapsUrl: text("google_maps_url"),
    openingHours: text("opening_hours"),
    googleRating: real("google_rating"),
    googleRatingCount: integer("google_rating_count"),
    googleTypes: text("google_types"),
    accessibility: text("accessibility"),
    parking: text("parking"),
    /**
     * OPE-1180 — FORMER = was a venue, no longer is (a closed fairground).
     * INACTIVE stays the hidden merge tombstone. Every public reader filters
     * `status = 'ACTIVE'`, so FORMER is not served until OPE-1181 ships its page.
     * (Not "HISTORIC": that collides with NRHP-listed venues still in use.)
     */
    status: text("status", { enum: ["ACTIVE", "INACTIVE", "FORMER"] })
      .default("ACTIVE")
      .notNull(),
    // OPE-1180 (drizzle/0333) — when the site was used as a venue, as EDTF
    // strings ("1866", "1881~", "195X"). `use_ended_*` are the derived UTC
    // bounds of `use_ended_edtf`, epoch seconds, read by the event date guard.
    // A FORMER venue requires use_ended_edtf (validateVenueLifecycle).
    useStartedEdtf: text("use_started_edtf"),
    useEndedEdtf: text("use_ended_edtf"),
    useEndedEarliest: integer("use_ended_earliest", { mode: "timestamp" }),
    useEndedLatest: integer("use_ended_latest", { mode: "timestamp" }),
    currentState: text("current_state", {
      enum: ["REPURPOSED", "VACANT", "DEMOLISHED", "UNKNOWN"],
    }),
    currentUse: text("current_use"),
    /** Optional authority ids — allowed on ANY venue, not only FORMER. */
    wikidataQid: text("wikidata_qid"),
    nrhpRef: text("nrhp_ref"),
    // Cross-zone columns (drizzle/0112, P3a — 2026-06-06). Every existing
    // venue row defaults to US-Eastern via the migration's NOT NULL DEFAULT
    // clauses, so this is zero-behavior-change at deploy. Phase 3b will
    // thread these per-row values through the helper call sites; today
    // they're capability-only.
    timezone: text("timezone").default("America/New_York").notNull(), // IANA zone
    locale: text("locale").default("en-US").notNull(), // BCP 47 locale tag
    country: text("country").default("US").notNull(), // ISO 3166-1 alpha-2
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    /**
     * OPE-332 — `$onUpdateFn` is what makes this column trustworthy as an HTTP
     * validator. Before it, updated_at was set only where a writer remembered:
     * an audit found 36/58 event updates, 26/31 vendor, 16/17 promoter and 10/11
     * venue updates never touched it — including imageUrl, venueId and geocode
     * writes, all of which change the rendered page. A 304 built on that would
     * have told Google "unchanged" after a hero image swap.
     *
     * Fixing the ~100 call sites would have fixed today and started rotting
     * immediately. This fixes the type: every Drizzle update bumps it, and a
     * future writer cannot forget. The one deliberate exception is the view-count
     * increment, which goes through raw SQL precisely so page views don't
     * invalidate the validator — see event-detail-data.ts.
     *
     * Fails safe in the right direction: an unnecessary bump costs one extra 200,
     * a missed bump would serve stale content as fresh.
     */
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
    // IMG1 §1b Phase 1 (2026-06-08) — per-image focal-point override.
    // Range 0.0–1.0 (0,0 = top-left, 1,1 = bottom-right). Default 0.5/0.5
    // = center, matching the pre-IMG1 dumb-crop behavior. Consumed by
    // cdnImage() as `gravity=${x}x${y}` when non-default.
    imageFocalX: real("image_focal_x").notNull().default(0.5),
    imageFocalY: real("image_focal_y").notNull().default(0.5),
  },
  (table) => [
    index("idx_venues_status").on(table.status),
    // Partial UNIQUE index from drizzle/0016 — multiple venues CAN have NULL
    // google_place_id (optional field), but if a venue has one it must be
    // unique. Same partial-index pattern as uq_inbound_emails_message_id.
    uniqueIndex("idx_venues_google_place_id_unique")
      .on(table.googlePlaceId)
      .where(sql`${table.googlePlaceId} IS NOT NULL`),
  ]
);

// Promoters table
export const promoters = sqliteTable(
  "promoters",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .unique()
      .references(() => users.id, { onDelete: "set null" }),
    companyName: text("company_name").notNull(),
    slug: text("slug").$type<Slug>().notNull().unique(),
    description: text("description"),
    website: text("website"),
    socialLinks: text("social_links"),
    logoUrl: text("logo_url"),
    // OPE-34 (drizzle/0138, 2026-06-30) — full-bleed hero/banner for the promoter
    // detail page, distinct from the small square `logo_url`. Rendered object-cover
    // with focal-point crop (image_focal_x/y below). NULL = no hero band.
    heroImageUrl: text("hero_image_url"),
    city: text("city"),
    state: text("state"),
    contactEmail: text("contact_email"),
    contactPhone: text("contact_phone"),
    verified: integer("verified", { mode: "boolean" }).default(false),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    /**
     * OPE-332 — `$onUpdateFn` is what makes this column trustworthy as an HTTP
     * validator. Before it, updated_at was set only where a writer remembered:
     * an audit found 36/58 event updates, 26/31 vendor, 16/17 promoter and 10/11
     * venue updates never touched it — including imageUrl, venueId and geocode
     * writes, all of which change the rendered page. A 304 built on that would
     * have told Google "unchanged" after a hero image swap.
     *
     * Fixing the ~100 call sites would have fixed today and started rotting
     * immediately. This fixes the type: every Drizzle update bumps it, and a
     * future writer cannot forget. The one deliberate exception is the view-count
     * increment, which goes through raw SQL precisely so page views don't
     * invalidate the validator — see event-detail-data.ts.
     *
     * Fails safe in the right direction: an unnecessary bump costs one extra 200,
     * a missed bump would serve stale content as fresh.
     */
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
    // IMG1 §1b Phase 1 — focal point for crops. Applies to both logo_url and the
    // OPE-34 hero_image_url (operators may want focal-point on wide hero uploads).
    imageFocalX: real("image_focal_x").notNull().default(0.5),
    imageFocalY: real("image_focal_y").notNull().default(0.5),
    // OPE-31 (drizzle/0139, 2026-06-30) — producer-wide roster-publishing behavior.
    //   NULL  = unknown / not assessed (default; events research as NEEDS_RESEARCH)
    //   true  = this producer publishes exhibitor rosters (research normally)
    //   false = this producer NEVER publishes a public roster — the occurred-sweep
    //           auto-sets its events to NO_PUBLIC_LIST instead of NEEDS_RESEARCH,
    //           so research passes stop grinding the same producer-wide dead-end.
    vendorRosterPublishesLists: integer("vendor_roster_publishes_lists", { mode: "boolean" }),
    // OPE-35 (drizzle/0140, 2026-07-01) — promoter-enrichment rails, the promoter
    // analog of the vendor-roster rails. NULL enrichment_status = never assessed.
    // Set by the create/update enqueue hook (computePromoterEnrichment): website
    // present + any target field empty → NEEDS_ENRICHMENT. IN_PROGRESS/BLOCKED are
    // agent/operator-owned; ENRICHED/NO_SOURCE are derived-terminal.
    enrichmentStatus: text("enrichment_status", {
      enum: ["NEEDS_ENRICHMENT", "IN_PROGRESS", "ENRICHED", "NO_SOURCE", "BLOCKED", "EXHAUSTED"],
    }),
    // JSON snapshot of which target fields are filled: {hero,logo,description,socials,contact}.
    enrichmentCoverage: text("enrichment_coverage"),
    // OPE-962 (drizzle/0283) — consecutive successful fetches (dry-run or live)
    // that staged ZERO candidates. TELEMETRY ONLY since OPE-1279: it never
    // exhausted a row in prod, because a site re-proposing the same logo/phone
    // every run reset it. EXHAUSTED is decided by enrichmentEmptyAttempts.
    enrichmentZeroYieldStreak: integer("enrichment_zero_yield_streak").notNull().default(0),
    // OPE-1279 (drizzle/0365) — consecutive LIVE (dry_run=false) attempts that
    // applied no field AND staged no NEW candidate (a (field, value) this
    // promoter never had a candidate row for). Reset to 0 by any applied field
    // or new candidate, by a website change, and by update_promoter
    // requeue_enrichment. At PROMOTER_ENRICHMENT_EXHAUST_AFTER → EXHAUSTED.
    enrichmentEmptyAttempts: integer("enrichment_empty_attempts").notNull().default(0),
    /**
     * When a render last WROTE a field to this row. NOT "when did we last look".
     *
     * OPE-496 — these two columns are one word apart and mean different things,
     * and the drain lane keyed its recency filter on this one. It is NULL for 91%
     * of promoters (including 51 of 56 ENRICHED) precisely because most renders
     * find nothing to write, so the filter excluded almost nothing and the same
     * top-25 were re-rendered daily — ~2 promoters/day of real progress against a
     * 485-deep queue, with every call still returning success.
     *
     * A recency filter wants `enrichmentAttemptedAt` below. Use
     * `list_promoter_enrichment_queue`, which keys on the right one.
     */
    lastEnrichedAt: integer("last_enriched_at", { mode: "timestamp" }),
    // Why a NEEDS_ENRICHMENT promoter can't be drained; set alongside BLOCKED.
    enrichmentBlockedReason: text("enrichment_blocked_reason", {
      enum: ["js_gated", "host_gated", "parked", "hijacked", "no_image", "stale", "rate_limited"],
    }),
    // OPE-36 (drizzle/0141) — last time the pre-extraction job tried this promoter
    // (success OR fail). The nightly selector prefers never-attempted, then stale.
    /**
     * When a render last LOOKED at this row, whether or not it wrote anything.
     *
     * This is the column a recency / "don't re-research yet" filter wants — it is
     * populated 485/485 across the NEEDS_ENRICHMENT queue and 28/28 for BLOCKED.
     * See the OPE-496 note on `lastEnrichedAt` for what happens when the two are
     * confused.
     */
    enrichmentAttemptedAt: integer("enrichment_attempted_at", { mode: "timestamp" }),
    // OPE-63 (drizzle/0144, 2026-07-02) — promoter claim state, parity with the
    // vendors.claimed/claimedAt/claimedBy trio (see vendors table). `claimed` =
    // a user has confirmed ownership of this promoter (drives the claim program +
    // the PROMOTER role grant). Distinct from `user_id`, which merely links an
    // owning account. Set by approvePromoterClaim (OPE-63) / the claim wizard.
    claimed: integer("claimed", { mode: "boolean" }).notNull().default(false),
    claimedAt: integer("claimed_at", { mode: "timestamp" }),
    claimedBy: text("claimed_by").references(() => users.id, { onDelete: "set null" }),
    // OPE-1682 (drizzle/0432) — the promoter opts in to listing its camps and
    // workshops from its own feed, which the kids'-program rules otherwise drop.
    // Applies ONLY while the promoter is registered (claimed + user_id) — John's
    // ruling 2026-11-18; see campsWorkshopsOptInActive in @takemetothefair/utils/feeds.
    includeCampsWorkshops: integer("include_camps_workshops", { mode: "boolean" })
      .notNull()
      .default(false),
    /**
     * OPE-979 (drizzle/0285) — is this business still trading?
     *
     * NULL = never assessed (every row at ship). CEASED means the company closed;
     * `succeededByPromoterId` names who took its shows over, when anyone did. That
     * is deliberately NOT a merge: merge_promoter erases one of two real companies,
     * and the handover is the fact worth keeping.
     *
     * Readers today: the enrichment selector and dispatcher (a CEASED promoter is
     * never re-fetched) and rollover (a CEASED promoter's event is not rolled into
     * next year). Nothing sets it automatically — the url-health closure_notice
     * verdict surfaces a candidate; a person records the status.
     */
    operatingStatus: text("operating_status", {
      enum: ["ACTIVE", "CEASED", "MERGED", "UNKNOWN"],
    }),
    succeededByPromoterId: text("succeeded_by_promoter_id").references(
      (): AnySQLiteColumn => promoters.id,
      { onDelete: "set null" }
    ),
    operatingStatusSourceUrl: text("operating_status_source_url"),
    operatingStatusVerifiedAt: integer("operating_status_verified_at", { mode: "timestamp" }),
  },
  (t) => ({
    // OPE-1121 phase 1 — FK child columns with no index; every parent delete/merge scanned these.
    promotersClaimedByIdx: index("idx_promoters_claimed_by").on(t.claimedBy),
    promotersSucceededByIdx: index("idx_promoters_succeeded_by").on(t.succeededByPromoterId),
  })
);

// Event series — EH3 P0 (drizzle/0127, 2026-06-21). Thin parent table: the
// stable identity + canonical-metadata home for a recurring event. Each `events`
// row is one dated OCCURRENCE under a series (events.series_id) and may override
// these defaults for its specific year. NULL series_id = standalone one-off.
// No reads at P0 — backfill (P1) and the series landing/SEO/tools (P2–P3) ship
// later. See docs/eh3-scoping.md.
export const eventSeries = sqliteTable(
  "event_series",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    // Year-agnostic canonical URL slug (`/events/<canonical_slug>`), e.g.
    // "newport-international-boat-show". Branded Slug per the #120 convention.
    canonicalSlug: text("canonical_slug").$type<Slug>().notNull().unique(),
    name: text("name").notNull(),
    // Series-level defaults; an occurrence may override. Nullable FKs (a default,
    // not a requirement) — unlike events.promoterId which stays NOT NULL.
    venueId: text("venue_id").references(() => venues.id, { onDelete: "set null" }),
    promoterId: text("promoter_id").references(() => promoters.id, { onDelete: "set null" }),
    recurrenceRule: text("recurrence_rule"),
    description: text("description"),
    imageUrl: text("image_url"),
    categories: text("categories").default("[]"),
    tags: text("tags").default("[]"),
    primaryAudience: text("primary_audience", { enum: ["PUBLIC", "TRADE", "MEMBERS"] })
      .notNull()
      .default("PUBLIC"),
    publicAccess: text("public_access", { enum: ["OPEN", "CLOSED"] })
      .notNull()
      .default("OPEN"),
    // OPE-1325 (drizzle/0356) — multi-edition series step 2/5. 'annual' keeps
    // today's /events/<series>/<YYYY> URLs byte-for-byte; 'multi' addresses each
    // occurrence by its stored `events.edition_key`. Set only by the
    // set_series_edition_mode tool (OPE-1327). Nothing reads it before OPE-1326.
    editionMode: text("edition_mode", { enum: ["annual", "multi"] })
      .notNull()
      .default("annual"),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    // OPE-1291 — maintained on every drizzle update, like the entity tables
    // (OPE-332's audit). A series/year page's ETag includes this; without it a
    // series rename would leave the validator unchanged and a 304 would keep a
    // crawler on the old name.
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    index("idx_event_series_venue_id").on(table.venueId),
    index("idx_event_series_promoter_id").on(table.promoterId),
  ]
);

// Events table
export const events = sqliteTable(
  "events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text("name").notNull(),
    slug: text("slug").$type<Slug>().notNull().unique(),
    description: text("description"),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }),
    venueId: text("venue_id").references(() => venues.id, { onDelete: "set null" }),
    // Denormalized from venue.state; required when venueId is null (enforced in validation).
    stateCode: text("state_code"),
    // True for events with no single physical venue (statewide tours, multi-location trails).
    isStatewide: integer("is_statewide", { mode: "boolean" }).notNull().default(false),
    // Calendar date stored at NOON UTC (normalizeEventDate, OPE-307); rendered in
    // America/New_York (OPE-482). Route every write through normalizeEventDate —
    // a local midnight stored as 04:00Z renders a day early in winter (OPE-1011).
    startDate: integer("start_date", { mode: "timestamp" }),
    endDate: integer("end_date", { mode: "timestamp" }),
    publicStartDate: integer("public_start_date", { mode: "timestamp" }),
    publicEndDate: integer("public_end_date", { mode: "timestamp" }),
    /**
     * OPE-433 — defaults to FALSE. Confidence is a claim, and a claim needs a
     * claimant: the writer must state it.
     *
     * The old `DEFAULT true` meant a row asserted confirmed dates simply by
     * existing. Note this was NOT the main source of the 1,245 uncited
     * "confirmed" rows — the bulk importers stated `true` outright, deriving it
     * from `startDate !== null` — but leaving the default permissive keeps the
     * hazard alive for the next writer who forgets.
     *
     * Changing this default does NOT rewrite existing rows, and SQLite keeps
     * the old default on the live table until it is rebuilt; every insert path
     * now names the value explicitly (guarded by
     * scripts/check-events-insert-confidence.ts), so the default is a backstop
     * rather than the mechanism.
     */
    datesConfirmed: integer("dates_confirmed", { mode: "boolean" }).default(false),
    recurrenceRule: text("recurrence_rule"),
    /**
     * OPE-1893 — the recurring schedule in the source's own words, never
     * resolved into dates ("Sundays June 14 – September 27"). Shown on the
     * event page beside the hours. `recurrenceRule` is the machine RRULE.
     */
    scheduleText: text("schedule_text"),
    categories: text("categories").default("[]"),
    tags: text("tags").default("[]"),
    ticketUrl: text("ticket_url"),
    // UNIT: integer cents. Migrated from REAL dollars in 0044. Display
    // converts to dollars via formatPrice() in src/lib/format.ts (divides
    // by 100 at the formatter boundary). Never reintroduce float dollars
    // anywhere — accumulating arithmetic loses precision and breaks any
    // future payment-processing integration.
    ticketPriceMinCents: integer("ticket_price_min_cents"),
    ticketPriceMaxCents: integer("ticket_price_max_cents"),
    imageUrl: text("image_url"),
    featured: integer("featured", { mode: "boolean" }).default(false),
    // OPE-1606 — NULL means unknown. It defaulted to true, so a row saying "yes"
    // usually meant nobody had checked. Read a NULL as unknown, never as no.
    commercialVendorsAllowed: integer("commercial_vendors_allowed", { mode: "boolean" }),
    status: text("status", {
      enum: ["DRAFT", "PENDING", "TENTATIVE", "APPROVED", "REJECTED", "CANCELLED"],
    })
      .default("DRAFT")
      .notNull(),
    viewCount: integer("view_count").default(0),
    // External source tracking for synced events. Three fields:
    //   - sourceName: legacy free-form label (kept for back-compat reads);
    //     historically mixed origin domains + ingestion methods + notes.
    //   - sourceDomain: canonical origin domain (lowercased, no www, no path).
    //     Populated by src/lib/source-classification.ts at write time.
    //   - ingestionMethod: enum-ish — direct_scrape / email_submission /
    //     vendor_submission / community_suggestion / web_research /
    //     admin_manual / aggregator_import. Drives per-method reliability
    //     scoring without parsing sourceName at query time.
    // See drizzle/0090_events_source_split.sql for the migration that adds
    // the two new columns; backfill runs via the admin sweep endpoint.
    sourceName: text("source_name"), // legacy label, e.g. "mainefairs.net"
    sourceDomain: text("source_domain"), // canonical hostname only
    ingestionMethod: text("ingestion_method"), // enum (see comment above)
    sourceUrl: text("source_url"), // URL of the event on the source site
    /**
     * The source system's identifier for this event — its slug, its numeric id,
     * or (when it has none) a slugified copy of the URL we first found it at.
     *
     * ⚠️ **IMMUTABLE AFTER CREATION. This is deliberate.** OPE-821 was filed
     * because a `source_url` correction left this column holding the previous
     * organizer's URL, which reads like a bug. It is not.
     *
     * `source_domain` and `ingestion_method` ARE derived and are recomputed on
     * every write (OPE-491 §3, `mcp-server/src/tools/admin.ts`). `source_id` is
     * excluded from that recompute on purpose: it is an external-system
     * identity, and re-scrape and dedup keys have to survive the source
     * changing its address.
     *
     * Measured 2026-09-06: of 994 rows with a URL-shaped `source_id`, 70
     * disagree with their own `source_domain` — and the ones inspected are
     * organizer domain MIGRATIONS, not errors:
     *
     *   hamptonbeachseafoodfestival.com -> seafoodfestivalnh.com
     *   nehomeshow.com                  -> newenglandhomeshows.com
     *   feastofthreesaints.com          -> threesaintsinc.org
     *
     * In each case the old value is the correct answer to "where did we first
     * find this?", and recomputing it would erase that.
     *
     * See `mcp-server/src/tools/vendor.ts` — "stability matters more than
     * canonical-slug semantics" — which is why this column is exempt from the
     * canonical-slug lint rule.
     *
     * ⚠️ OPE-1121 — NOT a foreign key, despite the `_id` name. It is an
     * external scraper/source key (e.g. `houlton-fair`, or a URL), and it does
     * NOT reference `sources`: measured 2026-09-22, 0 of 1,449 non-null values
     * match `sources.source_key` (1,270 distinct values). Never wire an FK or a
     * join to `sources` from this column. Documented rather than renamed: a
     * rename touches every scraper, dedup key and MCP tool that reads it.
     */
    sourceId: text("source_id"),
    /**
     * OPE-433 — defaults to FALSE. This is clobber PERMISSION: it lets a later
     * importer overwrite this row. Granting that by default meant a promoter's
     * own listing could be silently overwritten by a scraper run.
     */
    syncEnabled: integer("sync_enabled", { mode: "boolean" }).default(false),
    lastSyncedAt: integer("last_synced_at", { mode: "timestamp" }),
    // Discontinuous dates: when true, eventDays hold arbitrary (non-contiguous) dates
    discontinuousDates: integer("discontinuous_dates", { mode: "boolean" }).default(false),
    // Vendor decision-support fields. Same integer-cents convention as
    // ticketPriceMin/MaxCents above.
    vendorFeeMinCents: integer("vendor_fee_min_cents"),
    vendorFeeMaxCents: integer("vendor_fee_max_cents"),
    vendorFeeNotes: text("vendor_fee_notes"),
    indoorOutdoor: text("indoor_outdoor"), // INDOOR, OUTDOOR, MIXED
    // OPE-1061 (drizzle/0296) — UNSET | YES | NO | NOT_PUBLISHED. The event's
    // OWN answer: never inherited from the venue, never inferred from type or
    // category. YES/NO carry an event_data_citations row (field_name
    // 'pet_friendly') with a verbatim excerpt. Rules: @takemetothefair/utils
    // pet-policy.ts. CHECK-constrained in the DDL.
    petFriendly: text("pet_friendly", { enum: ["UNSET", "YES", "NO", "NOT_PUBLISHED"] })
      .notNull()
      .default("UNSET"),
    // OPE-1481 (drizzle/0378) — what the ORGANIZER publishes about parking /
    // accessibility at THIS event, as public visitor copy (≤300 chars). NULL =
    // not published. Every value carries an event_data_citations row
    // (field_name 'parking_notes' / 'accessibility_notes') with a verbatim
    // excerpt; never inferred, never copied from the venue or Google.
    parkingNotes: text("parking_notes"),
    accessibilityNotes: text("accessibility_notes"),
    estimatedAttendance: integer("estimated_attendance"),
    eventScale: text("event_scale"), // SMALL, MEDIUM, LARGE, MAJOR
    applicationDeadline: integer("application_deadline", { mode: "timestamp" }),
    applicationUrl: text("application_url"),
    applicationInstructions: text("application_instructions"),
    walkInsAllowed: integer("walk_ins_allowed", { mode: "boolean" }),
    // OPE-1564 (drizzle/0392) — who may be a VENDOR here, separate from
    // commercialVendorsAllowed (commercial sellers admitted at all) and from
    // primaryAudience (who may ATTEND). OPEN = no restriction recorded; it
    // renders nothing. `vendorEligibilityOrg` names the org for MEMBERS_ONLY.
    // Values: VENDOR_ELIGIBILITY_VALUES in @takemetothefair/utils.
    vendorEligibility: text("vendor_eligibility", {
      enum: ["OPEN", "MEMBERS_ONLY", "JURIED", "INVITATION_ONLY"],
    })
      .notNull()
      .default("OPEN"),
    vendorEligibilityOrg: text("vendor_eligibility_org"),
    // Suggester email for community-suggested events
    suggesterEmail: text("suggester_email"),
    // Tracks who submitted the event (vendor, community user, etc.)
    submittedByUserId: text("submitted_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // Idempotency marker for the "your submission was approved" email
    // (drizzle/0077). NULL = never notified; the notification helper
    // only fires when this is NULL AND status='APPROVED' AND
    // suggester_email IS NOT NULL. See src/lib/approval-notification.ts.
    approvalNotifiedAt: integer("approval_notified_at", { mode: "timestamp" }),
    // "Tried, don't re-select" marker for the og:image sweep (drizzle/0092).
    // Set on every iteration of POST /api/admin/og-image/sweep regardless
    // of outcome (updated / would_update / skipped_*). The SELECT filters
    // on `IS NULL` so each event is attempted exactly once — without this
    // the sweep loops forever on the first N events when they all skip
    // the Phase 2a gates (Item 13 follow-up after the 0% yield preview
    // surfaced the loop). To retry an attempted event after Phase 2b's
    // dead-URL fallback lands, NULL the column for the target rows.
    ogImageSweepAttemptedAt: integer("og_image_sweep_attempted_at", { mode: "timestamp" }),
    // K3 (analyst, 2026-05-31) — merge tombstone pointer (drizzle/0095).
    // Set by mergeEvents() when an operator collapses a duplicate into a
    // keeper. The merge transaction also: renames the duplicate's slug to
    // `<orig>-merged-<id8>`, writes an event_slug_history row so the
    // original slug 301s to the keeper, and marks the duplicate's status
    // = 'REJECTED'. Reads should treat `merged_into IS NOT NULL` as
    // "this row is a tombstone, redirect to the keeper". Self-FK uses
    // plain text per the parentEmailId convention — the FK + ON DELETE
    // SET NULL semantics live in the SQL migration. */
    mergedInto: text("merged_into"),
    // K2 part 5 (analyst, 2026-05-31) — possible-duplicate pointer
    // (drizzle/0096). Set by the email pipeline's enrich-or-flag step
    // when dedup found a MEDIUM-confidence match (city_state_date or
    // similar_name_date), distinct from HIGH-confidence matches
    // (exact_url, venue_date) which short-circuit to an already-exists
    // reply. The flagged PENDING goes into the admin review queue at
    // /admin/possible-duplicates; the operator either clears the
    // pointer (confirm distinct) or calls merge_events with this row
    // as the duplicate (confirm same).
    //
    // Behavior wiring is DEFERRED to a follow-up PR (tracked as #286, still
    // open as of 2026-06) — this PR lands only the column so Part 6's sweep
    // can reference it and a future workflow PR can set it. As of 2026-06
    // NOTHING writes this column yet; the email pipeline's MEDIUM-confidence
    // branch is the intended writer. Treat a non-null value as authoritative
    // only once that wiring exists. Self-FK at SQL level per the
    // parentEmailId convention.
    possibleDuplicateOf: text("possible_duplicate_of"),
    /**
     * OPE-450 (drizzle/0202) — the keeper this row was rejected AGAINST, set
     * when a human rejects it as a duplicate. Distinct from
     * `possibleDuplicateOf` above, and the distinction is the whole point:
     *
     *   possible_duplicate_of  — a MATCHER suspected this. A guess.
     *   rejected_as_duplicate_of — a HUMAN decided this. An adjudication.
     *
     * Only the second may be allowed to suppress a future submission. Before
     * this column, "rejected because duplicate of K" was unrecoverable —
     * `admin_actions(event.status_change)` stores only previous/new status —
     * so any pre-create check had to infer intent from the matcher's guess.
     *
     * NULL on every pre-existing row, and deliberately not backfilled:
     * inventing an adjudication record after the fact would fabricate exactly
     * the human decision this column exists to represent faithfully.
     */
    rejectedAsDuplicateOf: text("rejected_as_duplicate_of"),
    /**
     * OPE-477 (drizzle/0464) — which dedup stages could NOT evaluate this row
     * when it was created: a JSON array of `SkippedStage` values
     * (`src/lib/duplicates/find-duplicate.ts`), sorted.
     *
     *   NULL — no dedup check is on record for this row: created before
     *          0464, by a path that does not run dedup, or with
     *          `force_create`.
     *   "[]" — every stage ran and cleared it.
     *   '["all:no-date","exact_url:no-source-url"]' — blind (OPE-804).
     *
     * Written in the same insert as the event, by every path that runs dedup
     * first (guarded by dedup-stages-persisted-ope477.test.ts).
     */
    dedupStagesSkipped: text("dedup_stages_skipped"),
    // K27 (drizzle/0124, 2026-06-15) — auto-rollover provenance pointer. Set on
    // a TENTATIVE next-occurrence edition created by rolloverEventIfRecurring()
    // when its source event transitions to OCCURRED. Points at the source (the
    // edition that just passed). Forensic link + lets the operator reconcile
    // (§7) cheaply find auto-rolled rows. Self-FK ON DELETE SET NULL per the
    // mergedInto/possibleDuplicateOf convention — defined at the SQL level.
    rolledFromEventId: text("rolled_from_event_id"),
    // EH3 P0 (drizzle/0127, 2026-06-21) — occurrence → series link. NULL =
    // standalone one-off (every existing row at deploy). Set by P1 backfill.
    // ON DELETE SET NULL at the SQL level (mirrors rolledFromEventId).
    seriesId: text("series_id").references(() => eventSeries.id, { onDelete: "set null" }),
    // OPE-1325 (drizzle/0356) — the edition's URL key on a multi-edition series:
    // YYYY-MM of the start date in the venue's time zone, plus an operator suffix
    // on a same-month clash ("2027-05-xli"). Stored and FROZEN at creation, so a
    // date edit (or the UTC-vs-Eastern year split) never moves the URL. NULL on
    // every annual-series occurrence. Unique per series (partial index below).
    editionKey: text("edition_key"),
    // §10.2 cached 0-100 completeness score (drizzle/0055). Same gate as vendors:
    // entries with completenessScore < 40 are excluded from /sitemap.xml.
    completenessScore: integer("completeness_score").notNull().default(0),
    // Lifecycle status — orthogonal to editorial `status`. Maps 1:1 to schema.org
    // Event status URIs for SCHEDULED/POSTPONED/RESCHEDULED/CANCELLED/MOVED_ONLINE;
    // OCCURRED, NO_SHOW, TENTATIVE are MMATF additions for past-event semantics +
    // dates-not-yet-confirmed. Source of truth lives in src/lib/event-lifecycle.ts.
    lifecycleStatus: text("lifecycle_status", {
      enum: [
        "SCHEDULED",
        "TENTATIVE",
        "POSTPONED",
        "RESCHEDULED",
        "CANCELLED",
        "OCCURRED",
        "MOVED_ONLINE",
        "NO_SHOW",
      ],
    })
      .notNull()
      .default("SCHEDULED"),
    lifecycleStatusChangedAt: integer("lifecycle_status_changed_at", { mode: "timestamp" }),
    lifecycleReason: text("lifecycle_reason"),
    // OPE-611 — when a human last CHECKED this row's lifecycle, and what they
    // found, whether or not the check changed it. `lifecycle_reason` is written
    // only on a transition, so a TENTATIVE row verified-and-held was
    // byte-identical to one nobody had opened, and every drain pass re-worked
    // its predecessor's holds (60% → 100% of a pass by the fifth).
    lifecycleLastCheckedAt: integer("lifecycle_last_checked_at", { mode: "timestamp" }),
    lifecycleCheckNote: text("lifecycle_check_note"),
    // For RESCHEDULED events — the dates the event was previously scheduled
    // for. Schema.org's EventRescheduled rich snippet needs the immediately-
    // previous pair to render in Google. Single pair only; multi-reschedule
    // history would need a separate event_date_history table.
    previousStartDate: integer("previous_start_date", { mode: "timestamp" }),
    previousEndDate: integer("previous_end_date", { mode: "timestamp" }),
    // Pre-ingest gate trace. JSON array of short reason codes when
    // evaluateGates() routed the row to PENDING_REVIEW. NULL = gate did
    // not fire OR row predates the gates. See src/lib/event-date-gates.ts.
    gateFlags: text("gate_flags"),
    // UX-R1 / C1 (drizzle/0098, 2026-06-01 EVE). Operator-action queue
    // marker — set by scripts/backfill-event-days-from-description.ts when
    // expandCadence() can't determine a recurrence pattern from the
    // description. Mirrors inbound_emails.flagged_for_review at line 1497.
    // Distinct from gateFlags (pre-ingest decision trace); this is a
    // POST-ingest review queue. "Only SET the flag here — never clear it"
    // (the K7 idempotent-notification pattern); operators clear after
    // triage via the /admin/events?flagged=1 filter.
    flaggedForReview: integer("flagged_for_review").notNull().default(0),
    // TAX1 Phase 1 (drizzle/0100, 2026-06-02). Two ORTHOGONAL audience
    // questions today's `categories[]` can't answer.
    //   primaryAudience — who is the event ORIENTED toward
    //   publicAccess    — can a non-member-of-the-public attend at all
    // These compose freely: TRADE+OPEN = "industry show, public may pay
    // in" (Maine PHCC Expo); TRADE+CLOSED = credential-gated B2B;
    // MEMBERS+CLOSED = restricted association meeting; MEMBERS+OPEN +
    // accessNotes = members' event with a public-marketplace window.
    // PUBLIC+OPEN is the permissive default = today's pre-migration
    // semantics, so existing rows are invisible at deploy. Phase 2 hand-
    // backfills the known restricted set; Phase 3 wires the public
    // badge + JSON-LD `audience` mapping. NEVER down-rank MEMBERS/TRADE
    // in vendor-recommendation surfaces — "restricted audience +
    // exhibitor floor + matching demographic" is a known-good pattern
    // (LeafFilter × MAR). Audience is informational, not a quality
    // signal.
    primaryAudience: text("primary_audience", { enum: ["PUBLIC", "TRADE", "MEMBERS"] })
      .notNull()
      .default("PUBLIC"),
    publicAccess: text("public_access", { enum: ["OPEN", "CLOSED"] })
      .notNull()
      .default("OPEN"),
    // Free-text nuance the enum pair can't hold (e.g. "members + public
    // for Saturday plant sale 9am–1pm"). NULL = the audience/access pair
    // is fully self-describing for this event.
    // OPE-1151 — PUBLIC visitor copy: rendered verbatim on every event page
    // that has it (admission detail, accessibility, who may attend). Analyst
    // prose / provenance goes in `event_internal_notes`, never here.
    accessNotes: text("access_notes"),
    // Logistics axis — separate from audience/access. Defaults false.
    // Drives a future "Registration required — see ticket URL" badge
    // in Phase 3 (paired with the audience badge composition).
    registrationRequired: integer("registration_required", { mode: "boolean" })
      .notNull()
      .default(false),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    /**
     * OPE-332 — `$onUpdateFn` is what makes this column trustworthy as an HTTP
     * validator. Before it, updated_at was set only where a writer remembered:
     * an audit found 36/58 event updates, 26/31 vendor, 16/17 promoter and 10/11
     * venue updates never touched it — including imageUrl, venueId and geocode
     * writes, all of which change the rendered page. A 304 built on that would
     * have told Google "unchanged" after a hero image swap.
     *
     * Fixing the ~100 call sites would have fixed today and started rotting
     * immediately. This fixes the type: every Drizzle update bumps it, and a
     * future writer cannot forget. The one deliberate exception is the view-count
     * increment, which goes through raw SQL precisely so page views don't
     * invalidate the validator — see event-detail-data.ts.
     *
     * Fails safe in the right direction: an unnecessary bump costs one extra 200,
     * a missed bump would serve stale content as fresh.
     */
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
    // IMG1 §1b Phase 1 (2026-06-08) — per-image focal-point override.
    // Applies to image_url (the hero/card photo). See venues table for the
    // full comment. Cards + heroes read this and pass to cdnImage as
    // `gravity=${x}x${y}` when non-default; matches Eventbrite's
    // `fp-x`/`fp-y` UX pattern. Defaults to center, so existing events
    // render identically until an operator sets a focal point.
    imageFocalX: real("image_focal_x").notNull().default(0.5),
    imageFocalY: real("image_focal_y").notNull().default(0.5),
    // SYN1 (drizzle/0122) — per-event syndication version. Monotonic counter
    // bumped in the SAME batch as any mutation that changes a mirrored field
    // (this event's name/dates, OR — via venue fan-out — its venue's
    // name/address/city/state/zip). This is the `event_version` consumers
    // dedup on ("highest version wins"); a venue edit must bump every affected
    // event, which is why it's a real column, not derivable from the outbox.
    syndicationVersion: integer("syndication_version").notNull().default(0),
    // OPE-13 (vendor-roster rails) — persistent per-event roster-research state.
    // The keystone of the vendor-roster backfill system: today the only signal
    // is the list_event_vendors count, which can't tell "no public list exists"
    // from "never researched", so every sweep re-researches the same dead-ends.
    // NULL = never evaluated (the implicit pre-rails state for every existing
    // row at deploy). The just-occurred sweep (mcp-server/src/event-occurred-
    // sweep.ts) sets NEEDS_RESEARCH; the analyst research worker sets the
    // terminal states via set_vendor_roster_status. NO_PUBLIC_LIST is what makes
    // the process CONVERGE — a researched dead-end stays sticky instead of being
    // re-tried. PARTIAL + vendorRosterOffset lets a capped/incomplete run resume
    // exactly where it left off (e.g. the Foxboro 174-roster finished over two
    // passes).
    vendorRosterStatus: text("vendor_roster_status", {
      // OPE-498 — NEEDS_RENDERED_FETCH: a public roster exists but is not in the
      // served HTML (client-rendered gallery, SPA, interactive floorplan). NOT
      // NO_PUBLIC_LIST (the list IS public) and NOT PARTIAL (there is nothing to
      // resume — the offset was the whole payload).
      // OPE-527 — HAS_LINKS_UNVERIFIED: the row holds roster-grade vendor
      // links that nobody researched and nothing attributed. Distinct from
      // HAS_ROSTER, which asserts a roster was found AND (post-OPE-527)
      // carries the source_url proving where.
      enum: [
        "NEEDS_RESEARCH",
        "HAS_ROSTER",
        "NO_PUBLIC_LIST",
        "PARTIAL",
        "NEEDS_RENDERED_FETCH",
        "HAS_LINKS_UNVERIFIED",
      ],
    }),
    vendorRosterCheckedAt: integer("vendor_roster_checked_at", { mode: "timestamp" }),
    vendorRosterSourceUrl: text("vendor_roster_source_url"),
    // Resume point for PARTIAL rosters — the source-list offset the last run
    // reached. Meaningful only when vendorRosterStatus = 'PARTIAL'.
    vendorRosterOffset: integer("vendor_roster_offset"),
    // OPE-123 — per-event PERFORMER-lineup research state (mirrors the vendor-
    // roster columns above). NULL = never evaluated. Lets a sweep pick the
    // stalest / soonest-occurring events first + report lineup coverage.
    performerRosterStatus: text("performer_roster_status", {
      enum: ["NEEDS_RESEARCH", "VERIFIED", "NO_LINEUP_PUBLISHED"],
    }),
    performerRosterCheckedAt: integer("performer_roster_checked_at", { mode: "timestamp" }),
    performerRosterSourceUrl: text("performer_roster_source_url"),
  },
  (table) => [
    // OPE-1121 phase 1 — FK child columns with no index; every parent delete/merge scanned these.
    index("idx_events_submitted_by_user_id").on(table.submittedByUserId),
    index("idx_events_status_startdate").on(table.status, table.startDate),
    index("idx_events_venueid").on(table.venueId),
    index("idx_events_promoterid").on(table.promoterId),
    index("idx_events_state_code").on(table.stateCode),
    index("idx_events_completeness_score").on(table.completenessScore),
    index("idx_events_lifecycle_status").on(table.lifecycleStatus),
    // OPE-1395 (drizzle/0374) — find-duplicate.ts stage 1 looks up source_url.
    index("idx_events_source_url").on(table.sourceUrl),
    // OPE-1395 (drizzle/0374) also creates the EXPRESSION index
    //   idx_events_status_effective_end ON events(status, COALESCE(end_date, start_date))
    // for upcomingEndPredicate/pastEndPredicate (event-end-predicates.ts).
    // It is deliberately NOT declared here: several test fixtures build DDL
    // from getTableConfig(...).indexes by column NAME, and an SQL expression
    // has none (they emit `ON events (status, )` and every suite fails).
    // K3 (drizzle/0095) — partial index for "show me events merged into X"
    // queries + the admin_actions reverse lookup. Most events have NULL
    // mergedInto so the partial keeps the index small.
    index("idx_events_merged_into")
      .on(table.mergedInto)
      .where(sql`${table.mergedInto} IS NOT NULL`),
    // OPE-1325 (drizzle/0356) — one edition per key per series. NULLs are
    // distinct in a SQLite UNIQUE index anyway; the partial keeps the NULL key
    // on every annual-series row out of the index.
    uniqueIndex("idx_events_series_edition_key")
      .on(table.seriesId, table.editionKey)
      .where(sql`${table.editionKey} IS NOT NULL`),
    // K2 part 5 (drizzle/0096) — partial index supports the
    // /admin/possible-duplicates queue + the Part 6 sweep's
    // cross-check ("don't surface clusters that are already flagged").
    index("idx_events_possible_duplicate_of")
      .on(table.possibleDuplicateOf)
      .where(sql`${table.possibleDuplicateOf} IS NOT NULL`),
    // K27 (drizzle/0124) — partial index for "what was rolled from event X"
    // reverse lookups + the reconcile pass. Most events are not auto-rolled,
    // so the partial keeps it small.
    index("idx_events_rolled_from_event_id")
      .on(table.rolledFromEventId)
      .where(sql`${table.rolledFromEventId} IS NOT NULL`),
    // UX-R1 / C1 (drizzle/0098) — partial index supporting the
    // /admin/events?flagged=1 operator review queue. Only the "1" rows
    // are indexed, mirroring the inbound_emails.flagged_for_review pattern.
    index("idx_events_flagged_for_review")
      .on(table.flaggedForReview)
      .where(sql`${table.flaggedForReview} = 1`),
    // OPE-13 — partial index for the research-queue scan (analyst sweep drains
    // NEEDS_RESEARCH) and the coverage metric. Most rows are NULL (never
    // evaluated), so the partial keeps the index small and the queue read cheap.
    index("idx_events_vendor_roster_status")
      .on(table.vendorRosterStatus)
      .where(sql`${table.vendorRosterStatus} IS NOT NULL`),
    // OPE-123 — partial index for the performer-lineup research-queue scan +
    // coverage metric. Most rows are NULL (never evaluated), so the partial
    // keeps it small (mirrors idx_events_vendor_roster_status).
    index("idx_events_performer_roster_status")
      .on(table.performerRosterStatus)
      .where(sql`${table.performerRosterStatus} IS NOT NULL`),
    // OPE-123 — composite for the "events in the next N days whose lineup is
    // stale/unverified" sweep: range-scan start_date, then filter/order by
    // performer_roster_checked_at (NULL = never checked sorts first).
    index("idx_events_perf_roster_checked_start").on(
      table.startDate,
      table.performerRosterCheckedAt
    ),
  ]
);

// Periodic re-verification cron findings (drizzle/0070). Stores drift
// between events.start_date and canonical_start_date fetched from
// events.source_url. Drives the event_date_drift recommendation card.
// Sweep details: src/app/api/admin/event-date-drift/sweep/route.ts.
export const eventDateDriftFindings = sqliteTable(
  "event_date_drift_findings",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    storedStartDate: integer("stored_start_date", { mode: "timestamp" }).notNull(),
    canonicalStartDate: integer("canonical_start_date", { mode: "timestamp" }),
    driftDays: integer("drift_days").notNull(),
    canonicalUrl: text("canonical_url"),
    canonicalHtmlExcerpt: text("canonical_html_excerpt"),
    checkedAt: integer("checked_at", { mode: "timestamp" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
  },
  (t) => [
    index("idx_event_date_drift_findings_event_id").on(t.eventId),
    index("idx_event_date_drift_findings_resolved_at").on(t.resolvedAt),
    // Mirrors the migration's UNIQUE constraint so Drizzle's inferred
    // type knows the upsert key.
    uniqueIndex("uq_event_date_drift_findings_event_id_stored_start").on(
      t.eventId,
      t.storedStartDate
    ),
  ]
);

/**
 * OPE-860 — the last time we LOOKED at an outbound URL, and what we saw.
 *
 * ## Why a table and not a column
 *
 * The URLs we publish live in at least two places (`events.source_url`,
 * `promoters.website`) and will live in more. A `last_verified_at` column per
 * field means the next field added quietly has no history and nobody notices —
 * the same shape as the gate that was enforced on one of two senders (OPE-862).
 * Keyed by the URL itself, one row answers the question for every field that
 * points at it.
 *
 * ## What the absence of a row means
 *
 * Before this table, a URL checked yesterday and found healthy and a URL last
 * looked at in 2024 were **the same state**: the drift sweep writes a row only
 * on `drift-recorded`, so a clean check left no trace at all. That is the
 * amendment-H shape in storage form — a successful control that is
 * indistinguishable from one that never ran.
 *
 * So: a row means we looked. No row means we have never looked. Those are now
 * different, which is the precondition for any staleness question at all.
 *
 * ## Append-only
 *
 * One row per look, never updated. "This domain has read `no_event_signal`
 * every day for three weeks" and "it blipped once" need very different
 * responses, and an in-place update destroys the only thing that tells them
 * apart. Same reasoning as `market_player_snapshots`.
 */
export const urlHealthChecks = sqliteTable(
  "url_health_checks",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /** The URL as fetched, after redirects were followed. */
    url: text("url").notNull(),
    /** Which field this URL was reached from, e.g. `events.source_url`. */
    sourceField: text("source_field").notNull(),
    /** `ok` | `no_event_signal` | `http_error` | `unreachable` — see url-health.ts. */
    verdict: text("verdict").notNull(),
    /** HTTP status when there was one; NULL means we never reached the origin. */
    httpStatus: integer("http_status"),
    /** Which signals fired, comma-separated, so a surprising verdict is auditable. */
    signals: text("signals"),
    /** Short human-readable reason. Never the whole page. */
    detail: text("detail"),
    /**
     * OPE-1294 — UTF-8 size of the response body the sweep received; NULL when
     * there was no body. Separates a parked shell (~1 KB) from a bot wall or a
     * JS-rendered site, which "visible chars" alone cannot.
     */
    bodyBytes: integer("body_bytes"),
    checkedAt: integer("checked_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_url_health_checks_url").on(t.url),
    index("idx_url_health_checks_checked_at").on(t.checkedAt),
    index("idx_url_health_checks_verdict").on(t.verdict),
  ]
);

// Vendors table
export const vendors = sqliteTable(
  "vendors",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: "cascade" }),
    businessName: text("business_name").notNull(),
    // EH2.1 (drizzle/0121, 2026-06-09) — optional brand display override.
    // Resolved at render time via displayVendorName() in @takemetothefair/utils.
    // NULL = render business_name as today (zero behavior change for ~99% of rows).
    displayName: text("display_name"),
    slug: text("slug").$type<Slug>().notNull().unique(),
    description: text("description"),
    vendorType: text("vendor_type"),
    // OPE-1164 — `vendor_type` answers three questions at once; these split
    // them. Nullable, single value each, no controlled list yet (a separate
    // decision). `vendor_type` is unchanged and still what the site renders.
    /** What they sell (primary), e.g. "Jewelry", "Pottery". */
    sellsCategory: text("sells_category"),
    /** What kind of business they are, e.g. "Marine", "Brewery". */
    businessSector: text("business_sector"),
    /** Who they are, e.g. "Artist", "Nonprofit". NOT `role` (brand structure). */
    vendorIdentity: text("vendor_identity"),
    products: text("products").default("[]"),
    website: text("website"),
    socialLinks: text("social_links"),
    logoUrl: text("logo_url"),
    verified: integer("verified", { mode: "boolean" }).default(false),
    commercial: integer("commercial", { mode: "boolean" }).default(false),
    canSelfConfirm: integer("can_self_confirm", { mode: "boolean" }).default(false),
    // Contact Information
    contactName: text("contact_name"),
    contactEmail: text("contact_email"),
    contactPhone: text("contact_phone"),
    // Physical Address
    address: text("address"),
    city: text("city"),
    state: text("state"),
    zip: text("zip"),
    // OPE-1398 (drizzle/0376) — street-address privacy. `selfSignup` marks a
    // vendor minted by self-registration (/api/auth/register); its street
    // address is hidden on every public surface unless the vendor opts back in
    // via `showStreetAddress`. The rule lives in ONE place:
    // isStreetAddressHidden() in @takemetothefair/utils (vendor-public-address).
    selfSignup: integer("self_signup", { mode: "boolean" }).notNull().default(false),
    showStreetAddress: integer("show_street_address", { mode: "boolean" }).notNull().default(false),
    // Geolocation (auto-populated from Google Places)
    latitude: real("latitude"),
    longitude: real("longitude"),
    // Business Details
    yearEstablished: integer("year_established"),
    paymentMethods: text("payment_methods").default("[]"), // JSON array
    licenseInfo: text("license_info"),
    insuranceInfo: text("insurance_info"),
    // Enhanced Profile (paid tier, round-3 — drizzle/0037)
    enhancedProfile: integer("enhanced_profile", { mode: "boolean" }).notNull().default(false),
    enhancedProfileStartedAt: integer("enhanced_profile_started_at", { mode: "timestamp" }),
    enhancedProfileExpiresAt: integer("enhanced_profile_expires_at", { mode: "timestamp" }),
    galleryImages: text("gallery_images").notNull().default("[]"), // JSON array of {url, alt, caption?}
    featuredPriority: integer("featured_priority").notNull().default(0),
    // Claimed tier (drizzle/0049) — vendor-confirmed ownership, distinct from userId
    // which every vendor has. Drives the Claimed badge and tier-transition rules.
    claimed: integer("claimed", { mode: "boolean" }).notNull().default(false),
    claimedAt: integer("claimed_at", { mode: "timestamp" }),
    claimedBy: text("claimed_by").references(() => users.id, { onDelete: "set null" }),
    // Per-vendor view count (drizzle/0051). Server-incremented on each cached
    // page render; ISR cache provides implicit ~5-min dedup. Used by the
    // claimed_ready_for_enhanced_upsell rule for top-decile-by-views ranking.
    viewCount: integer("view_count").notNull().default(0),
    // Verified Pro tier scaffold (drizzle/0052). Credentialed identity-verification
    // signal, orthogonal to the four-tier model. Admin-only set today; the actual
    // identity-verification UX (LLC lookup, address validation, etc.) is a separate
    // Q1-2027 product feature that just flips this flag when ready.
    verifiedPro: integer("verified_pro", { mode: "boolean" }).notNull().default(false),
    verifiedProAt: integer("verified_pro_at", { mode: "timestamp" }),
    verifiedProBy: text("verified_pro_by").references(() => users.id, { onDelete: "set null" }),
    // Soft delete (drizzle/0053). Non-null = vendor invisible everywhere; URL
    // returns 410 Gone or 301 to redirectToVendorId if set. Hard purge happens
    // after a 30-day grace window via the sweep-purge-deleted endpoint.
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    redirectToVendorId: text("redirect_to_vendor_id").references(
      (): AnySQLiteColumn => vendors.id,
      {
        onDelete: "set null",
      }
    ),
    // §10.2 enrichment + quality tracking (drizzle/0054). enrichmentSource is one
    // of: ai_workers | scraper | manual_admin | vendor_self | mcp_create. The
    // enum lives in src/lib/enrichment-log.ts (TS-only, not DB-enforced because
    // adding a new source shouldn't require a migration). completenessScore is
    // a cached 0-100 value; recomputed via computeVendorCompleteness on every
    // insert/update and gates inclusion in /sitemap.xml at >= 40.
    enrichmentSource: text("enrichment_source"),
    /**
     * When a render last LOOKED at this row, whether or not it wrote anything.
     *
     * This is the column a recency / "don't re-research yet" filter wants — it is
     * populated 485/485 across the NEEDS_ENRICHMENT queue and 28/28 for BLOCKED.
     * See the OPE-496 note on `lastEnrichedAt` for what happens when the two are
     * confused.
     */
    enrichmentAttemptedAt: integer("enrichment_attempted_at", { mode: "timestamp" }),
    domainHijacked: integer("domain_hijacked", { mode: "boolean" }).notNull().default(false),
    completenessScore: integer("completeness_score").notNull().default(0),
    // EH1 Phase 1 — vendor hierarchy + relationship model.
    // Originally added in drizzle/0106 (minimal model: role + parent_vendor_id
    // + default_display/override_permitted/display_preference). Extended in
    // drizzle/0107 (2026-06-05) to the full relationship model approved in
    // Dev-Spec-Vendor-Hierarchy-Phase1-2026-06-04.md: brand vs operator
    // parent split, 8-shape relationship_type enum, alias links, and a
    // wider display vocabulary that can express operator_parent + both.
    //
    // `role` stays as a fast NATIONAL/LOCAL_OFFICE/INDEPENDENT discriminator
    // (existing render page + sitemap SQL + admin form read it heavily).
    role: text("role", { enum: ["NATIONAL", "LOCAL_OFFICE", "INDEPENDENT"] })
      .notNull()
      .default("INDEPENDENT"),
    // Brand parent: who the consumer sees on signage (the national brand).
    // The display resolver consumes this one. NULL for INDEPENDENT and
    // for brand-parent rows themselves.
    brandParentVendorId: text("brand_parent_vendor_id").references(
      (): AnySQLiteColumn => vendors.id,
      { onDelete: "set null" }
    ),
    // Operator parent: who signs contracts / pays booth fees (e.g. Esler
    // Companies). Drives sales-motion + portfolio analytics, NOT public
    // display. Often equal to brandParentVendorId for branch shapes;
    // distinct for shape C (franchise with multi-market operator).
    operatorParentVendorId: text("operator_parent_vendor_id").references(
      (): AnySQLiteColumn => vendors.id,
      { onDelete: "set null" }
    ),
    // Alias link: "this row IS that row, different spelling." Resolved
    // transparently by resolveAlias() in src/lib/vendor-hierarchy.ts; the
    // aliased row is also soft-deleted (deletedAt + redirectToVendorId)
    // so middleware can 301-redirect its URL to the canonical.
    aliasOfVendorId: text("alias_of_vendor_id").references((): AnySQLiteColumn => vendors.id, {
      onDelete: "set null",
    }),
    // 8 shapes from the design doc — branch (W-2), franchise (independent
    // operator), dealer (reseller), member (cooperative), agent (1099),
    // employee_branch (small-corp branch), government (gov entity),
    // independent (default — no relationship). SQL CHECK enforces.
    relationshipType: text("relationship_type", {
      enum: [
        "branch",
        "franchise",
        "dealer",
        "member",
        "agent",
        "employee_branch",
        "government",
        "independent",
      ],
    })
      .notNull()
      .default("independent"),
    // Parent-side: what the brand-parent picks as its offices' default
    // display target. 'self' = each office is its own canonical surface;
    // 'brand_parent' = offices canonical-up to the brand hub; 'both' =
    // office is canonical but also shown under the brand. NULL on
    // non-parent rows.
    defaultChildDisplay: text("default_child_display", {
      enum: ["self", "brand_parent", "both"],
    }),
    // Child-side: parent-controlled gate. Default 0 — the parent's
    // defaultChildDisplay always wins until the parent explicitly grants
    // override. A vendor claim grants edit rights but NEVER bypasses this
    // gate (spec §4.4 — parent's gate always wins).
    displayOverridePermitted: integer("display_override_permitted", { mode: "boolean" })
      .notNull()
      .default(false),
    // Child-side: the office's own requested preference. Honored only when
    // displayOverridePermitted=true AND displayMode != 'inherit'. INHERIT
    // falls through to parent.defaultChildDisplay.
    displayMode: text("display_mode", {
      enum: ["inherit", "self", "brand_parent", "operator_parent", "both"],
    }),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    /**
     * OPE-332 — `$onUpdateFn` is what makes this column trustworthy as an HTTP
     * validator. Before it, updated_at was set only where a writer remembered:
     * an audit found 36/58 event updates, 26/31 vendor, 16/17 promoter and 10/11
     * venue updates never touched it — including imageUrl, venueId and geocode
     * writes, all of which change the rendered page. A 304 built on that would
     * have told Google "unchanged" after a hero image swap.
     *
     * Fixing the ~100 call sites would have fixed today and started rotting
     * immediately. This fixes the type: every Drizzle update bumps it, and a
     * future writer cannot forget. The one deliberate exception is the view-count
     * increment, which goes through raw SQL precisely so page views don't
     * invalidate the validator — see event-detail-data.ts.
     *
     * Fails safe in the right direction: an unnecessary bump costs one extra 200,
     * a missed bump would serve stale content as fresh.
     */
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
    // IMG1 §1b Phase 1 — applies to logo_url. See events table comment.
    imageFocalX: real("image_focal_x").notNull().default(0.5),
    imageFocalY: real("image_focal_y").notNull().default(0.5),
  },
  (t) => ({
    // OPE-1121 phase 1 — FK child columns with no index; every parent delete/merge scanned these.
    vendorsClaimedByIdx: index("idx_vendors_claimed_by").on(t.claimedBy),
    vendorsRedirectToIdx: index("idx_vendors_redirect_to").on(t.redirectToVendorId),
    vendorsVerifiedProByIdx: index("idx_vendors_verified_pro_by").on(t.verifiedProBy),
    // OPE-1395 (drizzle/0374) — /vendors: `deleted_at IS NULL ORDER BY business_name`
    // without a temp B-tree sort.
    vendorsDeletedBusinessNameIdx: index("idx_vendors_deleted_business_name").on(
      t.deletedAt,
      t.businessName
    ),
    // OPE-1573 (drizzle/0394) — /vendors `?type=` facet: seek on vendor_type,
    // then deleted_at IS NULL + business_name order from the same index.
    vendorsTypeDeletedBusinessNameIdx: index("idx_vendors_type_deleted_business_name").on(
      t.vendorType,
      t.deletedAt,
      t.businessName
    ),
    // OPE-1573 (drizzle/0415) — the Overview tab's Enhanced Profile count by
    // start window was a full vendor scan (~13.9K rows a call).
    vendorsEnhancedProfileStartedIdx: index("idx_vendors_enhanced_profile_started").on(
      t.enhancedProfile,
      t.enhancedProfileStartedAt
    ),
  })
);

/**
 * Vendor gallery photos — OPE-211 (drizzle/0160, 2026-07-15).
 *
 * The per-photo store the `vendors.gallery_images` JSON column can't be. That
 * column still exists and still renders (a 2-up gallery on the enhanced
 * profile); it is a JSON array of `{url, alt, caption?}` with **no ids, no
 * ordering, and no attribution**, so a photo can't be reordered, captioned in
 * place, deleted individually, or traced to whoever uploaded it. This table is
 * the migration target for that data, not a parallel store — see OPE-211.
 *
 * `vendors.logo_url` stays the canonical single brand logo. This is the gallery
 * only; a logo is not a gallery photo.
 *
 * SHAPE IS DELIBERATELY MIRRORABLE: OPE-212 adds `event_photos` with the same
 * columns keyed on `event_id`. Keep them in step — the shared upload pipeline
 * and gallery UI dispatch on entity type, not on a bespoke shape per table.
 *
 * NO `thumb_url` — deliberate deviation from OPE-211's scope note. This repo
 * stores exactly ONE master object per image and derives every size at render
 * time through `/cdn-cgi/image` (next.config.mjs → src/lib/image-loader.ts →
 * cdnImage(), with named variants in src/lib/cdn-image.ts: CARD_THUMB,
 * HERO_DESKTOP, OG_EVENT…). A stored thumb would be a second source of truth
 * for a derived value — free to drift, and nothing would notice. Need a thumb?
 * `cdnImage(photoUrl, CARD_THUMB)`.
 */
export const vendorPhotos = sqliteTable(
  "vendor_photos",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    vendorId: text("vendor_id")
      .notNull()
      .references(() => vendors.id, { onDelete: "cascade" }),
    /** R2-backed master on cdn.meetmeatthefair.com. Never a hot-linked origin. */
    photoUrl: text("photo_url").notNull(),
    /** PUBLIC — rendered under the photo. Provenance goes in `sourceNote`. */
    caption: text("caption"),
    /** Accessibility text. Falls back to the vendor name at render time. */
    altText: text("alt_text"),
    /**
     * OPE-1171 — INTERNAL provenance ("From vendor's Facebook page, …").
     * Never selected by a public reader; see drizzle/0328.
     */
    sourceNote: text("source_note"),
    sortOrder: integer("sort_order").notNull().default(0),
    /**
     * booth | product | owner | other. TS-only enum (VENDOR_PHOTO_TYPES below)
     * rather than a CHECK constraint — adding a type shouldn't need a migration,
     * matching how `enrichment_source` is handled on vendors.
     */
    photoType: text("photo_type").notNull().default("other"),
    /** At most one featured photo per vendor — enforced by the write path. */
    isFeatured: integer("is_featured", { mode: "boolean" }).notNull().default(false),
    /** users.id of the uploader, or null for MCP/system writes. */
    uploadedBy: text("uploaded_by"),
    /** OPE-686 — tombstone. A live gallery read is `deleted_at IS NULL`. */
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    /** OPE-686 — digest of the post-processing bytes; dedups a double-submit. */
    contentSha256: text("content_sha256"),
    /** OPE-686 — render-time rotation in degrees (0/90/180/270), not baked in. */
    rotation: integer("rotation").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    // The gallery is always read as "this vendor's photos, in order".
    vendorSortIdx: index("idx_vendor_photos_vendor_sort").on(t.vendorId, t.sortOrder),
  })
);

/** Photo types for `vendor_photos.photo_type`. */
export const VENDOR_PHOTO_TYPES = ["booth", "product", "owner", "other"] as const;
export type VendorPhotoType = (typeof VENDOR_PHOTO_TYPES)[number];

/**
 * Event gallery photos — OPE-212 (drizzle/0161, 2026-07-15).
 *
 * Column-for-column a mirror of `vendor_photos` (OPE-211) keyed on `event_id`.
 * Keep them in step: the shared upload pipeline dispatches on entity type, not
 * on a bespoke shape per table, so a divergence here means a special case there.
 *
 * `events.image_url` stays the canonical hero. `is_featured` marks the gallery's
 * own lead photo; it does NOT replace image_url, and OPE-204/205's
 * "hero-if-blank" writes still target image_url.
 *
 * No `thumb_url` — same reason as vendor_photos: one master per image, every
 * size derived at render time via /cdn-cgi/image.
 */
export const eventPhotos = sqliteTable(
  "event_photos",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    photoUrl: text("photo_url").notNull(),
    /** PUBLIC — rendered under the photo. Provenance goes in `sourceNote`. */
    caption: text("caption"),
    altText: text("alt_text"),
    /** OPE-1171 — INTERNAL provenance. Never selected by a public reader. */
    sourceNote: text("source_note"),
    sortOrder: integer("sort_order").notNull().default(0),
    /** midway | vendors | food | stage | other — TS-only (EVENT_PHOTO_TYPES). */
    photoType: text("photo_type").notNull().default("other"),
    isFeatured: integer("is_featured", { mode: "boolean" }).notNull().default(false),
    uploadedBy: text("uploaded_by"),
    /** OPE-686 — tombstone. A live gallery read is `deleted_at IS NULL`. */
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    /** OPE-686 — digest of the post-processing bytes; dedups a double-submit. */
    contentSha256: text("content_sha256"),
    /** OPE-686 — render-time rotation in degrees (0/90/180/270), not baked in. */
    rotation: integer("rotation").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    eventSortIdx: index("idx_event_photos_event_sort").on(t.eventId, t.sortOrder),
  })
);

/** Photo types for `event_photos.photo_type` — what a fairgoer sees, not a booth. */
export const EVENT_PHOTO_TYPES = ["midway", "vendors", "food", "stage", "other"] as const;
export type EventPhotoType = (typeof EVENT_PHOTO_TYPES)[number];

// Entity claims — OPE-63 (drizzle/0144, 2026-07-02). The KEYSTONE claim-program
// table. One row per attempt by a user to claim an entity (vendor, promoter, or
// venue). `entity_id` is POLYMORPHIC — it references vendors.id / promoters.id /
// venues.id depending on `entity_type`, so there is intentionally NO foreign key
// (an FK can only target one table). Rung of the claim ladder is captured by
// `method`; `evidence` holds free text / JSON for the EVIDENCE (rung-4) path.
export const entityClaims = sqliteTable(
  "entity_claims",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    // OPE-318 — PERFORMER added. This enum is TypeScript-only: drizzle/0144
    // declares the column as plain TEXT with no CHECK, so widening it is not a
    // migration. That also means the DB will happily store a value no consumer
    // handles, which is why the widening audit is on the READERS (see
    // src/lib/claims/admin-review.ts, whose queue filter would otherwise have
    // hidden every performer claim from review — a claim nobody can see is a
    // claim that never resolves).
    entityType: text("entity_type", {
      enum: ["VENDOR", "PROMOTER", "VENUE", "PERFORMER"],
    }).notNull(),
    entityId: text("entity_id").notNull(), // polymorphic — NO FK (see comment above)
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    method: text("method", {
      enum: ["EMAIL_MATCH", "DOMAIN_MATCH", "INVITE_TOKEN", "EVIDENCE", "ADMIN"],
    }).notNull(),
    status: text("status", { enum: ["PENDING", "APPROVED", "REJECTED", "DISPUTED"] })
      .notNull()
      .default("PENDING"),
    evidence: text("evidence"), // free text / JSON for rung-4 proof
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    decidedAt: integer("decided_at", { mode: "timestamp" }),
    decidedBy: text("decided_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => ({
    // OPE-1121 phase 1 — FK child columns with no index; every parent delete/merge scanned these.
    entityClaimsDecidedByIdx: index("idx_entity_claims_decided_by").on(t.decidedBy),
    entityIdx: index("idx_entity_claims_entity").on(t.entityType, t.entityId),
    userIdx: index("idx_entity_claims_user").on(t.userId),
    statusIdx: index("idx_entity_claims_status").on(t.status),
  })
);

// Self-serve claim verification tokens — OPE-63 (drizzle/0144). Generalized from
// the old `vendor_claim_tokens` (drizzle/0050) to cover any claimable entity via
// the polymorphic (entity_type, entity_id) pair — NO FK, same reasoning as
// entity_claims. SHA-256 hash of the raw token is stored; the raw token only ever
// exists in the verification email URL parameter.
//
// OPE-67 (drizzle/0145): `user_id` is now NULLABLE and an `email` column is added
// so `create_claim_invite` can mint a token for a COLD contact — a vendor/promoter
// listing's contact email that has no account yet. For a cold invite the token is
// (entity, email)-scoped with user_id NULL; redemption (once the invitee signs up
// with that email) fills user_id and writes the entity_claims INVITE_TOKEN row.
export const claimTokens = sqliteTable(
  "claim_tokens",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    // OPE-318 — PERFORMER added alongside entity_claims. These two enums are
    // independent and must move together: an invite token that cannot carry
    // PERFORMER would mint a link the redemption path then refuses.
    entityType: text("entity_type", {
      enum: ["VENDOR", "PROMOTER", "VENUE", "PERFORMER"],
    }).notNull(),
    entityId: text("entity_id").notNull(), // polymorphic — NO FK
    // Nullable: a cold invite has no account yet — filled at redemption.
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    // The invited email address for a cold invite (present when user_id is NULL).
    email: text("email"),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    // OPE-1121 phase 1 — FK child columns with no index; every parent delete/merge scanned these.
    claimTokensUserIdIdx: index("idx_claim_tokens_user_id").on(t.userId),
    entityIdx: index("idx_claim_tokens_entity").on(t.entityType, t.entityId),
    expiresIdx: index("idx_claim_tokens_expires").on(t.expiresAt),
  })
);

// Vendor slug history — for 301-redirecting old URLs after a slug change.
// drizzle/0038
export const vendorSlugHistory = sqliteTable(
  "vendor_slug_history",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    vendorId: text("vendor_id")
      .notNull()
      .references(() => vendors.id, { onDelete: "cascade" }),
    oldSlug: text("old_slug").$type<Slug>().notNull(),
    newSlug: text("new_slug").$type<Slug>().notNull(),
    changedAt: integer("changed_at", { mode: "timestamp" }).notNull(),
    changedBy: text("changed_by"),
  },
  (t) => ({
    oldSlugIdx: index("idx_vendor_slug_history_old_slug").on(t.oldSlug),
    vendorIdIdx: index("idx_vendor_slug_history_vendor_id").on(t.vendorId),
  })
);

// Event slug history — mirrors vendorSlugHistory for /events/[slug].
// drizzle/0061
export const eventSlugHistory = sqliteTable(
  "event_slug_history",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    oldSlug: text("old_slug").$type<Slug>().notNull(),
    newSlug: text("new_slug").$type<Slug>().notNull(),
    changedAt: integer("changed_at", { mode: "timestamp" }).notNull(),
    changedBy: text("changed_by"),
  },
  (t) => ({
    oldSlugIdx: index("idx_event_slug_history_old_slug").on(t.oldSlug),
    eventIdIdx: index("idx_event_slug_history_event_id").on(t.eventId),
  })
);

// ── Performer tracking (OPE-112, drizzle/0152, 2026-07-06) ────────────────────
// Net-new first-class entity for acts that appear at events (e.g. "Mr. Drew and
// His Animals Too" at the Monmouth Fair). Modeled as a full entity mirroring
// `vendors`/`event_vendors` so the same claim/enrichment/slug-history machinery
// applies. Phase 0 = schema only; tables are unused until Phase 1 (OPE-113).
//
// `act_category` is a plain TEXT column (NOT a DB enum) on purpose: the value set
// lives in the design doc's §3.1 which wasn't available at build time, and the
// sibling `vendors.vendor_type` is likewise free text with a TS-level vocabulary.
// Phase 1 will pin the allowed values in a TS enum (same pattern as
// enrichment_source) — a value-set change must not require a migration.
export const performers = sqliteTable(
  "performers",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    // Nullable (unlike vendors): a performer can exist unclaimed with no account.
    // Unique so a claimed performer maps to one user (NULLs are distinct in SQLite).
    userId: text("user_id")
      .unique()
      .references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    slug: text("slug").$type<Slug>().notNull().unique(),
    // PERSON = solo act; GROUP = band/troupe. TS-typed at the app layer.
    performerType: text("performer_type", { enum: ["PERSON", "GROUP"] }),
    // Free text; see the block comment above re: deferred enum.
    actCategory: text("act_category"),
    description: text("description"),
    website: text("website"),
    socialLinks: text("social_links"), // JSON
    imageUrl: text("image_url"),
    imageFocalX: real("image_focal_x").notNull().default(0.5),
    imageFocalY: real("image_focal_y").notNull().default(0.5),
    homeBaseCity: text("home_base_city"),
    homeBaseState: text("home_base_state"),
    contactName: text("contact_name"),
    contactEmail: text("contact_email"),
    contactPhone: text("contact_phone"),
    verified: integer("verified", { mode: "boolean" }).notNull().default(false),
    verifiedPro: integer("verified_pro", { mode: "boolean" }).notNull().default(false),
    // OPE-113 (drizzle/0153) — verify audit columns, mirroring vendors. The OPE-112
    // ticket's inline list omitted these; the design doc §3.1 includes them.
    verifiedProAt: integer("verified_pro_at", { mode: "timestamp" }),
    verifiedProBy: text("verified_pro_by").references(() => users.id, { onDelete: "set null" }),
    // Claimed tier — mirrors vendors.claimed.
    claimed: integer("claimed", { mode: "boolean" }).notNull().default(false),
    claimedAt: integer("claimed_at", { mode: "timestamp" }),
    claimedBy: text("claimed_by").references(() => users.id, { onDelete: "set null" }),
    // Enhanced Profile (paid tier) — mirrors vendors.
    enhancedProfile: integer("enhanced_profile", { mode: "boolean" }).notNull().default(false),
    enhancedProfileStartedAt: integer("enhanced_profile_started_at", { mode: "timestamp" }),
    enhancedProfileExpiresAt: integer("enhanced_profile_expires_at", { mode: "timestamp" }),
    // Enrichment + quality tracking — mirrors vendors §10.2.
    enrichmentSource: text("enrichment_source"),
    /**
     * When a render last LOOKED at this row, whether or not it wrote anything.
     *
     * This is the column a recency / "don't re-research yet" filter wants — it is
     * populated 485/485 across the NEEDS_ENRICHMENT queue and 28/28 for BLOCKED.
     * See the OPE-496 note on `lastEnrichedAt` for what happens when the two are
     * confused.
     */
    enrichmentAttemptedAt: integer("enrichment_attempted_at", { mode: "timestamp" }),
    domainHijacked: integer("domain_hijacked", { mode: "boolean" }).notNull().default(false),
    completenessScore: integer("completeness_score").notNull().default(0),
    // OPE-116 (drizzle/0154) — enrichment rails, mirroring promoters (drizzle/0140).
    // The enrich_performer pipeline drives these; NULL status = never assessed.
    enrichmentStatus: text("enrichment_status", {
      enum: ["NEEDS_ENRICHMENT", "IN_PROGRESS", "ENRICHED", "NO_SOURCE", "BLOCKED"],
    }),
    enrichmentCoverage: text("enrichment_coverage"), // JSON {image,description,socials,contact}
    /**
     * When a render last WROTE a field to this row. NOT "when did we last look".
     *
     * OPE-496 — these two columns are one word apart and mean different things,
     * and the drain lane keyed its recency filter on this one. It is NULL for 91%
     * of promoters (including 51 of 56 ENRICHED) precisely because most renders
     * find nothing to write, so the filter excluded almost nothing and the same
     * top-25 were re-rendered daily — ~2 promoters/day of real progress against a
     * 485-deep queue, with every call still returning success.
     *
     * A recency filter wants `enrichmentAttemptedAt` below. Use
     * `list_promoter_enrichment_queue`, which keys on the right one.
     */
    lastEnrichedAt: integer("last_enriched_at", { mode: "timestamp" }),
    enrichmentBlockedReason: text("enrichment_blocked_reason", {
      enum: ["js_gated", "host_gated", "parked", "hijacked", "no_image", "stale", "rate_limited"],
    }),
    // Soft-delete + redirect/alias — mirrors vendors.
    redirectToPerformerId: text("redirect_to_performer_id").references(
      (): AnySQLiteColumn => performers.id,
      { onDelete: "set null" }
    ),
    aliasOfPerformerId: text("alias_of_performer_id").references(
      (): AnySQLiteColumn => performers.id,
      { onDelete: "set null" }
    ),
    viewCount: integer("view_count").notNull().default(0),
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    /**
     * OPE-332 — `$onUpdateFn` is what makes this column trustworthy as an HTTP
     * validator. Before it, updated_at was set only where a writer remembered:
     * an audit found 36/58 event updates, 26/31 vendor, 16/17 promoter and 10/11
     * venue updates never touched it — including imageUrl, venueId and geocode
     * writes, all of which change the rendered page. A 304 built on that would
     * have told Google "unchanged" after a hero image swap.
     *
     * Fixing the ~100 call sites would have fixed today and started rotting
     * immediately. This fixes the type: every Drizzle update bumps it, and a
     * future writer cannot forget. The one deliberate exception is the view-count
     * increment, which goes through raw SQL precisely so page views don't
     * invalidate the validator — see event-detail-data.ts.
     *
     * Fails safe in the right direction: an unnecessary bump costs one extra 200,
     * a missed bump would serve stale content as fresh.
     */
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
  },
  (t) => ({
    // OPE-1121 phase 1 — FK child columns with no index; every parent delete/merge scanned these.
    performersAliasOfIdx: index("idx_performers_alias_of").on(t.aliasOfPerformerId),
    performersClaimedByIdx: index("idx_performers_claimed_by").on(t.claimedBy),
    performersRedirectToIdx: index("idx_performers_redirect_to").on(t.redirectToPerformerId),
    performersVerifiedProByIdx: index("idx_performers_verified_pro_by").on(t.verifiedProBy),
  })
);

// One row = one performance/set (an APPEARANCE), mirroring event_vendors. A
// performer can appear multiple times at one event (Sat 3 PM + Sun 10 AM), so the
// unique key MUST include performance_start — keying on
// (event_id, performer_id, event_day_id) alone would reject the second set.
// NOTE: SQLite treats NULLs as DISTINCT in a UNIQUE index, so when
// performance_start is NULL the app layer (Phase 1) must dedupe exact-duplicate
// appearances itself — the constraint won't.
export const eventPerformers = sqliteTable(
  "event_performers",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    performerId: text("performer_id")
      .notNull()
      .references(() => performers.id, { onDelete: "cascade" }),
    eventDayId: text("event_day_id").references(() => eventDays.id, { onDelete: "cascade" }),
    // Epoch-integer wall-clock (mode:"timestamp" = seconds-epoch), consistent
    // with events.start_date/end_date — NOT ISO strings.
    performanceStart: integer("performance_start", { mode: "timestamp" }),
    performanceEnd: integer("performance_end", { mode: "timestamp" }),
    stage: text("stage"),
    billing: text("billing", { enum: ["HEADLINER", "FEATURED", "SUPPORTING"] }),
    status: text("status", { enum: ["CONFIRMED", "PENDING", "CANCELLED"] })
      .notNull()
      .default("PENDING"),
    sourceUrl: text("source_url"),
    notes: text("notes"),
    // OPE-123 — appearance-level verification stamp. lastVerifiedAt = when this
    // appearance was last re-grounded against its source (stamped by
    // set_event_performer_status / _slot); lastVerifiedSource = the URL used.
    lastVerifiedAt: integer("last_verified_at", { mode: "timestamp" }),
    lastVerifiedSource: text("last_verified_source"),
    // OPE-958 — the OPE-692 snapshot + recheck model on appearances (drizzle/
    // 0340). `source_url` stays the ACQUISITION record and is never rewritten;
    // `last_verified_source` is the re-verification target and is where a
    // corrected source SUPERSEDES (John, 2026-09-30). These describe
    // `last_verified_source` as read at the last verification, so a pass that
    // cannot re-fetch can still compare. NULL on every pre-0340 row.
    sourceTitle: text("source_title"),
    sourceExcerpt: text("source_excerpt"),
    sourceContentHash: text("source_content_hash"),
    sourceFetchedAt: integer("source_fetched_at", { mode: "timestamp" }),
    recheckState: text("recheck_state", {
      enum: ["unchecked", "confirmed", "changed", "unreachable"],
    }),
    recheckAt: integer("recheck_at", { mode: "timestamp" }),
    recheckNote: text("recheck_note"),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  },
  (t) => ({
    appearanceUnique: uniqueIndex("idx_event_performers_unique").on(
      t.eventId,
      t.performerId,
      t.eventDayId,
      t.performanceStart
    ),
    eventIdx: index("idx_event_performers_event").on(t.eventId),
    performerIdx: index("idx_event_performers_performer").on(t.performerId),
    eventDayIdx: index("idx_event_performers_event_day").on(t.eventDayId),
    // OPE-123 — stalest-first ordering for the re-verification drain.
    lastVerifiedIdx: index("idx_event_performers_last_verified").on(t.lastVerifiedAt),
  })
);

// Performer slug history — mirrors vendorSlugHistory for /performers/[slug] 301s.
export const performerSlugHistory = sqliteTable(
  "performer_slug_history",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    performerId: text("performer_id")
      .notNull()
      .references(() => performers.id, { onDelete: "cascade" }),
    oldSlug: text("old_slug").$type<Slug>().notNull(),
    newSlug: text("new_slug").$type<Slug>().notNull(),
    changedAt: integer("changed_at", { mode: "timestamp" }).notNull(),
    changedBy: text("changed_by"),
  },
  (t) => ({
    oldSlugIdx: index("idx_performer_slug_history_old_slug").on(t.oldSlug),
    performerIdIdx: index("idx_performer_slug_history_performer_id").on(t.performerId),
  })
);

/**
 * OPE-471 — slug history for `event_series` (drizzle/0209).
 *
 * The one entity of seven that could not 301 on rename. It stayed theoretical
 * until something needed to retire a series slug — the duplicate-parent
 * consolidation needs ~115 — and these are not cold URLs:
 * `/events/the-big-e-eastern-states-exposition-ma` holds 19 clicks and 2,434
 * impressions at position 5.1, while its clean twin is unknown to Google.
 * Retiring the duplicate without a 301 would destroy the only ranking asset
 * several fairs have.
 *
 * Mirrors {@link eventSlugHistory}, `new_slug` included: the middleware walks
 * chains, so a slug that moves twice needs every hop, not just its origin.
 */
export const seriesSlugHistory = sqliteTable(
  "series_slug_history",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    seriesId: text("series_id")
      .notNull()
      .references(() => eventSeries.id, { onDelete: "cascade" }),
    oldSlug: text("old_slug").$type<Slug>().notNull(),
    newSlug: text("new_slug").$type<Slug>().notNull(),
    changedAt: integer("changed_at", { mode: "timestamp" }).notNull(),
    changedBy: text("changed_by"),
  },
  (t) => [
    // OPE-1395 (drizzle/0374) — the non-unique twin was dropped; this UNIQUE
    // one (drizzle/0209) is the index that exists in D1.
    uniqueIndex("idx_series_slug_history_old_slug_unique").on(t.oldSlug),
    index("idx_series_slug_history_series_id").on(t.seriesId),
  ]
);

// Venue slug history — mirrors eventSlugHistory for /venues/[slug].
// drizzle/0109 (E remainder, Dev backlog 2026-06-05). Populated by
// merge_venue so the merged-away slug 301-redirects to the keeper via
// the slug-history walker in src/middleware.ts.
export const venueSlugHistory = sqliteTable(
  "venue_slug_history",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    venueId: text("venue_id")
      .notNull()
      .references(() => venues.id, { onDelete: "cascade" }),
    oldSlug: text("old_slug").$type<Slug>().notNull(),
    newSlug: text("new_slug").$type<Slug>().notNull(),
    changedAt: integer("changed_at", { mode: "timestamp" }).notNull(),
    changedBy: text("changed_by"),
  },
  (t) => ({
    oldSlugIdx: index("idx_venue_slug_history_old_slug").on(t.oldSlug),
    venueIdIdx: index("idx_venue_slug_history_venue_id").on(t.venueId),
  })
);

// Promoter slug history — mirrors eventSlugHistory for /promoters/[slug].
// drizzle/0109 (E remainder, Dev backlog 2026-06-05). Same shape as
// venueSlugHistory; the merge_promoter tool writes here even though it
// hard-deletes the duplicate row (ON DELETE CASCADE then runs, which is
// fine — the rows that mattered for redirects existed at the moment of
// the merge, and the cascade only fires once the row is gone).
export const promoterSlugHistory = sqliteTable(
  "promoter_slug_history",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }),
    oldSlug: text("old_slug").$type<Slug>().notNull(),
    newSlug: text("new_slug").$type<Slug>().notNull(),
    changedAt: integer("changed_at", { mode: "timestamp" }).notNull(),
    changedBy: text("changed_by"),
  },
  (t) => ({
    oldSlugIdx: index("idx_promoter_slug_history_old_slug").on(t.oldSlug),
    promoterIdIdx: index("idx_promoter_slug_history_promoter_id").on(t.promoterId),
  })
);

// Blog slug history — mirrors eventSlugHistory for /blog/[slug].
// drizzle/0087. blog_post_id points at the SUCCESSOR post so the FK
// cascade behaves sensibly across both the rename case (post still
// lives at its new slug) and the consolidation case (deleted post's
// slug redirects to a different, living successor).
export const blogSlugHistory = sqliteTable(
  "blog_slug_history",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    blogPostId: text("blog_post_id")
      .notNull()
      .references(() => blogPosts.id, { onDelete: "cascade" }),
    oldSlug: text("old_slug").$type<Slug>().notNull(),
    newSlug: text("new_slug").$type<Slug>().notNull(),
    changedAt: integer("changed_at", { mode: "timestamp" }).notNull(),
    changedBy: text("changed_by"),
  },
  (t) => ({
    oldSlugIdx: index("idx_blog_slug_history_old_slug").on(t.oldSlug),
    blogPostIdIdx: index("idx_blog_slug_history_blog_post_id").on(t.blogPostId),
  })
);

/**
 * OPE-1117 (drizzle/0301) — "a human looked at this flagged pair and they are
 * two different events."
 *
 * The third of three duplicate facts, and deliberately its own table rather
 * than a column on `events`:
 *
 *   events.possible_duplicate_of    — a MATCHER suspected this. A guess.
 *   events.rejected_as_duplicate_of — a HUMAN ruled it IS a duplicate.
 *   event_duplicate_dismissals      — a HUMAN ruled it is NOT.
 *
 * Writing a dismissal into either `events` column would poison the second:
 * `update_event_status` defaults `rejected_as_duplicate_of` FROM
 * `possible_duplicate_of`, so a later, unrelated rejection of a dismissed row
 * would silently become a duplicate adjudication against an event it does not
 * duplicate — and OPE-450 exists precisely because those adjudications are
 * trusted. Keyed on the PAIR, so a row that is later flagged against a
 * different candidate re-enters the queue instead of inheriting the verdict.
 */
export const eventDuplicateDismissals = sqliteTable(
  "event_duplicate_dismissals",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    /** The candidate the matcher named. No FK: the verdict outlives a deleted candidate. */
    candidateId: text("candidate_id").notNull(),
    dismissedBy: text("dismissed_by"),
    dismissedAt: integer("dismissed_at", { mode: "timestamp" }).notNull(),
    note: text("note"),
  },
  (t) => ({
    pairIdx: uniqueIndex("uq_event_duplicate_dismissals_pair").on(t.eventId, t.candidateId),
  })
);

// Admin actions audit log — drizzle/0039.
// Generic enough for non-vendor actions later; first user is the Enhanced
// Profile lifecycle (activate / expire_set / auto_expire).
export const adminActions = sqliteTable(
  "admin_actions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    action: text("action").notNull(), // "enhanced_profile.activate", etc.
    actorUserId: text("actor_user_id"), // null for cron-driven
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    payloadJson: text("payload_json"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    targetIdx: index("idx_admin_actions_target").on(t.targetType, t.targetId),
    createdAtIdx: index("idx_admin_actions_created_at").on(t.createdAt),
  })
);

// OPE-1651 — field-level edit history (drizzle/0420). Append-only: one row per
// field whose value actually changed, written by the shared
// `buildFieldHistoryRows` helper (./field-history) from every wired write path.
// Not provenance — `event_data_citations` says WHY we believe a value; this says
// WHAT changed, WHO changed it, and THROUGH WHICH tool/route.
export const entityFieldHistory = sqliteTable(
  "entity_field_history",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    entityType: text("entity_type", {
      enum: ["event", "vendor", "venue", "promoter"],
    }).notNull(),
    entityId: text("entity_id").notNull(),
    // The DB column name (snake_case), so it matches the MCP parameter names.
    field: text("field").notNull(),
    // Normalized text forms, stored in FULL — truncated history defeats the purpose.
    oldValue: text("old_value"),
    newValue: text("new_value"),
    // A user id, or `system:<name>` for a cron / pipeline with no user.
    actor: text("actor").notNull(),
    // The tool or route that wrote it: `mcp:update_event`, `api:PATCH /api/vendor/profile`.
    source: text("source").notNull(),
    // One id per write call, so the fields one call changed group together.
    requestId: text("request_id"),
    changedAt: integer("changed_at", { mode: "timestamp" }).notNull(),
  },
  (t) => ({
    entityIdx: index("idx_entity_field_history_entity").on(t.entityType, t.entityId, t.changedAt),
    changedAtIdx: index("idx_entity_field_history_changed_at").on(t.changedAt),
  })
);

// Event Vendors junction table
export const eventVendors = sqliteTable(
  "event_vendors",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    vendorId: text("vendor_id")
      .notNull()
      .references(() => vendors.id, { onDelete: "cascade" }),
    boothInfo: text("booth_info"),
    status: text("status", {
      enum: [
        "INVITED",
        "INTERESTED",
        "APPLIED",
        "WAITLISTED",
        "APPROVED",
        "CONFIRMED",
        "REJECTED",
        "WITHDRAWN",
        "CANCELLED",
        // OPE-1805 — shown publicly with a "Tentative" marker. A TS-only enum
        // (SQLite has no CHECK on this column), so no migration.
        "TENTATIVE",
      ],
    })
      .default("APPLIED")
      .notNull(),
    paymentStatus: text("payment_status", {
      enum: ["NOT_REQUIRED", "PENDING", "PAID", "REFUNDED", "OVERDUE"],
    })
      .default("NOT_REQUIRED")
      .notNull(),
    // Participation mode (drizzle/0071, 2026-05-16). Orthogonal to `status`,
    // which captures commitment lifecycle. EXHIBITOR = takes booth space;
    // SPONSOR_ONLY = logo/program presence, no booth; SPONSOR_AND_EXHIBITOR
    // = both. Public event pages split this into Exhibitors + Sponsors
    // sections; JSON-LD emits SPONSOR_ONLY/SPONSOR_AND_EXHIBITOR in the
    // schema.org `sponsor` array, EXHIBITOR/SPONSOR_AND_EXHIBITOR in
    // `performer`.
    participationType: text("participation_type", {
      enum: ["EXHIBITOR", "SPONSOR_ONLY", "SPONSOR_AND_EXHIBITOR"],
    })
      .default("EXHIBITOR")
      .notNull(),
    // F — K18 Phase 1 (drizzle/0114, 2026-06-06). Optional per-occurrence
    // scoping for recurring-event series. NULL = series-wide (regular
    // participant, applies to every occurrence — preserves pre-K18
    // behavior). Set = vendor participates on THIS event_day only.
    // ON DELETE CASCADE — when an event_day is deleted, its date-scoped
    // vendor links go with it; series-wide (NULL) links are untouched.
    eventDayId: text("event_day_id").references(() => eventDays.id, { onDelete: "cascade" }),
    // OPE-316 — per-LINK public visibility. A vendor may want participation
    // RECORDED but not SHOWN (the LeafFilter case): the row keeps counting for
    // admin roster views, coverage stats and analytics; it just renders nowhere
    // public.
    //
    // Deliberately a column and NOT another `status` value. `status` is a
    // workflow state with ~52 consumers, roughly 40 of which don't filter on
    // it — widening that enum would silently expose hidden links through every
    // unfiltered reader. A NOT NULL DEFAULT true column is invisible to every
    // existing reader; only the public boundary (isPubliclyVisibleVendorLink)
    // opts in.
    publicVisible: integer("public_visible", { mode: "boolean" }).notNull().default(true),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  },
  (table) => [
    // OPE-1121 phase 1 — FK child columns with no index; every parent delete/merge scanned these.
    index("idx_event_vendors_event_day_id").on(table.eventDayId),
    index("idx_eventvendors_eventid_status").on(table.eventId, table.status),
    index("idx_eventvendors_vendorid").on(table.vendorId),
    // K18 Phase 1: new index shapes for per-occurrence queries.
    index("idx_eventvendors_event_day_id").on(table.eventId, table.eventDayId),
    index("idx_eventvendors_vendor_day_id").on(table.vendorId, table.eventDayId),
    // K18 Phase 1 replaces the unconditional (event_id, vendor_id) unique
    // with two partial indexes (SQLite NULL-distinct gotcha — a bare
    // UNIQUE(event_id, vendor_id, event_day_id) would NOT prevent two
    // series-wide rows for the same pair). Partial (a) enforces at most
    // one series-wide row per (event, vendor); partial (b) enforces at
    // most one per-day row per (event, vendor, event_day_id). A vendor
    // linked both series-wide AND on a specific date is intentionally
    // allowed — "regular participant, plus has a featured slot on Jul 3".
    uniqueIndex("idx_eventvendors_series_unique")
      .on(table.eventId, table.vendorId)
      .where(sql`${table.eventDayId} IS NULL`),
    uniqueIndex("idx_eventvendors_perday_unique")
      .on(table.eventId, table.vendorId, table.eventDayId)
      .where(sql`${table.eventDayId} IS NOT NULL`),
  ]
);

/**
 * OPE-1618 — one row per spreadsheet row a promoter (or an operator for them)
 * committed. UNIQUE(promoter, file hash, row) makes re-uploading the same file
 * create nothing new. `outcome`: `created` (a PENDING event) or `update_staged`
 * (the row matched the promoter's own event; the differences are held in
 * `proposed_changes` for review and the event carries a
 * `promoter_import_update` review flag — nothing is written to it).
 */
export const promoterImportRows = sqliteTable(
  "promoter_import_rows",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }),
    fileHash: text("file_hash").notNull(),
    fileName: text("file_name"),
    rowNumber: integer("row_number").notNull(),
    // OPE-1620 — `cancel_staged`: the promoter API asked to cancel; held for review.
    outcome: text("outcome", { enum: ["created", "update_staged", "cancel_staged"] }).notNull(),
    eventId: text("event_id").references(() => events.id, { onDelete: "set null" }),
    /** JSON: the row's values as read. */
    rowValues: text("row_values").notNull(),
    /** JSON: { field: { current, proposed } } — only for update_staged. */
    proposedChanges: text("proposed_changes"),
    uploadedBy: text("uploaded_by"),
    /** `portal` (the promoter), `operator` (admin/MCP on the promoter's behalf) or
     *  `api` (OPE-1620 — the promoter's signed API; file_hash is `api:<key_id>:<request_id>`). */
    channel: text("channel", { enum: ["portal", "operator", "api"] }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("uq_promoter_import_rows_file_row").on(t.promoterId, t.fileHash, t.rowNumber),
    index("idx_promoter_import_rows_event").on(t.eventId),
  ]
);

/**
 * OPE-1620 — a promoter's API keys (drizzle/0411). `keyId` is the public half
 * (`mmk_…`); `secret` is the HMAC-SHA256 key, stored in D1 like
 * `syndication_subscribers.signing_secret` because the server must hold it to
 * verify. It is returned once, at creation, and never listed or logged.
 */
export const promoterApiKeys = sqliteTable(
  "promoter_api_keys",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyId: text("key_id").notNull(),
    secret: text("secret").notNull(),
    createdByUserId: text("created_by_user_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
    revokedAt: integer("revoked_at", { mode: "timestamp" }),
    /**
     * OPE-1625 (drizzle/0418) — a TEST key can never publish: every write
     * endpoint answers the dry-run report and the route gets a read-only db.
     */
    isTest: integer("is_test", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    uniqueIndex("uq_promoter_api_keys_key_id").on(t.keyId),
    index("idx_promoter_api_keys_promoter").on(t.promoterId),
  ]
);

/** OPE-1620 — request ids seen per key, for replay rejection. Pruned to a day on write. */
export const promoterApiRequests = sqliteTable(
  "promoter_api_requests",
  {
    keyId: text("key_id").notNull(),
    requestId: text("request_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("uq_promoter_api_requests_key_request").on(t.keyId, t.requestId),
    index("idx_promoter_api_requests_created").on(t.createdAt),
  ]
);

/**
 * OPE-1620 — the promoter's own id for one of its events. UNIQUE(promoter,
 * external_id) makes the API's upsert idempotent. `eventId` is NULL only while
 * the create that claimed the ref is in flight.
 */
export const promoterApiEventRefs = sqliteTable(
  "promoter_api_event_refs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    eventId: text("event_id").references(() => events.id, { onDelete: "cascade" }),
    /** The key that created the ref (audit only; not an FK). */
    keyId: text("key_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("uq_promoter_api_event_refs_external").on(t.promoterId, t.externalId),
    index("idx_promoter_api_event_refs_event").on(t.eventId),
    index("idx_promoter_api_event_refs_updated").on(t.updatedAt),
  ]
);

/** OPE-1613 — the authority rungs a citation can record (drizzle/0406, TS-only enum). */
export const CITATION_PROVENANCE_KINDS = [
  "feed",
  "organizer_website",
  "validated_contact",
  "operator",
  "extraction",
  // OPE-1618 — a claimed promoter's own spreadsheet upload in the portal.
  "promoter_portal",
  // OPE-1620 — a claimed promoter's signed API call (the key_id is in the citation).
  "promoter_api",
] as const;
export type CitationProvenanceKind = (typeof CITATION_PROVENANCE_KINDS)[number];

// Event Data Citations table — provenance log for event field values that come
// from external sources (homepage hero, press release, vendor PDF, etc.). One
// row per citation, not per field; lifecycle (active / superseded / rejected /
// stale) resolves which row is the current authority. The denormalized
// columns on events (estimatedAttendance, vendorFeeMinCents, etc.) stay as
// the consumer-facing cache of the current `active` citation. See
// MMATF-Analysis/MMATF-Automation-Spec.md §4.3.1.
export const eventDataCitations = sqliteTable(
  "event_data_citations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    fieldName: text("field_name").notNull(),
    value: text("value").notNull(),
    year: integer("year"),
    sourceUrl: text("source_url").notNull(),
    sourceName: text("source_name"),
    sourceType: text("source_type", {
      enum: [
        "official_website",
        "news_article",
        "press_release",
        "social_media",
        "user_submitted",
        "other",
      ],
    }).notNull(),
    confidence: real("confidence"),
    state: text("state", {
      enum: ["active", "superseded", "rejected", "stale"],
    })
      .notNull()
      .default("active"),
    notes: text("notes"),
    supersedesCitationId: text("supersedes_citation_id").references(
      (): AnySQLiteColumn => eventDataCitations.id,
      { onDelete: "set null" }
    ),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    // OPE-692 (drizzle/0256) — the citation's own evidence, captured at write
    // time so a later pass need not re-fetch a URL it cannot reach.
    //
    // An unattended pass's `web_fetch` accepts a URL only from a user message, a
    // prior fetch, or a search result. A URL read from THIS table is none of
    // those, so `source_url` has been write-only: it records that a source
    // existed, and nothing can ask it a second question. These four turn "the
    // URL is unreachable" from evidence about the EVENT into evidence about the
    // URL — which is a different and much safer conclusion.
    /** `<title>` / main heading as served when the citation was written. */
    sourceTitle: text("source_title"),
    /** Short verbatim extract that supports `value`. The quotable part. */
    sourceExcerpt: text("source_excerpt"),
    /** sha256 of the extracted text, first 16 hex chars — same convention as
     *  `inbound_emails.content_sha256_first16`. Cheap change detection. */
    sourceContentHash: text("source_content_hash"),
    sourceFetchedAt: integer("source_fetched_at", { mode: "timestamp" }),
    /**
     * OPE-692 — the outcome of the last attempt to re-read `source_url`.
     *
     * `unreachable` is the load-bearing value: recording it makes a dead end a
     * FACT ON THE CITATION rather than something each pass rediscovers
     * privately and then has to guess about. Null means never attempted, which
     * is different from attempted-and-failed.
     */
    recheckState: text("recheck_state", {
      enum: ["unchecked", "confirmed", "changed", "unreachable"],
    }),
    recheckAt: integer("recheck_at", { mode: "timestamp" }),
    /** Why, in words — the refusal reason, or what changed. */
    recheckNote: text("recheck_note"),
    /**
     * OPE-1613 (drizzle/0406) — which rung of the authority ladder this value
     * sits on: validated_contact > feed / organizer_website > extraction, with
     * operator keeping its standing. NULL = written before 0406; readers report
     * `unclassified` and never derive a rung from `source_type`.
     */
    provenanceKind: text("provenance_kind", { enum: CITATION_PROVENANCE_KINDS }),
    /**
     * OPE-1693 step 3 (drizzle/0469) — a dated PDF of the organizer page, kept
     * as proof of what it said. Written by the nightly capture
     * (mcp-server/src/citations/evidence-capture.ts) for `official_website`
     * citations, one capture per (event, source_url). The PDF lives in the
     * PRIVATE R2 bucket `mmatf-citation-evidence` (no public domain; objects
     * expire after 730 days) and is read only through the admin tool
     * `get_citation_evidence`.
     *
     * `evidence_attempted_at` is set on every attempt, success or not; a page
     * that keeps failing stops after `evidence_attempts` reaches the max.
     */
    evidencePdfKey: text("evidence_pdf_key"),
    evidenceCapturedAt: integer("evidence_captured_at", { mode: "timestamp" }),
    evidenceAttemptedAt: integer("evidence_attempted_at", { mode: "timestamp" }),
    /** Why the last capture failed (short code from the snapshot client). Null on success. */
    evidenceError: text("evidence_error"),
    /**
     * Attempts so far. A temporary failure (timeout, 429, 5xx, network) is
     * retried, spaced EVIDENCE_RETRY_SPACING_HOURS apart, up to
     * EVIDENCE_MAX_ATTEMPTS; a final one (blocked host, challenge page, 401/403/
     * 404/410, no PDF, too large) jumps straight to the max.
     */
    evidenceAttempts: integer("evidence_attempts").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    // OPE-1693 step 3 — "which official-website citations still owe a PDF?"
    index("idx_citations_evidence_owed").on(
      table.sourceType,
      table.evidencePdfKey,
      table.createdAt
    ),
    // OPE-1121 phase 1 — FK child columns with no index; every parent delete/merge scanned these.
    index("idx_event_data_citations_created_by").on(table.createdBy),
    index("idx_event_data_citations_supersedes").on(table.supersedesCitationId),
    index("idx_citations_event_field").on(table.eventId, table.fieldName),
    // OPE-692 — "which citations has nobody been able to re-check?"
    index("idx_citations_recheck_state").on(table.recheckState, table.recheckAt),
    index("idx_citations_event_state").on(table.eventId, table.state),
    index("idx_citations_state").on(table.state),
    // OPE-502 (drizzle/0220) — source-first reads. Every index above leads
    // with event_id, which answers "this event's provenance" and nothing
    // about "what else did this URL produce". Needed once OPE-433 makes a
    // blast-radius lookup a pre-write check rather than an audit query.
    index("idx_citations_source_url").on(table.sourceUrl),
    index("idx_citations_created_at").on(table.createdAt, table.id),
  ]
);

// Event Days table - per-day schedules for multi-day events
/**
 * OPE-709 — application ROUTES per event, one row per route.
 *
 * `events.application_url` / `application_instructions` / `application_deadline`
 * held exactly ONE route, and all 105 rows using it were the commercial-vendor
 * lane. A photographer asking how to enter the Cummington photography contest
 * could not be answered from our own data — not because we lacked coverage, but
 * because there was nowhere to put the answer. Cummington's own
 * `application_instructions` says "entries run through the Exhibitor Entry page"
 * and then offers no link, because no column existed to hold it.
 *
 * ── Two levels, not three (ruled 2026-08-31) ──────────────────────────────
 *
 * A lane can repeat with a free-text `department`, rather than a second table
 * and a department taxonomy we have no evidence for. This is forced by the data:
 * Topsfield's single exhibitor lane spreads TWENTY-EIGHT DAYS internally —
 * Farm Photography closes 9/5, Fine Arts and Crafts 9/7, Beekeeping 9/23,
 * Cattle 10/3 — and Durham splits inside photography alone (prints close 9/14,
 * digital 9/11). One deadline per lane would be wrong on arrival.
 *
 * ── The dates are nullable and that is load-bearing ───────────────────────
 *
 * Same rule as `event_days.openTime` (DQ4): NULL means "not confirmed", and
 * NOTHING may fabricate a default. In particular a deadline must NEVER be
 * inferred from the event's own start date — The Big E's photography entries
 * closed in JUNE for a September fair, while Topsfield's close five days before
 * theirs. There is no rule to infer from, and a guessed deadline that makes
 * someone miss an entry is worse than no deadline at all. This is the
 * `dates_confirmed` failure (OPE-433) waiting to happen in a new table.
 *
 * ── `contactEmail` exists because two live rows needed it ─────────────────
 *
 * Two APPROVED events stored a bare `mailto:` in `application_url` — their
 * application route genuinely IS "email the secretary". Dropping them would
 * discard a working route for two public events; storing them as a URL is a lie
 * about what they are. See the migration for the four values cleaned.
 */
/**
 * OPE-1580 — a blank vendor form a person posted to one dated event's page.
 * Never written automatically. `expires_at` ends it, so a form never carries
 * over to next year's occurrence.
 */
export const eventDocuments = sqliteTable(
  "event_documents",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    r2Key: text("r2_key").notNull().unique(),
    displayName: text("display_name").notNull(),
    /** From the file's bytes, never what the sender declared. */
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    /** One of EVENT_DOCUMENT_KINDS. */
    kind: text("kind").notNull(),
    year: integer("year").notNull(),
    sourceOrganizer: text("source_organizer").notNull(),
    sourceInboundEmailId: text("source_inbound_email_id"),
    sourceAttachmentIndex: integer("source_attachment_index"),
    sourceUrl: text("source_url"),
    receivedAt: integer("received_at", { mode: "timestamp" }).notNull(),
    postedBy: text("posted_by"),
    postedAt: integer("posted_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    /** "live" or "withdrawn". */
    status: text("status").notNull().default("live"),
    withdrawnReason: text("withdrawn_reason"),
    withdrawnAt: integer("withdrawn_at", { mode: "timestamp" }),
  },
  (t) => ({
    byEvent: index("idx_event_documents_event").on(t.eventId, t.status),
  })
);

export const eventApplications = sqliteTable(
  "event_applications",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    /** One of EVENT_APPLICATION_LANES. Text rather than a CHECK so a new lane
     *  does not need a table rebuild; the Zod layer is the gate. */
    lane: text("lane").notNull(),
    /** Free text as printed by the fair — "Farm Photography", "Cattle",
     *  "Digital Division 4". NULL means the row covers the whole lane. */
    department: text("department"),
    url: text("url"),
    /** For routes that are an email address, not a page. */
    contactEmail: text("contact_email"),
    notes: text("notes"),
    /**
     * Epoch seconds, or NULL for "not confirmed". NEVER defaulted.
     *
     * ── The `closes_at` contract (OPE-750, decided 2026-09-02) ──────────────
     *
     * `closes_at` is an INSTANT: the last moment an entry is accepted. The
     * stored convention is **23:59:59 in `VENUE_TZ`** on the date the organizer
     * published — which lands at `03:59:59Z` the following day in EDT. 74 of
     * the 74 live `exhibitor_competition` rows already hold exactly that.
     *
     * It is NOT the noon-UTC anchor used by `events.start_date` /
     * `events.application_deadline` (OPE-307). That anchor is correct for a
     * value meaning "a calendar DAY" and wrong for one meaning "a deadline",
     * because an instant comparison against a noon anchor marks entries closed
     * at 08:00 ET on the closing morning — sixteen hours early, in the
     * direction that costs someone their entry. drizzle/0257 backfilled
     * `events.application_deadline` straight into this column and so imported
     * nine noon/UTC-anchored rows; drizzle/0258 re-anchored them.
     *
     * ⚠️ Readers must NOT lean on the stored time-of-day being correct.
     * `bucketEntryDeadline` decides open-vs-closed with `hasCalendarDayPassed`
     * precisely so a fourth convention arriving from some future writer is
     * harmless rather than silently early. Normalising the data and hardening
     * the reader are both required; neither alone survives the next writer.
     */
    opensAt: integer("opens_at", { mode: "timestamp" }),
    closesAt: integer("closes_at", { mode: "timestamp" }),
    /**
     * OPE-794 — is there a booth to apply FOR? One of VENDOR_CAPACITY_STATUSES.
     *
     * Per-LANE deliberately: a fair can be full for crafters and open for food
     * trucks, and OPE-709 already made the lane the unit an applicant deals
     * with. Putting it on `events` would force one answer for all of them.
     *
     * ⚠️ Defaults to 'UNKNOWN', NOT 'OPEN'. An optimistic default asserts
     * something nobody checked — the `dates_confirmed DEFAULT true` failure
     * (OPE-433) in a new column. Readers must not render UNKNOWN as "open".
     */
    capacityStatus: text("capacity_status").notNull().default("UNKNOWN"),
    /**
     * When the capacity claim was true. NULL for UNKNOWN.
     *
     * Capacity is the most perishable field on the record: "full" in September
     * says nothing about January, and a stale FULL is exactly as wrong as a
     * stale OPEN — it hides a show a vendor could have applied to. Nullable and
     * never inferred, same contract as `closesAt`.
     */
    capacityAsOf: integer("capacity_as_of", { mode: "timestamp" }),
    /**
     * The qualifier a bare enum cannot hold — "first floor sold out, second
     * floor tables still available" (Manchester Grange, 2026-08-27).
     *
     * Free text on purpose. Partial capacity is real but its shape is not:
     * modelling floors, sections and categories would be inventing a taxonomy
     * from one specimen. The enum carries the decision; this carries the detail.
     */
    capacityNote: text("capacity_note"),
    /**
     * OPE-1512 — the "vendors wanted" call: JSON arrays of free-text categories
     * the organizer is still looking for / has enough of. Same uncontrolled
     * space as `vendors.sells_category` (OPE-1164). NULL = no call published —
     * an empty list is stored as NULL too. Read with `parseVendorCategories`.
     */
    categoriesWanted: text("categories_wanted"),
    categoriesFull: text("categories_full"),
    /** When the call was true. Never inferred, never defaulted. */
    categoriesAsOf: integer("categories_as_of", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
  },
  (t) => ({
    byEvent: index("idx_event_applications_event").on(t.eventId),
    byLane: index("idx_event_applications_lane").on(t.lane),
    /**
     * At most ONE whole-lane row per event. Department rows are unconstrained,
     * because a fair legitimately has many.
     *
     * Partial, and on `department IS NULL` specifically: SQLite treats NULLs as
     * DISTINCT in a unique index, so a plain unique on (event_id, lane,
     * department) would permit unlimited duplicate whole-lane rows — the exact
     * hole it would look like it was closing.
     */
    oneWholeLanePerEvent: uniqueIndex("idx_event_applications_one_per_lane")
      .on(t.eventId, t.lane)
      .where(sql`${t.department} IS NULL`),
  })
);

export const eventDays = sqliteTable("event_days", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  eventId: text("event_id")
    .notNull()
    .references(() => events.id, { onDelete: "cascade" }),
  date: text("date").notNull(), // "YYYY-MM-DD" format
  // DQ4 (drizzle/0118, 2026-06-08) — openTime / closeTime are nullable.
  // NULL means "hours not yet confirmed" (no fabricated default). Ingest
  // paths that previously defaulted to "10:00"/"18:00" or "09:00"/"17:00"
  // now write NULL and set events.flaggedForReview=1 for operator triage.
  // Render layer (DailyScheduleDisplay) falls back to "Hours not yet
  // confirmed" when both are null on a row. See email §C and runbook
  // docs/runbooks/dq4-9-5-daily-sweep.md.
  openTime: text("open_time"), // "HH:MM" 24-hour format, or NULL
  closeTime: text("close_time"), // "HH:MM" 24-hour format, or NULL
  // OPE-1069 (drizzle/0297) — 1 when a writer LOOKED and the organizer
  // publishes no closing time. Distinguishes a settled finding from a research
  // gap: a NULL close_time with this set is NOT "hours unknown" for the review
  // flag (hours-review-flag.ts), and renders as "no published closing time".
  closeTimeUnpublished: integer("close_time_unpublished").notNull().default(0),
  // OPE-1256 (drizzle/0347) — 1 when a writer LOOKED and the organizer
  // publishes NO hours for this day at all. Like closeTimeUnpublished, a
  // settled finding: the day no longer counts as "hours unknown".
  hoursUnpublished: integer("hours_unpublished").notNull().default(0),
  notes: text("notes"),
  /**
   * OPE-572 — operator/provenance notes for this day. NEVER rendered publicly.
   *
   * `notes` above is visitor-facing prose ("Opening day", "Veterans free with
   * ID") and is printed verbatim in the Dates block. It was also the only
   * writable text field on this row, so day-level provenance went there too and
   * 44 rows leaked `Source: …` audit prose onto live pages.
   *
   * Anything that is about WHERE the hours came from belongs here. If you are
   * writing "Source:", a URL, or a fetch date, it is this column.
   */
  internalNotes: text("internal_notes"),
  closed: integer("closed", { mode: "boolean" }).default(false),
  vendorOnly: integer("vendor_only", { mode: "boolean" }).default(false),
  // F2 (drizzle/0120, 2026-06-08) — per-occurrence image + focal-point.
  // A series event can carry distinct art per occurrence (e.g. seasonal
  // farmers markets with different posters per month). v1 consumers:
  // admin create_event_day / update_event_day MCP tools accept these
  // args. Deferred for v1: public per-day image strip, JSON-LD
  // subEvent.image, series-event grid using per-occurrence art.
  imageUrl: text("image_url"),
  imageFocalX: real("image_focal_x").notNull().default(0.5),
  imageFocalY: real("image_focal_y").notNull().default(0.5),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

/**
 * OPE-1151 (drizzle/0367) — PRIVATE operator/analyst notes for an event.
 * NEVER rendered, never read by the main app.
 *
 * A separate table, deliberately NOT an `events.internal_notes` column: the
 * events row was serialized whole on public surfaces (`eventJoinProjection`
 * carried every events column until OPE-1387 made it the `publicEventColumns`
 * allow-list; any remaining full-row select that reaches a "use client"
 * component ships the RSC payload). A private column there would need
 * stripping at every such site — the OPE-1084 leak class. No
 * `select().from(events)` can reach this table.
 *
 * `events.access_notes` is PUBLIC visitor copy (admission, accessibility,
 * who may attend). Sweep findings, venue checks, "verify …", source citations
 * and ticket references belong HERE. Written by MCP `update_event`
 * (`internal_notes`), read by `get_event_details_admin`.
 */
export const eventInternalNotes = sqliteTable("event_internal_notes", {
  eventId: text("event_id")
    .primaryKey()
    .references(() => events.id, { onDelete: "cascade" }),
  notes: text("notes").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// User Favorites table
export const userFavorites = sqliteTable(
  "user_favorites",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    favoritableType: text("favoritable_type", {
      enum: ["EVENT", "VENUE", "VENDOR", "PROMOTER"],
    }).notNull(),
    favoritableId: text("favoritable_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  },
  (table) => [index("idx_userfavorites_userid_type").on(table.userId, table.favoritableType)]
);

// Notifications table
export const notifications = sqliteTable("notifications", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  read: integer("read", { mode: "boolean" }).default(false),
  data: text("data"),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// NextAuth tables
export const accounts = sqliteTable("accounts", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  provider: text("provider").notNull(),
  providerAccountId: text("provider_account_id").notNull(),
  refreshToken: text("refresh_token"),
  accessToken: text("access_token"),
  expiresAt: integer("expires_at"),
  tokenType: text("token_type"),
  scope: text("scope"),
  idToken: text("id_token"),
  sessionState: text("session_state"),
});

export const sessions = sqliteTable("sessions", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  sessionToken: text("session_token").notNull().unique(),
  expires: integer("expires", { mode: "timestamp" }).notNull(),
});

export const verificationTokens = sqliteTable("verification_tokens", {
  identifier: text("identifier").notNull(),
  token: text("token").notNull(),
  expires: integer("expires", { mode: "timestamp" }).notNull(),
});

export const newsletterSubscribers = sqliteTable(
  "newsletter_subscribers",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    email: text("email").notNull().unique(),
    source: text("source"),
    confirmed: integer("confirmed", { mode: "boolean" }).default(false).notNull(),
    unsubscribed: integer("unsubscribed", { mode: "boolean" }).default(false).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    // OPE-389 — WHEN the flags flipped, not just whether.
    //
    // `confirmed` recorded that someone double-opted-in but not when, so
    // time-to-confirm was unmeasurable: the 0→1 flip left no trace, and the
    // `newsletter_confirm` analytics rows carry empty properties and no email,
    // so they cannot be joined back to a subscriber either. The registration
    // path got this right years earlier — `users.email_verified` is a timestamp,
    // which is exactly what lets a threshold be learned from the observed
    // distribution instead of guessed.
    //
    // NULL on a confirmed row means "confirmed before this column existed",
    // and stays NULL: there is no joinable signal to recover the real time from,
    // and a fabricated timestamp would corrupt the very distribution the column
    // exists to measure.
    confirmedAt: integer("confirmed_at", { mode: "timestamp" }),
    /** Set by BOTH unsubscribe paths — the API route and the inbound-email
     *  handler. Cleared on re-opt-in, so it always means "the CURRENT
     *  unsubscribe", never a stale one from a previous cycle. */
    unsubscribedAt: integer("unsubscribed_at", { mode: "timestamp" }),
    /** OPE-466 — WHY, not just whether and when. The inbound-email path writes
     *  the flag off a classifier verdict alone, so a disputed removal had no
     *  answer available. Holds the phrase the sender actually wrote (e.g.
     *  "unsubscribe", "remove me") or a short marker for the deliberate paths
     *  ("one-click", "api"). NULL on rows unsubscribed before this existed —
     *  left NULL rather than backfilled, since a fabricated reason in the one
     *  column meant to be trustworthy is worse than an honest blank. */
    unsubscribeEvidence: text("unsubscribe_evidence"),
    // SHA-256 hex digest of the random 32-byte confirmation token. The raw
    // token only exists in the confirmation email URL — see
    // src/lib/email/newsletter-confirm-token.ts. NULL once the subscription
    // is confirmed (token consumed and cleared).
    confirmationTokenHash: text("confirmation_token_hash"),
    // Confirmation token expiry — 24h after issue. NULL when no token is
    // outstanding.
    confirmationExpires: integer("confirmation_expires", { mode: "timestamp" }),
  },
  (table) => ({
    emailIdx: index("idx_newsletter_email").on(table.email),
    confirmationTokenHashIdx: index("idx_newsletter_confirmation_token_hash").on(
      table.confirmationTokenHash
    ),
  })
);

/**
 * OPE-170 / OPE-169 — one row per sent newsletter issue. Written by the
 * broadcast send path (OPE-169) at send time; read by the public archive
 * (`/newsletter` + `/newsletter/{slug}`, OPE-170). `html` is the fully-rendered
 * issue body; the web page wraps it in the site shell. `sentAt` is null only for
 * a draft record created before the send completes.
 */
export const newsletterIssues = sqliteTable(
  "newsletter_issues",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    slug: text("slug").notNull().unique(),
    subject: text("subject").notNull(),
    html: text("html").notNull(),
    sentAt: integer("sent_at", { mode: "timestamp" }),
    /**
     * OPE-359 — which audience this issue was written for: 'weekend' (public
     * consumer digest) or 'vendor' ("New This Week").
     *
     * The public /newsletter archive filters on this. Default 'weekend' is
     * chosen so that a writer who forgets to set it produces the SAFE outcome —
     * an issue missing from the vendor archive — rather than leaking a vendor
     * issue into the public consumer listing.
     */
    audience: text("audience").notNull().default("weekend"),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  },
  (table) => ({
    sentAtIdx: index("idx_newsletter_issues_sent_at").on(table.sentAt),
    audienceIdx: index("idx_newsletter_issues_audience").on(table.audience, table.sentAt),
  })
);

/** The newsletter audiences. Mirrors NEWSLETTER_LISTS (OPE-191). */
export const NEWSLETTER_AUDIENCES = ["weekend", "vendor"] as const;
export type NewsletterAudience = (typeof NEWSLETTER_AUDIENCES)[number];

/**
 * Content link index. Maintained by `syncContentLinks` whenever a blog post
 * body is written; never edited manually.
 *
 * source_type is currently only BLOG_POST but has room to grow (e.g. PAGE).
 * target_id is nullable: if the referenced slug doesn't resolve to an existing
 * event/vendor/venue row, the link is still recorded with target_slug so the
 * broken-link surface can show it.
 */
export const contentLinks = sqliteTable(
  "content_links",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    sourceType: text("source_type", { enum: ["BLOG_POST"] }).notNull(),
    sourceId: text("source_id").notNull(),
    targetType: text("target_type", { enum: ["EVENT", "VENDOR", "VENUE", "BLOG_POST"] }).notNull(),
    targetSlug: text("target_slug").notNull(),
    targetId: text("target_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    // Stamped after we successfully fire a promoter blog-mention email for
    // this row. NULL means we haven't notified yet (or this link type isn't
    // notifiable). See src/lib/content-links-sync.ts for the firing logic.
    notifiedAt: integer("notified_at", { mode: "timestamp" }),
  },
  (table) => ({
    // Migration drizzle/0086 created this as UNIQUE INDEX; the schema
    // declaration must mirror it so future drizzle-kit diffs stay clean
    // (same hygiene reason as the user_roles unique index above).
    uniqueIdx: uniqueIndex("idx_content_links_unique").on(
      table.sourceType,
      table.sourceId,
      table.targetType,
      table.targetSlug
    ),
    targetIdIdx: index("idx_content_links_target_id").on(table.targetType, table.targetId),
    targetSlugIdx: index("idx_content_links_target_slug").on(table.targetType, table.targetSlug),
    sourceIdx: index("idx_content_links_source").on(table.sourceType, table.sourceId),
  })
);

export const passwordResetTokens = sqliteTable(
  "password_reset_tokens",
  {
    token: text("token").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expires: integer("expires", { mode: "timestamp" }).notNull(),
    // NOTE: migration 0028 set the SQL default to `unixepoch('now')` (seconds),
    // but mode: "timestamp" expects ms. Drizzle's $defaultFn wins on every
    // insert path Drizzle controls, so the SQL default is dormant. If anyone
    // ever inserts via raw `wrangler d1 execute`, they'll create 1970 dates.
    // Don't lean on the SQL default — always go through Drizzle.
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  },
  (table) => ({
    userIdIdx: index("idx_password_reset_tokens_user_id").on(table.userId),
    expiresIdx: index("idx_password_reset_tokens_expires").on(table.expires),
  })
);

// Event Schema.org Data table - stores fetched schema.org markup from ticket URLs
export const eventSchemaOrg = sqliteTable("event_schema_org", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  eventId: text("event_id")
    .notNull()
    .unique()
    .references(() => events.id, { onDelete: "cascade" }),
  ticketUrl: text("ticket_url"),
  rawJsonLd: text("raw_json_ld"), // Raw JSON-LD blob for audit/debugging
  // Normalized schema.org fields
  schemaName: text("schema_name"),
  schemaDescription: text("schema_description"),
  schemaStartDate: integer("schema_start_date", { mode: "timestamp" }),
  schemaEndDate: integer("schema_end_date", { mode: "timestamp" }),
  schemaVenueName: text("schema_venue_name"),
  schemaVenueAddress: text("schema_venue_address"),
  schemaVenueCity: text("schema_venue_city"),
  schemaVenueState: text("schema_venue_state"),
  schemaVenueLat: real("schema_venue_lat"),
  schemaVenueLng: real("schema_venue_lng"),
  schemaImageUrl: text("schema_image_url"),
  schemaTicketUrl: text("schema_ticket_url"),
  // Integer cents (post-0048). Mirrors the events.ticket_price_*_cents +
  // vendor_fee_*_cents convention so SchemaOrgPanel can compare without
  // multiplying. Inputs converted at the API boundary via dollarsToCents().
  schemaPriceMinCents: integer("schema_price_min_cents"),
  schemaPriceMaxCents: integer("schema_price_max_cents"),
  schemaEventStatus: text("schema_event_status"), // EventScheduled, EventCancelled, etc.
  schemaOrganizerName: text("schema_organizer_name"),
  schemaOrganizerUrl: text("schema_organizer_url"),
  // Fetch status tracking
  status: text("status", { enum: ["pending", "available", "not_found", "invalid", "error"] })
    .default("pending")
    .notNull(),
  lastFetchedAt: integer("last_fetched_at", { mode: "timestamp" }),
  lastError: text("last_error"),
  fetchCount: integer("fetch_count").default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
});

// API Tokens table — for MCP server / external API authentication
export const apiTokens = sqliteTable("api_tokens", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  name: text("name").notNull().default("Default"),
  lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  /**
   * OPE-903 — NULL means "never expires". Nullable with no default so every
   * pre-existing token keeps working until somebody deliberately sets one.
   */
  expiresAt: integer("expires_at", { mode: "timestamp" }),
  /**
   * OPE-903 — NULL means "not revoked". Set it and the next MCP call using
   * this token gets the same 401 an unknown token gets.
   */
  revokedAt: integer("revoked_at", { mode: "timestamp" }),
});

// Blog Posts table
export const blogPosts = sqliteTable(
  "blog_posts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    title: text("title").notNull(),
    slug: text("slug").$type<Slug>().notNull().unique(),
    body: text("body").notNull(), // Markdown content
    excerpt: text("excerpt"),
    authorId: text("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tags: text("tags").default("[]"),
    categories: text("categories").default("[]"),
    faqs: text("faqs").notNull().default("[]"),
    featuredImageUrl: text("featured_image_url"),
    // F1 (drizzle/0119, 2026-06-08) — focal-point columns. Last entity
    // type to join the focal-point system (events/venues/vendors/promoters
    // got them in drizzle/0115). Default 0.5/0.5 = center; BlogPostCard
    // reads via focalPointGravity() which short-circuits center → undefined
    // so pre-F1 derivative cache keys are preserved.
    imageFocalX: real("image_focal_x").notNull().default(0.5),
    imageFocalY: real("image_focal_y").notNull().default(0.5),
    status: text("status", { enum: ["DRAFT", "PUBLISHED"] })
      .default("DRAFT")
      .notNull(),
    publishDate: integer("publish_date", { mode: "timestamp" }),
    metaTitle: text("meta_title"),
    metaDescription: text("meta_description"),
    // Homepage ranking inputs (drizzle/0128, 2026-06-23). view_count is a coarse
    // popularity signal incremented on the ISR-cached blog detail render (counts
    // regenerations, not raw views — relative, fine for ranking). featured is an
    // editorial pin fed to the scorer as a strong weighted boost. See
    // src/lib/blog/homepage-ranking.ts.
    viewCount: integer("view_count").notNull().default(0),
    featured: integer("featured", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    /**
     * OPE-332 — `$onUpdateFn` is what makes this column trustworthy as an HTTP
     * validator. Before it, updated_at was set only where a writer remembered:
     * an audit found 36/58 event updates, 26/31 vendor, 16/17 promoter and 10/11
     * venue updates never touched it — including imageUrl, venueId and geocode
     * writes, all of which change the rendered page. A 304 built on that would
     * have told Google "unchanged" after a hero image swap.
     *
     * Fixing the ~100 call sites would have fixed today and started rotting
     * immediately. This fixes the type: every Drizzle update bumps it, and a
     * future writer cannot forget. The one deliberate exception is the view-count
     * increment, which goes through raw SQL precisely so page views don't
     * invalidate the validator — see event-detail-data.ts.
     *
     * Fails safe in the right direction: an unnecessary bump costs one extra 200,
     * a missed bump would serve stale content as fresh.
     */
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    index("idx_blogposts_status_publishdate").on(table.status, table.publishDate),
    index("idx_blogposts_authorid").on(table.authorId),
    index("idx_blogposts_status_featured").on(table.status, table.featured),
  ]
);

// Relations
export const usersRelations = relations(users, ({ one, many }) => ({
  promoter: one(promoters, { fields: [users.id], references: [promoters.userId] }),
  vendor: one(vendors, { fields: [users.id], references: [vendors.userId] }),
  favorites: many(userFavorites),
  notifications: many(notifications),
  accounts: many(accounts),
  sessions: many(sessions),
  apiTokens: many(apiTokens),
  blogPosts: many(blogPosts),
}));

export const venuesRelations = relations(venues, ({ many }) => ({
  events: many(events),
}));

export const promotersRelations = relations(promoters, ({ one, many }) => ({
  user: one(users, { fields: [promoters.userId], references: [users.id] }),
  events: many(events),
}));

export const eventsRelations = relations(events, ({ one, many }) => ({
  promoter: one(promoters, { fields: [events.promoterId], references: [promoters.id] }),
  venue: one(venues, { fields: [events.venueId], references: [venues.id] }),
  // EH3 P0 — the series this occurrence belongs to (NULL for standalone events).
  series: one(eventSeries, { fields: [events.seriesId], references: [eventSeries.id] }),
  eventVendors: many(eventVendors),
  eventDays: many(eventDays),
  schemaOrg: one(eventSchemaOrg, { fields: [events.id], references: [eventSchemaOrg.eventId] }),
  dataCitations: many(eventDataCitations),
}));

// EH3 P0 — a series owns many dated occurrences (its events rows) and carries
// default venue/promoter. No reads wired yet; defined for P2 query ergonomics.
export const eventSeriesRelations = relations(eventSeries, ({ one, many }) => ({
  venue: one(venues, { fields: [eventSeries.venueId], references: [venues.id] }),
  promoter: one(promoters, { fields: [eventSeries.promoterId], references: [promoters.id] }),
  occurrences: many(events),
}));

export const eventSchemaOrgRelations = relations(eventSchemaOrg, ({ one }) => ({
  event: one(events, { fields: [eventSchemaOrg.eventId], references: [events.id] }),
}));

export const eventDaysRelations = relations(eventDays, ({ one }) => ({
  event: one(events, { fields: [eventDays.eventId], references: [events.id] }),
}));

export const vendorsRelations = relations(vendors, ({ one, many }) => ({
  user: one(users, { fields: [vendors.userId], references: [users.id] }),
  eventVendors: many(eventVendors),
}));

export const eventVendorsRelations = relations(eventVendors, ({ one }) => ({
  event: one(events, { fields: [eventVendors.eventId], references: [events.id] }),
  vendor: one(vendors, { fields: [eventVendors.vendorId], references: [vendors.id] }),
}));

/**
 * OPE-433 scope 4 — field-level provenance for `venues` and `event_days`
 * (drizzle/0208).
 *
 * Same shape as {@link eventDataCitations}, addressed by `(entityType,
 * entityId)` instead of a foreign key to one table.
 *
 * ── Why a sibling rather than generalising the existing table ────────────
 *
 * Generalising `event_data_citations` would mean making `event_id` nullable
 * and adding an entity key, putting all 72 existing references and 6 modules on
 * the hook — including `dates-confirmed-basis.ts`, which scope 1 just wired the
 * confidence flag to. A widening that silently changes what an existing query
 * counts is the enum-widening failure this repo already has a lesson for, and
 * the reward would be one fewer table. If the two are ever unified it should be
 * a deliberate migration with the consumers audited, not a side effect of
 * adding venue provenance.
 *
 * `entityType` deliberately excludes `EVENT`: events have their own table, and
 * accepting them here would create two answers to one question.
 *
 * ⚠️ Not backfilled. Where a source is unrecoverable, absence is the correct
 * record — inventing one is the fabricated-fact failure this ticket exists to
 * close.
 */
export const entityDataCitations = sqliteTable(
  "entity_data_citations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    entityType: text("entity_type", { enum: ["VENUE", "EVENT_DAY"] }).notNull(),
    entityId: text("entity_id").notNull(),
    fieldName: text("field_name").notNull(),
    value: text("value").notNull(),
    sourceUrl: text("source_url").notNull(),
    sourceName: text("source_name"),
    sourceType: text("source_type", {
      enum: [
        "official_website",
        "news_article",
        "press_release",
        "social_media",
        "user_submitted",
        "other",
      ],
    }).notNull(),
    confidence: real("confidence"),
    state: text("state", { enum: ["active", "superseded", "rejected", "stale"] })
      .notNull()
      .default("active"),
    notes: text("notes"),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_entity_citations_entity").on(t.entityType, t.entityId),
    index("idx_entity_citations_field").on(t.entityType, t.entityId, t.fieldName),
    index("idx_entity_citations_state").on(t.state, t.createdAt),
  ]
);

export const eventDataCitationsRelations = relations(eventDataCitations, ({ one }) => ({
  event: one(events, { fields: [eventDataCitations.eventId], references: [events.id] }),
  createdByUser: one(users, {
    fields: [eventDataCitations.createdBy],
    references: [users.id],
  }),
  supersedes: one(eventDataCitations, {
    fields: [eventDataCitations.supersedesCitationId],
    references: [eventDataCitations.id],
    relationName: "citation_supersession",
  }),
}));

export const userFavoritesRelations = relations(userFavorites, ({ one }) => ({
  user: one(users, { fields: [userFavorites.userId], references: [users.id] }),
}));

export const notificationsRelations = relations(notifications, ({ one }) => ({
  user: one(users, { fields: [notifications.userId], references: [users.id] }),
}));

export const accountsRelations = relations(accounts, ({ one }) => ({
  user: one(users, { fields: [accounts.userId], references: [users.id] }),
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));

export const apiTokensRelations = relations(apiTokens, ({ one }) => ({
  user: one(users, { fields: [apiTokens.userId], references: [users.id] }),
}));

export const blogPostsRelations = relations(blogPosts, ({ one }) => ({
  author: one(users, { fields: [blogPosts.authorId], references: [users.id] }),
}));

// Analytics Events table — server-side event tracking.
// timestamp: seconds-epoch (Drizzle mode:"timestamp" stores Math.floor(date.getTime() / 1000)). Migrated from raw seconds
// in 0043 — single timestamp convention across the codebase.
export const analyticsEvents = sqliteTable(
  "analytics_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventName: text("event_name").notNull(),
    eventCategory: text("event_category").notNull(),
    timestamp: integer("timestamp", { mode: "timestamp" }).notNull(),
    properties: text("properties").default("{}"),
    userId: text("user_id"),
    source: text("source"),
  },
  (table) => [
    index("idx_analytics_events_name_ts").on(table.eventName, table.timestamp),
    index("idx_analytics_events_category_ts").on(table.eventCategory, table.timestamp),
    // OPE-1573 — range COUNT / MAX(timestamp) from the admin analytics tiles.
    index("idx_analytics_events_timestamp").on(table.timestamp),
  ]
);

// Site Health — see drizzle/0034_add_site_health.sql
// All *At columns: seconds-epoch (mode:"timestamp"). Migrated from raw seconds in 0043.
export const healthIssues = sqliteTable(
  "health_issues",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    fingerprint: text("fingerprint").notNull().unique(),
    source: text("source").notNull(),
    issueType: text("issue_type").notNull(),
    severity: text("severity").notNull(),
    url: text("url"),
    message: text("message"),
    firstDetectedAt: integer("first_detected_at", { mode: "timestamp" }).notNull(),
    lastDetectedAt: integer("last_detected_at", { mode: "timestamp" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
    /**
     * OPE-373 (drizzle/0184) — HOW the row closed. See HEALTH_RESOLUTION_REASON.
     * `resolved_at` alone cannot distinguish "we proved it is fixed" from "we
     * stopped seeing it", and treating those as the same fact is how a blind
     * spot reads as a recovery. NULL on rows resolved before the migration —
     * their reason is genuinely unknown and guessing would defeat the purpose.
     */
    resolutionReason: text("resolution_reason"),
    /**
     * OPE-382 (drizzle/0188) — when re-verify last ATTEMPTED this row, set
     * whatever the attempt concluded.
     *
     * The re-verify batch used to order by `last_detected_at`, which is a
     * property of the SCAN, not of re-verify. A row re-verify cannot close
     * (undecidable, or decidable-and-genuinely-still-broken) keeps its position
     * forever, so the same head of the queue is re-fetched every run while the
     * rest starves. Measured 2026-08-13: the two 5xx rows sat at ranks 80 and
     * 107 behind a 40-row limit and had never once been fetched.
     *
     * Ordering by this column instead makes the pass a round-robin: every open
     * row is visited within ceil(open / limit) runs, because an attempt advances
     * the cursor even when it resolves nothing. NULL sorts first in SQLite ASC,
     * so rows never yet attempted go to the front — which is the behaviour we
     * want on the migration's first run.
     */
    lastReverifiedAt: integer("last_reverified_at", { mode: "timestamp" }),
  },
  (table) => [
    index("idx_health_issues_source").on(table.source, table.lastDetectedAt),
    index("idx_health_issues_open").on(table.resolvedAt),
    index("idx_health_issues_resolution_reason").on(table.resolutionReason, table.resolvedAt),
    // OPE-382 — serves the re-verify pick: open rows, oldest attempt first.
    index("idx_health_issues_reverify").on(table.resolvedAt, table.lastReverifiedAt),
    // OPE-1573 (drizzle/0415) — Overview tab `count(*) WHERE first_detected_at >= ?`.
    index("idx_health_issues_first_detected").on(table.firstDetectedAt),
  ]
);

/**
 * OPE-365 (R1, drizzle/0186) — "a human owes this person a response".
 *
 * Distinct from `inbound_emails.flagged_for_review`, which records classifier
 * UNCERTAINTY. Conflating the two inverted the outcome: the clearer a customer
 * described their problem, the higher the confidence, and the less likely
 * anyone saw it.
 */
export const supportObligations = sqliteTable(
  "support_obligations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /** UNIQUE — makes the writer and the backfill idempotent by construction. */
    inboundEmailId: text("inbound_email_id")
      .notNull()
      .unique()
      .references(() => inboundEmails.id), // OPE-1121 (0310): NO ACTION, NOT NULL forbids SET NULL
    fromAddress: text("from_address").notNull(),
    subject: text("subject"),
    /**
     * Recorded, NEVER used to decide whether to open the record. Kept so the
     * inversion this table fixes stays measurable.
     */
    classifiedConfidence: real("classified_confidence"),
    openedAt: integer("opened_at", { mode: "timestamp" }).notNull(),
    /** See SUPPORT_OBLIGATION_STATUS. */
    status: text("status").notNull().default("open"),
    closedAt: integer("closed_at", { mode: "timestamp" }),
    closedBy: text("closed_by"),
    closeNote: text("close_note"),
    /**
     * OPE-1510 — `support` (the OPE-365 queue) or `contact` (a known contact
     * wrote in and John owes them a reply). See SUPPORT_OBLIGATION_KIND.
     */
    kind: text("kind").notNull().default("support"),
    /** OPE-1510 — reply-by time for a `contact` obligation; NULL on `support`. */
    targetAt: integer("target_at", { mode: "timestamp" }),
  },
  (table) => [index("idx_support_obligations_status").on(table.status, table.openedAt)]
);

/** OPE-1510 — countable apart: a `contact` obligation carries a target. */
export const SUPPORT_OBLIGATION_KIND = {
  SUPPORT: "support",
  CONTACT: "contact",
} as const;

/**
 * OPE-365 — `answered` and `not_an_obligation` stay distinct on purpose.
 *
 * Collapsing them into "closed" makes a drained queue and an ignored queue look
 * identical, which is the exact failure sitting in inbound_exceptions today
 * (depth 33, outflow_1d 0, drain_ratio_7d 0).
 */
export const SUPPORT_OBLIGATION_STATUS = {
  OPEN: "open",
  /** A human replied. The obligation was real and is discharged. */
  ANSWERED: "answered",
  /** Cold outreach, vendor spam — no reply was owed. */
  NOT_AN_OBLIGATION: "not_an_obligation",
  /** Same person, same thread, already tracked elsewhere. */
  DUPLICATE: "duplicate",
  /**
   * OPE-1510 — the only manual close of a `contact` obligation, and it needs a
   * note. Everything else about a contact closes on a reply that was sent.
   */
  NOT_NEEDED: "not_needed",
} as const;

export type SupportObligationStatus =
  (typeof SUPPORT_OBLIGATION_STATUS)[keyof typeof SUPPORT_OBLIGATION_STATUS];

/**
 * OPE-368 (R4, drizzle/0185) — drafts refused by the EMAIL_REPLY_ENABLED gate.
 *
 * A refused reply used to return `disabled:true` and discard the prose. The
 * attempt was invisible to every detector we run, and the work was simply lost.
 * This is the waiting room: the draft survives, the refusal is countable, and
 * an operator has something to act on.
 */
export const pendingEmailReplies = sqliteTable(
  "pending_email_replies",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    inboundEmailId: text("inbound_email_id")
      .notNull()
      .references(() => inboundEmails.id, { onDelete: "cascade" }), // OPE-1121 (0309)
    toAddress: text("to_address").notNull(),
    subject: text("subject"),
    bodyText: text("body_text").notNull(),
    /** Agent code or admin user id — so "which lane keeps hitting this" is answerable. */
    requestedBy: text("requested_by"),
    requestedAt: integer("requested_at", { mode: "timestamp" }).notNull(),
    /** pending | approved | discarded | sent | superseded. See PENDING_REPLY_STATUS. */
    status: text("status").notNull().default("pending"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    reviewNote: text("review_note"),
    /**
     * OPE-635 — the message that actually discharged this draft.
     *
     * The column existed from the start and NO path ever wrote it. It is the
     * missing link between an approved draft and the delivery that settled it,
     * and it is now required to reach `superseded`.
     */
    sentMessageId: text("sent_message_id"),
  },
  (table) => [
    index("idx_pending_email_replies_status").on(table.status, table.requestedAt),
    index("idx_pending_email_replies_inbound").on(table.inboundEmailId),
  ]
);

/**
 * OPE-368 — `approved` is deliberately distinct from `sent`.
 *
 * An admin approving a draft records the human decision. Delivery still
 * respects EMAIL_REPLY_ENABLED: routing around an operator's stop-gate from
 * inside the very feature that gate exists to stop would encode exactly the
 * wrong lesson.
 *
 * OPE-635 — that reasoning is right and survives. What was wrong was the
 * sentence that used to end this comment: *"Approved drafts go out when John
 * flips the flag, not before."* **Nothing drains this queue.** A reply approved
 * 2026-08-17 sat undelivered for 13 days; the flag was set true on 2026-08-30
 * and nothing flushed, because there is no flusher. `approved` records a
 * decision and delivery remains manual — which is a defensible design, but it
 * was being described as the opposite, so a reviewer who approved a draft had
 * every reason to believe the customer would receive it.
 *
 * `superseded` is the exit `approved` never had. A draft delivered by some
 * other route (a hand-sent `reply_to_inbound_email`, say) had nowhere to go:
 * settled drafts were not re-reviewable, so the row stayed `approved` forever
 * as a duplicate-send hazard for whatever drain gets built later. Closing that
 * out previously required a raw D1 UPDATE around the state machine.
 */
export const PENDING_REPLY_STATUS = {
  PENDING: "pending",
  APPROVED: "approved",
  DISCARDED: "discarded",
  SENT: "sent",
  /** Delivered by another path; carries the discharging `sent_message_id`. */
  SUPERSEDED: "superseded",
} as const;

export type PendingReplyStatus = (typeof PENDING_REPLY_STATUS)[keyof typeof PENDING_REPLY_STATUS];

/**
 * OPE-596 — operator-INITIATED outbound, in its own table.
 *
 * ── Why not reuse `pending_email_replies` ────────────────────────────────
 * John's ruling, item 3, and the reason is in the column list above:
 * `inbound_email_id` is `NOT NULL`. That coupling is load-bearing — every row
 * in that table answers "which submission is this a reply to", and the review
 * tools, the threading headers and the ledger join all lean on it.
 *
 * Operator-initiated mail has no inbound. Generalising the existing table would
 * mean dropping that NOT NULL, which weakens a constraint that is currently
 * doing real work, for the benefit of a row shape that shares only its status
 * machine. A sibling table keeps both honest.
 *
 * ── Why a second flag ─────────────────────────────────────────────────────
 * `EMAIL_REPLY_ENABLED` keeps meaning exactly what it means for the inbound
 * queue. This queue is governed by `OPERATOR_OUTBOUND_ENABLED`, and John's
 * guardrail is that it ships **OFF**: the build going in does not by itself put
 * mail in front of anyone. The flip is his, made when he is ready.
 */
export const operatorOutboundDrafts = sqliteTable(
  "operator_outbound_drafts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    bodyText: text("body_text").notNull(),
    /**
     * Why this is being sent, in the composer's own words. Not the body —
     * a reviewer needs to know the PURPOSE before reading the prose, and a
     * draft with no stated reason is one nobody can approve responsibly.
     */
    reason: text("reason").notNull(),
    /** Optional subject of the mail: 'vendor' | 'promoter' | 'event' | … */
    relatedEntityType: text("related_entity_type"),
    relatedEntityId: text("related_entity_id"),
    /** Agent code or admin user id — so "which lane composed this" is answerable. */
    composedBy: text("composed_by"),
    composedAt: integer("composed_at", { mode: "timestamp" }).notNull(),
    /** pending | approved | discarded | sent. Shares PENDING_REPLY_STATUS. */
    status: text("status").notNull().default("pending"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    reviewNote: text("review_note"),
    sentAt: integer("sent_at", { mode: "timestamp" }),
    sentMessageId: text("sent_message_id"),
    /**
     * OPE-1510 — the inbound this draft answers, NULL on a composed draft. The
     * partial unique index makes the contact lane idempotent per message, and a
     * send through this link threads the reply and closes the obligation.
     */
    inboundEmailId: text("inbound_email_id").references(() => inboundEmails.id, {
      onDelete: "set null",
    }),
  },
  (table) => [
    uniqueIndex("uq_operator_outbound_inbound")
      .on(table.inboundEmailId)
      .where(sql`${table.inboundEmailId} IS NOT NULL`),
    index("idx_operator_outbound_status").on(table.status, table.composedAt),
    index("idx_operator_outbound_entity").on(table.relatedEntityType, table.relatedEntityId),
  ]
);

/**
 * OPE-373 — the closure reasons, ordered by strength of evidence.
 *
 * `no_longer_detected` is deliberately the weakest and is never to be read as
 * recovery: it means the scan stopped observing the row, which is as consistent
 * with our having gone blind as with the problem having gone away.
 */
export const HEALTH_RESOLUTION_REASON = {
  /** We fetched the live URL and the condition is provably gone. */
  VERIFIED_FIXED: "verified_fixed",
  /** Google's inspection returned PASS/SUCCESS. */
  PASSED_INSPECTION: "passed_inspection",
  /** A legitimate 301 to an already-indexed URL (isRedirectToIndexed). */
  LEGITIMATE_REDIRECT: "legitimate_redirect",
  /** Never should have been raised — e.g. OPE-372's non-canonical URLs. */
  WITHDRAWN: "withdrawn",
  /** The scan stopped seeing it. Absence of evidence, not evidence of fix. */
  NO_LONGER_DETECTED: "no_longer_detected",
  /**
   * OPE-1280 — a fresh check of the same URL now reads a DIFFERENT non-green
   * verdict. The old condition is provably gone; it is not "fixed".
   */
  SUPERSEDED: "superseded",
} as const;

export type HealthResolutionReason =
  (typeof HEALTH_RESOLUTION_REASON)[keyof typeof HEALTH_RESOLUTION_REASON];

export const healthIssueSnoozes = sqliteTable("health_issue_snoozes", {
  fingerprint: text("fingerprint").primaryKey(),
  snoozedUntil: integer("snoozed_until", { mode: "timestamp" }).notNull(),
  snoozedBy: text("snoozed_by").notNull(),
  snoozedAt: integer("snoozed_at", { mode: "timestamp" }).notNull(),
  note: text("note"),
});

export const gscInspectionState = sqliteTable(
  "gsc_inspection_state",
  {
    url: text("url").primaryKey(),
    lastInspectedAt: integer("last_inspected_at", { mode: "timestamp" }).notNull(),
    lastVerdict: text("last_verdict"),
    lastCoverageState: text("last_coverage_state"),
    source: text("source").notNull().default("sitemap"),
  },
  (table) => [index("idx_gsc_inspection_state_stale").on(table.lastInspectedAt)]
);

// OPE-91 (drizzle/0151, 2026-07-04) — per-URL Bing indexation state, the Bing
// analogue of gsc_inspection_state. Populated by the daily Bing inspection sweep
// (src/lib/bing-inspection-sweep.ts) via Bing's GetUrlInfo, and read by the
// /admin/blog "Bing" column. Blog-first: the sweep keys `${HOST}/blog/${slug}`,
// least-recently-checked first, mirroring the gsc sweep's blog tier.
export const bingInspectionState = sqliteTable(
  "bing_inspection_state",
  {
    url: text("url").primaryKey(),
    // Bing's GetUrlInfo IsPage flag — whether Bing has the URL indexed. Nullable
    // when Bing has no record of the URL yet.
    isIndexed: integer("is_indexed", { mode: "boolean" }),
    lastCrawled: integer("last_crawled", { mode: "timestamp" }),
    crawlError: text("crawl_error"),
    lastCheckedAt: integer("last_checked_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("idx_bing_inspection_state_stale").on(table.lastCheckedAt)]
);
export type BingInspectionStateRow = typeof bingInspectionState.$inferSelect;

// K10 (drizzle/0097, analyst 2026-06-01 EVE) — Search Console "milestone"
// emails. Holds the "Congrats on X clicks in 28 days" growth notifications
// Google sends. Source-of-truth for the SEO milestone growth chart on
// /admin/analytics (B2 / K11). Backs the line chart of `threshold` over
// `email_date`, plus the four stat cards (latest / earliest / count /
// May ramp). siteUrl filter is critical — the table also holds milestones
// for the Maine Cardworks property; the MMATF chart must scope by
// site_url='https://meetmeatthefair.com/'.
//
// Nothing populates this automatically (MMATF doesn't read the inbox);
// rows are added manually as Google sends the emails. A future cron
// could snapshot the GSC clicks figure and INSERT a row when a threshold
// is first crossed.
export const gscMilestoneEmails = sqliteTable(
  "gsc_milestone_emails",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    metric: text("metric").notNull().default("clicks"),
    windowDays: integer("window_days").notNull().default(28),
    threshold: integer("threshold").notNull(),
    // Google's cited impact date — nullable because not every milestone
    // email includes one explicitly.
    reachedDate: text("reached_date"),
    /**
     * OPE-456 — `anchored` | `unanchored` | NULL(unknown, pre-dates the column).
     * Which sentence the date came from. An unanchored parse on a forwarded
     * email is the forward header's date, not Google's; the correction path
     * lets an anchored value supersede a weaker one but never the reverse.
     */
    reachedDateSource: text("reached_date_source"),
    emailDate: text("email_date").notNull(),
    siteUrl: text("site_url").notNull().default("https://meetmeatthefair.com/"),
    source: text("source").notNull().default("google_search_console_email"),
    note: text("note"),
    // SECONDS-epoch (unixepoch() in SQL default) per
    // [[reference_drizzle_timestamp_mode_is_seconds]] — mode:"timestamp"
    // gives the same shape as createdAt fields on neighboring tables.
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    // UNIQUE on (metric, windowDays, threshold, emailDate) so re-running
    // a backfill or re-receiving a duplicate Google email doesn't create
    // duplicate rows. Mirrors drizzle/0097.
    uniqueIndex("idx_gsc_milestone_unique").on(t.metric, t.windowDays, t.threshold, t.emailDate),
  ]
);

// OPE-310 (A9, drizzle/0190) — `gsc_monthly_summary` was DROPPED 2026-08-14,
// authorized by John. It was a false affordance: a table nothing read, that a
// future operator might reasonably have kept hand-filling.
//
// Its two hand-transcribed rows (May 2026 Google + Bing monthly emails) are
// archived verbatim in the OPE-310 thread before the drop, because they came
// from EMAIL and could not be re-fetched. The live home for those figures is
// now the OPE-344 GSC-oracle ingest (`ingest_gsc_milestone_email`).

// A12 (drizzle/0131, analyst 2026-06-26) — GSC Search Analytics time-series.
// The live `searchAnalytics/query` feed (src/lib/search-console.ts) is fetched
// per-request and never persisted, so there's no history to chart WoW movement
// or attribute lifts to ships, and Google only retains ~16 months before a
// window rolls off permanently. This table is the durable trend store: one row
// per (date, query, page) per day, upserted daily by a cron (last few days are
// re-upserted because GSC revises recent dates retroactively). Keep the live
// tools as-is for ad-hoc; this table is for trend/history.
//
// `ctr`/`position` are stored as GSC returns them (ctr is clicks/impressions;
// position is the avg). siteUrl scopes by property (the GSC account also holds
// the Maine Cardworks property — mirror the gsc_monthly_summary scoping rule).
/**
 * ⚠️ NOT SUMMABLE TO PROPERTY TOTALS (OPE-345).
 *
 * Rows are dimensioned by (query, page). GSC omits anonymized queries and the
 * long tail from dimensioned responses, so summing these cells systematically
 * undercounts. Measured for July 2026: SUM here gives 3,305 clicks against
 * Google's own 9,370 — 64.7% missing. That gap is structural and does not close
 * with a more complete sync.
 *
 * Use this table for RELATIVE, per-query or per-page work (trends for one query,
 * comparing two pages). For "how many clicks did the site get", read
 * `gscDailyTotals`, which comes from a date-dimensioned request.
 */
export const gscSearchMetrics = sqliteTable(
  "gsc_search_metrics",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    date: text("date").notNull(), // YYYY-MM-DD (GSC reporting day)
    query: text("query").notNull(),
    page: text("page").notNull(),
    clicks: integer("clicks").notNull().default(0),
    impressions: integer("impressions").notNull().default(0),
    ctr: real("ctr").notNull().default(0),
    position: real("position").notNull().default(0),
    siteUrl: text("site_url").notNull().default("https://meetmeatthefair.com/"),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    // Conflict target for the daily upsert — re-running the sync (or the
    // first-run backfill) over a date already present updates in place
    // instead of forking a duplicate metric row.
    uniqueIndex("idx_gsc_search_metrics_unique").on(t.siteUrl, t.date, t.query, t.page),
    // Trend queries are "clicks-over-time for query X" and "... for page Y".
    index("idx_gsc_search_metrics_query_date").on(t.query, t.date),
    index("idx_gsc_search_metrics_page_date").on(t.page, t.date),
    index("idx_gsc_search_metrics_date").on(t.date),
  ]
);

// A12 sibling — GA4 daily site totals. GA4 also only lives in the GA4 product
// today (src/lib/ga4.ts is all live per-request). One row per day so a single
// query returns active-users / sessions / key-events over time without a live
// Data API call. Kept deliberately coarse (site totals, not per-page) — the
// per-page/per-event breakdowns stay live.
export const ga4DailyMetrics = sqliteTable("ga4_daily_metrics", {
  date: text("date").primaryKey(), // YYYY-MM-DD; one row per day, upsert target
  activeUsers: integer("active_users").notNull().default(0),
  sessions: integer("sessions").notNull().default(0),
  keyEvents: integer("key_events").notNull().default(0),
  property: text("property").notNull().default("ga4"),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// K50 (drizzle/0132, analyst 2026-06-26) — Bing daily traffic totals, the
// durable counterpart to ga4_daily_metrics so GSC + Bing search-performance are
// both queryable for trend history. Bing's GetRankAndTrafficStats returns only
// daily site totals (impressions/clicks per day) — NOT query×page like GSC — so
// this is a daily-totals sibling, not a query-grain table (the email's
// suggested "bing_search_metrics" name implied a granularity the Bing API does
// not expose). The API returns the full retained series in one call, so the
// daily sync that upserts it also backfills — no separate first-run script.
export const bingDailyMetrics = sqliteTable("bing_daily_metrics", {
  date: text("date").primaryKey(), // YYYY-MM-DD; one row per day, upsert target
  impressions: integer("impressions").notNull().default(0),
  clicks: integer("clicks").notNull().default(0),
  siteUrl: text("site_url").notNull().default("https://meetmeatthefair.com/"),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// OPE-50 (drizzle/0143, 2026-07-02) — imported Bing Webmaster Tools "Referring
// Domains" CSV snapshots. Bing's API exposes NO backlink data (GetLinkCounts /
// GetUrlLinks / GetConnectedPages all return empty — live-probed 2026-07-02), so
// the operator exports the BWT "Referring Domains" report and imports it here.
// `get_bing_backlinks` / the admin Bing tab read the most-recent snapshot.
//
//   - referringDomain: NORMALISED bare host (scheme + leading www. + trailing
//     slash stripped) — e.g. "https://www.msn.com/" → "msn.com".
//   - backlinkCount: integer count from the CSV's "Backlinks Count" column.
//   - snapshotDate: UTC YYYY-MM-DD of the import, so growth is trackable over
//     time. UNIQUE(referring_domain, snapshot_date) is the upsert key.
export const bingBacklinks = sqliteTable(
  "bing_backlinks",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    referringDomain: text("referring_domain").notNull(),
    backlinkCount: integer("backlink_count").notNull(),
    snapshotDate: text("snapshot_date").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  },
  (t) => [
    uniqueIndex("uq_bing_backlinks_domain_snapshot").on(t.referringDomain, t.snapshotDate),
    index("idx_bing_backlinks_snapshot_date").on(t.snapshotDate),
  ]
);

// CPI signal filings ledger (OPE-76 — CPI Move 2) — the dedup + resolution
// ledger that makes safe auto-filing of dashboard P0s (and aged P1s) as OPE
// issues possible. A scheduled agent run (per CPI design §35) reads the
// /api/internal/cpi/fileable-signals endpoint, files each `toFile` signal via
// Linear `save_issue`, then records the new OPE id back via /record-filing.
//
//   - fingerprint:     stable per signal (`cpi:<source>:<refKey>`) — the PK, so
//                      a flapping signal maps to ONE row across scans (dedup).
//   - priority/title/href: snapshot of the signal for the agent + audit.
//   - firstDetectedAt: from the signal (when it entered its bad state); nullable.
//   - lastSeenAt:      bumped every scan the signal is still fileable.
//   - status:          'proposed' (surfaced, not yet filed) | 'filed' (agent
//                      opened an OPE) | 'resolved' (signal returned to green).
//   - opeId/filedAt:   written back by the agent after `save_issue`.
//   - resolvedAt:      set when the signal drops out of the fileable set.
export const cpiSignalFilings = sqliteTable(
  "cpi_signal_filings",
  {
    fingerprint: text("fingerprint").primaryKey(),
    priority: text("priority").notNull(),
    title: text("title").notNull(),
    href: text("href").notNull(),
    firstDetectedAt: integer("first_detected_at", { mode: "timestamp" }),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp" }).notNull(),
    status: text("status", { enum: ["proposed", "filed", "resolved"] }).notNull(),
    opeId: text("ope_id"),
    filedAt: integer("filed_at", { mode: "timestamp" }),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("idx_cpi_signal_filings_status").on(t.status)]
);

export type CpiSignalFilingRow = typeof cpiSignalFilings.$inferSelect;

// Fault Signatures table (OPE-81 — render-fault detect→group→dedup→emit rail).
// The ledger behind grouping render faults from `error_logs` into ONE unit of
// work per fault. A Cloudflare Worker CANNOT call the Linear `save_issue` agent
// tool and there is no Linear token in this codebase (same RAIL shape as OPE-76),
// so the developer builds the rail (signature + threshold + dedup + regression
// ledger) and a scheduled analyst agent run does the actual filing.
//
//   signature   → TEXT PK, stable per fault (`route#error-class`), so a recurring
//                 fault maps to ONE row across scans (dedup).
//   route       → snapshot of the offending route for readability/filtering.
//   error_class → the normalized, volatile-token-stripped error class.
//   first_seen  → seconds-epoch (mode:"timestamp"); first occurrence observed.
//   last_seen   → seconds-epoch; most recent occurrence observed, bumped per scan.
//   count       → total occurrences observed across scans.
//   status      → 'proposed' (surfaced, awaiting a file) | 'filed' (agent opened
//                 an OPE) | 'done' (resolved) | 'regressed' (recurred after done).
//   ope_id      → the filed OPE issue id, written back by the agent.
//   filed_at    → seconds-epoch; set when the agent records the OPE id.
//   resolved_at → seconds-epoch; set when the signature is marked done.
//   created_at  → seconds-epoch of the first proposal; preserved on reopen.
/**
 * OPE-463 — the fault record for inbound extraction.
 *
 * A SIBLING of `fault_signatures`, not a widening of it. That table's `route`
 * means a browser page route and its `error_class` means a JS error class; an
 * extraction fault has neither. It is also the table `/admin/analytics` counts
 * as "render fault health", so mixing populations would silently change a
 * displayed number to mean two things — the exact defect class OPE-808 removed.
 *
 * What IS shared is the status vocabulary (`src/lib/faults/status.ts`, OPE-811).
 * One vocabulary, separable populations.
 */
export const extractionFaults = sqliteTable(
  "extraction_faults",
  {
    signature: text("signature").primaryKey(),
    /** What produced it: 'email_submission' | 'url_import' | 'photo_intake'. */
    source: text("source").notNull(),
    /**
     * The fault family, typed as a `cpi.config` family_id rather than free
     * text, so CPI stage 2 (Tier-0 classify) resolves with no mapping layer.
     */
    familyId: text("family_id").notNull(),
    detail: text("detail"),
    firstSeen: integer("first_seen", { mode: "timestamp" }).notNull(),
    lastSeen: integer("last_seen", { mode: "timestamp" }).notNull(),
    count: integer("count").notNull().default(1),
    status: text("status").notNull().default("proposed"),
    opeId: text("ope_id"),
    filedAt: integer("filed_at", { mode: "timestamp" }),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_extraction_faults_status").on(t.status),
    index("idx_extraction_faults_family").on(t.familyId),
  ]
);

/**
 * OPE-463 scope 4 — one inbound email, many events.
 *
 * `inbound_emails.resulting_event_id` is singular, so a submission that created
 * six events recorded one, and per-submission precision was not computable at
 * all. Additive: `resulting_event_id` is untouched.
 */
export const inboundEmailEvents = sqliteTable(
  "inbound_email_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    inboundEmailId: text("inbound_email_id").notNull(),
    eventId: text("event_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("idx_inbound_email_events_pair").on(t.inboundEmailId, t.eventId),
    index("idx_inbound_email_events_event").on(t.eventId),
  ]
);

export const faultSignatures = sqliteTable(
  "fault_signatures",
  {
    signature: text("signature").primaryKey(),
    route: text("route"),
    errorClass: text("error_class").notNull(),
    firstSeen: integer("first_seen", { mode: "timestamp" }).notNull(),
    lastSeen: integer("last_seen", { mode: "timestamp" }).notNull(),
    count: integer("count").notNull(),
    status: text("status", { enum: ["proposed", "filed", "done", "regressed"] }).notNull(),
    opeId: text("ope_id"),
    filedAt: integer("filed_at", { mode: "timestamp" }),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    /** OPE-1174 — 'class' when the status was inherited, not ruled. See drizzle/0330. */
    inheritedFrom: text("inherited_from"),
    /** OPE-1665 — on a `d1-platform:*` incident row only: distinct routes / sources the burst hit. See drizzle/0426. */
    incidentRoutes: integer("incident_routes"),
    incidentSources: integer("incident_sources"),
  },
  (t) => [index("idx_fault_signatures_status").on(t.status)]
);

export type FaultSignatureRow = typeof faultSignatures.$inferSelect;

// IndexNow Submissions table — records every pingIndexNow() attempt for observability.
// Pruned to 30 days by the MCP daily cron (OPE-993, mcp-server/src/log-table-retention.ts).
// timestamp: seconds-epoch (mode:"timestamp"). Migrated from raw seconds in 0043.
export const indexnowSubmissions = sqliteTable(
  "indexnow_submissions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    timestamp: integer("timestamp", { mode: "timestamp" }).notNull(),
    source: text("source").notNull(),
    urls: text("urls").notNull().default("[]"),
    urlCount: integer("url_count").notNull().default(0),
    status: text("status").notNull(),
    httpStatus: integer("http_status"),
    errorMessage: text("error_message"),
  },
  (table) => [index("idx_indexnow_submissions_timestamp").on(table.timestamp)]
);

// REL7 (2026-06-21) — per-URL last-successful-IndexNow-ping ledger. The dedup
// suppressor in pingIndexNow() reads this BEFORE the circuit breaker: a URL that
// returned 2xx from Bing within the last 24h is dropped (status='suppressed_dedup'
// in indexnow_submissions) instead of re-submitted. Root cause it fixes: both
// REL4 un-pause attempts re-tripped Bing's per-host throttle because the deferred
// queue re-pinged the SAME URLs identically on every flush. Suppression breaks
// that same-URL re-arm loop so the penalty can decay.
//
//   - url: canonical public URL (PK). One row per URL, upserted on each success.
//   - lastSuccessAt: seconds-epoch of the most recent 2xx Bing submission.
//   - contentHash: RESERVED for v2 — the "content changed → bypass suppression"
//     path. Unused/null in v1 (pure 24h suppression).
//   - updatedAt: seconds-epoch of the last write to this row.
export const indexnowUrlLastSuccess = sqliteTable("indexnow_url_last_success", {
  url: text("url").primaryKey(),
  lastSuccessAt: integer("last_success_at", { mode: "timestamp" }).notNull(),
  contentHash: text("content_hash"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

// Email send ledger — idempotency guard for the email-jobs queue consumer.
// Cloudflare Queues are at-least-once: a message redelivers (same `id`, higher
// `attempts`) until acked, so a send that succeeded at the provider but crashed
// before ack would re-send. The consumer records each queue message `id` here
// AFTER a successful send and skips any id already present on redelivery. Bounded
// by a per-batch prune of rows older than a few days (retries exhaust in hours).
export const emailSendLedger = sqliteTable(
  "email_send_ledger",
  {
    // Idempotency/audit key. For queue sends this is the Cloudflare Queue
    // message id (stable across redeliveries); for direct sends (workflow
    // auto-replies, main-app Resend) it's a generated id (`reply-<inbound>` /
    // `direct-<uuid>`).
    messageId: text("message_id").primaryKey(),
    sentAt: integer("sent_at", { mode: "timestamp" }).notNull(),
    recipient: text("recipient"),
    source: text("source"),
    providerMessageId: text("provider_message_id"),
    // OPE-151 — audit columns. status: the outcome of the attempt; a redelivery
    // that finally succeeds upserts 'sent' over an earlier 'failed'. Dedup skips
    // only on status='sent', so a failed row never blocks a retry.
    status: text("status", { enum: ["sent", "failed", "stubbed"] })
      .notNull()
      .default("sent"),
    error: text("error"),
    subject: text("subject"),
    // Link back to the triggering inbound email (auto-replies) — powers the
    // OPE-152 admin thread view.
    inboundEmailId: text("inbound_email_id").references(() => inboundEmails.id, {
      onDelete: "set null",
    }), // OPE-1121 (0308)
    provider: text("provider"), // 'cf-email' | 'resend' | 'stub'
    // OPE-155 — the rendered body that actually went out, so the admin Sent
    // viewer shows full content (not just metadata). Inline; admin-gated read.
    bodyHtml: text("body_html"),
    bodyText: text("body_text"),
    // OPE-1579 (drizzle/0396) — JSON [{key, filename, type, size}] of the files
    // this email carried. NULL = none.
    attachmentsJson: text("attachments_json"),
    // OPE-177 — DOWNSTREAM delivery outcome, from the Cloudflare Email Sending
    // event subscription. Deliberately a SEPARATE column from `status`, which
    // stays the outcome of the send ATTEMPT.
    //
    // The ticket asked to widen `status` to include delivered/bounced/…. The
    // consumer audit it also asked for says do not: `wasEmailSent()` treats
    // status !== 'sent' as "not sent yet" and would RE-SEND a real email once a
    // delivery event overwrote the row, and the `email-send` heartbeat probe
    // filters on the same literal and would go dark. One column cannot carry
    // both facts. Full reasoning in drizzle/0193.
    //
    // NULL means "no delivery event seen yet" — the state of every row written
    // before the subscription existed, and of any provider that publishes no
    // events (stub sends). It is not a claim of non-delivery.
    deliveryStatus: text("delivery_status", {
      enum: ["delivered", "deferred", "bounced", "failed", "rejected", "complained"],
    }),
    /** When the most recent delivery event for this message was applied. */
    deliveryUpdatedAt: integer("delivery_updated_at", { mode: "timestamp" }),
    /** JSON: { smtpStatusCode, smtpResponse, bounceType, bounceClassification }
     *  from the newest applied event — enough for an operator to read WHY
     *  without joining email_delivery_events. */
    deliveryDetail: text("delivery_detail"),
  },
  (table) => [
    index("idx_email_send_ledger_sent_at").on(table.sentAt),
    index("idx_email_send_ledger_recipient").on(table.recipient),
    // OPE-1663 — prod ALSO has `idx_email_send_ledger_lower_recipient_sent_at
    // ON (lower(recipient), sent_at)` (drizzle/0427). The bare-column index above
    // cannot serve `lower(recipient) = …`, which is how every case-insensitive
    // lookup reads. Deliberately NOT declared here: three test suites build DDL
    // from this config by column `.name`, and an expression column has none, so
    // declaring it renders `( , sent_at)`. The migration is the source of truth.
    index("idx_email_send_ledger_inbound").on(table.inboundEmailId),
    index("idx_email_send_ledger_status").on(table.status),
    // OPE-177 — the delivery-event consumer looks a row up by this on every
    // message. Without the index that is a full scan of the ledger per event.
    index("idx_email_send_ledger_provider_message_id").on(table.providerMessageId),
    index("idx_email_send_ledger_delivery_status").on(table.deliveryStatus),
  ]
);

// OPE-1719 (drizzle/0442) — "claim check" for an `email-jobs` message whose
// body would push it over Cloudflare Queues' 128 KB per-message limit. The
// producer writes the body here and enqueues `bodyRef`; the consumer reads it
// back, sends, ledgers (the ledger keeps its own copy) and deletes the row.
// Helpers + reasoning: ./email-job-body.ts.
export const emailJobBodies = sqliteTable(
  "email_job_bodies",
  {
    id: text("id").primaryKey(),
    html: text("html").notNull(),
    text: text("text").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("idx_email_job_bodies_created_at").on(table.createdAt)]
);

// OPE-177 — raw Cloudflare Email Sending lifecycle events, one row per event,
// stored BEFORE any attempt to match them to a ledger row.
//
// Why a table and not a straight UPDATE into email_send_ledger:
//
//   1. The join key is unproven. We store `provider_message_id` as the RFC 5322
//      Message-ID the binding returns (`<abc@meetmeatthefair.com>`); the event
//      payload's `messageId` is documented with a different shape
//      (`0101018f7d0c4d9a-msg-deadbeef`). If they turn out not to correspond, an
//      update-only design writes nothing, logs nothing, and looks exactly like
//      "no mail bounced" — the same silent-no-op class this codebase keeps
//      hitting. Landing the event first makes ingestion observable regardless of
//      whether matching works.
//   2. `event_id` is a natural idempotency key. Queues are at-least-once, so the
//      same event redelivers; INSERT .. ON CONFLICT DO NOTHING makes reprocessing
//      free rather than double-counting a bounce.
//   3. A message has MANY events (deferred → deferred → bounced). The ledger row
//      holds the latest state; the history lives here.
//
// `ledgerMessageId` NULL means unmatched — either the id spaces differ, or the
// send predates the ledger. Unmatched rows are the reconciliation surface.
export const emailDeliveryEvents = sqliteTable(
  "email_delivery_events",
  {
    /** payload.eventId — Cloudflare's unique id for this event. */
    eventId: text("event_id").primaryKey(),
    /** Full event type, e.g. 'cf.email.sending.message.bounced'. */
    eventType: text("event_type").notNull(),
    /** payload.delivery.status — delivered | deferred | bounced | failed |
     *  rejected | complained. Not enum-typed: an unrecognized status from a
     *  future schema version must still be stored, not rejected. */
    status: text("status").notNull(),
    providerMessageId: text("provider_message_id"),
    recipient: text("recipient"),
    sender: text("sender"),
    subject: text("subject"),
    /** payload.terminal — false for a deferral that will be retried. */
    terminal: integer("terminal", { mode: "boolean" }),
    smtpStatusCode: text("smtp_status_code"),
    smtpResponse: text("smtp_response"),
    /** payload.bounce.type — 'hard' | 'soft'. Only 'hard' suppresses. */
    bounceType: text("bounce_type"),
    bounceClassification: text("bounce_classification"),
    /** metadata.eventTimestamp — when Cloudflare observed it. */
    eventTimestamp: integer("event_timestamp", { mode: "timestamp" }),
    /** When WE consumed it. Drives the heartbeat probe: this is the column that
     *  proves the subscription is still publishing. */
    receivedAt: integer("received_at", { mode: "timestamp" }).notNull(),
    /** email_send_ledger.message_id this event was matched to; NULL = unmatched. */
    ledgerMessageId: text("ledger_message_id").references(() => emailSendLedger.messageId, {
      onDelete: "set null",
    }), // OPE-1121 (0315)
  },
  (table) => [
    index("idx_email_delivery_events_received_at").on(table.receivedAt),
    index("idx_email_delivery_events_provider_message_id").on(table.providerMessageId),
    index("idx_email_delivery_events_recipient").on(table.recipient),
    index("idx_email_delivery_events_status").on(table.status),
    index("idx_email_delivery_events_ledger").on(table.ledgerMessageId), // OPE-1121 (0315)
  ]
);

// K36 (2026-06-25) — CAN-SPAM suppression list. Keyed by LOWERCASE email.
// An address here has unsubscribed (or was manually suppressed/bounced) and
// MUST NOT receive solicited outbound mail (send_vendor_email, send_test_email,
// and any K41 free-form send). Transactional/system emails (receipts, approval
// notices) are exempt and do NOT consult this list — see the email subsystem
// docs. `reason`/`source` are informational for operator triage.
export const emailSuppressionList = sqliteTable(
  "email_suppression_list",
  {
    email: text("email").primaryKey(), // always stored lowercased
    reason: text("reason"), // 'unsubscribe' | 'manual' | 'bounce' | 'complaint'
    source: text("source"), // e.g. 'unsubscribe-link', 'admin'
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [index("idx_email_suppression_created_at").on(table.createdAt)]
);

// Pending Search Pings — outbox for deferred IndexNow + schema.org regen
// requests. Bulk ingestion workflows set `defer_search_ping: true` on each
// write, which routes the lifecycle hook into this table instead of firing
// immediately. `flush_pending_search_pings` (MCP admin tool) or the hourly
// cron drains the table, dedupes URLs, and submits one batched IndexNow call.
// Added 2026-05-10 alongside create_or_link_vendor (PR 2 of the perf work).
//
// Columns:
//   - entityType: 'vendor' | 'venue' | 'event' | 'promoter' | 'blog'
//   - entityId: PK of the entity (FK not enforced — entities can be deleted
//     before flush and we still want the row to drain harmlessly)
//   - entitySlug: denormalized so URL construction doesn't need a JOIN
//   - action: 'create' | 'update' | 'status_change' (informational only;
//     flushes just submit the URL regardless)
//   - queuedAt / flushedAt: seconds-epoch
//   - flushedBatchId: filled by flush invocations as both a claim marker
//     (concurrent flushes claim disjoint batches) and traceability link
export const pendingSearchPings = sqliteTable(
  "pending_search_pings",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    entitySlug: text("entity_slug").notNull(),
    action: text("action").notNull(),
    queuedAt: integer("queued_at", { mode: "timestamp" }).notNull(),
    flushedAt: integer("flushed_at", { mode: "timestamp" }),
    flushedBatchId: text("flushed_batch_id"),
  },
  (table) => [
    index("idx_pending_pings_unflushed").on(table.flushedAt, table.queuedAt),
    index("idx_pending_pings_batch").on(table.flushedBatchId),
  ]
);

// URL Domain Classifications — see drizzle/0036_add_url_domain_classifications.sql
// Gates which outbound URLs are legitimate as ticket / application destinations
// or as ingestion sources. Three independent flags handle context asymmetry
// (Eventbrite is a fine ticket dest but not a source; fairsandfestivals.net is
// the inverse). Fail-open: unknown domains pass through. See src/lib/url-classification.ts.
export const urlDomainClassifications = sqliteTable(
  "url_domain_classifications",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    domain: text("domain").notNull().unique(),
    domainType: text("domain_type").notNull(),
    useAsTicketUrl: integer("use_as_ticket_url", { mode: "boolean" }).notNull().default(false),
    useAsApplicationUrl: integer("use_as_application_url", { mode: "boolean" })
      .notNull()
      .default(false),
    useAsSource: integer("use_as_source", { mode: "boolean" }).notNull().default(false),
    notes: text("notes"),
    // Stored as seconds-epoch (mode: "timestamp"), consistent with the rest of
    // the operational tables. Migration 0040 backfilled raw-seconds values
    // by multiplying by 1000.
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    createdBy: text("created_by"),
  },
  (table) => [index("idx_udc_domain_type").on(table.domainType)]
);

// Error Logs table. Pruned to 30 days by the MCP daily cron (OPE-993,
// mcp-server/src/log-table-retention.ts).
// timestamp: seconds-epoch (mode:"timestamp"). Migrated from raw seconds in 0043.
export const errorLogs = sqliteTable("error_logs", {
  id: text("id").primaryKey(),
  timestamp: integer("timestamp", { mode: "timestamp" }).notNull(),
  level: text("level").notNull().default("error"),
  message: text("message").notNull(),
  context: text("context").default("{}"),
  url: text("url"),
  method: text("method"),
  statusCode: integer("status_code"),
  stackTrace: text("stack_trace"),
  userAgent: text("user_agent"),
  source: text("source"),
  // OPE-80 (drizzle/0147) — queryable route + digest so every captured error is
  // diagnosable by route and joinable on digest across client + server rows.
  route: text("route"),
  digest: text("digest"),
});

// A9 (drizzle/0130, 2026-06-26) — edge request sampling to identify the
// recurring 21st-of-month bot inflating GA4. The zone is on the FREE plan (no
// Logpush — the only CF-native raw-UA capture, and it's Enterprise-only), so we
// sample a small slice of page requests at the middleware edge: UA + a network
// prefix of the IP + ASN (from getCloudflareContext().cf) + path. Written via
// ctx.waitUntil (never blocks the response). Pruned at 60 days by the daily MCP
// cron (mcp-server/src/request-sample-retention.ts, OPE-971) — no longer the
// per-write dice roll. Aggregated via GET /api/admin/request-samples.
export const requestSamples = sqliteTable(
  "request_samples",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    timestamp: integer("timestamp", { mode: "timestamp" }).notNull(),
    path: text("path"),
    method: text("method"),
    userAgent: text("user_agent"),
    // A /24 (IPv4) or /48 (IPv6) PREFIX, not the address — truncateIp in
    // src/lib/request-sampling.ts records why (OPE-971). Rows before 2026-09-13
    // hold full addresses and age out by 2026-11-12.
    ip: text("ip"),
    asn: integer("asn"),
    asOrganization: text("as_organization"),
    country: text("country"),
    referer: text("referer"),
    ray: text("ray"),
    // OPE-1397 (drizzle/0373) — "page" = the A9 public-page sample (5%);
    // "admin_rsc_anon" = an /admin* request carrying RSC / Next-Router-State-Tree
    // with no session cookie (path, timestamp, country, ASN only).
    kind: text("kind", { enum: ["page", "admin_rsc_anon"] })
      .notNull()
      .default("page"),
  },
  (t) => ({
    tsIdx: index("request_samples_timestamp_idx").on(t.timestamp),
    asnIdx: index("request_samples_asn_idx").on(t.asn),
  })
);

// Recommendations engine — drizzle/0042. See migration file for design notes.
export const recommendationRules = sqliteTable("recommendation_rules", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  ruleKey: text("rule_key").notNull().unique(),
  title: text("title").notNull(),
  rationaleTemplate: text("rationale_template").notNull(),
  // "red" | "yellow" | "blue"
  severity: text("severity").notNull(),
  category: text("category"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  // seconds-epoch (mode:"timestamp"). Migrated from raw seconds in 0043.
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  // Last scan's unbounded match count. Drives the "Showing N of M" UI label
  // and lets us tell "still 0 matches" from "this rule has never run". Added
  // in 0046; engine writes on every scanAll().
  totalMatchCount: integer("total_match_count").default(0),
  lastScannedAt: integer("last_scanned_at", { mode: "timestamp" }),
  // Per-rule last-scan error message. NULL = last scan succeeded (or rule
  // has never scanned). Set to the thrown Error.message when scanAll() catches
  // a rule's run() failure; cleared to NULL on next successful scan. Added 0066.
  lastScanError: text("last_scan_error"),
});

export const recommendationItems = sqliteTable(
  "recommendation_items",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    ruleId: text("rule_id")
      .notNull()
      .references(() => recommendationRules.id, { onDelete: "cascade" }),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    payloadJson: text("payload_json"),
    // All five timestamps: seconds-epoch (mode:"timestamp"). Migrated from raw
    // seconds in 0043 alongside the other historically-seconds tables.
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp" }).notNull(),
    dismissedAt: integer("dismissed_at", { mode: "timestamp" }),
    dismissedUntil: integer("dismissed_until", { mode: "timestamp" }),
    dismissedReason: text("dismissed_reason"),
    actedAt: integer("acted_at", { mode: "timestamp" }),
    // OPE-77 (drizzle/0148, 2026-07-03) — recommendations "verify loop". Set
    // when an item is acted for a rule in the verify registry (v1: only
    // page_1_zero_click_queries). Snapshot the metric at act time, re-measure
    // after the rule's lagDays, then clear (improved) or re-open (no_movement).
    // verify_status: null | 'pending' | 'improved' | 'no_movement'.
    verifyStatus: text("verify_status"),
    // JSON of the metric captured at act time (copied from payload_json).
    verifySnapshot: text("verify_snapshot"),
    // Seconds-epoch (mode:"timestamp"); re-measure eligible once now >= this.
    verifyDueAt: integer("verify_due_at", { mode: "timestamp" }),
    verifyRemeasuredAt: integer("verify_remeasured_at", { mode: "timestamp" }),
    // JSON of the metric read at re-measure time.
    verifyAfter: text("verify_after"),
    verifyReason: text("verify_reason"),
  },
  (t) => [
    index("idx_recommendation_items_rule_id").on(t.ruleId),
    index("idx_recommendation_items_dismissed_until").on(t.dismissedUntil),
    index("idx_recommendation_items_last_seen_at").on(t.lastSeenAt),
    // OPE-77 — the re-measure endpoint selects pending + due items.
    index("idx_recommendation_items_verify").on(t.verifyStatus, t.verifyDueAt),
  ]
);

// REL3 (drizzle/0116, 2026-06-08) — cursor-resume state for the daily
// recommendations-scan workflow. Single row keyed by `id='default'`; the
// workflow reads cursor at the start of each cron fire, processes N
// chunks, writes back the new cursor. Wraps to 0 + bumps completedCycles
// when the cursor reaches ALL_RULES.length. See
// mcp-server/src/workflows/recommendations-scan.ts.
export const recommendationScanState = sqliteTable("recommendation_scan_state", {
  id: text("id").primaryKey(),
  cursor: integer("cursor").notNull().default(0),
  cycleStartedAt: integer("cycle_started_at", { mode: "timestamp" }),
  lastRunAt: integer("last_run_at", { mode: "timestamp" }),
  lastRunChunks: integer("last_run_chunks").notNull().default(0),
  completedCycles: integer("completed_cycles").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp" }),
});

// A5 (drizzle/0117, 2026-06-08) — standing-failure detector debounce.
// Per-source PK; one row per error_logs.source we've alerted on. Detector
// in mcp-server/src/standing-failure-canary.ts fires when the same source
// recurs across ≥3 distinct days in a 7-day window. Per-source 7-day
// debounce — once alerted, don't re-alert until the operator either
// fixes the issue (rows stop appearing in the window) or 7 days pass.
export const standingFailureState = sqliteTable("standing_failure_state", {
  source: text("source").primaryKey(),
  lastAlertedAt: integer("last_alerted_at", { mode: "timestamp" }).notNull(),
  lastDayCount: integer("last_day_count").notNull(),
  lastTotalCount: integer("last_total_count").notNull(),
});

// OPE-15 (drizzle/0134, 2026-06-29) — debounce state for the vendor-roster
// research-queue notice. Single row, keyed by the constant NOTICE_KEY in
// mcp-server/src/roster-research-notice.ts. The notice fires after the daily
// 06:00 occurred-sweep enqueues producer-class NEEDS_RESEARCH events; this row
// holds enough to gate it to ≤1/day AND only when the backlog CHANGED since the
// last notice (don't nag on an unchanged queue). lastNoticeDate is a UTC
// YYYY-MM-DD string (matches the once-per-day comparison); lastQueueCount is the
// producer-class NEEDS_RESEARCH count at the last fire (the change-detector).
// OPE-308 (drizzle/0175, 2026-08-03) — weekly Monday inventory state.
//
// Holds LAST MONDAY's three counts so the summary can show a week-over-week
// delta, which is the part an operator actually reads: "142" means little,
// "142 (+37)" means something. Single row keyed by STATE_KEY in
// mcp-server/src/weekly-inventory-notice.ts.
//
// last_sent_date doubles as the once-per-Monday guard — date-keyed rather than
// elapsed-days so a missed week doesn't permanently shift the cadence.
/**
 * OPE-497 — WHICH signals are stale-red right now, not just how many.
 *
 * The OPE-75 scan already computes a full set of REDs and mails them as a
 * digest. What it did NOT do is leave a queryable trace: the only persisted
 * datum was `weekly_inventory_state.stale_red_current`, a COUNT. So "is the
 * promoter enrichment queue red?" was unanswerable from D1, and on 2026-08-19 an
 * analyst with full database access concluded — reasonably, and wrongly — that
 * the frozen-queue alert had never fired in 15 days. It had been firing daily
 * into an email.
 *
 * An alert that reaches a human but leaves no record is not auditable, and the
 * cheapest way to find out whether a detector works should not be "ask the
 * person who receives the mail".
 *
 * One row per signal, upserted every scan. `resolvedAt` is stamped when a scan
 * no longer sees the signal, so the table answers both "red now"
 * (resolved_at IS NULL) and "how long has this been red" without re-deriving
 * anything.
 */
/**
 * OPE-501 — per-step evidence for one Workflow run.
 *
 * `workflow_instance_id` was surfaced on the admin record and carried in every
 * trace, and NOTHING accepted it. It identified nothing an agent could open.
 *
 * The Workflows binding is reachable from the MCP Worker, but
 * `WorkflowInstance.status()` returns only `{ status, error?, output? }` — the
 * INSTANCE's state, never its steps. Per-step history lives in the Cloudflare
 * dashboard/REST API, behind credentials the Worker does not carry. So the only
 * way to answer "did `ocr-attachments` actually fire?" from an agent is to write
 * it down as it happens.
 *
 * The cost of not having it, 2026-08-20: reviewing `c00f0865`, the question was
 * whether the OCR step ran and produced nothing, or never ran at all — an
 * OCR-quality defect versus a routing defect, with different fixes. The
 * available evidence (no attachment citations, no venue, no hero) supports both
 * equally, so the finding had to be filed "not established".
 *
 * ⚠️ NOT backfillable. Runs before this ships stay opaque.
 */
export const workflowRunSteps = sqliteTable(
  "workflow_run_steps",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /** The Workflow instance id — the identifier that was previously dead. */
    instanceId: text("instance_id").notNull(),
    /** e.g. "inbound-email". */
    workflowName: text("workflow_name").notNull(),
    /** Resolves a run back to the email that caused it (OPE-501 item 3). */
    inboundEmailId: text("inbound_email_id").references(() => inboundEmails.id, {
      onDelete: "set null",
    }), // OPE-1121 (0312)
    stepName: text("step_name").notNull(),
    /**
     * `ok` | `failed` | `skipped`.
     *
     * `skipped` is the load-bearing one and the reason this is not just error
     * logging: a step that never ran is indistinguishable from a step that ran
     * and found nothing, unless the skip is recorded as deliberately as the run.
     */
    status: text("status", { enum: ["ok", "failed", "skipped"] }).notNull(),
    /** Why it was skipped, or what it produced. JSON. */
    detail: text("detail"),
    durationMs: integer("duration_ms"),
    recordedAt: integer("recorded_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_workflow_run_steps_instance").on(t.instanceId),
    index("idx_workflow_run_steps_email").on(t.inboundEmailId),
  ]
);

export const staleRedSignals = sqliteTable("stale_red_signals", {
  /** The StaleRed refKey, e.g. "queue-freeze:promoter_enrichment". */
  refKey: text("ref_key").primaryKey(),
  priority: text("priority").notNull(),
  title: text("title").notNull(),
  href: text("href"),
  /** When the signal first went red, as the detector reported it. */
  firstDetectedAt: integer("first_detected_at", { mode: "timestamp" }),
  hoursInRed: real("hours_in_red"),
  /** The most recent scan that still saw this signal red. */
  lastSeenAt: integer("last_seen_at", { mode: "timestamp" }).notNull(),
  /** Set by the first scan that no longer sees it. NULL = currently red. */
  resolvedAt: integer("resolved_at", { mode: "timestamp" }),
});

/**
 * OPE-1164 — every distinct category value ever seen, per field, with the day
 * the weekly watch first saw it. "New this week" is a first_seen_at in the last
 * 7 days; the first run marks everything `baseline` so it never reports the
 * whole vocabulary as new.
 */
export const vendorCategoryValues = sqliteTable(
  "vendor_category_values",
  {
    /** vendor_type | sells_category | business_sector | vendor_identity */
    field: text("field").notNull(),
    value: text("value").notNull(),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" }).notNull(),
    baseline: integer("baseline", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.field, t.value] })]
);

/** OPE-1164 — one row per (weekly run, field): the new values and whether it alerted. */
export const vendorCategoryWatchRuns = sqliteTable(
  "vendor_category_watch_runs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    runAt: integer("run_at", { mode: "timestamp" }).notNull(),
    field: text("field").notNull(),
    newCount: integer("new_count").notNull(),
    /** JSON array of the new values themselves, not just the count. */
    newValues: text("new_values").notNull().default("[]"),
    threshold: integer("threshold").notNull(),
    fired: integer("fired", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [index("idx_vendor_category_watch_runs_run_at").on(t.runAt)]
);

export const weeklyInventoryState = sqliteTable("weekly_inventory_state", {
  id: text("id").primaryKey(),
  /** YYYY-MM-DD of the last Monday a summary went out. */
  lastSentDate: text("last_sent_date"),
  rosterResearchCount: integer("roster_research_count"),
  promoterEnrichmentCount: integer("promoter_enrichment_count"),
  goodwillOpenCount: integer("goodwill_open_count"),
  /**
   * OPE-308 — stale-red steady state. Two Workers write this row, so the column
   * sets are deliberately DISJOINT: the main-app scan owns the two `current`
   * columns, the MCP weekly inventory owns every snapshot column (including
   * `staleRedCount`). Neither may write the other's, or one silently clobbers
   * the other on its next upsert.
   */
  staleRedCurrent: integer("stale_red_current"),
  staleRedCurrentAt: integer("stale_red_current_at", { mode: "timestamp" }),
  /** Snapshot of `staleRedCurrent` at the last Monday send, for the Δ column. */
  staleRedCount: integer("stale_red_count"),
  /**
   * OPE-366 (drizzle/0189) — snapshot of the unterminated-crossing depth at the
   * last Monday send, for the Δ column. An MCP-owned snapshot column, per the
   * disjoint-ownership note above.
   *
   * Nullable with no backfill: the first send after this migration genuinely
   * has no prior week to compare against, and `formatDelta` already renders
   * that as "—". Seeding a 0 would invent a delta on the first run.
   */
  unterminatedCrossingsCount: integer("unterminated_crossings_count"),
  updatedAt: integer("updated_at", { mode: "timestamp" }),
});

// OPE-330 (drizzle/0177, 2026-08-04) — membrane-crossing ledger.
//
// One row per queue-to-queue transition of WORK. Separate from
// email_send_ledger, which records outbound MESSAGES: different nouns, and
// merging them would make "did we email this person" return internal
// transitions too.
//
// source_ref/destination_ref are free-form (`inbound_email:<id>`,
// `issue:OPE-330`) so a new source doesn't need a column. destination_ref is
// NULL for a terminal hold — that absence is exactly what the probe looks for.
export const membraneCrossings = sqliteTable("membrane_crossings", {
  id: text("id").primaryKey(),
  sourceRef: text("source_ref").notNull(),
  destinationRef: text("destination_ref"),
  /** email_to_ticket | email_to_hold | hold_to_resolve | review_to_rework | route_to_lane */
  crossingType: text("crossing_type").notNull(),
  /** system | agent | human */
  actor: text("actor").notNull().default("system"),
  notes: text("notes"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// OPE-366 (drizzle/0342) — debounce state for the hourly E2 push over
// unterminated membrane crossings (mcp-server/src/inbound/unterminated-crossing-notice.ts).
// Single row. A crossing whose created_at is newer than highWaterCreatedAt is a
// NEW dead-end and fires; the standing backlog is reported only by the Monday
// inventory. No row = never notified, so the first run reports the backlog once.
export const unterminatedCrossingNoticeState = sqliteTable("unterminated_crossing_notice_state", {
  id: text("id").primaryKey(),
  highWaterCreatedAt: integer("high_water_created_at", { mode: "timestamp" }).notNull(),
  lastCount: integer("last_count").notNull(),
  lastNotifiedAt: integer("last_notified_at", { mode: "timestamp" }).notNull(),
});

// OPE-1139 (drizzle/0343) — a business that announced ITSELF as an exhibitor
// in a forwarded, DKIM-verified email ("visit us at Booth 510") but is not yet a
// vendor. Staged, not created: a vendor row is a public page (John, option A).
// Resolved by the MCP `review_exhibitor_proposal` tool. Unique per (email, event).
/**
 * OPE-328 (Demux D-3) — a gemba@ email, tagged with a project and queued for an
 * agent session to post to that project's Linear anchor (no Linear credential on
 * the Worker, per John's 2026-09-30 ruling). `held` = untaggable or no anchor
 * yet: waits for a person, never guessed, never dropped.
 */
export const gembaObservations = sqliteTable(
  "gemba_observations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    inboundEmailId: text("inbound_email_id").notNull().unique(),
    project: text("project"),
    anchorIssue: text("anchor_issue"),
    status: text("status", { enum: ["pending", "held", "posted"] })
      .notNull()
      .default("pending"),
    routingReason: text("routing_reason").notNull(),
    postedRef: text("posted_ref"),
    postedAt: integer("posted_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("idx_gemba_observations_status").on(t.status, t.createdAt)]
);

/**
 * OPE-1265 — the registry of promoter mailing lists MMATF subscribed its own
 * address to (lists@ / lists+<promoter-slug>@). See drizzle/0350.
 */
export const promoterListSubscriptions = sqliteTable(
  "promoter_list_subscriptions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }),
    address: text("address").notNull(),
    signupUrl: text("signup_url"),
    esp: text("esp"),
    status: text("status", {
      enum: ["requested", "confirmed", "active", "unsubscribed", "bounced"],
    })
      .notNull()
      .default("requested"),
    requestedAt: integer("requested_at", { mode: "timestamp" }).notNull(),
    confirmedAt: integer("confirmed_at", { mode: "timestamp" }),
    lastReceivedAt: integer("last_received_at", { mode: "timestamp" }),
    issueCount: integer("issue_count").notNull().default(0),
    confirmUrl: text("confirm_url"),
    note: text("note"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("uq_promoter_list_subscriptions_addr").on(t.promoterId, t.address),
    index("idx_promoter_list_subscriptions_status").on(t.status),
  ]
);

/**
 * OPE-1330 — the named people (or team mailboxes) at a promoter who have
 * actually corresponded with us, and how each was validated. drizzle/0359.
 *
 * ⚠️ PERSONAL CONTACT DATA — admin-only on every surface. Nothing here may reach
 * a public page, JSON-LD, the sitemap, or a public API/MCP tool; the module
 * allow-list in `promoter-contacts-no-public-leak-ope1330.test.ts` fails the
 * build if a non-admin file touches this table. A contact row never overwrites
 * `promoters.contact_email` (which IS public).
 *
 * `email` is stored lowercase (CHECK in the migration), so the unique index on
 * (promoter_id, email) is unique on lower(email) while staying a plain column
 * pair that an upsert can target. Write through `planPromoterContactWrite`
 * (./promoter-contacts.ts) so every writer applies the same rules.
 */
export const PROMOTER_CONTACT_VALIDATION_METHODS = [
  "domain_verified",
  "replied_to_our_mail",
  "approved_claim",
  "phone",
  "in_person",
  "published_on_site",
  "self_asserted",
] as const;
export const PROMOTER_CONTACT_STATUSES = ["candidate", "validated", "stale", "rejected"] as const;

export const promoterContacts = sqliteTable(
  "promoter_contacts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }),
    name: text("name"),
    role: text("role"),
    email: text("email").notNull(),
    phone: text("phone"),
    validationMethod: text("validation_method", {
      enum: PROMOTER_CONTACT_VALIDATION_METHODS,
    }).notNull(),
    validationEvidence: text("validation_evidence"),
    inboundEmailId: text("inbound_email_id").references(() => inboundEmails.id, {
      onDelete: "set null",
    }),
    /** The message's overall verdict at validation (inbound_emails.sender_auth). */
    senderAuth: text("sender_auth", { enum: ["pass", "partial", "fail"] }),
    /** The DMARC header.from domain (the From domain when no DMARC clause). */
    authDomain: text("auth_domain"),
    /** Is auth_domain the promoter's own website domain? 1 / 0 / NULL (unknown). */
    authDomainMatchesPromoter: integer("auth_domain_matches_promoter", { mode: "boolean" }),
    status: text("status", { enum: PROMOTER_CONTACT_STATUSES }).notNull().default("candidate"),
    firstValidatedAt: integer("first_validated_at", { mode: "timestamp" }),
    lastHeardAt: integer("last_heard_at", { mode: "timestamp" }),
    notes: text("notes"),
    createdBy: text("created_by"),
    updatedBy: text("updated_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("uq_promoter_contacts_promoter_email").on(t.promoterId, t.email),
    index("idx_promoter_contacts_email").on(t.email),
    index("idx_promoter_contacts_status").on(t.status),
  ]
);

/**
 * OPE-1608 — one organizer asking how to get their events listed. The staged
 * promoter lives here as JSON because a `promoters` row is public as soon as it
 * exists: the /promoters index and its sitemap read the whole table.
 */
export const promoterOnboardingRequests = sqliteTable(
  "promoter_onboarding_requests",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /** The root message: the parent row of a multi-intent email. */
    inboundEmailId: text("inbound_email_id")
      .notNull()
      .unique()
      .references(() => inboundEmails.id, { onDelete: "cascade" }),
    fromAddress: text("from_address").notNull(),
    orgDomain: text("org_domain"),
    orgName: text("org_name"),
    matchReport: text("match_report"),
    stagedPromoter: text("staged_promoter"),
    enrichmentStatus: text("enrichment_status", {
      enum: ["queued", "finished", "timed_out"],
    })
      .notNull()
      .default("queued"),
    enrichmentDetail: text("enrichment_detail"),
    enrichmentFinishedAt: integer("enrichment_finished_at", { mode: "timestamp" }),
    obligationId: text("obligation_id"),
    targetAt: integer("target_at", { mode: "timestamp" }),
    draftId: text("draft_id"),
    draftComposedAt: integer("draft_composed_at", { mode: "timestamp" }),
    draftMissingFaultAt: integer("draft_missing_fault_at", { mode: "timestamp" }),
    notifiedAt: integer("notified_at", { mode: "timestamp" }),
    remindedAt: integer("reminded_at", { mode: "timestamp" }),
    deadlineFaultAt: integer("deadline_fault_at", { mode: "timestamp" }),
    repliedAt: integer("replied_at", { mode: "timestamp" }),
    claimedAt: integer("claimed_at", { mode: "timestamp" }),
    firstSubmissionAt: integer("first_submission_at", { mode: "timestamp" }),
    followupDraftId: text("followup_draft_id"),
    followupComposedAt: integer("followup_composed_at", { mode: "timestamp" }),
    followupTargetAt: integer("followup_target_at", { mode: "timestamp" }),
    followupNotifiedAt: integer("followup_notified_at", { mode: "timestamp" }),
    followupRemindedAt: integer("followup_reminded_at", { mode: "timestamp" }),
    followupDeadlineFaultAt: integer("followup_deadline_fault_at", { mode: "timestamp" }),
    followupSentAt: integer("followup_sent_at", { mode: "timestamp" }),
    closedAt: integer("closed_at", { mode: "timestamp" }),
    closeReason: text("close_reason"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("idx_promoter_onboarding_open").on(t.closedAt, t.createdAt)]
);

/**
 * OPE-1610 — a DMARC-aligned sender whose org has no promoter row yet. Held here
 * until a promoter with that website domain exists, then copied to
 * `promoter_contacts` by the hourly attach job. drizzle/0404.
 */
export const pendingPromoterContacts = sqliteTable(
  "pending_promoter_contacts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    email: text("email").notNull().unique(),
    orgDomain: text("org_domain").notNull(),
    name: text("name"),
    /** The non-promoter record the sender resolved to; NULL when none. */
    matchedEntityType: text("matched_entity_type"),
    matchedEntityId: text("matched_entity_id"),
    inboundEmailId: text("inbound_email_id").references(() => inboundEmails.id, {
      onDelete: "set null",
    }),
    validationEvidence: text("validation_evidence"),
    senderAuth: text("sender_auth", { enum: ["pass", "partial", "fail"] }),
    authDomain: text("auth_domain"),
    status: text("status", { enum: ["pending", "attached"] })
      .notNull()
      .default("pending"),
    attachedPromoterId: text("attached_promoter_id").references(() => promoters.id, {
      onDelete: "set null",
    }),
    attachedAt: integer("attached_at", { mode: "timestamp" }),
    /** OPE-1614 — when the hourly attach last redirect-checked org_domain. drizzle/0408. */
    domainProbedAt: integer("domain_probed_at", { mode: "timestamp" }),
    firstValidatedAt: integer("first_validated_at", { mode: "timestamp" }).notNull(),
    lastHeardAt: integer("last_heard_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_pending_promoter_contacts_status").on(t.status),
    index("idx_pending_promoter_contacts_domain").on(t.orgDomain),
  ]
);

/**
 * OPE-1614 — an organization's domains, each with how it was established.
 * drizzle/0408. The entity's website host is an IMPLICIT active member (read
 * time, see org-domains.ts); a `retired` row withdraws it. Read through
 * `orgsForDomain` / `matchableDomainsFor`, never by hand.
 */
export const orgDomains = sqliteTable(
  "org_domains",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    entityType: text("entity_type", { enum: ["promoter", "vendor", "venue"] }).notNull(),
    entityId: text("entity_id").notNull(),
    /** Registrable (eTLD+1) domain, lowercased. */
    domain: text("domain").notNull(),
    status: text("status", { enum: ["active", "candidate", "retired"] }).notNull(),
    method: text("method", {
      enum: ["website", "website_redirect", "site_published_email", "operator", "contact_claim"],
    }).notNull(),
    evidence: text("evidence"),
    sourceUrl: text("source_url"),
    inboundEmailId: text("inbound_email_id").references(() => inboundEmails.id, {
      onDelete: "set null",
    }),
    addedBy: text("added_by").notNull(),
    retiredBy: text("retired_by"),
    retiredAt: integer("retired_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("uq_org_domains_entity_domain").on(t.entityType, t.entityId, t.domain),
    index("idx_org_domains_domain").on(t.domain, t.status),
  ]
);

/**
 * OPE-1743 — one row per (deploy run, attempt, artifact): the DORA read path.
 * Written by the deploy itself (.github/workflows/deploy.yml `record-deploy`,
 * scripts/record-production-deploy.ts) — never reconstructed. `merged_at` is
 * the deployed commit's committer time (main is squash-merged, so that is the
 * merge); `recorded_at` is when the deploy jobs had finished.
 */
export const productionDeploys = sqliteTable(
  "production_deploys",
  {
    id: text("id").primaryKey(),
    runId: integer("run_id").notNull(),
    runAttempt: integer("run_attempt").notNull(),
    artifact: text("artifact", { enum: ["app", "mcp"] }).notNull(),
    sha: text("sha").notNull(),
    conclusion: text("conclusion", {
      enum: ["success", "failure", "cancelled", "skipped"],
    }).notNull(),
    trigger: text("trigger").notNull(),
    mergedAt: integer("merged_at", { mode: "timestamp" }).notNull(),
    runStartedAt: integer("run_started_at", { mode: "timestamp" }).notNull(),
    recordedAt: integer("recorded_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("idx_production_deploys_recorded").on(t.recordedAt)]
);

/**
 * OPE-1742 — a vendor's membership of a certification / maker program
 * (Maine Made first). Data with a citation, never a default: `source_url` is
 * NOT NULL, and the writer refuses a row without one. `program` is a key from
 * the allowlist in vendor-program-memberships.ts, so names stay consistent.
 * NOT `vendors.relationship_type = 'member'`, which means membership of a
 * parent organization (a branch/dealer family), not a certification.
 */
export const vendorProgramMemberships = sqliteTable(
  "vendor_program_memberships",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    vendorId: text("vendor_id")
      .notNull()
      .references(() => vendors.id, { onDelete: "cascade" }),
    program: text("program").notNull(),
    /** The vendor's own listing on the program's site, if it has one. */
    memberUrl: text("member_url"),
    /** Where we saw the membership — the citation. Required. */
    sourceUrl: text("source_url").notNull(),
    status: text("status", { enum: ["active", "lapsed", "unverified"] }).notNull(),
    verifiedAt: integer("verified_at", { mode: "timestamp" }),
    verifiedBy: text("verified_by"),
    note: text("note"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("uq_vendor_program_memberships_vendor_program").on(t.vendorId, t.program),
    index("idx_vendor_program_memberships_program").on(t.program, t.status),
  ]
);

/**
 * OPE-1560 (drizzle/0447) — an organizer's proposed edit to a listing. `changes`
 * is JSON holding only the fields that differ; `src/lib/listing-edits` owns the
 * shape. Nothing on the event changes until an admin approves the row.
 */
export const eventEditProposals = sqliteTable(
  "event_edit_proposals",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    source: text("source", { enum: ["promoter_portal", "correction_link"] }).notNull(),
    /** NULL for a correction link: the token is the only identity. */
    submittedBy: text("submitted_by").references(() => users.id, { onDelete: "set null" }),
    changes: text("changes").notNull(),
    note: text("note"),
    /** `superseded`: the same promoter submitted again before this was reviewed. */
    decision: text("decision", { enum: ["pending", "approved", "rejected", "superseded"] })
      .notNull()
      .default("pending"),
    reviewedBy: text("reviewed_by").references(() => users.id, { onDelete: "set null" }),
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    reviewNote: text("review_note"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_event_edit_proposals_event").on(t.eventId, t.createdAt),
    index("idx_event_edit_proposals_decision").on(t.decision, t.createdAt),
    index("idx_event_edit_proposals_submitted_by").on(t.submittedBy),
    index("idx_event_edit_proposals_reviewed_by").on(t.reviewedBy),
  ]
);

/** OPE-1614 — operator-maintained umbrella domains; always shared. drizzle/0408. */
export const sharedOrgDomains = sqliteTable("shared_org_domains", {
  domain: text("domain").primaryKey(),
  note: text("note"),
  addedBy: text("added_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/** OPE-1265 — one row per inbound email to lists@ / lists+*@. drizzle/0350. */
export const promoterListArrivals = sqliteTable(
  "promoter_list_arrivals",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    inboundEmailId: text("inbound_email_id").notNull().unique(),
    promoterId: text("promoter_id"),
    matchBasis: text("match_basis", { enum: ["subscription-address", "unattributed"] }).notNull(),
    plusTag: text("plus_tag"),
    subscriptionId: text("subscription_id"),
    kind: text("kind", { enum: ["confirmation", "issue"] }).notNull(),
    confirmUrl: text("confirm_url"),
    senderDomain: text("sender_domain"),
    senderMismatch: integer("sender_mismatch").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("idx_promoter_list_arrivals_promoter").on(t.promoterId, t.createdAt)]
);

/** OPE-1264 — an inbound email recognised as a promoter newsletter. drizzle/0351. */
export const inboundNewsletters = sqliteTable(
  "inbound_newsletters",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    inboundEmailId: text("inbound_email_id").notNull().unique(),
    markers: text("markers").notNull(),
    promoterId: text("promoter_id"),
    matchBasis: text("match_basis", {
      enum: ["subscription-address", "sender-domain", "contact-email", "footer-name", "unmatched"],
    }).notNull(),
    senderAddress: text("sender_address"),
    itemsJson: text("items_json"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("idx_inbound_newsletters_promoter").on(t.promoterId, t.createdAt)]
);

export const exhibitorProposals = sqliteTable(
  "exhibitor_proposals",
  {
    id: text("id").primaryKey(),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    inboundEmailId: text("inbound_email_id").notNull(),
    businessName: text("business_name"),
    website: text("website"),
    senderAddress: text("sender_address"),
    city: text("city"),
    state: text("state"),
    boothInfo: text("booth_info"),
    /** The first-person phrase that triggered the lane. */
    evidence: text("evidence"),
    /** pending | approved | rejected */
    status: text("status").notNull().default("pending"),
    resolvedVendorId: text("resolved_vendor_id"),
    resolutionNote: text("resolution_note"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
  },
  (t) => [
    uniqueIndex("idx_exhibitor_proposals_email_event").on(t.inboundEmailId, t.eventId),
    index("idx_exhibitor_proposals_status").on(t.status, t.createdAt),
  ]
);

export const rosterResearchNoticeState = sqliteTable("roster_research_notice_state", {
  id: text("id").primaryKey(),
  lastNoticeDate: text("last_notice_date").notNull(),
  lastQueueCount: integer("last_queue_count").notNull(),
  lastNotifiedAt: integer("last_notified_at", { mode: "timestamp" }).notNull(),
});

// OPE-17 (drizzle/0136, 2026-06-29) — debounce state for the inbound-email
// human-triage exception-queue notice. Exact analog of rosterResearchNoticeState
// (OPE-15): single row keyed by the constant NOTICE_KEY in
// mcp-server/src/inbound-exception-notice.ts. Fires on the daily 06:00 sweep when
// the count of true salvage candidates (inbound_emails status='failed',
// resulting_event_id IS NULL, intent in new_event/submit) is non-empty AND
// changed since the last notice. lastNoticeDate is a UTC YYYY-MM-DD string.
export const inboundExceptionNoticeState = sqliteTable("inbound_exception_notice_state", {
  id: text("id").primaryKey(),
  lastNoticeDate: text("last_notice_date").notNull(),
  lastQueueCount: integer("last_queue_count").notNull(),
  lastNotifiedAt: integer("last_notified_at", { mode: "timestamp" }).notNull(),
  // OPE-532 (drizzle/0227) — the age-escalation bucket at the last notice.
  // The debounce suppresses a notice whose COUNT is unchanged, which means a
  // queue that stops draining goes quiet exactly when it most needs saying.
  // Storing the bucket lets a flat-but-ageing queue speak again when its
  // oldest item crosses a threshold. Nullable: rows predating 0227 have no
  // bucket, and a null is read as "never escalated" rather than as zero.
  lastOldestAgeBucket: integer("last_oldest_age_bucket"),
});

// OPE-37 (drizzle/0142, 2026-07-01) — debounce state for the promoter-enrichment
// NEEDS_ENRICHMENT-queue notice. Exact analog of rosterResearchNoticeState
// (OPE-15) and inboundExceptionNoticeState (OPE-17): single row keyed by the
// constant NOTICE_KEY in mcp-server/src/promoter-enrichment-notice.ts. Fires on
// the daily 06:00 sweep when the count of promoters with
// enrichment_status='NEEDS_ENRICHMENT' is non-empty AND changed since the last
// notice. lastNoticeDate is a UTC YYYY-MM-DD string; lastQueueCount is the
// NEEDS_ENRICHMENT count at the last fire (the change-detector).
export const promoterEnrichmentNoticeState = sqliteTable("promoter_enrichment_notice_state", {
  id: text("id").primaryKey(),
  lastNoticeDate: text("last_notice_date").notNull(),
  lastQueueCount: integer("last_queue_count").notNull(),
  lastNotifiedAt: integer("last_notified_at", { mode: "timestamp" }).notNull(),
});

// §10.2 enrichment audit trail (drizzle/0056). Append-only; one row per
// attempt (success or failure). source values: ai_workers | scraper |
// manual_admin | vendor_self | mcp_create. fieldsChanged is JSON array of
// field names. See src/lib/enrichment-log.ts for the writer.
/**
 * OPE-830 — a per-entity write history that can record a save NOT happening.
 *
 * `enrichment_log` (below) answers "when was this entity last enriched, and by
 * which source". It cannot answer "what did this save do", for two reasons
 * that together made two live "my profile won't save" reports unanswerable:
 *
 *   1. **It records successes only.** A save rejected at the auth gate returns
 *      before any logging, so "no record of a save" and "no save attempted"
 *      are the same observation.
 *   2. **`fields_changed` is `Object.keys(updateData)`** — the fields present
 *      in the payload, not the ones that changed. On the OPE-830 specimen it
 *      is byte-identical across all 18 saves.
 *
 * This table fixes both: `outcome` is explicit, rejections are first-class
 * rows, and `changesJson` is a real before/after diff against the stored row.
 */
export const entityWriteLog = sqliteTable(
  "entity_write_log",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /** 'vendor' | 'event' | 'promoter' | 'performer' — mirrors enrichmentLog.targetType. */
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    /** Which surface wrote: 'vendor_self', 'admin_ui', 'mcp', … */
    source: text("source").notNull(),
    /**
     * ⚠️ The column this table exists for.
     *
     * `noop` is separate from `applied` deliberately — "saved, nothing to do"
     * and "saved, here is what moved" are different facts, and collapsing them
     * rebuilds the ambiguity the table was built to remove.
     */
    outcome: text("outcome", { enum: ["applied", "noop", "rejected"] }).notNull(),
    /** Why a `rejected` row was refused. NULL on applied/noop. */
    rejectReason: text("reject_reason"),
    /**
     * JSON `[{field, before, after, truncated?}]`.
     *
     * ⚠️ NULL on `rejected` — nothing was compared, which is NOT the same as
     * an empty diff and must never render as one.
     */
    changesJson: text("changes_json"),
    actorUserId: text("actor_user_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_entity_write_log_entity").on(t.entityType, t.entityId, t.createdAt),
    index("idx_entity_write_log_outcome").on(t.outcome, t.createdAt),
    index("idx_entity_write_log_actor").on(t.actorUserId, t.createdAt),
  ]
);

export const enrichmentLog = sqliteTable(
  "enrichment_log",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    source: text("source").notNull(),
    status: text("status").notNull(),
    attemptedAt: integer("attempted_at", { mode: "timestamp" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
    fieldsChanged: text("fields_changed"),
    notes: text("notes"),
    actorUserId: text("actor_user_id"),
  },
  (t) => [
    index("idx_enrichment_log_target").on(t.targetType, t.targetId),
    index("idx_enrichment_log_attempted_at").on(t.attemptedAt),
    index("idx_enrichment_log_source_status").on(t.source, t.status),
  ]
);

// OPE-239 (drizzle/0170) — vendor SELF-ATTESTED event participation.
//
// "Which of our fairs have you sold at?" — the demand-side complement to every
// roster-capture path we have (web backfill OPE-13/14/23, inbound-email rosters
// OPE-176, booth photos OPE-204), all of which are supply-side and therefore
// blind to the many organizers who publish no exhibitor list at all. The vendor
// always knows where they exhibited.
//
// WHY A SEPARATE TABLE AND NOT AN `event_vendors.status` VALUE, WHICH IS WHAT
// THE TICKET LITERALLY ASKED FOR:
//
// `event_vendors` has 52 consumers and the overwhelming majority do NOT filter
// on `status` — public event pages, the schema.org performer/sponsor arrays,
// CSV exports, roster-coverage metrics. Widening that enum would make every one
// of those silently present an UNVERIFIED vendor self-claim as a roster entry.
// That is exactly what the ticket forbids ("must not pollute get_roster_coverage
// or organizer-confirmed rosters", "don't let self-attestation inflate roster
// coverage") and exactly the enum-widening trap that has bitten this codebase
// before. A separate table delivers "never conflated" BY CONSTRUCTION rather
// than by auditing 40 call sites and hoping none regress.
//
// Positive-only, per the ticket: a link here BOOSTS a claim's trust signal;
// its absence never penalizes (keep-all).
export const vendorSelfReportedEvents = sqliteTable(
  "vendor_self_reported_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    vendorId: text("vendor_id")
      .notNull()
      .references(() => vendors.id, { onDelete: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    /** Where the vendor told us — 'claim' (at signup) or 'profile' (editor). */
    sourceContext: text("source_context", { enum: ["claim", "profile", "admin"] })
      .notNull()
      .default("profile"),
    /**
     * Operator triage of the assertion. SELF_REPORTED is the honest default and
     * the only thing a vendor can set. CORROBORATED/DISPUTED are admin-only and
     * exist so a reviewer's judgement has somewhere to live — they never
     * promote the row into `event_vendors`; that stays an organizer's word.
     */
    status: text("status", { enum: ["SELF_REPORTED", "CORROBORATED", "DISPUTED"] })
      .notNull()
      .default("SELF_REPORTED"),
    /** Optional vendor-supplied support (ticket §3) — feeds the OPE-204 booth path. */
    evidenceNote: text("evidence_note"),
    evidenceUrl: text("evidence_url"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    reviewedBy: text("reviewed_by"),
  },
  (t) => [
    // One assertion per (vendor, event) — re-selecting the same fair is a no-op,
    // not a duplicate. Makes the write idempotent.
    uniqueIndex("idx_vsre_vendor_event").on(t.vendorId, t.eventId),
    index("idx_vsre_vendor").on(t.vendorId),
    index("idx_vsre_event").on(t.eventId),
  ]
);

// OPE-237 (drizzle/0169) — vendor claim/registration realness evidence.
//
// One row per self-registered vendor listing, written at signup. Holds the
// cheap local coherence signals plus (once the async pass runs) the
// web-corroboration class and the combined realness score, so /admin/claims
// shows a reviewer ranked evidence instead of a blank page.
//
// WHY IT KEYS ON REGISTRATION, NOT ON A CLAIM: the ticket assumed claims flow
// through `claim/direct` + `claim/confirm`. Verified against prod 2026-07-27 —
// those endpoints have logged ZERO admin_actions, ever. 13 of 14 `claimed=1`
// vendors were minted by the register route in the same second as the claiming
// user's account (the `else if (businessName)` self-registration branch). That
// is the path with real traffic, and the ticket explicitly says to confirm the
// live entry point before hooking the trigger.
//
// Nothing here is ever auto-applied to the public vendor row, and no score
// auto-approves or auto-rejects. It ranks work for a human.
export const vendorClaimEvidence = sqliteTable(
  "vendor_claim_evidence",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    vendorId: text("vendor_id")
      .notNull()
      .references(() => vendors.id, { onDelete: "cascade" }), // OPE-1121 (0322)
    /** The registrant. NOT an FK to keep the row as an audit tombstone if the account goes.
     *  OPE-1121 Phase 3 kept it that way deliberately (0322 adds the vendor FK only). */
    userId: text("user_id"),
    /** Registrant-supplied values, snapshotted at signup so later edits don't rewrite history. */
    claimantName: text("claimant_name"),
    claimantEmail: text("claimant_email"),
    businessName: text("business_name").notNull(),
    declaredWebsite: text("declared_website"),
    /** JSON CoherenceSignals — the local pass, computed inline at registration. */
    signals: text("signals").notNull().default("{}"),
    /** STRONG | WEAK | NONE | UNAVAILABLE — set by the async corroboration pass. */
    corroboration: text("corroboration", {
      enum: ["STRONG", "WEAK", "NONE", "UNAVAILABLE"],
    })
      .notNull()
      .default("UNAVAILABLE"),
    /** Post-fetch URL / failure reason, for the reviewer to eyeball. */
    corroborationDetail: text("corroboration_detail"),
    /** 0-100. Recomputed when corroboration lands. */
    score: integer("score").notNull().default(0),
    /** LIKELY_REAL | NEEDS_REVIEW | SUSPECT */
    band: text("band", { enum: ["LIKELY_REAL", "NEEDS_REVIEW", "SUSPECT"] })
      .notNull()
      .default("NEEDS_REVIEW"),
    /** JSON string[] — the human-readable justification shown in the queue. */
    reasons: text("reasons").notNull().default("[]"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    /** Set when the async corroboration pass completes; NULL = still pending. */
    assessedAt: integer("assessed_at", { mode: "timestamp" }),
    /** Operator triage, independent of the claim's own approve/reject. */
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    reviewedBy: text("reviewed_by"),
    /** OPE-1599 (drizzle/0399) — LOOKS_REAL | SUSPENDED | SPAM. NULL = not reviewed. */
    reviewDecision: text("review_decision", { enum: ["LOOKS_REAL", "SUSPENDED", "SPAM"] }),
  },
  (t) => [
    // One evidence row per vendor — the registration mints the listing once.
    uniqueIndex("idx_vce_vendor").on(t.vendorId),
    index("idx_vce_band").on(t.band),
    index("idx_vce_created").on(t.createdAt),
  ]
);

// I1 vendor-enrichment Worker (Dev-Brief-I1, 2026-06-13). Dry-run staging for
// fill-empty-only contact fields extracted from a vendor's own website via
// Browser Rendering. Proposals land here; the live `vendors` row is untouched
// until an operator (Phase 1) or the auto-merge gate (Phase 2) approves. See
// drizzle/0123. A non-empty `flags` array marks a conflict and NEVER
// auto-merges. §6.2 domain problems reuse vendors.domain_hijacked, not a row
// here.
export const vendorEnrichmentCandidates = sqliteTable(
  "vendor_enrichment_candidates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    vendorId: text("vendor_id")
      .notNull()
      .references(() => vendors.id, { onDelete: "cascade" }), // OPE-1121 (0316)
    // Groups one cron run's proposals for batch review. Synchronous
    // enrich_vendor calls use a 'manual-<uuid>' run id.
    jobRunId: text("job_run_id").notNull(),
    // contact_phone | contact_email | social_links | address | city | state | description
    proposedField: text("proposed_field").notNull(),
    // Vendor's value at proposal time — NULL under fill-empty-only, kept for audit.
    currentValue: text("current_value"),
    proposedValue: text("proposed_value").notNull(),
    sourceUrl: text("source_url").notNull(),
    // 'jsonld' | 'mailto' | 'tel' | 'social-link' | 'regex'
    extractionMethod: text("extraction_method").notNull(),
    // 'standard' | 'browser-rendering'
    fetchMethod: text("fetch_method"),
    confidence: real("confidence").notNull().default(0),
    // JSON array of safety-rule flag strings, e.g. ['city_mismatch'].
    flags: text("flags").notNull().default("[]"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    reviewedBy: text("reviewed_by"),
    // pending | approved | rejected | auto_merged
    decision: text("decision", {
      enum: ["pending", "approved", "rejected", "auto_merged"],
    })
      .notNull()
      .default("pending"),
  },
  (t) => [
    index("idx_vec_vendor").on(t.vendorId),
    index("idx_vec_decision").on(t.decision),
    index("idx_vec_job_run").on(t.jobRunId),
    // OPE-1573 (drizzle/0415) — Overview tab `max(created_at)` was a full scan.
    index("idx_vec_created_at").on(t.createdAt),
    // Partial unique: at most one OPEN proposal per (vendor, field).
    uniqueIndex("idx_vec_pending_field")
      .on(t.vendorId, t.proposedField)
      .where(sql`${t.decision} = 'pending'`),
  ]
);

// OPE-36 (drizzle/0141) — promoter analog of vendor_enrichment_candidates.
// The pre-extraction job proposes fill-empty-only values pulled from a
// promoter's own website; confident ones auto-apply (auto_merged), the rest
// wait as `pending` for the interactive drain to approve/reject.
export const promoterEnrichmentCandidates = sqliteTable(
  "promoter_enrichment_candidates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }), // OPE-1121 (0321)
    // Groups one cron run's proposals; synchronous enrich_promoter uses 'manual-<uuid>'.
    jobRunId: text("job_run_id").notNull(),
    // hero | logo | description | social_links | contact_email | contact_phone
    proposedField: text("proposed_field").notNull(),
    // Promoter's value at proposal time — NULL under fill-empty-only, kept for audit.
    currentValue: text("current_value"),
    proposedValue: text("proposed_value").notNull(),
    sourceUrl: text("source_url").notNull(),
    // 'jsonld' | 'og-image' | 'mailto' | 'tel' | 'social-link' | 'regex'
    extractionMethod: text("extraction_method").notNull(),
    // 'standard' | 'browser-rendering'
    fetchMethod: text("fetch_method"),
    confidence: real("confidence").notNull().default(0),
    // JSON array of safety-rule flag strings, e.g. ['domain_mismatch'].
    flags: text("flags").notNull().default("[]"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    reviewedBy: text("reviewed_by"),
    // pending | approved | rejected | auto_merged | reverted
    // OPE-964 — `reverted`: an auto_merged value a human undid. Distinct from
    // `rejected` (declined before it applied) so the agreement metric can tell
    // them apart; both count as a human disagreement.
    decision: text("decision", {
      enum: ["pending", "approved", "rejected", "auto_merged", "reverted"],
    })
      .notNull()
      .default("pending"),
  },
  (t) => [
    index("idx_pec_promoter").on(t.promoterId),
    index("idx_pec_decision").on(t.decision),
    index("idx_pec_job_run").on(t.jobRunId),
    // Partial unique: at most one OPEN proposal per (promoter, field).
    uniqueIndex("idx_pec_pending_field")
      .on(t.promoterId, t.proposedField)
      .where(sql`${t.decision} = 'pending'`),
  ]
);

// OPE-116 — performer pre-extraction proposals (the performer analog of
// promoter_enrichment_candidates). Staged by enrich_performer; drained by the
// review tools. Fields: image | description | social_links | contact_email |
// contact_phone (a performer has one image_url — no hero/logo split).
export const performerEnrichmentCandidates = sqliteTable(
  "performer_enrichment_candidates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    performerId: text("performer_id")
      .notNull()
      .references(() => performers.id, { onDelete: "cascade" }), // OPE-1121 (0317)
    // Groups one enrich run's proposals; synchronous enrich_performer uses 'manual-<uuid>'.
    jobRunId: text("job_run_id").notNull(),
    // image | description | social_links | contact_email | contact_phone
    proposedField: text("proposed_field").notNull(),
    // Performer's value at proposal time — NULL under fill-empty-only, kept for audit.
    currentValue: text("current_value"),
    proposedValue: text("proposed_value").notNull(),
    sourceUrl: text("source_url").notNull(),
    // 'jsonld' | 'og-image' | 'mailto' | 'tel' | 'social-link' | 'regex'
    extractionMethod: text("extraction_method").notNull(),
    // 'standard' | 'browser-rendering'
    fetchMethod: text("fetch_method"),
    confidence: real("confidence").notNull().default(0),
    // JSON array of safety-rule flag strings.
    flags: text("flags").notNull().default("[]"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    reviewedBy: text("reviewed_by"),
    // pending | approved | rejected | auto_merged
    decision: text("decision", {
      enum: ["pending", "approved", "rejected", "auto_merged"],
    })
      .notNull()
      .default("pending"),
  },
  (t) => [
    index("idx_perf_ec_performer").on(t.performerId),
    index("idx_perf_ec_decision").on(t.decision),
    index("idx_perf_ec_job_run").on(t.jobRunId),
    // Partial unique: at most one OPEN proposal per (performer, field).
    uniqueIndex("idx_perf_ec_pending_field")
      .on(t.performerId, t.proposedField)
      .where(sql`${t.decision} = 'pending'`),
  ]
);

// Vendor outreach attempts (analyst J1, 2026-05-29 PM). Log substrate for
// the /admin/vendor-claim-leaderboard (PR #268) outreach workflow. Once
// outcomes accumulate, the leaderboard's composite score can incorporate
// a prior_claim_outcome_signal (similar-shape vendors that claimed → boost;
// similar-shape vendors that rejected → demote). Append-only by design:
// one row per attempt; outcomes update the same row (outcome + outcome_at
// columns) when the channel produces a result. drizzle/0093.
//
// Modelled on enrichmentLog above — same append-then-update shape, same
// FK-cascade-on-vendor-delete behavior. Differs in that outcome enum is
// channel-agnostic (sent/opened/replied/claimed/rejected/no_response/
// bounced) rather than the success/failure/skipped trio.
export const vendorOutreachAttempts = sqliteTable(
  "vendor_outreach_attempts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    vendorId: text("vendor_id")
      .notNull()
      .references(() => vendors.id, { onDelete: "cascade" }),
    attemptStartedAt: integer("attempt_started_at", { mode: "timestamp" }).notNull(),
    channel: text("channel", {
      enum: ["email", "phone", "in_person", "other"],
    }).notNull(),
    // Outcome can be null on a freshly-opened attempt (operator logged
    // "I sent the email; will update when she replies"). UPDATE later
    // when the channel produces a result.
    outcome: text("outcome", {
      enum: ["sent", "opened", "replied", "claimed", "rejected", "no_response", "bounced"],
    }),
    outcomeAt: integer("outcome_at", { mode: "timestamp" }),
    notes: text("notes"),
    // user_id of the operator that logged the attempt. Nullable so MCP
    // /Cowork-driven outreach can run without a logged-in user later
    // (analyst note: outreach automation is a follow-up not in v1 scope).
    createdBy: text("created_by"),
  },
  (t) => [
    index("idx_vendor_outreach_attempts_vendor_id").on(t.vendorId),
    index("idx_vendor_outreach_attempts_started").on(t.attemptStartedAt),
  ]
);

/**
 * OPE-384 stage 1 — one row per attempt to ask an organizer to confirm their
 * own event's details (drizzle/0205).
 *
 * See the migration for the full rationale. The three departures from
 * `vendorOutreachAttempts` worth knowing at the call site:
 *
 *  - the message itself is stored (`subject` + `bodyText`), because a reply is
 *    only interpretable against the ask that produced it;
 *  - `toAddress` is stored as sent, so a later `contact_email` edit cannot
 *    rewrite who we actually wrote to;
 *  - `queued` is a real status. A send refused by `PROMOTER_OUTREACH_ENABLED`
 *    keeps its prose and becomes drainable when the flag flips (OPE-368's
 *    lesson: a gated send must be recoverable, not discarded at refusal).
 *
 * A partial unique index on `(event_id) WHERE status IN ('queued','sent')`
 * makes "never double-ask" an invariant of the table rather than a convention
 * of whichever caller happens to check first.
 */
export const promoterOutreachAttempts = sqliteTable(
  "promoter_outreach_attempts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }),
    /** Null when the ask is about the organizer generally, not one event. */
    eventId: text("event_id").references(() => events.id, { onDelete: "set null" }),
    channel: text("channel", { enum: ["email", "phone", "in_person", "other"] })
      .notNull()
      .default("email"),
    /** The address as sent — history, not a live lookup. */
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    bodyText: text("body_text").notNull(),
    /** Why the event was flagged; stage 2's trigger queue fills this. */
    reason: text("reason"),
    status: text("status", {
      enum: ["queued", "sent", "replied", "confirmed", "no_response", "bounced", "refused"],
    })
      .notNull()
      .default("queued"),
    requestedBy: text("requested_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    sentAt: integer("sent_at", { mode: "timestamp" }),
    outcomeAt: integer("outcome_at", { mode: "timestamp" }),
    /** The inbound that closed it (stage 4). */
    inboundEmailId: text("inbound_email_id"),
    providerMessageId: text("provider_message_id"),
    /** Self-FK — the single capped follow-up. */
    followUpOf: text("follow_up_of"),
  },
  (t) => [
    // OPE-1121 phase 1 — FK child columns with no index; every parent delete/merge scanned these.
    index("idx_poa_follow_up_of").on(t.followUpOf),
    index("idx_promoter_outreach_promoter").on(t.promoterId),
    index("idx_promoter_outreach_status").on(t.status, t.createdAt),
    index("idx_promoter_outreach_event").on(t.eventId),
  ]
);

/**
 * OPE-1345 — one row per run of the weekly promoter-outreach lane.
 *
 * The lane is research-first (John's 2026-10-13 ruling A, amended the same
 * day): it fixes from the organizer's own page whatever that page answers and
 * drafts an email only for what it cannot. So a healthy week usually sends
 * NOTHING, and `promoter_outreach_attempts` — which gets a row only when an
 * email is drafted or sent — cannot tell a working week from a missed one.
 * This row is the lane saying "I ran"; the heartbeat probe reads the newer of
 * the two tables.
 */
export const promoterOutreachRuns = sqliteTable(
  "promoter_outreach_runs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    ranAt: integer("ran_at", { mode: "timestamp" }).notNull(),
    eventsReviewed: integer("events_reviewed").notNull().default(0),
    /** Answered from the organizer's own page and fixed with a citation. */
    resolvedFromWeb: integer("resolved_from_web").notNull().default(0),
    /** Emails drafted for John's approval rather than sent. */
    draftsForApproval: integer("drafts_for_approval").notNull().default(0),
    emailsSent: integer("emails_sent").notNull().default(0),
    recordedBy: text("recorded_by"),
    note: text("note"),
  },
  (t) => [index("idx_promoter_outreach_runs_ran_at").on(t.ranAt)]
);

/**
 * OPE-384 — statuses in which an attempt is still OPEN, i.e. we are waiting on
 * the organizer. Exported so the suppression check and the partial unique index
 * cannot drift apart; if you add a status here, add it to the index in
 * drizzle/0205 too.
 *
 * `replied` is NOT open: they answered, and whether the answer resolved the
 * question is `confirmed`'s job, not a reason to keep asking.
 */
export const OPEN_PROMOTER_OUTREACH_STATUSES = ["queued", "sent"] as const;

// §10.2 per-URL time-to-index cycle tracking (drizzle/0057). One row per
// IndexNow submission; firstCrawlAt + lagSeconds are populated by the sweep
// that joins against gscInspectionState.lastCrawlTime. Powers §10.3 median.
/**
 * OPE-425 — the canonical New England place universe (drizzle/0207).
 *
 * Seeded from Census by `scripts/build-locations-seed.mjs`, whose output
 * `data/ne-locations.tsv` is committed. The script refuses to emit a seed whose
 * per-state municipality counts do not reconcile against published totals,
 * because a partial locations list fails SILENTLY — the hand-assembled 92-row
 * list that prompted the ticket would have dropped 30% of our Maine inventory
 * without erroring once.
 *
 * `id` is the Census GEOID rather than a UUID, so a re-seed updates in place
 * and every row is traceable to its source record.
 */
export const locations = sqliteTable(
  "locations",
  {
    /** Census GEOID. */
    id: text("id").primaryKey(),
    state: text("state").notNull(),
    county: text("county"),
    /** The full Census COUNTIES string when a place spans more than one, so a
     *  scalar `county` never quietly implies a place sits in exactly one. */
    countyNote: text("county_note"),
    /**
     * Which county geography this row's `county` came from (OPE-425 review
     * finding 1). County boundaries are NOT immutable: the Bureau replaced
     * Connecticut's eight legacy counties with NINE PLANNING REGIONS as
     * county-equivalents, approved 2022 and implemented 2024. Mixing the two
     * inside one state is the same failure the `populationYear` column exists
     * to prevent, so the vintage travels with the value.
     *
     * Also carries the reason when assignment was refused, e.g.
     * `unassigned-ct-planning-region-vintage-gap` — the only published
     * place-to-county file is the 2020 vintage, which assigns CT places to the
     * LEGACY counties, so CT's CDPs are left unassigned rather than mixed.
     */
    countyVintage: text("county_vintage"),
    name: text("name").notNull(),
    type: text("type", {
      enum: ["city", "town", "plantation", "unorganized_territory", "village_cdp"],
    }).notNull(),
    /**
     * Whether this row may be summed into a population denominator
     * (OPE-425 review finding 3).
     *
     * 0 for `village_cdp`. A CDP's population is a SUBSET of its parent
     * municipality's, so any `SUM(population)` across all rows double-counts
     * and every coverage-vs-universe ratio is inflated by 791 non-municipal
     * rows. Per-capita grading is this table's first named application, so
     * getting the denominator wrong would corrupt the headline number.
     *
     * A column rather than a `type NOT IN (...)` convention in each query,
     * because the convention has to be remembered by every future caller and
     * the column does not.
     */
    isDenominatorEligible: integer("is_denominator_eligible", { mode: "boolean" })
      .notNull()
      .default(true),
    /** Set for villages/CDPs belonging to a municipality. NULL from the seed —
     *  Census carries no CDP→MCD containment, and a guessed parent is exactly
     *  the plausible-but-unsourced value this project keeps getting bitten by. */
    parentLocationId: text("parent_location_id"),
    population: integer("population"),
    /** Beside every figure, so vintages are never silently mixed. */
    populationYear: integer("population_year"),
    latitude: real("latitude"),
    longitude: real("longitude"),
    canonicalSlug: text("canonical_slug").notNull(),
    source: text("source").notNull(),
    lastVerifiedAt: integer("last_verified_at", { mode: "timestamp" }),
  },
  (t) => [
    index("idx_locations_state_name").on(t.state, t.name),
    index("idx_locations_parent").on(t.parentLocationId),
    uniqueIndex("idx_locations_slug").on(t.canonicalSlug),
  ]
);

/**
 * OPE-425 — every other way a place gets written down.
 *
 * This is what makes `locations` joinable against data we already hold: our
 * venue rows use village and postal names heavily (Oquossoc → Rangeley,
 * Northeast Harbor → Mount Desert, South Paris → Paris), and a
 * municipality-only list does not match them. Also the home of "L/A", "MDI",
 * "The County", and outright misspellings.
 */
export const locationAliases = sqliteTable(
  "location_aliases",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    locationId: text("location_id")
      .notNull()
      .references(() => locations.id, { onDelete: "cascade" }),
    alias: text("alias").notNull(),
    state: text("state").notNull(),
    aliasType: text("alias_type", {
      enum: ["village", "historic", "abbreviation", "misspelling", "postal"],
    }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    // One spelling resolves to one place PER STATE — Portland is a city in ME
    // and a town in CT; Richmond is a town in both ME and RI.
    uniqueIndex("idx_location_aliases_unique").on(t.state, t.alias),
    index("idx_location_aliases_location").on(t.locationId),
  ]
);

/**
 * OPE-425 — region membership, many-to-many on purpose.
 *
 * Regions overlap and are contested (is Brunswick Midcoast or Greater
 * Portland?), so a scalar `region` column would be wrong the day it shipped.
 * `isPrimary` gives a facet page a default without forcing a false exclusive
 * choice.
 *
 * ⚠️ Seeded EMPTY — region boundaries are John's call, and the useful ones
 * (Midcoast, Downeast, The County, Lakes Region) do not follow county lines.
 */
export const locationRegions = sqliteTable(
  "location_regions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    locationId: text("location_id")
      .notNull()
      .references(() => locations.id, { onDelete: "cascade" }),
    regionSlug: text("region_slug").notNull(),
    regionLabel: text("region_label").notNull(),
    isPrimary: integer("is_primary").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("idx_location_regions_unique").on(t.locationId, t.regionSlug),
    index("idx_location_regions_slug").on(t.regionSlug),
  ]
);

/** OPE-425 — ZIPs are their own table: one town has several, and Waterville
 *  and Winslow share 04901, so neither direction is a scalar. */
export const locationZips = sqliteTable(
  "location_zips",
  {
    locationId: text("location_id")
      .notNull()
      .references(() => locations.id, { onDelete: "cascade" }),
    zip: text("zip").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.locationId, t.zip] }),
    index("idx_location_zips_zip").on(t.zip),
    // OPE-1121 phase 1 — the FK child column had no index.
    index("idx_location_zips_location_id").on(t.locationId),
  ]
);

export const timeToIndexLog = sqliteTable(
  "time_to_index_log",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    url: text("url").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    indexnowSubmittedAt: integer("indexnow_submitted_at", { mode: "timestamp" }).notNull(),
    firstCrawlAt: integer("first_crawl_at", { mode: "timestamp" }),
    lagSeconds: integer("lag_seconds"),
    computedAt: integer("computed_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_time_to_index_log_url").on(t.url),
    index("idx_time_to_index_log_first_crawl_at").on(t.firstCrawlAt),
    index("idx_time_to_index_log_target").on(t.targetType, t.targetId),
    // UNIQUE index from drizzle/0057 — one row per (url, submission) pair.
    // Schema declaration mirrors the migration so drizzle-kit diffs stay clean.
    uniqueIndex("uq_time_to_index_log_url_submitted").on(t.url, t.indexnowSubmittedAt),
  ]
);

// §10.2 curated competitor / aggregator domains (drizzle/0058). Replaces the
// hardcoded list previously inline in competitor-url-contamination rule.
// Loaded once per scan via loadCompetitorDomains in src/lib/competitor-domains.ts.
export const competitorDomains = sqliteTable(
  "competitor_domains",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    domain: text("domain").notNull().unique(),
    notes: text("notes"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    createdBy: text("created_by"),
  },
  (t) => [index("idx_competitor_domains_domain").on(t.domain)]
);

// §6.3 KPI state-machine history (drizzle/0059). One row per (kpi_name,
// computed_at) — the */10 cron in MCP Worker writes 5 rows per fire (one per
// KPI). The Overview reads the latest row per KPI for state-coloring; the
// action queue derives P0/P1 entries from the same source. Pruned to 90d.
export const kpiStateHistory = sqliteTable(
  "kpi_state_history",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kpiName: text("kpi_name").notNull(),
    computedAt: integer("computed_at", { mode: "timestamp" }).notNull(),
    // Nullable when the underlying data isn't flowing yet (e.g. time_to_index
    // before 10+ resolved samples). Pairs with state="INDETERMINATE".
    value: real("value"),
    state: text("state", {
      enum: ["GREEN", "YELLOW", "RED", "INDETERMINATE", "STALE"],
    }).notNull(),
    // 1 when this row's state differs from the previous row's state for the
    // same kpi_name. Drives the action-queue auto-resolve audit log entry.
    stateChangedFromPrevious: integer("state_changed_from_previous").notNull().default(0),
    // When the CURRENT continuous run of this state started. Carried forward
    // across rows of the same state; reset to computedAt when state changes.
    // Surfaces "first detected" date in the action queue for staleness.
    firstDetectedAt: integer("first_detected_at", { mode: "timestamp" }),
    // JSON blob: { numerator, denominator, window } for trace/debugging.
    meta: text("meta"),
  },
  (t) => [index("idx_kpi_state_history_name_at").on(t.kpiName, t.computedAt)]
);

// OPE-1585 (drizzle/0395) — what each change-gated operator digest last
// reported. A digest sends only when today's counts differ from this row by
// more than drift (see mcp-server/src/digest-change-gate.ts).
export const digestChangeState = sqliteTable("digest_change_state", {
  key: text("key").primaryKey(),
  countsJson: text("counts_json").notNull(),
  severity: integer("severity").notNull().default(0),
  lastSentAt: integer("last_sent_at", { mode: "timestamp" }).notNull(),
});

// A3 / K2 part 7 (drizzle/0099, analyst 2026-06-01 EVE). Daily snapshot
// rows from the MCP Worker's dedup-sweep canary. Each row records the
// cluster counts from GET /api/admin/duplicates/sweep at the time of
// the cron run. last_yellow_alerted_at tracks the 72h YELLOW debounce
// state inline (same debounce shape as the KPI YELLOW path). See
// mcp-server/src/dedup-sweep-canary.ts for the dispatch logic.
export const dedupSweepSnapshots = sqliteTable(
  "dedup_sweep_snapshots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    snapshotDate: text("snapshot_date").notNull(), // YYYY-MM-DD (UTC)
    // B — DQ1 (drizzle/0113, 2026-06-06): per-surface snapshots so one
    // table covers events + venues + promoters. Default 'events' keeps
    // legacy rows interpretable. CHECK constraint at SQL level.
    surface: text("surface", { enum: ["events", "venues", "promoters"] })
      .notNull()
      .default("events"),
    totalClusters: integer("total_clusters").notNull(),
    // Events-specific sub-breakdowns. For non-events surfaces these are
    // carried as 0 — the match shapes don't apply (venue dedup keys on
    // name+city+state; promoter dedup keys on name only).
    venueDateClusters: integer("venue_date_clusters").notNull(),
    cityStateDateClusters: integer("city_state_date_clusters").notNull(),
    // Re-purposed semantically per surface: events → events involved in
    // a cluster; venues → venues in a cluster; promoters → promoters in
    // a cluster. The shared name keeps the snapshot table single-shape.
    eventsInClusters: integer("events_in_clusters").notNull(),
    // Seconds-epoch of the most-recent YELLOW dispatch — drives the 72h
    // debounce check. NULL = never YELLOW-alerted. RED bypasses entirely.
    lastYellowAlertedAt: integer("last_yellow_alerted_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [uniqueIndex("idx_dedup_snapshot_date_surface").on(t.snapshotDate, t.surface)]
);

/**
 * OPE-247 — per-queue drain-ratio daily snapshots. One row per work-queue per
 * UTC day, written by the daily stale-red scan (same cadence + endpoint as the
 * OPE-75 alert, so the tile, the persisted trend, and the frozen-queue RED all
 * read the same numbers). The `(queue_name, snapshot_date)` unique index makes
 * the daily write an idempotent UPSERT (safe re-run), and — for the inbound
 * exception queue, whose outflow is NOT timestamp-derivable — lets outflow be
 * recovered as a day-over-day depth delta from the prior row.
 */
export const queueDrainSnapshots = sqliteTable(
  "queue_drain_snapshots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** Stable queue key: event_discrepancies | vendor_enrichment |
     *  promoter_enrichment | performer_enrichment | site_health | inbound_exceptions |
     *  inbound_awaiting_decision | inbound_held_submissions (OPE-532). */
    queueName: text("queue_name").notNull(),
    snapshotDate: text("snapshot_date").notNull(), // YYYY-MM-DD (UTC)
    /** Current open/pending backlog. */
    depth: integer("depth").notNull(),
    /** Rows that entered the queue in the trailing 24h. */
    inflow1d: integer("inflow_1d").notNull(),
    /** Rows decided/closed in the trailing 24h. NULL when not yet computable
     *  (inbound queue on its first snapshot — no prior row to delta against). */
    outflow1d: integer("outflow_1d"),
    /** Trailing-7d outflow ÷ inflow. NULL when inflow is 0 or outflow unknown. */
    drainRatio7d: real("drain_ratio_7d"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [uniqueIndex("uq_queue_drain_date").on(t.queueName, t.snapshotDate)]
);

/**
 * OPE-246 — post-ship first-evidence heartbeat: the operator-settable
 * enablement anchor per probe. Everything else about a probe (its evidence
 * query, owner OPE, window) lives in code (src/lib/heartbeat/probes.ts) — this
 * table holds only `enabled_at`, the ONE datum that changes without a deploy
 * (e.g. the day a gated flag like PHOTO_AUTOWRITE_ENABLED flips on).
 *
 * A probe with `enabled_at IS NULL` is DORMANT — its silence is expected
 * (nothing shipped/enabled yet), so it never fires a RED. The silence clock
 * starts at max(enabled_at, last-evidence), mirroring OPE-243's `shouldBeActive`
 * gate — so a deliberately-off feature is never a false alarm.
 */
export const heartbeatProbes = sqliteTable("heartbeat_probes", {
  probeName: text("probe_name").primaryKey(),
  /** Seconds-epoch when the probed path went live; NULL = dormant. */
  enabledAt: integer("enabled_at", { mode: "timestamp" }),
  note: text("note"),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * OPE-1597 (drizzle/0398) — the current full-table similarity sweep for one
 * entity type. One row per type; its `runId` names the pairs a reader may use.
 */
export const entityDuplicateSweepRuns = sqliteTable("entity_duplicate_sweep_runs", {
  entityType: text("entity_type").primaryKey(),
  runId: text("run_id").notNull(),
  lastRunAt: integer("last_run_at", { mode: "timestamp" }).notNull(),
  checkedCount: integer("checked_count").notNull(),
  liveCount: integer("live_count").notNull(),
  comparisons: integer("comparisons").notNull(),
  pairCount: integer("pair_count").notNull(),
  storedPairCount: integer("stored_pair_count").notNull(),
});

/** OPE-1597 — the candidate pairs of a sweep run. Proposals only; nothing merges. */
export const entityDuplicateSweepPairs = sqliteTable(
  "entity_duplicate_sweep_pairs",
  {
    runId: text("run_id").notNull(),
    entityType: text("entity_type").notNull(),
    entity1Id: text("entity1_id").notNull(),
    entity2Id: text("entity2_id").notNull(),
    similarity: real("similarity").notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.entity1Id, t.entity2Id] })]
);

export type HeartbeatProbeRow = typeof heartbeatProbes.$inferSelect;

// Issue #326 — debounce state for the page-error Slack canary
// (mcp-server/src/page-error-canary.ts). See drizzle/0103 for the
// original rationale + drizzle/0105_page_error_canary_state_per_source.sql
// for the 2026-06-05 B2 follow-up that extended PK to (tier, source) so
// each source's bursts get their own debounce window.
export const pageErrorCanaryState = sqliteTable(
  "page_error_canary_state",
  {
    tier: text("tier").notNull(), // 'RED' | 'YELLOW'
    // Source string, e.g. 'app/events/page.tsx:getEvents'. Part of the
    // composite PK (tier, source) so a burst on getEvents alone and a
    // burst on getVenue alone alert independently.
    source: text("source").notNull(),
    lastAlertedAt: integer("last_alerted_at", { mode: "timestamp" }).notNull(),
    lastCount: integer("last_count").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tier, t.source] }),
    index("idx_page_error_canary_state_source").on(t.source),
  ]
);

// OPE-1178 (drizzle/0331, 2026-09-27) — product IDEAS: features and
// improvements worth remembering, not yet decided. Deliberately its OWN table:
// every existing tracker (event_discrepancies, problem_reports,
// site_health_issues, extraction_faults, fault_signatures) is a DEFECT ledger
// with counts, KPIs and silence alarms built on it, and an idea filed into one
// would inflate a defect total and be "resolved" by a fault workflow.
//
// Reading across is allowed (John, 2026-09-27): `related_refs` points at
// fault-side rows, and fault-side code may read this table. What must never
// happen is COUNTING — no defect total, KPI, stuck-red signal or alarm reads
// this table as work.
export const IDEA_PRODUCTS = ["mmatf", "cardworks", "other"] as const;
export const IDEA_SOURCE_TYPES = [
  "customer_email",
  "organizer",
  "vendor",
  "john",
  "agent",
  "other",
] as const;
export const IDEA_STATUSES = ["new", "considering", "planned", "declined", "shipped"] as const;
/** `related_refs` entries are `<kind>:<id>`; these are the kinds. */
export const IDEA_REF_KINDS = [
  "event_discrepancies",
  "problem_reports",
  "site_health_issues",
  "extraction_faults",
  "fault_signatures",
  "cpi",
  "idea",
] as const;

export const productIdeas = sqliteTable(
  "product_ideas",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    title: text("title").notNull(),
    description: text("description"),
    product: text("product", { enum: IDEA_PRODUCTS }).notNull().default("mmatf"),
    area: text("area"),
    sourceType: text("source_type", { enum: IDEA_SOURCE_TYPES }).notNull().default("other"),
    /** e.g. an inbound_email id or a URL. */
    sourceRef: text("source_ref"),
    /** JSON string[] — further source refs recorded when the idea recurs. */
    extraSourceRefs: text("extra_source_refs").notNull().default("[]"),
    /** A NAME only. Never an email address (enforced at the write tools). */
    sourcePerson: text("source_person"),
    status: text("status", { enum: IDEA_STATUSES }).notNull().default("new"),
    /** The OPE id once the idea becomes work. */
    linkedIssue: text("linked_issue"),
    /** Bumped each time the same idea comes up again. */
    votes: integer("votes").notNull().default(1),
    /** JSON string[] of `<kind>:<id>` — see IDEA_REF_KINDS. */
    relatedRefs: text("related_refs").notNull().default("[]"),
    notes: text("notes"),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_product_ideas_status").on(t.status),
    index("idx_product_ideas_created_at").on(t.createdAt),
  ]
);

export type ProductIdeaRow = typeof productIdeas.$inferSelect;

// UR1 Phase 1 (drizzle/0104, 2026-06-04) — user-reported problem tracking.
// Direct response to the 6/3-6/4 outage being caught by a user not by
// monitoring (17h MTTD). Web form + email intake both write here; the
// intake hook runs the same `error_logs` burst-watch the page-error
// canary uses, escalating HIGH on co-occurrence with an active error
// burst. See drizzle/0104_problem_reports.sql for the column rationale.
export const problemReports = sqliteTable(
  "problem_reports",
  {
    id: text("id").primaryKey(),
    reporterEmail: text("reporter_email"), // null for anonymous web submissions
    body: text("body").notNull(),
    source: text("source", { enum: ["web", "email"] }).notNull(),
    path: text("path"), // page the user was on, when known
    userAgent: text("user_agent"), // captured at web intake only
    inboundEmailId: text("inbound_email_id").references(() => inboundEmails.id, {
      onDelete: "set null",
    }), // null for web; OPE-1121 (0311)
    severity: text("severity", { enum: ["LOW", "HIGH"] })
      .notNull()
      .default("LOW"),
    correlatedErrorCount: integer("correlated_error_count").notNull().default(0),
    /**
     * OPE-769 — WHICH QUEUE this row belongs to.
     *
     * The table held two unrelated kinds of work: actual defect reports, and
     * claim-verification evidence that `/api/claim/evidence` wrote here as an
     * operator notification. Four of the five open `web` rows were the latter,
     * so "5 unresolved problem reports" read as five open bugs when it was one.
     *
     * An unresolved count that mixes two work types is worse than no count: it
     * looks drained when it is not, and alarming when it is fine.
     *
     * `'defect'` is the default — the overwhelming majority, and the safe
     * direction: a new row of an unclassified kind shows up in the queue
     * somebody drains rather than vanishing from it.
     */
    kind: text("kind").notNull().default("defect"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
    resolvedByUserId: text("resolved_by_user_id"), // FK to users(id), set on resolve
    notes: text("notes"),
  },
  (t) => [
    index("idx_problem_reports_severity_resolved_created").on(
      t.severity,
      t.resolvedAt,
      t.createdAt
    ),
    index("idx_problem_reports_source").on(t.source),
  ]
);

// §6.3 Phase 2 GA4 liveness check log (drizzle/0060). One row per daily check
// from the MCP-Worker cron. Consecutive-failure count carries forward; alert
// fires after 2 consecutive critical/degraded results (anti-flap). Wired in
// src/app/api/admin/ga4-liveness/route.ts and mcp-server's scheduled() handler.
export const ga4LivenessLog = sqliteTable(
  "ga4_liveness_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    checkedAt: integer("checked_at", { mode: "timestamp" }).notNull(),
    // 'green' = data ≤24h old; 'degraded' = 24-48h; 'critical' = >48h or null.
    status: text("status", { enum: ["green", "degraded", "critical"] }).notNull(),
    // YYYY-MM-DD of the most recent GA4 day with users>0; null = no data in 7d.
    maxDataDate: text("max_data_date"),
    dataAgeSeconds: integer("data_age_seconds"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    // 1 when this row's check triggered an admin_actions ga4.liveness_alert.
    alertFired: integer("alert_fired").notNull().default(0),
  },
  (t) => [index("idx_ga4_liveness_log_checked_at").on(t.checkedAt)]
);

// OPE-309 A5 (drizzle/0187, 2026-08-12) — Bing Webmaster API liveness.
//
// Same shape as ga4_liveness_log, with the calibration corrected: `status` is
// classified from seconds past the END of the newest crawl-stats day, not its
// midnight. See src/lib/bing-liveness.ts for why — ga4_liveness_log's 97 rows
// are 100% `degraded` because of that off-by-one-day anchor.
//
// `error` is a genuinely new column, not present on the GA4 table: an
// unreachable API and a stale feed have different owners (our credential vs
// Bing's pipeline) and collapsing them into one null date, as GA4 does, throws
// away the only field that says which.
export const bingLivenessLog = sqliteTable(
  "bing_liveness_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    checkedAt: integer("checked_at", { mode: "timestamp" }).notNull(),
    // 'green' = data ≤24h past its day-end; 'degraded' ≤48h; 'critical' beyond
    // that OR unreachable.
    status: text("status", { enum: ["green", "degraded", "critical"] }).notNull(),
    // YYYY-MM-DD of the newest GetCrawlStats row; null when unreachable/empty.
    maxDataDate: text("max_data_date"),
    dataAgeSeconds: integer("data_age_seconds"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    // 1 when this row's check triggered an admin_actions bing.liveness_alert.
    alertFired: integer("alert_fired").notNull().default(0),
    // Truncated failure detail when the API call threw. Null on a reachable check.
    error: text("error"),
  },
  (t) => [index("idx_bing_liveness_log_checked_at").on(t.checkedAt)]
);

export type BingLivenessLogRow = typeof bingLivenessLog.$inferSelect;

// OPE-309 A7/A8 (drizzle/0187, 2026-08-12) — proof-of-execution for the daily
// site-health refresh.
//
// `refreshIssues` writes health_issues rows, so the obvious probe is "how
// fresh is the newest row". That probe would be wrong, and prod says so: the
// three sources it owns (BING_SCAN / BING_SITEMAP / GSC_SITEMAP) have produced
// ZERO rows in the table's entire life — not because the cron is dead, but
// because Bing genuinely reports no crawl issues and all 8 sitemaps read
// Success. A healthy site produces no rows, forever.
//
// The run is periodic even though its OUTPUT is event-driven, so the run is
// what gets stamped. "It executed" and "it found something" are different
// questions and only the first is a liveness signal — the same reason the
// fault-emitter output probe was declined on this ticket.
//
// Single row keyed id='default', mirroring recommendation_scan_state.
export const siteHealthRefreshState = sqliteTable("site_health_refresh_state", {
  id: text("id").primaryKey(),
  lastRunAt: integer("last_run_at", { mode: "timestamp" }),
  lastInserted: integer("last_inserted").notNull().default(0),
  lastUpdated: integer("last_updated").notNull().default(0),
  lastResolved: integer("last_resolved").notNull().default(0),
  /** Count of collectors that threw on the last run (0 = all sources spoke). */
  lastFailedSources: integer("last_failed_sources").notNull().default(0),
  /** Comma-separated names of the sources that failed, for operator triage. */
  lastFailedSourceNames: text("last_failed_source_names"),
});

export type SiteHealthRefreshStateRow = typeof siteHealthRefreshState.$inferSelect;

// Inbound email persistence — drizzle/0072. Every message received by
// the MCP Worker's email() entrypoint gets a row here, driving the
// InboundEmailWorkflow's status state machine and providing an
// admin-queryable inbox. See docs/inbound-email.md for intent vocab.
export const inboundEmails = sqliteTable(
  "inbound_emails",
  {
    id: text("id").primaryKey(),
    receivedAt: integer("received_at", { mode: "timestamp" }).notNull(),
    fromAddress: text("from_address").notNull(),
    toAddress: text("to_address").notNull(),
    subject: text("subject"),
    /** Routed intent — what the workflow actually dispatched on.
     *  Pre-classifier values: submit | correction | support | press |
     *  unsubscribe | unknown. Post-classifier additions (drizzle/0079):
     *  new_event | source_suggestion | claim_request | vendor_inquiry |
     *  spam | unclear | multi. `submit` and `new_event` route to the same
     *  workflow branch; `multi` denotes a parent of a multi-intent split. */
    intent: text("intent").notNull(),
    /** received | processing | replied | forwarded | failed */
    status: text("status").notNull().default("received"),
    workflowInstanceId: text("workflow_instance_id"),
    bodyTextExcerpt: text("body_text_excerpt"),
    /** OPE-156 (2026-07-09) — full parsed body captured at ingest so the
     *  admin inbound viewer can show the whole message, not just the
     *  500-char body_text_excerpt preview. Text ≤ MAX_BODY_LEN (50k) and
     *  HTML ≤ BODY_STORE_MAX (both well under D1's 2 MB row limit — chosen
     *  over R2 for parity with the outbound email_send_ledger.body_* columns
     *  (OPE-155) and to keep the admin read path private + single-row).
     *  NULL for rows predating this change (no backfill) and for the
     *  excerpt-only spam / audit-noop terminal rows. Added drizzle/0158. */
    bodyText: text("body_text"),
    bodyHtml: text("body_html"),
    /** URL extracted from the body by pickPrimaryUrl in the entrypoint —
     *  the submit handler reads this rather than re-parsing the excerpt. */
    parsedUrl: text("parsed_url"),
    attachmentCount: integer("attachment_count").notNull().default(0),
    /** OPE-68 (2026-07-03) — JSON array of {key,name,mimeType,size} objects
     *  for poster/PDF attachments captured to R2 (mmatf-vendor-assets) at
     *  receive-time (email-handler.ts, best-effort). The inbound-email
     *  Workflow OCRs each via env.AI.toMarkdown and feeds the resulting text
     *  into the event-extraction pipeline. NULL when the message had no
     *  image/PDF attachments OR the best-effort R2 capture failed. Added
     *  drizzle/0146. */
    attachmentRefs: text("attachment_refs"),
    /** OPE-467 — JSON array of `AttachmentSkip` for parts we were handed and
     *  did NOT store, each with a reason (over-count-cap / unsupported-type /
     *  too-large / empty / put-failed). Added drizzle/0206.
     *
     *  The filters themselves are mostly correct; the defect was that they were
     *  silent, so `attachment_count` exceeding `attachment_refs` was
     *  indistinguishable from data loss and sat unnoticed for three months.
     *  The invariant this exists to make checkable:
     *
     *      attachment_count === len(attachment_refs) + len(attachment_skips)
     *
     *  NULL means nothing was skipped (or the row predates this column). */
    attachmentSkips: text("attachment_skips"),
    rawSize: integer("raw_size"),
    error: text("error"),
    /** RFC 5322 Message-ID extracted by PostalMime. Used to dedup
     *  re-delivered inbound mail (the entrypoint INSERTs with
     *  onConflictDoNothing keyed on this column). Nullable because not
     *  every sender includes a Message-ID — those messages skip dedup. */
    messageId: text("message_id"),
    /** ReplyKind that the send-reply step used. Distinguishes dedup
     *  hits (`already-exists`) from no-URL fallbacks, extract failures,
     *  and successful submissions. NULL on rows from before
     *  drizzle/0076. See ReplyKind union in
     *  mcp-server/src/email-handlers/types.ts for the full value list. */
    replyKind: text("reply_kind"),
    /** Event this inbound resolved against. Dual-purpose:
     *  - `reply_kind = 'ok'` → the NEW event we created
     *  - `reply_kind = 'already-exists'` → the EXISTING event matched
     *  NULL when no event is involved (no-url, extract-failed, etc.). */
    resultingEventId: text("resulting_event_id"),
    /**
     * OPE-499 — the OCR markdown the workflow already produces, PERSISTED.
     *
     * `ocrAttachments` runs `env.AI.toMarkdown` over every stored attachment and
     * feeds the text straight into extraction, then discards it. So the single
     * most valuable input-side fact about a poster submission — what the flyer
     * actually says — existed for the duration of one workflow step and was never
     * recoverable afterwards. Every review of an attachment-bearing submission had
     * to infer the flyer's contents from the row it produced.
     *
     * JSON array: `[{ key, name, chars, outcome, markdown }]`, one entry per
     * attachment, including the ones that produced nothing — `outcome` carries
     * `object-not-found` / `under-threshold:Nchars` / `ok:Nchars` so a
     * contributed-nothing attachment is distinguishable from an unread one.
     */
    attachmentOcr: text("attachment_ocr"),
    /**
     * OPE-1894 — one disposition per source found in the email: every body URL
     * (including those past the cap and the denylisted / AI-answer ones), the
     * body pseudo-source, and every attachment. JSON array of
     * `{ kind, ref, disposition }`; vocabulary in mcp-server/src/source-dispositions.ts.
     * NULL = the submit routing never ran for this row (and every row before
     * drizzle/0465). `source_dispositions_at` is when it was last written.
     */
    sourceDispositions: text("source_dispositions"),
    sourceDispositionsAt: integer("source_dispositions_at", { mode: "timestamp" }),
    /**
     * OPE-403 — how many of this email's photos actually reached `event_photos`.
     *
     * `resulting_event_id` answers "which fair did we decide these are from",
     * and it was being read as "the photos are on the site". Those are different
     * facts, and on 2026-08-15 they disagreed for five emails: the fair was
     * matched correctly, the sender was told so, and zero rows were written
     * because `PHOTO_VISION_ENABLED="false"` short-circuits the attach path.
     *
     * NULL vs 0 is the load-bearing distinction and must not be collapsed:
     *   NULL — the attach path was never reached for this row (every pre-
     *          migration row, and every non-photo intent). Says nothing.
     *   0    — the attach path RAN and stored nothing. This is the defect state:
     *          a row that looks complete, is not, and needs draining.
     *   N    — N `event_photos` rows exist because of this email.
     *
     * Backfilling 0 over the NULLs would erase exactly that distinction and make
     * every historical non-photo email look like a failed photo attach, so this
     * ships nullable with no backfill.
     */
    photosStored: integer("photos_stored"),
    /** Idempotency marker for the "your submission was salvaged" admin-
     *  triggered notification (Item 19 / drizzle/0091). Set by
     *  src/lib/salvage-notification.ts after the EMAIL_JOBS push so
     *  re-running the salvage admin action doesn't double-email the
     *  submitter. NULL = never salvaged (or sweep failed before reaching
     *  the marker). Mirrors events.approval_notified_at semantics. */
    salvageNotifiedAt: integer("salvage_notified_at", { mode: "timestamp" }),
    /** Which fetch path produced the URL content:
     *  - `'standard'`           — default fetch with browser UA succeeded
     *  - `'browser-rendering'`  — standard fetch failed (403/4xx/timeout),
     *                             Cloudflare Browser Rendering REST API
     *                             succeeded as fallback. Added drizzle/0078.
     *  - `'failed'`             — both paths failed; row has status='failed'
     *  NULL on pre-A5 rows. */
    fetchMethod: text("fetch_method"),
    /** Which extraction strategy produced the event:
     *  - `'json-ld'`   — Event-schema JSON-LD on the page was complete enough
     *                     to populate ExtractedEventData directly; Workers AI
     *                     was NOT called for this row. Added drizzle/0083.
     *  - `'ai'`        — Workers AI Llama 3.1 8B extracted from page prose.
     *  - `'free-text'` — No URL in the email; AI extracted directly from body
     *                     text. Reserved for the free-text branch.
     *  - `'mixed'`     — Partial JSON-LD + AI top-up. Reserved.
     *  NULL on rows from before PR-B shipped. */
    extractionMethod: text("extraction_method"),
    // ----- Phase C.1 classifier columns (drizzle/0079) -----
    /** LLM-predicted intent from the 9-value taxonomy. NULL on pre-
     *  classifier rows OR when the entrypoint took the trusted_fastpath. */
    classifiedIntent: text("classified_intent"),
    /** Sub-intent for new_event only: single_url | multi_url | free_text |
     *  attachment_only | mixed. NULL for non-new_event intents. */
    classifiedSubIntent: text("classified_sub_intent"),
    /** Classifier's 0.0–1.0 confidence. Compared against the
     *  CLASSIFIER_CONFIDENCE_THRESHOLD env var (default 0.85). */
    classifiedConfidence: real("classified_confidence"),
    /** One-sentence rationale string from the LLM. Surfaced in admin UI
     *  for low-confidence rows. */
    classifiedRationale: text("classified_rationale"),
    /** When the classifier ran. May lag received_at if the classifier
     *  moved into the workflow step due to entrypoint budget pressure. */
    classifiedAt: integer("classified_at", { mode: "timestamp" }),
    /** Prompt + model fingerprint (e.g. `c-2026-05-20-v1`). Lets the
     *  D.1 dashboard track accuracy by version + A/B prompt revisions. */
    classifierVersion: text("classifier_version"),
    /** How the row was routed: 'classifier' | 'classifier_override' |
     *  'fallback_low_confidence' | 'trusted_fastpath' | 'address_only'. */
    routingSource: text("routing_source"),
    /** Workflow ID the row dispatched to. Useful for multi-intent split
     *  rows where each child has its own workflow. */
    routedToWorkflow: text("routed_to_workflow"),
    /** Admin-queue surfacing flag: set when confidence < threshold, when
     *  a multi-intent split fell back, or when admin manually flagged
     *  via the D.1 UI. */
    flaggedForReview: integer("flagged_for_review").notNull().default(0),
    /** Multi-intent split linkage. NULL on normal + parent rows; for
     *  child rows, points to the parent's id (which has intent='multi'). */
    parentEmailId: text("parent_email_id"),
    /** Number of times the stale-sweep has recreated this row's workflow.
     *  Sweep increments on each Pattern-B recreate; after MAX_RECOVERY_ATTEMPTS
     *  (3) the sweep marks the row terminally failed with
     *  reply_kind='sweep-exceeded' instead of recreating — caps the
     *  infinite-loop scenario the existing sweep docblock warns about
     *  (root-caused 2026-05-19 hamxposition.org NonRetryableError loop).
     *  Added drizzle/0082. */
    recoveryAttemptN: integer("recovery_attempt_n").notNull().default(0),
    // OPE-954 (drizzle/0354) — when non-NULL, NO send path may email anyone
    // about this row, and this text says why ("replay: …"). Lives on the ROW,
    // not on one workflow run, because a run is not the only sender: the
    // stale-inbound sweep re-dispatches a stuck row as a normal run, and its
    // give-up path emails the submitter itself. Set by `replay_inbound_email`
    // so a replay can never send a submitter another automated message.
    repliesSuppressedReason: text("replies_suppressed_reason"),
    // OPE-1341 (drizzle/0360) — set only on `routing_source='snap-app'` rows: the
    // capture metadata a phone upload sends instead of EXIF/subject (location and
    // which source it came from, the pinned event, the note). JSON.
    // OPE-1504 — on EMAIL rows it is NULL, or `{"body_text_source":"html"}` when
    // the message had no text/plain part and body_text was derived from body_html.
    captureMeta: text("capture_meta"),
    /** Categorical failure reason for submit-intent rows whose AI extract
     *  was reached but didn't yield a usable event. Values:
     *    - `'zero-events'`  — AI returned success with empty events[]
     *    - `'thin-content'` — content sent to AI was <500 chars after strip
     *    - `'parse-error'`  — AI response wasn't parseable JSON
     *    - `'ai-timeout'`   — Workers AI didn't respond within budget
     *    - `'other'`        — anything else; check the `error` column
     *  NULL on success and on rows that never reached AI extract
     *  (json-ld bypass, no-url early return, fetch failure).
     *  Added drizzle/0094 — analyst K7 Tier 1, 2026-05-31. */
    extractFailReason: text("extract_fail_reason"),
    /** First 16 hex chars of SHA-256 of the content fed to AI extraction.
     *  Cheap cluster key so /admin/source-quality can identify pages that
     *  consistently fail (same hash, repeated failures). NULL on pre-K7
     *  rows + on paths that don't fetch HTML. Added drizzle/0094. */
    contentSha256First16: text("content_sha256_first16"),
    /** Length in chars of content fed to AI extraction. Lets dashboards
     *  separate thin-content failures (page returned <2KB of usable text)
     *  from rich-content extract failures (the AI just couldn't parse the
     *  layout). NULL on pre-K7 rows. Added drizzle/0094. */
    contentLengthChars: integer("content_length_chars"),
    /** RFC 5322 `In-Reply-To` header, verbatim (e.g. `<abc@mail.gmail.com>`).
     *  Parsed by PostalMime and, pre-OPE-254, consumed only by the intent
     *  fast-path then dropped. Persisted now so a handler can thread a reply
     *  back to the inbound it answers — specifically the photo-intake
     *  reply→resolve path, which matches these ids against `message_id` of a
     *  held `photo-intake-unresolved` parent. NULL when the sender sent none.
     *  Added drizzle/0162. */
    inReplyTo: text("in_reply_to"),
    /** RFC 5322 `References` header, verbatim — the full space-separated
     *  Message-ID chain of the thread. Our outbound reply sets
     *  `References`=the inbound Message-ID (OPE-163), so a reply to it carries
     *  the ORIGINAL inbound's id here even when `In-Reply-To` points at our
     *  bounce. NULL when absent. Added drizzle/0162. */
    emailReferences: text("email_references"),
    /**
     * OPE-768 — which CONVERSATION this message belongs to.
     *
     * Every table in this lane was keyed to a single message, so a person who
     * wrote twice read as two waiting people: Heather Santiago sat as two open
     * support obligations for eight weeks after one reply had discharged both.
     * `in_reply_to` was already captured and drove nothing.
     *
     * Assigned at ingest by `resolveThread`. A message that starts a
     * conversation gets its own new id, so this is never NULL on a row written
     * after drizzle/0263 — a NULL means the row predates it.
     */
    threadId: text("thread_id"),
    /** 1-based position within the thread, in receipt order. */
    threadPosition: integer("thread_position"),
    /**
     * How `threadId` was decided: 'header_chain' (RFC 5322 In-Reply-To /
     * References — exact, against our inbound rows OR our own sends in
     * `email_send_ledger`), 'operator_forward' (a trusted sender forwarding a
     * customer's message — joins the customer's thread, opens no obligation;
     * OPE-768 scope 3), 'subject_participants' (heuristic), or 'new'.
     *
     * Stored because the heuristic tier must be auditable. A thread assembled
     * from a guess and one assembled from headers are different claims, and a
     * backfill that cannot tell them apart cannot be reviewed.
     */
    threadBasis: text("thread_basis"),
    /**
     * OPE-763 (drizzle/0259) — the sender-authenticity signals.
     *
     * Cloudflare Email Routing attaches `Authentication-Results`, and the
     * handler has read it since WS3e (2026-06-11) to gate the trusted-sender
     * fast-path — then discarded it. So a DMARC-passing message from a
     * Microsoft 365 `ct.gov` tenant and a forged one were indistinguishable in
     * our records: not hard to tell apart, but *identical*, because the
     * distinguishing bytes were never written down.
     *
     * ⚠️ REPORT-ONLY. Nothing branches on these. No routing, no template
     * choice, no send decision, no blocking. Acting on `senderAuth` belongs to
     * OPE-764/OPE-765, kept separate so an auth-parsing bug cannot quietly
     * begin dropping real mail.
     *
     * NULL vs 'unknown' is load-bearing: NULL means the row predates capture
     * (no backfill is possible — the headers were never stored), while
     * `senderAuth='unknown'` means we looked and the transport supplied
     * nothing usable.
     */
    authResultsRaw: text("auth_results_raw"),
    spfResult: text("spf_result"),
    dkimResult: text("dkim_result"),
    dmarcResult: text("dmarc_result"),
    /** `pass` | `partial` | `fail` | `unknown` — see `parseEmailAuthDetail`. */
    senderAuth: text("sender_auth"),
    /**
     * OPE-944 — the ORIGINAL sender, when this message is a forward.
     *
     * Every column above describes the hop that reached us. When a contributor
     * forwards an organizer's mail, that is the CONTRIBUTOR: on inbound
     * `9fc287ef` the stored verdict is `dkim=pass header.d=gmail.com`,
     * `dmarc=pass`, `sender_auth='partial'` — all true, and all about Carolyn's
     * Gmail, while the packet we published from was the Town of New
     * Gloucester's. A reader cannot tell those apart from the row alone, which
     * is what these three columns fix.
     *
     * `originalSenderAuth` is deliberately SIX values, not a boolean:
     *   verified / failed / no_signature / key_unavailable
     *     — a `message/rfc822` part was attached and its DKIM was checked.
     *       `key_unavailable` is separate from `failed` because selectors get
     *       rotated, so an old but genuine forward loses its key long before it
     *       loses its authenticity.
     *   unverifiable_inline_forward
     *     — the body is a forward with no attached message. The quoted `From:`
     *       is prose. This is the honest verdict, and the reason the outer
     *       pass can never be read as the organizer's.
     *   not_forwarded — `senderAuth` already describes this row fully.
     *
     * `originalSenderDomainAligned` is set only when a signature actually
     * VERIFIED; a `d=` on a failed signature says nothing about who sent it.
     *
     * ⚠️ REPORT-ONLY, same contract as the block above, with ONE authorised
     * exception: the OPE-1139 self-announced-exhibitor lane
     * (mcp-server/src/email-handlers/self-announcement.ts) runs only when
     * `originalSenderAuth='verified'` AND domain-aligned (John, 2026-09-30,
     * option A). Nothing else branches on these — not routing, not trust, not
     * event auto-publication, not a reply. That remains John's call on
     * OPE-765 / OPE-839.
     *
     * NULL means no verdict was recorded: the row predates capture, or the
     * analysis threw (which logs a warn, so the two stay distinguishable). It
     * is NOT the same as `'not_forwarded'`, which is a positive finding that
     * the message was examined and was not a forward.
     *
     * Unlike `senderAuth` a backfill IS partly possible here, because an inline
     * forward can be re-read from the stored body — but never for a signature,
     * since no .eml was ever stored.
     */
    originalSenderAddress: text("original_sender_address"),
    originalSenderAuth: text("original_sender_auth"),
    originalSenderDomainAligned: integer("original_sender_domain_aligned"),
    /** The display name, which is where `"Jordan Sample" <userquince@gmail.com>` shows. */
    fromDisplayName: text("from_display_name"),
    replyTo: text("reply_to"),
    returnPath: text("return_path"),
    /** Originating host from the last `Received` hop, e.g. a `*.outlook.com` tenant. */
    sendingHost: text("sending_host"),
    /** OPE-1148 — JSON of the automation headers present (Auto-Submitted, Precedence,
     *  List-Id, List-Unsubscribe, X-Forwarded-For/-To); null when none. */
    automationHeaders: text("automation_headers"),
    /**
     * OPE-764 (drizzle/0260) — who this sender resolves to in our own data.
     *
     * Five high-value correspondents measured 2026-09-02 were all already
     * entities here when they wrote, and none was recognised.
     *
     * `matchedEntities` is the answer — a JSON array of EVERY match, because
     * picking one would be a fabrication dressed as a result: `portal.ct.gov`
     * legitimately matches two CT DEEP vendor rows. The four scalars beside it
     * are the highest-confidence match, for list views and indexing.
     *
     * ⚠️ REPORT-ONLY, like OPE-763's auth columns. Nothing routes, blocks,
     * sends or changes trust on these. 90.7% of live events claim confirmed
     * dates with no citation, so an auto-responder quoting a matched record
     * would sound authoritative while being wrong.
     *
     * NULL = the row predates capture. `matchBasis='none'` = we looked and
     * found nobody. Not backfilled, deliberately: resolution reflects the
     * entity graph AT RECEIPT, and stamping today's graph onto a July row
     * would record a match that did not exist when the person wrote.
     */
    matchedEntities: text("matched_entities"),
    matchedEntityType: text("matched_entity_type"),
    matchedEntityId: text("matched_entity_id"),
    matchBasis: text("match_basis"),
    matchConfidence: real("match_confidence"),
    /**
     * OPE-1510 — this sender is a known contact, and on what evidence. Unlike the
     * report-only match_* columns above, the contact lane branches on it.
     */
    knownContactBasis: text("known_contact_basis"),
    knownContactEntityType: text("known_contact_entity_type"),
    knownContactEntityId: text("known_contact_entity_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_inbound_emails_received_at").on(t.receivedAt),
    index("idx_inbound_emails_intent").on(t.intent),
    index("idx_inbound_emails_status").on(t.status),
    index("idx_inbound_emails_from").on(t.fromAddress),
    // Partial index supporting "which content hashes consistently fail"
    // queries on /admin/source-quality. Most inbound rows have NULL hash
    // so the partial keeps the index small. Added drizzle/0094.
    index("idx_inbound_emails_content_hash")
      .on(t.contentSha256First16)
      .where(sql`${t.contentSha256First16} IS NOT NULL`),
    // OPE-763 — partial, because the overwhelming majority of rows will be
    // `pass` and the query worth running is "show me everything that wasn't".
    index("idx_inbound_emails_sender_auth")
      .on(t.senderAuth)
      .where(sql`${t.senderAuth} IS NOT NULL AND ${t.senderAuth} <> 'pass'`),
    // OPE-764 — supports "recognition rate at receipt", which is 0% today.
    index("idx_inbound_emails_match_basis")
      .on(t.matchBasis)
      .where(sql`${t.matchBasis} IS NOT NULL`),
    // Partial-unique on message_id (NULLs are exempt — SQLite already
    // treats them as distinct, but spelled explicitly via WHERE for
    // clarity). Added 0073 for inbound idempotency.
    uniqueIndex("uq_inbound_emails_message_id")
      .on(t.messageId)
      .where(sql`${t.messageId} IS NOT NULL`),
    // Partial index on reply_kind for "show only dedup hits" filters.
    // Added drizzle/0076.
    index("idx_inbound_emails_reply_kind")
      .on(t.replyKind)
      .where(sql`${t.replyKind} IS NOT NULL`),
    // Multi-intent child lookup. Added drizzle/0079.
    index("idx_inbound_emails_parent")
      .on(t.parentEmailId)
      .where(sql`${t.parentEmailId} IS NOT NULL`),
    // D.1 dashboard group-by. Added drizzle/0079.
    index("idx_inbound_emails_classified_intent")
      .on(t.classifiedIntent)
      .where(sql`${t.classifiedIntent} IS NOT NULL`),
    // Admin queue filter. Added drizzle/0079.
    index("idx_inbound_emails_flagged")
      .on(t.flaggedForReview)
      .where(sql`${t.flaggedForReview} = 1`),
    // Accuracy-by-version queries. Added drizzle/0079.
    index("idx_inbound_emails_classifier_version")
      .on(t.classifierVersion)
      .where(sql`${t.classifierVersion} IS NOT NULL`),
  ]
);

// Type exports
export type User = typeof users.$inferSelect;
export type Venue = typeof venues.$inferSelect;
export type Promoter = typeof promoters.$inferSelect;
export type Event = typeof events.$inferSelect;
export type Vendor = typeof vendors.$inferSelect;
export type EventVendor = typeof eventVendors.$inferSelect;
export type EventDay = typeof eventDays.$inferSelect;
export type UserFavorite = typeof userFavorites.$inferSelect;
export type Notification = typeof notifications.$inferSelect;
export type ErrorLog = typeof errorLogs.$inferSelect;
export type EventSchemaOrg = typeof eventSchemaOrg.$inferSelect;
export type ApiToken = typeof apiTokens.$inferSelect;
export type BlogPost = typeof blogPosts.$inferSelect;
export type AnalyticsEvent = typeof analyticsEvents.$inferSelect;
export type HealthIssue = typeof healthIssues.$inferSelect;
export type HealthIssueSnooze = typeof healthIssueSnoozes.$inferSelect;
export type GscInspectionState = typeof gscInspectionState.$inferSelect;
export type IndexnowSubmission = typeof indexnowSubmissions.$inferSelect;
export type PendingSearchPing = typeof pendingSearchPings.$inferSelect;
export type UrlDomainClassification = typeof urlDomainClassifications.$inferSelect;
export type RecommendationRule = typeof recommendationRules.$inferSelect;
export type RecommendationItem = typeof recommendationItems.$inferSelect;
export type RecommendationScanState = typeof recommendationScanState.$inferSelect;
export type StandingFailureState = typeof standingFailureState.$inferSelect;
export type EnrichmentLog = typeof enrichmentLog.$inferSelect;
export type VendorEnrichmentCandidate = typeof vendorEnrichmentCandidates.$inferSelect;
export type NewVendorEnrichmentCandidate = typeof vendorEnrichmentCandidates.$inferInsert;
export type TimeToIndexLog = typeof timeToIndexLog.$inferSelect;
export type CompetitorDomain = typeof competitorDomains.$inferSelect;
export type InboundEmail = typeof inboundEmails.$inferSelect;

// Registry of source domains suggested via inbound email. Backs the
// 3-tier source_suggestion handler in mcp-server (spec §C.8 /
// drizzle/0084). Sender emails us pointing at a website as an events
// source → Tier 1 (this table) or Tier 2 (informal events.source_url
// match) or Tier 3 (INSERT new pending_review row).
//
// **Naming history**: originally called `discovery_candidates` in PR-D
// (drizzle/0084), but that name collided with a pre-existing prod table
// of the same name owned by a separate harvest-rules feature. Renamed
// to `email_source_suggestions` in PR-F before any prod migration was
// applied, so no rename-data-migration is needed — drizzle/0084 was
// modified in place to create the renamed table.
export const emailSourceSuggestions = sqliteTable(
  "email_source_suggestions",
  {
    id: text("id").primaryKey(),
    url: text("url").notNull(),
    /** Lowercased hostname stripped of `www.` prefix, e.g. "mainemade.com".
     *  Primary lookup key for Tier 1 ("do we already pull from this?"). */
    host: text("host").notNull(),
    /** pending_review (default) | active | rejected. */
    status: text("status").notNull().default("pending_review"),
    /** Email of the sender who first suggested it. Denormalized from the
     *  inbound row for cheap admin queries. */
    suggestedByEmail: text("suggested_by_email"),
    /** FK-style link back to inbound_emails.id. NULL if entered manually. */
    suggestedViaInboundId: text("suggested_via_inbound_id").references(() => inboundEmails.id, {
      onDelete: "set null",
    }), // OPE-1121 (0314)
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    reviewedByUserId: text("reviewed_by_user_id"),
    adminNotes: text("admin_notes"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_email_source_suggestions_host").on(t.host),
    index("idx_email_source_suggestions_status").on(t.status),
    index("idx_email_source_suggestions_inbound").on(t.suggestedViaInboundId), // OPE-1121 (0314)
    // One pending suggestion per host — multiple senders flagging the
    // same domain pile into one row instead of spawning a duplicate queue.
    uniqueIndex("uq_email_source_suggestions_pending_host")
      .on(t.host)
      .where(sql`status = 'pending_review'`),
  ]
);

export type EmailSourceSuggestion = typeof emailSourceSuggestions.$inferSelect;

// Pre-existing prod table — owned by the daily NE event discovery skill
// that lives outside this repo. Schema captured from `PRAGMA
// table_info(discovery_candidates)` on 2026-05-21 prod D1 (24 rows). No
// migration here: this Drizzle entry just types our writes into the
// table from the email-source-suggestions approval endpoint. The
// harvest skill is the canonical owner; we're acting as a producer that
// promotes approved suggestions into the harvest queue (PR-T closes
// the C.8 loop the spec §C.8 originally intended). Don't add columns or
// indices from this side — coordinate with the harvest-skill owner first.
export const discoveryCandidates = sqliteTable("discovery_candidates", {
  id: text("id").primaryKey(),
  /** Which discovery rule produced this candidate. Existing values:
   *  aggregator_probe, jsonapi_harvest, phase_b_daily_search,
   *  simpleview_sitemap_harvest, tec_events_api_harvest,
   *  year_rollover_missing, maker_fest_2026_verification. Email
   *  promotions use 'email_suggestion'. */
  ruleSlug: text("rule_slug").notNull(),
  /** Source taxonomy. Existing values: aggregator, event_page, probe,
   *  web_search, year_rollover. Email promotions use 'aggregator' since
   *  the suggested URL is typically an events-calendar / listing page. */
  sourceType: text("source_type").notNull(),
  /** Display label for the source. Email promotions use the hostname. */
  sourceLabel: text("source_label").notNull(),
  sourceUrl: text("source_url"),
  sourceRefId: text("source_ref_id"),
  state: text("state"),
  category: text("category"),
  expectedYield: integer("expected_yield"),
  lastYield: integer("last_yield"),
  totalEventsCreated: integer("total_events_created").notNull().default(0),
  cmsType: text("cms_type"),
  harvestMethod: text("harvest_method"),
  harvestEndpoint: text("harvest_endpoint"),
  rescrapeIntervalDays: integer("rescrape_interval_days"),
  /** pending (default) | snoozed | skipped | needs_followup | resolved.
   *  Email promotions land at 'pending' for the harvest skill to triage. */
  status: text("status").notNull().default("pending"),
  statusReason: text("status_reason"),
  lastOutcome: text("last_outcome"),
  notes: text("notes"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  lastCheckedAt: integer("last_checked_at", { mode: "timestamp" }),
  lastHarvestedAt: integer("last_harvested_at", { mode: "timestamp" }),
  resolvedAt: integer("resolved_at", { mode: "timestamp" }),
  snoozedUntil: integer("snoozed_until", { mode: "timestamp" }),
});

export type DiscoveryCandidate = typeof discoveryCandidates.$inferSelect;

// B4: single-use tokens backing the pre-filled correction form sent in
// MEDIUM/LOW confidence email replies. See drizzle/0085. Sender clicks
// link in reply email → GET /submit-event/<token> renders edit form
// pre-filled with event fields → POST corrects the event + marks used.
// 30-day expiry; one-time use.
export const submissionCorrectionTokens = sqliteTable(
  "submission_correction_tokens",
  {
    token: text("token").primaryKey(),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }), // OPE-1121 (0313)
    /** Inbound email that produced this token. Useful for the admin UI
     *  to backlink "this event was corrected via inbound 2f5f0c74".
     *  NULL = minted for a web-form submission's receipt (OPE-1558, 0389). */
    inboundEmailId: text("inbound_email_id").references(() => inboundEmails.id, {
      onDelete: "cascade",
    }), // OPE-1121 (0313); nullable since OPE-1558 (0389)
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_submission_correction_tokens_event").on(t.eventId),
    index("idx_submission_correction_tokens_inbound").on(t.inboundEmailId), // OPE-1121 (0313)
    index("idx_submission_correction_tokens_expires")
      .on(t.expiresAt)
      .where(sql`used_at IS NULL`),
  ]
);

export type SubmissionCorrectionToken = typeof submissionCorrectionTokens.$inferSelect;

// Operator-set trust annotation for email senders. Read-side surfaces on
// /admin/inbound-emails sender summary panel; write via the
// set_email_sender_trust MCP tool. trust_status values: unknown (default),
// trusted, watchlist, blocked. See drizzle/0075 for status semantics.
export const inboundEmailSenders = sqliteTable(
  "inbound_email_senders",
  {
    email: text("email").primaryKey(),
    trustStatus: text("trust_status").notNull().default("unknown"),
    notes: text("notes"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("idx_inbound_senders_trust").on(t.trustStatus)]
);

export type InboundEmailSender = typeof inboundEmailSenders.$inferSelect;

// Phase D.1 (drizzle/0080): ground-truth feedback for classifier
// decisions. Captures admin reclassifications, workflow-outcome
// inference, sender click-through (Phase D.3), and active labeling.
// Same shape will be reused for future AI-decision feedback (extraction,
// JSON-LD, etc.) per spec §D.4.3.
export const inboundEmailIntentFeedback = sqliteTable(
  "inbound_email_intent_feedback",
  {
    id: text("id").primaryKey(),
    inboundEmailId: text("inbound_email_id").notNull(),
    /** admin_reroute | admin_label | workflow_outcome | sender_feedback
     *  | user_reply. See drizzle/0080 for semantics. */
    feedbackSource: text("feedback_source").notNull(),
    /** What the classifier picked. NULL for retroactive labels on pre-
     *  classifier rows. */
    originalIntent: text("original_intent"),
    /** Ground-truth value per the feedback_source. */
    correctedIntent: text("corrected_intent").notNull(),
    /** Stamps which classifier_version produced original_intent. */
    classifierVersion: text("classifier_version"),
    adminNote: text("admin_note"),
    /** Admin user_id when admin-sourced; NULL otherwise. */
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_intent_feedback_email").on(t.inboundEmailId),
    index("idx_intent_feedback_source").on(t.feedbackSource),
    index("idx_intent_feedback_version")
      .on(t.classifierVersion)
      .where(sql`${t.classifierVersion} IS NOT NULL`),
    index("idx_intent_feedback_created").on(t.createdAt),
  ]
);

export type InboundEmailIntentFeedback = typeof inboundEmailIntentFeedback.$inferSelect;

// Phase D.3 (drizzle/0081): signed-token lifecycle for sender feedback
// widgets. Random 32-byte token stored as PK; one-time-use enforced by
// used_at marker; 60-day expiry. Mirrors src/lib/vendor-claim-token.ts
// pattern.
export const inboundEmailFeedbackTokens = sqliteTable(
  "inbound_email_feedback_tokens",
  {
    token: text("token").primaryKey(),
    inboundEmailId: text("inbound_email_id").notNull(),
    /** 'receipt' | 'approval' | 'other' */
    feedbackMoment: text("feedback_moment").notNull(),
    resultingEventId: text("resulting_event_id"),
    issuedAt: integer("issued_at", { mode: "timestamp" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp" }),
  },
  (t) => [
    index("idx_feedback_tokens_email").on(t.inboundEmailId),
    index("idx_feedback_tokens_event")
      .on(t.resultingEventId)
      .where(sql`${t.resultingEventId} IS NOT NULL`),
    index("idx_feedback_tokens_expires").on(t.expiresAt),
  ]
);

export type InboundEmailFeedbackToken = typeof inboundEmailFeedbackTokens.$inferSelect;

// Phase D.3 (drizzle/0081): sender feedback events. One row per click
// (or per follow-up form submission). feedback_token is UNIQUE so the
// dataset never double-counts.
export const inboundEmailSenderFeedback = sqliteTable(
  "inbound_email_sender_feedback",
  {
    id: text("id").primaryKey(),
    inboundEmailId: text("inbound_email_id").notNull(),
    feedbackToken: text("feedback_token").notNull().unique(),
    /** 'receipt' | 'approval' | 'other' */
    feedbackMoment: text("feedback_moment").notNull(),
    /** 'correct' | 'wrong_intent' | 'needs_fixing' | 'cancel' | 'looks_good' */
    feedbackValue: text("feedback_value").notNull(),
    intendedIntent: text("intended_intent"),
    freeText: text("free_text"),
    resultingEventId: text("resulting_event_id"),
    submittedAt: integer("submitted_at", { mode: "timestamp" }).notNull(),
    submitterIp: text("submitter_ip"),
    submitterUserAgent: text("submitter_user_agent"),
  },
  (t) => [
    // OPE-1121 phase 1 — FK child columns with no index; every parent delete/merge scanned these.
    index("idx_iesf_resulting_event_id").on(t.resultingEventId),
    index("idx_sender_feedback_email").on(t.inboundEmailId),
    index("idx_sender_feedback_moment").on(t.feedbackMoment, t.feedbackValue),
  ]
);

export type InboundEmailSenderFeedback = typeof inboundEmailSenderFeedback.$inferSelect;

// ─────────────────────────────────────────────────────────────────
// GW1 — Goodwill Engine Phase 1 (drizzle/0101, 2026-06-02)
//
// Four tables backing cross-source discrepancy capture + per-source
// reliability scoring. Phase 1 ends at "ranked outreach queue"; Phase
// 2 (the outreach communication layer) is explicitly out of scope —
// `event_discrepancies.outreach_id` is reserved NULL in Phase 1 so
// Phase 2 adds behavior without a migration.
//
// See drizzle/0101_event_discrepancies.sql for the SQL + seed priors
// header explaining the design.
// ─────────────────────────────────────────────────────────────────

export const eventDiscrepancies = sqliteTable("event_discrepancies", {
  id: text("id").primaryKey(),
  eventId: text("event_id")
    .notNull()
    .references(() => events.id, { onDelete: "cascade" }),
  /** date | hours | venue | status | price | existence | name | other
   *
   *  `other` added OPE-1065 (2026-09-19) for `citation_flag` rows only: a
   *  verification pass can find a live field wrong that none of the seven
   *  classes names — the Harwich specimen was a parking claim in
   *  `description`. TS-only (no CHECK in the DDL). `source_reliability` keeps
   *  the seven: citation-flag rows carry no source keys, so they never score. */
  fieldClass: text("field_class", {
    enum: ["date", "hours", "venue", "status", "price", "existence", "name", "other"],
  }).notNull(),
  /** The value MMATF currently treats as correct (events column value
   *  at capture time). NULL when the field is absent. */
  authoritativeValue: text("authoritative_value"),
  /** Aligns with events.source_domain (lowercased, no www). */
  authoritativeSourceKey: text("authoritative_source_key"),
  authoritativeSourceUrl: text("authoritative_source_url"),
  /** What the other source claims. For self_consistency rows, the
   *  "what the field should be if the inconsistency were corrected" hint. */
  divergentValue: text("divergent_value"),
  divergentSourceKey: text("divergent_source_key"),
  divergentSourceUrl: text("divergent_source_url"),
  /** ingest_addverify | stale_page_radar | self_consistency | holdout_sample
   *  | manual.
   *  Phase 2/3 will add: crowd_report, ai_monitor.
   *
   *  holdout_sample added GW1.3 (2026-06-03) — daily random sample of
   *  high-trust source events re-checked against the live source page.
   *  No CHECK constraint in the DDL so the addition is TS-only.
   *
   *  source_agreement added OPE-988 (2026-09-13) — the page an event cites as
   *  its source never names the event's town or venue and places itself in
   *  another US state. Its own value, not stale_page_radar: the open-row dedup
   *  keys on (event_id, field_class, detected_by), so sharing a detector name
   *  would let one finding silently refresh the other's row. TS-only again. */
  detectedBy: text("detected_by", {
    enum: [
      "ingest_addverify",
      "stale_page_radar",
      "self_consistency",
      "holdout_sample",
      "source_agreement",
      // OPE-1065 — a verification pass declared (or its own citation proved)
      // that a LIVE field disagrees with the source it just cited. Our error,
      // not a promoter's: never an outreach candidate (see queue-ranking.ts).
      "citation_flag",
      // OPE-1285 — a promoter's own newsletter states dates that disagree with
      // the event we hold. TS-only, like the others.
      "newsletter",
      // OPE-1613 — an organizer's own event feed disagrees with us or with
      // itself. Asked of the validated contact in a batch; never auto-corrected.
      "organizer_feed",
      "manual",
    ],
  }).notNull(),
  /** Epoch seconds — `mode: "timestamp"` convention. */
  detectedAt: integer("detected_at", { mode: "timestamp" }).notNull(),
  /** OPE-305 — last time a detector re-observed this same condition while the
   *  row was still open. `detected_at` stays the FIRST sighting so age/priority
   *  keep their meaning; this answers "is it still true?" without a second row.
   *  Backfilled to detected_at for pre-existing rows. */
  lastSeenAt: integer("last_seen_at", { mode: "timestamp" }),
  /** 0..1 detector confidence. NULL when capture path doesn't compute it. */
  confidence: real("confidence"),
  /** OPE-815 (drizzle/0304) — stale_page_radar only: |source date − our date|
   *  in days. A separate column from `confidence`, which a prior-year organizer
   *  finding and an aggregator's week-off listing can share. NULL elsewhere. */
  driftDays: integer("drift_days"),
  /** open | resolved_authoritative | resolved_divergent | self_resolved |
   *  dismissed | superseded_duplicate | superseded_by_lifecycle |
   *  superseded_by_normalization
   *
   *  OPE-305 added `superseded_duplicate`: a row that duplicates an already-open
   *  (event_id, field_class, detected_by) condition. Deliberately NOT reused
   *  `dismissed` — the data-health report counts dismissed-in-28d, and folding
   *  6,574 cleanup rows into it would have moved that metric from ~50 to ~6,600.
   *  Every consumer keys on specific values (`=== "open"`, `=== "dismissed"`,
   *  `=== "resolved_authoritative"`), so a new value is counted in none of them,
   *  which is the correct treatment for a duplicate: it carries no signal. */
  resolutionStatus: text("resolution_status", {
    enum: [
      "open",
      "resolved_authoritative",
      "resolved_divergent",
      "self_resolved",
      "dismissed",
      "superseded_duplicate",
      // OPE-306 — an `end_date_in_past` row: a lifecycle state (the event
      // finished), not a data error. The OCCURRED sweep owns that transition.
      "superseded_by_lifecycle",
      // OPE-307 — a timezone_confused row whose event is now noon-anchored:
      // the normalizer already fixed it, so the detector short-circuits and
      // would never re-file. Stale, not resolved.
      "superseded_by_normalization",
      // OPE-813 (GATE-NOISE G4) — the match that opened this row never
      // established that the two events were the same event. A
      // `city_state_date` hit is a coincidence of town and week, so there was
      // never a conflict to resolve. NOT `dismissed` (a human judging the data
      // and feeding a live metric) and NOT `resolved_authoritative` (nobody
      // adjudicated anything) — the row should never have been opened.
      "superseded_by_identity_gate",
      // OPE-1032 — the self-consistency cron re-evaluated the event and the
      // gate no longer fires this reason (retuned gate or corrected event).
      // Bookkeeping like the three above: it settles nothing about the data.
      "superseded_by_reevaluation",
    ],
  })
    .notNull()
    .default("open"),
  resolvedValue: text("resolved_value"),
  /** higher_tier | post_event | operator. Phase 2 will add promoter_reply. */
  resolutionSource: text("resolution_source", {
    // OPE-1613 — `promoter_reply`: a validated contact answered (TS-only).
    enum: ["higher_tier", "post_event", "operator", "promoter_reply"],
  }),
  resolvedAt: integer("resolved_at", { mode: "timestamp" }),
  /** Computed by GW1d queue ranker. Boolean-as-integer. */
  outreachCandidate: integer("outreach_candidate", { mode: "boolean" }).notNull().default(false),
  /** OPE-1082 (drizzle/0298) — the capture path decided this row must never
   *  be a promoter-outreach candidate (an aggregator's stale listing, a
   *  cancellation the organizer itself published, a source that describes
   *  another event, a citation flag on our own row). Stored because
   *  `outreach_candidate` alone cannot say WHY it is 0, and the re-ranker
   *  recomputes that bit from score — so an unstored suppression was undone
   *  by the first manual `rerank_outreach_queue` past 24h. */
  outreachSuppressed: integer("outreach_suppressed", { mode: "boolean" }).notNull().default(false),
  outreachPriorityScore: real("outreach_priority_score"),
  /** Phase 2 placeholder — always NULL in Phase 1 per B13. Reserving
   *  the column now means the Phase 2 wiring is a no-migration change. */
  outreachId: text("outreach_id"),
  notes: text("notes"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export type EventDiscrepancy = typeof eventDiscrepancies.$inferSelect;

// ── OPE-1613 (drizzle/0406) — organizer feeds, feed items, field pins ──────

/** A promoter's own event feed. Read only by an operator through MCP for now. */
export const promoterEventFeeds = sqliteTable(
  "promoter_event_feeds",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }),
    feedUrl: text("feed_url").notNull(),
    /** tec_rest = The Events Calendar REST; ical = any iCal/ICS URL incl. Google/Outlook; jsonld = schema.org Event pages (OPE-1617). */
    kind: text("kind", { enum: ["tec_rest", "ical", "jsonld"] })
      .notNull()
      .default("tec_rest"),
    /** JSON FeedInclusionRules; NULL = the defaults. */
    inclusionRules: text("inclusion_rules"),
    /** The feed-discrepancy question limit — separate from the pre-season cap. */
    batchMinIntervalDays: integer("batch_min_interval_days").notNull().default(7),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    lastReadAt: integer("last_read_at", { mode: "timestamp" }),
    lastReadStatus: text("last_read_status"),
    // OPE-1617 — polite polling: per-feed interval, next due time, error streak (backoff),
    // and the HTTP validators sent back on the next conditional GET.
    pollIntervalHours: integer("poll_interval_hours").notNull().default(6),
    nextReadAt: integer("next_read_at", { mode: "timestamp" }),
    consecutiveErrors: integer("consecutive_errors").notNull().default(0),
    httpEtag: text("http_etag"),
    httpLastModified: text("http_last_modified"),
    // OPE-1617 — which ownership rule admitted the feed, recorded at registration.
    ownershipBasis: text("ownership_basis", { enum: ["domain_list", "validated_contact"] }),
    ownershipEvidence: text("ownership_evidence"),
    ownershipInboundEmailId: text("ownership_inbound_email_id").references(() => inboundEmails.id, {
      onDelete: "set null",
    }),
    // OPE-1621 (drizzle/0412) — change pings. A ping only TRIGGERS a read:
    // the oldest outstanding ping (cleared by the read that serves it), the
    // newest one, and a lifetime count. See feed-ping.ts.
    pingRequestedAt: integer("ping_requested_at", { mode: "timestamp" }),
    lastPingedAt: integer("last_pinged_at", { mode: "timestamp" }),
    pingCount: integer("ping_count").notNull().default(0),
    // OPE-1626 (drizzle/0413) — the scheduled reader.
    /** While set, a read may open discrepancies but no question batch / operator draft is composed. */
    questionsHold: integer("questions_hold", { mode: "boolean" }).notNull().default(false),
    /** Why the feed was switched off (auto-disable after FEED_AUTO_DISABLE_AFTER failures, or an operator). */
    disabledReason: text("disabled_reason"),
    disabledAt: integer("disabled_at", { mode: "timestamp" }),
    /** The last read that succeeded (ingested or 304) — the feed-reader probe's staleness clock. */
    lastOkAt: integer("last_ok_at", { mode: "timestamp" }),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("uq_promoter_event_feeds_url").on(t.promoterId, t.feedUrl),
    index("idx_promoter_event_feeds_due").on(t.enabled, t.nextReadAt),
    index("idx_promoter_event_feeds_ping").on(t.pingRequestedAt),
  ]
);

/**
 * OPE-1621 (drizzle/0412) — a WebSub subscription for one feed, made when a
 * read saw a `rel="hub"` link. A verified notification is treated as a ping
 * (mark the feed due); its body is never read as content.
 *
 * `pendingMode` is set when we POST a subscribe request and cleared when the
 * hub's intent check arrives: the callback echoes `hub.challenge` ONLY while
 * it matches, so nobody else can confirm a subscription we did not ask for.
 */
export const feedWebsubSubscriptions = sqliteTable(
  "feed_websub_subscriptions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    feedId: text("feed_id")
      .notNull()
      .references(() => promoterEventFeeds.id, { onDelete: "cascade" }),
    hubUrl: text("hub_url").notNull(),
    topicUrl: text("topic_url").notNull(),
    /** HMAC key for X-Hub-Signature; sent to the hub as hub.secret. */
    secret: text("secret").notNull(),
    state: text("state", { enum: ["pending", "active", "denied"] })
      .notNull()
      .default("pending"),
    pendingMode: text("pending_mode", { enum: ["subscribe"] }),
    leaseSeconds: integer("lease_seconds"),
    leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp" }),
    requestedAt: integer("requested_at", { mode: "timestamp" }),
    verifiedAt: integer("verified_at", { mode: "timestamp" }),
    lastNotifiedAt: integer("last_notified_at", { mode: "timestamp" }),
    notifyCount: integer("notify_count").notNull().default(0),
    lastError: text("last_error"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("uq_feed_websub_feed_hub_topic").on(t.feedId, t.hubUrl, t.topicUrl),
    index("idx_feed_websub_lease").on(t.state, t.leaseExpiresAt),
  ]
);

/**
 * OPE-1621 (drizzle/0412) — what change pings and WebSub notifications did,
 * counted per UTC day. The ignored ones are counted here and nowhere else; the
 * URL is never stored, so this table cannot become a list of probed hosts.
 */
export const feedPingCounts = sqliteTable(
  "feed_ping_counts",
  {
    day: text("day").notNull(),
    channel: text("channel", { enum: ["ping", "websub"] }).notNull(),
    outcome: text("outcome").notNull(),
    count: integer("count").notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.day, t.channel, t.outcome] })]
);

/**
 * OPE-1626 (drizzle/0413) — one row per real (non-dry) read of a feed: what
 * triggered it, how it ended, and the ingest counts. Kept to the newest
 * FEED_READ_LOG_KEEP rows per feed, pruned by the writer.
 */
export const promoterFeedReads = sqliteTable(
  "promoter_feed_reads",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    feedId: text("feed_id")
      .notNull()
      .references(() => promoterEventFeeds.id, { onDelete: "cascade" }),
    startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
    triggeredBy: text("triggered_by", { enum: ["schedule", "ping", "manual"] }).notNull(),
    outcome: text("outcome", { enum: ["ok", "not_modified", "error", "skipped"] }).notNull(),
    httpStatus: integer("http_status"),
    itemsRead: integer("items_read").notNull().default(0),
    included: integer("included").notNull().default(0),
    linked: integer("linked").notNull().default(0),
    awaitingReview: integer("awaiting_review").notNull().default(0),
    discrepancies: integer("discrepancies").notNull().default(0),
    thirdValues: integer("third_values").notNull().default(0),
    error: text("error"),
    // OPE-1633 — written on outcome='ok' reads only; NULL everywhere else.
    titleFilled: integer("title_filled"),
    startFilled: integer("start_filled"),
    venueFilled: integer("venue_filled"),
    unmappable: integer("unmappable"),
  },
  (t) => [index("idx_promoter_feed_reads_feed").on(t.feedId, t.startedAt)]
);

/**
 * OPE-1633 — feed health flags (drizzle/0416). One OPEN row per (feed, check)
 * while the check trips; `clearedAt` is set when a later evaluation is back in
 * bounds. Written by mcp-server/src/feeds/health.ts; read by
 * list_promoter_feeds, loadFeedLaneMetrics (digest line + /admin tile).
 */
export const FEED_HEALTH_CHECKS = [
  "freshness",
  "volume_drop",
  "format_drift",
  "inclusion_swing",
] as const;
export type FeedHealthCheck = (typeof FEED_HEALTH_CHECKS)[number];

export const feedHealthFlags = sqliteTable(
  "feed_health_flags",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    feedId: text("feed_id")
      .notNull()
      .references(() => promoterEventFeeds.id, { onDelete: "cascade" }),
    checkName: text("check_name", { enum: FEED_HEALTH_CHECKS }).notNull(),
    observed: real("observed"),
    baseline: real("baseline"),
    detail: text("detail"),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp" }).notNull(),
    clearedAt: integer("cleared_at", { mode: "timestamp" }),
  },
  (t) => [index("idx_feed_health_flags_feed").on(t.feedId, t.firstSeenAt)]
);

export const promoterFeedItems = sqliteTable(
  "promoter_feed_items",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    feedId: text("feed_id")
      .notNull()
      .references(() => promoterEventFeeds.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    eventId: text("event_id").references(() => events.id, { onDelete: "set null" }),
    title: text("title"),
    url: text("url"),
    startLocal: text("start_local"),
    included: integer("included", { mode: "boolean" }).notNull().default(false),
    exclusionReason: text("exclusion_reason"),
    reviewState: text("review_state", {
      // OPE-1630 — `rejected`: a reviewer's no, remembered across reads.
      enum: ["none", "awaiting_review", "linked", "dropped", "rejected"],
    })
      .notNull()
      .default("none"),
    /** OPE-1630 — the reviewer's note; for a rejection, the reason. */
    reviewNote: text("review_note"),
    reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
    reviewedBy: text("reviewed_by"),
    contentHash: text("content_hash"),
    snapshot: text("snapshot"),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp" }).notNull(),
    /** OPE-1617 — a read no longer carries this item (cancellation signal); cleared when it returns. */
    missingSince: integer("missing_since", { mode: "timestamp" }),
    /** OPE-1634 — the inclusion verdict's reason, kept for included items too
     *  (`exclusion_reason` is NULL when included). Written on every read. */
    inclusionReason: text("inclusion_reason"),
    /** OPE-1634 — how the item came to be linked: `source_url` /
     *  `promoter_date_name` (automatic, by the ingest), `review_link` or
     *  `review_approve` (a reviewer). NULL when unlinked. */
    linkBasis: text("link_basis"),
    /** OPE-1634 — the event a reviewer UNLINKED this item from (a wrong match).
     *  The ingest never auto-links the item to that event again. */
    unlinkedEventId: text("unlinked_event_id"),
  },
  (t) => [
    uniqueIndex("uq_promoter_feed_items_ext").on(t.feedId, t.externalId),
    index("idx_promoter_feed_items_event").on(t.eventId),
  ]
);

/**
 * OPE-1634 (drizzle/0438) — reviewer decisions as ground-truth labels on feed
 * items. One row per decision, with the rule or match that produced the item's
 * state at that moment, so per-rule precision and matcher accuracy are counts
 * over this table. Written by `recordFeedItemLabel` (./feed-quality.ts) from the
 * review step (main app) and `label_dropped_feed_item` (MCP).
 */
export const FEED_ITEM_LABELS = [
  /** review approve / approve_as_occurrence on the item. */
  "approved",
  /** review reject. */
  "rejected",
  /** review link: the item was one of our listings the matcher missed. */
  "missed_match",
  /** review unlink: the item was linked to the wrong event. */
  "wrong_match",
  /** analyst: a dropped item that was rightly dropped. */
  "correct_drop",
  /** analyst: a dropped item that should have been kept — a false drop. */
  "false_drop",
] as const;
export type FeedItemLabel = (typeof FEED_ITEM_LABELS)[number];

export const feedItemLabels = sqliteTable(
  "feed_item_labels",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    feedItemId: text("feed_item_id")
      .notNull()
      .references(() => promoterFeedItems.id, { onDelete: "cascade" }),
    feedId: text("feed_id").notNull(),
    label: text("label", { enum: FEED_ITEM_LABELS }).notNull(),
    /** Stable rule key (inclusionRuleKey) of the verdict in force, e.g. `program_title:\bstem\b`. */
    ruleKey: text("rule_key"),
    /** The verdict's full reason text at labelling time. */
    reason: text("reason"),
    /** Whether the item was included by the filter at labelling time. */
    included: integer("included", { mode: "boolean" }),
    /** For match labels: the link basis in force (automatic vs reviewer). */
    linkBasis: text("link_basis"),
    eventId: text("event_id"),
    /** Who decided: `review` (the review step) or `analyst` (drop sample). */
    source: text("source", { enum: ["review", "analyst"] }).notNull(),
    actor: text("actor"),
    note: text("note"),
    /** analyst labels: the drop sample the item came from. */
    sampleId: text("sample_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_feed_item_labels_item").on(t.feedItemId, t.createdAt),
    index("idx_feed_item_labels_created").on(t.createdAt),
  ]
);

/**
 * OPE-1634 (drizzle/0438) — the weekly dropped-item sample (John 2026-11-11:
 * it goes to the analyst). Built each Monday by the MCP hourly cron, one row
 * per week (`week_start` = that Monday, YYYY-MM-DD UTC), EVEN WHEN EMPTY, so
 * "the builder ran" is visible. The Worker has no Linear token (OPE-76's rail
 * shape), so an agent session files the ticket via `list_feed_drop_samples`
 * and stamps it with `record_feed_drop_sample_filing`.
 */
export const feedDropSamples = sqliteTable(
  "feed_drop_samples",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    weekStart: text("week_start").notNull(),
    windowStart: integer("window_start", { mode: "timestamp" }).notNull(),
    windowEnd: integer("window_end", { mode: "timestamp" }).notNull(),
    /** JSON DropSampleItem[] — everything the ticket body lists. */
    items: text("items").notNull(),
    itemCount: integer("item_count").notNull(),
    /** Dropped items in the window, before sampling (the denominator). */
    droppedTotal: integer("dropped_total").notNull(),
    opeId: text("ope_id"),
    filedAt: integer("filed_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [uniqueIndex("uq_feed_drop_samples_week").on(t.weekStart)]
);

/**
 * OPE-1635 (drizzle/0440) — the replay corpus's history. One row per DISTINCT
 * version of a feed item (a new `content_hash`), so `backtest_feed_rules` can
 * replay what each read actually said, not only the latest snapshot that
 * `promoter_feed_items.snapshot` holds. Written by the ingest on every read
 * that changes an item (INSERT OR IGNORE on the hash), capped to the newest
 * FEED_ITEM_SNAPSHOT_KEEP per item.
 */
export const promoterFeedItemSnapshots = sqliteTable(
  "promoter_feed_item_snapshots",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    feedItemId: text("feed_item_id")
      .notNull()
      .references(() => promoterFeedItems.id, { onDelete: "cascade" }),
    feedId: text("feed_id").notNull(),
    contentHash: text("content_hash").notNull(),
    /** JSON FeedEvent, exactly as the ingest decided on it. */
    snapshot: text("snapshot").notNull(),
    capturedAt: integer("captured_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("uq_feed_item_snapshots_hash").on(t.feedItemId, t.contentHash),
    index("idx_feed_item_snapshots_item").on(t.feedItemId, t.capturedAt),
  ]
);

/**
 * OPE-1635 (drizzle/0440) — the change log for inclusion-rule and matcher
 * changes. Each merged change records its PR, the backtest summary it shipped
 * with, the feed-quality metrics at the time, and — filled by the MCP hourly
 * cron once `after_due_at` passes (7 days on) — the same metrics afterwards.
 * Readable through `get_feed_lane_metrics.rule_changes`.
 */
export const feedRuleChanges = sqliteTable("feed_rule_changes", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  changedAt: integer("changed_at", { mode: "timestamp" }).notNull(),
  /** `inclusion` | `matcher` | `both`. */
  kind: text("kind", { enum: ["inclusion", "matcher", "both"] }).notNull(),
  pr: text("pr"),
  opeId: text("ope_id"),
  summary: text("summary").notNull(),
  /** The backtest summary the change shipped with (text, as in the PR). */
  backtest: text("backtest"),
  /** JSON FeedQuality at record time; NULL for a backfilled entry (never captured). */
  metricsBefore: text("metrics_before"),
  metricsBeforeNote: text("metrics_before_note"),
  afterDueAt: integer("after_due_at", { mode: "timestamp" }).notNull(),
  /** JSON FeedQuality captured by the cron at or after `after_due_at`. */
  metricsAfter: text("metrics_after"),
  metricsAfterAt: integer("metrics_after_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/**
 * OPE-1636 (drizzle/0441) — recurring feed discovery. One run row per month;
 * the MCP hourly cron probes a slice of eligible promoters each fire and closes
 * the run when none is left. An agent files the analyst task (no Linear token in
 * the Worker) and stamps `opeId` via record_feed_discovery_filing.
 */
export const feedDiscoveryRuns = sqliteTable("feed_discovery_runs", {
  /** YYYY-MM (UTC). */
  month: text("month").primaryKey(),
  startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
  completedAt: integer("completed_at", { mode: "timestamp" }),
  eligible: integer("eligible").notNull().default(0),
  probed: integer("probed").notNull().default(0),
  found: integer("found").notNull().default(0),
  opeId: text("ope_id"),
  filedAt: integer("filed_at", { mode: "timestamp" }),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const FEED_DISCOVERY_OUTCOMES = ["found", "none", "blocked", "error", "no_domain"] as const;
export type FeedDiscoveryOutcome = (typeof FEED_DISCOVERY_OUTCOMES)[number];

/** OPE-1636 (drizzle/0441) — one probe of one promoter's own sites, per month. */
export const feedDiscoveryProbes = sqliteTable(
  "feed_discovery_probes",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }),
    month: text("month").notNull(),
    probedAt: integer("probed_at", { mode: "timestamp" }).notNull(),
    outcome: text("outcome", { enum: FEED_DISCOVERY_OUTCOMES }).notNull(),
    /** JSON string[] — the domains probed (from the promoter's domain list). */
    domains: text("domains").notNull().default("[]"),
    /** JSON FeedDiscoveryCandidate[]. */
    candidates: text("candidates").notNull().default("[]"),
    candidateCount: integer("candidate_count").notNull().default(0),
    detail: text("detail"),
  },
  (t) => [
    uniqueIndex("uq_feed_discovery_probes_month").on(t.promoterId, t.month),
    index("idx_feed_discovery_probes_month").on(t.month, t.outcome),
  ]
);

/** A validated contact's answer, holding a field above the feed. */
export const eventFieldPins = sqliteTable(
  "event_field_pins",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    fieldName: text("field_name").notNull(),
    pinnedValue: text("pinned_value").notNull(),
    /** The feed's value when the contact answered; "still wrong" is judged against it. */
    feedValueAtPin: text("feed_value_at_pin"),
    contactId: text("contact_id").references(() => promoterContacts.id, { onDelete: "set null" }),
    inboundEmailId: text("inbound_email_id"),
    citationId: text("citation_id").references(() => eventDataCitations.id, {
      onDelete: "set null",
    }),
    discrepancyId: text("discrepancy_id"),
    status: text("status", { enum: ["active", "released"] })
      .notNull()
      .default("active"),
    /** How many batches repeated "your feed still says X" — capped at 1. */
    stillWrongNotesSent: integer("still_wrong_notes_sent").notNull().default(0),
    releasedAt: integer("released_at", { mode: "timestamp" }),
    releaseReason: text("release_reason", { enum: ["feed_fixed", "operator", "superseded"] }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("uq_event_field_pins_live")
      .on(t.eventId, t.fieldName)
      .where(sql`${t.status} = 'active'`),
  ]
);

/** One row per batched question email composed (as an operator draft). */
export const feedDiscrepancyBatches = sqliteTable(
  "feed_discrepancy_batches",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    promoterId: text("promoter_id")
      .notNull()
      .references(() => promoters.id, { onDelete: "cascade" }),
    contactId: text("contact_id")
      .notNull()
      .references(() => promoterContacts.id, { onDelete: "cascade" }),
    draftId: text("draft_id"),
    discrepancyIds: text("discrepancy_ids").notNull(),
    stillWrongPinIds: text("still_wrong_pin_ids").notNull().default("[]"),
    composedAt: integer("composed_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("idx_feed_discrepancy_batches_contact").on(t.contactId, t.composedAt)]
);

export const sourceReliability = sqliteTable(
  "source_reliability",
  {
    sourceKey: text("source_key").notNull(),
    fieldClass: text("field_class", {
      enum: ["date", "hours", "venue", "status", "price", "existence", "name"],
    }).notNull(),
    /** accuracy | freshness */
    axis: text("axis", { enum: ["accuracy", "freshness"] }).notNull(),
    /** Snapshot of the source's type at row creation; denormalized so
     *  the scoring path doesn't JOIN sources on every read. */
    priorType: text("prior_type").notNull(),
    /** Beta distribution params: successes + prior, failures + prior. */
    alpha: real("alpha").notNull(),
    beta: real("beta").notNull(),
    nChecks: integer("n_checks").notNull().default(0),
    nAgreed: integer("n_agreed").notNull().default(0),
    nStale: integer("n_stale").notNull().default(0),
    /** Posterior mean alpha/(alpha+beta). Denormalized for queue-rank
     *  sort without recomputing per read. */
    score: real("score").notNull(),
    /** prior_only | low | established */
    confidence: text("confidence", {
      enum: ["prior_only", "low", "established"],
    }).notNull(),
    /** Bumps when seed-priors change so old rows can be distinguished
     *  from rows scored under the new prior set. */
    modelVersion: text("model_version").notNull(),
    lastUpdated: integer("last_updated", { mode: "timestamp" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.sourceKey, t.fieldClass, t.axis] })]
);

export type SourceReliability = typeof sourceReliability.$inferSelect;

// G remainder (Dev backlog 2026-06-05): single-row config table for
// the GW1.2 flip margin (and future GW1.x thresholds — GW1.4's
// authority-override margin sits here too per the 2026-06-03 spec).
// CHECK(id=1) enforces single-row semantics. getFlipMargin(db) in
// src/lib/goodwill/get-flip-margin.ts reads this row with the
// hardcoded RELIABILITY_FLIP_MARGIN as a memoized fallback.
export const goodwillConfig = sqliteTable("goodwill_config", {
  id: integer("id").primaryKey(),
  flipMargin: real("flip_margin").notNull().default(0.2),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export type GoodwillConfig = typeof goodwillConfig.$inferSelect;

export const sources = sqliteTable("sources", {
  sourceKey: text("source_key").primaryKey(),
  displayName: text("display_name").notNull(),
  /** official | dmo_tourism | ticketing | newspaper | social | aggregator | community | unknown */
  sourceType: text("source_type", {
    enum: [
      "official",
      "dmo_tourism",
      "ticketing",
      "newspaper",
      "social",
      "aggregator",
      "community",
      // OPE-1634 — an organizer's own event feed (key `organizer_feed:<feed id>`).
      "organizer_feed",
      "unknown",
    ],
  }).notNull(),
  /** Tiebreaker in the GW1d reliability-weighted resolution path when
   *  two sources have equal posterior scores. */
  authorityWeight: real("authority_weight").notNull().default(1.0),
  notes: text("notes"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export type Source = typeof sources.$inferSelect;

export const sourceTypePriors = sqliteTable(
  "source_type_priors",
  {
    sourceType: text("source_type").notNull(),
    fieldClass: text("field_class").notNull(),
    axis: text("axis").notNull(),
    priorAlpha: real("prior_alpha").notNull(),
    priorBeta: real("prior_beta").notNull(),
  },
  (t) => [primaryKey({ columns: [t.sourceType, t.fieldClass, t.axis] })]
);

export type SourceTypePrior = typeof sourceTypePriors.$inferSelect;

// GW1e (drizzle/0102, 2026-06-02). Daily snapshot of the goodwill-
// queue health + per-tier reliability medians. Backs the Slack
// canary in mcp-server/src/goodwill/health-canary.ts and the report-
// card admin tool. Mirrors the dedup_sweep_snapshots shape from 0099.
export const goodwillHealthSnapshots = sqliteTable("goodwill_health_snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  snapshotDate: text("snapshot_date").notNull(), // YYYY-MM-DD UTC
  openCount: integer("open_count").notNull(),
  outreachCandidateCount: integer("outreach_candidate_count").notNull(),
  weightedPrioritySum: real("weighted_priority_sum").notNull(),
  openIngestAddverify: integer("open_ingest_addverify").notNull().default(0),
  openStalePageRadar: integer("open_stale_page_radar").notNull().default(0),
  openSelfConsistency: integer("open_self_consistency").notNull().default(0),
  openManual: integer("open_manual").notNull().default(0),
  resolvedLast28d: integer("resolved_last_28d").notNull().default(0),
  dismissedLast28d: integer("dismissed_last_28d").notNull().default(0),
  medianOfficialFreshness: real("median_official_freshness"),
  medianOfficialAccuracy: real("median_official_accuracy"),
  medianAggregatorAccuracy: real("median_aggregator_accuracy"),
  /** 72h debounce state for YELLOW alerts. NULL = never alerted. */
  lastYellowAlertedAt: integer("last_yellow_alerted_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export type GoodwillHealthSnapshot = typeof goodwillHealthSnapshots.$inferSelect;

// ─── SYN1 — Push-on-change syndication (drizzle/0122) ────────────────────────
// Generic, vendor-agnostic mirror-correction propagation. Any mutation to a
// venue/event/event_day writes an outbox row in the SAME db.batch() as the
// entity UPDATE (so a correction is never dropped), then a queue dispatcher
// (MCP Worker) fans out signed webhooks to registered subscribers. Emitter
// holds ZERO subscriber-specific code — adding a subscriber is an INSERT.

// Durable change-log. One row per mirror-affecting mutation. Self-contained:
// `snapshot` carries the entity's full mirrored payload at change time.
export const syndicationOutbox = sqliteTable(
  "syndication_outbox",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    // 'venue' | 'event' | 'event_day' — the mutated entity.
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    // Monotonic per (entity_type, entity_id) — audit/ordering within one
    // entity's stream. Set via a MAX(change_version)+1 subquery inside the
    // batch. NOTE: this is NOT the delivery version — consumers dedup on the
    // per-event `events.syndication_version` (see buildEventSnapshot).
    changeVersion: integer("change_version").notNull(),
    // JSON array of changed mirrored field names.
    changedFields: text("changed_fields").notNull().default("[]"),
    // JSON object — the entity's mirrored payload at the time of change.
    snapshot: text("snapshot").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    // NULL until the dispatcher acks a successful fan-out. Drives the
    // "unprocessed backlog" canary + lets a redeploy resume cleanly.
    processedAt: integer("processed_at", { mode: "timestamp" }),
  },
  (t) => ({
    entityIdx: index("idx_syndication_outbox_entity").on(t.entityType, t.entityId),
    processedIdx: index("idx_syndication_outbox_processed").on(t.processedAt),
  })
);

// Registered consumers. One row per subscriber; the signing secret lives here
// (once), not per subscription, so onboarding is a single INSERT.
export const syndicationSubscribers = sqliteTable("syndication_subscribers", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull(), // human label, e.g. "maine-cardworks"
  callbackUrl: text("callback_url").notNull(),
  // Per-subscriber HMAC-SHA256 secret. Stored in D1 (not a Worker secret) so
  // adding/rotating a subscriber needs no deploy.
  signingSecret: text("signing_secret").notNull(),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Which event IDs a subscriber tracks. Notification grain is per-event because
// consumers key on event_id, not venue_id.
export const syndicationSubscriptions = sqliteTable(
  "syndication_subscriptions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    subscriberId: text("subscriber_id")
      .notNull()
      .references(() => syndicationSubscribers.id, { onDelete: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => ({
    uniqueSubEvent: uniqueIndex("uq_syndication_sub_event").on(t.subscriberId, t.eventId),
    eventIdx: index("idx_syndication_subscriptions_event").on(t.eventId),
  })
);

export type SyndicationOutboxRow = typeof syndicationOutbox.$inferSelect;
export type SyndicationSubscriber = typeof syndicationSubscribers.$inferSelect;
export type SyndicationSubscription = typeof syndicationSubscriptions.$inferSelect;

// ─── SYN1 — Drizzle statement builders (shared by all 5 write-paths) ─────────
// These embed into a `db.batch([...])` alongside the entity UPDATE so the
// outbox row + version bump commit atomically with the correction. The *pure*
// gate + snapshot policy lives in `@takemetothefair/utils` (syndication-outbox).

/**
 * SQL expression computing the next monotonic `change_version` for one entity's
 * outbox stream: `MAX(change_version) + 1` scoped to (entity_type, entity_id),
 * defaulting to 1 for the first row. Safe inside a `db.batch()` — D1 runs batch
 * statements sequentially in one implicit transaction.
 */
export function syndicationOutboxChangeVersionExpr(entityType: string, entityId: string) {
  return sql<number>`(SELECT COALESCE(MAX(${syndicationOutbox.changeVersion}), 0) + 1 FROM ${syndicationOutbox} WHERE ${syndicationOutbox.entityType} = ${entityType} AND ${syndicationOutbox.entityId} = ${entityId})`;
}

/**
 * Build the `values()` payload for a `syndication_outbox` INSERT. `id` and
 * `createdAt` use the column `$defaultFn`s; `processedAt` defaults to NULL.
 * `snapshot`/`changedFields` are JSON-stringified here so call sites pass plain
 * objects/arrays.
 */
export function buildSyndicationOutboxValues(input: {
  entityType: "venue" | "event" | "event_day";
  entityId: string;
  changedFields: readonly string[];
  snapshot: unknown;
}) {
  return {
    entityType: input.entityType,
    entityId: input.entityId,
    changeVersion: syndicationOutboxChangeVersionExpr(input.entityType, input.entityId),
    changedFields: JSON.stringify(input.changedFields),
    snapshot: JSON.stringify(input.snapshot),
  };
}

/**
 * SQL expression for `.set({ syndicationVersion: eventSyndicationVersionBumpExpr() })`
 * — increments the per-event delivery counter in place.
 */
export function eventSyndicationVersionBumpExpr() {
  return sql`${events.syndicationVersion} + 1`;
}

/**
 * OPE-225 — photo-coverage rails. One row per (entity_type, entity_id), the
 * single source of truth for image coverage, demand tier and URL health.
 *
 * There is exactly ONE writer (`refreshImageCoverageState`). The alternative —
 * an `image_set_at` column on each of the five entity tables — would need
 * stamping at ~108 image-write sites across both Workers, and a rail that is
 * only wired at some of them under-reports silently forever.
 *
 * `image_set_at` therefore means "first OBSERVED with an image", granular to
 * the scan cadence, and is NULL for rows that already had an image when the
 * rail was installed (`baseline_had_image = 1`). See src/lib/photo-coverage/
 * model.ts for the three reconciliation rules.
 */
export const imageCoverageState = sqliteTable(
  "image_coverage_state",
  {
    entityType: text("entity_type", {
      enum: ["EVENT", "VENDOR", "VENUE", "PROMOTER", "PERFORMER"],
    }).notNull(),
    entityId: text("entity_id").notNull(),
    /** Denormalised for the queue payload so consumers need no second query. */
    slug: text("slug").notNull(),
    hasImage: integer("has_image", { mode: "boolean" }).notNull().default(false),
    imageUrl: text("image_url"),
    urlHealth: text("url_health", {
      enum: ["MISSING", "OWNED", "HOTLINKED", "UNREACHABLE"],
    })
      .notNull()
      .default("MISSING"),
    /** First observation WITH an image, having previously had none. NULL = baseline. */
    imageSetAt: integer("image_set_at", { mode: "timestamp" }),
    baselineHadImage: integer("baseline_had_image", { mode: "boolean" }).notNull().default(false),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" }).notNull(),
    /** Rolling 28-day GSC impressions for this entity's canonical URL. */
    demandImpressions: integer("demand_impressions").notNull().default(0),
    demandTier: text("demand_tier", { enum: ["T1", "T2", "T3", "T4"] })
      .notNull()
      .default("T4"),
    checkedAt: integer("checked_at", { mode: "timestamp" }).notNull(),
    /**
     * OPE-225 PR2 — when the ROT SWEEP last fetched this URL. Distinct from
     * `checked_at` (stamped for every row by the daily coverage scan), because
     * the budget-bound sweep round-robins over least-recently-FETCHED URLs and
     * needs its own clock to do that.
     */
    urlCheckedAt: integer("url_checked_at", { mode: "timestamp" }),
    /** HTTP status from that fetch. NULL = no HTTP response (DNS/TLS/timeout). */
    urlStatusCode: integer("url_status_code"),
  },
  (t) => [
    primaryKey({ columns: [t.entityType, t.entityId] }),
    // Sweep selection: imaged rows, least-recently-fetched (NULL) first.
    index("idx_image_coverage_url_check").on(t.hasImage, t.urlCheckedAt),
    // The demand-ranked backlog query: imageless, highest demand first.
    index("idx_image_coverage_queue").on(t.hasImage, t.demandImpressions),
    // Coverage-by-tier rollups.
    index("idx_image_coverage_type_tier").on(t.entityType, t.demandTier),
    // URL-health sweep (finding hotlinks / rechecking rot).
    index("idx_image_coverage_health").on(t.urlHealth),
  ]
);

export type ImageCoverageStateRow = typeof imageCoverageState.$inferSelect;

/**
 * OPE-226 — daily photo-coverage snapshot: the history `image_coverage_state`
 * deliberately does not keep.
 *
 * `image_coverage_state` is a CURRENT-STATE table — one upserted row per
 * (entity_type, entity_id). That is right for "what needs a photo today", but
 * it means yesterday's coverage is gone the moment the scan runs, so §1's
 * "coverage trend by tier" and §4's "rot/hotlink counts, trended" cannot be
 * answered from it at all. This is the append-only sibling that can.
 *
 * Grain is (date, entity_type, demand_tier) — the same slice the scorecard
 * reports, so a trend read is one indexed scan with no re-aggregation.
 *
 * ## Why `scan_complete` is a column and not an afterthought
 *
 * The OPE-225 scan computes a `complete` flag but never persisted it, so a
 * reader of the coverage table could not tell a whole scan from a truncated
 * one. That is not hypothetical: the 2026-07-21 06:01Z run wrote events plus
 * part of vendors and stopped — venues, promoters and performers were absent
 * entirely, and `summarizeCoverage` renders an absent type as 0/0, which reads
 * on a dashboard as "measured, and empty". Storing the flag alongside the
 * numbers is what lets the scorecard say "not measured" instead of "0%".
 *
 * Rows from an incomplete scan ARE still written (with the flag false) rather
 * than dropped: a gap in the series is itself the signal, and silently skipping
 * the write would make a broken pipeline look like an unchanged metric.
 */
export const photoCoverageDaily = sqliteTable(
  "photo_coverage_daily",
  {
    /** YYYY-MM-DD (UTC) of the scan. Upsert target, so a re-run replaces. */
    date: text("date").notNull(),
    entityType: text("entity_type", {
      enum: ["EVENT", "VENDOR", "VENUE", "PROMOTER", "PERFORMER"],
    }).notNull(),
    demandTier: text("demand_tier", { enum: ["T1", "T2", "T3", "T4"] }).notNull(),
    total: integer("total").notNull().default(0),
    withImage: integer("with_image").notNull().default(0),
    hotlinked: integer("hotlinked").notNull().default(0),
    unreachable: integer("unreachable").notNull().default(0),
    /** Rows carrying a non-null `image_set_at` — the lift-eligible population. */
    addedSinceBaseline: integer("added_since_baseline").notNull().default(0),
    /** False when the scan behind these numbers did not cover every type. */
    scanComplete: integer("scan_complete", { mode: "boolean" }).notNull().default(false),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    primaryKey({ columns: [t.date, t.entityType, t.demandTier] }),
    // The trend read: "series for entity type X, newest first".
    index("idx_photo_coverage_daily_type_date").on(t.entityType, t.date),
    index("idx_photo_coverage_daily_date").on(t.date),
  ]
);

export type PhotoCoverageDailyRow = typeof photoCoverageDaily.$inferSelect;

/**
 * OPE-348 — agent-liveness heartbeats, written ONLY by agent sessions.
 *
 * The quota outage of 2026-08-05→09 killed every scheduled agent session for
 * four days with no alert, because all our dead-man detection ran on the same
 * Anthropic account. The fix is a Cloudflare-cron watchdog, and a watchdog
 * needs a signal that goes stale exactly when the agent layer dies.
 *
 * `admin_actions` is NOT that signal: it kept receiving rows all through the
 * outage, and every one was written by a Cloudflare cron.
 *
 * `kind` separates the two writers. Agents write kind='agent'; the watchdog
 * stamps kind='watchdog' so its own execution is provable. The freshness query
 * MUST filter to kind='agent' — including the watchdog's stamps would make the
 * table look alive whenever the watchdog runs, which is precisely the failure
 * this table exists to prevent.
 */
export const agentHeartbeats = sqliteTable(
  "agent_heartbeats",
  {
    id: text("id").primaryKey(),
    /** e.g. "developer-claude-code", or "watchdog:agent-silence". */
    agentCode: text("agent_code").notNull().unique(),
    /** 'agent' | 'watchdog' */
    kind: text("kind").notNull().default("agent"),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp" }).notNull(),
    note: text("note"),
  },
  (table) => ({
    kindSeenIdx: index("idx_agent_heartbeats_kind_seen").on(table.kind, table.lastSeenAt),
  })
);

/**
 * OPE-345 — property-level GSC totals, one row per (site, day).
 *
 * The summable counterpart to `gscSearchMetrics`. Filled from a request
 * dimensioned by DATE only: grouping by date does not trigger the
 * query-anonymization loss that makes the dimensioned table undercount by ~65%.
 */
export const gscDailyTotals = sqliteTable(
  "gsc_daily_totals",
  {
    siteUrl: text("site_url").notNull().default("https://meetmeatthefair.com/"),
    date: text("date").notNull(),
    clicks: integer("clicks").notNull().default(0),
    impressions: integer("impressions").notNull().default(0),
    ctr: real("ctr").notNull().default(0),
    position: real("position").notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.siteUrl, t.date] }),
    index("idx_gsc_daily_totals_date").on(t.date),
  ]
);

/**
 * OPE-344 — Google's monthly "Search performance" email, parsed and stored as
 * an EXTERNAL oracle for our own GSC ingest.
 *
 * Every internal figure derives from one API, so an ingest error is invisible
 * from inside — nothing independent disagrees with it. A 65% undercount ran for
 * months until a human hand-compared July's email.
 *
 * `raw_*` keep Google's own tokens because it rounds ("9.37K" is not exactly
 * 9,370); that's what distinguishes a parse bug from Google's rounding later.
 */
export const gscMonthlyOracle = sqliteTable("gsc_monthly_oracle", {
  /** YYYY-MM of the reported month. */
  month: text("month").primaryKey(),
  clicks: integer("clicks").notNull(),
  impressions: integer("impressions").notNull(),
  pagesWithFirstImpressions: integer("pages_with_first_impressions"),
  rawClicks: text("raw_clicks"),
  rawImpressions: text("raw_impressions"),
  rawPages: text("raw_pages"),
  emailDate: text("email_date").notNull(),
  /** Our property-level total for the same month, recorded at ingest. */
  apiClicks: integer("api_clicks"),
  /** SUM of the dimensioned store — expected to diverge (OPE-345), kept as data. */
  dimensionedClicks: integer("dimensioned_clicks"),
  apiDivergence: real("api_divergence"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

/**
 * OPE-191 — which audience list(s) a subscriber belongs to.
 *
 * A junction rather than a column on `newsletterSubscribers`, because that
 * table's `email` is UNIQUE: a column could never represent one address on both
 * the attendee and vendor digests, which is the whole point.
 *
 * The global `newsletterSubscribers.unsubscribed` flag still overrides
 * everything — a one-click unsubscribe means "stop all mail", and no list row
 * can resurrect someone. `unsubscribedAt` here is the narrower "leave this
 * list only".
 */
/**
 * OPE-517 — the other names an event is known by.
 *
 * An event row has one `name`. When the organizer, an aggregator and we each
 * call a fair something different, only one of those strings can exist, and the
 * rest become unsearchable. Measured on the Island Arts Association's twelve
 * fairs: dates, venues and hours matched our rows exactly, and all twelve names
 * differed.
 *
 * ⚠️ NOT a dedup table. `vendors.aliasOf` and `merge_events` mean "this row IS
 * that row". This means "this row has another name" — one surviving event, no
 * second row involved. Do not add `alias` to any name here; the word invites
 * exactly the wrong implementation.
 *
 * Each variant carries its own `sourceUrl`, which is why this is a table and
 * not a JSON column: "where did this name come from" has to be answerable per
 * entry, and that is the companion to the `name` citation in
 * `event_data_citations`.
 */
/**
 * OPE-1180 — "series S was held at venue V from A to B". A cited fact, entered
 * directly; deliberately independent of `events.series_id` (OPE-472: occurrence
 * history would be near-empty). `to_edtf` NULL = still held there.
 *
 * `series_id` OR `series_name`: a historical series with no MMATF events (the
 * 1869 Washington County fair) is recorded by NAME rather than by creating an
 * `event_series` row, because a zero-occurrence series row would render an
 * empty, indexable /events/<series> hub.
 */
export const seriesVenuePeriods = sqliteTable(
  "series_venue_periods",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    seriesId: text("series_id").references(() => eventSeries.id, { onDelete: "set null" }),
    seriesName: text("series_name"),
    venueId: text("venue_id")
      .notNull()
      .references(() => venues.id, { onDelete: "cascade" }),
    fromEdtf: text("from_edtf"),
    toEdtf: text("to_edtf"),
    fromEarliest: integer("from_earliest", { mode: "timestamp" }),
    toLatest: integer("to_latest", { mode: "timestamp" }),
    certainty: text("certainty", { enum: ["certain", "less-certain", "uncertain"] })
      .notNull()
      .default("certain"),
    notes: text("notes"),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_series_venue_periods_venue").on(t.venueId),
    index("idx_series_venue_periods_series").on(t.seriesId),
  ]
);

/** OPE-1180 — a venue's other names, time-scoped. Mirrors event_name_variants. */
export const venueNameVariants = sqliteTable(
  "venue_name_variants",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    venueId: text("venue_id")
      .notNull()
      .references(() => venues.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** normalizeName(name) — the lookup key for dedup / auto-match / search. */
    normalizedName: text("normalized_name").notNull(),
    fromEdtf: text("from_edtf"),
    toEdtf: text("to_edtf"),
    certainty: text("certainty", { enum: ["certain", "less-certain", "uncertain"] })
      .notNull()
      .default("certain"),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("idx_venue_name_variants_unique").on(t.venueId, t.normalizedName),
    index("idx_venue_name_variants_normalized").on(t.normalizedName),
  ]
);

/**
 * OPE-1180 — one source per claim. Exactly one target: the venue itself (a
 * lifecycle field), a series↔venue period, or a name variant. Conflicting
 * citations may coexist; certainty says how far each one goes.
 */
export const venueClaimCitations = sqliteTable(
  "venue_claim_citations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    venueId: text("venue_id").references(() => venues.id, { onDelete: "cascade" }),
    seriesVenuePeriodId: text("series_venue_period_id").references(() => seriesVenuePeriods.id, {
      onDelete: "cascade",
    }),
    venueNameVariantId: text("venue_name_variant_id").references(() => venueNameVariants.id, {
      onDelete: "cascade",
    }),
    /** For a venue target: use_started / use_ended / current_state / … */
    field: text("field"),
    sourceUrl: text("source_url").notNull(),
    sourceType: text("source_type").notNull(),
    certainty: text("certainty", { enum: ["certain", "less-certain", "uncertain"] })
      .notNull()
      .default("certain"),
    notes: text("notes"),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_venue_claim_citations_venue").on(t.venueId),
    index("idx_venue_claim_citations_period").on(t.seriesVenuePeriodId),
    index("idx_venue_claim_citations_variant").on(t.venueNameVariantId),
  ]
);

export const eventNameVariants = sqliteTable(
  "event_name_variants",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    /** The other name, verbatim as the source writes it. */
    variant: text("variant").notNull(),
    /** Who calls it this — provenance, not precedence. */
    variantType: text("variant_type", {
      enum: ["organizer_official", "aggregator", "historical", "common_usage"],
    })
      .notNull()
      .default("common_usage"),
    sourceUrl: text("source_url"),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    uniqueIndex("idx_event_name_variants_unique").on(t.eventId, t.variant),
    index("idx_event_name_variants_variant").on(t.variant),
  ]
);

export const EVENT_NAME_VARIANT_TYPES = [
  "organizer_official",
  "aggregator",
  "historical",
  "common_usage",
] as const;
export type EventNameVariantType = (typeof EVENT_NAME_VARIANT_TYPES)[number];

export const newsletterListSubscriptions = sqliteTable(
  "newsletter_list_subscriptions",
  {
    id: text("id").primaryKey(),
    subscriberId: text("subscriber_id")
      .notNull()
      .references(() => newsletterSubscribers.id, { onDelete: "cascade" }), // OPE-1121 (0318)
    /** 'weekend' (attendee digest) | 'vendor' (New This Week). */
    list: text("list").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    unsubscribedAt: integer("unsubscribed_at", { mode: "timestamp" }),
  },
  (t) => [
    uniqueIndex("idx_newsletter_list_subs_unique").on(t.subscriberId, t.list),
    index("idx_newsletter_list_subs_list").on(t.list),
  ]
);

/** The audience lists that exist. Adding one is a value here plus a sender. */
export const NEWSLETTER_LISTS = ["weekend", "vendor"] as const;
export type NewsletterList = (typeof NEWSLETTER_LISTS)[number];

// ─── OPE-414 — market-player register ────────────────────────────────────────
//
// A small, queryable register of external sites that list the same events we
// do, so landscape intel stops living as prose in session notes and becomes
// something you can trend.
//
// ⚠️ The table is `market_players`, NOT `competitors`, and that is a
// correctness decision rather than a naming preference. visitmaine.com,
// downtownbangor.com and maine.gov list our events too — but they are
// government/nonprofit/civic bodies, which makes them potential CITATION
// SOURCES AND PARTNERS, not businesses competing for our vendors and revenue.
// A table called `competitors` would have quietly asserted the opposite about
// every row in it, and the first person to read it would have inherited that
// mistake. Hence two orthogonal axes on every row:
//
//   orgClass     — what the organization IS   (for_profit / nonprofit / …)
//   relationship — what they are TO US        (competitor / partner / …)
//
// They are deliberately not collapsed into one field: a for-profit site can be
// an aggregator we happily syndicate to, and a nonprofit can still compete for
// the same search results.

/** What the organization is. */
export const MARKET_PLAYER_ORG_CLASSES = [
  "for_profit",
  "nonprofit",
  "government",
  "individual",
  "unknown",
] as const;
export type MarketPlayerOrgClass = (typeof MARKET_PLAYER_ORG_CLASSES)[number];

/** What they are to us. Our posture, not their nature. */
export const MARKET_PLAYER_RELATIONSHIPS = [
  "competitor",
  "aggregator",
  "partner",
  "citation_source",
  "neutral",
] as const;
export type MarketPlayerRelationship = (typeof MARKET_PLAYER_RELATIONSHIPS)[number];

/** OPE-414 rework — the SET of roles a player holds. Superset of the
 *  relationship values plus `supplier`: one domain can be a SERP rival AND one
 *  of our own promoters (newenglandcraftfairs.com), and a scalar cannot say so. */
export const MARKET_PLAYER_ROLES = [
  "competitor",
  "supplier",
  "aggregator",
  "partner",
  "citation_source",
  "neutral",
] as const;
export type MarketPlayerRole = (typeof MARKET_PLAYER_ROLES)[number];

/** OPE-414 rework — how far we trust the site as a SOURCE, independent of its
 *  role. NULL = never assessed (not the same as 'unknown'). */
export const MARKET_PLAYER_RELIABILITY = ["reliable", "stale", "unreliable", "unknown"] as const;
export type MarketPlayerReliability = (typeof MARKET_PLAYER_RELIABILITY)[number];

export const MARKET_PLAYER_THREAT_LEVELS = ["none", "low", "medium", "high"] as const;
export const MARKET_PLAYER_THREAT_TRENDS = ["rising", "steady", "falling", "unknown"] as const;
export const MARKET_PLAYER_STATUSES = ["active", "dormant", "dead", "unknown"] as const;

export const marketPlayers = sqliteTable(
  "market_players",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /** Registrable domain, lowercased, no scheme or www. The upsert key — one
     *  row per site, so re-running a seed or a monthly sweep is idempotent. */
    domain: text("domain").notNull(),
    name: text("name"),
    relationship: text("relationship", { enum: MARKET_PLAYER_RELATIONSHIPS })
      .notNull()
      .default("neutral"),
    orgClass: text("org_class", { enum: MARKET_PLAYER_ORG_CLASSES }).notNull().default("unknown"),
    /** Free text: 'directory', 'ticketing', 'blog', 'tourism board', … */
    type: text("type"),
    /** Free text: 'ME', 'New England', 'national'. */
    geoScope: text("geo_scope"),
    owner: text("owner"),
    /** Domain registration date, when known — an old domain with thin content
     *  reads very differently from a new one. */
    registeredAt: integer("registered_at", { mode: "timestamp" }),
    businessModel: text("business_model"),
    pricing: text("pricing"),
    techStack: text("tech_stack"),
    /** Nullable on purpose: NULL = "not checked", 0 = "checked, absent". The
     *  distinction is the whole point of a register that gets re-swept. */
    hasSchema: integer("has_schema", { mode: "boolean" }),
    hasLlmsTxt: integer("has_llms_txt", { mode: "boolean" }),
    threatLevel: text("threat_level", { enum: MARKET_PLAYER_THREAT_LEVELS }),
    threatTrend: text("threat_trend", { enum: MARKET_PLAYER_THREAT_TRENDS }),
    status: text("status", { enum: MARKET_PLAYER_STATUSES }).notNull().default("unknown"),
    notes: text("notes"),
    lastCheckedAt: integer("last_checked_at", { mode: "timestamp" }),
    /** OPE-414 rework (drizzle/0457): JSON array of MARKET_PLAYER_ROLES — a set,
     *  so a rival can also be a supplier. `relationship` stays the primary posture. */
    roles: text("roles"),
    /** Set when `supplier` is one of the roles: which of OUR promoters this is. */
    promoterId: text("promoter_id").references(() => promoters.id, { onDelete: "set null" }),
    reliability: text("reliability", { enum: MARKET_PLAYER_RELIABILITY }),
    /** Last date the site's own content was observed current. */
    sourceLastSyncedAt: integer("source_last_synced_at", { mode: "timestamp" }),
    /** When we last assessed `reliability`. */
    reliabilityCheckedAt: integer("reliability_checked_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$onUpdateFn(() => new Date()),
  },
  (t) => [
    uniqueIndex("idx_market_players_domain").on(t.domain),
    index("idx_market_players_promoter").on(t.promoterId),
    index("idx_market_players_reliability").on(t.reliability),
    index("idx_market_players_relationship").on(t.relationship),
    index("idx_market_players_org_class").on(t.orgClass),
    index("idx_market_players_threat").on(t.threatLevel),
  ]
);

/**
 * Append-only metric observations. One row per look, never updated — the trend
 * IS the data, and overwriting a previous count in place would destroy the only
 * thing this table exists to show.
 */
export const marketPlayerSnapshots = sqliteTable(
  "market_player_snapshots",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    playerId: text("player_id")
      .notNull()
      .references(() => marketPlayers.id, { onDelete: "cascade" }), // OPE-1121 (0319)
    /** Total events listed on the site, when countable. */
    eventCount: integer("event_count"),
    /** Of those, how many are in New England — the overlap that matters to us. */
    neEventCount: integer("ne_event_count"),
    /** Whatever visibility proxy the observer used; unit lives in `notes`,
     *  because a number whose unit is implied becomes uncomparable within a
     *  month of the person who took it moving on. */
    searchVisibility: real("search_visibility"),
    notes: text("notes"),
    /** Where the observation came from, so a surprising number is auditable. */
    sourceUrl: text("source_url"),
    snapshotAt: integer("snapshot_at", { mode: "timestamp" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_market_player_snapshots_player").on(t.playerId, t.snapshotAt),
    index("idx_market_player_snapshots_at").on(t.snapshotAt),
  ]
);

/**
 * SERP positions, normalized one row per (query, market, observation) rather
 * than a JSON blob per player — so "who ranks for 'craft fairs in Bangor'
 * across everyone, over time" is a plain query instead of a fan-out through
 * JSON.
 */
export const marketPlayerSerpRanks = sqliteTable(
  "market_player_serp_ranks",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    playerId: text("player_id")
      .notNull()
      .references(() => marketPlayers.id, { onDelete: "cascade" }), // OPE-1121 (0320)
    /** The search query exactly as issued. */
    query: text("query").notNull(),
    /** Geographic market the query was issued for, e.g. 'Bangor, ME'. NULL =
     *  national/ungeotargeted. */
    market: text("market"),
    /** 1-based SERP position. NULL = looked and did not find it in range,
     *  which is a real and different observation from "not checked". */
    position: integer("position"),
    rankingUrl: text("ranking_url"),
    checkedAt: integer("checked_at", { mode: "timestamp" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [
    index("idx_market_player_serp_player").on(t.playerId, t.checkedAt),
    index("idx_market_player_serp_query").on(t.query, t.checkedAt),
  ]
);

/**
 * OPE-413 — operator-tunable thresholds, readable and writable without a deploy.
 *
 * The alternative is a constant in code, and the failure mode of a constant is
 * specific: the moment the real-world number disagrees with it, the choice is
 * between shipping a deploy and living with an alert that is wrong. What
 * actually happens is the third option — the alert gets ignored.
 *
 * Deliberately generic key/value rather than a column per threshold
 * (`goodwill_config`'s single-row shape), because the next tunable should cost
 * an INSERT rather than a migration.
 *
 * `unit` is stored, not implied. A bare `48` in a config table is the kind of
 * number that gets read as days a year later by someone who was not here.
 */
export const tunableThresholds = sqliteTable("tunable_thresholds", {
  /** Stable identifier, e.g. 'pending_submission_sla_hours'. */
  key: text("key").primaryKey(),
  value: real("value").notNull(),
  /** 'hours' | 'days' | 'ratio' | 'count' — never omitted. */
  unit: text("unit").notNull(),
  /** What this governs and what changing it does, for whoever edits it next. */
  note: text("note"),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export type TunableThreshold = typeof tunableThresholds.$inferSelect;

// OPE-528 — the shared "is this a roster-research target" predicate.
export * from "./roster-research-queue";

/**
 * OPE-634 — a durable trace of a registration that did NOT happen.
 *
 * ## Why this table has to exist
 *
 * The cohort blocked by a registration outage is, by construction, exactly the
 * set of people with **no `users` row**. They cannot be found by querying the
 * thing they failed to create. When OPE-150 broke Turnstile on 2026-07-08, the
 * only reason we know one specific prospect existed is that she wrote to
 * `support@` about it — and 51 days later she still had no account, because
 * "the bug is fixed" and "the people it blocked are whole again" were treated
 * as the same event.
 *
 * The funnel telemetry cannot answer it either: every `register_view` /
 * `register_submitted` series in `analytics_events` begins 2026-08-16, five
 * weeks after that outage. For OPE-150 and OPE-173 the cohort is not
 * reconstructable at any price. This is what makes the NEXT one recoverable.
 *
 * ## Failures only, and that is deliberate
 *
 * A successful registration already leaves a `users` row, so the blocked cohort
 * is simply the attempts whose email STILL has no user. That makes the set
 * self-healing — someone who retries successfully drops out of it without any
 * reconciliation step — and it keeps this table to the minimum data that
 * answers the question.
 *
 * ## On the data
 *
 * `email` is an address a person deliberately typed in order to give it to us,
 * captured at the moment we refused it. It is admin-read-only and exists to let
 * an operator apologise to a real human. It is not a marketing list, and
 * OPE-634 STOP-gates any send against it.
 */
export const registrationAttempts = sqliteTable(
  "registration_attempts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /** Normalized (lower-cased) — matches `users.email` so the join is exact. */
    email: text("email").notNull(),
    attemptedAt: integer("attempted_at", { mode: "timestamp" }).notNull(),
    /**
     * Why the attempt did not produce an account. Categorical so a future
     * outage can be sliced by cause: `turnstile` is the OPE-150/OPE-173 shape.
     */
    outcome: text("outcome").notNull(),
    /** Free text — Turnstile error codes, a validation message. Never a secret. */
    detail: text("detail"),
    /** Set when an operator has closed this person out, either way. */
    recoveredAt: integer("recovered_at", { mode: "timestamp" }),
    /** What was decided — contacted, or consciously skipped. */
    recoveryNote: text("recovery_note"),
  },
  (table) => [
    index("idx_registration_attempts_at").on(table.attemptedAt),
    index("idx_registration_attempts_email").on(table.email),
  ]
);

export type RegistrationAttempt = typeof registrationAttempts.$inferSelect;

/** Categorical `outcome` values. */
export const REGISTRATION_ATTEMPT_OUTCOME = {
  /** The OPE-150 / OPE-173 shape: the human-verification wall refused them. */
  TURNSTILE: "turnstile",
  /** The payload failed schema validation before anything else ran. */
  VALIDATION: "validation",
  /** Rate limiter refused the attempt. */
  RATE_LIMITED: "rate_limited",
} as const;

export type RegistrationAttemptOutcome =
  (typeof REGISTRATION_ATTEMPT_OUTCOME)[keyof typeof REGISTRATION_ATTEMPT_OUTCOME];

// OPE-630 — the LIKE-cap-safe substring predicate, shared by the app AND the
// MCP Worker. Two deploy artifacts, one implementation.
export * from "./contains-ci";
export * from "./real-users";
export * from "./vendor-link-visibility";
// OPE-1028 — "is this event in state X?", shared so list pages and the MCP
// reader run the same SQL.
export * from "./event-state";
// OPE-1375 — "is this event upcoming / past?", shared so list pages and the MCP
// tools agree on the same day boundary.
export * from "./event-end-predicates";

// OPE-391 — shared with the MCP Worker; see the file header.
export * from "./data-health-kpis";

// OPE-384 stage 2 — shared with the MCP queue tool.
export * from "./promoter-outreach-queue";

// OPE-384 stage 6 — shared with the metrics tool.
export * from "./promoter-outreach-metrics";
export * from "./promoter-outreach-state";
export * from "./promoter-reply-link";
export * from "./contact-scorecard";
// OPE-1279 — the shared appliable-gap SQL (queue tool + coverage route).
export * from "./promoter-appliable-gap";
// OPE-1330 — promoter contacts: domain verification + the one write rule.
export * from "./promoter-contacts";
export * from "./org-domains";
// OPE-1742 — vendor program memberships (Maine Made first).
export * from "./vendor-program-memberships";
// OPE-1743 — production deploy records (DORA read path).
export * from "./production-deploys";
// OPE-1621 — change pings (main-app /api/v1/ping + MCP WebSub callback).
export * from "./feed-ping";
// OPE-1632 — feed-lane funnel metrics (MCP tool, /admin tile, digest line).
export * from "./feed-lane-metrics";
export * from "./feed-fault-families";
export * from "./gallery-photos";
// OPE-759 — the hours-review rule, shared because event_days has five writers.
export * from "./hours-review-flag";
export * from "./review-flags";

// OPE-236 §4 — the canonical claim row, shared by the app AND the MCP Worker.
export * from "./entity-claim-record";

// OPE-1058 — the reversal record for the one-time category rewrite. Written in
// the same statement as each UPDATE, so a partial run records exactly what it
// changed; read back to verify the end state, and the only route back.
export const eventCategoryMigrationLog = sqliteTable(
  "event_category_migration_log",
  {
    id: text("id").primaryKey(),
    eventId: text("event_id").notNull(),
    categoriesBefore: text("categories_before").notNull(),
    categoriesAfter: text("categories_after").notNull(),
    tagsBefore: text("tags_before"),
    tagsAfter: text("tags_after"),
    migratedAt: integer("migrated_at", { mode: "timestamp" }).notNull(),
  },
  (t) => [index("idx_event_category_migration_log_event").on(t.eventId)]
);

// OPE-516 — the citation supersede rule; every writer must use it.
export * from "./citation-supersede-scope";
export * from "./promoter-merge-children";
export * from "./venue-merge-children";
export * from "./inbound-duplicate-repoint";
// OPE-1373 — shared collision-safe rename + slug-history write.
export * from "./slug-rename";
// OPE-1396 (DUP7/DUP8) — `recordWorkflowOutcome` and `isEmailSuppressed` are
// deliberately NOT re-exported here. This barrel is client-reachable (OPE-640
// browser-floor guard), and they are server-only writers/readers. Import them
// from the subpaths "@takemetothefair/db-schema/intent-feedback" and
// "@takemetothefair/db-schema/email-suppression" (package.json `exports`).
// OPE-1719 — the email-jobs body spill helpers are imported by SUBPATH only
// (`@takemetothefair/db-schema/email-job-body`), never re-exported here: this
// index reaches "use client" modules, and the helper uses crypto.randomUUID(),
// which is above the browser support floor (scripts/check-browser-api-floor.ts).

/**
 * OPE-1625 piece 4 (drizzle/0460) — one row per test submission, so the three
 * internal measures John approved on 2026-12-22 can be read from stored rows:
 * tests per channel, tests followed by a real submission within 7 days, and
 * the most common problems.
 *
 * No personal data: no IP, no email address, no form contents. The follow-up
 * match keys are the promoter (API keys only), the source domain (a calendar
 * or linked page) and normalized event names.
 */
export const testSubmissionRuns = sqliteTable(
  "test_submission_runs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /** preview_form · check_calendar · api_dry_run · email · prefill (flyer/link box) */
    channel: text("channel", {
      enum: ["preview_form", "check_calendar", "api_dry_run", "email", "prefill"],
    }).notNull(),
    items: integer("items").notNull(),
    outcomeNew: integer("outcome_new").notNull(),
    outcomeMatch: integer("outcome_match").notNull(),
    outcomeSkip: integer("outcome_skip").notNull(),
    /** JSON object: problem code → count across the run's items. */
    problemCodes: text("problem_codes").notNull(),
    promoterId: text("promoter_id"),
    sourceDomain: text("source_domain"),
    /** JSON array of normalized event names (at most 20), for the 7-day follow-up. */
    nameKeys: text("name_keys").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index("idx_test_submission_runs_created").on(t.createdAt)]
);
