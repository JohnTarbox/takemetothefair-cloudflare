/**
 * @takemetothefair/vendor-linking — the ONE copy of the create-or-link-vendor
 * write tail.
 *
 * WHY THIS PACKAGE EXISTS: the dedup → create-if-needed → link-to-event → audit
 * logic used to live only in the MCP `create_or_link_vendor` tool. OPE-205's
 * booth-photo review needs the same write from the main app, and a second copy
 * of ~250 lines of vendor create/link/dedup rules is exactly the drift class
 * this repo has been bitten by (slug divergence #120; the geocode force/paging
 * bugs). So the logic lives here, and both the MCP tool and the app route are
 * thin adapters over `createOrLinkVendor`.
 *
 * PURE OF RUNTIME COUPLING: it imports only shared packages (utils / constants /
 * db-schema) and takes its two DB-integrity side-effects — completeness recompute
 * and enrichment logging — as injected deps, because each runtime already has its
 * own. The COSMETIC side-effects (IndexNow ping, post-create enrichment enqueue)
 * are deliberately NOT here: the core returns the flags a caller needs
 * (`wasCreated`, `linkIsPublic`, `vendorSlug`, `eventSlug`) and each adapter fires
 * those its own way. The core's job is the data, not the notifications.
 */
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import * as schema from "@takemetothefair/db-schema";
import { containsCI } from "@takemetothefair/db-schema";
import { mergeProductsJson, routeVendorCategoriesForWrite, sameVendorType } from "./vendor-type";
import { extractSignDomain, resolveVendorBySignDomain } from "./sign-domain";
import {
  appendSlugSegment,
  createSlug,
  sanitizeProse,
  combinedSimilarity,
  getVendorComparisonString,
  normalizeVendorName,
  VENDOR_FORM_WORDS,
  US_STATE_ABBREVIATION_MAP,
  type Slug,
  freePlaceholderEmail,
} from "@takemetothefair/utils";
import {
  SITE_URL,
  PUBLIC_VENDOR_STATUSES,
  VENDOR_STATUS_TRANSITIONS,
  type EventVendorStatus,
  type PaymentStatus,
  type ParticipationType,
} from "@takemetothefair/constants";

const {
  adminActions,
  eventDays,
  eventVendors,
  events,
  users,
  vendorEnrichmentCandidates,
  vendors,
} = schema;

/** Both runtimes' Db satisfy this (the app's adds `$client`, still assignable). */
export type VendorLinkDb = DrizzleD1Database<typeof schema>;

const PUBLIC_VENDOR_SET = new Set<string>(PUBLIC_VENDOR_STATUSES);
const FUZZY_THRESHOLD = 0.92;
const FUZZY_CANDIDATE_CAP = 200;
/** Each token binds 2 params in the ranked pass; 8 keeps it far under D1's 100. */
const RANKED_PASS_MAX_TOKENS = 8;
const REDIRECT_CHAIN_MAX_DEPTH = 5;

export const DEDUP_STRATEGY_VALUES = ["strict", "fuzzy", "skip"] as const;
export type DedupStrategy = (typeof DEDUP_STRATEGY_VALUES)[number];

/** "City, ST" → {city, state}. Splits on the LAST comma. */
export function parseLocation(location: string): { city: string | null; state: string | null } {
  const lastComma = location.lastIndexOf(",");
  if (lastComma === -1) return { city: location.trim() || null, state: null };
  const city = location.slice(0, lastComma).trim() || null;
  const state = location.slice(lastComma + 1).trim() || null;
  return { city, state };
}

/** Raw input — the adapter passes user/tool values; the core sanitizes. */
export interface CreateOrLinkVendorInput {
  eventId: string;
  businessName: string;
  type?: string | null;
  /** OPE-1164 — the three category axes; applied on create, like `type`. */
  sellsCategory?: string | null;
  businessSector?: string | null;
  vendorIdentity?: string | null;
  status?: EventVendorStatus;
  description?: string | null;
  products?: string[] | null;
  /**
   * OPE-1094 — canonical, and preferred over `location`.
   *
   * `location` is a single "City, ST" string split on its LAST comma, so a
   * value with no comma sets `city` and leaves `state` NULL without a word.
   * `state` is what every by-state browse page filters on, and this writer
   * created 4,637 of the 5,626 stateless vendors in prod (82%) — each one
   * absent from those pages, each call reporting success.
   */
  city?: string | null;
  state?: string | null;
  location?: string | null;
  website?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  logoUrl?: string | null;
  dedupStrategy?: DedupStrategy;
  boothInfo?: string | null;
  paymentStatus?: PaymentStatus;
  participationType?: ParticipationType;
  /** K18 — per-occurrence scoping. null/omitted → series-wide. */
  eventDayId?: string | null;
  /** OPE-316 — false when participation is recorded but must not render
   *  publicly (the LeafFilter case). Defaults true. */
  publicVisible?: boolean;
  /**
   * OPE-1694 — match on the web address BEFORE the name. Opt-in: the booth-photo
   * paths pass it, because their "name" is whatever a sign said, domain and all.
   *
   * When a domain is found (in `website`, or embedded in `businessName`):
   *   - one live vendor owns it → link that vendor; name dedup is skipped;
   *   - several do → `{ ok: false, code: "domain_ambiguous" }`, nothing written;
   *   - none do → the name is cleaned of the domain suffix and, when `website`
   *     was not given, the domain becomes the new vendor's website.
   */
  matchByDomain?: boolean;
  /**
   * OPE-1724 — refuse (write nothing) when the match lands on a vendor with
   * role NATIONAL. For unattended writers (booth/card photo auto-write), which
   * must link the regional affiliate, never the umbrella row. Returns
   * `{ ok: false, code: "national_row" }`.
   */
  refuseNationalMatch?: boolean;
  /**
   * OPE-1704 — link THIS vendor; skip domain and name matching and never create.
   * For a reviewer who already knows which record a booth photo shows. The id
   * is followed through `redirect_to_vendor_id` to the canonical row, and a
   * soft-deleted vendor (with no redirect) is refused rather than relinked.
   * `businessName` is still required by the signature but is not used to match.
   */
  vendorId?: string | null;
}

