/**
 * K27 — auto-roll a recurring event into a next-occurrence TENTATIVE edition.
 *
 * When a recurring event (events.recurrence_rule = FREQ=YEARLY[;INTERVAL=n])
 * passes and transitions to lifecycle_status='OCCURRED', we spawn next year's
 * edition so the accumulated SEO equity + enrichment (image, description,
 * vendor fee, categories) carries forward instead of being re-discovered from
 * scratch. Called from TWO sites with identical behavior:
 *   - the daily OCCURRED auto-transition sweep (event-occurred-sweep.ts), and
 *   - the manual update_event_lifecycle tool, when an admin sets OCCURRED.
 *
 * Both pass only an eventId — this function owns the full-row fetch and the
 * "what gets inherited" decision, so a partial caller object can never produce
 * a hollow edition.
 *
 * OPE-1834 (John 2026-12-22, option A) — the job had never created a page:
 * of 1,416 APPROVED 2026 events in an annual series only 7 carried a
 * recurrence_rule and 847 had day rows, and those two gates refused the rest
 * (0 `event.auto_rollover` rows, ever). Now:
 *   - an event in an `annual` series rolls as FREQ=YEARLY even with no rule;
 *   - day rows no longer refuse (none are copied anyway). What that gate used
 *     to keep out is excluded on purpose instead: Farmers Market events,
 *     season-long runs (> 31 days; OPE-2057 lets one continuous season of up
 *     to 75 days through — see seasonSkipReason), and any series holding more than one
 *     edition in the source's year (per-date recurring markets, OPE-812);
 *   - the edition is born a hidden PENDING DRAFT, not a public TENTATIVE row.
 *     A queue run fixes its text, picture and projected date, then publishes
 *     it as TENTATIVE. Ticket prices are dropped with the fee and deadline.
 *
 * Scope (see Dev-Brief-K27 + the approved plan):
 *   - Rolls FREQ=YEARLY only (covers annual INTERVAL=1 and biennial INTERVAL=2).
 *     WEEKLY/MONTHLY/DAILY are event_days-modeled ongoing series, not discrete
 *     editions — rolling them per-period would flood the DB. They are skipped.
 *   - Never rolls discontinuous_dates events of up to 31 days; a longer one rolls
 *     only as one season (OPE-2057, seasonSkipReason).
 *   - Idempotent: skips if a same-promoter, same-normalized-name edition already
 *     exists in the computed next year (catches prior auto-rolls, manual rolls,
 *     and the operator reconcile).
 *   - No children copied (event_vendors / event_days / citations): a future
 *     edition has no confirmed lineup or dates yet. The dates-pending-official
 *     tag + dates_confirmed=0 signal the skeleton.
 *   - No direct IndexNow ping (REL4 paused; a new TENTATIVE event is born public
 *     with no visibility-boundary crossing). The existing deferred mechanism
 *     handles indexing.
 */
import { eq, and, ne, gte, lt, isNull, sql } from "drizzle-orm";
import {
  createSlug,
  appendSlugSegment,
  normalizeName,
  computeNextOccurrence,
  deriveEditionKey,
  parseRecurrenceRule,
  stripNameDateSuffix,
  unsafeSlug,
  type Slug,
} from "@takemetothefair/utils";
import {
  events,
  eventDays,
  eventSeries,
  adminActions,
  promoters,
  raiseEventReviewFlag,
} from "./schema.js";
import { isCeasedPromoter } from "./promoters/succession.js";
import { parseJsonArray, recomputeEventCompleteness } from "./helpers.js";
import type { Db } from "./db.js";
import { loadGuardVenue } from "./venues/lifecycle.js";

const PENDING_DATES_TAG = "dates-pending-official";

/** OPE-1834 — longer than this is a season, not an edition (farm stands,
 *  summer-long markets). 31 days keeps month-long festivals rolling. */
export const ROLLOVER_MAX_SPAN_DAYS = 31;

