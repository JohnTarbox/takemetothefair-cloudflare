/**
 * Shared utility helpers used by both the main app and the MCP server.
 *
 * All exports here are pure functions, no I/O, no side effects. The package
 * deliberately stays minimal — anything app-specific (UI helpers, query
 * builders, validation) lives elsewhere.
 */

import slugify from "slugify";

/**
 * Decode common HTML entities in user-supplied text.
 *
 * Used at the validation-schema boundary so dedup matching, slug generation,
 * and storage all see literal characters even when callers send entity-
 * encoded text (e.g. `&amp;` from agents posting form data). Without this,
 * an MCP tool posting "Earth Expo &amp; Convention Center" would not dedup
 * against the existing "Earth Expo & Convention Center" row.
 *
 * Single source of truth — the previous local copy at
 * src/lib/url-import/html-parser.ts was deleted in favour of this map. Maps
 * to proper Unicode characters (e.g. `&copy;` → `©`, not `(c)`) — accurate
 * for storage and dedup, fine for downstream AI processing.
 *
 * Skip for URL fields (URL-encoded `&` is meaningful in query strings),
 * email/phone/state codes, enum values, and FK ids.
 */
const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&nbsp;": " ",
  // Typographic
  "&ndash;": "–",
  "&mdash;": "—",
  "&hellip;": "…",
  "&bull;": "•",
  "&middot;": "·",
  // Angle quotes — K22 (2026-06-13): mainemade.com listing previews end in
  // "Read more »" encoded as `&raquo;`, which survived the old map and rendered
  // literally on event pages.
  "&laquo;": "«",
  "&raquo;": "»",
  "&ldquo;": "“",
  "&rdquo;": "”",
  "&lsquo;": "‘",
  "&rsquo;": "’",
  // Symbol
  "&copy;": "©",
  "&reg;": "®",
  "&trade;": "™",
  // OPE-1107 — the newsletter's "Details &rarr;" / "Apply via organizer &rarr;"
  // links reached the text/plain part raw; the map had no arrows.
  "&rarr;": "→",
  "&larr;": "←",
};

export function decodeHtmlEntities(text: string): string {
  if (!text) return text;
  let decoded = text;
  for (const [entity, char] of Object.entries(HTML_ENTITIES)) {
    decoded = decoded.replace(new RegExp(entity, "g"), char);
  }
  // Numeric entities (decimal + hex). Covers everything not in the named map.
  decoded = decoded.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)));
  decoded = decoded.replace(/&#x([0-9a-fA-F]+);/g, (_, code) =>
    String.fromCharCode(parseInt(code, 16))
  );
  return decoded;
}

/**
 * Clean a scraped/aggregated event description for storage.
 *
 * K22 (2026-06-13): mainemade.com — and listing aggregators generally — hand
 * back a *preview snippet* that is HTML-entity-encoded and truncated with a
 * "… Read more »" tail. Stored verbatim, users saw literal `&#8217;` /
 * `&hellip;` and a dangling "Read more »" on the public event page (17 events
 * found via an encoding sweep). This:
 *   1. decodes HTML entities (incl. `&raquo;` after the map fix above), and
 *   2. strips the trailing "… Read more »" truncation tail and its leading
 *      ellipsis, then collapses whitespace.
 *
 * Apply at EVERY ingest path that stores a scraped description — JSON-LD, other
 * aggregators, future sources (per the brief: generalize, don't fix one
 * source). Pure + idempotent, so double-application across the scraper and the
 * persistence boundary is harmless.
 */