/** DB-integrity side-effects each runtime supplies its own implementation of. */
export interface CreateOrLinkVendorDeps {
  /** The acting admin, or null for internal/system writes. */
  actorUserId: string | null;
  recomputeVendorCompleteness: (db: VendorLinkDb, vendorId: string) => Promise<unknown>;
  logEnrichment: (
    db: VendorLinkDb,
    entry: {
      targetType: "vendor";
      targetId: string;
      source: "mcp_create";
      status: "success";
      actorUserId?: string | null;
      notes?: string;
    }
  ) => Promise<void>;
}

export interface CreateOrLinkVendorSuccess {
  ok: true;
  vendorId: string;
  vendorSlug: Slug;
  eventSlug: string;
  eventVendorRowId: string;
  wasCreated: boolean;
  wasLinked: boolean;
  wasAlreadyLinked: boolean;
  statusChanged: boolean;
  matchedExisting: { name: string; similarity_score: number | null } | null;
  /** OPE-1694 — why an existing vendor was used: its domain, or its name. Null on a create. */
  /** "id" = the caller named the vendor (OPE-1704 `vendorId`). */
  matchBasis: "domain" | "name" | "id" | null;
  /** OPE-1694 — the registrable domain the sign carried, when `matchByDomain` found one. */
  matchedDomain: string | null;
  /** True when the link is in a public status — the adapter decides whether to
   *  ping IndexNow for the event. */
  linkIsPublic: boolean;
  /**
   * OPE-1094 — the created vendor's stored `state`, read back from the row.
   *
   * null on a create means the vendor will not appear on ANY by-state browse
   * page, which is the defect this exists to surface: 4,637 rows reached that
   * condition and every call said success. Undefined when nothing was created
   * (the match branch did not write these columns).
   */
  createdState?: string | null;
  createdCity?: string | null;
}

export interface CreateOrLinkVendorFailure {
  ok: false;
  error: string;
  /** OPE-1694 — set when `matchByDomain` found more than one owner. */
  code?: "domain_ambiguous" | "national_row";
  domainCandidates?: Array<{ id: string; businessName: string }>;
}

export type CreateOrLinkVendorResult = CreateOrLinkVendorSuccess | CreateOrLinkVendorFailure;

type VendorRow = {
  id: string;
  businessName: string;
  vendorType: string | null;
  redirectToVendorId: string | null;
  slug: Slug;
};

/** Resolve a vendor through its redirect_to_vendor_id chain to the canonical row. */
async function resolveRedirectChain(db: VendorLinkDb, startRow: VendorRow): Promise<VendorRow> {
  let current = startRow;
  const visited = new Set<string>([current.id]);
  for (let depth = 0; depth < REDIRECT_CHAIN_MAX_DEPTH; depth++) {
    if (!current.redirectToVendorId) return current;
    if (visited.has(current.redirectToVendorId)) {
      throw new Error(`alias_cycle_detected: vendor ${current.id} → ${current.redirectToVendorId}`);
    }
    visited.add(current.redirectToVendorId);
    const next = await db
      .select({
        id: vendors.id,
        businessName: vendors.businessName,
        vendorType: vendors.vendorType,
        redirectToVendorId: vendors.redirectToVendorId,
        slug: vendors.slug,
      })
      .from(vendors)
      .where(eq(vendors.id, current.redirectToVendorId))
      .limit(1);
    if (next.length === 0) return current; // dangling pointer → treat as canonical
    current = next[0];
  }
  throw new Error(
    `alias_cycle_detected: redirect chain exceeded max depth ${REDIRECT_CHAIN_MAX_DEPTH}`
  );
}

/**
 * A live row whose name equals `businessName` case-insensitively — no stem, no
 * cap, no scorer. Lowest id wins, so a name that is already duplicated links
 * the same row every time.
 *
 * OPE-1544 — `fuzzy` had no such pass: it reached an exact name only through
 * the capped stem narrowing, so on 2026-10-30 "Tree House Brewing" minted a
 * second byte-identical row once 350 live vendors contained "brewing" against
 * a 200-row cap. An exact name must never depend on the narrowing.
 */
async function findExactNameMatch(
  db: VendorLinkDb,
  businessName: string
): Promise<VendorRow | null> {
  const rows = await db
    .select({
      id: vendors.id,
      businessName: vendors.businessName,
      vendorType: vendors.vendorType,
      redirectToVendorId: vendors.redirectToVendorId,
      slug: vendors.slug,
    })
    .from(vendors)
    .where(
      and(sql`lower(${vendors.businessName}) = lower(${businessName})`, isNull(vendors.deletedAt))
    )
    .orderBy(vendors.id)
    .limit(1);
  return rows[0] ?? null;
}

/**
 * `strict` — "case-insensitive exact match", which is what the tool has always
 * documented and, until OPE-451, not what it did.
 *
 * It was `eq(vendors.businessName, businessName)`: a raw, case-SENSITIVE,
 * byte-for-byte comparison. Live on 2026-08-17 a roster page printed "Time to
 * Be Candle Company" while the row held "Time To Be Candle Company"; one
 * capital letter produced a duplicate vendor. `strict` is the strategy callers
 * are told to fall back to when `fuzzy` misbehaves, so its failing quietly is
 * the worst possible place for this.
 *
 * Two passes, both cheap:
 *
 *  1. `lower(business_name) = lower(?)` — the literal documented contract, and
 *     the one that fixes the reported case.
 *  2. A stem-narrowed scan compared on `normalizeVendorName`, which folds HTML
 *     entities, the Unicode dash family, `&`↔`and`, and trailing legal forms
 *     (`LLC`, `Inc.`, `Co`). This is OPE-451 scope 4: the normalizer already
 *     existed for `fuzzy` (DQ6/OPE-13) and strict simply never used it, so
 *     "Center Street Soap Co." and "Center Street Soap Company" were two rows.
 *
 * Still EXACT after normalization — no similarity threshold — so `strict`
 * keeps meaning "the same name", not "a similar name".
 */