/** OPE-2057 — a run longer than ROLLOVER_MAX_SPAN_DAYS still rolls when it is
 *  ONE season: a holiday light show or market (measured 2027-01-02: the ones
 *  people search for run 34–58 days). Past this cap it is a summer-long series
 *  of dates, not an edition. */
export const ROLLOVER_MAX_SEASON_DAYS = 75;

/** OPE-2057 — when a long run has day rows, they must fill at least this share
 *  of its range for it to count as one season. Measured 2027-01-02: light
 *  shows closed some nights fill 54–100%; the coin shows stored as one range
 *  (Devens 3 of 64 days, Greater Worcester 3 of 127) fill under 5%, and
 *  weekend-only faires 32–40%. */
export const ROLLOVER_MIN_SEASON_COVERAGE = 0.5;

/**
 * OPE-2057 — is this event's date range one edition the rollover may project?
 * Returns null when it may, or the skip reason when it may not.
 *
 *   - up to ROLLOVER_MAX_SPAN_DAYS: unchanged — rolls unless the dates have
 *     gaps (`discontinuous-dates`);
 *   - longer, up to ROLLOVER_MAX_SEASON_DAYS: a season. With day rows, they
 *     must cover ROLLOVER_MIN_SEASON_COVERAGE of the range (then a few closed
 *     nights don't matter). With none, a gapped range can't be measured and
 *     is refused; an unbroken one rolls;
 *   - longer than that: `season-long`, as before.
 */
export function seasonSkipReason(
  startDate: Date,
  endDate: Date,
  discontinuousDates: boolean | null | undefined,
  dayRowCount: number
): "discontinuous-dates" | "season-long" | "not-one-season" | null {
  const spanMs = endDate.getTime() - startDate.getTime();
  if (spanMs <= ROLLOVER_MAX_SPAN_DAYS * 86_400_000) {
    return discontinuousDates ? "discontinuous-dates" : null;
  }
  if (spanMs > ROLLOVER_MAX_SEASON_DAYS * 86_400_000) return "season-long";
  if (dayRowCount > 0) {
    const calendarDays = Math.floor(spanMs / 86_400_000) + 1;
    return dayRowCount / calendarDays >= ROLLOVER_MIN_SEASON_COVERAGE ? null : "not-one-season";
  }
  return discontinuousDates ? "discontinuous-dates" : null;
}

export interface RolloverOptions {
  /** How the rollover was triggered — recorded in the audit payload. */
  via: "cron" | "manual";
  /** Actor for the admin_actions row. `null` for cron-driven rollovers. */
  actorUserId: string | null;
  /**
   * Treat this instant as "now" for the rolled row's timestamps. Defaults to a
   * fresh Date(). Exposed mainly so tests are deterministic.
   */
  now?: Date;
}

export interface RolloverResult {
  created: boolean;
  newEventId?: string;
  newSlug?: string;
  /** Present when created=false — why no edition was produced. */
  skipReason?: string;
}

/** Merge a tag into a JSON-array tag string, de-duplicated. */
function addTag(tagsJson: string | null | undefined, tag: string): string {
  let arr: string[] = [];
  try {
    const parsed = JSON.parse(tagsJson ?? "[]");
    if (Array.isArray(parsed)) arr = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    // malformed tags column → start fresh with just the new tag
  }
  if (!arr.includes(tag)) arr.push(tag);
  return JSON.stringify(arr);
}

/**
 * Roll `sourceEventId` forward by one cadence period if it is an eligible
 * recurring event. Returns `{ created:false, skipReason }` when a gate or the
 * idempotency check declines — those are normal outcomes, not errors. Throws
 * only on unexpected DB failures; callers run this best-effort.
 */