export function sanitizeScrapedDescription(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = decodeHtmlEntities(raw);
  // Trailing truncation tail: optional leading ellipsis/space (NOT a period —
  // we keep a legit sentence-ending "." before "Read More"), then "Read more",
  // then an optional » / >> chevron, anchored to end of string.
  s = s.replace(/[\s…]*\bread\s+more\b\s*(?:»|>>)?\s*$/i, "");
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Strip stray tool-call envelope markup from free-text user fields.
 *
 * When an LLM constructs a tool-call payload, it occasionally hallucinates a
 * closing envelope tag inside an argument string. The first observed case
 * (Laconia Pumpkin Festival, 2026-05-05) had a description containing literal
 * `</description>\n</invoke>` text. We sanitize at the schema boundary so the
 * tag artifacts never reach storage, regardless of which agent harness is
 * used.
 *
 * Conservative whitelist: strips only the specific tag families known to leak
 * from agent harnesses (Anthropic `antml:*`, OpenAI/MCP `invoke`/`function_calls`/
 * `parameter`, plus stray `</description>` and `</function>`). A user writing
 * "she said <em>amazing</em>" or "1 < 2" passes through unchanged.
 *
 * Apply via `.transform(stripToolCallMarkup)` in Zod schemas, AFTER
 * `decodeHtmlEntities` so encoded variants (`&lt;/invoke&gt;`) decode first.
 */
const TOOL_CALL_TAG_PATTERNS: RegExp[] = [
  /<\/?antml:[a-z_]+(?:\s[^>]*)?>/gi,
  /<\/?function_calls\s*>/gi,
  /<\/?invoke(?:\s[^>]*)?>/gi,
  /<\/?parameter(?:\s[^>]*)?>/gi,
  /<\/?function(?:\s[^>]*)?>/gi,
  /<\/description\s*>/gi,
];

export function stripToolCallMarkup(text: string): string {
  if (!text) return text;
  let cleaned = text;
  for (const pattern of TOOL_CALL_TAG_PATTERNS) {
    cleaned = cleaned.replace(pattern, "");
  }
  // Collapse the whitespace that often surrounds stripped tags (e.g. the
  // trailing `\n` after `</description>`) so we don't leave weird gaps.
  cleaned = cleaned.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  return cleaned.trim();
}

/**
 * Composed sanitizer for free-text user input. Use at every Zod schema
 * boundary that accepts prose (names, descriptions, titles). Decodes HTML
 * entities first, then strips tool-call envelope artifacts. Both are
 * idempotent on clean input, so applying this everywhere is safe.
 */
export function sanitizeProse(text: string): string {
  return stripToolCallMarkup(decodeHtmlEntities(text));
}

/**
 * Branded slug type. A `Slug` is a `string` that has been through THE canonical
 * slug generator, `createSlug` — never a raw user-supplied or hand-written
 * string.
 *
 * OPE-659 — this comment used to read "one of the canonical slug generators
 * (createSlug or createSlugFromName)", which blessed as canonical the very
 * function whose output format produced the divergence the brand exists to
 * prevent: `createSlugFromName("Dave's World")` is `dave-s-world`, and prod
 * stores exactly that. Because it returned `Slug`, layers 1 and 2 of the #120
 * defense (typed producers, typed storage) would have accepted its output into
 * a slug column without complaint. It now returns a plain `string`, so they
 * cannot. Nothing was exploiting the hole — both artifacts still type-check —
 * but "unexploited" is not "closed". The brand prevents accidental
 * mixing of "string-shaped values that happen to look slug-like" with
 * "actual normalized slugs," which silently caused duplicate venue rows
 * in production (issue #120).
 *
 * At the boundary (URL params, request bodies), use `unsafeSlug()` to assert
 * a string is already slug-shaped. This is intentionally an explicit cast —
 * the call site is the right place to think about whether the value really
 * came from a canonical generator.
 */
export type Slug = string & { readonly __brand: unique symbol };

/**
 * Boundary cast for strings that arrive in slug shape from outside the
 * type system (Next.js URL params, JSON request bodies, D1 SELECT results
 * pre-migration). Trust-but-name: by writing `unsafeSlug(x)` you're
 * declaring "I know x is a canonical slug." Searchable so audits can list
 * every assumption.
 */
export function unsafeSlug(s: string): Slug {
  return s as Slug;
}

/**
 * Append a suffix to an existing Slug while preserving the brand. Used by
 * collision-resolution loops that build `${slug}-${n}` or `${slug}-${city}`.
 * Hyphen and digits are valid slug characters, so the result is still a
 * canonical slug provided `slug` is and `segment` is slug-safe.
 */
export function appendSlugSegment(slug: Slug, segment: Slug | string | number): Slug {
  return `${slug}-${segment}` as Slug;
}

/** How many candidates a slug-collision loop will try before giving up. */
export const SLUG_CANDIDATE_ATTEMPTS = 50;

/**
 * The candidate slugs to try, in order, when `base` is already taken.
 *
 * OPE-665 — there were FOUR live collision strategies for the same entity:
 *
 *   numeric suffix   src/lib/venue-minting.ts:191      "-2", "-3", …
 *   city suffix      src/app/api/admin/import/route.ts  "-rangeley"
 *   state suffix     src/app/api/admin/import/route.ts  "-me"
 *   random uuid8     both of the above, as a fallback   "-a3f9c210"
 *
 * so the URL a venue got depended on which code path happened to create it.
 * The numeric suffix wins, for three reasons:
 *
 *   1. `slug-quality-drift` (src/lib/recommendations/rules/) already flags
 *      city/state suffixes as drift — "bloats the URL without earning CTR".
 *      One part of the codebase was flagging what another was minting.
 *   2. City and state can be absent, which is exactly why both of those paths
 *      needed a random-uuid fallback. A random slug is the worst outcome
 *      available: permanently opaque, and NOT DETERMINISTIC — the same import
 *      retried produces a different URL.
 *   3. It is the strategy in `venue-minting.ts`, the newest of the three and
 *      the only one with guards and tests (OPE-541).
 *
 * Deliberately a generator, not a "pick a suffix then check once" helper. The
 * old shape checked its FIRST candidate, then appended a uuid if that clashed —
 * so the value that actually reached the insert was the one nobody verified.
 * A caller iterating this cannot make that mistake: it probes the candidate it
 * is about to use, every time.
 *
 * Bounded on purpose. An unbounded loop against a UNIQUE column is a hang, and
 * a caller that exhausts the sequence should refuse rather than invent a slug.
 */
export function* slugCandidates(
  base: Slug,
  maxAttempts: number = SLUG_CANDIDATE_ATTEMPTS
): Generator<Slug> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    yield attempt === 0 ? base : appendSlugSegment(base, attempt + 1);
  }
}