export async function findStrictMatch(
  db: VendorLinkDb,
  businessName: string
): Promise<VendorRow | null> {
  const caseInsensitive = await findExactNameMatch(db, businessName);
  if (caseInsensitive) return caseInsensitive;

  const normalizedTarget = normalizeVendorName(businessName);
  if (!normalizedTarget) return null;

  const candidates = await selectStemCandidates(db, businessName);
  // Deterministic on ties: lowest id wins, so a repeated backfill links the
  // same row every time instead of alternating between two duplicates.
  let bestId: VendorRow | null = null;
  for (const candidate of candidates) {
    if (normalizeVendorName(candidate.businessName) !== normalizedTarget) continue;
    if (!bestId || candidate.id < bestId.id) bestId = candidate;
  }
  if (bestId) return bestId;

  // OPE-1223 — no live row, but a MERGED-AWAY one with exactly this name. The
  // tombstone is soft-deleted and redirects to its keeper; returning it lets
  // the caller's resolveRedirectChain land on the keeper instead of creating a
  // fresh duplicate of a vendor a person already merged. Only a tombstone that
  // HAS a redirect qualifies — a plain delete has no keeper to resolve to.
  // ("Kim Ferreira ~ Joie De Vivre" → tombstone "Kim Ferreira - Joie de Vivre"
  // → keeper "Kim Ferreira", 2026-09-30.)
  const tombstones = await db
    .select({
      id: vendors.id,
      businessName: vendors.businessName,
      vendorType: vendors.vendorType,
      redirectToVendorId: vendors.redirectToVendorId,
      slug: vendors.slug,
    })
    .from(vendors)
    .where(
      and(sql`${vendors.deletedAt} IS NOT NULL`, sql`${vendors.redirectToVendorId} IS NOT NULL`)
    );
  let tomb: VendorRow | null = null;
  for (const t of tombstones) {
    if (normalizeVendorName(t.businessName) !== normalizedTarget) continue;
    if (!tomb || t.id < tomb.id) tomb = t;
  }
  return tomb;
}

/**
 * The token this repo's `slug` column synthesizes but a raw business name need
 * not contain. `createSlug` (and `normalizeVendorName`) both expand `&` to
 * "and", so "and" is present in the slug of a row whose stored name has only
 * an ampersand — and absent from the name itself. It is therefore never a
 * distinctive stem, and never a safe one.
 */
/**
 * Tokens too common to narrow on.
 *
 * `and` is here because the slugifier SYNTHESIZES it from `&` (OPE-712), so it
 * may be absent from a stored raw name.
 *
 * `the` is here for a different and sharper reason (OPE-715): it is not
 * distinctive. Measured against prod 2026-09-01 — **439 of 6,805 live vendors
 * contain "the"**, against a `FUZZY_CANDIDATE_CAP` of **200**. So a stem of
 * "the" fetches an arbitrary 200 of 439 and the true match is crowded out
 * roughly half the time.
 *
 * That is not hypothetical. All SEVEN duplicate vendor rows minted after
 * OPE-451 closed the type-veto defect begin with "The ": The Knotty Cod, The
 * Sea by Me (x3), The Savage Light (x2), The Wine Slushie Guy. 176 live vendors
 * start with "The ", and the drains kept minting second copies of them.
 */
const LOW_SELECTIVITY_TOKENS = new Set(["and", "the"]);

/**
 * Tokens that are unsafe to narrow on because NORMALIZATION CHANGES THEM.
 *
 * The rule underneath both sets: a stem is a raw-text filter, but equality is
 * judged on the NORMALIZED string, so any token normalization can add or remove
 * is a stem that can delete the very row it should find.
 *
 *  - `and`  — normalize ADDS it, from `&` (OPE-712).
 *  - `the`  — not added or removed, but matches 439 of 6,805 vendors against a
 *             200-row cap, so it fails the same way for a different reason
 *             (OPE-715).
 *  - legal forms — normalize REMOVES them, so "Soap Company" narrowing on
 *             `%company%` cannot find the stored "Soap Co." This is caught by
 *             OPE-451's "folds a trailing legal form" test, which failed the
 *             first time this selector was changed to prefer the longest token.
 *  - state names — normalize ADDS them, from a mapped code (`nh` → "new
 *             hampshire"), so the abbreviated row never contains them. OPE-739's
 *             review return: "New Hampshire State Grange" (minted 2026-10-01
 *             beside two "NH State Grange" rows) stemmed on `hampshire`, the
 *             stored rows were never fetched, so they were never scored. It
 *             now stems on `grange`, which both spellings contain.
 */
const STATE_EXPANSION_WORDS = new Set(
  Object.values(US_STATE_ABBREVIATION_MAP).flatMap((name) => name.split(" "))
);

function isUnsafeStem(token: string): boolean {
  return (
    LOW_SELECTIVITY_TOKENS.has(token) ||
    VENDOR_FORM_WORDS.has(token) ||
    STATE_EXPANSION_WORDS.has(token)
  );
}

/**
 * The slug-space stem: the LONGEST token of the incoming name's slug form,
 * ignoring the synthesized "and".
 *
 * Longest rather than first, deliberately. The first token of
 * "m-and-d-fine-jewelry" that clears 3 characters is "and" — and `LIKE '%and%'`
 * matches "candle", "island", "grand", "handmade"…, which on 6,567 rows would
 * fill the 200-row cap with noise and could push the true match out of it. The
 * longest token is the most distinctive one, which is what a narrowing filter
 * wants.
 */
function slugStem(businessName: string): string | undefined {
  const slug = createSlug(businessName) as string;
  if (!slug) return undefined;
  let best: string | undefined;
  for (const token of slug.split("-")) {
    if (token.length < 3 || isUnsafeStem(token)) continue;
    if (!best || token.length > best.length) best = token;
  }
  return best;
}

