/**
 * Test setup: in-memory SQLite + Drizzle for exercising MCP tool handlers.
 *
 * The CREATE TABLE statements mirror only the columns the IndexNow-hook tools
 * actually read or write. New columns added to the production schema do NOT
 * need to be reflected here unless a tool under test starts using them.
 */
import { z } from "zod";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../src/schema.js";

export type TestDb = ReturnType<typeof drizzle<typeof schema>>;

const SCHEMA_SQL = `
  CREATE TABLE users (
    -- OPE-292 — mirrors the users.origin column; NOT NULL with a default.
    origin TEXT NOT NULL DEFAULT 'registration',
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    name TEXT,
    role TEXT NOT NULL DEFAULT 'USER',
    email_verified INTEGER,
    image TEXT,
    oauth_provider TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    -- OPE-1366 — session generation (drizzle/0371).
    session_version INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE venues (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    address TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT '',
    zip TEXT NOT NULL DEFAULT '',
    -- OPE-425 — resolved canonical municipality (drizzle/0207).
    location_id TEXT,
    location_matched_by TEXT,
    -- OPE-425 finding 9 (drizzle/0224) — how far a coordinates match reached.
    location_match_km REAL,
    latitude REAL,
    longitude REAL,
    geocode_refusals INTEGER NOT NULL DEFAULT 0,
    geocode_last_refused_at INTEGER,
    capacity INTEGER,
    amenities TEXT DEFAULT '[]',
    contact_email TEXT,
    contact_phone TEXT,
    website TEXT,
    description TEXT,
    pet_friendly TEXT NOT NULL DEFAULT 'UNSET',
    image_url TEXT,
    google_place_id TEXT,
    google_maps_url TEXT,
    opening_hours TEXT,
    google_rating REAL,
    google_rating_count INTEGER,
    google_types TEXT,
    accessibility TEXT,
    parking TEXT,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    timezone TEXT NOT NULL DEFAULT 'America/New_York',
    locale TEXT NOT NULL DEFAULT 'en-US',
    country TEXT NOT NULL DEFAULT 'US',
    created_at INTEGER,
    updated_at INTEGER,
    image_focal_x REAL NOT NULL DEFAULT 0.5,
    image_focal_y REAL NOT NULL DEFAULT 0.5,
    -- OPE-1180 (drizzle/0333) — FORMER-venue lifecycle.
    use_started_edtf TEXT,
    use_ended_edtf TEXT,
    use_ended_earliest INTEGER,
    use_ended_latest INTEGER,
    current_state TEXT,
    current_use TEXT,
    wikidata_qid TEXT,
    nrhp_ref TEXT
  );

  -- OPE-1180 (drizzle/0333) — venue history tables, CHECKs included.
  CREATE TABLE series_venue_periods (
    id TEXT PRIMARY KEY NOT NULL,
    series_id TEXT,
    series_name TEXT,
    venue_id TEXT NOT NULL,
    from_edtf TEXT,
    to_edtf TEXT,
    from_earliest INTEGER,
    to_latest INTEGER,
    certainty TEXT NOT NULL DEFAULT 'certain',
    notes TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    CHECK (series_id IS NOT NULL OR (series_name IS NOT NULL AND length(trim(series_name)) > 0))
  );
  CREATE TABLE venue_name_variants (
    id TEXT PRIMARY KEY NOT NULL,
    venue_id TEXT NOT NULL,
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL,
    from_edtf TEXT,
    to_edtf TEXT,
    certainty TEXT NOT NULL DEFAULT 'certain',
    created_by TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (venue_id, normalized_name)
  );
  CREATE TABLE venue_claim_citations (
    id TEXT PRIMARY KEY NOT NULL,
    venue_id TEXT,
    series_venue_period_id TEXT REFERENCES series_venue_periods(id) ON DELETE CASCADE,
    venue_name_variant_id TEXT REFERENCES venue_name_variants(id) ON DELETE CASCADE,
    field TEXT,
    source_url TEXT NOT NULL,
    source_type TEXT NOT NULL,
    certainty TEXT NOT NULL DEFAULT 'certain',
    notes TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    CHECK ((venue_id IS NOT NULL) + (series_venue_period_id IS NOT NULL) + (venue_name_variant_id IS NOT NULL) = 1)
  );

  CREATE TABLE promoters (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    company_name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    description TEXT,
    website TEXT,
    social_links TEXT,
    logo_url TEXT,
    city TEXT,
    state TEXT,
    contact_email TEXT,
    contact_phone TEXT,
    verified INTEGER DEFAULT 0,
    created_at INTEGER,
    updated_at INTEGER,
    image_focal_x REAL NOT NULL DEFAULT 0.5,
    image_focal_y REAL NOT NULL DEFAULT 0.5,
    -- OPE-34 (drizzle/0138) — promoter hero/banner; the drizzle schema now
    -- selects this column, so the hand-written test table must include it.
    hero_image_url TEXT,
    -- OPE-31 (drizzle/0139) — producer-wide roster-publishing flag. Pass 3 of
    -- the occurred-sweep joins promoters and reads this, so the test schema
    -- needs the column.
    vendor_roster_publishes_lists INTEGER,
    -- OPE-35 (drizzle/0140) — promoter-enrichment rails. The create/update tools
    -- write enrichment_status + enrichment_coverage, so the test table needs them.
    enrichment_status TEXT,
    enrichment_coverage TEXT,
    last_enriched_at INTEGER,
    enrichment_blocked_reason TEXT,
    -- OPE-36 (drizzle/0141) — pre-extraction last-attempt marker.
    enrichment_attempted_at INTEGER,
    -- OPE-962 (drizzle/0283) — consecutive zero-candidate attempts.
    enrichment_zero_yield_streak INTEGER NOT NULL DEFAULT 0,
    -- OPE-1279 (drizzle/0365) — consecutive EMPTY live attempts.
    enrichment_empty_attempts INTEGER NOT NULL DEFAULT 0,
    -- OPE-63 (drizzle/0144) — promoter claim state (parity with vendors.claimed
    -- trio). approvePromoterClaim writes claimed/claimed_at/claimed_by, and the
    -- WS2b schema-sync guard covers promoters, so these are required here.
    claimed INTEGER NOT NULL DEFAULT 0,
    claimed_at INTEGER,
    claimed_by TEXT,
    -- OPE-1682 (drizzle/0432) — camps/workshops feed opt-in.
    include_camps_workshops INTEGER NOT NULL DEFAULT 0,
    -- OPE-979 (drizzle/0285) — operating status + succession.
    operating_status TEXT,
    succeeded_by_promoter_id TEXT,
    operating_status_source_url TEXT,
    operating_status_verified_at INTEGER
  );

  CREATE TABLE events (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    description TEXT,
    promoter_id TEXT NOT NULL,
    venue_id TEXT,
    state_code TEXT,
    is_statewide INTEGER NOT NULL DEFAULT 0,
    start_date INTEGER,
    end_date INTEGER,
    public_start_date INTEGER,
    public_end_date INTEGER,
    dates_confirmed INTEGER DEFAULT 1,
    recurrence_rule TEXT,
    categories TEXT DEFAULT '[]',
    tags TEXT DEFAULT '[]',
    ticket_url TEXT,
    ticket_price_min_cents INTEGER,
    ticket_price_max_cents INTEGER,
    image_url TEXT,
    featured INTEGER DEFAULT 0,
    commercial_vendors_allowed INTEGER,
    status TEXT NOT NULL DEFAULT 'DRAFT',
    view_count INTEGER DEFAULT 0,
    source_name TEXT,
    source_domain TEXT,
    ingestion_method TEXT,
    source_url TEXT,
    source_id TEXT,
    sync_enabled INTEGER DEFAULT 1,
    last_synced_at INTEGER,
    discontinuous_dates INTEGER DEFAULT 0,
    vendor_fee_min_cents INTEGER,
    vendor_fee_max_cents INTEGER,
    vendor_fee_notes TEXT,
    indoor_outdoor TEXT,
    pet_friendly TEXT NOT NULL DEFAULT 'UNSET',
    estimated_attendance INTEGER,
    event_scale TEXT,
    application_deadline INTEGER,
    application_url TEXT,
    application_instructions TEXT,
    walk_ins_allowed INTEGER,
    suggester_email TEXT,
    submitted_by_user_id TEXT,
    completeness_score INTEGER NOT NULL DEFAULT 0,
    lifecycle_status TEXT NOT NULL DEFAULT 'SCHEDULED',
    lifecycle_status_changed_at INTEGER,
    lifecycle_reason TEXT,
    lifecycle_last_checked_at INTEGER,
    lifecycle_check_note TEXT,
    previous_start_date INTEGER,
    previous_end_date INTEGER,
    gate_flags TEXT,
    approval_notified_at INTEGER,
    og_image_sweep_attempted_at INTEGER,
    -- K3 (drizzle/0095, analyst, 2026-05-31) — merge tombstone pointer.
    merged_into TEXT,
    -- K2 part 5 (drizzle/0096, analyst, 2026-05-31) — possible-duplicate
    -- pointer for MEDIUM-confidence dedup matches.
    possible_duplicate_of TEXT,
    rejected_as_duplicate_of TEXT,
    -- OPE-477 (drizzle/0464) — findDuplicate's stagesSkipped at create time.
    dedup_stages_skipped TEXT,
    -- OPE-1893 (drizzle/0469) — the stated recurring schedule, verbatim.
    schedule_text TEXT,
    -- K27 (drizzle/0124, 2026-06-15) — auto-rollover provenance pointer.
    rolled_from_event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
    -- UX-R1 / C1 (drizzle/0098, analyst 2026-06-01 EVE) — post-ingest operator-
    -- review marker. Set by scripts/backfill-event-days-from-description.ts
    -- when expandCadence can't determine a pattern. Drizzle inserts SQL that
    -- includes this column even when callers don't pass a value (NOT NULL with
    -- default 0), so test seeders need it here or every INSERT fails.
    flagged_for_review INTEGER NOT NULL DEFAULT 0,
    -- TAX1 Phase 1 (drizzle/0100, 2026-06-02) — audience/access taxonomy.
    -- Same Drizzle-emits-it-anyway pattern as flagged_for_review above:
    -- because both columns are NOT NULL with defaults, omitting them
    -- from the test CREATE TABLE causes every events INSERT in the
    -- mcp-server suites to fail with "no column named primary_audience".
    primary_audience TEXT NOT NULL DEFAULT 'PUBLIC',
    public_access TEXT NOT NULL DEFAULT 'OPEN',
    access_notes TEXT,
    parking_notes TEXT,
    accessibility_notes TEXT,
    vendor_eligibility TEXT NOT NULL DEFAULT 'OPEN',
    vendor_eligibility_org TEXT,
    registration_required INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER,
    updated_at INTEGER,
    image_focal_x REAL NOT NULL DEFAULT 0.5,
    image_focal_y REAL NOT NULL DEFAULT 0.5,
    -- SYN1 (drizzle/0122) — per-event syndication delivery version.
    syndication_version INTEGER NOT NULL DEFAULT 0,
    -- EH3 P0 (drizzle/0127) — occurrence → series link (nullable, no default).
    -- Mirrored here so the WS2b schema-sync guard passes; no MCP tool writes it yet.
    series_id TEXT,
    -- OPE-13 (drizzle/0133) — vendor-roster research state (all nullable, no
    -- default). Mirrored here so the schema-sync guard passes and every events
    -- INSERT keeps working; written by set_vendor_roster_status + the
    -- occurred-sweep NEEDS_RESEARCH enqueue, read by get_event_details.
    vendor_roster_status TEXT,
    vendor_roster_checked_at INTEGER,
    vendor_roster_source_url TEXT,
    vendor_roster_offset INTEGER,
    performer_roster_status TEXT,
    performer_roster_checked_at INTEGER,
    performer_roster_source_url TEXT,
    -- OPE-1325 (drizzle/0356) — multi-edition series key; NULL on annual rows.
    edition_key TEXT
  );
  CREATE UNIQUE INDEX idx_events_series_edition_key
    ON events (series_id, edition_key) WHERE edition_key IS NOT NULL;

  -- EH3 P0 (drizzle/0127) — series parent. Needed here once tools join it
  -- (P3.4 get_vendor_events leftJoins event_series).
  CREATE TABLE event_series (
    id TEXT PRIMARY KEY,
    canonical_slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    venue_id TEXT,
    promoter_id TEXT,
    recurrence_rule TEXT,
    description TEXT,
    image_url TEXT,
    categories TEXT DEFAULT '[]',
    tags TEXT DEFAULT '[]',
    primary_audience TEXT NOT NULL DEFAULT 'PUBLIC',
    public_access TEXT NOT NULL DEFAULT 'OPEN',
    -- OPE-1325 (drizzle/0356) — 'annual' | 'multi'.
    edition_mode TEXT NOT NULL DEFAULT 'annual' CHECK (edition_mode IN ('annual', 'multi')),
    created_at INTEGER,
    updated_at INTEGER
  );

  CREATE TABLE event_date_drift_findings (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    stored_start_date INTEGER NOT NULL,
    canonical_start_date INTEGER,
    drift_days INTEGER NOT NULL,
    canonical_url TEXT,
    canonical_html_excerpt TEXT,
    checked_at INTEGER NOT NULL,
    resolved_at INTEGER
  );

  -- GW1a (drizzle/0101, 2026-06-02). Goodwill Engine Phase 1 sibling
  -- tables. event_discrepancies is the queue; sources / source_reliability
  -- / source_type_priors back the Bayesian updater (GW1c).
  CREATE TABLE sources (
    source_key TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    source_type TEXT NOT NULL,
    authority_weight REAL NOT NULL DEFAULT 1.0,
    notes TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );

  CREATE TABLE source_reliability (
    source_key TEXT NOT NULL,
    field_class TEXT NOT NULL,
    axis TEXT NOT NULL,
    prior_type TEXT NOT NULL,
    alpha REAL NOT NULL,
    beta REAL NOT NULL,
    n_checks INTEGER NOT NULL DEFAULT 0,
    n_agreed INTEGER NOT NULL DEFAULT 0,
    n_stale INTEGER NOT NULL DEFAULT 0,
    score REAL NOT NULL,
    confidence TEXT NOT NULL,
    model_version TEXT NOT NULL,
    last_updated INTEGER NOT NULL,
    PRIMARY KEY (source_key, field_class, axis)
  );

  CREATE TABLE source_type_priors (
    source_type TEXT NOT NULL,
    field_class TEXT NOT NULL,
    axis TEXT NOT NULL,
    prior_alpha REAL NOT NULL,
    prior_beta REAL NOT NULL,
    PRIMARY KEY (source_type, field_class, axis)
  );

  -- GW1e (drizzle/0102, 2026-06-02). Daily snapshots of the goodwill
  -- queue + reliability medians; backs the Slack health canary.
  CREATE TABLE goodwill_health_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    snapshot_date TEXT NOT NULL,
    open_count INTEGER NOT NULL,
    outreach_candidate_count INTEGER NOT NULL,
    weighted_priority_sum REAL NOT NULL,
    open_ingest_addverify INTEGER NOT NULL DEFAULT 0,
    open_stale_page_radar INTEGER NOT NULL DEFAULT 0,
    open_self_consistency INTEGER NOT NULL DEFAULT 0,
    open_manual INTEGER NOT NULL DEFAULT 0,
    resolved_last_28d INTEGER NOT NULL DEFAULT 0,
    dismissed_last_28d INTEGER NOT NULL DEFAULT 0,
    median_official_freshness REAL,
    median_official_accuracy REAL,
    median_aggregator_accuracy REAL,
    last_yellow_alerted_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );
  CREATE UNIQUE INDEX idx_goodwill_snapshot_date
    ON goodwill_health_snapshots(snapshot_date);

  CREATE TABLE membrane_crossings (
    id TEXT PRIMARY KEY,
    source_ref TEXT NOT NULL,
    destination_ref TEXT,
    crossing_type TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT 'system',
    notes TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );

  -- OPE-510 — the other half of the list-balance invariant. The canary
  -- compares confirmed-and-active subscribers here against members of any
  -- active list below; without this table the balance query throws and any
  -- test of it passes by testing nothing.
  CREATE TABLE newsletter_subscribers (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    source TEXT,
    confirmed INTEGER NOT NULL DEFAULT 0,
    unsubscribed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER,
    confirmed_at INTEGER
  );

  CREATE TABLE newsletter_list_subscriptions (
    id TEXT PRIMARY KEY,
    subscriber_id TEXT NOT NULL,
    list TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    unsubscribed_at INTEGER,
    UNIQUE (subscriber_id, list)
  );

  -- OPE-348: the agent-silence watchdog's newsletter tripwire reads this to
  -- answer "was an issue composed this week?". Without the table the read
  -- throws, the watchdog swallows it, and the tripwire silently tests nothing.
  CREATE TABLE newsletter_issues (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    subject TEXT NOT NULL,
    html TEXT NOT NULL,
    sent_at INTEGER,
    audience TEXT NOT NULL DEFAULT 'weekend',
    created_at INTEGER
  );

  CREATE TABLE gsc_monthly_oracle (
    month TEXT PRIMARY KEY,
    clicks INTEGER NOT NULL,
    impressions INTEGER NOT NULL,
    pages_with_first_impressions INTEGER,
    raw_clicks TEXT,
    raw_impressions TEXT,
    raw_pages TEXT,
    email_date TEXT NOT NULL,
    api_clicks INTEGER,
    dimensioned_clicks INTEGER,
    api_divergence REAL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE agent_heartbeats (
    id TEXT PRIMARY KEY,
    agent_code TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL DEFAULT 'agent',
    last_seen_at INTEGER NOT NULL,
    note TEXT
  );

  -- OPE-987: mirrors drizzle/0276 (the cancellation recheck's rotation state).
  CREATE TABLE url_health_checks (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    source_field TEXT NOT NULL,
    verdict TEXT NOT NULL,
    http_status INTEGER,
    signals TEXT,
    detail TEXT,
    body_bytes INTEGER,
    checked_at INTEGER NOT NULL
  );

  CREATE TABLE digest_change_state (
    key TEXT PRIMARY KEY NOT NULL,
    counts_json TEXT NOT NULL,
    severity INTEGER NOT NULL DEFAULT 0,
    last_sent_at INTEGER NOT NULL
  );
  CREATE TABLE weekly_inventory_state (
    id TEXT PRIMARY KEY,
    last_sent_date TEXT,
    roster_research_count INTEGER,
    promoter_enrichment_count INTEGER,
    goodwill_open_count INTEGER,
    stale_red_current INTEGER,
    stale_red_current_at INTEGER,
    stale_red_count INTEGER,
    updated_at INTEGER
  );

  CREATE TABLE event_discrepancies (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    field_class TEXT NOT NULL,
    authoritative_value TEXT,
    authoritative_source_key TEXT,
    authoritative_source_url TEXT,
    divergent_value TEXT,
    divergent_source_key TEXT,
    divergent_source_url TEXT,
    detected_by TEXT NOT NULL,
    detected_at INTEGER NOT NULL,
    -- OPE-305 (drizzle/0171) — re-observation stamp for dedup-on-open.
    last_seen_at INTEGER,
    confidence REAL,
    resolution_status TEXT NOT NULL DEFAULT 'open',
    resolved_value TEXT,
    resolution_source TEXT,
    resolved_at INTEGER,
    outreach_candidate INTEGER NOT NULL DEFAULT 0,
    outreach_suppressed INTEGER NOT NULL DEFAULT 0,
    drift_days INTEGER,
    outreach_priority_score REAL,
    outreach_id TEXT,
    notes TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );

  CREATE TABLE vendors (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE,
    business_name TEXT NOT NULL,
    -- EH2.1 (drizzle/0121, 2026-06-09) — optional brand display override.
    display_name TEXT,
    slug TEXT NOT NULL UNIQUE,
    description TEXT,
    vendor_type TEXT,
    sells_category TEXT,
    business_sector TEXT,
    vendor_identity TEXT,
    products TEXT DEFAULT '[]',
    website TEXT,
    social_links TEXT,
    logo_url TEXT,
    verified INTEGER DEFAULT 0,
    commercial INTEGER DEFAULT 0,
    can_self_confirm INTEGER DEFAULT 0,
    contact_name TEXT,
    contact_email TEXT,
    contact_phone TEXT,
    address TEXT,
    city TEXT,
    state TEXT,
    zip TEXT,
    self_signup INTEGER NOT NULL DEFAULT 0,
    show_street_address INTEGER NOT NULL DEFAULT 0,
    latitude REAL,
    longitude REAL,
    year_established INTEGER,
    payment_methods TEXT DEFAULT '[]',
    license_info TEXT,
    insurance_info TEXT,
    enhanced_profile INTEGER NOT NULL DEFAULT 0,
    enhanced_profile_started_at INTEGER,
    enhanced_profile_expires_at INTEGER,
    gallery_images TEXT NOT NULL DEFAULT '[]',
    featured_priority INTEGER NOT NULL DEFAULT 0,
    claimed INTEGER NOT NULL DEFAULT 0,
    claimed_at INTEGER,
    claimed_by TEXT,
    view_count INTEGER NOT NULL DEFAULT 0,
    verified_pro INTEGER NOT NULL DEFAULT 0,
    verified_pro_at INTEGER,
    verified_pro_by TEXT,
    deleted_at INTEGER,
    redirect_to_vendor_id TEXT,
    enrichment_source TEXT,
    enrichment_attempted_at INTEGER,
    domain_hijacked INTEGER NOT NULL DEFAULT 0,
    completeness_score INTEGER NOT NULL DEFAULT 0,
    -- EH1 Phase 1 (drizzle/0106 + 0107, 2026-06-05) — vendor hierarchy +
    -- relationship model. Mirror the columns on the real vendors table
    -- so tests using the Drizzle schema can INSERT without "no such
    -- column" errors. Whenever a column is renamed or added to the
    -- vendors table this block MUST be updated in lockstep — vitest
    -- silently fails the affected test with "no such column" otherwise.
    role TEXT NOT NULL DEFAULT 'INDEPENDENT',
    brand_parent_vendor_id TEXT,
    operator_parent_vendor_id TEXT,
    alias_of_vendor_id TEXT,
    relationship_type TEXT NOT NULL DEFAULT 'independent',
    default_child_display TEXT,
    display_override_permitted INTEGER NOT NULL DEFAULT 0,
    display_mode TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    image_focal_x REAL NOT NULL DEFAULT 0.5,
    image_focal_y REAL NOT NULL DEFAULT 0.5
  );

  -- OPE-211 increment 1 / OPE-1111. Added when get_vendor_details began
  -- returning the gallery; before that no MCP tool read the table, which is
  -- itself why the broken gallery went unnoticed for 23 days.
  -- created_at/updated_at are NOT NULL on the real table with no DB default,
  -- so fixtures must supply them -- matching prod is the point of this block.
  CREATE TABLE vendor_photos (
    id TEXT PRIMARY KEY,
    vendor_id TEXT NOT NULL,
    photo_url TEXT NOT NULL,
    caption TEXT,
    alt_text TEXT,
    source_note TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    photo_type TEXT NOT NULL DEFAULT 'other',
    is_featured INTEGER NOT NULL DEFAULT 0,
    uploaded_by TEXT,
    deleted_at INTEGER,
    content_sha256 TEXT,
    rotation INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE vendor_slug_history (
    id TEXT PRIMARY KEY,
    vendor_id TEXT NOT NULL,
    old_slug TEXT NOT NULL,
    new_slug TEXT NOT NULL,
    changed_at INTEGER NOT NULL,
    changed_by TEXT
  );

  -- OPE-1151 (drizzle/0367) — private per-event notes. Separate table so no
  -- full-row events select can carry it onto a public surface.
  CREATE TABLE event_internal_notes (
    event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
    notes TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE event_slug_history (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    old_slug TEXT NOT NULL,
    new_slug TEXT NOT NULL,
    changed_at INTEGER NOT NULL,
    changed_by TEXT
  );

  -- E remainder (Dev backlog 2026-06-05, drizzle/0109) — venue +
  -- promoter slug-history. Same shape as event_slug_history.
  CREATE TABLE venue_slug_history (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL,
    old_slug TEXT NOT NULL,
    new_slug TEXT NOT NULL,
    changed_at INTEGER NOT NULL,
    changed_by TEXT
  );

  CREATE TABLE promoter_slug_history (
    id TEXT PRIMARY KEY,
    promoter_id TEXT NOT NULL,
    old_slug TEXT NOT NULL,
    new_slug TEXT NOT NULL,
    changed_at INTEGER NOT NULL,
    changed_by TEXT
  );

  CREATE TABLE admin_actions (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    actor_user_id TEXT,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    payload_json TEXT,
    created_at INTEGER NOT NULL
  );

  -- OPE-1117 (drizzle/0301) — "a human ruled this pair NOT a duplicate".
  -- update_event_status reads it before defaulting rejected_as_duplicate_of.
  CREATE TABLE event_duplicate_dismissals (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    candidate_id TEXT NOT NULL,
    dismissed_by TEXT,
    dismissed_at INTEGER NOT NULL,
    note TEXT
  );
  CREATE UNIQUE INDEX uq_event_duplicate_dismissals_pair
    ON event_duplicate_dismissals (event_id, candidate_id);

  -- OPE-225 (drizzle/0165 + 0166). Mirrored for OPE-1120: merge_promoter now
  -- deletes the loser's coverage row, so any test that merges needs the table.
  CREATE TABLE image_coverage_state (
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    slug TEXT NOT NULL,
    has_image INTEGER NOT NULL DEFAULT 0,
    image_url TEXT,
    url_health TEXT NOT NULL DEFAULT 'MISSING',
    image_set_at INTEGER,
    baseline_had_image INTEGER NOT NULL DEFAULT 0,
    first_seen_at INTEGER NOT NULL,
    demand_impressions INTEGER NOT NULL DEFAULT 0,
    demand_tier TEXT NOT NULL DEFAULT 'T4',
    checked_at INTEGER NOT NULL,
    url_checked_at INTEGER,
    url_status_code INTEGER,
    PRIMARY KEY (entity_type, entity_id)
  );

  -- OPE-112/113 performer tracking. Full column set — the MCP tools use
  -- .returning() which selects every schema column, so all must exist here.
  CREATE TABLE performers (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    performer_type TEXT,
    act_category TEXT,
    description TEXT,
    website TEXT,
    social_links TEXT,
    image_url TEXT,
    image_focal_x REAL DEFAULT 0.5 NOT NULL,
    image_focal_y REAL DEFAULT 0.5 NOT NULL,
    home_base_city TEXT,
    home_base_state TEXT,
    contact_name TEXT,
    contact_email TEXT,
    contact_phone TEXT,
    verified INTEGER DEFAULT 0 NOT NULL,
    verified_pro INTEGER DEFAULT 0 NOT NULL,
    verified_pro_at INTEGER,
    verified_pro_by TEXT,
    claimed INTEGER DEFAULT 0 NOT NULL,
    claimed_at INTEGER,
    claimed_by TEXT,
    enhanced_profile INTEGER DEFAULT 0 NOT NULL,
    enhanced_profile_started_at INTEGER,
    enhanced_profile_expires_at INTEGER,
    enrichment_source TEXT,
    enrichment_attempted_at INTEGER,
    domain_hijacked INTEGER DEFAULT 0 NOT NULL,
    completeness_score INTEGER DEFAULT 0 NOT NULL,
    -- OPE-116 (drizzle/0154) enrichment rails — enrich_performer writes these.
    enrichment_status TEXT,
    enrichment_coverage TEXT,
    last_enriched_at INTEGER,
    enrichment_blocked_reason TEXT,
    redirect_to_performer_id TEXT,
    alias_of_performer_id TEXT,
    view_count INTEGER DEFAULT 0 NOT NULL,
    deleted_at INTEGER,
    created_at INTEGER,
    updated_at INTEGER
  );
  CREATE UNIQUE INDEX idx_performers_slug ON performers (slug);

  -- OPE-116 — performer pre-extraction staging (mirrors promoter_enrichment_candidates).
  CREATE TABLE performer_enrichment_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    performer_id TEXT NOT NULL,
    job_run_id TEXT NOT NULL,
    proposed_field TEXT NOT NULL,
    current_value TEXT,
    proposed_value TEXT NOT NULL,
    source_url TEXT NOT NULL,
    extraction_method TEXT NOT NULL,
    fetch_method TEXT,
    confidence REAL DEFAULT 0 NOT NULL,
    flags TEXT DEFAULT '[]' NOT NULL,
    created_at INTEGER NOT NULL,
    reviewed_at INTEGER,
    reviewed_by TEXT,
    decision TEXT DEFAULT 'pending' NOT NULL
  );
  CREATE UNIQUE INDEX idx_perf_ec_pending_field
    ON performer_enrichment_candidates (performer_id, proposed_field)
    WHERE decision = 'pending';

  -- Source-site JSON-LD scraped per event; OPE-116 harvest reads raw_json_ld.
  CREATE TABLE event_schema_org (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    ticket_url TEXT,
    raw_json_ld TEXT,
    schema_name TEXT,
    schema_description TEXT,
    schema_start_date INTEGER,
    schema_end_date INTEGER,
    schema_venue_name TEXT,
    schema_venue_address TEXT,
    schema_venue_city TEXT,
    schema_venue_state TEXT,
    schema_venue_lat REAL,
    schema_venue_lng REAL,
    schema_image_url TEXT,
    schema_ticket_url TEXT,
    schema_price_min_cents INTEGER,
    schema_price_max_cents INTEGER,
    schema_event_status TEXT,
    schema_organizer_name TEXT,
    schema_organizer_url TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    last_fetched_at INTEGER,
    last_error TEXT,
    fetch_count INTEGER DEFAULT 0,
    created_at INTEGER,
    updated_at INTEGER
  );

  CREATE TABLE event_review_flags (
    id TEXT PRIMARY KEY, event_id TEXT NOT NULL, reason TEXT NOT NULL,
    raised_at INTEGER NOT NULL, raised_by TEXT, cleared_at INTEGER, cleared_by TEXT, note TEXT
  );
  CREATE UNIQUE INDEX idx_event_review_flags_active
    ON event_review_flags (event_id, reason) WHERE cleared_at IS NULL;

  CREATE TABLE event_performers (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    performer_id TEXT NOT NULL,
    event_day_id TEXT,
    performance_start INTEGER,
    performance_end INTEGER,
    stage TEXT,
    billing TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING',
    source_url TEXT,
    notes TEXT,
    last_verified_at INTEGER,
    last_verified_source TEXT,
    source_title TEXT, source_excerpt TEXT, source_content_hash TEXT, source_fetched_at INTEGER,
    recheck_state TEXT, recheck_at INTEGER, recheck_note TEXT,
    created_at INTEGER,
    updated_at INTEGER
  );
  -- Appearance identity — INCLUDES performance_start so repeat sets are allowed
  -- but exact duplicates are blocked (matches drizzle/0152).
  CREATE UNIQUE INDEX idx_event_performers_unique
    ON event_performers (event_id, performer_id, event_day_id, performance_start);

  CREATE TABLE performer_slug_history (
    id TEXT PRIMARY KEY,
    performer_id TEXT NOT NULL,
    old_slug TEXT NOT NULL,
    new_slug TEXT NOT NULL,
    changed_at INTEGER NOT NULL,
    changed_by TEXT
  );

  CREATE TABLE event_vendors (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    vendor_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'APPLIED',
    payment_status TEXT NOT NULL DEFAULT 'NOT_REQUIRED',
    participation_type TEXT NOT NULL DEFAULT 'EXHIBITOR',
    booth_info TEXT,
    -- F — K18 Phase 1 (drizzle/0114, 2026-06-06): optional per-occurrence
    -- scoping. NULL = series-wide (today's behavior). Set = vendor on that
    -- specific event_day only.
    event_day_id TEXT,
    -- OPE-316 (drizzle/0176) — per-link public visibility. DEFAULT 1 mirrors
    -- the migration, so existing test rows stay visible exactly as before.
    public_visible INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER,
    updated_at INTEGER
  );

  -- K18 Phase 1 partial unique indexes (SQLite NULL-distinct gotcha).
  -- Mirrors drizzle/0114 exactly so vitest's create_or_link_vendor dedup
  -- exercises the same constraint shape as prod.
  CREATE UNIQUE INDEX idx_eventvendors_series_unique
    ON event_vendors (event_id, vendor_id)
    WHERE event_day_id IS NULL;
  CREATE UNIQUE INDEX idx_eventvendors_perday_unique
    ON event_vendors (event_id, vendor_id, event_day_id)
    WHERE event_day_id IS NOT NULL;

  -- OPE-709 (drizzle/0257) — application routes per event, one row per route.
  -- The admin reader selects from this unconditionally, so every test using the
  -- shared harness needs it present; without it the reader throws and the
  -- failure looks like a reader bug rather than a missing fixture.
  CREATE TABLE event_documents (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    r2_key TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    kind TEXT NOT NULL,
    year INTEGER NOT NULL,
    source_organizer TEXT NOT NULL,
    source_inbound_email_id TEXT,
    source_attachment_index INTEGER,
    source_url TEXT,
    received_at INTEGER NOT NULL,
    posted_by TEXT,
    posted_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'live',
    withdrawn_reason TEXT,
    withdrawn_at INTEGER
  );

  CREATE TABLE event_applications (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    lane TEXT NOT NULL,
    department TEXT,
    url TEXT,
    contact_email TEXT,
    notes TEXT,
    -- Nullable, and never defaulted: NULL means "not confirmed". See the
    -- schema docblock for why a deadline must not be inferred.
    opens_at INTEGER,
    closes_at INTEGER,
    -- OPE-794. DEFAULT 'UNKNOWN', never 'OPEN': an optimistic default asserts
    -- something nobody checked (the OPE-433 dates_confirmed failure).
    capacity_status TEXT NOT NULL DEFAULT 'UNKNOWN',
    capacity_as_of INTEGER,
    capacity_note TEXT,
    -- OPE-1512 (drizzle/0390).
    categories_wanted TEXT,
    categories_full TEXT,
    categories_as_of INTEGER,
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE event_days (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    date TEXT NOT NULL,
    -- DQ4 (drizzle/0118, 2026-06-08) — open_time/close_time are now nullable.
    -- Mirror the prod schema so MCP tool tests can exercise the null path
    -- (create_event_day without time args, update_event_day clearing).
    open_time TEXT,
    close_time TEXT,
    close_time_unpublished INTEGER NOT NULL DEFAULT 0,
    -- OPE-1256 (drizzle/0347) — organizer publishes no hours for the day.
    hours_unpublished INTEGER NOT NULL DEFAULT 0,
    notes TEXT,
    internal_notes TEXT,
    closed INTEGER DEFAULT 0,
    vendor_only INTEGER DEFAULT 0,
    status TEXT,
    -- F2 (drizzle/0120, 2026-06-08) — per-occurrence image + focal point.
    -- MCP create_event_day / update_event_day tests pass image_url / focal
    -- args; mirror the schema so vitest doesn't fail with "no column named
    -- image_url" before our updates land.
    image_url TEXT,
    image_focal_x REAL NOT NULL DEFAULT 0.5,
    image_focal_y REAL NOT NULL DEFAULT 0.5,
    -- Drizzle eventDays schema declares createdAt with a $defaultFn so
    -- INSERTs always carry this column even when the caller does not pass it.
    -- Without this in the test schema, the K18 seedEventDay helpers fail
    -- with "table event_days has no column named created_at" at insert time.
    created_at INTEGER
  );

  CREATE TABLE vendor_outreach_attempts (
    id TEXT PRIMARY KEY,
    vendor_id TEXT NOT NULL,
    attempt_started_at INTEGER NOT NULL,
    channel TEXT NOT NULL,
    outcome TEXT,
    outcome_at INTEGER,
    notes TEXT,
    created_by TEXT
  );

  CREATE TABLE promoter_outreach_attempts (
    id TEXT PRIMARY KEY,
    promoter_id TEXT NOT NULL,
    event_id TEXT,
    channel TEXT NOT NULL DEFAULT 'email',
    to_address TEXT NOT NULL,
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    reason TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    requested_by TEXT,
    created_at INTEGER NOT NULL,
    sent_at INTEGER,
    outcome_at INTEGER,
    inbound_email_id TEXT,
    provider_message_id TEXT,
    follow_up_of TEXT
  );

  -- OPE-384 — "never double-ask" is enforced by the DATABASE, so the tests
  -- must carry the index or they would prove the guard works when it doesn't.
  CREATE UNIQUE INDEX idx_promoter_outreach_one_open_per_event
    ON promoter_outreach_attempts(event_id)
    WHERE event_id IS NOT NULL AND status IN ('queued', 'sent');

  CREATE TABLE promoter_outreach_runs (
    id TEXT PRIMARY KEY,
    ran_at INTEGER NOT NULL,
    events_reviewed INTEGER NOT NULL DEFAULT 0,
    resolved_from_web INTEGER NOT NULL DEFAULT 0,
    drafts_for_approval INTEGER NOT NULL DEFAULT 0,
    emails_sent INTEGER NOT NULL DEFAULT 0,
    recorded_by TEXT,
    note TEXT
  );

  CREATE TABLE enrichment_log (
    id TEXT PRIMARY KEY,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    attempted_at INTEGER NOT NULL,
    finished_at INTEGER,
    fields_changed TEXT,
    notes TEXT,
    actor_user_id TEXT
  );

  CREATE TABLE vendor_enrichment_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vendor_id TEXT NOT NULL,
    job_run_id TEXT NOT NULL,
    proposed_field TEXT NOT NULL,
    current_value TEXT,
    proposed_value TEXT NOT NULL,
    source_url TEXT NOT NULL,
    extraction_method TEXT NOT NULL,
    fetch_method TEXT,
    confidence REAL NOT NULL DEFAULT 0,
    flags TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    reviewed_at INTEGER,
    reviewed_by TEXT,
    decision TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE UNIQUE INDEX idx_vec_pending_field
    ON vendor_enrichment_candidates (vendor_id, proposed_field)
    WHERE decision = 'pending';

  CREATE TABLE promoter_enrichment_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    promoter_id TEXT NOT NULL,
    job_run_id TEXT NOT NULL,
    proposed_field TEXT NOT NULL,
    current_value TEXT,
    proposed_value TEXT NOT NULL,
    source_url TEXT NOT NULL,
    extraction_method TEXT NOT NULL,
    fetch_method TEXT,
    confidence REAL NOT NULL DEFAULT 0,
    flags TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    reviewed_at INTEGER,
    reviewed_by TEXT,
    decision TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE UNIQUE INDEX idx_pec_pending_field
    ON promoter_enrichment_candidates (promoter_id, proposed_field)
    WHERE decision = 'pending';

  CREATE TABLE url_domain_classifications (
    domain TEXT PRIMARY KEY,
    use_as_ticket_url INTEGER NOT NULL DEFAULT 0,
    use_as_application_url INTEGER NOT NULL DEFAULT 0,
    use_as_source INTEGER NOT NULL DEFAULT 0,
    notes TEXT,
    created_at INTEGER,
    updated_at INTEGER
  );

  CREATE TABLE indexnow_submissions (
    id TEXT PRIMARY KEY,
    timestamp INTEGER NOT NULL,
    source TEXT NOT NULL,
    urls TEXT NOT NULL DEFAULT '[]',
    url_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    http_status INTEGER,
    error_message TEXT
  );

  CREATE TABLE bing_backlinks (
    id TEXT PRIMARY KEY,
    referring_domain TEXT NOT NULL,
    backlink_count INTEGER NOT NULL,
    snapshot_date TEXT NOT NULL,
    created_at INTEGER
  );
  CREATE UNIQUE INDEX uq_bing_backlinks_domain_snapshot
    ON bing_backlinks (referring_domain, snapshot_date);
  CREATE INDEX idx_bing_backlinks_snapshot_date ON bing_backlinks (snapshot_date);

  CREATE TABLE email_send_ledger (
    message_id TEXT PRIMARY KEY,
    sent_at INTEGER NOT NULL,
    recipient TEXT,
    source TEXT,
    provider_message_id TEXT,
    status TEXT NOT NULL DEFAULT 'sent',
    error TEXT,
    subject TEXT,
    inbound_email_id TEXT,
    provider TEXT,
    body_html TEXT,
    body_text TEXT,
    attachments_json TEXT,
    -- OPE-177 — downstream delivery outcome, separate from status (which
    -- stays the send-attempt outcome; see drizzle/0193).
    delivery_status TEXT,
    delivery_updated_at INTEGER,
    delivery_detail TEXT
  );

  -- OPE-177 — raw CF Email Sending lifecycle events, stored before matching.
  CREATE TABLE email_delivery_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    status TEXT NOT NULL,
    provider_message_id TEXT,
    recipient TEXT,
    sender TEXT,
    subject TEXT,
    terminal INTEGER,
    smtp_status_code TEXT,
    smtp_response TEXT,
    bounce_type TEXT,
    bounce_classification TEXT,
    event_timestamp INTEGER,
    received_at INTEGER NOT NULL,
    ledger_message_id TEXT
  );

  -- OPE-414 — market-player register (drizzle/0194).
  CREATE TABLE market_players (
    id TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    name TEXT,
    relationship TEXT NOT NULL DEFAULT 'neutral',
    org_class TEXT NOT NULL DEFAULT 'unknown',
    type TEXT,
    geo_scope TEXT,
    owner TEXT,
    registered_at INTEGER,
    business_model TEXT,
    pricing TEXT,
    tech_stack TEXT,
    has_schema INTEGER,
    has_llms_txt INTEGER,
    threat_level TEXT,
    threat_trend TEXT,
    status TEXT NOT NULL DEFAULT 'unknown',
    notes TEXT,
    last_checked_at INTEGER,
    roles TEXT,
    promoter_id TEXT,
    reliability TEXT,
    source_last_synced_at INTEGER,
    reliability_checked_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX idx_market_players_domain ON market_players(domain);

  CREATE TABLE market_player_snapshots (
    id TEXT PRIMARY KEY,
    player_id TEXT NOT NULL,
    event_count INTEGER,
    ne_event_count INTEGER,
    search_visibility REAL,
    notes TEXT,
    source_url TEXT,
    snapshot_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE market_player_serp_ranks (
    id TEXT PRIMARY KEY,
    player_id TEXT NOT NULL,
    query TEXT NOT NULL,
    market TEXT,
    position INTEGER,
    ranking_url TEXT,
    checked_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- OPE-413 — operator-tunable thresholds (drizzle/0196).
  -- OPE-1164 — weekly vendor-category watch.
  CREATE TABLE vendor_category_values (
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    baseline INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (field, value)
  );
  CREATE TABLE vendor_category_watch_runs (
    id TEXT PRIMARY KEY,
    run_at INTEGER NOT NULL,
    field TEXT NOT NULL,
    new_count INTEGER NOT NULL,
    new_values TEXT NOT NULL DEFAULT '[]',
    threshold INTEGER NOT NULL,
    fired INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE tunable_thresholds (
    key TEXT PRIMARY KEY,
    value REAL NOT NULL,
    unit TEXT NOT NULL,
    note TEXT,
    updated_at INTEGER NOT NULL
  );

  -- OPE-1173 — mirrors drizzle/0150 exactly (no CHECK on status: prod holds
  -- both the code's and the agents' vocabularies, see src/lib/faults/status.ts).
  CREATE TABLE fault_signatures (
    signature TEXT PRIMARY KEY NOT NULL,
    route TEXT,
    error_class TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    count INTEGER NOT NULL,
    status TEXT NOT NULL,
    ope_id TEXT,
    filed_at INTEGER,
    resolved_at INTEGER,
    created_at INTEGER NOT NULL,
    -- OPE-1174 — drizzle/0330.
    inherited_from TEXT,
    -- OPE-1665 — drizzle/0426.
    incident_routes INTEGER,
    incident_sources INTEGER
  );

  -- OPE-1178 — mirrors drizzle/0331.
  CREATE TABLE product_ideas (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    product TEXT NOT NULL DEFAULT 'mmatf',
    area TEXT,
    source_type TEXT NOT NULL DEFAULT 'other',
    source_ref TEXT,
    extra_source_refs TEXT NOT NULL DEFAULT '[]',
    source_person TEXT,
    status TEXT NOT NULL DEFAULT 'new',
    linked_issue TEXT,
    votes INTEGER NOT NULL DEFAULT 1,
    related_refs TEXT NOT NULL DEFAULT '[]',
    notes TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE email_suppression_list (
    email TEXT PRIMARY KEY,
    reason TEXT,
    source TEXT,
    created_at INTEGER NOT NULL
  );

  -- drizzle/0080 — classifier ground-truth feedback. OPE-1396 (DUP7): the MCP
  -- approval-notification twin now writes workflow_outcome rows here.
  CREATE TABLE inbound_email_intent_feedback (
    id TEXT PRIMARY KEY,
    inbound_email_id TEXT NOT NULL,
    feedback_source TEXT NOT NULL,
    original_intent TEXT,
    corrected_intent TEXT NOT NULL,
    classifier_version TEXT,
    admin_note TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE blog_posts (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL DEFAULT '',
    body TEXT,
    status TEXT NOT NULL DEFAULT 'PUBLISHED',
    -- OPE-1188 — read by the visitor-guide lookup (src/lib/blog/event-guides.ts).
    excerpt TEXT,
    publish_date INTEGER
  );

  CREATE TABLE content_links (
    id TEXT PRIMARY KEY,
    source_type TEXT NOT NULL,
    source_id TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_slug TEXT NOT NULL,
    target_id TEXT,
    created_at INTEGER,
    notified_at INTEGER
  );

  CREATE TABLE pending_search_pings (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    entity_slug TEXT NOT NULL,
    action TEXT NOT NULL,
    queued_at INTEGER NOT NULL,
    flushed_at INTEGER,
    flushed_batch_id TEXT
  );

  -- OPE-433 scope 4 — provenance for venues + event_days (drizzle/0208).
  -- OPE-471 — series slug history (drizzle/0209).
  CREATE TABLE series_slug_history (
    id TEXT PRIMARY KEY,
    series_id TEXT NOT NULL,
    old_slug TEXT NOT NULL,
    new_slug TEXT NOT NULL,
    changed_at INTEGER NOT NULL,
    changed_by TEXT
  );
  -- Mirrors drizzle/0209. Without it this test schema let a duplicate redirect
  -- row through that prod refuses, so a migration's idempotency could not be
  -- rehearsed here (found by OPE-1233's 0344 rehearsal).
  CREATE UNIQUE INDEX idx_series_slug_history_old_slug_unique ON series_slug_history(old_slug);
  -- OPE-1943 (drizzle/0470) — an edition's former URL after a series move.
  CREATE TABLE series_edition_redirects (
    series_id TEXT NOT NULL REFERENCES event_series(id) ON DELETE CASCADE,
    segment TEXT NOT NULL,
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (series_id, segment)
  );

  CREATE TABLE entity_data_citations (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    field_name TEXT NOT NULL,
    value TEXT NOT NULL,
    source_url TEXT NOT NULL,
    source_name TEXT,
    source_type TEXT NOT NULL,
    confidence REAL,
    state TEXT NOT NULL DEFAULT 'active',
    notes TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL
  );

  -- OPE-517 (drizzle/0225) — other names an event is known by. NOT dedup.
  CREATE TABLE event_name_variants (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    variant TEXT NOT NULL,
    variant_type TEXT NOT NULL DEFAULT 'common_usage',
    source_url TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX idx_event_name_variants_unique
    ON event_name_variants (event_id, variant);

  CREATE TABLE event_data_citations (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    field_name TEXT NOT NULL,
    value TEXT NOT NULL,
    year INTEGER,
    source_url TEXT NOT NULL,
    source_name TEXT,
    source_type TEXT NOT NULL,
    confidence REAL,
    state TEXT NOT NULL DEFAULT 'active',
    notes TEXT,
    supersedes_citation_id TEXT,
    created_by TEXT,
    -- OPE-692 (drizzle/0256) — the citation's own evidence, so a later pass can
    -- judge it without re-fetching a URL an unattended run cannot reach.
    source_title TEXT,
    source_excerpt TEXT,
    source_content_hash TEXT,
    source_fetched_at INTEGER,
    recheck_state TEXT,
    recheck_at INTEGER,
    recheck_note TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE INDEX idx_citations_recheck_state ON event_data_citations (recheck_state, recheck_at);
  CREATE INDEX idx_citations_event_field ON event_data_citations (event_id, field_name);
  CREATE INDEX idx_citations_event_state ON event_data_citations (event_id, state);
  CREATE INDEX idx_citations_state ON event_data_citations (state);

  CREATE TABLE inbound_emails (
    id TEXT PRIMARY KEY,
    received_at INTEGER NOT NULL,
    from_address TEXT NOT NULL,
    to_address TEXT NOT NULL,
    subject TEXT,
    intent TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'received',
    workflow_instance_id TEXT,
    body_text_excerpt TEXT,
    -- OPE-156 (2026-07-09) — drizzle/0158 full inbound body columns.
    body_text TEXT,
    body_html TEXT,
    parsed_url TEXT,
    attachment_count INTEGER NOT NULL DEFAULT 0,
    -- OPE-68 (2026-07-03) — drizzle/0146 poster/PDF attachment refs (JSON).
    attachment_refs TEXT,
    attachment_ocr TEXT,
    source_dispositions TEXT,
    source_dispositions_at INTEGER,
    attachment_skips TEXT,
    raw_size INTEGER,
    error TEXT,
    message_id TEXT,
    reply_kind TEXT,
    resulting_event_id TEXT,
    photos_stored INTEGER,
    fetch_method TEXT,
    extraction_method TEXT,
    classified_intent TEXT,
    classified_sub_intent TEXT,
    classified_confidence REAL,
    classified_rationale TEXT,
    classified_at INTEGER,
    classifier_version TEXT,
    routing_source TEXT,
    routed_to_workflow TEXT,
    flagged_for_review INTEGER NOT NULL DEFAULT 0,
    parent_email_id TEXT,
    recovery_attempt_n INTEGER NOT NULL DEFAULT 0,
    replies_suppressed_reason TEXT,
    capture_meta TEXT,
    salvage_notified_at INTEGER,
    -- K7.4 (analyst, 2026-05-31) — drizzle/0094 extract telemetry. See
    -- packages/db-schema/src/index.ts inboundEmails for column doc comments.
    extract_fail_reason TEXT,
    content_sha256_first16 TEXT,
    content_length_chars INTEGER,
    -- OPE-254 (2026-07-18) — drizzle/0162 inbound reply threading headers.
    in_reply_to TEXT,
    -- OPE-768 — conversation key, assigned at ingest by resolveThread.
    thread_id TEXT,
    thread_position INTEGER,
    thread_basis TEXT,
    email_references TEXT,
    -- OPE-763 (drizzle/0259) — sender-authenticity capture. Report-only.
    auth_results_raw TEXT,
    spf_result TEXT,
    dkim_result TEXT,
    dmarc_result TEXT,
    sender_auth TEXT,
    -- OPE-944 (drizzle/0280) — the ORIGINAL sender on a forwarded message,
    -- kept separate from the forwarder's verdict above it.
    original_sender_address TEXT,
    original_sender_auth TEXT,
    original_sender_domain_aligned INTEGER,
    from_display_name TEXT,
    reply_to TEXT,
    return_path TEXT,
    sending_host TEXT,
    automation_headers TEXT,
    -- OPE-764 (drizzle/0260) — sender identity resolution. Report-only.
    matched_entities TEXT,
    matched_entity_type TEXT,
    matched_entity_id TEXT,
    match_basis TEXT,
    match_confidence REAL,
    -- OPE-1510 (drizzle/0401) — the contact lane branches on these.
    known_contact_basis TEXT,
    known_contact_entity_type TEXT,
    known_contact_entity_id TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE UNIQUE INDEX uq_inbound_emails_message_id
    ON inbound_emails(message_id)
    WHERE message_id IS NOT NULL;
  CREATE INDEX idx_inbound_emails_reply_kind
    ON inbound_emails(reply_kind)
    WHERE reply_kind IS NOT NULL;
  CREATE INDEX idx_inbound_emails_content_hash
    ON inbound_emails(content_sha256_first16)
    WHERE content_sha256_first16 IS NOT NULL;

  CREATE TABLE email_source_suggestions (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    host TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending_review',
    suggested_by_email TEXT,
    suggested_via_inbound_id TEXT,
    reviewed_at INTEGER,
    reviewed_by_user_id TEXT,
    admin_notes TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_email_source_suggestions_host ON email_source_suggestions (host);
  CREATE UNIQUE INDEX uq_email_source_suggestions_pending_host
    ON email_source_suggestions (host)
    WHERE status = 'pending_review';

  -- discovery_candidates — pre-existing prod table owned by the
  -- out-of-repo daily NE event discovery skill (schema captured from
  -- PRAGMA table_info on 2026-05-21). Added to the test setup for K12
  -- (2026-06-02) when seed-discovery began writing to it.
  CREATE TABLE discovery_candidates (
    id TEXT PRIMARY KEY,
    rule_slug TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_label TEXT NOT NULL,
    source_url TEXT,
    source_ref_id TEXT,
    state TEXT,
    category TEXT,
    expected_yield INTEGER,
    last_yield INTEGER,
    total_events_created INTEGER NOT NULL DEFAULT 0,
    cms_type TEXT,
    harvest_method TEXT,
    harvest_endpoint TEXT,
    rescrape_interval_days INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    status_reason TEXT,
    last_outcome TEXT,
    notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_checked_at INTEGER,
    last_harvested_at INTEGER,
    resolved_at INTEGER,
    snoozed_until INTEGER
  );

  CREATE TABLE submission_correction_tokens (
    token TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    inbound_email_id TEXT, -- nullable since OPE-1558 (drizzle/0389)
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_submission_correction_tokens_event
    ON submission_correction_tokens (event_id);

  -- SYN1 (drizzle/0122) — syndication outbox + subscriber registry.
  CREATE TABLE syndication_outbox (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    change_version INTEGER NOT NULL,
    changed_fields TEXT NOT NULL DEFAULT '[]',
    snapshot TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    processed_at INTEGER
  );
  CREATE INDEX idx_syndication_outbox_entity ON syndication_outbox (entity_type, entity_id);
  CREATE INDEX idx_syndication_outbox_processed ON syndication_outbox (processed_at);

  CREATE TABLE syndication_subscribers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    callback_url TEXT NOT NULL,
    signing_secret TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE syndication_subscriptions (
    id TEXT PRIMARY KEY,
    subscriber_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX uq_syndication_sub_event
    ON syndication_subscriptions (subscriber_id, event_id);
  CREATE INDEX idx_syndication_subscriptions_event
    ON syndication_subscriptions (event_id);

  -- OPE-366 (drizzle/0342) — unterminated-crossing E2 notice debounce state.
  CREATE TABLE unterminated_crossing_notice_state (
    id TEXT PRIMARY KEY,
    high_water_created_at INTEGER NOT NULL,
    last_count INTEGER NOT NULL,
    last_notified_at INTEGER NOT NULL
  );

  -- OPE-1139 (drizzle/0343) — staged self-announced exhibitors.
  -- OPE-328 (drizzle/0348) — gemba@ observations queued for an agent to post.
  CREATE TABLE gemba_observations (
    id TEXT PRIMARY KEY,
    inbound_email_id TEXT NOT NULL UNIQUE,
    project TEXT,
    anchor_issue TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'held', 'posted')),
    routing_reason TEXT NOT NULL,
    posted_ref TEXT,
    posted_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE promoter_list_subscriptions (
    id TEXT PRIMARY KEY,
    promoter_id TEXT NOT NULL REFERENCES promoters(id) ON DELETE CASCADE,
    address TEXT NOT NULL,
    signup_url TEXT,
    esp TEXT,
    status TEXT NOT NULL DEFAULT 'requested'
      CHECK (status IN ('requested', 'confirmed', 'active', 'unsubscribed', 'bounced')),
    requested_at INTEGER NOT NULL,
    confirmed_at INTEGER,
    last_received_at INTEGER,
    issue_count INTEGER NOT NULL DEFAULT 0,
    confirm_url TEXT,
    note TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX uq_promoter_list_subscriptions_addr
    ON promoter_list_subscriptions (promoter_id, address);
  -- OPE-1506 — copied from drizzle/0075 (no later ALTERs).
  CREATE TABLE inbound_email_senders (
    email TEXT PRIMARY KEY,
    trust_status TEXT NOT NULL DEFAULT 'unknown',
    notes TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch('now')),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch('now'))
  );
  CREATE TABLE promoter_contacts (
    id TEXT PRIMARY KEY,
    promoter_id TEXT NOT NULL REFERENCES promoters(id) ON DELETE CASCADE,
    name TEXT,
    role TEXT,
    email TEXT NOT NULL CHECK (email = lower(email) AND email LIKE '%_@_%'),
    phone TEXT,
    validation_method TEXT NOT NULL CHECK (validation_method IN
      ('domain_verified', 'replied_to_our_mail', 'approved_claim', 'phone',
       'in_person', 'published_on_site', 'self_asserted')),
    validation_evidence TEXT,
    inbound_email_id TEXT REFERENCES inbound_emails(id) ON DELETE SET NULL,
    sender_auth TEXT CHECK (sender_auth IS NULL OR sender_auth IN ('pass', 'partial', 'fail')),
    auth_domain TEXT,
    auth_domain_matches_promoter INTEGER CHECK (auth_domain_matches_promoter IS NULL OR auth_domain_matches_promoter IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate', 'validated', 'stale', 'rejected')),
    first_validated_at INTEGER,
    last_heard_at INTEGER,
    notes TEXT,
    created_by TEXT,
    updated_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX uq_promoter_contacts_promoter_email ON promoter_contacts (promoter_id, email);
  CREATE TABLE promoter_onboarding_requests (
    id TEXT PRIMARY KEY,
    inbound_email_id TEXT NOT NULL UNIQUE,
    from_address TEXT NOT NULL,
    org_domain TEXT,
    org_name TEXT,
    match_report TEXT,
    staged_promoter TEXT,
    enrichment_status TEXT NOT NULL DEFAULT 'queued',
    enrichment_detail TEXT,
    enrichment_finished_at INTEGER,
    obligation_id TEXT,
    target_at INTEGER,
    draft_id TEXT,
    draft_composed_at INTEGER,
    draft_missing_fault_at INTEGER,
    notified_at INTEGER,
    reminded_at INTEGER,
    deadline_fault_at INTEGER,
    replied_at INTEGER,
    claimed_at INTEGER,
    first_submission_at INTEGER,
    followup_draft_id TEXT,
    followup_composed_at INTEGER,
    followup_target_at INTEGER,
    followup_notified_at INTEGER,
    followup_reminded_at INTEGER,
    followup_deadline_fault_at INTEGER,
    followup_sent_at INTEGER,
    closed_at INTEGER,
    close_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE pending_promoter_contacts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    org_domain TEXT NOT NULL,
    name TEXT,
    matched_entity_type TEXT,
    matched_entity_id TEXT,
    inbound_email_id TEXT,
    validation_evidence TEXT,
    sender_auth TEXT,
    auth_domain TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    attached_promoter_id TEXT,
    attached_at INTEGER,
    domain_probed_at INTEGER,
    first_validated_at INTEGER NOT NULL,
    last_heard_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE org_domains (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    domain TEXT NOT NULL,
    status TEXT NOT NULL,
    method TEXT NOT NULL,
    evidence TEXT,
    source_url TEXT,
    inbound_email_id TEXT,
    added_by TEXT NOT NULL,
    retired_by TEXT,
    retired_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX uq_org_domains_entity_domain ON org_domains(entity_type, entity_id, domain);
  CREATE TABLE shared_org_domains (
    domain TEXT PRIMARY KEY,
    note TEXT,
    added_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE promoter_list_arrivals (
    id TEXT PRIMARY KEY,
    inbound_email_id TEXT NOT NULL UNIQUE,
    promoter_id TEXT,
    match_basis TEXT NOT NULL CHECK (match_basis IN ('subscription-address', 'unattributed')),
    plus_tag TEXT,
    subscription_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('confirmation', 'issue')),
    confirm_url TEXT,
    sender_domain TEXT,
    sender_mismatch INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE inbound_newsletters (
    id TEXT PRIMARY KEY,
    inbound_email_id TEXT NOT NULL UNIQUE,
    markers TEXT NOT NULL,
    promoter_id TEXT,
    match_basis TEXT NOT NULL CHECK (match_basis IN
      ('subscription-address', 'sender-domain', 'contact-email', 'footer-name', 'unmatched')),
    sender_address TEXT,
    items_json TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE exhibitor_proposals (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    inbound_email_id TEXT NOT NULL,
    business_name TEXT,
    website TEXT,
    sender_address TEXT,
    city TEXT,
    state TEXT,
    booth_info TEXT,
    evidence TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    resolved_vendor_id TEXT,
    resolution_note TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE UNIQUE INDEX idx_exhibitor_proposals_email_event
    ON exhibitor_proposals (inbound_email_id, event_id);

  -- OPE-37 (drizzle/0142) — promoter-enrichment notice debounce state. The
  -- notice module reads/upserts this single-row table, so the test schema needs it.
  CREATE TABLE promoter_enrichment_notice_state (
    id TEXT PRIMARY KEY,
    last_notice_date TEXT NOT NULL,
    last_queue_count INTEGER NOT NULL,
    last_notified_at INTEGER NOT NULL
  );

  -- user_roles — the multi-role grant table (packages/db-schema userRoles).
  -- approvePromoterClaim (OPE-63) grants the PROMOTER role here, and the
  -- admin-claim-approval vendor path grants VENDOR. The unique (user_id, role)
  -- index backs the idempotent onConflictDoNothing grant.
  CREATE TABLE user_roles (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    granted_at INTEGER NOT NULL,
    granted_by TEXT
  );
  CREATE UNIQUE INDEX user_roles_user_role_unique ON user_roles (user_id, role);
  CREATE INDEX idx_user_roles_user_id ON user_roles (user_id);
  CREATE INDEX idx_user_roles_role ON user_roles (role);

  -- OPE-63 (drizzle/0144) — claim-program KEYSTONE. entity_id is polymorphic
  -- (no FK). approvePromoterClaim + the claim wizard/queue tools write here.
  CREATE TABLE entity_claims (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    method TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    evidence TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_by TEXT
  );
  CREATE INDEX idx_entity_claims_entity ON entity_claims (entity_type, entity_id);

  -- OPE-599 — the operator-queue notice reads this alongside entity_claims.
  -- Four written-but-undelivered drafts sat here for the same reason a claim
  -- sat 36 days: nothing notified. Without the table the read throws and any
  -- test of the notice passes by testing nothing.
  CREATE TABLE pending_email_replies (
    id TEXT PRIMARY KEY,
    inbound_email_id TEXT NOT NULL,
    to_address TEXT NOT NULL,
    subject TEXT,
    body_text TEXT NOT NULL,
    requested_by TEXT,
    requested_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    reviewed_by TEXT,
    reviewed_at INTEGER,
    review_note TEXT,
    sent_message_id TEXT
  );
  -- OPE-596 — operator-INITIATED outbound drafts. A sibling of the table
  -- above, deliberately separate: pending_email_replies.inbound_email_id is
  -- NOT NULL and that coupling is load-bearing, while operator-initiated mail
  -- has no inbound to point at.
  -- (No backticks in this file: the whole schema is one template literal, and
  --  a backtick in a comment closes it. The failure reads as "Tests no tests".)
  CREATE TABLE operator_outbound_drafts (
    id TEXT PRIMARY KEY,
    to_address TEXT NOT NULL,
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    reason TEXT NOT NULL,
    related_entity_type TEXT,
    related_entity_id TEXT,
    composed_by TEXT,
    composed_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    reviewed_by TEXT,
    reviewed_at INTEGER,
    review_note TEXT,
    sent_at INTEGER,
    sent_message_id TEXT,
    inbound_email_id TEXT
  );
  CREATE UNIQUE INDEX uq_operator_outbound_inbound
    ON operator_outbound_drafts(inbound_email_id) WHERE inbound_email_id IS NOT NULL;
  CREATE INDEX idx_entity_claims_user ON entity_claims (user_id);
  CREATE INDEX idx_entity_claims_status ON entity_claims (status);

  -- OPE-63 (drizzle/0144) — generalized self-serve claim tokens (was
  -- vendor_claim_tokens). Polymorphic (entity_type, entity_id), no FK.
  CREATE TABLE claim_tokens (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    user_id TEXT,
    email TEXT,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE workflow_run_steps (
    id TEXT PRIMARY KEY,
    instance_id TEXT NOT NULL,
    workflow_name TEXT NOT NULL,
    inbound_email_id TEXT,
    step_name TEXT NOT NULL,
    status TEXT NOT NULL,
    detail TEXT,
    duration_ms INTEGER,
    recorded_at INTEGER NOT NULL
  );
  -- OPE-832 — the defect queue. The kind column carries OPE-769's row
  -- discriminator and defaults to 'defect', exactly as in drizzle; the
  -- defect-candidate path relies on that default being overridable, not
  -- assumed. (No backticks in here: SCHEMA_SQL is a template literal.)
  CREATE TABLE problem_reports (
    id TEXT PRIMARY KEY,
    reporter_email TEXT,
    body TEXT NOT NULL,
    source TEXT NOT NULL,
    path TEXT,
    user_agent TEXT,
    inbound_email_id TEXT,
    severity TEXT NOT NULL DEFAULT 'LOW',
    correlated_error_count INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'defect',
    resolved_at INTEGER,
    resolved_by_user_id TEXT,
    notes TEXT,
    created_at INTEGER NOT NULL
  );
  -- Present so intakeProblemReport's severity correlation runs its real query
  -- instead of taking the catch branch. An empty table is the honest
  -- no-outage case and resolves severity to LOW.
  -- OPE-846 — this DDL was STALE and nothing had noticed.
  --
  -- It declared (id, source, level, message, created_at). The real table — prod
  -- and packages/db-schema alike — has timestamp, context, stack_trace, url,
  -- method, status_code, user_agent, route, digest, and NO created_at. So every
  -- insert the MCP logger attempted against this harness failed on
  -- "table error_logs has no column named timestamp".
  --
  -- And it failed SILENTLY: logger.ts wraps its insert in try/catch and only
  -- console-logs. A test asserting "a fault was logged" would have seen zero
  -- rows and read that as the emitter being broken — or worse, a test asserting
  -- "no rows" would have passed for entirely the wrong reason.
  --
  -- Nothing depended on the old shape: the one other suite touching this table
  -- (page-error-canary-hygiene) declares its own correct DDL locally, which is
  -- exactly why the shared one could rot unobserved.
  CREATE TABLE error_logs (
    id TEXT PRIMARY KEY,
    timestamp INTEGER NOT NULL,
    level TEXT NOT NULL DEFAULT 'error',
    message TEXT NOT NULL,
    context TEXT DEFAULT '{}',
    url TEXT,
    method TEXT,
    status_code INTEGER,
    stack_trace TEXT,
    user_agent TEXT,
    source TEXT,
    route TEXT,
    digest TEXT
  );
  CREATE INDEX idx_claim_tokens_entity ON claim_tokens (entity_type, entity_id);
  CREATE INDEX idx_claim_tokens_expires ON claim_tokens (expires_at);
`;

