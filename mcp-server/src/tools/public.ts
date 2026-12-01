import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadVenueHistory } from "../venues/history.js";
import { eq, and, or, gte, lte, inArray, isNull, sql, desc, asc } from "drizzle-orm";
import {
  events,
  eventNameVariants,
  venues,
  vendors,
  eventVendors,
  eventDays,
  promoters,
  eventSeries,
  eventSlugHistory,
  vendorPhotos,
  vendorSlugHistory,
  venueSlugHistory,
  venueNameVariants,
  promoterSlugHistory,
  // OPE-630 — LIKE-cap-safe substring predicate, shared with the Next.js app.
  containsCI,
  nameOrSlugContains,
} from "../schema.js";
import {
  vendorLinkIsPublicallyVisible,
  rotationCdnOption,
  upcomingEndPredicate,
  VENDOR_PROGRAM_KEYS,
} from "@takemetothefair/db-schema";
import { PRIMARY_AUDIENCE, PUBLIC_ACCESS, EVENT_STATUS_VALUES } from "@takemetothefair/constants";
import {
  parseJsonArray,
  formatDateRange,
  formatPrice,
  fuzzyTokenScore,
  tokenize,
  PUBLIC_VENDOR_STATUSES,
  publicEventWhere,
  searchEventStatusWhere,
  jsonContent,
  unsafeSlug,
  searchEventStateWhere,
  vendorSearchWhere,
} from "../helpers.js";
import {
  displayVendorName,
  chunkIds,
  resolveVendorGallery,
  galleryDisplayText,
  type ParentDisplayInput,
  type VendorDisplayInput,
} from "@takemetothefair/utils";
import { logError } from "../logger.js";
import type { Db } from "../db.js";
import {
  ACTIVE_FROM_DESCRIPTION,
  ACTIVE_TO_DESCRIPTION,
  parseActiveWindow,
} from "./event-window.js";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { SQL } from "drizzle-orm";
import { occurrenceYear } from "@takemetothefair/utils";

/**
 * OPE-438 — walk a `*_slug_history` table to the current slug, mirroring what
 * the web routes in src/middleware.ts already do.
 *
 * Before this, an old slug 404'd on the MCP surface while the web route served
 * a 301. The two disagreed about whether a URL existed, and the MCP tool is the
 * one an agent reaches for — so the natural post-merge check ("does the old
 * slug resolve now?") returned "Event not found" and read as a FAILED merge,
 * which `merge_events`'s own success message tells the caller to run.
 *
 * Generic over the four history tables (event / vendor / venue / promoter):
 * they share an identical `oldSlug` / `newSlug` / `changedAt` shape, and fixing
 * only the event surface would leave three known-divergent siblings behind —
 * the one-of-N-paths trap.
 *
 * Same safety properties as the middleware walker, for the same reason: a merge
 * can chain slugs, and OPE-423 proved a cycle is reachable in production (a
 * resurrected tombstone left two history rows keyed through one slug). Hence
 * the `seen` set and the hop cap rather than trusting the data to be a clean
 * chain.
 *
 * Returns the terminal slug, or null when the input has no history.
 */
interface SlugHistoryTable {
  oldSlug: SQLiteColumn;
  newSlug: SQLiteColumn;
  changedAt: SQLiteColumn;
}

async function resolveSlugHistory(
  db: Db,
  table: SlugHistoryTable,
  requested: string
): Promise<string | null> {
  let cursor = requested;
  const seen = new Set<string>([cursor]);
  for (let hop = 0; hop < 5; hop++) {
    // `as never` on .from() is needed because the four history tables are
    // structurally identical but nominally distinct; the projection is then
    // read back through an explicit cast rather than Drizzle's inference.
    const rows = (await db
      .select({ newSlug: table.newSlug })
      .from(table as never)
      .where(eq(table.oldSlug, unsafeSlug(cursor)))
      .orderBy(desc(table.changedAt))
      .limit(1)) as Array<{ newSlug: string }>;
    const next = rows[0]?.newSlug;
    if (!next || seen.has(next)) break;
    cursor = next;
    seen.add(cursor);
  }
  return cursor === requested ? null : cursor;
}

