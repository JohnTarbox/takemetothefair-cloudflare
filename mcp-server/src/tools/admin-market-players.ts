/**
 * OPE-414 — the market-player register's tool surface.
 *
 * Six admin-only tools over the three tables added in drizzle/0194. The design
 * constraints worth knowing before editing:
 *
 *   - `upsert_market_player` is idempotent on `domain`, so a monthly sweep or a
 *     re-run of the seed updates in place. That is what makes it safe for the
 *     analyst to load the full brief later over these rows.
 *   - Upsert only overwrites fields the caller actually supplied. A sweep that
 *     re-checks `has_schema` must not blank out the `owner` somebody
 *     researched by hand, and a naive `set: {...allFields}` would do exactly
 *     that with undefined.
 *   - Snapshots and SERP ranks are INSERT-only. The trend is the product; an
 *     update-in-place tool would quietly destroy it, so none is offered.
 *   - OPE-414 rework (drizzle/0457): role, supplier link and source reliability
 *     are three ORTHOGONAL facts. `roles` is a set (a rival can also be one of
 *     our promoters), `promoter_id` names which promoter when `supplier` is a
 *     role, and `reliability` says how far to trust the site as a source.
 *     `relationship` stays the single primary posture for existing callers.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { and, desc, eq, sql } from "drizzle-orm";
import { jsonContent } from "../helpers.js";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";
import {
  marketPlayers,
  marketPlayerSnapshots,
  marketPlayerSerpRanks,
  MARKET_PLAYER_ORG_CLASSES,
  MARKET_PLAYER_RELATIONSHIPS,
  MARKET_PLAYER_THREAT_LEVELS,
  MARKET_PLAYER_THREAT_TRENDS,
  MARKET_PLAYER_STATUSES,
  MARKET_PLAYER_ROLES,
  MARKET_PLAYER_RELIABILITY,
  promoters,
} from "../schema.js";

type Role = (typeof MARKET_PLAYER_ROLES)[number];
type Relationship = (typeof MARKET_PLAYER_RELATIONSHIPS)[number];

/** Parse the stored JSON roles set. A row the 0457 backfill never reached
 *  (roles NULL) falls back to its scalar relationship, so a reader never sees
 *  an empty set for a row that plainly has a posture. */
export function rolesOf(row: { roles: string | null; relationship: string }): Role[] {
  if (row.roles) {
    try {
      const parsed = JSON.parse(row.roles);
      if (Array.isArray(parsed)) {
        return parsed.filter((r): r is Role =>
          (MARKET_PLAYER_ROLES as readonly string[]).includes(r)
        );
      }
    } catch {
      // fall through to the scalar
    }
  }
  return [row.relationship as Role];
}

/** Work out the roles set an upsert should store. Pure, so it is tested alone.
 *
 *  - explicit `roles` win, as a de-duplicated set in canonical order;
 *  - a `relationship` change with no `roles` swaps the old posture out of the
 *    existing set for the new one (competitor → partner must not leave the row
 *    still claiming to be a competitor), keeping any other roles such as supplier;
 *  - the primary `relationship` is always a member of the set. */
export function resolveRoles(input: {
  roles?: readonly Role[];
  relationship?: Relationship;
  existing?: { roles: string | null; relationship: string } | null;
}): { roles: Role[]; relationship: Relationship | undefined } {
  const relationship = input.relationship;
  let set: Role[];
  if (input.roles && input.roles.length > 0) {
    set = [...input.roles];
  } else if (input.existing) {
    const current = rolesOf(input.existing);
    set =
      relationship && relationship !== input.existing.relationship
        ? current.filter((r) => r !== input.existing!.relationship)
        : current;
  } else {
    set = [relationship ?? "neutral"];
  }
  if (relationship) set.push(relationship);
  const roles = MARKET_PLAYER_ROLES.filter((r) => set.includes(r));
  // With roles given but no relationship, keep the scalar consistent: if the
  // current posture is not in the new set, take the first posture-type role.
  let rel = relationship;
  if (!rel && input.roles && input.roles.length > 0) {
    const current = (input.existing?.relationship ?? "neutral") as Relationship;
    if (!roles.includes(current as Role)) {
      rel = (roles.find((r) => r !== "supplier") as Relationship | undefined) ?? undefined;
    }
  }
  return { roles, relationship: rel };
}

/** A register row as tools return it: `roles` as an array, not a JSON string. */
function present<T extends { roles: string | null; relationship: string }>(row: T) {
  return { ...row, roles: rolesOf(row) };
}

