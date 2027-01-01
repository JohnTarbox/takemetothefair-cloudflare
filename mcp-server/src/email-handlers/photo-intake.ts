/**
 * OPE-202/203 — `photo_intake` handler for photos@meetmeatthefair.com.
 *
 * Milestone 1 (OPE-202): receive on-site fair photos, gate on authentication +
 * sender trust, acknowledge.
 * Milestone 2 (OPE-203, this): work out WHICH FAIR the photos came from and
 * name it in the reply — or hold and ask, never guess.
 *
 * Still NO public writes here — the vendor-creation tail is downstream
 * (OPE-204), which carries the OPE-6 gate. This handler only reads, resolves,
 * and records the resolved event on the row (`resulting_event_id`) for that
 * downstream step to consume.
 *
 * ── How the fair is identified ────────────────────────────────────────────
 * A fair is a **venue × date**, and a phone photo carries both: GPS → venue,
 * DateTimeOriginal → day. Resolution order (first confident hit wins):
 *
 *   1. Explicit override — `photos+<event-slug>@` sub-address (OPE-202 parses
 *      it) or an event slug in the subject. John naming the fair beats any
 *      inference, and is the documented escape hatch for photos with no GPS.
 *   2. EXIF — GPS → geocoded venues within a small radius → the public
 *      occurrence running on the photo's local date.
 *   3. Otherwise → HOLD and ask. Never a wrong silent guess: the OPE-204 tail
 *      writes vendor↔event links off this verdict, and a bad attribution would
 *      claim a vendor attended a fair they never did.
 *
 * ── Why reading EXIF here is safe ─────────────────────────────────────────
 * The entrypoint captures attachments to R2 UNSTRIPPED
 * (`email-handler.ts:captureAttachments` → `inbound-attachments/<group>/...`),
 * so GPS is still present in those bytes. `src/lib/image-optim.ts:
 * stripExifFromJpeg` is the gate for anything promoted to the PUBLIC CDN and is
 * NOT on this path — GPS still must never reach the CDN, so the OPE-204 tail
 * that promotes a booth photo to a hero has to strip. Reading here is
 * in-memory and transient.
 */
import { events, eventDays, venues, inboundEmails } from "../schema.js";
import { getDb, type Db } from "../db.js";
import { and, eq, inArray, isNull, isNotNull, gte, lte, or, sql } from "drizzle-orm";
import type { HandlerCtx, HandlerFn, HandlerEnv, HandlerResult } from "./types.js";
import type { InboundEmail } from "@takemetothefair/db-schema";
import type { AttachmentSkip } from "../email-handler.js";
import { parsePlusSegment } from "../email-intents.js";
import { logError } from "../logger.js";
import { recordWorkflowStep } from "../workflow-run-log.js";
import { isOperatorAddress } from "../test-addresses.js";
import { chunkedInArray, createSlug, snapAmbiguityRadiusMiles } from "@takemetothefair/utils";
import { PUBLIC_EVENT_STATUSES } from "@takemetothefair/constants";
import {
  MAX_PHOTOS_PER_EMAIL,
  runBoothPipeline,
  type BoothPipelineResult,
} from "../photo/booth-pipeline.js";
import { classifyPosterText, type PosterClassification } from "../photo/poster-classify.js";
import { mainAppFetch } from "../main-app-fetch.js";
import { submitCheckDuplicate, submitEvent, submitExtract } from "./submit.js";
import { attachPosterEvidence, type PosterEvidenceResult } from "../photo/poster-evidence.js";
import { parseExif, type ExifData } from "../photo/exif.js";
import {
  isSnapRow,
  parseCaptureMeta,
  captureMetaAsExif,
  type CaptureMeta,
} from "../photo/snap-intake.js";
import { recordGpsMissSignal } from "../photo/gps-miss-signal.js";
import { checkVisionFailureRate } from "../photo/vision-failure-alarm.js";
import {
  resolveOccurrence,
  expandEventDates,
  VENUE_RADIUS_MILES,
  venuesWithinRadius,
  type VenueCandidate,
  type EventCandidate,
  type Resolution,
} from "../photo/resolve-occurrence.js";

export interface AttachmentRef {
  key: string;
  name: string;
  mimeType: string;
  size: number;
  /** OPE-1578 — stored but past the count cap; see email-handler.ts. */
  ocrSkipped?: boolean;
}

/** Miles per degree of latitude — for the bounding-box pre-filter only. */
const MILES_PER_DEG_LAT = 69;

/**
 * OPE-1354 — slack on each side of the photo's local date when selecting
 * candidate events by OVERLAP. One day absorbs the local-date vs stored-UTC
 * skew (dates are stored at UTC midnight or noon; the photo date is local).
 * The resolver still requires an exact local-date hit, so the slack only
 * widens the candidate set, never the match.
 */
const OVERLAP_SLACK_MS = 86_400_000;

export function parseRefs(attachmentRefs: string | null): AttachmentRef[] {
  if (!attachmentRefs) return [];
  try {
    const refs = JSON.parse(attachmentRefs) as AttachmentRef[];
    return Array.isArray(refs) ? refs : [];
  } catch {
    return [];
  }
}

export function imageRefs(refs: AttachmentRef[]): AttachmentRef[] {
  return refs.filter(
    (r) =>
      typeof r?.mimeType === "string" &&
      r.mimeType.toLowerCase().startsWith("image/") &&
      // OPE-1578 — past the count cap: kept for retrieval, not processed.
      !r.ocrSkipped
  );
}

/**
 * OPE-325 — the multipart body for `/api/admin/import-url/extract-image`.
 *
 * Extracted so the content type is testable. It was the whole defect: the call
 * used `new Blob([bytes])`, whose `type` is `""`, so the part went out as
 * `application/octet-stream` and the route rejected it at `route.ts:55`
 * (`f.type.startsWith("image/")`) with a 400 reading
 * `'image.png' is application/octet-stream — images only.`
 *
 * The type was never lost AT REST. Three independent routes to the same object
 * all report `image/png` — the stored `attachment_refs[].mimeType`,
 * `fetch_inbound_attachment` reading the R2 object, and `upload_event_image`
 * fetching it off the CDN. It was lost only in this hand-off, and the correct
 * value was in the ref the whole time.
 *
 * `imageRefs()` has already filtered these to `image/*`, so this can never set
 * a type the route would refuse.
 *
 * Format-independent, which was the falsifiable half of the diagnosis: the held
 * set is 7 PNG screenshots and 6 JPEG Facebook-CDN files, and every one of them
 * failed identically.
 */
export function buildExtractImageForm(bytes: ArrayBuffer, ref: AttachmentRef): FormData {
  const form = new FormData();
  form.append("images", new Blob([bytes], { type: ref.mimeType }), ref.name || "poster.png");
  return form;
}

/** Count image attachments, falling back to the raw attachment_count when refs
 *  are absent/unparseable (capture is best-effort — see email-handler.ts). */
function countPhotos(attachmentRefs: string | null, attachmentCount: number): number {
  const refs = parseRefs(attachmentRefs);
  if (refs.length === 0) return attachmentCount;
  const images = imageRefs(refs).length;
  return images > 0 ? images : attachmentCount;
}

/**
 * Slug-shaped tokens in a subject line, e.g. "Booths at fryeburg-fair" →
 * ["fryeburg-fair"]. Deliberately strict (must contain a hyphen and be
 * otherwise slug-clean). A normal English subject yields nothing HERE — the
 * fair NAME buried in prose is picked up separately by `findEventBySubjectName`
 * (OPE-254), which matches an event's own slug intact against the slugified
 * subject rather than fuzzy-matching arbitrary prose.
 */
export function slugCandidatesFromSubject(subject: string | null): string[] {
  if (!subject) return [];
  const out = new Set<string>();
  for (const raw of subject.toLowerCase().split(/[^a-z0-9-]+/)) {
    const token = raw.replace(/^-+|-+$/g, "");
    if (token.includes("-") && /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(token)) out.add(token);
  }
  return [...out];
}

/**
 * OPE-254 — pull an event slug out of a pasted `/events/<slug>` URL in the
 * subject. John's documented way to correct a hold is to reply with the fair's
 * page URL; that URL must resolve exactly, not fall through to EXIF. Returns the
 * slug(s) found (usually 0 or 1) for the exact `findOverrideEvent` lookup.
 */
export function eventSlugsFromSubjectUrl(subject: string | null): string[] {
  if (!subject) return [];
  const out = new Set<string>();
  // `/events/<slug>` anywhere in the subject; slug is our canonical charset.
  for (const m of subject.matchAll(/\/events\/([a-z0-9][a-z0-9-]*)/gi)) {
    out.add(m[1].toLowerCase().replace(/-+$/g, ""));
  }
  return [...out];
}

/** Shortest slug we will accept as a NAME match. Single-word slugs ("fair",
 *  "expo") are far too broad to attribute photos on, so a name match must be a
 *  multi-word slug (has a hyphen) of at least this length. */
const MIN_NAME_SLUG_LEN = 8;

/** Trailing edition year on a stored slug: `phillips-old-home-days-2026`. */
const SLUG_YEAR_SUFFIX = /-(?:19|20)\d{2}$/;

/**
 * OPE-254 — the stored slug minus its edition year.
 *
 * 930 of our 1,463 approved events (64%) carry a `-YYYY` suffix, and nobody
 * replying "this photo is from Phillips Old Home Days" types the year. Matching
 * on the base is what makes a human's own words reach the row.
 *
 * Safe because the base is a PREFIX of the full slug: anything the full-slug
 * test would have matched, the base test matches too, so this only ever widens.
 */
