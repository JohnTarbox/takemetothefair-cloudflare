/**
 * OPE-1562 — `create_series`: give a standalone recurring event (or several
 * editions of one fair) its event series, so `create_occurrence` can stage a
 * dates-TBD future edition under it.
 *
 * The gap it closes: `create_occurrence` needs a `series_id`; the only tool that
 * MINTS series, `backfill_event_series`, is a global clustering scan whose
 * commit is gated (EH3_P1_BACKFILL_ENABLED → 423) and which never forms a
 * single-occurrence series. So a fair with one edition and no parent could not
 * be pre-staged for next year (the Connors Waterville fairs, 2026-11-02).
 *
 * ── One resolver, not a second one ──────────────────────────────────────
 *
 * Every ingest path already parents a new event through
 * `attachEventToSeries` (@takemetothefair/event-series, OPE-472): key =
 * normalized name + venue, MATCH an existing series at that venue, else MINT
 * one (slug venue-suffixed on clash). This tool calls exactly that, per named
 * event. So its dedup is the ingest dedup — it joins an existing series rather
 * than minting a duplicate — and it inherits the resolver's refusals: no venue,
 * no usable name. A second implementation is how a fix lands in one of two
 * parallel paths.
 *
 * ── What it refuses (writes nothing) ─────────────────────────────────────
 *
 *   - an id that is not an event, or is a merge tombstone, or REJECTED
 *   - an event with no venue AND no state (the resolver would put every
 *     "Holiday Craft Fair" in New England under one parent — the reason it
 *     skips)
 *   - several events that would NOT land in one series (different venues or
 *     different names): the resolver deliberately keeps those apart, so asking
 *     for "one series" from them is a contradiction to surface, not resolve.
 *
 * An event that ALREADY has a series is reported and left alone — the attach is
 * `series_id IS NULL`-guarded, so this can never re-parent anything.
 *
 * ── Venue-less (statewide) events — OPE-1941 ──────────────────────────────
 *
 * A statewide tour (Maine Pottery Tour) has no venue in any year, so the
 * name+venue key never fits it. For an event with `venue_id IS NULL` and a
 * `state_code`, the key is name + STATE instead: it joins the series that
 * already holds a venue-less edition of the same name in the same state, or
 * mints a venue-less series if none does. Two or more such series is
 * ambiguous: it refuses and lists them. The shared ingest resolver is NOT
 * changed: ingest still skips venue-less rows, and only this operator tool
 * keys on state.
 *
 * DRY RUN BY DEFAULT: returns the plan (would match series X / would create a
 * series named Y). `dry_run:false` attaches, writes one admin_actions row
 * (`series.promote`), and reads every event's series_id back.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  attachEventToSeries,
  seriesNameKey,
  stripNameEditionSuffix,
} from "@takemetothefair/event-series";
import {
  buildFieldHistoryRows,
  recordFieldHistory,
} from "@takemetothefair/db-schema/field-history";
import { appendSlugSegment, createSlug } from "@takemetothefair/utils";
import { adminActions, events, eventSeries } from "../schema.js";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";
import { jsonContent } from "../helpers.js";

export interface PromoteCandidate {
  id: string;
  name: string;
  slug: string;
  status: string;
  venueId: string | null;
  promoterId: string | null;
  seriesId: string | null;
  mergedInto: string | null;
  /** OPE-1941 — the key for a venue-less (statewide) event. */
  stateCode?: string | null;
  isStatewide?: boolean | null;
}

/** OPE-1941 — the state a venue-less event is keyed on, or null. */
export function statewideStateOf(
  e: Pick<PromoteCandidate, "venueId" | "stateCode">
): string | null {
  if (e.venueId) return null;
  const st = e.stateCode?.trim().toUpperCase();
  return st ? st : null;
}

export interface PromotePlan {
  /** Events that will be attached (series_id currently NULL). */
  toAttach: PromoteCandidate[];
  /** Events already in a series — reported, never touched. */
  alreadyInSeries: Array<{ id: string; slug: string; seriesId: string }>;
  /** Reasons nothing may be written. Empty = applicable. */
  problems: string[];
  /** Ids examined — the landmark beside an empty problem list. */
  examined: number;
}