async function fetchCandidates(db: VendorLinkDb, narrowing?: SQL): Promise<VendorRow[]> {
  const filters = [isNull(vendors.deletedAt)];
  if (narrowing) filters.push(narrowing);

  return db
    .select({
      id: vendors.id,
      businessName: vendors.businessName,
      vendorType: vendors.vendorType,
      redirectToVendorId: vendors.redirectToVendorId,
      slug: vendors.slug,
    })
    .from(vendors)
    .where(and(...filters))
    .limit(FUZZY_CANDIDATE_CAP);
}

/**
 * Shared LIKE-stem narrowing used by both dedup strategies. Caps the in-memory
 * set to bound CPU on large tables.
 *
 * ── OPE-712: narrowing on RAW text while judging on NORMALIZED text ───────
 *
 * The scorer compares `getVendorComparisonString`, i.e. `normalizeVendorName`,
 * which folds `&`↔"and". The narrowing below compares the raw stored
 * `business_name`. Those two disagree, and the disagreement DELETES candidates
 * before they are ever scored — so the miss is invisible to every test that
 * exercises the scorer.
 *
 * Measured instance, prod, 2026-08-31: a roster pass wrote "M and D Fine
 * Jewelry" while "M & D Fine Jewelry" (created 2026-07-27) already existed.
 * The stem rule takes the first token of ≥3 characters, which for "M and D
 * Fine Jewelry" is literally **"and"** — and `LIKE '%and%'` does not match
 * "M & D Fine Jewelry". The existing row was never fetched, so it was never
 * scored. Scoring was never the problem: both names normalize to
 * "m and d fine jewelry" and score **1.0**, comfortably over the 0.92 gate.
 *
 * It is also ASYMMETRIC, which is why it hid. Writing "M & D Fine Jewelry"
 * against a stored "M and D Fine Jewelry" picks the stem "fine" and matches
 * fine. Only the "and"-spelled direction fails, and only when the ampersand
 * follows a token too short to be a stem (`M & D`, `B & B`) — so "Lemon &
 * Maisey" and 189 other ampersand writes in the same run were unaffected and
 * the rails looked healthy.
 *
 * The fix adds a SECOND narrowing over the `slug` column, whose stored value
 * already went through `createSlug` — the same `&`→"and" fold. Both sides then
 * meet in one space. It SUPPLEMENTS rather than replaces the name clause,
 * because a slug is SEO-stable: renaming a vendor deliberately does not move
 * its slug, so the two columns legitimately drift and neither alone is
 * sufficient.
 *
 * Two capped queries, merged — not one query with `OR`. Under a single
 * `LIMIT 200` the noisy clause can crowd the precise one out of the result
 * set, which would reintroduce the same silent miss with extra steps.
 *
 * Both passes use `containsCI` (`instr(lower(col), ?) > 0`) rather than `LIKE`.
 * The stem is derived from a caller-supplied business name, and D1 throws
 * `LIKE or GLOB pattern too complex` once the PATTERN exceeds 50 characters
 * while local SQLite allows 50,000 — so a long single-token name would have
 * failed only in production, and only for the writer unlucky enough to have
 * one. `instr` is exactly equivalent for a substring test, has no pattern-length
 * limit, and needs no metacharacter escaping. See `packages/db-schema/src/contains-ci.ts`.
 *
 * ⚠️ NOT closed by this: `VENDOR_ABBREVIATION_MAP` is the same shape of hole
 * ("Assn Of X" vs "Association Of X" — `assn` is not a substring of
 * `association`, and `createSlug` does not expand abbreviations either). No
 * instance of it has been measured in prod, so it is filed rather than fixed
 * on speculation.
 */
/**
 * The raw-name stem: the LONGEST token of >= 3 characters, skipping the
 * low-selectivity set.
 *
 * OPE-715 — this used to take the FIRST token of >= 3 characters, which for any
 * name beginning "The " is "the". `LIKE '%the%'` matches 439 of 6,805 live
 * vendors against a 200-row cap, so the true match was crowded out about half
 * the time and a second row was minted. Every duplicate created after OPE-451
 * closed the previous cause begins with "The ".
 *
 * Longest rather than first, because the longest token is the most distinctive
 * one — which is the entire job of a narrowing filter. "The Wine Slushie Guy"
 * now stems on "slushie" instead of "the".
 */
function rawNameStem(businessName: string): string | undefined {
  const tokens = businessName
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !isUnsafeStem(t));
  let best: string | undefined;
  for (const t of tokens) if (!best || t.length > best.length) best = t;
  // Fall back to the old rule when EVERY token is low-selectivity ("The And"),
  // so a name made only of stopwords still narrows on something rather than
  // scanning the cap unfiltered.
  if (best) return best;
  return businessName
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 3)[0];
}

async function selectStemCandidates(db: VendorLinkDb, businessName: string): Promise<VendorRow[]> {
  const stem = rawNameStem(businessName);

  const byName = await fetchCandidates(
    db,
    stem ? containsCI(vendors.businessName, stem) : undefined
  );

  // No stem at all already means "scan the cap unfiltered"; a further pass over
  // the same unfiltered set would add nothing.
  if (!stem) return byName;

  const passes = [byName];
  const slugToken = slugStem(businessName);
  if (slugToken) passes.push(await fetchCandidates(db, containsCI(vendors.slug, slugToken)));
  const tokens = safeNameTokens(businessName);
  if (tokens.length >= 2) passes.push(await fetchRankedCandidates(db, tokens));

  const seen = new Set<string>();
  const merged: VendorRow[] = [];
  for (const row of passes.flat()) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  return merged;
}

/** Every distinct raw-name token a stem could use (>= 3 chars, not unsafe). */
function safeNameTokens(businessName: string): string[] {
  const tokens = businessName
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !isUnsafeStem(t));
  return [...new Set(tokens)].slice(0, RANKED_PASS_MAX_TOKENS);
}