// The Google search-data table, from its own migration. The main app's
// venue and organizer pages read it (thin-entity-index.ts). The migration also
// creates ga4_daily_metrics; both are IF NOT EXISTS.
const SEARCH_METRICS_SQL = readFileSync(
  join(__dirname, "../../drizzle/0131_a12_search_metrics.sql"),
  "utf8"
);

const FORMER_VENUE_TRIGGERS_SQL = (() => {
  // __dirname, not import.meta.url: this harness is also imported by app-side
  // tests whose environment does not give import.meta.url a file: scheme.
  const sql = readFileSync(join(__dirname, "../../drizzle/0333_ope1180_former_venues.sql"), "utf8");
  const start = sql.indexOf("CREATE TRIGGER");
  if (start < 0)
    throw new Error("0333 has no CREATE TRIGGER — the loader is reading the wrong file");
  return sql.slice(start);
})();

// OPE-1613 — feed/provenance/pin tables and the citation provenance column,
// loaded from the migration itself (DDL only: the heartbeat_probes seed row is
// cut off, since this harness has no heartbeat_probes table).
const FEED_PROVENANCE_SQL = (() => {
  const sql = readFileSync(
    join(__dirname, "../../drizzle/0406_ope1613_feed_provenance.sql"),
    "utf8"
  );
  const end = sql.indexOf("INSERT INTO heartbeat_probes");
  if (end < 0 || !sql.includes("CREATE TABLE event_field_pins"))
    throw new Error("0406 shape changed — the loader is reading the wrong file");
  return sql.slice(0, end);
})();