export function slugWithoutYear(slug: string): string {
  return slug.replace(SLUG_YEAR_SUFFIX, "");
}

/** The year a subject explicitly names, if it names one. */
export function explicitYearIn(subjectSlug: string): string | null {
  const m = subjectSlug.match(/(?:^|-)((?:19|20)\d{2})(?:-|$)/);
  return m ? m[1] : null;
}

/**
 * OPE-254 — resolve the fair when its NAME (not a bare slug token) appears in
 * the subject, e.g. "Photos from the Waterford World's Fair" → the event whose
 * slug is `waterford-worlds-fair`.
 *
 * Safe-by-construction rather than fuzzy: we slugify the WHOLE subject and keep
 * only APPROVED, non-tombstone events whose OWN slug appears intact as a
 * substring of that subject-slug. Because `createSlug` normalises
 * punctuation/apostrophes/`&` identically on both sides, "World's" in the
 * subject and the stored `worlds` slug line up. The length + hyphen guard blocks
 * one-word slugs from matching prose.
 *
 * ── Why `instr()` and NOT `LIKE '%'||slug||'%'` (OPE-404) ───────────────────
 * The LIKE form threw `SQLITE_ERROR: LIKE or GLOB pattern too complex` and
 * killed the whole email — `status='failed'`, photo lost.
 *
 * The trap is which side is the PATTERN. `subjectSlug LIKE '%'||slug||'%'` makes
 * the pattern out of the **event slug column**, evaluated per row, so the email
 * had nothing to do with it. Measured on prod 2026-08-16: D1 caps a LIKE pattern
 * at **50 characters** (50 passes, 52 throws), and **114 of 1426 approved events
 * have a slug longer than 48**. Any full scan therefore hit one and threw —
 * deterministically, not intermittently.
 *
 * The subject only decided whether the query ran at all: the `< MIN_NAME_SLUG_LEN`
 * bail above meant short subjects ("PMI", "MV", null) returned before the query
 * and survived. So this matcher had **never once succeeded in production** — which
 * is the "naming the fair doesn't fire" symptom reported on OPE-254.
 *
 * `instr(subjectSlug, slug) > 0` is exactly equivalent here (slug is `[a-z0-9-]`,
 * so it carries no LIKE wildcards to honour) and has no pattern-length limit.
 * Do NOT "restore" the LIKE form, and do not fix this by capping slug length —
 * that would silently make long-slug events unmatchable instead of erroring.
 *
 * Ambiguity HOLDS (returns null): if the subject spells out two INDEPENDENT
 * fair names (neither slug a substring of the other, e.g. "Fryeburg Fair and
 * Skowhegan Fair"), we can't tell which and must ask — the same safe direction
 * as no-GPS. A more-specific name that happens to contain a shorter one is not
 * ambiguity: only the maximal (most specific) slug is kept.
 */
export async function findEventBySubjectName(
  db: Db,
  subject: string | null
): Promise<{ id: string; name: string; slug: string } | null> {
  if (!subject || !subject.trim()) return null;
  const subjectSlug = createSlug(subject);
  // createSlug of a subject with no slug-able characters is empty.
  if (subjectSlug.length < MIN_NAME_SLUG_LEN) return null;

  // The stored slug minus any `-YYYY` edition suffix. Computed in SQL so the
  // comparison stays a single indexed-ish scan rather than pulling 1,463 rows.
  const baseSlug = sql`CASE WHEN ${events.slug} GLOB '*-[12][0-9][0-9][0-9]'
      THEN substr(${events.slug}, 1, length(${events.slug}) - 5)
      ELSE ${events.slug} END`;

  const rows = await db
    .select({ id: events.id, name: events.name, slug: events.slug })
    .from(events)
    .where(
      and(
        eq(events.status, "APPROVED"),
        isNull(events.mergedInto),
        // Guards apply to the BASE, which is what we actually match on — a slug
        // that only clears the bar because of its year suffix has not really
        // cleared it.
        sql`length(${baseSlug}) >= ${MIN_NAME_SLUG_LEN}`,
        sql`${baseSlug} LIKE '%-%'`,
        // The event's name (year suffix stripped) must appear intact inside the
        // slugified subject.
        //
        // instr(), not LIKE — see the OPE-404 note in this function's docblock.
        // The LIKE form built its PATTERN from this column and blew D1's 50-char
        // pattern limit on the 114 approved events with slugs over 48 chars.
        //
        // Matching the base rather than the full slug is OPE-254: 64% of
        // approved events carry `-YYYY`, and a person naming the fair in a reply
        // does not type it. The base is a prefix of the full slug, so this can
        // only ever widen what matched before, never narrow it.
        sql`instr(${subjectSlug}, ${baseSlug}) > 0`
      )
    );

  if (rows.length === 0) return null;

  // If the subject names a year, it must be the edition's year. Without this,
  // "Phillips Old Home Days 2025" would resolve onto the 2026 row purely because
  // the base matched — attaching a photo to the wrong edition, which for a photo
  // is a wrong answer rather than a near miss. A subject with no year stays
  // eligible for every edition and is disambiguated below.
  const wantedYear = explicitYearIn(subjectSlug);
  const yearOk = wantedYear
    ? rows.filter((r) => {
        const m = r.slug.match(SLUG_YEAR_SUFFIX);
        return !m || m[0].slice(1) === wantedYear;
      })
    : rows;
  if (yearOk.length === 0) return null;

  // Keep only maximal matches: drop any name that is a substring of another
  // matched name (the shorter, redundant spelling of the same fair).
  //
  // Compared on the year-stripped base, deliberately. `fryeburg-fair-2026` is
  // NOT a substring of `fryeburg-fair-antique-show-2026` — the year sits in the
  // middle — so comparing raw slugs would call a plain containment ambiguous and
  // hold on a subject we can read perfectly well.
  const withBase = yearOk.map((r) => ({ ...r, base: slugWithoutYear(r.slug) }));
  const maximal = withBase.filter(
    (r) => !withBase.some((o) => o.base !== r.base && o.base.includes(r.base))
  );

  // Exactly one independent fair name in the subject → resolve.
  //
  // Two or more → hold and ask. That covers both genuine ambiguity ("Fryeburg
  // Fair and Skowhegan Fair") and the same fair's multiple editions, which after
  // year-stripping share a base and cannot be told apart from the name alone.
  // Measured on prod: only 19 of 1,443 base names (1.3%) have more than one
  // edition, so holding there costs little and guessing an edition would put a
  // photo on the wrong year's page.
  if (maximal.length !== 1) return null;
  const { base: _base, ...winner } = maximal[0];
  return winner;
}

/** Read EXIF from the first image attachment that yields usable data.
 *  Photos in one email are from one outing, so the first fix represents the
 *  batch. Returns {} when the bucket is missing, refs are absent, or nothing
 *  parses — every one of which must hold rather than throw. */
/**
 * OPE-469 — exported so a replay can run the identical EXIF read the live
 * handler runs, rather than a lookalike that could drift from it.
 */
export async function readExif(env: HandlerEnv, refs: AttachmentRef[]): Promise<ExifData> {
  const bucket = env.VENDOR_ASSETS;
  if (!bucket) return {};
  for (const ref of imageRefs(refs)) {
    try {
      const obj = await bucket.get(ref.key);
      if (!obj) continue;
      const buf = await obj.arrayBuffer();
      const exif = parseExif(new Uint8Array(buf));
      // Take the first attachment that gives us BOTH signals; a photo with
      // only one is not enough to pin an occurrence.
      if (exif.gps && exif.takenOnLocalDate) return exif;
    } catch {
      // A single unreadable attachment must not sink the batch.
      continue;
    }
  }
  return {};
}

/** Venues with a geocode inside a bounding box around the photo.
 *  Box first (indexable, cheap), exact haversine second (in the resolver). */
async function loadNearbyVenues(
  db: Db,
  gps: { latitude: number; longitude: number },
  radiusMiles: number = VENUE_RADIUS_MILES
): Promise<VenueCandidate[]> {
  const dLat = radiusMiles / MILES_PER_DEG_LAT;
  // Longitude degrees shrink toward the poles. Clamp cos() so a near-polar
  // photo widens the box instead of dividing by ~0.
  const cos = Math.max(0.01, Math.cos((gps.latitude * Math.PI) / 180));
  const dLon = radiusMiles / (MILES_PER_DEG_LAT * cos);

  const rows = await db
    .select({
      id: venues.id,
      name: venues.name,
      latitude: venues.latitude,
      longitude: venues.longitude,
    })
    .from(venues)
    .where(
      and(
        isNotNull(venues.latitude),
        isNotNull(venues.longitude),
        gte(venues.latitude, gps.latitude - dLat),
        lte(venues.latitude, gps.latitude + dLat),
        gte(venues.longitude, gps.longitude - dLon),
        lte(venues.longitude, gps.longitude + dLon)
      )
    );

  return rows.flatMap((r) =>
    r.latitude === null || r.longitude === null
      ? []
      : [{ id: r.id, name: r.name, latitude: r.latitude, longitude: r.longitude }]
  );
}

/**
 * Publicly visible (APPROVED or TENTATIVE), non-tombstone occurrences at the
 * given venues that could contain the photo's date.
 *
 * Public-only on purpose: a fair John is standing at is live on the site. A
 * DRAFT/PENDING row is not something we want to silently attribute photos to —
 * that case holds and he names it, which is the safe direction.
 *
 * OPE-1337 — this read `status = 'APPROVED'` until 2026-10-10, which is
 * narrower than its own rationale. TENTATIVE events are live on the site too
 * (PUBLIC_EVENT_STATUSES), so two GPS-tagged photos taken ~8 m from the venue
 * pin of People Plus Senior Health Expo (TENTATIVE) on the day it ran held as
 * `no-event-on-date`. Widening is safe here, unlike the subject-name matcher:
 * venue + date already pin one occurrence, and two public events on the same
 * day at the same venue still hold as ambiguous.
 */