/**
 * OPE-1544 — the longest token is not always the distinctive one.
 *
 * "Tree House Brewing", "Castle Island Brewing Co.", "True West Brewing Co."
 * and "Night Shift Brewing" all stem on "brewing", the longest token. Measured
 * on prod 2026-10-30: **350 of 13,070 live vendors contain "brewing"** against
 * the 200-row cap, and the 200 fetched held none of the four existing rows, so
 * a Mass Craft Brewers roster pass minted a duplicate of each. "Arlington
 * Brewing Co." and "Aeronaut Brewing Co." stemmed on their own names and
 * matched. OPE-715 was this shape with "the"; any category word ("farm",
 * "pottery", "brewing") becomes it as the table grows.
 *
 * This pass matches on ANY safe token but RANKS by the total length of the
 * tokens a row contains, so a row sharing several of the incoming tokens
 * outranks the mass of rows sharing only the category word, and lands inside
 * the cap. It supplements the longest-stem pass rather than replacing it: a
 * row sharing only one rare token still arrives through that pass, so no
 * candidate the old selector found is lost. Lowest id breaks ties, for the
 * same repeat-backfill determinism as the scorer.
 */
async function fetchRankedCandidates(db: VendorLinkDb, tokens: string[]): Promise<VendorRow[]> {
  const contains = (t: string) => sql`(instr(lower(${vendors.businessName}), ${t}) > 0)`;
  const weight = sql.join(
    tokens.map((t) => sql`${contains(t)} * ${t.length}`),
    sql` + `
  );
  return db
    .select({
      id: vendors.id,
      businessName: vendors.businessName,
      vendorType: vendors.vendorType,
      redirectToVendorId: vendors.redirectToVendorId,
      slug: vendors.slug,
    })
    .from(vendors)
    .where(and(isNull(vendors.deletedAt), sql`(${sql.join(tokens.map(contains), sql` OR `)})`))
    .orderBy(sql`${weight} DESC`, vendors.id)
    .limit(FUZZY_CANDIDATE_CAP);
}

/**
 * Fuzzy candidate scan: narrow via a LIKE stem, then rank with combinedSimilarity.
 * Caps the in-memory set to bound CPU on large tables.
 */
export async function findFuzzyMatch(
  db: VendorLinkDb,
  businessName: string,
  vendorType: string | null | undefined
): Promise<{ row: VendorRow; score: number } | null> {
  const exact = await findExactNameMatch(db, businessName);
  if (exact) return { row: exact, score: 1 };

  const candidates = await selectStemCandidates(db, businessName);
  if (candidates.length === 0) return null;

  const target = getVendorComparisonString({ businessName, vendorType: vendorType ?? null });
  let best: { row: VendorRow; score: number } | null = null;

  for (const candidate of candidates) {
    const candidateStr = getVendorComparisonString({
      businessName: candidate.businessName,
      vendorType: candidate.vendorType,
    });
    const score = combinedSimilarity(target, candidateStr, 0.6, FUZZY_THRESHOLD);
    if (score < FUZZY_THRESHOLD) continue;
    if (!best || score > best.score) {
      best = { row: candidate, score };
      continue;
    }
    if (score === best.score) {
      const candidateExact = candidate.businessName.toLowerCase() === businessName.toLowerCase();
      const bestExact = best.row.businessName.toLowerCase() === businessName.toLowerCase();
      if (candidateExact && !bestExact) {
        best = { row: candidate, score };
        continue;
      }
      if (candidate.id < best.row.id) best = { row: candidate, score };
    }
  }

  return best;
}

/** OPE-1705 — the fields `createVendorRow` stores, already sanitized/routed by the caller. */
export interface NewVendorFields {
  businessName: string;
  vendorType: string | null;
  sellsCategory: string | null;
  businessSector: string | null;
  vendorIdentity: string | null;
  description: string | null;
  /** JSON array string. */
  productsJson: string;
  website: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  logoUrl?: string | null;
  city?: string | null;
  state?: string | null;
  location?: string | null;
  /** The `enrichment_log` note; defaults to the create_or_link_vendor one. */
  enrichmentNote?: string;
}

export type CreateVendorRowResult =
  | { ok: true; vendorId: string; vendorSlug: Slug; city: string | null; state: string | null }
  | { ok: false; error: string };

/**
 * Create ONE vendor row (with its placeholder owner) — the create branch of
 * `createOrLinkVendor`, extracted so a writer with no event (OPE-1705: a business
 * card shot away from a fair) creates vendors exactly the way a roster link does,
 * instead of a second hand-written insert. No dedup here: the caller matches first.
 */