/**
 * Canonical slug generator, backed by the `slugify` library. Use for new
 * slugs everywhere — venue, vendor, promoter, blog post slugs.
 *
 * `strict: true` removes special characters; `lower: true` is self-explanatory;
 * `trim: true` strips leading/trailing whitespace. Handles Unicode correctly
 * (e.g. accented Latin characters fold to ASCII; non-Latin scripts get
 * transliterated where possible).
 */
export function createSlug(text: string): Slug {
  return slugify(text, {
    lower: true,
    strict: true,
    trim: true,
  }) as Slug;
}

/**
 * Legacy naive slug generator. Used by scrapers (`src/lib/scrapers/*.ts`)
 * to produce stable `sourceId` values from scraped event names.
 *
 * Kept distinct from the canonical `createSlug` because changing the
 * algorithm would change the sourceId for any event with non-ASCII
 * characters in its name, causing the next sync to re-import existing
 * events as "new" rows. The cost of unifying outweighs the benefit.
 *
 * Do NOT use this for new slug generation — use `createSlug`.
 */
/**
 * OPE-647 — the slug-shaped form of a SEARCH QUERY, for matching `slug`.
 *
 * A vendor named `aéhkō` could not be found by anyone typing `aehko`, which
 * includes the owner: she searched her own business 16 minutes after creating
 * it, got 0 results, concluded the profile was broken, and emailed support. Her
 * data was never lost — only unfindable by the spelling her keyboard produces.
 *
 * SQLite cannot fix this on the stored side: its `LIKE`, `lower()` and
 * `upper()` are ASCII-only, so `é` and `ō` never fold. But the `slug` column
 * ALREADY holds the transliterated ASCII form (`aehko`), written by
 * `createSlug` at insert. So folding the QUERY through the same function and
 * matching it against `slug` closes both directions with no schema change, no
 * backfill, and no stored-normalized column:
 *
 *     "aehko"  -> createSlug -> "aehko"  -> matches slug        ✅ (was 0 results)
 *     "aéhkō"  -> createSlug -> "aehko"  -> matches slug        ✅
 *     "aéhkō"                            -> matches business_name (unchanged)
 *
 * It handles multi-word queries too, because both sides go through the same
 * slugifier: `"Café Crème"` -> `cafe-creme`, which is exactly what the column
 * stores. A raw diacritic-fold would produce `"cafe creme"` and miss the dash.
 *
 * Returns null when the query slugifies to nothing (punctuation only), so
 * callers can omit the clause rather than match everything.
 *
 * ⚠️ Do NOT "fix" this family by rewriting stored `business_name` values to
 * ASCII. Their name is `aéhkō`; the display is correct and the SEARCH is what
 * was wrong.
 */