async function loadCandidateEvents(
  db: Db,
  venueIds: string[],
  localDate: string
): Promise<EventCandidate[]> {
  if (venueIds.length === 0) return [];
  const dayMs = Date.parse(`${localDate}T00:00:00Z`);
  if (Number.isNaN(dayMs)) return [];
  // OPE-1354 — select on OVERLAP with the photo's date, not start-date
  // proximity. This read `start_date >= day - 60d` until 2026-10-15, so a
  // season-long event (Kingfield First Friday ArtWalk: 06-05 → 10-02, a
  // 09-04 photo) was never a candidate however good the venue pin was. The
  // set stays bounded by GEOGRAPHY: `venueIds` is already the radius result.
  const lo = new Date(dayMs - OVERLAP_SLACK_MS);
  const hi = new Date(dayMs + OVERLAP_SLACK_MS);

  // OPE-241 — chunked: `venueIds` is bounded by GEOGRAPHY (a radius), not by a
  // query limit, so a dense metro can put 100+ venues in range and blow D1's
  // 100-bound-param cap. Note the ~5 extra bound params from the status/date
  // predicates below come out of the same 100 budget — that headroom is exactly
  // why the default chunk is 90 rather than 100.
  const rows = await chunkedInArray(venueIds, (batch) =>
    db
      .select({
        id: events.id,
        name: events.name,
        slug: events.slug,
        venueId: events.venueId,
        startDate: events.startDate,
        endDate: events.endDate,
      })
      .from(events)
      .where(
        and(
          inArray(events.venueId, batch),
          inArray(events.status, [...PUBLIC_EVENT_STATUSES]),
          isNull(events.mergedInto),
          lte(events.startDate, hi),
          // Still running on (or ended within the slack of) the photo date.
          // A NULL end_date is a single-day event: its start is its end.
          or(gte(events.endDate, lo), and(isNull(events.endDate), gte(events.startDate, lo)))
        )
      )
  );

  if (rows.length === 0) return [];

  // event_days is authoritative (it encodes closures / vendor-only days);
  // events without per-day rows fall back to their start→end range.
  // OPE-241 — chunked for the same reason: one row per in-range event.
  const dayRows = await chunkedInArray(
    rows.map((r) => r.id),
    (batch) =>
      db
        .select({ eventId: eventDays.eventId, date: eventDays.date })
        .from(eventDays)
        .where(inArray(eventDays.eventId, batch))
  );
  const daysByEvent = new Map<string, string[]>();
  for (const d of dayRows) {
    const list = daysByEvent.get(d.eventId) ?? [];
    list.push(d.date);
    daysByEvent.set(d.eventId, list);
  }

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    venueId: r.venueId,
    // OPE-1354 — expand range-only events AROUND the photo date, so the
    // 60-day walk cap can't cut off a long run before it reaches the photo.
    dates: expandEventDates(
      daysByEvent.get(r.id) ?? [],
      r.startDate ?? null,
      r.endDate ?? null,
      localDate
    ),
  }));
}

/**
 * OPE-1697 — is a snap's fair a GUESS between several?
 *
 * On 2026-11-21 the capture page auto-pinned the nearest of two same-day fairs
 * ~350 m apart and sent it as the `photos+<slug>@` override. An override skips
 * every GPS check (resolveOccurrence step 1), so 11 vendor links were
 * auto-written to the wrong roster with nothing on the server able to object.
 *
 * This runs AFTER resolution, on snap rows only, and answers one question:
 * did a person pick this fair, and if not, is the upload's location near more
 * than one public event running that day? "Near" is `snapAmbiguityRadiusMiles`
 * — the same function the page uses to decide whether to auto-select, so the
 * page and this guard cannot disagree about what ambiguous means.
 *
 *  - `picked` → trusted, never ambiguous (the person named the fair).
 *  - no location / no date → not ambiguous: there is no evidence of a second
 *    fair, and the resolver's own hold rules already covered the no-GPS case.
 *  - otherwise (auto_single, server, or NULL from a page build older than the
 *    field) → ambiguous iff > 1 distinct same-day event is in radius.
 */
export async function snapChoiceAmbiguity(
  db: Db,
  meta: CaptureMeta | null
): Promise<{
  ambiguous: boolean;
  radiusMiles: number;
  candidates: Array<{ id: string; name: string; distanceMiles: number }>;
}> {
  const radiusMiles = snapAmbiguityRadiusMiles(meta?.location?.accuracy_m ?? null);
  const none = { ambiguous: false, radiusMiles, candidates: [] };
  if (!meta || meta.event_choice_basis === "picked") return none;
  if (!meta.location || !meta.taken_on_local_date) return none;
  const near = venuesWithinRadius(
    meta.location,
    await loadNearbyVenues(db, meta.location, radiusMiles),
    radiusMiles
  );
  if (near.length === 0) return none;
  const nearById = new Map(near.map((v) => [v.id, v]));
  const events = await loadCandidateEvents(
    db,
    near.map((v) => v.id),
    meta.taken_on_local_date
  );
  const seen = new Set<string>();
  const candidates: Array<{ id: string; name: string; distanceMiles: number }> = [];
  for (const e of events) {
    const v = e.venueId ? nearById.get(e.venueId) : undefined;
    if (!v || seen.has(e.id) || !e.dates.includes(meta.taken_on_local_date)) continue;
    seen.add(e.id);
    candidates.push({
      id: e.id,
      name: e.name,
      distanceMiles: Math.round(v.distanceMiles * 100) / 100,
    });
  }
  candidates.sort((a, b) => a.distanceMiles - b.distanceMiles);
  return { ambiguous: candidates.length > 1, radiusMiles, candidates };
}