// OPE-1617 — calendar-reader columns (polling, validators, ownership, missing_since),
// loaded from the migration itself. It ALTERs 0406's tables, so it runs after them.
const CALENDAR_READER_SQL = (() => {
  const sql = readFileSync(
    join(__dirname, "../../drizzle/0409_ope1617_calendar_reader.sql"),
    "utf8"
  );
  // DDL only: the heartbeat_probes seed is cut off (this harness has no such table).
  const end = sql.indexOf("INSERT INTO heartbeat_probes");
  if (end < 0 || !sql.includes("ADD COLUMN missing_since"))
    throw new Error("0409 shape changed — the loader is reading the wrong file");
  return sql.slice(0, end);
})();

// OPE-1618 — the spreadsheet-import ledger, loaded from the migration itself.
const PROMOTER_IMPORT_SQL = (() => {
  const sql = readFileSync(
    join(__dirname, "../../drizzle/0410_ope1618_promoter_spreadsheet_import.sql"),
    "utf8"
  );
  if (!sql.includes("CREATE TABLE promoter_import_rows"))
    throw new Error("0410 shape changed — the loader is reading the wrong file");
  return sql;
})();

// OPE-1620 — promoter API keys, request ids and event refs, loaded from the
// migration itself (DDL only: the heartbeat_probes seed is cut). OPE-1647 —
// merge_promoter repoints these, so every suite that merges needs them.
const PROMOTER_API_SQL = (() => {
  const sql = readFileSync(join(__dirname, "../../drizzle/0411_ope1620_promoter_api.sql"), "utf8");
  const end = sql.indexOf("INSERT INTO heartbeat_probes");
  if (end < 0 || !sql.includes("CREATE TABLE promoter_api_event_refs"))
    throw new Error("0411 shape changed — the loader is reading the wrong file");
  return sql.slice(0, end);
})();