export function searchSlugForm(query: string): string | null {
  const slug = createSlug(query);
  return slug.length > 0 ? (slug as string) : null;
}

/**
 * NOT a slug generator, despite the name. Do NOT use this for a slug.
 *
 * OPE-659 — scope item 4 asked whether this should be deleted as an attractive
 * nuisance. It must not be: four scrapers call it, and none of them for a slug.
 * They call it for `events.source_id` —
 *
 *   src/lib/scrapers/mafa.ts:152
 *   src/lib/scrapers/vtnhfairs.ts:215
 *   src/lib/scrapers/joycescraftshows.ts:245
 *   src/lib/scrapers/newenglandcraftfairs.ts:191
 *
 * — the STABLE EXTERNAL IDENTIFIER used to recognise an event we have already
 * imported from that source. Its value is precisely that it never changes.
 * "Improving" the algorithm would give every previously-imported event a new
 * source_id, so the next scrape would match nothing and re-create the entire
 * catalogue as duplicates. The sibling test calls it "legacy, scraper-stable"
 * for that reason. Leave the algorithm alone, forever.
 *
 * What DID change (OPE-659): the return type, `Slug` -> `string`. It has no
 * runtime effect and does not touch the algorithm; it stops the type system
 * accepting this output into a slug column, which it previously did.
 *
 * For a slug, use `createSlug`.
 */
export function createSlugFromName(name: string): string {
  return (
    name
      .toLowerCase()
      // eslint-disable-next-line no-restricted-syntax -- canonical legacy implementation; this is the one place the regex chain is intentional.
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") as Slug
  );
}

// ---------------------------------------------------------------------------
// Money — single conversion-site convention
// ---------------------------------------------------------------------------
//
// All monetary columns are stored as INTEGER cents (post-migrations 0044 +
// 0048). These two helpers are the ONLY allowed conversion sites between
// dollars and cents; if you find yourself writing `something / 100` or
// `something * 100` outside them, you've reintroduced the precision-loss
// drift the migrations eliminated. See project_money_storage_convention
// in /home/wa1kli/.claude/projects/.../memory/.

/**
 * Convert dollars (form input or MCP free-text) to integer cents (storage).
 * Use at the API/MCP boundary when accepting price input from validation
 * schemas that still parse as dollars.
 *
 * Accepts the broader `unknown` shape so the same helper covers both:
 *   - typed callers that pass `number | null | undefined`, and
 *   - MCP/JSON callers that may pass numeric strings
 * Non-finite inputs (NaN, Infinity, non-numeric strings) → null.
 */