/** Look up an explicitly-named event (plus-address or subject slug). */
export async function findOverrideEvent(
  db: Db,
  slugs: string[]
): Promise<{ id: string; name: string; slug: string } | null> {
  if (slugs.length === 0) return null;
  const rows = await db
    .select({ id: events.id, name: events.name, slug: events.slug })
    .from(events)
    .where(and(inArray(events.slug, slugs as never), isNull(events.mergedInto)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Resolve which fair a photo batch belongs to, doing the DB work.
 *
 * Exported (and taking `db` + an EXIF thunk rather than `env`) so the whole
 * resolution path — override lookup, venue radius query, occurrence matching —
 * is testable against a real SQLite without an R2 or D1 binding. The thunk is
 * lazy on purpose: an explicitly-named fair short-circuits before we ever spend
 * R2 reads pulling bytes.
 */
export async function resolvePhotoEvent(
  db: Db,
  overrideSlugs: string[],
  readExifFn: () => Promise<ExifData>,
  subject: string | null = null
): Promise<{ resolution: Resolution; exif: ExifData }> {
  // OPE-404 item 2 — a LOOKUP failure must hold the photo, never kill the email.
  //
  // The LIKE-pattern defect (fixed in PR #863) did not merely fail to match: it
  // threw, the throw became `caughtError` in the workflow, and the row landed on
  // `status='failed'` with no recovery path. `401adb3c` ("Belgrade Lakes") is
  // still sitting there — the cause was fixed on 2026-08-16 and the row has not
  // moved since 08-10, because nothing replays a failed photo.
  //
  // The specific bug is gone. This is the class guard: an identification
  // question that cannot be answered has a correct answer already — HOLD and
  // ask — and reaching it must not depend on every future lookup being
  // exception-free. Holding costs a reply; throwing costs the photo.
  //
  // Deliberately narrow: only the two identification lookups are wrapped. The
  // EXIF read below is already hold-on-failure by contract, and wrapping the
  // whole function would swallow genuine infrastructure errors that SHOULD
  // surface (a missing DB binding is not a photo we can hold).
  const identify = async <T>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      // Loud, not silent: a fail-soft reason nobody reads is how the original
      // matcher went unnoticed for months.
      console.error(`[photo-intake] ${what} lookup failed; holding photo`, err);
      return null;
    }
  };

  const overrideEvent = await identify("override-slug", () => findOverrideEvent(db, overrideSlugs));
  if (overrideEvent) {
    return {
      resolution: resolveOccurrence({ overrideEvent, venues: [], events: [] }),
      exif: {},
    };
  }

  // OPE-254 — the fair NAMED in the subject (in prose, not as a bare slug)
  // still beats EXIF/no-GPS-hold: John naming the fair is the documented
  // override, and a subject that spells out the fair name IS naming it.
  const namedEvent = await identify("subject-name", () => findEventBySubjectName(db, subject));
  if (namedEvent) {
    return {
      resolution: resolveOccurrence({ overrideEvent: namedEvent, venues: [], events: [] }),
      exif: {},
    };
  }

  const exif = await readExifFn();
  let venueCandidates: VenueCandidate[] = [];
  let eventCandidates: EventCandidate[] = [];
  if (exif.gps && exif.takenOnLocalDate) {
    venueCandidates = await loadNearbyVenues(db, exif.gps);
    eventCandidates = await loadCandidateEvents(
      db,
      venueCandidates.map((v) => v.id),
      exif.takenOnLocalDate
    );
  }

  return {
    resolution: resolveOccurrence({
      gps: exif.gps,
      takenOnLocalDate: exif.takenOnLocalDate,
      venues: venueCandidates,
      events: eventCandidates,
    }),
    exif,
  };
}

/** Operator-facing explanation for each hold reason — quoted in the reply. */

/**
 * OPE-1262 — the classify call's own wall-clock budget.
 *
 * The call is OPTIONAL enrichment on the hold path: without it the photo still
 * holds and the sender still gets the "which fair?" notice. On 2026-10-01 it
 * took 26–54s on large, text-poor camera originals, against the dispatch
 * step's 30s timeout. When it lost, the whole step timed out, the step retry
 * re-ran it from scratch (three calls for one photo), and one email
 * (`8c8c054e`) ended `failed` with no reply at all.
 *
 * 60s covers every duration observed that day. The photo_intake dispatch step
 * is given 120s (inbound-email.ts) so this budget, plus the R2 reads, EXIF and
 * D1 writes around it, always lands inside the step — a slow OCR now costs the
 * enrichment, never the email.
 */
export const POSTER_CLASSIFY_BUDGET_MS = 60_000;

/** Sentinel for a lost race — distinct from any value the work can produce. */
const BUDGET_EXCEEDED = Symbol("budget-exceeded");

/**
 * Race `work` against a timer. Deliberately NOT an AbortSignal: `mainAppFetch`
 * falls through to the public `fetch` when the binding call throws, so
 * aborting the binding would START a second, unbounded call — the opposite of
 * the point. The losing promise is left to settle on its own and its result is
 * discarded.
 */
async function withinBudget<T>(work: Promise<T>, ms: number): Promise<T | typeof BUDGET_EXCEEDED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof BUDGET_EXCEEDED>((resolve) => {
    timer = setTimeout(() => resolve(BUDGET_EXCEEDED), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * OPE-325 — OCR the first image and decide whether this is a POSTER.
 *
 * Runs only on the hold path (we could not identify a fair), so a normal
 * "photos from the Cheshire Fair" email never pays for it. Reuses OPE-297's
 * extract-image endpoint over the MAIN_APP service binding rather than a
 * second vision model — one OCR pass, and the same code path the wizard uses.
 *
 * Every verdict is logged with its reason so classification precision is
 * computable at a retro (OPE-204's rule: no public writes from an unmeasured
 * classifier — and this one makes no writes at all, it only changes the reply).
 *
 * Fail-soft in every direction: no bucket, no binding, an OCR error, an empty
 * read — all return null, and the caller falls through to the existing
 * which-fair flow. The worst case is the behaviour we have today.
 */
export async function classifyAsPoster(
  env: HandlerEnv,
  refs: AttachmentRef[],
  messageRowId: string,
  budgetMs: number = POSTER_CLASSIFY_BUDGET_MS
): Promise<{ classification: PosterClassification; text: string } | null> {
  const bucket = env.VENDOR_ASSETS;
  const images = imageRefs(refs);

  // OPE-325 rework — every give-up path SAYS SO.
  //
  // This function shipped 2026-08-04 with five ways to return null and logging
  // on only one of them. Prod, 20 days later: `error_logs` holds ZERO rows from
  // `mcp:photo-intake:poster-classify` — not one verdict, not one failure —
  // while at least 13 posters were held, ten of them in eighteen minutes on
  // 08-23. Info-level logging works fine (531 rows in the same week, including
  // `email-handler:ope-315-photo-only` at the exact second the last poster
  // arrived), so the silence is this function returning early, unlogged.
  //
  // Four candidates were ruled out from source and prod data: VENDOR_ASSETS IS
  // bound in the MCP worker, the extract-image route DOES accept the internal
  // key, the stored refs DO carry `mimeType: image/png`, and the R2 keys are
  // present. The two that remain — a missing R2 object, and a non-OK response —
  // are indistinguishable from outside precisely BECAUSE they return null in
  // silence. That is the defect: not that the classifier fails, but that it
  // cannot be observed failing. The next held poster now names its own branch.
  const giveUp = async (reason: string, context: Record<string, unknown> = {}) => {
    await logError(env.DB, {
      level: "warn",
      source: "mcp:photo-intake:poster-classify",
      message: `poster classification skipped: ${reason}`,
      context: { messageRowId, reason, ...context },
    });
    return null;
  };

  if (!bucket) return giveUp("no VENDOR_ASSETS binding");
  if (images.length === 0) {
    return giveUp("no image attachments after mimeType filter", {
      refCount: refs.length,
      mimeTypes: refs.map((r) => r?.mimeType ?? null).slice(0, 5),
    });
  }

  try {
    const obj = await bucket.get(images[0].key);
    if (!obj) return giveUp("R2 object missing", { key: images[0].key });
    const bytes = await obj.arrayBuffer();

    const form = buildExtractImageForm(bytes, images[0]);
    // OPE-1262 — the request AND the body read sit inside one budget: the
    // route answers only once OCR has finished, so either can be the slow half.
    const startedAt = Date.now();
    const outcome = await withinBudget(
      (async () => {
        const res = await mainAppFetch(env, "/api/admin/import-url/extract-image", "workflow", {
          method: "POST",
          body: form,
        });
        if (!res.ok) {
          return {
            ok: false as const,
            status: res.status,
            body: (await res.text().catch(() => "")).slice(0, 200),
          };
        }
        const data = (await res.json().catch(() => ({}))) as { content?: string };
        return { ok: true as const, text: data.content ?? "" };
      })(),
      budgetMs
    );
    if (outcome === BUDGET_EXCEEDED) {
      return giveUp("budget exceeded", {
        budgetMs,
        elapsedMs: Date.now() - startedAt,
        bytes: bytes.byteLength,
      });
    }
    if (!outcome.ok) {
      return giveUp("extract-image returned non-OK", {
        status: outcome.status,
        body: outcome.body,
      });
    }
    const text = outcome.text;
    if (!text.trim()) return giveUp("extract-image returned empty content");

    const classification = classifyPosterText(text);
    await logError(env.DB, {
      level: "info",
      source: "mcp:photo-intake:poster-classify",
      message: `poster classification: ${classification.verdict} — ${classification.reason}`,
      context: {
        messageRowId,
        verdict: classification.verdict,
        chars: classification.chars,
        hasDate: classification.hasDate,
      },
    });
    return { classification, text };
  } catch (err) {
    await logError(env.DB, {
      level: "warn",
      source: "mcp:photo-intake:poster-classify",
      message: "poster classification failed; falling back to which-fair",
      error: err,
      context: { messageRowId },
    });
    return null;
  }
}

/**
 * OPE-325 — stage a classified poster as a PENDING event.
 *
 * Runs the SUBMIT lane's chain, not a bespoke insert:
 *
 *   submitExtract       OCR text -> structured event (the same extractor the
 *                       URL and pasted-prose paths use)
 *   submitCheckDuplicate venue/city + date dedup, venue resolved server-side —
 *                       the guard that caught the Winthrop duplicate
 *   submitEvent         creates the event as PENDING
 *
 * Going through this chain rather than around it is the point. A naked insert
 * from the photo lane would skip dedup and venue resolution, which is exactly
 * how duplicate rows got in before. Here a poster for an event we already know
 * about resolves to the existing row instead of creating a second one.
 *
 * PENDING, never APPROVED: OPE-204's "no public writes from an unmeasured
 * classifier" holds because PENDING is not public. A wrong classification costs
 * an operator one rejection in /admin/events, not a bad public listing.
 *
 * Fail-soft: any step failing returns an outcome the reply can explain, rather
 * than throwing away an email we already told the sender we received.
 */
async function stagePosterAsPendingEvent(
  env: HandlerEnv,
  ocrText: string,
  row: { id: string; fromAddress: string; subject: string | null },
  image: AttachmentRef | undefined
): Promise<{
  outcome: "created" | "duplicate" | "failed";
  eventId: string | null;
  eventName: string | null;
  detail?: string;
  evidence?: PosterEvidenceResult;
}> {
  // OPE-325 bounce item 1 + 2 — the poster becomes evidence on whichever event
  // it resolved to: a new PENDING one, or an EXISTING one (enrich, not create).
  // See photo/poster-evidence.ts; nothing it writes is public.
  const evidenceFor = async (
    eventId: string,
    eventName: string | null,
    extracted: Awaited<ReturnType<typeof submitExtract>>
  ): Promise<PosterEvidenceResult | undefined> => {
    if (!image) return undefined;
    const evidence = await attachPosterEvidence(
      { bucket: env.VENDOR_ASSETS as never, db: getDb(env.DB) },
      {
        eventId,
        eventName,
        image,
        ocrText,
        inboundId: row.id,
        fromAddress: row.fromAddress,
        extracted,
      }
    );
    await logError(env.DB, {
      level: evidence.error ? "warn" : "info",
      source: "mcp:photo-intake:poster-evidence",
      message: `poster evidence: archived=${evidence.archivedUrl ? "yes" : "no"} citations=${evidence.citationsInserted} hero=${evidence.hero}`,
      context: { messageRowId: row.id, eventId, ...evidence },
    });
    return evidence;
  };

  try {
    // A poster has no page, so there is no source URL.
    //
    // ⚠️ OPE-325 rework — the comment that used to sit here said "submitExtract
    // tolerates this; the submit schema only validates sourceUrl when present."
    // That was WRONG, and it was wrong in a way that killed this path silently.
    // It conflated two schemas: the SUBMIT schema (which does only validate
    // `sourceUrl` when present) and the EXTRACT ENDPOINT's schema, which the
    // poster hits first. submitExtract POSTs to /api/admin/import-url/extract
    // (submit.ts:337) passing this `url` straight through, and that endpoint
    // declared `url: z.string().url().optional()` — and `.optional()` admits
    // `undefined`, NOT `""`. So every poster died on a 400 reading exactly
    // "Invalid URL", before the submit schema was ever consulted.
    //
    // Same root cause as the OPE-297 image-lane failure John hit on 08-23: one
    // empty string, two dead features. Fixed in #1007 by having that endpoint
    // treat "" as absent — which is why this now works without a change here.
    // Left as "" deliberately rather than switched to undefined: the endpoint
    // is the right place for the tolerance, and a test now pins it.
    const extracted = await submitExtract(
      env,
      {
        url: "",
        content: ocrText,
        title: null,
        description: null,
        ogImage: null,
        jsonLdSerialized: null,
        // OPE-837 — this synthetic fetch result feeds the extractor directly
        // and is not a crawl entry point, so it carries no discovered links.
        links: [],
        fetchMethod: "standard",
      },
      "",
      "photo-intake"
    );
    if (!extracted.event?.name) {
      return {
        outcome: "failed",
        eventId: null,
        eventName: null,
        detail: "could not read an event out of the poster",
      };
    }

    const dup = await submitCheckDuplicate(env, extracted);
    if (dup.isDuplicate && dup.existingEventId) {
      const eventName = dup.existingEventName ?? extracted.event.name;
      // Logged like the create path so the heartbeat probe's DEMAND side sees
      // every poster that resolved to an event, not only the new ones.
      await logError(env.DB, {
        level: "info",
        source: "mcp:photo-intake:poster-staged",
        message: `poster matched EXISTING event ${dup.existingEventId} (${dup.matchType})`,
        context: { messageRowId: row.id, eventId: dup.existingEventId, eventName },
      });
      return {
        outcome: "duplicate",
        eventId: dup.existingEventId,
        eventName,
        detail: dup.matchType,
        evidence: await evidenceFor(dup.existingEventId, eventName, extracted),
      };
    }

    // OPE-804 — the poster lane is the sharpest case of a blind verdict: OCR
    // extraction passes `url: ""`, so `source_url` is NULL by construction and
    // stage 1 can NEVER evaluate here. A poster with no readable date is
    // compared against nothing at all, and the "not a duplicate" it returns
    // means only that.
    const created = await submitEvent(env, extracted, row.fromAddress, {
      inboundEmailId: row.id,
      dedupWasBlind: dup.dedupWasBlind === true,
      dedupStagesSkipped: dup.stagesSkipped ?? null,
    });
    // The submit route can decline to create: `occurrence_exists` means this
    // edition is already on file under its series and `created.id` is THAT
    // event (no slug is sent). It logged "staged as PENDING event undefined"
    // and reported `created` on 2026-08-24; it is the duplicate case.
    const existed = created.routed === "occurrence_exists";
    await logError(env.DB, {
      level: "info",
      source: "mcp:photo-intake:poster-staged",
      message: existed
        ? `poster matched EXISTING event ${created.id} (occurrence_exists)`
        : `poster staged as PENDING event ${created.slug}`,
      context: {
        messageRowId: row.id,
        eventId: created.id,
        eventName: created.eventName,
        routed: created.routed,
      },
    });
    return {
      outcome: existed ? "duplicate" : "created",
      eventId: created.id,
      eventName: created.eventName,
      ...(existed ? { detail: "occurrence_exists" } : {}),
      evidence: await evidenceFor(created.id, created.eventName, extracted),
    };
  } catch (err) {
    await logError(env.DB, {
      level: "warn",
      source: "mcp:photo-intake:poster-staged",
      message: "poster staging failed; sender still gets a reply",
      error: err,
      context: { messageRowId: row.id },
    });
    return {
      outcome: "failed",
      eventId: null,
      eventName: null,
      detail: "staging error",
    };
  }
}

/**
 * OPE-403 — what the attach path actually DID with the sender's photos.
 *
 * The bug this exists to make impossible: `runBoothPipeline` returns a
 * `disabledReason` when it declines to run (`PHOTO_VISION_ENABLED != "true"`,
 * or a missing AI/R2 binding), the caller never read it, and the ack went out
 * naming the fair as though the photos had landed. Both facts were already in
 * memory at the call site; neither reached the sender.
 *
 * Pure and exported so the "we stored nothing and here is why" branch is
 * testable without an R2 binding, a vision model, or a live email.
 *
 * `blockedReason` is non-null ONLY when the sender attached images and none of
 * them reached `event_photos`. It is the single predicate the reply, the
 * review flag, and the reconciliation sweep all key off, so they can never
 * disagree about whether this email is finished.
 */
export interface PhotoStorageOutcome {
  /** Image attachments the sender actually sent. */
  offered: number;
  /** Rows written to `event_photos` for this email. Gallery only. */
  stored: number;
  /**
   * Photos that reached SOME durable, drainable destination: a gallery row, a
   * staged booth proposal, or an auto-written vendor link.
   *
   * This, not `stored`, is the alarm predicate — see below.
   */
  accountedFor: number;
  /** Why NOTHING happened to the photos; null when something did. */
  blockedReason: string | null;
}

/**
 * ⚠️ Corrected 2026-08-16, after the first live photo. The original version
 * keyed the alarm on `stored === 0`, i.e. "did a gallery row appear".
 *
 * That is the wrong fact. Only the classifier's **"general fair scene"** bucket
 * goes to the gallery; a photo identified as a BOOTH is routed to
 * `admin_actions` for review and correctly produces zero gallery rows. So a
 * confidently-identified booth — the happy path — would have raised a P0
 * saying "stored 0 photos" while the system did exactly the right thing.
 *
 * That is the same mistake this ticket exists to fix, committed while fixing
 * it: reasoning about a proxy (`gallery rows`) instead of the fact anyone cares
 * about (`did the photo end up anywhere a human can act on`). Recorded rather
 * than quietly patched, because the shape of the error is the lesson.
 *
 * The real harm is a photo that lands NOWHERE. That is what `accountedFor`
 * measures, and it is what the reply, the review flag, and the reconciliation
 * sweep now all key off, so they cannot disagree.
 */
export function describePhotoStorage(
  offered: number,
  booths: BoothPipelineResult | null
): PhotoStorageOutcome {
  const stored = booths?.galleryAttached ?? 0;
  const staged = booths?.staged ?? 0;
  const autoWritten = (booths?.autoWritten ?? []).filter((a) => !a.error).length;
  // OPE-969 — a performer photo held for review and a signage-not-presence
  // record are both deliberate outcomes, not photos that "landed nowhere".
  // Without them a batch of only signage would read as an unstored-photo defect.
  const performerStaged = booths?.performerStaged ?? 0;
  const signageRecorded = booths?.signageRecorded ?? 0;
  // OPE-1705 slice 3 — a business card always gets a decision row (applied,
  // created or proposed) and is never meant for the gallery. Uncounted, a lone
  // card snap at a fair read as "landed nowhere", was flagged, and the OPE-403
  // sweep (photos_stored = 0 with an event) kept re-trying it.
  const cardsHandled = booths?.cardsHandled ?? 0;
  const accountedFor =
    stored + staged + autoWritten + performerStaged + signageRecorded + cardsHandled;

  // No images on the mail, or the photos went somewhere: nothing to explain.
  if (offered === 0 || accountedFor > 0) {
    return { offered, stored, accountedFor, blockedReason: null };
  }

  // Photos arrived and landed nowhere. Every branch names a cause — "we do not
  // know" is itself a reportable answer, and is never silence.
  const visionFailures = booths?.visionFailures ?? [];
  const blockedReason =
    booths === null
      ? "the photo pipeline errored before it could attach anything"
      : (booths.disabledReason ??
        (visionFailures.length > 0
          ? `vision produced nothing usable — ${visionFailures[0]}`
          : (booths.galleryHeld ?? 0) > 0
            ? `${booths.galleryHeld} gallery photo${booths.galleryHeld === 1 ? "" : "s"} held: more than one fair nearby and none was picked`
            : booths.galleryFailed > 0
              ? `${booths.galleryFailed} photo upload${booths.galleryFailed === 1 ? "" : "s"} failed`
              : "the attach path ran, stored nothing, and reported no reason"));

  return { offered, stored, accountedFor, blockedReason };
}

/**
 * OPE-2020 — did everything in this batch work? John turned off the receipts for
 * his own photos but keeps failure alerts, and for a photo the receipt IS the
 * alert: it is the only mail that says one was unreadable, skipped or could not
 * be saved. So anything short of a clean run still gets its reply. A booth or
 * card waiting for approval is a normal outcome: it is in the admin review queue,
 * and no email reports it.
 *
 * `photosSent` is every image on the mail, so one past the count cap or past the
 * pipeline's own per-message limit counts as not clean. Both acks (fair and cards-only) use this.
 */
export function isRoutinePhotoOutcome(
  photosSent: number,
  booths: BoothPipelineResult | null,
  holdAutoWriteReason?: string | null
): boolean {
  return (
    booths !== null &&
    !booths.disabledReason &&
    !holdAutoWriteReason &&
    booths.examined > 0 &&
    booths.examined >= photosSent &&
    describePhotoStorage(photosSent, booths).accountedFor > 0 &&
    (booths.problems ?? []).length === 0 &&
    (booths.visionFailures ?? []).length === 0 &&
    (booths.galleryFailed ?? 0) === 0 &&
    (booths.galleryHeld ?? 0) === 0 &&
    !(booths.autoWritten ?? []).some((a) => a.error)
  );
}

/** OPE-2020 — images on the mail that were refused at capture, so never stored. */
function refusedPhotos(attachmentSkips: string | null): string[] {
  let skips: Array<Partial<AttachmentSkip>>;
  try {
    const parsed: unknown = JSON.parse(attachmentSkips ?? "[]");
    skips = Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
  return skips
    .filter(
      (k) =>
        k?.furniture !== true &&
        // Stored, just not read: already counted through attachment_refs.
        k?.reason !== "ocr-skipped:over-count-cap" &&
        (String(k?.mimeType).toLowerCase().startsWith("image/") ||
          Boolean(k?.detectedFormat?.startsWith("image/")) ||
          // Some mail apps send a photo as application/octet-stream.
          /\.(jpe?g|png|gif|webp|hei[cf]|avif|tiff?|bmp|jxl|dng)$/i.test(k?.name ?? ""))
    )
    .map((k) => k.name || "a photo");
}

/**
 * OPE-2020 — what the receipt says went wrong, including photos never stored or
 * never looked at. Operator only: everyone else's receipt is unchanged.
 */
function receiptProblems(
  row: Pick<InboundEmail, "fromAddress" | "attachmentSkips">,
  photosSent: number,
  booths: BoothPipelineResult | null
): string[] {
  if (!isOperatorAddress(row.fromAddress)) return [];
  const refused = refusedPhotos(row.attachmentSkips);
  const unread =
    booths && !booths.disabledReason ? photosSent - refused.length - booths.examined : 0;
  return [
    ...(booths?.problems ?? []),
    ...refused.map(
      (name) =>
        `${name}: it was not saved, because it could not be stored or is a type or size we cannot take.`
    ),
    ...(unread > 0
      ? [
          `${unread} image${unread === 1 ? " was" : "s were"} not looked at: we read up to ${MAX_PHOTOS_PER_EMAIL} per message. If ${unread === 1 ? "it was a photo" : "those were photos"} and not a signature logo, please send ${unread === 1 ? "it" : "them"} again separately.`,
        ]
      : []),
  ];
}

const HOLD_ASK: Record<string, string> = {
  "no-exif-gps":
    "the photos have no GPS data (iPhones send HEIC or strip location when Location Services is off for the Camera, and most mail apps downsize attachments)",
  "no-exif-date": "the photos have no capture timestamp",
  "no-venue-in-radius": "no venue we have geocoded is within range of where the photos were taken",
  "no-event-on-date": "we know the venue, but no approved fair was running there on that date",
  "ambiguous-multiple-events": "more than one approved fair was running at that venue that day",
  // OPE-404 — deliberately does NOT blame the photo. The sender did nothing
  // wrong; our lookup faulted. Telling them their photo lacked GPS would send
  // them to re-shoot it, which fixes nothing.
  "resolver-error":
    "something went wrong on our side while looking up the fair — your photos are safe and held",
  // OPE-1262 — the handler itself failed. Same rule as resolver-error: the
  // sender did nothing wrong, so the copy must not send them to re-shoot.
  "dispatch-error":
    "something went wrong on our side while reading the photos — they're safe and held",
};

/**
 * OPE-1262 — the reply a photo email gets when its handler FAILED.
 *
 * Before this, `errorToReplyKind` returned null for every non-submit intent,
 * so a photo whose dispatch threw ended `status='failed'` with no reply at all
 * (`8c8c054e`, 2026-10-01). The sender heard nothing, and because the row's
 * reply_kind stayed NULL, a reply naming the fair could never find it either:
 * `findHeldPhotoParents` keys on `reply_kind='photo-intake-unresolved'`.
 *
 * Answering with the ordinary hold notice fixes both at once — the sender is
 * told how to name the fair, and that same reply_kind makes the row a held
 * parent the reply→resolve path and `resolve_held_photos` both recover. The
 * row still ends `status='failed'` (mark-done keys on the caught error), and
 * `resolveHeldPhotoEmail` moves it to `salvaged` once its photos attach.
 *
 * Only the facts the row itself holds — no EXIF, no OCR: whatever failed may
 * have been one of those reads.
 */
export function photoIntakeFailureReply(
  row: Pick<InboundEmail, "subject" | "toAddress" | "attachmentRefs" | "attachmentCount">
): Pick<HandlerResult, "replyKind" | "replyParams" | "resultingEventId"> {
  return {
    replyKind: "photo-intake-unresolved",
    replyParams: {
      subject: row.subject ?? "",
      photoCount: countPhotos(row.attachmentRefs, row.attachmentCount),
      eventHint: parsePlusSegment(row.toAddress) ?? null,
      holdReason: "dispatch-error",
      holdAsk: HOLD_ASK["dispatch-error"],
      holdDetail: null,
      sawGps: false,
      sawDate: null,
    },
    resultingEventId: null,
  };
}

export const handle: HandlerFn = async (env, ctx, row): Promise<HandlerResult> => {
  const refs = parseRefs(row.attachmentRefs);
  const photoCount = countPhotos(row.attachmentRefs, row.attachmentCount);
  // OPE-2020 — unlike photoCount, includes images past the count cap and images
  // refused at capture.
  const photosSent =
    refs.filter((r) => String(r?.mimeType).toLowerCase().startsWith("image/")).length +
    refusedPhotos(row.attachmentSkips).length;
  const eventHint = parsePlusSegment(row.toAddress);

  // Eligible for downstream auto-write ONLY when the message is authenticated
  // (SPF/DKIM/DMARC pass) AND from a trusted sender. Everything else is held for
  // human review — no eligibility for the OPE-204 vendor write, and no reason to
  // spend R2 reads resolving a fair we won't act on.
  //
  // OPE-1341 — a snap-app row is eligible on its own provenance: it was uploaded
  // by an ADMIN session through the main app and written over X-Internal-Key,
  // and no mail path writes `routing_source='snap-app'`. Reading it off the ROW
  // (not the run's params) matters: the stale-inbound sweep re-dispatches a stuck
  // row with no senderTrust/emailAuth, which would otherwise hold every
  // recovered snap.
  const snap = isSnapRow(row);
  const eligible = snap || (ctx.emailAuth === "pass" && ctx.senderTrust === "trusted");
  if (!eligible) {
    return {
      replyKind: "photo-intake-held",
      replyParams: {
        subject: row.subject ?? "",
        photoCount,
        eventHint: eventHint ?? null,
        authVerdict: ctx.emailAuth,
        trust: ctx.senderTrust,
      },
      status: "replied",
    };
  }

  const db = getDb(env.DB);

  // OPE-1705 slice 3 — what the photographer said about a card (Snap only; an
  // emailed card has no checkbox, so it is the unticked default).
  const snapMeta = snap ? parseCaptureMeta(row.captureMeta) : null;
  const cardIntent = {
    addAsVendor: snapMeta?.add_as_vendor === true,
    metAtEventId: snapMeta?.met_at_event_id ?? null,
  };
  let cardsOnlyTried = false;
  const tryCardsOnly = async (pass: "no-fair" | "before-hold"): Promise<HandlerResult | null> => {
    cardsOnlyTried = true;
    const cards = await runCardsOnly(env, db, row.id, imageRefs(refs), cardIntent, {
      instanceId: ctx.sessionId,
      pass,
    });
    return cards ? cardOnlyAck(row, photoCount, photosSent, eventHint, ctx, cards) : null;
  };

  // OPE-1705 slice 3 — "No fair: vendor card only". The fair resolver is
  // skipped: a card shot at home must not be pinned to whatever fair the GPS is
  // near, nor held asking "which fair?". A shot that is NOT a card falls through
  // to the ordinary resolution below, so the mode can never lose a booth photo.
  if (snapMeta?.no_fair) {
    const done = await tryCardsOnly("no-fair");
    if (done) return done;
  }

  // Explicit override — plus-address first, then a slug or pasted /events/<slug>
  // URL in the subject. The fair NAMED in prose is handled inside
  // resolvePhotoEvent (findEventBySubjectName), which needs the raw subject.
  const overrideSlugs = [
    ...(eventHint ? [eventHint] : []),
    ...slugCandidatesFromSubject(row.subject),
    ...eventSlugsFromSubjectUrl(row.subject),
  ];

  // OPE-404 — resolution must never kill the email.
  //
  // A `SQLITE_ERROR` from the subject matcher propagated out of the handler and
  // the workflow marked the row `status='failed'` with no recovery path. Two
  // photos died that way (Belgrade Lakes 2026-08-10 was still lost five days
  // later). Identifying the fair is a BEST-EFFORT step: not knowing which fair a
  // photo belongs to is the ordinary hold case we already handle well, so any
  // failure here degrades to that instead of destroying the email.
  //
  // Deliberately catching broadly. The specific bug is fixed above, but the
  // point of this guard is the class — a photo we have in hand must not be lost
  // to any future query fault in a step whose whole job is a lookup.
  let resolution: Resolution;
  let exif: ExifData;
  try {
    ({ resolution, exif } = await resolvePhotoEvent(
      db,
      overrideSlugs,
      // OPE-1341 — a snap's stored bytes are EXIF-stripped before R2, so its
      // location comes from `capture_meta` (EXIF-or-device, decided at ingest).
      // Same resolver, same venue × date rule; only the source of the fix differs.
      snap
        ? async () => captureMetaAsExif(parseCaptureMeta(row.captureMeta))
        : () => readExif(env, refs),
      row.subject
    ));
  } catch (e) {
    await logError(env.DB, {
      level: "error",
      source: "mcp:photo-intake:resolve-failed",
      message: "fair resolution threw; holding the photo instead of failing the email",
      error: e,
      context: { messageRowId: row.id, subject: row.subject },
    });
    resolution = {
      status: "held",
      reason: "resolver-error",
      detail: e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200),
    };
    exif = {};
  }

  // OPE-544 — the fair's own name, read off the image, is an identifier.
  //
  // John emailed the Hillsborough County Agricultural Fair LOGO. It says
  // "THE HILLSBOROUGH COUNTY AGRICULTURAL FAIR · NEW BOSTON, NH" in plain
  // lettering, OCR read 1584 characters of it, and we replied "which fair?" —
  // while `648adc1d` (APPROVED, New Boston NH) sat in the table. Resolution
  // keyed on EXIF GPS, which a logo (or any image an email client stripped)
  // will never have, so it gave up before anything looked at the text.
  //
  // That is OPE-541's shape one lane over: the identifying value was extracted
  // and then discarded.
  //
  // Reuses `findEventBySubjectName` UNCHANGED rather than adding a second
  // matcher. It is already generic over its input — it slugifies whatever
  // string it is handed — and its guards are what make this safe on 1.5 KB of
  // OCR prose rather than a short subject line: an event's own base slug must
  // appear INTACT, must be multi-word, must clear MIN_NAME_SLUG_LEN, must be
  // APPROVED and non-tombstone, and two independent fair names still HOLD.
  // A second matcher would be the "fix wired into one of two parallel paths"
  // failure this codebase keeps hitting.
  //
  // `instr()`, not LIKE — see OPE-404's note on that function. It is the reason
  // handing it a long string is safe at all: LIKE would have built a pattern
  // from the slug column and blown D1's 50-char cap.
  //
  // Cost is unchanged for the normal case: this whole block runs ONLY on the
  // hold path, and the OCR result is threaded to the poster branch below rather
  // than classified twice.
  let poster: Awaited<ReturnType<typeof classifyAsPoster>> = null;
  if (resolution.status !== "resolved") {
    poster = await classifyAsPoster(env, refs, row.id);
    if (poster && poster.classification.verdict !== "POSTER") {
      const namedInImage = await findEventBySubjectName(db, poster.text).catch(() => null);
      if (namedInImage) {
        await logError(env.DB, {
          level: "info",
          source: "mcp:photo-intake:ocr-name-resolve",
          message: `fair resolved from image text: ${namedInImage.name}`,
          context: {
            messageRowId: row.id,
            eventId: namedInImage.id,
            eventSlug: namedInImage.slug,
            heldReason: resolution.reason,
            ocrChars: poster.classification.chars,
          },
        });
        resolution = resolveOccurrence({
          overrideEvent: namedInImage,
          overrideMethod: "ocr-name",
          venues: [],
          events: [],
        });
      }
    }
  }

  if (resolution.status === "resolved") {
    // OPE-204 Milestone A — identify the booths and STAGE them for review.
    // No vendor/event/hero writes here; gated OFF by default and fail-soft, so
    // a vision outage can never cost us the (already-correct) fair match.
    // OPE-1697 — a snap whose fair nobody PICKED, taken near more than one
    // same-day fair, is a guess. It still resolves (the photos are kept and
    // proposed against the guessed fair, where the re-point tool can move
    // them), but nothing auto-writes: no vendor links, no gallery attach.
    let holdAutoWriteReason: string | null = null;
    if (snap) {
      const meta = parseCaptureMeta(row.captureMeta);
      try {
        const amb = await snapChoiceAmbiguity(db, meta);
        if (amb.ambiguous && meta) {
          holdAutoWriteReason =
            `fair not picked on the phone, and ${amb.candidates.length} same-day fairs are within ` +
            `${Math.round(amb.radiusMiles * 100) / 100} mi: ${amb.candidates.map((c) => `${c.name} (${c.distanceMiles} mi)`).join(", ")}`.slice(
              0,
              400
            );
          await db
            .update(inboundEmails)
            .set({
              captureMeta: JSON.stringify({
                ...meta,
                event_choice_basis: "auto_nearest_ambiguous",
                event_choice_candidates: amb.candidates.slice(0, 10),
              } satisfies CaptureMeta),
              flaggedForReview: 1,
            })
            .where(eq(inboundEmails.id, row.id));
          await logError(env.DB, {
            level: "warn",
            source: "mcp:photo-intake:snap-choice-ambiguous",
            message: `snap auto-write held: ${holdAutoWriteReason}`.slice(0, 500),
            context: {
              messageRowId: row.id,
              eventId: resolution.eventId,
              basis: meta.event_choice_basis ?? null,
              candidates: amb.candidates.slice(0, 10),
            },
          });
        }
      } catch (e) {
        // Fail CLOSED: an ambiguity check that could not run is not evidence
        // the fair is unambiguous (the OPE-1694 domain-check precedent).
        if (meta?.event_choice_basis !== "picked") {
          holdAutoWriteReason = "the nearby-fair check failed, so nothing was auto-written";
        }
        await logError(env.DB, {
          message: "snap ambiguity check failed",
          error: e,
          source: "email-handlers/photo-intake.ts:snapChoiceAmbiguity",
          context: { messageRowId: row.id },
        });
      }
    }

    let booths: BoothPipelineResult | null = null;
    try {
      booths = await runBoothPipeline(env, db, row.id, resolution.eventId, imageRefs(refs), {
        holdAutoWriteReason,
        cardIntent,
      });
    } catch (e) {
      await logError(env.DB, {
        message: "Booth pipeline failed (fair match unaffected)",
        error: e,
        source: "email-handlers/photo-intake.ts:runBoothPipeline",
      });
    }
    await recordClassifyStep(db, ctx.sessionId, row.id, PHOTO_CLASSIFY_STEP, booths, {
      pass: "fair",
      eventId: resolution.eventId,
    });

    // OPE-403 — record what actually reached `event_photos`, and make the row
    // drainable when the answer is "nothing".
    //
    // `resultingEventId` below says which fair we DECIDED these are from. It was
    // being read — by the ack, and by resolve-held-photos' idempotency guard —
    // as "the photos are on the site". On 2026-08-15 those two facts disagreed
    // for five emails and nothing in the system noticed. They are now recorded
    // separately, so nothing downstream has to infer one from the other.
    const storage = describePhotoStorage(imageRefs(refs).length, booths);
    if (storage.offered > 0) {
      // Written whenever the attach path was REACHED, success or not. The 0 is
      // the point: NULL means "never tried", 0 means "tried and stored nothing",
      // and only the second is a defect the sweep should surface.
      await db
        .update(inboundEmails)
        .set({
          photosStored: storage.stored,
          // Nothing landed → this email is not finished, whatever the ack says.
          // Same marker the booth staging path uses, so it surfaces in the
          // existing /admin/inbound-emails review queue rather than a new one.
          ...(storage.blockedReason ? { flaggedForReview: 1 } : {}),
        })
        .where(eq(inboundEmails.id, row.id));

      if (storage.blockedReason) {
        await logError(env.DB, {
          level: "warn",
          source: "mcp:photo-intake:photos-unstored",
          message: `photo intake matched a fair but ${storage.offered} photo(s) landed nowhere: ${storage.blockedReason}`,
          context: {
            messageRowId: row.id,
            eventId: resolution.eventId,
            offered: storage.offered,
            reason: storage.blockedReason,
          },
        });
      }

      // Logged even when the photos WERE accounted for. A vision failure that
      // still stages is not a lost photo — but it is a degraded classifier, and
      // it is invisible in the row itself (a staged proposal looks the same
      // whether the model identified a booth or gave up). Separate source from
      // the unstored warn above so the two can be counted independently.
      const visionFailures = booths?.visionFailures ?? [];
      if (visionFailures.length > 0) {
        await logError(env.DB, {
          level: "warn",
          source: "mcp:photo-intake:vision-failed",
          message: `vision produced nothing usable for ${visionFailures.length} of ${storage.offered} photo(s)`,
          context: {
            messageRowId: row.id,
            eventId: resolution.eventId,
            failures: visionFailures.slice(0, 5),
            accountedFor: storage.accountedFor,
          },
        });
      }
      // OPE-1780 — one failed photo per run is invisible as a pattern; this
      // reads the whole UTC day and goes to `error` when most photos failed.
      if (visionFailures.length > 0) await checkVisionFailureRate(env.DB);
    }

    return {
      // OPE-2020 — no receipt to the operator for his own photos when all went well.
      ...(isOperatorAddress(row.fromAddress) &&
      isRoutinePhotoOutcome(photosSent, booths, holdAutoWriteReason)
        ? { suppressReply: true }
        : {}),
      replyKind: "photo-intake-ack",
      replyParams: {
        subject: row.subject ?? "",
        photoCount,
        eventHint: eventHint ?? null,
        authVerdict: ctx.emailAuth,
        trust: ctx.senderTrust,
        resolvedEventName: resolution.eventName,
        resolvedEventSlug: resolution.eventSlug,
        matchMethod: resolution.method,
        matchedDate: resolution.matchedDate ?? null,
        venueName: resolution.venueName ?? null,
        distanceMiles: resolution.distanceMiles ?? null,
        boothsStaged: booths?.staged ?? 0,
        boothNames: booths?.identifiedNames ?? [],
        // OPE-204 Milestone B — auto-created/linked vendors, itemized for the
        // OPE-205 §1 reply (added vs already-linked vs couldn't-write).
        autoCreated: (booths?.autoWritten ?? []).filter((a) => a.wasCreated).length,
        autoLinked: (booths?.autoWritten ?? []).filter((a) => !a.wasCreated && !a.error).length,
        autoFailed: (booths?.autoWritten ?? []).filter((a) => Boolean(a.error)).length,
        autoWrittenNames: (booths?.autoWritten ?? [])
          .filter((a) => !a.error)
          .map((a) => a.businessName),
        // OPE-205 §3 — general fair scenery attached to the event's gallery.
        galleryAttached: booths?.galleryAttached ?? 0,
        galleryFailed: booths?.galleryFailed ?? 0,
        // OPE-403 — the ack MUST state the storage outcome. Passing the reason
        // (not just the count) is what stops the reply from implying a
        // publication that did not happen.
        photosStored: storage.stored,
        photosStorageBlocked: storage.blockedReason,
        // OPE-205 §1 — "couldn't identify" belongs in the reply, not only in a
        // discrepancy row John has to go looking for. A photo the model made
        // nothing of is indistinguishable, from his side, from one we simply
        // ignored; saying so is the difference between "they missed it" and
        // "they looked and could not tell".
        photosUnidentified: (booths?.visionFailures ?? []).length,
        // OPE-2020 — every other failure, so the receipt that says something went
        // wrong also says what.
        photoProblems: receiptProblems(row, photosSent, booths),
      },
      // The downstream OPE-204 vendor pipeline reads this off the row.
      resultingEventId: resolution.eventId,
      status: "replied",
    };
  }

  // OPE-325 — before holding, ask whether this is a poster ANNOUNCING an event
  // rather than a photo FROM one. The Maynard case: the lane asked "which
  // fair?" about a flyer for a fair that did not exist yet, so the happy path
  // could not complete and a human extracted it by hand.
  //
  // John's ruling 2026-08-04: auto-create the PENDING event.
  //
  // My concern was that the photo lane has no dedup or venue-resolution path,
  // so creating events here would bypass the guards the submit lane enforces.
  // That is answered by ROUTING THROUGH those guards rather than around them:
  // submitExtract -> submitCheckDuplicate -> submitEvent is the exact chain an
  // emailed URL submission takes. The poster gets the same dedup (venue/city +
  // date, not just name-Levenshtein) and the same venue resolution, and lands
  // as PENDING — reviewed in /admin/events like every other submission.
  //
  // PENDING is the whole point: OPE-204's "no public writes from an unmeasured
  // classifier" holds, because PENDING is not public. Nothing this classifier
  // decides reaches a visitor without a human approving it.
  // OPE-1705 slice 3 — the "which fair?" hold does not apply to business
  // cards. Before holding (and before the poster branch, which would read a
  // card's lettering as an announcement), ask whether every photo is a card; if
  // so the cards are matched/created/kept with no event, like "No fair" mode.
  if (!cardsOnlyTried) {
    const done = await tryCardsOnly("before-hold");
    if (done) return done;
  }

  // Already classified above on the hold path — do not OCR the image twice.
  if (poster && poster.classification.verdict === "POSTER") {
    const staged = await stagePosterAsPendingEvent(env, poster.text, row, imageRefs(refs)[0]);
    return {
      replyKind: "photo-intake-poster",
      replyParams: {
        subject: row.subject ?? "",
        photoCount,
        posterHeadline: staged.eventName ?? "an event",
        posterExcerpt: poster.text.replace(/\s+/g, " ").trim().slice(0, 400),
        classifyReason: poster.classification.reason,
        staged: staged.outcome,
        stagedDetail: staged.detail ?? "",
      },
      // Links the inbound row to whatever it produced — a new PENDING event or
      // the existing one it deduped against — so /admin/inbound-emails can show
      // "resulted in" without a name+date JOIN.
      resultingEventId: staged.eventId,
      status: "replied",
    };
  }

  // OPE-1079 — a held photo that carries a valid GPS fix is a signal, not just
  // a reply: the fix is ground truth for a venue pin (New Portland's sat 9 km
  // off and nothing but the sender ever heard). Records admin_actions + the
  // review flag; never touches the reply below.
  if (exif.gps && exif.takenOnLocalDate) {
    await recordGpsMissSignal(db, {
      inboundEmailId: row.id,
      reason: resolution.reason,
      gps: exif.gps,
      takenOnLocalDate: exif.takenOnLocalDate,
      loadEventsAt: (venueIds, localDate) => loadCandidateEvents(db, venueIds, localDate),
    });
  }

  // Held: name the reason and tell John exactly how to fix it. Never guess.
  return {
    // OPE-1584 — the operator knows he sent these. The row stays classified and
    // reachable; the line in the operator-queue digest replaces the email.
    ...(isOperatorAddress(row.fromAddress) ? { suppressReply: true } : {}),
    replyKind: "photo-intake-unresolved",
    replyParams: {
      subject: row.subject ?? "",
      photoCount,
      eventHint: eventHint ?? null,
      holdReason: resolution.reason,
      holdAsk: HOLD_ASK[resolution.reason] ?? "we could not identify the fair",
      holdDetail: resolution.detail ?? null,
      sawGps: Boolean(exif.gps),
      sawDate: exif.takenOnLocalDate ?? null,
    },
    resultingEventId: null,
    status: "replied",
  };
};

/**
 * OPE-1705 slice 3 — run the photo lane with NO event. Returns the result only
 * when every photo was a business card and each got its decision row; null
 * means "not (only) cards, or vision is off" and the caller carries on.
 * Fail-soft: a fault here must not cost the photo its ordinary path.
 */
async function runCardsOnly(
  env: HandlerEnv,
  db: ReturnType<typeof getDb>,
  rowId: string,
  photos: ReturnType<typeof imageRefs>,
  cardIntent: { addAsVendor: boolean; metAtEventId: string | null },
  step: { instanceId: string; pass: "no-fair" | "before-hold" }
): Promise<BoothPipelineResult | null> {
  if (photos.length === 0) return null;
  let r: BoothPipelineResult | null = null;
  try {
    r = await runBoothPipeline(env, db, rowId, null, photos, { cardIntent });
  } catch (e) {
    await logError(env.DB, {
      message: "card-only pass failed; taking the ordinary path",
      error: e,
      source: "email-handlers/photo-intake.ts:runCardsOnly",
      context: { messageRowId: rowId },
    });
  }
  // OPE-1709 — recorded whatever the outcome: the first real card snap took the
  // hold path here and left no trace of why.
  await recordClassifyStep(db, step.instanceId, rowId, CARDS_ONLY_STEP, r, { pass: step.pass });
  // OPE-1780 — a card read that failed counts toward the day's vision failure rate.
  if ((r?.visionFailures ?? []).length > 0) await checkVisionFailureRate(env.DB);
  if (!r || r.disabledReason || (r.notCards ?? 0) > 0 || (r.cardsHandled ?? 0) === 0) return null;
  await db.update(inboundEmails).set({ photosStored: 0 }).where(eq(inboundEmails.id, rowId));
  return r;
}

/** OPE-1709 — workflow step names for the photo lane's vision passes. */
export const CARDS_ONLY_STEP = "photo/cards-only";
export const PHOTO_CLASSIFY_STEP = "photo/classify";

/**
 * OPE-1709 — record one vision pass as a workflow step: what each photo was
 * read as (kind, the card check's answer, the action taken). `skipped` when
 * vision is off, `failed` when the pipeline threw. Fail-soft by contract
 * (recordWorkflowStep never throws).
 */
export async function recordClassifyStep(
  db: Db,
  instanceId: string,
  rowId: string,
  stepName: string,
  r: BoothPipelineResult | null,
  extra: Record<string, unknown>
): Promise<void> {
  const verdict = !r
    ? "pipeline-threw"
    : r.disabledReason
      ? "vision-off"
      : stepName === CARDS_ONLY_STEP
        ? (r.notCards ?? 0) > 0 || (r.cardsHandled ?? 0) === 0
          ? "not-only-cards"
          : "all-cards"
        : "classified";
  await recordWorkflowStep(db, {
    instanceId,
    workflowName: "inbound-email",
    inboundEmailId: rowId,
    stepName,
    status: !r ? "failed" : r.disabledReason ? "skipped" : "ok",
    detail: {
      ...extra,
      verdict,
      examined: r?.examined ?? 0,
      notCards: r?.notCards ?? null,
      cardsHandled: r?.cardsHandled ?? null,
      disabledReason: r?.disabledReason ?? null,
      photos: r?.classifications ?? [],
    },
  });
}

/** OPE-1705 slice 3 — the ack for a batch that was only business cards, with no fair. */
function cardOnlyAck(
  row: Pick<InboundEmail, "subject" | "fromAddress" | "attachmentSkips">,
  photoCount: number,
  photosSent: number,
  eventHint: string | null | undefined,
  ctx: Pick<HandlerCtx, "emailAuth" | "senderTrust">,
  cards: BoothPipelineResult
): HandlerResult {
  const applied = cards.cards?.applied ?? [];
  return {
    // OPE-2020 — as on the matched path: a clean run sends the operator nothing.
    ...(isOperatorAddress(row.fromAddress) && isRoutinePhotoOutcome(photosSent, cards)
      ? { suppressReply: true }
      : {}),
    replyKind: "photo-intake-ack",
    replyParams: {
      subject: row.subject ?? "",
      photoCount,
      eventHint: eventHint ?? null,
      authVerdict: ctx.emailAuth,
      trust: ctx.senderTrust,
      cardsOnly: true,
      cardsMatched: applied.filter((a) => a.matchBasis !== "created").length,
      cardsCreated: applied.filter((a) => a.matchBasis === "created").length,
      cardsProposed: (cards.cards?.proposed ?? []).length,
      cardVendorNames: applied.map((a) => a.vendorName),
      photoProblems: [
        ...receiptProblems(row, photosSent, cards),
        ...(isOperatorAddress(row.fromAddress) && (cards.visionFailures ?? []).length > 0
          ? [`${(cards.visionFailures ?? []).length} photo(s) could not be read.`]
          : []),
      ],
    },
    resultingEventId: null,
    status: "replied",
  };
}