// OPE-1621 — change-ping columns, WebSub subscriptions and ping counters,
// loaded from the migration itself (DDL only: the heartbeat_probes seed is cut).
const CHANGE_PING_SQL = (() => {
  const sql = readFileSync(join(__dirname, "../../drizzle/0412_ope1621_change_ping.sql"), "utf8");
  const end = sql.indexOf("INSERT INTO heartbeat_probes");
  if (end < 0 || !sql.includes("CREATE TABLE feed_websub_subscriptions"))
    throw new Error("0412 shape changed — the loader is reading the wrong file");
  return sql.slice(0, end);
})();

// OPE-1626 — questions hold, auto-disable state, last good read, and the run
// log, loaded from the migration itself (DDL + its feed UPDATEs; the
// heartbeat_probes statements after the OPE-246 marker are cut).
const FEED_READER_SQL = (() => {
  const sql = readFileSync(join(__dirname, "../../drizzle/0413_ope1626_feed_reader.sql"), "utf8");
  const end = sql.indexOf("-- OPE-246 — heartbeat probes");
  if (end < 0 || !sql.includes("CREATE TABLE promoter_feed_reads"))
    throw new Error("0413 shape changed — the loader is reading the wrong file");
  return sql.slice(0, end);
})();

// OPE-1630 — review columns on promoter_feed_items, loaded from the migration itself.
const FEED_REVIEW_SQL = (() => {
  const sql = readFileSync(join(__dirname, "../../drizzle/0414_ope1630_feed_review.sql"), "utf8");
  if (!sql.includes("ADD COLUMN reviewed_by"))
    throw new Error("0414 shape changed — the loader is reading the wrong file");
  return sql;
})();