export function dollarsToCents(dollars: unknown): number | null {
  if (dollars == null) return null;
  const n = typeof dollars === "number" ? dollars : Number(dollars);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

/**
 * The inverse of `dollarsToCents` — integer cents back to a dollar number.
 *
 * Added for OPE-534, where `get_event_details_admin` began returning the
 * price/fee columns it had been omitting. It lives here rather than at the
 * call site so the round trip is defined in ONE place: a reader that divided
 * by 100 locally while the writer multiplied here is how a money convention
 * quietly develops two halves that disagree.
 *
 * Null in, null out — a missing fee is not zero, and rendering it as 0 would
 * assert "free" about a row nobody has priced.
 */
export function centsToDollars(cents: number | null | undefined): number | null {
  if (cents == null || !Number.isFinite(cents)) return null;
  return cents / 100;
}

/**
 * Format a price range stored as integer cents. Drops trailing `.00` for
 * whole-dollar amounts (e.g. "$25" not "$25.00"); renders cents when
 * present ("$10.50").
 *
 * UX contract:
 *   - Both null/undefined → "Price TBD" (caller has no data — distinct from
 *     "free", since silently displaying a paid event as "Free" is a worse
 *     failure mode than admitting we don't know).
 *   - {min:0, max:0} or {min:0, max:null} → "Free" (explicitly free).
 *   - {min:0, max:10} → "Up to $10" (free entry possible up to $10),
 *     not "$0 - $10".
 *
 * Separator is " - " (ASCII hyphen-with-spaces) for browser/email/JSON
 * compatibility — narrower than the typographic en-dash but renders
 * identically across every consumer of this library.
 */
// ---------------------------------------------------------------------------
// Completeness scoring (§10.2). Pure scorers shared between main app and MCP.
// Stateful recompute helpers (post-write DB UPDATEs) live in
// src/lib/completeness.ts because they take a Drizzle DB handle.
// ---------------------------------------------------------------------------

/**
 * §10.2 sitemap quality gate threshold. Entries with completeness < 40 are
 * excluded from /sitemap.xml.
 */
export const SITEMAP_MIN_COMPLETENESS = 40;

export type VendorScoreInput = {
  description: string | null;
  logoUrl: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  website: string | null;
  vendorType: string | null;
  products: string | null;
  claimed: boolean | null;
};

export type EventScoreInput = {
  description: string | null;
  startDate: Date | null;
  endDate: Date | null;
  venueId: string | null;
  isStatewide: boolean | null;
  categories: string | null;
  imageUrl: string | null;
  ticketPriceMinCents: number | null;
  ticketPriceMaxCents: number | null;
};

function scoreNonEmpty(s: string | null | undefined): boolean {
  return typeof s === "string" && s.trim().length > 0;
}

function scoreNonEmptyJsonArray(s: string | null | undefined): boolean {
  if (!scoreNonEmpty(s)) return false;
  if (s === "[]") return false;
  try {
    const parsed = JSON.parse(s as string);
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

/**
 * Vendor completeness rubric (sums to 100):
 *   description 30 | logo 15 | phone-or-email 10 | website 10
 *   vendor_type 15 | products 10 | claimed 10
 */
export function computeVendorCompletenessScore(v: VendorScoreInput): number {
  let score = 0;
  if (scoreNonEmpty(v.description)) score += 30;
  if (scoreNonEmpty(v.logoUrl)) score += 15;
  if (scoreNonEmpty(v.contactPhone) || scoreNonEmpty(v.contactEmail)) score += 10;
  if (scoreNonEmpty(v.website)) score += 10;
  if (scoreNonEmpty(v.vendorType)) score += 15;
  if (scoreNonEmptyJsonArray(v.products)) score += 10;
  if (v.claimed === true) score += 10;
  return score;
}

/**
 * Event completeness rubric (sums to 100):
 *   description 30 | start+end 20 | venue-or-statewide 15
 *   categories 15 | image 10 | price min-or-max 10
 */
export function computeEventCompletenessScore(e: EventScoreInput): number {
  let score = 0;
  if (scoreNonEmpty(e.description)) score += 30;
  if (e.startDate && e.endDate) score += 20;
  if (e.venueId !== null || e.isStatewide === true) score += 15;
  if (scoreNonEmptyJsonArray(e.categories)) score += 15;
  if (scoreNonEmpty(e.imageUrl)) score += 10;
  if (e.ticketPriceMinCents !== null || e.ticketPriceMaxCents !== null) score += 10;
  return score;
}

export * from "./ai-to-markdown";
export * from "./unfetchable-source";
export * from "./duplicates";
export * from "./dedup-stages";

export function formatPrice(minCents?: number | null, maxCents?: number | null): string {
  const renderOne = (cents: number) => {
    const dollars = cents / 100;
    return dollars % 1 === 0 ? `$${dollars}` : `$${dollars.toFixed(2)}`;
  };
  // Distinguish "no data" from "explicitly free" — `!0` is truthy, so the
  // existing falsy-collapse below would otherwise render unset prices as "Free".
  if (minCents == null && maxCents == null) return "Price TBD";
  const min = !minCents ? null : minCents;
  const max = !maxCents ? null : maxCents;
  if (min == null && max == null) return "Free";
  if (min === max || max == null) return renderOne(min!);
  if (min == null) return `Up to ${renderOne(max)}`;
  return `${renderOne(min)} - ${renderOne(max)}`;
}

// Pre-ingest date-quality gates — pure-function helpers shared by main app
// ingest paths and the MCP server's vendor.suggest_event tool.
export * from "./event-date-gates";

// Source-tier classifier for B5 dedup enrichment. Pure-function helper
// consumed by the main app and the MCP inbound-email workflow.
export * from "./source-tier";
export * from "./venue-location";

// Blog FAQ source classifier — shared between main app and MCP server so
// both surfaces agree on which source (column / markdown / none) is driving
// a post's FAQPage JSON-LD emission. See CLAUDE.md "Blog FAQ schema".
export * from "./blog-faq-source";
export * from "./blog-faq-coherence";

// Source provenance classifier — splits the historically-overloaded
// events.source_name into source_domain + ingestion_method so per-source
// reliability scoring can read clean columns rather than parse free-form
// labels at query time. Analyst backlog Item 1 (2026-05-26).
export * from "./source-classification";
export * from "./source-state";
export * from "./former-venue";
export * from "./dates-confirmed-gate";
export * from "./non-source-url";
// OPE-411 — ingest-time sanity checks for user-supplied submissions. Shared
// because BOTH the app route and the MCP suggest_event tool create events from
// them, and a validator wired into one of two parallel paths gets bypassed.
export * from "./submission-sanitize";
// OPE-368 (R4) — shared refusal behaviour for the EMAIL_REPLY_ENABLED gate,
// used by BOTH the MCP tool and the admin route so they cannot drift.
export * from "./pending-reply";

// Venue-name ingest helper (DQ2 — backlog row, 2026-06-04). Coerces
// address-as-name at write time on every venue-create path so the public
// venues directory never accrues another "18 Spring Street" name.
export * from "./venue-name";

// A3 (Dev backlog 2026-06-05): canonical noon-UTC normalizer for
// date-only event ingests. Promoted from src/lib/event-dates.ts so the
// MCP Worker's update_event / suggest_event tools can wire through the
// same anchor as the email pipeline. 5 main-app ingest paths bypassed
// this convention pre-A3.
export * from "./event-dates";

// EH2.1 (2026-06-09): vendor display resolution + alias chain. Relocated
// from src/lib/vendor-hierarchy.ts so the MCP server's vendor-returning
// tools (search_vendors / list_event_vendors / list_event_vendors_admin /
// get_vendor_details) can compute a resolved display_name alongside the
// raw business_name, matching the public render layer.
export * from "./vendor-hierarchy";

// EH2.1 (2026-06-09): displayVendorName() — the render-time helper that
// composes resolveAlias + resolveVendorDisplay into a single resolved
// string. Mirrors the displayVenueName sweep from PR #296/#298.
export * from "./vendor-display";

// OPE-1111 (2026-09-22): the vendor gallery's pure half, shared so the web
// page and get_vendor_details cannot disagree about what is in a gallery.
export * from "./vendor-gallery";

// OPE-1398 (2026-10-16): the one rule for showing a vendor's street address
// publicly (hidden by default for self-signup vendors; city/state stay).
export * from "./vendor-public-address";

// OPE-1112 (2026-09-22): "is this a link to an image?" — shared by the
// self-service form, the profile API and update_vendor, so a page URL cannot
// enter logo_url through whichever writer nobody remembered to guard.
export * from "./image-url";

// Hardening (2026-06-10): constant-time secret comparison, shared by the
// main app and the MCP Worker so both verify INTERNAL_API_KEY /
// CLAUDE_READONLY_TOKEN against the same audited implementation.
export * from "./timing-safe-equal";
// OPE-1758: INTERNAL_API_KEY accept/send rules for zero-downtime rotation.
export * from "./internal-key";
export * from "./password-hash";

// SYN1 (2026-06-12): push-on-change syndication policy — mirrored-field gate +
// snapshot shape, shared by the five mutation write-paths and SYN2 batch-read.
export * from "./syndication-outbox";

// K27 (2026-06-15): recurrence-rule parser + next-occurrence date math, shared
// by the MCP auto-rollover sweep (and available to the main app for display).
export * from "./recurrence";

// EH3 P3.3 (2026-06-22): discovery match-to-series routing decision. Shared so
// the MCP server's suggest_event ingest path can import it.
export * from "./discovery-routing";

// OPE-244 (2026-07-18): the ingest gate — a venue-less non-statewide event can't
// reach APPROVED (it would have no derivable Event.location). Shared by the admin
// approve route and the MCP update_event_status tool so the invariant is single-source.
export * from "./event-approval-gate";
export * from "./event-merged-tombstone-gate";
export * from "./venue-city-plausibility";
export * from "./venue-pin-sanity";

// OPE-241 (2026-07-17): D1 100-bound-param cap remedy — chunkIds/chunkedInArray
// for `inArray()` lists that scale with row count. Shared because the cap bites
// the main app and the MCP Worker identically; scripts/check-d1-inarray-params.ts
// treats these as the sanctioned safe form.
export * from "./chunk-in-array";

// K36 (2026-06-25): stateless one-click unsubscribe tokens. Shared so the MCP
// Worker (footer render) and the main app (/unsubscribe verify) agree.
export * from "./email-unsubscribe";
// OPE-864 — opaque (sealed) unsubscribe claims; see unsubscribe-seal.ts.
export * from "./unsubscribe-seal";

// OPE-47 (2026-07): single source of truth for date contiguity. Shared so the
// "Daily:" display label (DailyScheduleDisplay) and every ingest path that sets
// events.discontinuous_dates compute consecutiveness the same way — the flag is
// just `!areDatesContiguous(dates)`, so display and storage never disagree.
export * from "./date-contiguity";

// OPE-261 (2026-07-20): operator-alert recipient lists. Shared because the
// stale-red digest crosses BOTH deploy artifacts — the main app enqueues it and
// the MCP Worker's cf-email consumer sends it — so a helper local to either one
// would leave the other splitting differently (or not at all).
export * from "./email-recipients";

// OPE-1379 (HARD8) — mask addresses in log context / console lines ("j***@domain").
export * from "./mask-email";

// OPE-365 (R1) — "does a human owe this person a response?" Pure so the
// decision can be replayed against real production rows without running the
// inbound Workflow.
export * from "./support-obligation";

// OPE-433 scope 4 — provenance for venues and event_days, the two tables that
// carry none and where the fabricated-fact defects actually cluster. Pure: it
// builds and filters citation rows; each codebase owns its own insert.
export * from "./entity-citation";

// OPE-433 scope 5 — venue and event_day writes must be answerable. Pure: it
// builds the audit payload and decides whether one is worth writing; each
// codebase owns its own insert into admin_actions.
export * from "./mutation-audit";

// OPE-294 — is an image ours or hotlinked from somebody else's CDN? Pure
// classification only: it never rewrites or re-hosts, because re-hosting may be
// MORE restricted than hotlinking and that read is John's.
export * from "./image-host";
export * from "./image-fetch";
export * from "./gsc-milestones";

/**
 * OPE-435 — the single decision for what `events.gate_flags` becomes after a
 * re-evaluation, shared by the main-app PATCH and the MCP `update_event` tool
 * so the two write paths cannot drift.
 */
export * from "./next-gate-flags";

// OPE-649 — shared with the MCP Worker; see the file header.
export * from "./placeholder-account";

// OPE-794 — vendor-capacity phrase classifier; shared with the MCP Worker.
export * from "./vendor-capacity";

// OPE-768 — inbound email thread resolution; shared with the MCP Worker.
export * from "./email-thread";

// OPE-837 — same-domain page discovery for the submit@ crawl, plus the two
// type-specific extractors it routes to (inline rosters, admission prices).
export * from "./page-crawl";
export * from "./inline-roster";
export * from "./admission-price";

// OPE-851 — the "Ask about this fair" mailto, shared so the inbound parser
// test can prove the URL it embeds actually reaches `parsed_url`.
export * from "./ask-about-event";
export * from "./promoter-dedup";
export * from "./email-providers";
// OPE-1330 — organizational domain (PSL-aware) + the one non-ownable-domain list.
export * from "./org-domain";
// OPE-1030 — error text with its cause chain, for every error_logs writer.
export * from "./describe-error";
export * from "./field-grounding";
// OPE-1061 — the four-state pet_friendly field: write gate + display rules.
export * from "./pet-policy";
export * from "./vendor-eligibility";
export * from "./event-documents";
export * from "./gsc-export-row-query";
// OPE-38/249/1295 — rule agreement + the promotable gate (dashboard AND live auto-apply).
export * from "./promoter-rule-agreement";
// OPE-1324 — the one occurrence URL builder/parser, shared by the app and the
// MCP Worker (which cannot import src/). See scripts/check-occurrence-paths.ts.
export * from "./edition-path";
// OPE-1341 — JPEG metadata strip, shared by the main app and the MCP Worker.
export * from "./jpeg-exif-strip";
export * from "./safe-href";
// OPE-1392 — newsletter HTML allow-list sanitizer, the one quote-escaping HTML
// escape, and the one email-subject control-character strip. Shared by the
// main app and the MCP Worker.
export * from "./html-sanitize";
export * from "./html-escape";
export * from "./html-to-text";
export * from "./visitor-facts";
export * from "./email-subject";
// OPE-1396 (DUP6) — vendor-joins-event rule, shared by the app routes and MCP apply_to_event.
export * from "./vendor-application-rules";
// OPE-1393 — an operator edit to a scraper-synced field turns sync off (app + MCP).
export * from "./scraper-sync-lock";
// OPE-1512 — "vendors wanted" call: category-list normalizer + is-current rule (app + MCP).
export * from "./vendor-call";
// OPE-1550 — name a refused image format (JPEG XL first) so no refusal is anonymous.
export * from "./unsupported-image-format";
// OPE-1697 — Snap: when more than one same-day fair is close by, never auto-pick (page + MCP guard).
export * from "./snap-event-choice";
export * from "./venue-mint-policy";
export * from "./test-submission-metrics";