/** Pure planner — unit-tested; the tool loads the rows and applies the plan. */
export function planPromoteToSeries(
  requestedIds: readonly string[],
  rows: readonly PromoteCandidate[]
): PromotePlan {
  const plan: PromotePlan = { toAttach: [], alreadyInSeries: [], problems: [], examined: 0 };
  const byId = new Map(rows.map((r) => [r.id, r]));
  const groupKeys = new Set<string>();

  for (const id of new Set(requestedIds)) {
    plan.examined++;
    const e = byId.get(id);
    if (!e) {
      plan.problems.push(`${id} is not an event`);
      continue;
    }
    if (e.mergedInto) {
      plan.problems.push(`${e.slug} is a merge tombstone (merged into ${e.mergedInto})`);
      continue;
    }
    if (e.status === "REJECTED") {
      plan.problems.push(`${e.slug} is REJECTED`);
      continue;
    }
    if (e.seriesId) {
      plan.alreadyInSeries.push({ id: e.id, slug: e.slug, seriesId: e.seriesId });
      continue;
    }
    const state = statewideStateOf(e);
    if (!e.venueId && !state) {
      plan.problems.push(
        `${e.slug} has no venue and no state — set one with update_event first (a series is keyed on name + venue, or name + state for a statewide event)`
      );
      continue;
    }
    const key = seriesNameKey(e.name);
    if (!key) {
      plan.problems.push(`${e.slug} has no usable name to key a series on`);
      continue;
    }
    groupKeys.add(e.venueId ? `${key}\u0000${e.venueId}` : `${key}\u0000state:${state}`);
    plan.toAttach.push(e);
  }

  if (groupKeys.size > 1) {
    plan.problems.push(
      `these events would form ${groupKeys.size} separate series (different names or venues) — call create_series once per fair`
    );
  }
  if (plan.toAttach.length === 0 && plan.problems.length === 0) {
    plan.problems.push("nothing to do: every named event already belongs to a series");
  }
  return plan;
}