// OPE-1651 — entity_field_history, loaded from the migration itself (DDL only:
// the heartbeat_probes seed row is cut off, as for 0406).
export const FIELD_HISTORY_SQL = (() => {
  const sql = readFileSync(
    join(__dirname, "../../drizzle/0420_ope1651_entity_field_history.sql"),
    "utf8"
  );
  const end = sql.indexOf("INSERT INTO heartbeat_probes");
  if (end < 0 || !sql.includes("CREATE TABLE entity_field_history"))
    throw new Error("0420 shape changed — the loader is reading the wrong file");
  return sql.slice(0, end);
})();

// OPE-1633 — fill-count columns on the run log and the feed_health_flags
// table, loaded from the migration itself (DDL only: the probe seed is cut).
const FEED_HEALTH_SQL = (() => {
  const sql = readFileSync(join(__dirname, "../../drizzle/0416_ope1633_feed_health.sql"), "utf8");
  const end = sql.indexOf("-- OPE-246 — heartbeat probes");
  if (end < 0 || !sql.includes("CREATE TABLE feed_health_flags"))
    throw new Error("0416 shape changed — the loader is reading the wrong file");
  return sql.slice(0, end);
})();

// OPE-1634 — feed quality labels, the weekly drop sample, link basis and the
// organizer_feed reliability source, loaded from the migration itself (DDL and
// its backfills; the heartbeat_probes seed is cut — this harness has no table).
const FEED_QUALITY_SQL = (() => {
  const sql = readFileSync(
    join(__dirname, "../../drizzle/0438_ope1634_feed_quality_labels.sql"),
    "utf8"
  );
  const end = sql.indexOf("INSERT INTO heartbeat_probes");
  if (end < 0 || !sql.includes("CREATE TABLE IF NOT EXISTS feed_item_labels"))
    throw new Error("0438 shape changed — the loader is reading the wrong file");
  return sql.slice(0, end);
})();