export async function createVendorRow(
  db: VendorLinkDb,
  f: NewVendorFields,
  deps: CreateOrLinkVendorDeps
): Promise<CreateVendorRowResult> {
  const baseSlug = createSlug(f.businessName);
  if (!baseSlug) {
    return { ok: false, error: "Could not generate a valid slug from the business name." };
  }

  let finalSlug: Slug = baseSlug;
  let suffix = 0;
  while (true) {
    const candidate = suffix > 0 ? appendSlugSegment(baseSlug, suffix) : baseSlug;
    const slugCheck = await db
      .select({ id: vendors.id })
      .from(vendors)
      .where(eq(vendors.slug, candidate))
      .limit(1);
    if (slugCheck.length === 0) {
      finalSlug = candidate;
      break;
    }
    suffix++;
    if (suffix > 20) {
      return { ok: false, error: "Too many slug collisions. Try a more unique business name." };
    }
  }

  // OPE-835 — the third construction site. The filed ticket named only
  // the promoter one; a fix wired there alone would have left this and
  // the vendor site in admin.ts still minting invalid addresses.
  // OPE-1223 — a FREE address: a tombstone's owner row can still hold the
  // one this slug would give (the slug was renamed on merge, the email not).
  const placeholderEmail = await freePlaceholderEmail("pending+", finalSlug, async (email) => {
    const taken = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    return taken.length > 0;
  });
  const userId = crypto.randomUUID();
  await db.insert(users).values({
    id: userId,
    email: placeholderEmail,
    // OPE-292 — a placeholder OWNER row, not a registration.
    //
    // ⚠️ This is the writer the original fix MISSED. `create_vendor` and
    // `create_promoter` in mcp-server were both stamped in PR #900; this one
    // lives in a shared package and was not, so it kept defaulting to
    // `registration`. Between 2026-08-18 22:09 and 2026-08-20 00:20 it minted
    // **389** mislabelled rows — enough that `origin='registration'` read 64%
    // placeholder, making the column wrong in the exact way it was added to
    // prevent.
    //
    // The audit that accompanied #900 enumerated `from(users)` sites across
    // `src/` and `mcp-server/src/` and did not reach `packages/`. A fix wired
    // into one of two parallel paths is this repo's most repeated defect;
    // when stamping a field on creation, grep the WORKSPACE, not the app.
    //
    // The health-report invariant added alongside this makes a recurrence
    // visible instead of silent.
    origin: "ingestion",
    role: "VENDOR",
  });

  // OPE-1094 — canonical city/state win; `location` remains as the alias so
  // existing callers keep working. Resolved here rather than at the adapter
  // so every runtime calling the core gets the same precedence.
  const aliasLoc = f.location ? parseLocation(f.location) : { city: null, state: null };
  const loc = {
    city: f.city ?? aliasLoc.city,
    state: f.state ?? aliasLoc.state,
  };

  const vendorId = crypto.randomUUID();
  await db.insert(vendors).values({
    id: vendorId,
    userId,
    businessName: f.businessName,
    slug: finalSlug,
    vendorType: f.vendorType,
    sellsCategory: f.sellsCategory,
    businessSector: f.businessSector,
    vendorIdentity: f.vendorIdentity,
    description: f.description,
    products: f.productsJson,
    website: f.website,
    contactEmail: f.contactEmail ?? null,
    contactPhone: f.contactPhone ?? null,
    logoUrl: f.logoUrl ?? null,
    city: loc.city,
    state: loc.state,
  });

  await deps.recomputeVendorCompleteness(db, vendorId);
  await deps.logEnrichment(db, {
    targetType: "vendor",
    targetId: vendorId,
    source: "mcp_create",
    status: "success",
    actorUserId: deps.actorUserId,
    notes: f.enrichmentNote ?? "create_or_link_vendor (new vendor)",
  });

  return { ok: true, vendorId, vendorSlug: finalSlug, city: loc.city, state: loc.state };
}

/**
 * Dedup-search, create-if-needed, and link a vendor to an event in one call.
 * The single source of truth for this write; the MCP tool and the app route are
 * thin adapters. Never throws for expected failures — returns `{ok:false,error}`.
 */