export function registerCreateSeriesTool(server: McpServer, db: Db, auth: AuthContext) {
  if (auth.role !== "ADMIN") return;

  server.tool(
    "create_series",
    [
      "Give a standalone recurring event its event series (or put several editions of",
      "ONE fair under one series), so create_occurrence can then stage a dates-TBD",
      "future edition. Uses the same name+venue resolver every ingest path uses: it",
      "JOINS an existing series for that fair at that venue if one exists, otherwise",
      "creates one (works for a single event — no 2-occurrence minimum, no env flag).",
      "A venue-less statewide event (no venue, has a state_code) is keyed on name + state",
      "instead: it joins the series holding a venue-less edition of that name in that state,",
      "else a new venue-less series is made; 2+ such series is refused as ambiguous.",
      "Refuses, writing nothing: unknown ids, merge tombstones, REJECTED events,",
      "events with neither venue nor state, or events that would form different series",
      "(different names or venues — call once per fair). Events already in a series are reported",
      "and left alone; it never re-parents. DRY RUN by default — returns the plan;",
      "pass dry_run:false to apply. Audited in admin_actions (series.promote).",
    ].join(" "),
    {
      event_ids: z
        .array(z.string().min(1))
        .min(1)
        .max(20)
        .describe("Event ids — one fair: a single standalone event, or its several editions."),
      dry_run: z.boolean().optional().describe("Default true: return the plan only."),
      reason: z.string().max(500).optional().describe("Why — recorded in the audit row."),
    },
    async (params) => {
      const dryRun = params.dry_run !== false;
      const rows = await db
        .select({
          id: events.id,
          name: events.name,
          slug: events.slug,
          status: events.status,
          venueId: events.venueId,
          promoterId: events.promoterId,
          seriesId: events.seriesId,
          mergedInto: events.mergedInto,
          stateCode: events.stateCode,
          isStatewide: events.isStatewide,
        })
        .from(events)
        .where(inArray(events.id, params.event_ids));
      const plan = planPromoteToSeries(params.event_ids, rows as PromoteCandidate[]);

      const base = {
        examined: plan.examined,
        already_in_series: plan.alreadyInSeries,
        problems: plan.problems,
      };
      if (plan.problems.length > 0) {
        return { content: [jsonContent({ applied: false, dry_run: dryRun, ...base })] };
      }

      // Preview: does a series for this fair already exist at this venue (or,
      // for a statewide event, in this state)?
      const lead = plan.toAttach[0];
      const key = seriesNameKey(lead.name);
      const state = statewideStateOf(lead);
      let existing: { id: string; name: string; slug: string } | null = null;
      let mintSlug: string | null = null;
      if (state) {
        const candidates = await findStatewideSeries(db, key, state);
        if (candidates.length > 1) {
          return {
            content: [
              jsonContent({
                applied: false,
                dry_run: dryRun,
                ...base,
                problems: [
                  `${candidates.length} series already hold a venue-less "${stripNameEditionSuffix(lead.name)}" in ${state}: ambiguous. Use move_event_to_series with the one you mean`,
                ],
                candidates,
              }),
            ],
          };
        }
        existing = candidates[0] ?? null;
        if (!existing) {
          mintSlug = await freeStatewideSlug(db, stripNameEditionSuffix(lead.name), state);
          if (!mintSlug) {
            return {
              content: [
                jsonContent({
                  applied: false,
                  dry_run: dryRun,
                  ...base,
                  problems: [
                    `no free slug for a new "${stripNameEditionSuffix(lead.name)}" series in ${state}: both the plain and the state-suffixed slug are taken`,
                  ],
                }),
              ],
            };
          }
        }
      } else {
        const atVenue = await db
          .select({ id: eventSeries.id, name: eventSeries.name, slug: eventSeries.canonicalSlug })
          .from(eventSeries)
          .where(eq(eventSeries.venueId, lead.venueId as string));
        existing = atVenue.find((s) => seriesNameKey(s.name) === key) ?? null;
      }
      const preview = existing
        ? { outcome: "would_match", series_id: existing.id, canonical_slug: existing.slug }
        : {
            outcome: "would_create",
            series_name: stripNameEditionSuffix(lead.name),
            ...(mintSlug ? { canonical_slug: mintSlug, venue: null, keyed_on_state: state } : {}),
          };

      if (dryRun) {
        return {
          content: [
            jsonContent({
              applied: false,
              dry_run: true,
              ...preview,
              to_attach: plan.toAttach.map((e) => ({ id: e.id, slug: e.slug })),
              ...base,
            }),
          ],
        };
      }

      const results: Array<{ id: string; outcome: string; reason?: string }> = [];
      if (state) {
        // OPE-1941 — statewide: the shared resolver skips venue-less rows, so
        // match/mint here and attach with the same IS NULL guard it uses.
        let seriesId = existing?.id ?? null;
        let outcome = "matched";
        if (!seriesId && mintSlug) {
          seriesId = crypto.randomUUID();
          outcome = "created";
          const now = new Date();
          await db.insert(eventSeries).values({
            id: seriesId,
            canonicalSlug: mintSlug as never,
            name: stripNameEditionSuffix(lead.name),
            venueId: null,
            promoterId: lead.promoterId ?? null,
            recurrenceRule: null,
            createdAt: now,
            updatedAt: now,
          });
        }
        for (const e of plan.toAttach) {
          const attached = await db
            .update(events)
            .set({ seriesId })
            .where(and(eq(events.id, e.id), isNull(events.seriesId)))
            .returning({ id: events.id });
          if (attached.length > 0) {
            await recordFieldHistory(
              db as never,
              buildFieldHistoryRows({
                table: events,
                entityType: "event",
                entityId: e.id,
                before: { seriesId: null },
                patch: { seriesId },
                actor: auth.userId ?? "mcp:unknown",
                source: "mcp:create_series",
              })
            );
          }
          results.push({ id: e.id, outcome: attached.length > 0 ? outcome : "skipped" });
          outcome = "matched"; // the rest join the series the first one minted
        }
      }
      for (const e of state ? [] : plan.toAttach) {
        const r = await attachEventToSeries(db, e.id, {
          name: e.name,
          venueId: e.venueId as string,
          promoterId: e.promoterId ?? null,
        });
        results.push({ id: e.id, outcome: r.outcome, ...(r.reason ? { reason: r.reason } : {}) });
      }

      // Read back the stored fact rather than trusting the resolver's return.
      const after = await db
        .select({ id: events.id, seriesId: events.seriesId })
        .from(events)
        .where(
          inArray(
            events.id,
            plan.toAttach.map((e) => e.id)
          )
        );
      const seriesIds = [...new Set(after.map((a) => a.seriesId).filter(Boolean))] as string[];
      const unparented = after.filter((a) => !a.seriesId).map((a) => a.id);
      const ok = unparented.length === 0 && seriesIds.length === 1;

      const [series] = seriesIds.length
        ? await db
            .select({ id: eventSeries.id, slug: eventSeries.canonicalSlug, name: eventSeries.name })
            .from(eventSeries)
            .where(eq(eventSeries.id, seriesIds[0]))
        : [];

      await db.insert(adminActions).values({
        action: "series.promote",
        actorUserId: auth.userId ?? null,
        targetType: "event_series",
        targetId: seriesIds[0] ?? lead.id,
        payloadJson: JSON.stringify({
          event_ids: plan.toAttach.map((e) => e.id),
          results,
          series_ids_after: seriesIds,
          reason: params.reason ?? null,
        }),
        createdAt: new Date(),
      });

      return {
        content: [
          jsonContent({
            applied: ok,
            dry_run: false,
            series: series ?? null,
            results,
            ...(ok
              ? {}
              : {
                  problems: [
                    ...(unparented.length
                      ? [`still unparented after attach: ${unparented.join(", ")}`]
                      : []),
                    ...(seriesIds.length > 1
                      ? [`events landed in ${seriesIds.length} series`]
                      : []),
                  ],
                }),
            examined: plan.examined,
            already_in_series: plan.alreadyInSeries,
            next: ok
              ? `create_occurrence({ series_id: "${seriesIds[0]}", year: <YYYY> }) stages a dates-TBD edition`
              : undefined,
          }),
        ],
        ...(ok ? {} : { isError: true }),
      };
    }
  );
}