export function registerPublicTools(server: McpServer, db: Db) {
  /**
   * OPE-630 — a thrown tool fault must be LOGGED and BRANCHABLE.
   *
   * Two separate failures, both real on 2026-08-30:
   *
   * 1. `error_logs` held ZERO `mcp:*` rows for the "LIKE or GLOB pattern too
   *    complex" family while `search_events` was actively throwing on it in
   *    production. Every logged row came from the Next.js app. MCP tool faults
   *    were not recorded anywhere, so the family was invisible on this lane and
   *    the ticket that found it had to be filed from a hand-run transcript.
   *
   * 2. `search_events` is what the discovery dedup passes call, and the skill's
   *    rule is "if ANY pass returns a hit → SKIP creation." A pass that THROWS
   *    returns no hit, so a crash is indistinguishable from "no duplicate
   *    exists" and the default behaviour on failure is to CREATE the duplicate.
   *    Dedup failed OPEN. A structured `error` field gives the caller something
   *    to branch on instead of an opaque thrown string.
   *
   * This is deliberately a wrapper and not a try/catch inside each handler:
   * the point is that it cannot be forgotten on the next tool added here.
   */
  function withFaultLog<A extends Record<string, unknown>, R>(
    toolName: string,
    handler: (params: A) => Promise<R>
  ): (params: A) => Promise<R> {
    return async (params: A) => {
      try {
        return await handler(params);
      } catch (err) {
        await logError(db, {
          message: `MCP tool ${toolName} threw`,
          error: err,
          source: `mcp:tool:${toolName}`,
          context: {
            tool: toolName,
            params,
            // Scope item 1 of OPE-630: capture the SHAPE that failed, so the
            // real threshold is measured next time rather than guessed. The
            // filed ticket guessed "4 tokens"; the actual cap is a 50-char
            // pattern, which is a length fact, not a count fact.
            query_length: typeof params.query === "string" ? params.query.length : null,
            fuzzy: params.fuzzy ?? null,
          },
        });
        // `as R` — the error branch returns a valid CallToolResult, but R is
        // inferred from the success branch so TS cannot see that. Generic-in,
        // generic-out is what keeps the SDK's exact result type at the call
        // site; widening the signature to `{content: unknown[]}` instead makes
        // every wrapped tool fail its `server.tool` overload.
        return {
          content: [
            jsonContent({
              error: "tool_failed",
              tool: toolName,
              message: err instanceof Error ? err.message : String(err),
            }),
          ],
          isError: true,
        } as R;
      }
    };
  }

  /**
   * OPE-517 — match a pattern against the event's name OR any of its recorded
   * name variants.
   *
   * Scope item 3 of the ticket, and it calls itself the criterion that matters:
   * "if search doesn't hit a variant as readily as the canonical name, the whole
   * feature is decorative." A variant nobody can search for is a row in a table.
   *
   * EXISTS rather than a JOIN, deliberately: an event with three variants must
   * return once, not three times, and a JOIN would need a DISTINCT that fights
   * the fuzzy scorer's ordering.
   */
  /**
   * OPE-593 — most query tokens that may reach the SQL candidate gate.
   *
   * See `docs/d1-statement-limits.md`. D1 caps expression tree depth at 100 and
   * each token costs ~2 levels, so this is a depth budget, not a relevance
   * choice. Raising it without re-reading that file risks the fifth cap.
   */
  const MAX_FUZZY_TOKENS = 24;

  /**
   * OPE-630 — takes a NEEDLE, not a LIKE pattern.
   *
   * It used to take `%...%` and hand it to `like()`, which throws
   * `LIKE or GLOB pattern too complex` once the pattern passes 50 characters
   * (measured on prod: 48 passes, 52 throws). `params.query` is free text, so
   * any event name over ~48 chars crashed the tool — and because this is the
   * predicate the discovery dedup passes call, a crash reads as "no duplicate
   * found" and the duplicate gets created. Dedup failed OPEN.
   *
   * `containsCI`/`instr()` has no pattern ceiling, so the error class is gone
   * rather than pushed further out.
   */
  function nameOrVariantContains(needle: string) {
    return or(
      containsCI(events.name, needle),
      sql`EXISTS (
      SELECT 1 FROM event_name_variants v
       WHERE v.event_id = ${events.id}
         AND instr(lower(v.variant), ${needle.toLowerCase()}) > 0
    )`
    );
  }

  // ── search_events ──────────────────────────────────────────────
  server.tool(
    "search_events",
    "Search events by name, category, state, venue, city, promoter, or date range. Supports fuzzy name matching to find events even when names differ slightly. Use venue_id or promoter_id to list all events for a specific venue or promoter. Returns up to 20 results.",
    {
      query: z
        .string()
        .optional()
        .describe("Search by event name (partial match, or fuzzy when fuzzy=true)"),
      fuzzy: z
        .boolean()
        .optional()
        .describe(
          "Enable fuzzy name matching (default false). Returns results sorted by match_score."
        ),
      category: z.string().optional().describe("Filter by category"),
      state: z
        .string()
        .optional()
        .describe(
          "Filter by state (2-letter code). Matches the venue's state, or the event's own " +
            "state_code when the event has no venue — so venue-less rows are not silently excluded."
        ),
      venue_id: z
        .string()
        .optional()
        .describe("Filter by venue ID (UUID) — returns all events at a specific venue"),
      venue_name: z
        .string()
        .optional()
        .describe("Search by venue name (partial match). Ignored if venue_id is provided."),
      city: z.string().optional().describe("Filter by venue city (partial match)"),
      promoter_id: z
        .string()
        .optional()
        .describe("Filter by promoter ID (UUID) — returns all events by a specific promoter"),
      start_after: z.string().optional().describe("Events starting after this date (YYYY-MM-DD)"),
      start_before: z.string().optional().describe("Events starting before this date (YYYY-MM-DD)"),
      active_from: z.string().optional().describe(ACTIVE_FROM_DESCRIPTION),
      active_to: z.string().optional().describe(ACTIVE_TO_DESCRIPTION),
      // TAX1 Phase 1 (2026-06-02) — audience / access filters.
      // Defaults aren't applied here; omitting either param skips
      // the filter so existing callers see no behavior change.
      primary_audience: z
        .enum(PRIMARY_AUDIENCE)
        .optional()
        .describe(
          "Filter by audience orientation. PUBLIC = general public; TRADE = industry / B2B; MEMBERS = association / club."
        ),
      public_access: z
        .enum(PUBLIC_ACCESS)
        .optional()
        .describe(
          "Filter by public-access policy. OPEN = anyone can attend (may still require ticket); CLOSED = restricted."
        ),
      // OPE-582 — opt into non-public statuses, for dedup callers only.
      //
      // The daily discovery task parks its own output as PENDING under the
      // `needs-enrichment` gate, and all three of its dedup passes run on this
      // tool. Filtered to APPROVED/TENTATIVE, every pass is blind to the exact
      // queue the task fills, so it re-discovers events it created itself —
      // twice confirmed (2026-08-22, 2026-08-26), each time caught only by
      // `suggest_event`'s `exact_url` guard, which does nothing when the same
      // event is found from a different URL.
      //
      // Opt-in rather than a change to `publicEventWhere()`: that helper also
      // guards get_event_details, get_vendor_events and the slug reads, where
      // returning a PENDING row would leak an unapproved event to a public
      // caller. The blindness is correct there and wrong only here.
      include_statuses: z
        .array(z.string())
        .optional()
        .describe(
          "Editorial statuses to include. Omit for the public default (APPROVED + TENTATIVE). Pass e.g. ['APPROVED','TENTATIVE','PENDING'] for dedup checks that must see the un-approved queue. Does NOT relax the lifecycle filter."
        ),
      limit: z.number().min(1).max(50).optional().describe("Max results (default 20)"),
      offset: z
        .number()
        .min(0)
        .optional()
        .describe("Number of results to skip for pagination (default 0)"),
    },
    withFaultLog("search_events", async (params) => {
      // Default is byte-for-byte the old predicate, so every existing caller is
      // unaffected. An explicit list swaps ONLY the editorial-status half and
      // keeps the lifecycle filter — a CANCELLED event is not a dedup target.
      // Validated against the canonical constant rather than a duplicated zod
      // enum, so adding a status in one place cannot leave this behind. An
      // unrecognised value is an ERROR, not a silent drop — quietly ignoring it
      // would hand the caller a confident "no duplicates found" answer computed
      // over the wrong set, which is the exact failure this ticket is about.
      const requested = params.include_statuses ?? [];
      const validStatuses = EVENT_STATUS_VALUES as readonly string[];
      const unknownStatuses = requested.filter((v) => !validStatuses.includes(v));
      if (unknownStatuses.length > 0) {
        return {
          content: [
            jsonContent({
              error: "invalid_status",
              message: `Unknown status value(s): ${unknownStatuses.join(", ")}. Valid: ${validStatuses.join(", ")}`,
            }),
          ],
          isError: true,
        };
      }

      const conditions = [searchEventStatusWhere(requested)];

      const window = parseActiveWindow(params);
      if (!window.ok) {
        return {
          content: [jsonContent({ error: "invalid_window", message: window.message })],
          isError: true,
        };
      }
      conditions.push(...window.conditions);

      if (params.query && !params.fuzzy) {
        // OPE-517 — the organizer's name for a fair must find the same page.
        const p = nameOrVariantContains(params.query);
        if (p) conditions.push(p);
      } else if (params.query && params.fuzzy) {
        // Fuzzy mode: pre-filter the SQL candidate set to rows whose name
        // contains AT LEAST ONE non-stopword query token. Without this gate,
        // the JS-side scorer only sees the first 200 (sqlLimit) rows of the
        // PUBLIC_EVENT_STATUSES set in arbitrary scan order — a matching event
        // past row 200 is silently invisible. The 2026-05-06 memo documented 7
        // false negatives caused by this exact gap (e.g.
        // search({query:"Yankee Homecoming",fuzzy:true}) returning 0 results
        // even though "Yankee Homecoming 2026" exists).
        //
        // Tokens are extracted with the same rules as fuzzyTokenScore (stop
        // words, year suffixes, ordinals stripped) so the SQL filter and JS
        // scorer agree on what a "token" is. If every word in the query is a
        // stop word / year / ordinal, no SQL filter is applied — the JS
        // scorer would return 0 matches anyway, so the over-fetch slice
        // doesn't hurt.
        // OPE-593 — cap the tokens that reach SQL.
        //
        // FAM-D1-PARAMCAP, fifth door. D1 caps expression tree depth at 100
        // (SQLite's own default is 1000; measured by bracketing against prod —
        // 99 OR terms pass, ~120 throw "Expression tree is too large").
        //
        // This path built one predicate per query token and OR'd them, and
        // `tokenize()` has no ceiling while `params.query` is free text. Worse,
        // `nameOrVariantContains` is itself `or(instr, EXISTS)`, so each token costs
        // about TWO levels of depth. Roughly 50 tokens — an ordinary pasted
        // event blurb — would have thrown. It had not fired only because
        // callers happened to send short queries, which is a fact about today's
        // traffic and not a guard.
        //
        // 24 leaves a wide margin: ~2 levels per token is ~48, plus the
        // whole-query term and the surrounding `and()` conditions, against 100.
        // It also costs nothing real — `tokenize()` has already dropped stop
        // words, years and ordinals, and no event name has 24 significant
        // tokens. The JS scorer still sees the FULL token list, so ranking is
        // unchanged; only the SQL candidate gate is capped.
        //
        // The OPE-434 superset invariant still holds: the whole-query LIKE is
        // pushed in below regardless, so an exact match cannot be gated out.
        const tokens = tokenize(params.query).slice(0, MAX_FUZZY_TOKENS);
        if (tokens.length > 0) {
          // OPE-517 — variants join the candidate gate too, or a variant-only
          // match is filtered out before the scorer ever sees it.
          const tokenLikes = tokens.map((t) => nameOrVariantContains(t));
          // OPE-434 superset invariant: enabling fuzzy must never DROP a row
          // that exact matching would have returned. The token ORs alone don't
          // guarantee that — the candidate set is capped at `sqlLimit` with no
          // ordering, so an exact match can be sliced out before scoring. ORing
          // the whole-query LIKE (the exact-mode predicate) in keeps it in the
          // candidate set, and it scores 1.0 because every query token is
          // present in the name by construction.
          tokenLikes.push(nameOrVariantContains(params.query));
          // OR — match any token. The JS scorer then ranks by weighted fraction
          // of tokens that match.
          const fuzzyOr = tokenLikes.length === 1 ? tokenLikes[0] : or(...tokenLikes);
          if (fuzzyOr) conditions.push(fuzzyOr);
        }
      }

      if (params.start_after) {
        conditions.push(gte(events.startDate, new Date(params.start_after)));
      }

      if (params.start_before) {
        conditions.push(lte(events.startDate, new Date(params.start_before)));
      }

      // OPE-607 — state matches the VENUE's state, or the event's own
      // `state_code` when the event has no venue.
      //
      // The join is a LEFT join, so a venue-less event is present in the
      // corpus — but `venues.state` is NULL for it, and `upper(NULL) = 'ME'`
      // is NULL, not false. So the row silently failed every state-filtered
      // query while returning fine with `state` omitted. That is the whole
      // defect, and it is invisible from the caller's side: the tool reports
      // "no match" against a corpus with a hole in it rather than erroring.
      //
      // Measured on prod 2026-08-28: 17 dedup-relevant rows (16 PENDING + 1
      // TENTATIVE), 15 with a populated `state_code`. Zero APPROVED, so this
      // is a dedup-integrity bug and not a public-listing one — but dedup is
      // exactly what `search_events` is called for.
      //
      // `events.state_code` is documented in the schema as "denormalized from
      // venue.state; required when venueId is null", so it is the column that
      // exists for this case. Scoped to `venue_id IS NULL` deliberately: where
      // a venue IS resolved its state is authoritative, and a COALESCE would
      // quietly change which rows match when the two disagree. This branch can
      // only ADD rows that currently match nothing.
      if (params.state) {
        conditions.push(searchEventStateWhere(params.state));
      }

      if (params.venue_id) {
        conditions.push(eq(events.venueId, params.venue_id));
      }

      // OPE-607 scope 3 — `city` and `venue_name` stay venue-joined, and that
      // is a decision, not an oversight.
      //
      // `venue_name` is a question ABOUT the venue, so a venue-less event
      // genuinely has no answer. `city` has no `events`-level fallback to reach
      // for — there is no `events.city` column, only `state_code` — so unlike
      // `state` there is nothing to widen to. Both therefore exclude venue-less
      // rows, and a caller doing dedup should filter on `state` (now fixed)
      // rather than on `city`.
      if (params.venue_name && !params.venue_id) {
        // OPE-653 — name OR slug, so "Downtown Concord - Main Street" (typed
        // hyphen) finds the row stored with an em-dash.
        conditions.push(nameOrSlugContains(params.venue_name, venues.name, venues.slug));
      }

      if (params.city) {
        conditions.push(containsCI(venues.city, params.city));
      }

      if (params.promoter_id) {
        conditions.push(eq(events.promoterId, params.promoter_id));
      }

      // TAX1 Phase 1 — pure column equality, both columns are
      // NOT NULL DEFAULT so they're always present and indexable.
      if (params.primary_audience) {
        conditions.push(eq(events.primaryAudience, params.primary_audience));
      }
      if (params.public_access) {
        conditions.push(eq(events.publicAccess, params.public_access));
      }

      const limit = params.limit ?? 20;
      const offset = params.offset ?? 0;

      // Over-fetch when post-processing is needed (category filter or fuzzy scoring)
      const needsOverfetch = params.category || params.fuzzy;
      const sqlLimit = needsOverfetch ? Math.max(limit * 10, 200) : limit;
      // Fuzzy reorders results, so SQL offset is meaningless — apply in JS instead
      const sqlOffset = params.fuzzy ? 0 : offset;

      // OPE-434 followup — make the over-fetch slice the BEST rows, not an
      // arbitrary 200.
      //
      // The token pre-filter is an OR, so a query containing a common word
      // ("fair", "festival") still matches hundreds of rows. `sqlLimit` then
      // truncated that set with NO `ORDER BY`, i.e. in whatever order SQLite
      // scanned — so a near-identical row could be cut before the JS scorer
      // ever saw it. That is why "Martha's Vineyard Fair" returned the 2026
      // edition but not the 2027 one: both score 1.0, but only one survived
      // the slice.
      //
      // Ordering by how many query tokens the name contains puts the strongest
      // candidates at the front, so truncation drops the weakest instead of a
      // random selection. Cheap: a handful of LIKEs per row, and it only runs
      // on the fuzzy path.
      const fuzzyOrder =
        params.query && params.fuzzy
          ? (() => {
              // OPE-593 (09-23 bounce) — the SAME cap as the WHERE gate. This
              // term binds one parameter per token, and it was uncapped: a
              // 48-token query bound 108 parameters against D1's 100 and threw.
              // Scoring past token 24 never changed which candidates exist.
              const toks = tokenize(params.query!).slice(0, MAX_FUZZY_TOKENS);
              if (toks.length === 0) return null;
              // Whole-query match counts double — an exact substring is the
              // strongest possible signal and must never be truncated away.
              const terms = [
                sql`(CASE WHEN ${containsCI(events.name, params.query!)} THEN 2 ELSE 0 END)`,
                ...toks.map(
                  (t) => sql`(CASE WHEN ${containsCI(events.name, t)} THEN 1 ELSE 0 END)`
                ),
              ];
              return sql.join(terms, sql` + `);
            })()
          : null;

      const query = db
        .select({
          id: events.id,
          name: events.name,
          slug: events.slug,
          startDate: events.startDate,
          endDate: events.endDate,
          status: events.status,
          categories: events.categories,
          imageUrl: events.imageUrl,
          ticketPriceMin: events.ticketPriceMinCents,
          ticketPriceMax: events.ticketPriceMaxCents,
          venueId: events.venueId,
          venueName: venues.name,
          venueCity: venues.city,
          venueState: venues.state,
          promoterId: events.promoterId,
          promoterName: promoters.companyName,
        })
        .from(events)
        .leftJoin(venues, eq(events.venueId, venues.id))
        .leftJoin(promoters, eq(events.promoterId, promoters.id))
        .where(and(...conditions))
        .$dynamic();

      if (fuzzyOrder) query.orderBy(sql`${fuzzyOrder} DESC`);

      const rows = await query.limit(sqlLimit).offset(sqlOffset);

      // OPE-960 scope 3 — a total, so a sweep can prove coverage. Exact only
      // when SQL decides membership: the category filter (JSON column) and the
      // fuzzy scorer both drop rows in JS after an over-fetch capped at
      // `sqlLimit`, so no SQL count equals what they would return. Those paths
      // say so rather than report a number that looks authoritative.
      let totalMatching: number | null = null;
      if (!needsOverfetch) {
        const [{ n }] = await db
          .select({ n: sql<number>`count(*)` })
          .from(events)
          .leftJoin(venues, eq(events.venueId, venues.id))
          .where(and(...conditions));
        totalMatching = Number(n);
      }

      // Post-filter by category (stored as JSON, can't filter in SQL)
      let results = rows;
      if (params.category) {
        const cat = params.category.toLowerCase();
        results = results.filter((r) =>
          parseJsonArray(r.categories).some((c) => c.toLowerCase().includes(cat))
        );
      }

      // OPE-517 — variants for the candidate rows, fetched once. Only needed
      // for fuzzy scoring; exact mode already matched in SQL.
      const variantsByEvent = new Map<string, string[]>();
      if (params.fuzzy && params.query && results.length > 0) {
        // OPE-517 followup — MUST be chunked. `results` here is the fuzzy
        // OVER-FETCH, sized `Math.max(limit * 10, 200)`, so a one-shot
        // inArray() binds 200+ parameters against D1's 100-param ceiling and
        // throws "too many SQL variables". It fires on exactly the queries
        // fuzzy exists to serve: a common token ("festival", "fair") matches
        // hundreds of rows through the OR pre-filter, so the over-fetch fills.
        //
        // Shipped unchunked in the original OPE-517 change and broke the fuzzy
        // path in prod the same day. chunkIds is the OPE-241 remedy and its
        // docblock example is this exact query shape.
        for (const batch of chunkIds(results.map((r) => r.id))) {
          const vrows = await db
            .select({ eventId: eventNameVariants.eventId, variant: eventNameVariants.variant })
            .from(eventNameVariants)
            .where(inArray(eventNameVariants.eventId, batch));
          for (const v of vrows) {
            const list = variantsByEvent.get(v.eventId);
            if (list) list.push(v.variant);
            else variantsByEvent.set(v.eventId, [v.variant]);
          }
        }
      }

      // Fuzzy scoring: score, filter by threshold, sort by score, then paginate
      type Row = (typeof results)[number];
      type ScoredRow = Row & { matchScore?: number };
      let scored: ScoredRow[];
      if (params.fuzzy && params.query) {
        scored = results
          // OPE-517 — score against the BEST of the canonical name and any
          // variant. Scoring the name alone would let a row through the SQL
          // candidate gate on a variant match and then drop it at the
          // threshold, which is the "decorative feature" failure the ticket
          // names — visible in the candidate set, invisible in the results.
          .map((r) => ({
            ...r,
            matchScore: Math.max(
              fuzzyTokenScore(params.query!, r.name),
              ...(variantsByEvent.get(r.id) ?? []).map((v) => fuzzyTokenScore(params.query!, v))
            ),
          }))
          .filter((r) => r.matchScore! >= 0.2)
          .sort((a, b) => b.matchScore! - a.matchScore!)
          .slice(offset, offset + limit);
      } else {
        scored = params.fuzzy ? results.slice(offset, offset + limit) : results.slice(0, limit);
      }

      const output = scored.map((r) => ({
        id: r.id,
        name: r.name,
        slug: r.slug,
        dates: formatDateRange(r.startDate, r.endDate),
        venue_id: r.venueId || null,
        location: [r.venueName, r.venueCity, r.venueState].filter(Boolean).join(", ") || "TBD",
        promoter_id: r.promoterId,
        promoter: r.promoterName || "Unknown",
        categories: parseJsonArray(r.categories),
        price: formatPrice(r.ticketPriceMin, r.ticketPriceMax),
        status: r.status,
        image_url: r.imageUrl || null,
        ...(r.matchScore != null ? { match_score: r.matchScore } : {}),
      }));

      return {
        content: [
          jsonContent({
            count: output.length,
            offset,
            total_matching: totalMatching,
            ...(totalMatching == null
              ? {
                  total_matching_unavailable:
                    "category and fuzzy filter rows after a capped over-fetch, so no exact total exists; page until has_more is false",
                }
              : {}),
            has_more:
              totalMatching == null
                ? output.length === limit
                : offset + output.length < totalMatching,
            events: output,
          }),
        ],
      };
    })
  );

  // ── get_event_details ──────────────────────────────────────────
  server.tool(
    "get_event_details",
    "Get full details for an event by its slug, including venue, promoter, and vendor count.",
    {
      slug: z.string().describe("Event slug (URL-friendly name)"),
    },
    async ({ slug }) => {
      // OPE-438 — extracted so the slug-history fallback below can re-run the
      // identical projection instead of duplicating this select list, which is
      // how the two copies would drift.
      const eventDetailQuery = (s: string) =>
        db
          .select({
            id: events.id,
            name: events.name,
            slug: events.slug,
            description: events.description,
            startDate: events.startDate,
            endDate: events.endDate,
            datesConfirmed: events.datesConfirmed,
            categories: events.categories,
            tags: events.tags,
            ticketUrl: events.ticketUrl,
            ticketPriceMin: events.ticketPriceMinCents,
            ticketPriceMax: events.ticketPriceMaxCents,
            imageUrl: events.imageUrl,
            status: events.status,
            commercialVendorsAllowed: events.commercialVendorsAllowed,
            vendorEligibility: events.vendorEligibility,
            vendorEligibilityOrg: events.vendorEligibilityOrg,
            venueId: events.venueId,
            venueName: venues.name,
            venueAddress: venues.address,
            venueCity: venues.city,
            venueState: venues.state,
            venueZip: venues.zip,
            promoterId: events.promoterId,
            promoterName: promoters.companyName,
            promoterSlug: promoters.slug,
            promoterWebsite: promoters.website,
            // OPE-13 — roster-research state, so the analyst sweep can read the
            // current status before deciding whether to (re)research this event.
            vendorRosterStatus: events.vendorRosterStatus,
            vendorRosterCheckedAt: events.vendorRosterCheckedAt,
            vendorRosterSourceUrl: events.vendorRosterSourceUrl,
            vendorRosterOffset: events.vendorRosterOffset,
          })
          .from(events)
          .leftJoin(venues, eq(events.venueId, venues.id))
          .leftJoin(promoters, eq(events.promoterId, promoters.id))
          .where(and(eq(events.slug, unsafeSlug(s)), publicEventWhere()))
          .limit(1);

      const rows = await eventDetailQuery(slug);

      // OPE-438 — fall back to event_slug_history, like the web route does.
      //
      // Before this, an old slug 404'd here while /events/<old-slug> served a
      // 301 to the keeper. The two surfaces disagreed about whether a URL
      // existed, and the MCP tool is the one an agent reaches for — so the
      // natural post-merge check ("does the old slug resolve now?") returned
      // "Event not found" and read as a FAILED merge. `merge_events`'s own
      // success message tells the caller to run exactly that check.
      let resolvedVia: string | null = null;
      let resolved = rows;
      if (resolved.length === 0) {
        const target = await resolveSlugHistory(db, eventSlugHistory, slug);
        if (target) {
          resolved = await eventDetailQuery(target);
          if (resolved.length > 0) resolvedVia = target;
        }
      }

      if (resolved.length === 0) {
        // OPE-500 — "not found" was doing two jobs. This tool filters to
        // publicly-visible rows, so a PENDING event — the exact population a
        // reviewer is asked to judge — reported as nonexistent while
        // list_all_events returned it by the same slug. Say which it is.
        const [anyStatus] = await db
          .select({ status: events.status, lifecycleStatus: events.lifecycleStatus })
          .from(events)
          .where(eq(events.slug, unsafeSlug(slug)))
          .limit(1);
        if (anyStatus) {
          return {
            content: [
              jsonContent({
                error: "event_exists_but_not_publicly_visible",
                slug,
                status: anyStatus.status,
                lifecycle_status: anyStatus.lifecycleStatus,
                detail:
                  "This tool returns publicly-visible events only. Use get_event_details_admin to read it.",
              }),
            ],
            isError: true,
          };
        }
        return { content: [{ type: "text", text: "Event not found." }], isError: true };
      }

      const event = resolved[0];

      // Count approved/confirmed vendors. DQ6 (OPE-13): innerJoin vendors +
      // isNull(deletedAt) so the count excludes soft-deleted vendors and stays
      // consistent with what list_event_vendors actually returns.
      const vendorRows = await db
        .select({ id: eventVendors.id })
        .from(eventVendors)
        .innerJoin(vendors, eq(eventVendors.vendorId, vendors.id))
        .where(
          and(
            eq(eventVendors.eventId, event.id),
            inArray(eventVendors.status, [...PUBLIC_VENDOR_STATUSES]),
            isNull(vendors.deletedAt)
          )
        );

      // Get event days
      const days = await db
        .select({
          date: eventDays.date,
          openTime: eventDays.openTime,
          closeTime: eventDays.closeTime,
          notes: eventDays.notes,
        })
        .from(eventDays)
        .where(eq(eventDays.eventId, event.id));

      return {
        content: [
          jsonContent({
            name: event.name,
            slug: event.slug,
            // OPE-438 — tell the caller HOW this resolved.
            //
            // Present only on a redirect, so a direct hit stays visually clean.
            // The distinction is load-bearing after a merge: a DIRECT hit on the
            // duplicate's original slug means the tombstone was never renamed —
            // i.e. the half-completed merge of OPE-423, where a row kept
            // `merged_into` while still live under its own slug. Resolving
            // silently would hide exactly the state the caller is checking for.
            ...(resolvedVia ? { requested_slug: slug, resolved_via_slug_history: true } : {}),
            description: event.description,
            dates: formatDateRange(event.startDate, event.endDate),
            // OPE-500 / OPE-482 — the formatted string goes through the SAME
            // renderer the site uses, so reading it back is not an independent
            // check of the stored column. The raw ISO values are, and they ride
            // alongside so a caller verifying a date has something to verify
            // against.
            start_date: event.startDate ? new Date(event.startDate).toISOString() : null,
            end_date: event.endDate ? new Date(event.endDate).toISOString() : null,
            datesConfirmed: event.datesConfirmed,
            venue: event.venueName
              ? {
                  id: event.venueId,
                  name: event.venueName,
                  address: event.venueAddress,
                  city: event.venueCity,
                  state: event.venueState,
                  zip: event.venueZip,
                }
              : null,
            promoter: event.promoterName
              ? {
                  id: event.promoterId,
                  name: event.promoterName,
                  slug: event.promoterSlug,
                  website: event.promoterWebsite,
                }
              : null,
            categories: parseJsonArray(event.categories),
            tags: parseJsonArray(event.tags),
            price: formatPrice(event.ticketPriceMin, event.ticketPriceMax),
            ticketUrl: event.ticketUrl,
            imageUrl: event.imageUrl || null,
            commercialVendorsAllowed: event.commercialVendorsAllowed,
            // OPE-1564 — who may be a vendor (OPEN = no restriction recorded).
            vendorEligibility: event.vendorEligibility,
            vendorEligibilityOrg: event.vendorEligibilityOrg,
            vendorCount: vendorRows.length,
            status: event.status,
            schedule: days.length > 0 ? days : null,
            // OPE-13 — vendor-roster research state (null = never evaluated).
            vendorRoster: {
              status: event.vendorRosterStatus,
              checkedAt: event.vendorRosterCheckedAt,
              sourceUrl: event.vendorRosterSourceUrl,
              offset: event.vendorRosterOffset,
            },
          }),
        ],
      };
    }
  );

  // ── list_event_vendors ─────────────────────────────────────────
  server.tool(
    "list_event_vendors",
    "List vendors participating in an event (approved/confirmed only, and excluding links marked `public_visible: false` per OPE-316). A link suppressed that way is still tracked — use `list_event_vendors_admin` to see it, which returns every link with its `public_visible` value. Pass either event_id or event_slug — adjacent tools (get_event_lifecycle_history, list_event_citations, update_event_status) key on event_id, so accepting both keeps the MCP surface consistent. K18 Phase 1: each link returns its `event_day_id` + resolved date when scoped to a specific occurrence; series-wide links have `event_day_id: null`. Optional `event_day_id` filter narrows results to one occurrence.",
    {
      // K6 (analyst, 2026-05-31): accept event_id OR event_slug to match the
      // rest of the event-tool surface. One must be provided; if both are,
      // event_id wins. Avoids a forced slug round-trip mid-workflow.
      event_id: z.string().min(1).optional().describe("Event ID (UUID or legacy hex)."),
      event_slug: z.string().min(1).optional().describe("Event slug."),
      // K18 Phase 1 — optional per-occurrence filter. When set, returns only
      // links matching that specific event_day; when omitted, returns ALL
      // links (series-wide + per-day) so the UI can group by date itself.
      event_day_id: z
        .string()
        .optional()
        .describe(
          "K18 Phase 1: filter to vendors on this specific occurrence only. Omit for all links (series-wide + per-day)."
        ),
      limit: z.number().min(1).max(50).optional().describe("Max results (default 20)"),
      offset: z
        .number()
        .min(0)
        .optional()
        .describe("Number of results to skip for pagination (default 0)"),
    },
    async (params) => {
      if (!params.event_id && !params.event_slug) {
        return {
          content: [{ type: "text", text: "event_id or event_slug is required." }],
          isError: true,
        };
      }

      // Resolve event row. event_id wins over slug; both branches still gate on
      // publicEventWhere() so this tool never leaks pending/rejected events.
      const eventRows = params.event_id
        ? await db
            .select({ id: events.id, name: events.name })
            .from(events)
            .where(and(eq(events.id, params.event_id), publicEventWhere()))
            .limit(1)
        : await db
            .select({ id: events.id, name: events.name })
            .from(events)
            .where(and(eq(events.slug, unsafeSlug(params.event_slug!)), publicEventWhere()))
            .limit(1);

      if (eventRows.length === 0) {
        return { content: [{ type: "text", text: "Event not found." }], isError: true };
      }

      // K18 Phase 1: LEFT JOIN event_days to surface the resolved date
      // string alongside the eventDayId. NULL eventDayId → NULL date
      // (series-wide). Filter by eventDayId when the caller pinned one.
      const eventDayFilter = params.event_day_id
        ? eq(eventVendors.eventDayId, params.event_day_id)
        : undefined;
      const rows = await db
        .select({
          vendorId: vendors.id,
          businessName: vendors.businessName,
          // EH2.1 — surface display_name override; full brand-parent gate
          // resolution is deferred for list-returning tools (consumers
          // can call get_vendor_details when they need the gate).
          displayName: vendors.displayName,
          slug: vendors.slug,
          vendorType: vendors.vendorType,
          products: vendors.products,
          description: vendors.description,
          boothInfo: eventVendors.boothInfo,
          eventDayId: eventVendors.eventDayId,
          eventDayDate: eventDays.date,
        })
        .from(eventVendors)
        .innerJoin(vendors, eq(eventVendors.vendorId, vendors.id))
        .leftJoin(eventDays, eq(eventVendors.eventDayId, eventDays.id))
        .where(
          and(
            eq(eventVendors.eventId, eventRows[0].id),
            inArray(eventVendors.status, [...PUBLIC_VENDOR_STATUSES]),
            // DQ6 (OPE-13) — never surface soft-deleted vendors. The innerJoin
            // alone would return links to vendors with deletedAt set (invisible
            // everywhere else: their pages 410/301). Without this, a roster can
            // show a business that was merged away or removed — the dangling-
            // link symptom this task fixes at the source. Mirrors the
            // isNull(vendors.deletedAt) guard in create_or_link_vendor.
            isNull(vendors.deletedAt),
            // OPE-716 — the OPE-316 suppression flag. This reader filtered
            // status and soft-deletes and never looked at it, so
            // `public_visible=false` returned ok and the vendor kept rendering.
            // The app's `isPubliclyVisibleVendorLink()` had the guard; this tool
            // did not — one of two parallel public boundaries.
            //
            // The failure was invisible from the caller's side: the write
            // applied (LeafFilter on Marshfield reads public_visible=0 in prod)
            // and only a read-back looking for an absent row would show it.
            vendorLinkIsPublicallyVisible(),
            ...(eventDayFilter ? [eventDayFilter] : [])
          )
        )
        .orderBy(sql`${vendors.businessName} COLLATE NOCASE`)
        .limit(params.limit ?? 20)
        .offset(params.offset ?? 0);

      const limit = params.limit ?? 20;
      const offset = params.offset ?? 0;

      const output = rows.map((r) => ({
        id: r.vendorId,
        businessName: r.businessName,
        // EH2.1 — computed surface name. display_name override applied;
        // INDEPENDENT vendors get businessName unchanged so consumers that
        // key on this field stay stable for ~99% of rows.
        display_name: r.displayName ?? r.businessName,
        slug: r.slug,
        type: r.vendorType,
        products: parseJsonArray(r.products),
        description: r.description ? r.description.slice(0, 200) : null,
        boothInfo: r.boothInfo,
        event_day_id: r.eventDayId,
        event_day_date: r.eventDayDate, // YYYY-MM-DD or null for series-wide
      }));

      return {
        content: [
          jsonContent({
            event: eventRows[0].name,
            count: output.length,
            offset,
            has_more: output.length === limit,
            vendors: output,
          }),
        ],
      };
    }
  );

  // ── search_vendors ─────────────────────────────────────────────
  server.tool(
    "search_vendors",
    [
      "Search vendors by name or type.",
      "Soft-deleted vendors — which is what `merge_vendor` leaves behind — are",
      "EXCLUDED by default; pass include_deleted to see them.",
    ].join(" "),
    {
      query: z.string().optional().describe("Search by business name (partial match)"),
      type: z.string().optional().describe("Filter by vendor type"),
      include_deleted: z
        .boolean()
        .optional()
        .describe(
          "Include soft-deleted vendors (merge tombstones). Default false. Only for auditing a merge — a tombstone's slug 301s to its keeper, so never link one."
        ),
      verified_only: z
        .boolean()
        .optional()
        .describe(
          "Return only vendors on the PAID Enhanced Profile tier (vendors.verified=1) — 6 rows of 6,567 as of 2026-08-30. NOT owner-confirmation or email verification; see OPE-238 for that naming collision."
        ),
      program: z
        .enum(VENDOR_PROGRAM_KEYS)
        .optional()
        .describe(
          "OPE-1742 — only vendors with an ACTIVE membership of this certification / maker program, e.g. 'maine_made'."
        ),
      limit: z.number().min(1).max(50).optional().describe("Max results (default 20)"),
      offset: z
        .number()
        .min(0)
        .optional()
        .describe("Number of results to skip for pagination (default 0)"),
    },
    async (params) => {
      // OPE-632/OPE-566 — the whole WHERE clause lives in `vendorSearchWhere`
      // (helpers.ts). Two defects landed on it in four days and neither was
      // findable from outside the tool, so it is extracted to be runnable
      // against a real database with a row that must be EXCLUDED.
      const where = vendorSearchWhere(params);

      const rows = await db
        .select({
          id: vendors.id,
          businessName: vendors.businessName,
          // EH2.1 — display_name override surfaced on every search result.
          displayName: vendors.displayName,
          slug: vendors.slug,
          vendorType: vendors.vendorType,
          products: vendors.products,
          description: vendors.description,
          city: vendors.city,
          state: vendors.state,
          // OPE-632 — surfaced so a no-op filter cannot hide again.
          //
          // This is why the defect survived: `search_vendors` did not return
          // `verified`, so the only way to notice the filter did nothing was to
          // call `get_vendor_details` on a result and compare. That is exactly
          // how it was eventually found, by accident. A caller can now see the
          // field it filtered on.
          verified: vendors.verified,
        })
        .from(vendors)
        .where(where)
        .limit(params.limit ?? 20)
        .offset(params.offset ?? 0);

      const limit = params.limit ?? 20;
      const offset = params.offset ?? 0;

      const output = rows.map((r) => ({
        id: r.id,
        businessName: r.businessName,
        // EH2.1 — computed surface name (display_name override applied).
        // Full brand-parent gate resolution lives on get_vendor_details;
        // search returns the row-level surface so a brand search returns
        // each office row that matches.
        display_name: r.displayName ?? r.businessName,
        slug: r.slug,
        type: r.vendorType,
        products: parseJsonArray(r.products),
        description: r.description ? r.description.slice(0, 200) : null,
        location: [r.city, r.state].filter(Boolean).join(", ") || null,
        // OPE-632 — the field `verified_only` filters on, always returned.
        verified: r.verified ?? false,
      }));

      return {
        content: [
          jsonContent({
            count: output.length,
            offset,
            has_more: output.length === limit,
            vendors: output,
          }),
        ],
      };
    }
  );

  // ── search_venues ──────────────────────────────────────────────
  server.tool(
    "search_venues",
    "Search venues by name, city, or state.",
    {
      query: z.string().optional().describe("Search by venue name (partial match)"),
      city: z.string().optional().describe("Filter by city"),
      state: z.string().optional().describe("Filter by state (2-letter code)"),
      limit: z.number().min(1).max(50).optional().describe("Max results (default 20)"),
      offset: z
        .number()
        .min(0)
        .optional()
        .describe("Number of results to skip for pagination (default 0)"),
    },
    async (params) => {
      const conditions = [eq(venues.status, "ACTIVE")];

      if (params.query) {
        // OPE-653 — 18 of 1,002 prod venue names hold a character a keyboard
        // does not produce; all 18 are reachable through the slug.
        conditions.push(
          or(
            nameOrSlugContains(params.query, venues.name, venues.slug),
            // OPE-1180 — a venue's recorded other names.
            inArray(
              venues.id,
              db
                .select({ id: venueNameVariants.venueId })
                .from(venueNameVariants)
                .where(containsCI(venueNameVariants.name, params.query))
            )
          )!
        );
      }
      if (params.city) {
        conditions.push(containsCI(venues.city, params.city));
      }
      if (params.state) {
        conditions.push(sql`upper(${venues.state}) = upper(${params.state})`);
      }

      const rows = await db
        .select({
          id: venues.id,
          name: venues.name,
          slug: venues.slug,
          address: venues.address,
          city: venues.city,
          state: venues.state,
          zip: venues.zip,
          capacity: venues.capacity,
          description: venues.description,
          website: venues.website,
        })
        .from(venues)
        .where(and(...conditions))
        .limit(params.limit ?? 20)
        .offset(params.offset ?? 0);

      const limit = params.limit ?? 20;
      const offset = params.offset ?? 0;

      const output = rows.map((r) => ({
        id: r.id,
        name: r.name,
        slug: r.slug,
        address: `${r.address}, ${r.city}, ${r.state} ${r.zip}`,
        capacity: r.capacity,
        description: r.description ? r.description.slice(0, 200) : null,
        website: r.website,
      }));

      return {
        content: [
          jsonContent({
            count: output.length,
            offset,
            has_more: output.length === limit,
            venues: output,
          }),
        ],
      };
    }
  );

  // ── get_venue_details ─────────────────────────────────────────
  server.tool(
    "get_venue_details",
    "Get full details for a venue by slug or ID, including upcoming event count.",
    {
      slug: z.string().optional().describe("Venue slug (URL-friendly name)"),
      id: z.string().optional().describe("Venue ID (UUID)"),
    },
    async (params) => {
      if (!params.slug && !params.id) {
        return {
          content: [{ type: "text", text: "Provide either slug or id to look up a venue." }],
          isError: true,
        };
      }

      const condition = params.id
        ? eq(venues.id, params.id)
        : eq(venues.slug, unsafeSlug(params.slug!));

      const detailQuery = (cond: SQL) =>
        db
          .select({
            id: venues.id,
            name: venues.name,
            slug: venues.slug,
            address: venues.address,
            city: venues.city,
            state: venues.state,
            zip: venues.zip,
            latitude: venues.latitude,
            longitude: venues.longitude,
            capacity: venues.capacity,
            amenities: venues.amenities,
            contactEmail: venues.contactEmail,
            contactPhone: venues.contactPhone,
            website: venues.website,
            description: venues.description,
            petFriendly: venues.petFriendly,
            imageUrl: venues.imageUrl,
            googleMapsUrl: venues.googleMapsUrl,
            googleRating: venues.googleRating,
            status: venues.status,
            // OPE-1180 — lifecycle.
            useStartedEdtf: venues.useStartedEdtf,
            useEndedEdtf: venues.useEndedEdtf,
            currentState: venues.currentState,
            currentUse: venues.currentUse,
            wikidataQid: venues.wikidataQid,
            nrhpRef: venues.nrhpRef,
            createdAt: venues.createdAt,
          })
          .from(venues)
          .where(cond)
          .limit(1);

      let rows = await detailQuery(condition);

      // OPE-438 — slug-history fallback, matching the web route and
      // get_event_details. Only when a SLUG was supplied: an id miss is a
      // genuine miss, and there is no history to walk for it.
      let resolvedVia: string | null = null;
      if (rows.length === 0 && params.slug) {
        const target = await resolveSlugHistory(db, venueSlugHistory, params.slug);
        if (target) {
          rows = await detailQuery(eq(venues.slug, unsafeSlug(target)));
          if (rows.length > 0) resolvedVia = target;
        }
      }

      if (rows.length === 0) {
        return { content: [{ type: "text", text: "Venue not found." }], isError: true };
      }

      const venue = rows[0];

      // Count upcoming events at this venue
      const upcomingEvents = await db
        .select({ id: events.id })
        .from(events)
        .where(
          and(eq(events.venueId, venue.id), publicEventWhere(), upcomingEndPredicate(new Date()))
        );

      return {
        content: [
          jsonContent({
            // OPE-438 — present only on a redirect, so a direct hit stays
            // clean. The distinction matters after a merge: a DIRECT hit on
            // the old slug means the tombstone was never renamed.
            ...(resolvedVia
              ? { requested_slug: params.slug, resolved_via_slug_history: true }
              : {}),
            id: venue.id,
            name: venue.name,
            slug: venue.slug,
            address: venue.address,
            city: venue.city,
            state: venue.state,
            zip: venue.zip,
            latitude: venue.latitude,
            longitude: venue.longitude,
            capacity: venue.capacity,
            amenities: parseJsonArray(venue.amenities),
            contactEmail: venue.contactEmail,
            contactPhone: venue.contactPhone,
            website: venue.website,
            description: venue.description,
            // OPE-1061 — the venue's OWN pet policy (UNSET | YES | NO |
            // NOT_PUBLISHED). Not an answer for any event held here.
            pet_friendly: venue.petFriendly,
            // OPE-1180 — lifecycle + cited history (periods, name variants,
            // citations, and the "where these events went" fan-out).
            status: venue.status,
            lifecycle: {
              use_started_edtf: venue.useStartedEdtf,
              use_ended_edtf: venue.useEndedEdtf,
              current_state: venue.currentState,
              current_use: venue.currentUse,
              wikidata_qid: venue.wikidataQid,
              nrhp_ref: venue.nrhpRef,
            },
            history: await loadVenueHistory(db, venue.id),
            imageUrl: venue.imageUrl || null,
            googleMapsUrl: venue.googleMapsUrl,
            googleRating: venue.googleRating,
            upcomingEventCount: upcomingEvents.length,
          }),
        ],
      };
    }
  );

  // ── get_vendor_details ────────────────────────────────────────
  server.tool(
    "get_vendor_details",
    "Get full details for a vendor by slug or ID, including count of upcoming confirmed events.",
    {
      slug: z.string().optional().describe("Vendor slug (URL-friendly name)"),
      id: z.string().optional().describe("Vendor ID (UUID)"),
    },
    async (params) => {
      if (!params.slug && !params.id) {
        return {
          content: [{ type: "text", text: "Provide either slug or id to look up a vendor." }],
          isError: true,
        };
      }

      const condition = params.id
        ? eq(vendors.id, params.id)
        : eq(vendors.slug, unsafeSlug(params.slug!));

      const detailQuery = (cond: SQL) =>
        db
          .select({
            id: vendors.id,
            businessName: vendors.businessName,
            // EH2.1 — display_name override (drizzle/0121).
            displayName: vendors.displayName,
            slug: vendors.slug,
            description: vendors.description,
            vendorType: vendors.vendorType,
            products: vendors.products,
            website: vendors.website,
            logoUrl: vendors.logoUrl,
            // OPE-1111 — the legacy gallery column, needed for the same
            // table-first/legacy-fallback choice the web page makes.
            galleryImages: vendors.galleryImages,
            verified: vendors.verified,
            commercial: vendors.commercial,
            contactName: vendors.contactName,
            contactEmail: vendors.contactEmail,
            contactPhone: vendors.contactPhone,
            city: vendors.city,
            state: vendors.state,
            createdAt: vendors.createdAt,
            // EH1 hierarchy + relationship model (drizzle/0106 + 0107).
            // Surfaced here so operators can verify hierarchy state with a
            // single read instead of inferring from migration UPDATE filters.
            role: vendors.role,
            brandParentVendorId: vendors.brandParentVendorId,
            operatorParentVendorId: vendors.operatorParentVendorId,
            aliasOfVendorId: vendors.aliasOfVendorId,
            relationshipType: vendors.relationshipType,
            defaultChildDisplay: vendors.defaultChildDisplay,
            displayOverridePermitted: vendors.displayOverridePermitted,
            displayMode: vendors.displayMode,
          })
          .from(vendors)
          .where(cond)
          .limit(1);

      let rows = await detailQuery(condition);

      // OPE-438 — slug-history fallback, matching the web route and
      // get_event_details. Only when a SLUG was supplied: an id miss is a
      // genuine miss, and there is no history to walk for it.
      let resolvedVia: string | null = null;
      if (rows.length === 0 && params.slug) {
        const target = await resolveSlugHistory(db, vendorSlugHistory, params.slug);
        if (target) {
          rows = await detailQuery(eq(vendors.slug, unsafeSlug(target)));
          if (rows.length > 0) resolvedVia = target;
        }
      }

      if (rows.length === 0) {
        return { content: [{ type: "text", text: "Vendor not found." }], isError: true };
      }

      const vendor = rows[0];

      // EH1 bonus — resolve brand/operator parent in a single batch so a
      // single read shows the full hierarchy without a second roundtrip.
      // Skipped (single empty SELECT) when both parent ids are null. The
      // parent SELECT now includes display_name + default_child_display so
      // EH2.1's displayVendorName() can run the full gate resolution.
      const parentIds = [vendor.brandParentVendorId, vendor.operatorParentVendorId].filter(
        (id): id is string => typeof id === "string" && id.length > 0
      );
      const parents = parentIds.length
        ? await db
            .select({
              id: vendors.id,
              slug: vendors.slug,
              businessName: vendors.businessName,
              displayName: vendors.displayName,
              role: vendors.role,
              defaultChildDisplay: vendors.defaultChildDisplay,
            })
            .from(vendors)
            .where(inArray(vendors.id, parentIds))
        : [];
      const parentById = new Map(parents.map((p) => [p.id, p]));
      const brandParent = vendor.brandParentVendorId
        ? (parentById.get(vendor.brandParentVendorId) ?? null)
        : null;
      const operatorParent = vendor.operatorParentVendorId
        ? (parentById.get(vendor.operatorParentVendorId) ?? null)
        : null;

      // EH2.1 — full gate resolution. Composes resolveVendorDisplay's mode
      // (self / brand_parent / operator_parent / both) with display_name
      // override into a single resolved string, matching what the public
      // /vendors/[slug] page renders as the H1.
      const vendorInput: VendorDisplayInput = {
        role: vendor.role,
        brandParentVendorId: vendor.brandParentVendorId,
        operatorParentVendorId: vendor.operatorParentVendorId,
        aliasOfVendorId: vendor.aliasOfVendorId,
        displayOverridePermitted: vendor.displayOverridePermitted,
        displayMode: vendor.displayMode,
        businessName: vendor.businessName,
        displayName: vendor.displayName,
      };
      const brandParentInput: ParentDisplayInput | null = brandParent
        ? {
            id: brandParent.id,
            role: brandParent.role,
            defaultChildDisplay: brandParent.defaultChildDisplay,
            businessName: brandParent.businessName,
            displayName: brandParent.displayName,
          }
        : null;
      const operatorParentInput: ParentDisplayInput | null = operatorParent
        ? {
            id: operatorParent.id,
            role: operatorParent.role,
            defaultChildDisplay: operatorParent.defaultChildDisplay,
            businessName: operatorParent.businessName,
            displayName: operatorParent.displayName,
          }
        : null;
      const resolvedDisplayName = displayVendorName(
        vendorInput,
        brandParentInput,
        operatorParentInput
      );

      // Count upcoming confirmed events for this vendor
      const confirmedEvents = await db
        .select({ id: eventVendors.id })
        .from(eventVendors)
        .innerJoin(events, eq(eventVendors.eventId, events.id))
        .where(
          and(
            eq(eventVendors.vendorId, vendor.id),
            inArray(eventVendors.status, [...PUBLIC_VENDOR_STATUSES]),
            publicEventWhere(),
            upcomingEndPredicate(new Date())
          )
        );

      // OPE-1111 — the gallery, which this reader did not return.
      //
      // That silence is the reason a broken gallery survived 23 days: the
      // photos were in D1, the admin tool listed them, and the ONLY surface
      // that claimed to show "the public shape" of a vendor had no opinion
      // about them at all. So every automated check agreed with every human
      // check, and both were looking away from the defect. A reader that
      // omits a public field cannot be used to verify that field renders.
      //
      // Ordering and the legacy-column fallback come from the same shared
      // helper the web page uses — see packages/utils/src/vendor-gallery.ts.
      const galleryRows = await db
        .select({
          id: vendorPhotos.id,
          url: vendorPhotos.photoUrl,
          alt: vendorPhotos.altText,
          caption: vendorPhotos.caption,
          isFeatured: vendorPhotos.isFeatured,
          rotation: vendorPhotos.rotation,
        })
        .from(vendorPhotos)
        .where(and(eq(vendorPhotos.vendorId, vendor.id), isNull(vendorPhotos.deletedAt)))
        .orderBy(asc(vendorPhotos.sortOrder));

      // OPE-1171 — the same display text the page renders (decoded caption,
      // never-blank alt), so this reader can verify what the page shows.
      const gallery = galleryDisplayText(
        resolveVendorGallery(
          galleryRows.map((r) => ({
            id: r.id,
            url: r.url,
            alt: r.alt ?? "",
            caption: r.caption ?? undefined,
            isFeatured: !!r.isFeatured,
            isLegacy: false,
            rotation: rotationCdnOption(r.rotation),
          })),
          vendor.galleryImages
        ),
        resolvedDisplayName
      );

      return {
        content: [
          jsonContent({
            // OPE-438 — present only on a redirect, so a direct hit stays
            // clean. The distinction matters after a merge: a DIRECT hit on
            // the old slug means the tombstone was never renamed.
            ...(resolvedVia
              ? { requested_slug: params.slug, resolved_via_slug_history: true }
              : {}),
            id: vendor.id,
            businessName: vendor.businessName,
            // EH2.1 — display_name override + computed surface name.
            // `display_name` is the resolved string honoring the full
            // hierarchy gate (matches /vendors/<slug> H1).
            displayName: vendor.displayName,
            display_name: resolvedDisplayName,
            slug: vendor.slug,
            description: vendor.description,
            vendorType: vendor.vendorType,
            products: parseJsonArray(vendor.products),
            website: vendor.website,
            logoUrl: vendor.logoUrl || null,
            verified: vendor.verified,
            commercial: vendor.commercial,
            contactName: vendor.contactName,
            contactEmail: vendor.contactEmail,
            contactPhone: vendor.contactPhone,
            city: vendor.city,
            state: vendor.state,
            upcomingEventCount: confirmedEvents.length,
            // OPE-1111 — always present, `[]` when empty rather than omitted.
            // An absent key and an empty gallery are the same thing to a
            // reader skimming JSON, and telling them apart is exactly what
            // this field exists to make possible.
            gallery,
            galleryCount: gallery.length,
            // EH1 hierarchy (raw column values + resolved parent objects)
            role: vendor.role,
            brandParentVendorId: vendor.brandParentVendorId,
            operatorParentVendorId: vendor.operatorParentVendorId,
            aliasOfVendorId: vendor.aliasOfVendorId,
            relationshipType: vendor.relationshipType,
            defaultChildDisplay: vendor.defaultChildDisplay,
            displayOverridePermitted: vendor.displayOverridePermitted,
            displayMode: vendor.displayMode,
            brandParent,
            operatorParent,
          }),
        ],
      };
    }
  );

  // ── get_promoter_details ──────────────────────────────────────
  server.tool(
    "get_promoter_details",
    "Get full details for an event promoter by slug or ID, including count of upcoming public events.",
    {
      slug: z.string().optional().describe("Promoter slug (URL-friendly name)"),
      id: z.string().optional().describe("Promoter ID (UUID)"),
    },
    async (params) => {
      if (!params.slug && !params.id) {
        return {
          content: [{ type: "text", text: "Provide either slug or id to look up a promoter." }],
          isError: true,
        };
      }

      const condition = params.id
        ? eq(promoters.id, params.id)
        : eq(promoters.slug, unsafeSlug(params.slug!));

      const detailQuery = (cond: SQL) =>
        db
          .select({
            id: promoters.id,
            companyName: promoters.companyName,
            slug: promoters.slug,
            description: promoters.description,
            website: promoters.website,
            socialLinks: promoters.socialLinks,
            logoUrl: promoters.logoUrl,
            verified: promoters.verified,
            createdAt: promoters.createdAt,
          })
          .from(promoters)
          .where(cond)
          .limit(1);

      let rows = await detailQuery(condition);

      // OPE-438 — slug-history fallback, matching the web route and
      // get_event_details. Only when a SLUG was supplied: an id miss is a
      // genuine miss, and there is no history to walk for it.
      let resolvedVia: string | null = null;
      if (rows.length === 0 && params.slug) {
        const target = await resolveSlugHistory(db, promoterSlugHistory, params.slug);
        if (target) {
          rows = await detailQuery(eq(promoters.slug, unsafeSlug(target)));
          if (rows.length > 0) resolvedVia = target;
        }
      }

      if (rows.length === 0) {
        return { content: [{ type: "text", text: "Promoter not found." }], isError: true };
      }

      const promoter = rows[0];

      // Count upcoming public events by this promoter
      const upcomingEvents = await db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.promoterId, promoter.id),
            publicEventWhere(),
            upcomingEndPredicate(new Date())
          )
        );

      return {
        content: [
          jsonContent({
            // OPE-438 — present only on a redirect, so a direct hit stays
            // clean. The distinction matters after a merge: a DIRECT hit on
            // the old slug means the tombstone was never renamed.
            ...(resolvedVia
              ? { requested_slug: params.slug, resolved_via_slug_history: true }
              : {}),
            id: promoter.id,
            companyName: promoter.companyName,
            slug: promoter.slug,
            description: promoter.description,
            website: promoter.website,
            socialLinks: promoter.socialLinks,
            logoUrl: promoter.logoUrl || null,
            verified: promoter.verified,
            upcomingEventCount: upcomingEvents.length,
          }),
        ],
      };
    }
  );

  // ── search_promoters ──────────────────────────────────────────
  server.tool(
    "search_promoters",
    "Search event promoters by name.",
    {
      query: z.string().optional().describe("Search by promoter/company name (partial match)"),
      limit: z.number().min(1).max(50).optional().describe("Max results (default 20)"),
      offset: z
        .number()
        .min(0)
        .optional()
        .describe("Number of results to skip for pagination (default 0)"),
    },
    async (params) => {
      const conditions = [];

      if (params.query) {
        // OPE-653 — 2 of 722 prod promoters: an em-dash and a curly apostrophe.
        conditions.push(nameOrSlugContains(params.query, promoters.companyName, promoters.slug));
      }

      const rows = await db
        .select({
          id: promoters.id,
          companyName: promoters.companyName,
          slug: promoters.slug,
          description: promoters.description,
          website: promoters.website,
          verified: promoters.verified,
        })
        .from(promoters)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .limit(params.limit ?? 20)
        .offset(params.offset ?? 0);

      const limit = params.limit ?? 20;
      const offset = params.offset ?? 0;

      const output = rows.map((r) => ({
        id: r.id,
        companyName: r.companyName,
        slug: r.slug,
        description: r.description ? r.description.slice(0, 200) : null,
        website: r.website,
        verified: r.verified,
      }));

      return {
        content: [
          jsonContent({
            count: output.length,
            offset,
            has_more: output.length === limit,
            promoters: output,
          }),
        ],
      };
    }
  );

  // ── get_vendor_events ──────────────────────────────────────────
  // K24 (2026-06-16): the reverse of list_event_vendors. The forward
  // direction (event → vendors) existed; the vendor → events traversal
  // previously required search_events + manual filtering or hand-walking
  // event_vendors. Same gating posture as the other public reads:
  //   - publicEventWhere() so PENDING/REJECTED *events* never leak, and
  //   - PUBLIC_VENDOR_STATUSES so a vendor's private application state
  //     (APPLIED / WAITLISTED / REJECTED links) is never surfaced — the
  //     returned application_status is therefore always APPROVED/CONFIRMED.
  server.tool(
    "get_vendor_events",
    "List the public events a vendor is linked to, with this vendor's per-event application status + participation type. Reverse of list_event_vendors. Gated like the other public reads: PENDING/REJECTED events never leak, and only public link statuses (APPROVED/CONFIRMED) are surfaced. Optional since/until (YYYY-MM-DD) bound by date overlap. A series event the vendor joins both series-wide and per-occurrence can appear more than once (distinguished by event_day_id).",
    {
      vendor_id: z.string().min(1).describe("Vendor ID (UUID or legacy hex)."),
      since: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("Lower date bound (YYYY-MM-DD): include events ending on/after this date."),
      until: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("Upper date bound (YYYY-MM-DD): include events starting on/before this date."),
      limit: z.number().min(1).max(50).optional().describe("Max results (default 20)"),
      offset: z
        .number()
        .min(0)
        .optional()
        .describe("Number of results to skip for pagination (default 0)"),
    },
    async (params) => {
      // Distinguish "no such vendor" (404) from "vendor with zero public
      // links" (empty list) — they mean different things to the caller.
      const vendorRows = await db
        .select({ id: vendors.id, businessName: vendors.businessName })
        .from(vendors)
        .where(eq(vendors.id, params.vendor_id))
        .limit(1);
      if (vendorRows.length === 0) {
        return { content: [{ type: "text", text: "Vendor not found." }], isError: true };
      }

      // Date-overlap bounds. since → event hasn't ended before `since`;
      // until → event starts on/before `until`. Bad parses are ignored
      // rather than failing the call.
      const dateConds = [];
      if (params.since) {
        const since = new Date(`${params.since}T00:00:00Z`);
        if (!isNaN(since.getTime())) dateConds.push(gte(events.endDate, since));
      }
      if (params.until) {
        const until = new Date(`${params.until}T23:59:59Z`);
        if (!isNaN(until.getTime())) dateConds.push(lte(events.startDate, until));
      }

      const limit = params.limit ?? 20;
      const offset = params.offset ?? 0;

      const rows = await db
        .select({
          eventId: events.id,
          eventName: events.name,
          eventSlug: events.slug,
          startDate: events.startDate,
          endDate: events.endDate,
          status: eventVendors.status,
          participationType: eventVendors.participationType,
          eventDayId: eventVendors.eventDayId,
          eventDayDate: eventDays.date,
          // EH3 P3.4 — series tagging (null until the backfill links events).
          seriesId: events.seriesId,
          seriesSlug: eventSeries.canonicalSlug,
          seriesEditionMode: eventSeries.editionMode,
          editionKey: events.editionKey,
          seriesName: eventSeries.name,
        })
        .from(eventVendors)
        .innerJoin(events, eq(eventVendors.eventId, events.id))
        .leftJoin(eventDays, eq(eventVendors.eventDayId, eventDays.id))
        .leftJoin(eventSeries, eq(events.seriesId, eventSeries.id))
        .where(
          and(
            eq(eventVendors.vendorId, vendorRows[0].id),
            inArray(eventVendors.status, [...PUBLIC_VENDOR_STATUSES]),
            publicEventWhere(),
            ...dateConds
          )
        )
        .orderBy(sql`${events.startDate} ASC`)
        .limit(limit)
        .offset(offset);

      const output = rows.map((r) => ({
        event_id: r.eventId,
        event_name: r.eventName,
        event_slug: r.eventSlug,
        dates: formatDateRange(r.startDate, r.endDate),
        application_status: r.status,
        participation_type: r.participationType,
        // K18 per-occurrence parity with list_event_vendors: null = series-wide.
        event_day_id: r.eventDayId,
        event_day_date: r.eventDayDate,
        // EH3 P3.4 — series + edition year so callers can group "shows by year".
        // Null/absent for standalone events (every event until the backfill).
        series_id: r.seriesId ?? null,
        series_slug: r.seriesSlug ?? null,
        series_name: r.seriesName ?? null,
        year: occurrenceYear(r.startDate),
        // OPE-1326 — on a multi-edition series two shows can share a year;
        // group by this instead. Null on every annual series.
        edition_key: r.seriesEditionMode === "multi" ? (r.editionKey ?? null) : null,
      }));

      return {
        content: [
          jsonContent({
            vendor: vendorRows[0].businessName,
            count: output.length,
            offset,
            has_more: output.length === limit,
            events: output,
          }),
        ],
      };
    }
  );
}