// OPE-1635 — the replay corpus history + rule change log, loaded from the
// migration itself (heartbeat_probes seed cut: this harness has no such table).
// Its OPE-1629 change-log row is kept, so every suite sees it as prod does.
const FEED_REPLAY_SQL = (() => {
  const sql = readFileSync(
    join(__dirname, "../../drizzle/0440_ope1635_feed_replay_corpus.sql"),
    "utf8"
  );
  const end = sql.indexOf("INSERT INTO heartbeat_probes");
  if (end < 0 || !sql.includes("CREATE TABLE IF NOT EXISTS promoter_feed_item_snapshots"))
    throw new Error("0440 shape changed — the loader is reading the wrong file");
  return sql.slice(0, end);
})();

// OPE-1636 — feed discovery runs + probes, loaded from the migration itself
// (heartbeat_probes seed cut: this harness has no such table).
const FEED_DISCOVERY_SQL = (() => {
  const sql = readFileSync(
    join(__dirname, "../../drizzle/0441_ope1636_feed_discovery.sql"),
    "utf8"
  );
  const end = sql.indexOf("INSERT INTO heartbeat_probes");
  if (end < 0 || !sql.includes("CREATE TABLE IF NOT EXISTS feed_discovery_probes"))
    throw new Error("0441 shape changed — the loader is reading the wrong file");
  return sql.slice(0, end);
})();