/**
 * OPE-1941 — series that already hold a live venue-less edition of this name
 * in this state. Keyed on the EDITIONS, not the series row: a series row has no
 * state column, and the 2026 Maine Pottery Tour series is venue-less too.
 */
export async function findStatewideSeries(
  db: Db,
  key: string,
  state: string
): Promise<Array<{ id: string; name: string; slug: string }>> {
  const rows = await db
    .select({ id: eventSeries.id, name: eventSeries.name, slug: eventSeries.canonicalSlug })
    .from(events)
    .innerJoin(eventSeries, eq(events.seriesId, eventSeries.id))
    .where(
      and(
        isNull(events.venueId),
        isNull(events.mergedInto),
        sql`upper(trim(${events.stateCode})) = ${state}`
      )
    );
  const seen = new Map<string, { id: string; name: string; slug: string }>();
  for (const r of rows) if (seriesNameKey(r.name) === key && !seen.has(r.id)) seen.set(r.id, r);
  return [...seen.values()];
}

/** The plain slug, else `<slug>-<state>`; null when both are taken. */
async function freeStatewideSlug(db: Db, name: string, state: string): Promise<string | null> {
  const base = createSlug(name);
  for (const candidate of [base, appendSlugSegment(base, state.toLowerCase())]) {
    const clash = await db
      .select({ id: eventSeries.id })
      .from(eventSeries)
      .where(eq(eventSeries.canonicalSlug, candidate))
      .limit(1);
    if (clash.length === 0) return candidate;
  }
  return null;
}