export async function rolloverEventIfRecurring(
  db: Db,
  sourceEventId: string,
  opts: RolloverOptions
): Promise<RolloverResult> {
  const now = opts.now ?? new Date();

  const [source] = await db.select().from(events).where(eq(events.id, sourceEventId)).limit(1);
  if (!source) return { created: false, skipReason: "source-not-found" };

  // --- Eligibility gates ----------------------------------------------------
  // OPE-1332 — only an ADJUDICATED edition rolls forward: editorial status
  // APPROVED. A rolled edition is a machine projection (TENTATIVE, dates
  // unconfirmed) and is publicly indexable, so its source must be one a person
  // approved; projecting PENDING / DRAFT / REJECTED / CANCELLED rows would
  // propagate never-reviewed (or explicitly rejected) data into next year
  // faster than adjudication can catch it.
  //
  // Read 2026-10-06: the occurred-sweep's pass 1 already selects APPROVED
  // only, but pass 2 (the OCCURRED backfill) and the manual
  // update_event_lifecycle path filter on lifecycle alone — so this core is the
  // one place every caller passes through. Of 106 rolled rows with lineage,
  // 105 came from APPROVED sources; one (franklin-county-field-days-vt-2027)
  // has a source that is CANCELLED today (status at roll time unverified).
  // TENTATIVE sources are excluded too: rolling a projection projects a
  // projection (OPE-740).
  if (source.status !== "APPROVED") {
    return { created: false, skipReason: "source-not-approved" };
  }
  // OPE-1834 — the series is read up front: an annual series is itself the
  // evidence of a yearly cadence when the event carries no rule.
  const [series] = source.seriesId
    ? await db
        .select({ editionMode: eventSeries.editionMode })
        .from(eventSeries)
        .where(eq(eventSeries.id, source.seriesId))
        .limit(1)
    : [];
  const parsed = parseRecurrenceRule(source.recurrenceRule);
  let rule = source.recurrenceRule;
  let basis: "recurrence_rule" | "annual_series" = "recurrence_rule";
  if (!parsed) {
    if (series?.editionMode !== "annual") {
      return { created: false, skipReason: "no-recurrence-rule" };
    }
    rule = "FREQ=YEARLY";
    basis = "annual_series";
  } else if (parsed.freq !== "YEARLY") {
    return { created: false, skipReason: "unsupported-cadence" };
  }
  if (!source.startDate || !source.endDate) {
    return {
      created: false,
      skipReason: source.discontinuousDates ? "discontinuous-dates" : "missing-dates",
    };
  }
  if (parseJsonArray(source.categories).includes("Farmers Market")) {
    return { created: false, skipReason: "farmers-market" };
  }
  // OPE-2057 — a season-long annual event (light show, holiday market) rolls;
  // a range that is really several separate show dates does not. Day rows are
  // counted only for a long run — the short path never needs them.
  let dayRowCount = 0;
  if (source.endDate.getTime() - source.startDate.getTime() > ROLLOVER_MAX_SPAN_DAYS * 86_400_000) {
    const [{ count }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(eventDays)
      // A row marked closed is a day the event does NOT run; counting it would
      // let a range of separate show dates pass as one season.
      .where(and(eq(eventDays.eventId, source.id), sql`COALESCE(${eventDays.closed}, 0) = 0`));
    dayRowCount = Number(count);
  }
  const seasonReason = seasonSkipReason(
    source.startDate,
    source.endDate,
    source.discontinuousDates,
    dayRowCount
  );
  if (seasonReason) return { created: false, skipReason: seasonReason };

  // OPE-979 — a promoter that stopped trading does not run next year's show.
  // Rolling it would publish a TENTATIVE edition under a dead company (the
  // Eagle Shows Marlborough series). Whoever took the shows over creates their
  // own edition; the handover is recorded on promoters.succeeded_by_promoter_id.
  if (source.promoterId) {
    const [owner] = await db
      .select({ operatingStatus: promoters.operatingStatus })
      .from(promoters)
      .where(eq(promoters.id, source.promoterId))
      .limit(1);
    if (isCeasedPromoter(owner?.operatingStatus)) {
      return { created: false, skipReason: "promoter-ceased" };
    }
  }

  // OPE-1834 — the old `event-days-backed` refusal is gone (it refused 847 of
  // the 1,416 annual editions). Its real job was keeping per-date recurring
  // markets out; this is that guard stated directly: an "annual" series that
  // holds two editions in one calendar year is not annual.
  if (source.seriesId && series?.editionMode === "annual") {
    const y = source.startDate.getUTCFullYear();
    const [{ count: sameYear }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(events)
      .where(
        and(
          eq(events.seriesId, source.seriesId),
          gte(events.startDate, new Date(Date.UTC(y, 0, 1))),
          lt(events.startDate, new Date(Date.UTC(y + 1, 0, 1))),
          isNull(events.mergedInto),
          ne(events.status, "REJECTED")
        )
      );
    if (Number(sameYear) > 1) return { created: false, skipReason: "several-per-year" };
  }

  const next = computeNextOccurrence(source.startDate, source.endDate, rule);
  if (!next) return { created: false, skipReason: "cannot-compute-next" };

  // --- OPE-1327: multi-edition series bucket by (series, edition key) ---------
  // NEAR-Fest runs May AND October. Bucketing them by (promoter, name, year)
  // made the second roll of a year see the first one's edition and skip as
  // "edition-exists" — the fall edition was never rolled. On a multi-edition
  // series the rolled edition's key is derived from its computed start (October
  // 2027 → 2028-10), and idempotency is "this series already holds that key".
  let rolledEditionKey: string | null = null;
  if (source.seriesId) {
    if (series?.editionMode === "multi") {
      rolledEditionKey = deriveEditionKey(next.start);
      if (!rolledEditionKey) return { created: false, skipReason: "cannot-compute-next" };
      const [held] = await db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.seriesId, source.seriesId),
            eq(events.editionKey, rolledEditionKey),
            isNull(events.mergedInto),
            ne(events.status, "REJECTED")
          )
        )
        .limit(1);
      if (held) return { created: false, skipReason: "edition-exists" };
    }
  }

  // --- Idempotency: skip if a next-year edition already exists ---------------
  // Year-bucketed match on (promoter, normalized name). Annual fairs drift a
  // few days year-to-year, so a fixed day window would false-negative; the
  // calendar-year bucket is the right unit for a YEARLY cadence.
  // OPE-1327 — annual series only; a multi-edition series was decided above.
  const nextYear = next.start.getUTCFullYear();
  const yearStart = new Date(Date.UTC(nextYear, 0, 1));
  const yearEnd = new Date(Date.UTC(nextYear + 1, 0, 1));
  // OPE-1543 — roll from the name with any display-line suffix ("— Aug 27–30 in
  // Cummington, MA") removed. A year swap on the raw name would publish 2026's
  // dates under the 2027 edition's name.
  const sourceName = stripNameDateSuffix(source.name);
  const normalizedSourceName = normalizeName(sourceName);

  const candidates = await db
    .select({ id: events.id, name: events.name })
    .from(events)
    .where(
      and(
        eq(events.promoterId, source.promoterId),
        gte(events.startDate, yearStart),
        lt(events.startDate, yearEnd),
        isNull(events.mergedInto),
        ne(events.id, sourceEventId)
      )
    );
  const existing = candidates.find((c) => normalizeName(c.name) === normalizedSourceName);
  if (existing && !rolledEditionKey) return { created: false, skipReason: "edition-exists" };

  // OPE-1834 — on an annual series the series is the identity: next year's
  // page may already be linked under a different name or promoter (755 of the
  // 1,282 2026 events have one). A name match alone would draft a duplicate.
  if (source.seriesId && series?.editionMode === "annual") {
    const [held] = await db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.seriesId, source.seriesId),
          gte(events.startDate, yearStart),
          lt(events.startDate, yearEnd),
          isNull(events.mergedInto),
          ne(events.status, "REJECTED"),
          ne(events.id, sourceEventId)
        )
      )
      .limit(1);
    if (held) return { created: false, skipReason: "edition-exists" };
  }

  // --- Derive the new edition's name + slug ---------------------------------
  // Swap a standalone source-year token (e.g. "Fryeburg Fair 2026") for the
  // next year. When the name carries no year, keep it as-is and append the
  // computed year to the slug so the slug stays year-meaningful (not "-2").
  const sourceYear = source.startDate.getUTCFullYear();
  const yearTokenRe = new RegExp(`\\b${sourceYear}\\b`);
  const nameHasYear = yearTokenRe.test(sourceName);
  const newName = nameHasYear
    ? sourceName.replace(new RegExp(`\\b${sourceYear}\\b`, "g"), String(nextYear))
    : sourceName;
  const baseSlug: Slug = nameHasYear
    ? createSlug(newName)
    : appendSlugSegment(createSlug(sourceName), nextYear);

  let finalSlug: Slug = baseSlug;
  let suffix = 0;
  // Resolve slug collisions against the unique events.slug constraint.
  for (;;) {
    const candidate: Slug = suffix > 0 ? appendSlugSegment(baseSlug, suffix) : baseSlug;
    const [clash] = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.slug, unsafeSlug(candidate)))
      .limit(1);
    if (!clash) {
      finalSlug = candidate;
      break;
    }
    suffix++;
  }

  // OPE-1180 — never copy a FORMER venue forward. The series outlived its old
  // grounds; next year's edition is created with NO venue and flagged, so a
  // human attaches wherever it actually moved (the fan-out has the candidates).
  const sourceVenue = await loadGuardVenue(db, source.venueId);
  const dropFormerVenue = sourceVenue?.status === "FORMER";

  // --- Insert the rolled edition + audit row, atomically --------------------
  const newEventId = crypto.randomUUID();
  const insertEvent = db.insert(events).values({
    id: newEventId,
    // EH3 P3.5 — series-aware rollover. The rolled edition inherits the source's
    // series_id, so it's a real series occurrence (not a disconnected shadow
    // sibling) by construction. NULL until the P1 backfill links the source, so
    // this is inert today. NOTE: implemented in-place rather than routing through
    // the create_occurrence HTTP route (John's selected mechanism) because that
    // route inherits only thin series defaults and would drop K27's rich
    // source-event inheritance (ticket/vendor-fee/application/attendance/scale).
    // This achieves the chosen goal — series-linked editions, automation kept —
    // with zero inheritance regression. Revisit if a single create-path is wanted.
    seriesId: source.seriesId,
    // OPE-1327 — the rolled edition's own frozen key (NULL on annual series).
    editionKey: rolledEditionKey,
    name: newName,
    slug: finalSlug,
    description: source.description,
    promoterId: source.promoterId,
    venueId: dropFormerVenue ? null : source.venueId,
    stateCode: source.stateCode,
    isStatewide: source.isStatewide,
    startDate: next.start,
    endDate: next.end,
    datesConfirmed: false,
    recurrenceRule: source.recurrenceRule,
    categories: source.categories,
    tags: addTag(source.tags, PENDING_DATES_TAG),
    ticketUrl: source.ticketUrl,
    // OPE-1834 — last year's ticket price is not next year's, and a draft
    // must not carry a number nobody has sourced (same rule as the fee below).
    ticketPriceMinCents: null,
    ticketPriceMaxCents: null,
    imageUrl: source.imageUrl,
    imageFocalX: source.imageFocalX,
    imageFocalY: source.imageFocalY,
    // featured is an editorial promotion — never inherit it onto a skeleton.
    featured: false,
    commercialVendorsAllowed: source.commercialVendorsAllowed,
    // OPE-1834 — a hidden DRAFT. A queue run reviews text, picture and the
    // projected date, then publishes it as TENTATIVE. Never born public.
    status: "PENDING",
    // Provenance: this edition was machine-generated, not externally sourced.
    //
    // OPE-483 — the three lines under this comment used to contradict it, copying
    // the SOURCE edition's `source_name` / `source_domain` / `source_url` onto a
    // row no external source has ever published. Only `ingestion_method` and
    // `source_id` honoured it.
    //
    // The cost is not cosmetic. 20 live `*-me-2027` pages carry
    // `https://mainefairs.net/event/<slug>/` inherited from their 2026 edition;
    // that URL pattern 404s (all 21 in the DB re-checked 2026-08-25), and those
    // rows were minted FIVE MONTHS after it died. A provenance pointer that
    // cannot be followed is worse than none: it makes the claim unfalsifiable
    // while looking sourced. (Those particular rows came from an offline
    // `annual_rollover` script, not this function — this is the same defect in
    // the path that will actually run next.)
    //
    // A rolled edition's honest provenance is "we predicted it from last year's".
    // `rolledFromEventId` below carries the lineage; the external fields stay
    // null until something re-resolves them. Note `sourceName` must not be a
    // hostname-like string either — `classifySource` falls back to reading it AS
    // the domain, so leaving "mainefairs.net" here would reinstate
    // `source_domain` by inference even with the URL nulled.
    sourceName: "auto-rollover",
    sourceDomain: null,
    ingestionMethod: "auto_rollover",
    sourceUrl: null,
    sourceId: newEventId,
    syncEnabled: false,
    // OPE-1680 (option 1, the default taken when the policy ask went unanswered)
    // — the vendor fee is dropped like the deadline below. Since OPE-1673 a fee
    // is stored only with an active citation, and a rolled edition has no
    // source of its own: copying last year's number would publish an uncited,
    // possibly stale fee that reads as confirmed. The notes go with it because
    // they usually restate the price ("$75 per 10x10 booth"). The fee returns
    // when discovery, enrichment or the organizer supplies it with a citation.
    vendorFeeMinCents: null,
    vendorFeeMaxCents: null,
    vendorFeeNotes: null,
    indoorOutdoor: source.indoorOutdoor,
    estimatedAttendance: source.estimatedAttendance,
    eventScale: source.eventScale,
    // applicationDeadline is the PAST edition's deadline — drop it. The portal
    // URL/instructions usually carry over, so those are inherited.
    applicationDeadline: null,
    applicationUrl: source.applicationUrl,
    applicationInstructions: source.applicationInstructions,
    walkInsAllowed: source.walkInsAllowed,
    // OPE-1564 — a guild's members-only rule is a standing org rule, like the
    // portal/instructions above (which, for the Craftworkers row, carry the
    // same sentence); a rolled edition that dropped it would present a closed
    // show as open vendor space.
    vendorEligibility: source.vendorEligibility,
    vendorEligibilityOrg: source.vendorEligibilityOrg,
    primaryAudience: source.primaryAudience,
    publicAccess: source.publicAccess,
    accessNotes: source.accessNotes,
    registrationRequired: source.registrationRequired,
    lifecycleStatus: "TENTATIVE",
    lifecycleStatusChangedAt: now,
    lifecycleReason: `auto-rollover from ${source.slug}`,
    rolledFromEventId: sourceEventId,
    completenessScore: 0,
    createdAt: now,
    updatedAt: now,
  });

  const insertAudit = db.insert(adminActions).values({
    action: "event.auto_rollover",
    actorUserId: opts.actorUserId,
    targetType: "event",
    targetId: newEventId,
    payloadJson: JSON.stringify({
      sourceEventId,
      sourceSlug: source.slug,
      newSlug: finalSlug,
      recurrenceRule: source.recurrenceRule,
      basis,
      nextStart: next.start.toISOString(),
      nextEnd: next.end.toISOString(),
      via: opts.via,
    }),
    createdAt: now,
  });

  await db.batch([insertEvent, insertAudit]);
  // Surface in the /admin/events?flagged=1 reconcile queue: an operator (or a
  // scheduled reconcile) must confirm the predicted dates and flip to APPROVED.
  // OPE-767 — recorded as reasons, so each can be discharged on its own.
  await raiseEventReviewFlag(db, newEventId, "rollover");
  if (dropFormerVenue) await raiseEventReviewFlag(db, newEventId, "former_venue");

  // Recompute AFTER the row exists — the scorer reads it back by id. A
  // date-predicted skeleton is objectively less complete than its parent, so
  // we never inherit the parent's score.
  await recomputeEventCompleteness(db, newEventId);

  return { created: true, newEventId, newSlug: finalSlug };
}