/** Normalize whatever the caller passed into a bare registrable domain:
 *  strip scheme, `www.`, any path, and lowercase. Without this the same site
 *  arrives as `https://VisitMaine.com/` one month and `visitmaine.com` the
 *  next, and the "idempotent on domain" guarantee silently becomes two rows. */
export function normalizeDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0]
    .replace(/\.$/, "");
}

/** Drop undefined keys so an upsert never writes NULL over a field the caller
 *  simply did not mention. */
function definedOnly<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** `jsonContent` returns ONE content item; the SDK wants the envelope. */
function reply(data: unknown) {
  return { content: [jsonContent(data)] };
}

async function resolvePlayer(db: Db, domainOrId: string) {
  const domain = normalizeDomain(domainOrId);
  const [byDomain] = await db
    .select()
    .from(marketPlayers)
    .where(eq(marketPlayers.domain, domain))
    .limit(1);
  if (byDomain) return byDomain;
  const [byId] = await db
    .select()
    .from(marketPlayers)
    .where(eq(marketPlayers.id, domainOrId))
    .limit(1);
  return byId ?? null;
}

export function registerMarketPlayerTools(server: McpServer, db: Db, auth: AuthContext) {
  if (auth.role !== "ADMIN") return;

  server.tool(
    "list_market_players",
    [
      "OPE-414 — list the market-player register: external sites that list the same events we do.",
      "",
      "⚠️ NOT all of them are competitors, and the two axes say so separately:",
      "`org_class` is what the organization IS (for_profit / nonprofit / government /",
      "individual), `relationship` is what it is TO US (competitor / aggregator / partner /",
      "citation_source / neutral). visitmaine.com and maine.gov are government",
      "citation_sources — filtering on relationship='competitor' is how you avoid treating",
      "a partner as a threat. A player can hold several `roles` at once — filter `role='supplier'`",
      "to find rivals that are also our own promoters. `reliability` says how far to trust it as a",
      "source. Admin only.",
    ].join(" "),
    {
      relationship: z.enum(MARKET_PLAYER_RELATIONSHIPS).optional(),
      role: z
        .enum(MARKET_PLAYER_ROLES)
        .optional()
        .describe(
          "Match players holding this role in their roles SET (e.g. 'supplier' finds rivals that are also our promoters)."
        ),
      reliability: z.enum(MARKET_PLAYER_RELIABILITY).optional(),
      org_class: z.enum(MARKET_PLAYER_ORG_CLASSES).optional(),
      type: z.string().optional().describe("Free-text type, exact match (e.g. 'directory')."),
      threat_level: z.enum(MARKET_PLAYER_THREAT_LEVELS).optional(),
      status: z.enum(MARKET_PLAYER_STATUSES).optional(),
      limit: z.number().int().min(1).max(200).optional().default(100),
    },
    async (params) => {
      const conditions = [
        params.relationship ? eq(marketPlayers.relationship, params.relationship) : undefined,
        params.role
          ? sql`(EXISTS (SELECT 1 FROM json_each(coalesce(${marketPlayers.roles}, json_array(${marketPlayers.relationship}))) WHERE value = ${params.role}))`
          : undefined,
        params.reliability ? eq(marketPlayers.reliability, params.reliability) : undefined,
        params.org_class ? eq(marketPlayers.orgClass, params.org_class) : undefined,
        params.type ? eq(marketPlayers.type, params.type) : undefined,
        params.threat_level ? eq(marketPlayers.threatLevel, params.threat_level) : undefined,
        params.status ? eq(marketPlayers.status, params.status) : undefined,
      ].filter((c): c is NonNullable<typeof c> => c !== undefined);

      const rows = await db
        .select()
        .from(marketPlayers)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(marketPlayers.domain)
        .limit(params.limit ?? 100);

      return reply({
        count: rows.length,
        filters_applied: definedOnly({
          relationship: params.relationship,
          role: params.role,
          reliability: params.reliability,
          org_class: params.org_class,
          type: params.type,
          threat_level: params.threat_level,
          status: params.status,
        }),
        players: rows.map(present),
      });
    }
  );

  server.tool(
    "get_market_player",
    [
      "OPE-414 — one market player with its roles set, its linked promoter (when it is one of our",
      "suppliers), its source reliability, its latest snapshot and most recent SERP ranks.",
      "Accepts a domain (in any form — scheme/www/path are stripped) or the row id.",
      "Admin only.",
    ].join(" "),
    {
      domain: z.string().min(1).describe("Domain or row id."),
      rank_limit: z.number().int().min(1).max(50).optional().default(10),
    },
    async (params) => {
      const player = await resolvePlayer(db, params.domain);
      if (!player) {
        return reply({ found: false, domain: normalizeDomain(params.domain) });
      }
      const [snapshots, ranks, promoterRows] = await Promise.all([
        db
          .select()
          .from(marketPlayerSnapshots)
          .where(eq(marketPlayerSnapshots.playerId, player.id))
          .orderBy(desc(marketPlayerSnapshots.snapshotAt))
          .limit(5),
        db
          .select()
          .from(marketPlayerSerpRanks)
          .where(eq(marketPlayerSerpRanks.playerId, player.id))
          .orderBy(desc(marketPlayerSerpRanks.checkedAt))
          .limit(params.rank_limit ?? 10),
        player.promoterId
          ? db
              .select({
                id: promoters.id,
                companyName: promoters.companyName,
                slug: promoters.slug,
              })
              .from(promoters)
              .where(eq(promoters.id, player.promoterId))
              .limit(1)
          : Promise.resolve([]),
      ]);
      return reply({
        found: true,
        player: present(player),
        promoter: promoterRows[0] ?? null,
        latest_snapshot: snapshots[0] ?? null,
        recent_snapshots: snapshots,
        recent_ranks: ranks,
        // Stated rather than implied: an empty list here means nobody has
        // measured this player yet, NOT that it has no presence.
        note:
          snapshots.length === 0
            ? "No snapshots recorded — this player has never been measured, which is not the same as measuring zero."
            : undefined,
      });
    }
  );

  server.tool(
    "upsert_market_player",
    [
      "OPE-414 — create or update one market player. Idempotent on `domain`, so re-running a",
      "seed or a monthly sweep updates in place instead of duplicating.",
      "",
      "Only the fields you pass are written: omitted fields keep their existing values, so a",
      "sweep that re-checks has_schema cannot blank out an `owner` somebody researched by hand.",
      "",
      "Set `relationship` deliberately — it is our posture, not a fact about them. A government",
      "tourism board that lists our events is a citation_source, not a competitor.",
      "",
      "`roles` is a SET: a site can be a competitor AND a supplier (one of our own promoters) at",
      "once. Passing `roles` replaces the set. `promoter_id` links the supplier to our promoter and",
      "requires `supplier` among the roles. `reliability` + `source_last_synced_at` record how far",
      "to trust the site as a source, independently of its role. Admin only.",
    ].join(" "),
    {
      domain: z.string().min(1),
      name: z.string().optional(),
      relationship: z.enum(MARKET_PLAYER_RELATIONSHIPS).optional(),
      roles: z
        .array(z.enum(MARKET_PLAYER_ROLES))
        .min(1)
        .optional()
        .describe("The full roles SET; replaces the stored set. e.g. ['competitor','supplier']."),
      promoter_id: z
        .string()
        .optional()
        .describe("Our promoter this site is. Requires 'supplier' in roles. Pass '' to clear."),
      reliability: z.enum(MARKET_PLAYER_RELIABILITY).optional(),
      source_last_synced_at: z
        .string()
        .optional()
        .describe("ISO date the site's own content was last observed current."),
      org_class: z.enum(MARKET_PLAYER_ORG_CLASSES).optional(),
      type: z.string().optional(),
      geo_scope: z.string().optional(),
      owner: z.string().optional(),
      registered_at: z.string().optional().describe("ISO date the domain was registered."),
      business_model: z.string().optional(),
      pricing: z.string().optional(),
      tech_stack: z.string().optional(),
      has_schema: z.boolean().optional(),
      has_llms_txt: z.boolean().optional(),
      threat_level: z.enum(MARKET_PLAYER_THREAT_LEVELS).optional(),
      threat_trend: z.enum(MARKET_PLAYER_THREAT_TRENDS).optional(),
      status: z.enum(MARKET_PLAYER_STATUSES).optional(),
      notes: z.string().optional(),
      mark_checked: z
        .boolean()
        .optional()
        .describe("Stamp last_checked_at = now. Pass true when this call reflects a real look."),
    },
    async (params) => {
      const domain = normalizeDomain(params.domain);
      if (!domain) {
        return reply({ ok: false, error: "domain resolved to empty after normalization" });
      }
      const now = new Date();
      const registeredAt = params.registered_at ? new Date(params.registered_at) : undefined;
      if (registeredAt && Number.isNaN(registeredAt.getTime())) {
        return reply({ ok: false, error: `unparseable registered_at: ${params.registered_at}` });
      }

      const sourceLastSyncedAt = params.source_last_synced_at
        ? new Date(params.source_last_synced_at)
        : undefined;
      if (sourceLastSyncedAt && Number.isNaN(sourceLastSyncedAt.getTime())) {
        return reply({
          ok: false,
          error: `unparseable source_last_synced_at: ${params.source_last_synced_at}`,
        });
      }

      const existing = await resolvePlayer(db, domain);
      const touchesRoles = params.roles !== undefined || params.relationship !== undefined;
      const resolved = touchesRoles
        ? resolveRoles({ roles: params.roles, relationship: params.relationship, existing })
        : null;
      const finalRoles = resolved?.roles ?? (existing ? rolesOf(existing) : ["neutral" as Role]);

      // promoter_id is only meaningful for a supplier. Check against the roles
      // the row WILL have, so dropping 'supplier' while a link stands is refused
      // too, not just adding a link to a non-supplier.
      const promoterId =
        params.promoter_id === undefined ? undefined : params.promoter_id.trim() || null;
      const finalPromoterId =
        promoterId !== undefined ? promoterId : (existing?.promoterId ?? null);
      if (finalPromoterId && !finalRoles.includes("supplier")) {
        return reply({
          ok: false,
          error:
            "promoter_id is set but 'supplier' is not among the roles — add 'supplier' to roles, or clear promoter_id with ''",
        });
      }
      if (promoterId) {
        const [p] = await db
          .select({ id: promoters.id })
          .from(promoters)
          .where(eq(promoters.id, promoterId))
          .limit(1);
        if (!p) return reply({ ok: false, error: `no promoter with id '${promoterId}'` });
      }

      const fields = definedOnly({
        name: params.name,
        relationship: resolved?.relationship,
        roles: resolved ? JSON.stringify(resolved.roles) : undefined,
        promoterId,
        reliability: params.reliability,
        sourceLastSyncedAt,
        reliabilityCheckedAt: params.reliability !== undefined ? now : undefined,
        orgClass: params.org_class,
        type: params.type,
        geoScope: params.geo_scope,
        owner: params.owner,
        registeredAt,
        businessModel: params.business_model,
        pricing: params.pricing,
        techStack: params.tech_stack,
        hasSchema: params.has_schema,
        hasLlmsTxt: params.has_llms_txt,
        threatLevel: params.threat_level,
        threatTrend: params.threat_trend,
        status: params.status,
        notes: params.notes,
        lastCheckedAt: params.mark_checked ? now : undefined,
      });

      await db
        .insert(marketPlayers)
        .values({
          domain,
          createdAt: now,
          updatedAt: now,
          // A new row always gets a roles set, even when the caller named none.
          roles: JSON.stringify(finalRoles),
          ...fields,
        })
        .onConflictDoUpdate({
          target: marketPlayers.domain,
          set: { ...fields, updatedAt: now },
        });

      const saved = await resolvePlayer(db, domain);
      return reply({
        ok: true,
        action: existing ? "updated" : "created",
        fields_written: Object.keys(fields),
        player: saved ? present(saved) : null,
      });
    }
  );

  server.tool(
    "add_market_player_snapshot",
    [
      "OPE-414 — record one metric observation for a market player. APPEND-ONLY: every call is a",
      "new row, because the trend is the point and overwriting a prior count would erase it.",
      "",
      "Leave a metric out rather than guessing it — NULL means 'not countable on this visit',",
      "which is a real and useful observation. `source_url` makes a surprising number auditable.",
      "Admin only.",
    ].join(" "),
    {
      domain: z.string().min(1),
      event_count: z.number().int().min(0).optional(),
      ne_event_count: z.number().int().min(0).optional(),
      search_visibility: z.number().optional(),
      notes: z
        .string()
        .optional()
        .describe("Include the UNIT for search_visibility here — an unlabelled number rots fast."),
      source_url: z.string().optional(),
      snapshot_at: z.string().optional().describe("ISO timestamp; defaults to now."),
    },
    async (params) => {
      const player = await resolvePlayer(db, params.domain);
      if (!player) {
        return reply({
          ok: false,
          error: `no market player for domain '${normalizeDomain(params.domain)}' — create it with upsert_market_player first`,
        });
      }
      const snapshotAt = params.snapshot_at ? new Date(params.snapshot_at) : new Date();
      if (Number.isNaN(snapshotAt.getTime())) {
        return reply({ ok: false, error: `unparseable snapshot_at: ${params.snapshot_at}` });
      }
      const now = new Date();
      await db.insert(marketPlayerSnapshots).values({
        playerId: player.id,
        eventCount: params.event_count ?? null,
        neEventCount: params.ne_event_count ?? null,
        searchVisibility: params.search_visibility ?? null,
        notes: params.notes ?? null,
        sourceUrl: params.source_url ?? null,
        snapshotAt,
        createdAt: now,
      });
      // Recording an observation IS a check.
      await db
        .update(marketPlayers)
        .set({ lastCheckedAt: snapshotAt })
        .where(eq(marketPlayers.id, player.id));

      const [{ n }] = await db
        .select({ n: sql<number>`count(*)` })
        .from(marketPlayerSnapshots)
        .where(eq(marketPlayerSnapshots.playerId, player.id));
      return reply({ ok: true, domain: player.domain, total_snapshots: Number(n) });
    }
  );

  server.tool(
    "record_market_player_serp_rank",
    [
      "OPE-414 — record where a market player ranked for one query, in one market, at one moment.",
      "",
      "Omit `position` when you searched and did NOT find them in range: that is a real",
      "observation (they are not ranking) and is different from never having checked, which is",
      "simply the absence of a row. Admin only.",
    ].join(" "),
    {
      domain: z.string().min(1),
      query: z.string().min(1).describe("The search query exactly as issued."),
      market: z.string().optional().describe("e.g. 'Bangor, ME'. Omit for national."),
      position: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("1-based SERP position. OMIT if not found in range."),
      ranking_url: z.string().optional(),
      checked_at: z.string().optional().describe("ISO timestamp; defaults to now."),
    },
    async (params) => {
      const player = await resolvePlayer(db, params.domain);
      if (!player) {
        return reply({
          ok: false,
          error: `no market player for domain '${normalizeDomain(params.domain)}' — create it with upsert_market_player first`,
        });
      }
      const checkedAt = params.checked_at ? new Date(params.checked_at) : new Date();
      if (Number.isNaN(checkedAt.getTime())) {
        return reply({ ok: false, error: `unparseable checked_at: ${params.checked_at}` });
      }
      await db.insert(marketPlayerSerpRanks).values({
        playerId: player.id,
        query: params.query.trim(),
        market: params.market ?? null,
        position: params.position ?? null,
        rankingUrl: params.ranking_url ?? null,
        checkedAt,
        createdAt: new Date(),
      });
      return reply({
        ok: true,
        domain: player.domain,
        query: params.query.trim(),
        position: params.position ?? null,
        recorded_as: params.position ? "ranked" : "not-found-in-range",
      });
    }
  );

  server.tool(
    "get_market_player_trend",
    [
      "OPE-414 — the observation series for one player: snapshots and SERP ranks oldest-first,",
      "which is the shape you want for 'is this site growing into our market or drifting out'.",
      "",
      "A single data point is not a trend, and the response says so explicitly rather than",
      "letting one snapshot be read as a direction. Admin only.",
    ].join(" "),
    {
      domain: z.string().min(1),
      limit: z.number().int().min(1).max(100).optional().default(50),
    },
    async (params) => {
      const player = await resolvePlayer(db, params.domain);
      if (!player) {
        return reply({ found: false, domain: normalizeDomain(params.domain) });
      }
      const [snapshots, ranks] = await Promise.all([
        db
          .select()
          .from(marketPlayerSnapshots)
          .where(eq(marketPlayerSnapshots.playerId, player.id))
          .orderBy(marketPlayerSnapshots.snapshotAt)
          .limit(params.limit ?? 50),
        db
          .select()
          .from(marketPlayerSerpRanks)
          .where(eq(marketPlayerSerpRanks.playerId, player.id))
          .orderBy(marketPlayerSerpRanks.checkedAt)
          .limit(params.limit ?? 50),
      ]);
      return reply({
        found: true,
        domain: player.domain,
        relationship: player.relationship,
        roles: rolesOf(player),
        reliability: player.reliability,
        org_class: player.orgClass,
        snapshots,
        serp_ranks: ranks,
        trend_readable: snapshots.length >= 2,
        note:
          snapshots.length < 2
            ? `${snapshots.length} snapshot(s) — not enough for a trend. Two observations at different times are the minimum.`
            : undefined,
      });
    }
  );
}