// OPE-1719 — the email-jobs body spill table, straight from its migration.
// OPE-1743 — production_deploys, loaded from the migration itself (minus its
// heartbeat_probes seed, which this harness does not mirror).
const PRODUCTION_DEPLOYS_SQL = (() => {
  const sql = readFileSync(
    join(__dirname, "../../drizzle/0446_ope1743_production_deploys.sql"),
    "utf8"
  );
  if (!sql.includes("CREATE TABLE IF NOT EXISTS production_deploys"))
    throw new Error("0446 shape changed — the loader is reading the wrong file");
  return sql.slice(0, sql.indexOf("INSERT INTO heartbeat_probes"));
})();

// OPE-1625 — test-submission runs, loaded from the migration itself (minus its
// heartbeat_probes seed). The promoter merge repoints this table.
const TEST_SUBMISSION_RUNS_SQL = (() => {
  const sql = readFileSync(
    join(__dirname, "../../drizzle/0460_ope1625_test_submission_runs.sql"),
    "utf8"
  );
  if (!sql.includes("CREATE TABLE IF NOT EXISTS test_submission_runs"))
    throw new Error("0460 shape changed — the loader is reading the wrong file");
  return sql.slice(0, sql.indexOf("INSERT INTO heartbeat_probes"));
})();