export async function createOrLinkVendor(
  db: VendorLinkDb,
  input: CreateOrLinkVendorInput,
  deps: CreateOrLinkVendorDeps
): Promise<CreateOrLinkVendorResult> {
  let businessName = sanitizeProse(input.businessName ?? "");
  let website: string | null = input.website ?? null;
  // OPE-1113 — resolve to the existing spelling of the same category, so a
  // roster that writes "crafts " stores "Crafts" rather than a new variant.
  //
  // OPE-1164 — a DESCRIPTIVE type ("hand-turned wooden bowls, cutting boards")
  // that matches no existing category goes to `products`, not vendor_type, so
  // it never becomes a new category value. Same for the three axis fields.
  const clean = (v: string | null | undefined) => (v != null ? sanitizeProse(v) : undefined);
  const routed = await routeVendorCategoriesForWrite(db, {
    vendorType: clean(input.type),
    sellsCategory: clean(input.sellsCategory),
    businessSector: clean(input.businessSector),
    vendorIdentity: clean(input.vendorIdentity),
  });
  const vendorType = routed.values.vendorType ?? null;
  const description = input.description != null ? sanitizeProse(input.description) : null;
  const productsClean = Array.isArray(input.products)
    ? input.products.map((p) => sanitizeProse(p))
    : null;
  const status: EventVendorStatus = input.status ?? "CONFIRMED";
  const paymentStatus: PaymentStatus = input.paymentStatus ?? "NOT_REQUIRED";
  const participationType: ParticipationType = input.participationType ?? "EXHIBITOR";
  const dedupStrategy: DedupStrategy = input.dedupStrategy ?? "fuzzy";

  if (businessName.length === 0) {
    return { ok: false, error: "business_name is empty after sanitization." };
  }

  // 1. Event resolve
  const eventRows = await db
    .select({
      id: events.id,
      slug: events.slug,
      name: events.name,
      // OPE-714 — the roster page the caller read, when we have it. It is the
      // honest source for a type disagreement raised off that page.
      sourceUrl: events.sourceUrl,
    })
    .from(events)
    .where(eq(events.id, input.eventId))
    .limit(1);
  if (eventRows.length === 0) {
    return { ok: false, error: `Event not found: ${input.eventId}` };
  }
  const event = eventRows[0];

  // 2a. OPE-1694 — domain first. A sign's web address names the business more
  // reliably than its lettering does.
  let matched: { row: VendorRow; score: number | null } | null = null;
  let matchBasis: "domain" | "name" | "id" | null = null;
  let matchedDomain: string | null = null;

  // 2·. OPE-1704 — an explicit vendor id wins over every heuristic.
  if (input.vendorId) {
    const rows = await db
      .select({
        id: vendors.id,
        businessName: vendors.businessName,
        vendorType: vendors.vendorType,
        redirectToVendorId: vendors.redirectToVendorId,
        slug: vendors.slug,
        deletedAt: vendors.deletedAt,
      })
      .from(vendors)
      .where(eq(vendors.id, input.vendorId))
      .limit(1);
    const row = rows[0];
    if (!row) return { ok: false, error: `Vendor not found: ${input.vendorId}` };
    if (row.deletedAt && !row.redirectToVendorId) {
      return { ok: false, error: `Vendor ${input.vendorId} is deleted; pick a live vendor.` };
    }
    try {
      const canonical = await resolveRedirectChain(db, {
        id: row.id,
        businessName: row.businessName,
        vendorType: row.vendorType,
        redirectToVendorId: row.redirectToVendorId,
        slug: row.slug,
      });
      matched = { row: canonical, score: null };
      matchBasis = "id";
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (!matched && input.matchByDomain) {
    const sd = extractSignDomain(businessName, website);
    if (sd.domain) {
      matchedDomain = sd.domain;
      const dm = await resolveVendorBySignDomain(db, sd);
      if (dm.kind === "ambiguous") {
        return {
          ok: false,
          code: "domain_ambiguous",
          error: `Not written: ${dm.reason}. Pick the right vendor by hand.`,
          domainCandidates: dm.candidates,
        };
      }
      if (dm.kind === "one") {
        const rows = await db
          .select({
            id: vendors.id,
            businessName: vendors.businessName,
            vendorType: vendors.vendorType,
            redirectToVendorId: vendors.redirectToVendorId,
            slug: vendors.slug,
          })
          .from(vendors)
          .where(eq(vendors.id, dm.vendorId))
          .limit(1);
        if (rows[0]) {
          matched = { row: rows[0], score: null };
          matchBasis = "domain";
          matchedDomain = dm.domain;
        }
      }
    }
    if (!matched) {
      // No owner: keep the sign's domain as the website, not in the name.
      if (sd.cleanedName && sd.cleanedName !== businessName) businessName = sd.cleanedName;
      if (!website && sd.domain && !sd.nonOwnable) website = `https://${sd.domain}`;
    }
  }

  // 2b. Name dedup
  if (!matched && dedupStrategy !== "skip") {
    if (dedupStrategy === "strict") {
      const strictRow = await findStrictMatch(db, businessName);
      if (strictRow) matched = { row: strictRow, score: 1 };
    } else {
      const found = await findFuzzyMatch(db, businessName, vendorType);
      if (found) matched = { row: found.row, score: found.score };
    }
    if (matched) matchBasis = "name";

    if (matched) {
      try {
        const canonical = await resolveRedirectChain(db, matched.row);
        matched = { row: canonical, score: matched.score };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }

  // OPE-1724 — an unattended writer never links the NATIONAL umbrella row.
  if (matched && input.refuseNationalMatch) {
    const [r] = await db
      .select({ role: vendors.role })
      .from(vendors)
      .where(eq(vendors.id, matched.row.id))
      .limit(1);
    if (r?.role === "NATIONAL") {
      return {
        ok: false,
        code: "national_row",
        error: `Not written: "${matched.row.businessName}" is a NATIONAL umbrella row. Link the regional affiliate for the event's state by hand.`,
      };
    }
  }

  // ── OPE-714: a discarded `type` leaves a receipt ─────────────────────────
  //
  // `type` is applied ONLY on create. On a dedup match the caller's value is
  // dropped and the tool returns ok — and the caller has just read the vendor's
  // own category off the organizer's page, the best evidence available.
  //
  // Not overwriting is the right DEFAULT: a link call must not be able to
  // clobber a curated field merely by mentioning a vendor. The defect is that
  // there was no other path, so the rail with the evidence could not write it
  // and no rail that could write it had the evidence. Six live rows were met
  // and re-discarded in a single 2026-08-31 drain — `Fine Fettle` stored as
  // "Home Improvement" (a cannabis dispensary), `Cutco` as "RV Accessories".
  //
  // So the value is preserved as a PENDING proposal rather than applied. The
  // silent loss becomes a reviewable one; nothing is overwritten; a reviewer can
  // drain or ignore the queue. `vendor_enrichment_candidates` already carries a
  // partial unique on (vendor, field) WHERE decision='pending', so the fiftieth
  // drain to meet Cutco does not create a fiftieth row.
  // OPE-1113 — a case- or plural-only difference is the same category, not a
  // disagreement. "Fine Craft" vs "Craft" still differs and is still staged.
  if (matched && vendorType && !sameVendorType(matched.row.vendorType, vendorType)) {
    try {
      await db
        .insert(vendorEnrichmentCandidates)
        .values({
          vendorId: matched.row.id,
          jobRunId: `roster-link-${crypto.randomUUID()}`,
          proposedField: "vendor_type",
          currentValue: matched.row.vendorType ?? null,
          proposedValue: vendorType,
          // The organizer's page when the event has one; otherwise our own event
          // record, which is where the claim demonstrably came from. Never a
          // fabricated URL — the column is how a reviewer retraces the claim.
          sourceUrl: event.sourceUrl ?? `${SITE_URL}/events/${event.slug}`,
          extractionMethod: "roster-link",
          confidence: 0,
          flags: JSON.stringify(["type_disagreement"]),
          createdAt: new Date(),
        })
        // A pending proposal for this (vendor, field) already exists. That is
        // the normal case on a re-drain and is not an error.
        .onConflictDoNothing();
    } catch {
      // Best-effort by design: the link is the caller's actual request, and a
      // receipt failing must not fail it. A dropped receipt returns us to
      // today's behaviour, which is the floor, not a regression.
    }
  }

  let vendorId: string;
  let vendorSlug: Slug;
  let wasCreated = false;
  /** OPE-1094 — what the create branch actually stored, for the result. */
  let createdLoc: { city: string | null; state: string | null } = { city: null, state: null };
  const matchedExisting = matched
    ? { name: matched.row.businessName, similarity_score: matched.score }
    : null;

  // 3. Create new vendor if no match
  if (matched) {
    vendorId = matched.row.id;
    vendorSlug = matched.row.slug;
  } else {
    const created = await createVendorRow(
      db,
      {
        businessName,
        vendorType,
        sellsCategory: routed.values.sellsCategory ?? null,
        businessSector: routed.values.businessSector ?? null,
        vendorIdentity: routed.values.vendorIdentity ?? null,
        description,
        productsJson: mergeProductsJson(
          productsClean ? JSON.stringify(productsClean) : "[]",
          routed.productsToAdd
        ),
        website,
        contactEmail: input.contactEmail ?? null,
        contactPhone: input.contactPhone ?? null,
        logoUrl: input.logoUrl ?? null,
        city: input.city,
        state: input.state,
        location: input.location,
      },
      deps
    );
    if (!created.ok) return created;
    vendorId = created.vendorId;
    createdLoc = { city: created.city, state: created.state };
    vendorSlug = created.vendorSlug;
    wasCreated = true;
  }

  // 4. UPSERT event_vendors (K18 — validate optional per-occurrence scoping first)
  const eventDayId = input.eventDayId ?? null;
  if (eventDayId !== null) {
    const dayRows = await db
      .select({ id: eventDays.id, eventId: eventDays.eventId })
      .from(eventDays)
      .where(eq(eventDays.id, eventDayId))
      .limit(1);
    if (dayRows.length === 0) {
      return { ok: false, error: `event_day_id not found: ${eventDayId}` };
    }
    if (dayRows[0].eventId !== input.eventId) {
      return {
        ok: false,
        error: `event_day_id ${eventDayId} belongs to event ${dayRows[0].eventId}, not ${input.eventId}. Cross-event scoping is not allowed.`,
      };
    }
  }

  const linkRows = await db
    .select({
      id: eventVendors.id,
      status: eventVendors.status,
      paymentStatus: eventVendors.paymentStatus,
      participationType: eventVendors.participationType,
    })
    .from(eventVendors)
    .where(
      and(
        eq(eventVendors.eventId, input.eventId),
        eq(eventVendors.vendorId, vendorId),
        eventDayId === null
          ? isNull(eventVendors.eventDayId)
          : eq(eventVendors.eventDayId, eventDayId)
      )
    )
    .limit(1);

  let wasLinked = false;
  let wasAlreadyLinked = false;
  let statusChanged = false;
  let eventVendorRowId: string;

  if (linkRows.length === 0) {
    eventVendorRowId = crypto.randomUUID();
    await db.insert(eventVendors).values({
      id: eventVendorRowId,
      eventId: input.eventId,
      vendorId,
      status,
      paymentStatus,
      participationType,
      boothInfo: input.boothInfo ?? null,
      eventDayId,
      // OPE-316 — defaults true; false records participation without showing it.
      publicVisible: input.publicVisible ?? true,
    });
    wasLinked = true;
  } else {
    const existing = linkRows[0];
    eventVendorRowId = existing.id;
    wasAlreadyLinked = true;

    const updates: Record<string, unknown> = {};
    if (status !== existing.status) {
      const allowed = VENDOR_STATUS_TRANSITIONS[existing.status as EventVendorStatus];
      if (!allowed || !allowed.includes(status)) {
        return {
          ok: false,
          error: `Invalid transition: ${existing.status} → ${status}. Allowed from ${existing.status}: ${(allowed || []).join(", ") || "none"}.`,
        };
      }
      updates.status = status;
      // OPE-1807 — decision time, read by the app's promoter-stats.ts. Status
      // changes only: a booth or payment edit is not a decision.
      updates.updatedAt = new Date();
      statusChanged = true;
    }
    // Only update payment/participation when EXPLICITLY provided and different,
    // so a no-op call doesn't generate a phantom UPDATE with a defaulted value.
    if (input.paymentStatus !== undefined && input.paymentStatus !== existing.paymentStatus) {
      updates.paymentStatus = input.paymentStatus;
    }
    if (
      input.participationType !== undefined &&
      input.participationType !== existing.participationType
    ) {
      updates.participationType = input.participationType;
    }
    if (input.boothInfo !== undefined) updates.boothInfo = input.boothInfo;

    if (Object.keys(updates).length > 0) {
      await db.update(eventVendors).set(updates).where(eq(eventVendors.id, existing.id));
    }
  }

  // 5. Audit log
  await db.insert(adminActions).values({
    action: "event_vendor.create_or_link",
    actorUserId: deps.actorUserId,
    targetType: "event_vendor",
    targetId: eventVendorRowId,
    payloadJson: JSON.stringify({
      event_id: input.eventId,
      vendor_id: vendorId,
      event_day_id: eventDayId,
      was_created: wasCreated,
      was_linked: wasLinked,
      was_already_linked: wasAlreadyLinked,
      status_changed: statusChanged,
      status,
      payment_status: paymentStatus,
      dedup_strategy: dedupStrategy,
      matched_existing: matchedExisting,
      match_basis: matchBasis,
      matched_domain: matchedDomain,
    }),
    createdAt: new Date(),
  });

  return {
    ok: true,
    vendorId,
    vendorSlug,
    eventSlug: event.slug,
    eventVendorRowId,
    wasCreated,
    wasLinked,
    wasAlreadyLinked,
    statusChanged,
    matchedExisting,
    matchBasis,
    matchedDomain,
    linkIsPublic: (wasLinked || statusChanged) && PUBLIC_VENDOR_SET.has(status),
    // OPE-1094 — only meaningful on a create; the match branch leaves the
    // existing row's location alone (see the scope-3 note on the ticket).
    ...(wasCreated && { createdCity: createdLoc.city, createdState: createdLoc.state }),
  };
}

export {
  extractSignDomain,
  normalizeSignDomain,
  resolveVendorByDomain,
  resolveVendorBySignDomain,
  type DomainVendorMatch,
  type SignDomain,
} from "./sign-domain";

export {
  CATEGORY_MAX_CHARS,
  CATEGORY_MAX_WORDS,
  isDescriptiveVendorType,
  mergeProductsJson,
  routeVendorTypeForWrite,
  routeCategoryForWrite,
  routeVendorCategoriesForWrite,
  resolveCategoryForWrite,
  type RoutedVendorType,
  type VendorCategoryColumn,
  VENDOR_TYPE_ALIASES,
  pickVendorTypeSpelling,
  resolveVendorTypeForWrite,
  sameVendorType,
  vendorTypeFoldKey,
  vendorTypeKey,
} from "./vendor-type";