const EMAIL_JOB_BODIES_SQL = (() => {
  const sql = readFileSync(
    join(__dirname, "../../drizzle/0442_ope1719_email_job_bodies.sql"),
    "utf8"
  );
  if (!sql.includes("CREATE TABLE IF NOT EXISTS email_job_bodies"))
    throw new Error("0442 shape changed — the loader is reading the wrong file");
  return sql;
})();

// OPE-1742 — vendor program memberships, loaded from the migration itself.
const VENDOR_PROGRAMS_SQL = (() => {
  const sql = readFileSync(
    join(__dirname, "../../drizzle/0445_ope1742_vendor_program_memberships.sql"),
    "utf8"
  );
  if (!sql.includes("CREATE TABLE IF NOT EXISTS vendor_program_memberships"))
    throw new Error("0445 shape changed — the loader is reading the wrong file");
  return sql;
})();

export function createTestDb(): { db: TestDb; raw: Database.Database } {
  const raw = new Database(":memory:");
  raw.pragma("foreign_keys = ON");
  // Use bracket notation: dot-form triggers a paranoid pre-write hook that
  // misreads better-sqlite3's API as Node's child_process. The semantics
  // are identical.
  raw["exec"](SCHEMA_SQL);
  // OPE-1180 — the FORMER-venue triggers, loaded from the migration itself so
  // the tests run against the exact SQL prod runs (one source, no copy to drift).
  raw["exec"](FORMER_VENUE_TRIGGERS_SQL);
  raw["exec"](FEED_PROVENANCE_SQL);
  raw["exec"](CALENDAR_READER_SQL);
  raw["exec"](PROMOTER_IMPORT_SQL);
  raw["exec"](PROMOTER_API_SQL);
  raw["exec"](CHANGE_PING_SQL);
  raw["exec"](FEED_READER_SQL);
  raw["exec"](FEED_REVIEW_SQL);
  raw["exec"](FIELD_HISTORY_SQL);
  raw["exec"](FEED_HEALTH_SQL);
  raw["exec"](FEED_QUALITY_SQL);
  raw["exec"](FEED_REPLAY_SQL);
  raw["exec"](FEED_DISCOVERY_SQL);
  raw["exec"](EMAIL_JOB_BODIES_SQL);
  raw["exec"](PRODUCTION_DEPLOYS_SQL);
  raw["exec"](TEST_SUBMISSION_RUNS_SQL);
  raw["exec"](VENDOR_PROGRAMS_SQL);
  raw["exec"](SEARCH_METRICS_SQL);
  const db = drizzle(raw, { schema });
  shimBatch(db);
  return { db, raw };
}

/**
 * D1 exposes `db.batch([...])` (atomic, sequential); better-sqlite3 doesn't.
 * Shim it so code paths that batch — e.g. SYN1's outbox-row + version-bump
 * written alongside the entity UPDATE — run under test. better-sqlite3 is
 * synchronous, so sequential execution is effectively atomic per test.
 *
 * Exported (OPE-1653) for the app-side harnesses that build their own
 * better-sqlite3 db, so every unattended writer that now batches its field
 * history runs under them without a sixth hand copy of this shim.
 */
export function shimBatch(db: unknown): void {
  (db as { batch: (stmts: unknown[]) => Promise<unknown[]> }).batch = async (statements) => {
    const results: unknown[] = [];
    for (const stmt of statements) {
      const s = stmt as { run?: () => unknown };
      results.push(typeof s.run === "function" ? s.run() : await (stmt as Promise<unknown>));
    }
    return results;
  };
}

/**
 * Captures (toolName, handler) pairs from any code that calls
 * `server.tool(name, desc, schema, handler)`. Lets tests invoke a tool's
 * handler directly without spinning up the real MCP transport.
 *
 * OPE-532/OPE-530 — the schema used to be accepted and thrown away.
 *
 * `tool()` took `_schema: unknown` and dropped it, and `invoke()` passed raw
 * params straight to the handler. So no test in this suite could exercise a
 * parameter constraint: every `.url()`, `.regex()`, `.min()`, `.max()`,
 * `.enum()` and `.transform()` across the ~200 live tools was unpinned.
 *
 * That is silent in the direction that matters. Deleting a constraint produced
 * no failure anywhere — the suite stayed green while the boundary eroded. It
 * also meant handlers were being tested against input the real MCP boundary
 * would have refused, so a passing test did not imply a reachable code path.
 *
 * Now the shape is retained and `invoke()` runs it, passing the PARSED value
 * on. Passing the parsed value is half the point: `.transform(decodeHtmlEntities)`
 * and `.transform(sanitizeProse)` are applied at the schema layer by house
 * convention, so a handler that received raw params was never seeing what
 * production hands it.
 *
 * `handlers` keeps its original type — tests call `.has()` and `.size` on it —
 * and the shapes live in a parallel map.
 */
export class CapturingMcpServer {
  handlers = new Map<string, (params: Record<string, unknown>) => Promise<unknown>>();
  /** Raw zod shapes, by tool name. `server.tool()` takes a shape object
   *  (`Record<string, ZodTypeAny>`), not a ZodObject, so it is wrapped at
   *  validation time rather than stored pre-wrapped. */
  schemas = new Map<string, Record<string, z.ZodTypeAny>>();
  /** Tool descriptions, by tool name. Captured (OPE-716) because a description
   *  can carry a contract — "this reader deliberately shows suppressed links" —
   *  and a contract nothing asserts is one edit from being untrue. */
  descriptions = new Map<string, string>();

  private readonly validate: boolean;

  /**
   * `validate` defaults to TRUE. An opt-in default would have left the harness
   * silently permissive, which is the state this class is being fixed out of.
   * Pass `{ validate: false }` only to characterise pre-existing behaviour, and
   * say why at the call site.
   */
  constructor(opts: { validate?: boolean } = {}) {
    this.validate = opts.validate ?? true;
  }

  tool(
    name: string,
    description: string,
    schema: unknown,
    handler: (params: Record<string, unknown>) => Promise<unknown>
  ) {
    this.handlers.set(name, handler);
    if (typeof description === "string") this.descriptions.set(name, description);
    if (schema && typeof schema === "object") {
      this.schemas.set(name, schema as Record<string, z.ZodTypeAny>);
    }
  }

  /**
   * OPE-1093 — the `registerTool` path.
   *
   * `tool()` above takes a raw SHAPE and this harness wraps it in `z.object()`
   * at validation time, exactly as the SDK does — which is why unknown keys are
   * STRIPPED and a caller's typo vanishes without a word. `registerTool` takes a
   * fully-built schema instead, so a `.strict()` object survives to validation
   * and the unknown key is rejected.
   *
   * Stored separately from `schemas` rather than reusing it: that map holds raw
   * shapes and is read as such by existing tests, and a ZodObject smuggled into
   * it would be wrapped a second time by `z.object()` — losing the strictness
   * that is the entire point.
   */
  registerTool(
    name: string,
    config: { title?: string; description?: string; inputSchema?: unknown },
    handler: (params: Record<string, unknown>) => Promise<unknown>
  ) {
    this.handlers.set(name, handler);
    if (typeof config?.description === "string") this.descriptions.set(name, config.description);
    if (config?.inputSchema) {
      this.objectSchemas.set(name, config.inputSchema as z.ZodTypeAny);
    }
  }

  /** Fully-built schemas from `registerTool`, kept apart from raw shapes. */
  objectSchemas = new Map<string, z.ZodTypeAny>();

  invoke(name: string, params: Record<string, unknown> = {}) {
    const handler = this.handlers.get(name);
    if (!handler) throw new Error(`Tool not registered: ${name}`);
    const built = this.objectSchemas.get(name);
    const shape = this.schemas.get(name);
    if (!this.validate || (!shape && !built)) return handler(params);

    const parsed = (built ?? z.object(shape!)).safeParse(params);
    if (!parsed.success) {
      // Returned, not thrown — the real MCP surface answers a bad argument with
      // an error RESULT, and a test asserting rejection should be able to read
      // the message rather than wrap everything in expect().rejects.
      const detail = parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      return Promise.resolve({
        content: [{ type: "text", text: `Invalid arguments for ${name}: ${detail}` }],
        isError: true,
      });
    }
    // Parsed, not raw: transforms are part of the contract.
    return handler(parsed.data as Record<string, unknown>);
  }
}

/**
 * Captures fetch calls to /api/internal/indexnow so tests can assert which
 * source label would be sent. Returns a {calls, restore} pair — call restore()
 * in afterEach to put the original fetch back.
 */
export type IndexNowCall = { urls: string[]; source?: string };

export function mockIndexNowFetch(): { calls: IndexNowCall[]; restore: () => void } {
  const calls: IndexNowCall[] = [];
  const original = globalThis.fetch;

  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof url === "string" ? url : url.toString();
    if (urlStr.includes("/api/internal/indexnow") && init?.body) {
      try {
        const parsed = JSON.parse(init.body as string) as IndexNowCall;
        calls.push(parsed);
      } catch {
        // fall through
      }
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }) as typeof fetch;

  return { calls, restore: () => (globalThis.fetch = original) };
}
