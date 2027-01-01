import { z } from "zod";
import { safeHref } from "@takemetothefair/utils";
import { decodeHtmlEntities } from "@/lib/utils";

// Sibling module so the schema can be imported by both the route
// (route.ts) and the regression test
// (__tests__/submit-schema-nullable-arrays.test.ts). Next.js
// disallows non-handler named exports from a route file, so we keep
// the schema here.

/**
 * OPE-1988 (INJ1) — a link field on the PUBLIC, unauthenticated form. It used
 * to be a bare `z.string()`, so `javascript:` / `data:` values were stored and
 * reached fetchers, syndication and MCP (render sites already used `safeHref`).
 *
 * Same rule as `safeHref` (http/https, plus mailto: where allowed; a bare
 * domain is upgraded to https://). An unsafe or unparseable value becomes
 * `null` rather than failing the submission: this schema is also fed by the AI
 * extractor and the inbound-email workflow, and one odd link must not lose the
 * whole event (the URL import path is meant to be resilient). `""` passes
 * through unchanged, as before.
 */
const MAX_LINK_LENGTH = 2048;

function optionalLink(opts: { allowMailto?: boolean } = {}) {
  return z
    .string()
    .nullable()
    .optional()
    .transform((v) => {
      if (v === undefined || v === null || v === "") return v;
      // Over-long counts as unusable too: nulled, not a 400 for the event.
      if (v.length > MAX_LINK_LENGTH) return null;
      return safeHref(v, opts) ?? null;
    });
}

export const eventDaySchema = z.object({
  date: z.string(), // YYYY-MM-DD
  openTime: z.string(), // HH:MM
  closeTime: z.string(), // HH:MM
  notes: z.string().optional(),
  closed: z.boolean().optional(),
  vendorOnly: z.boolean().optional(),
});

export const submitEventSchema = z.object({
  name: z.string().min(1, "Event name is required").transform(decodeHtmlEntities),
  description: z.string().transform(decodeHtmlEntities).nullable().optional(),
  startDate: z.string().nullable().optional(),
  endDate: z.string().nullable().optional(),
  startTime: z.string().nullable().optional(), // HH:MM format
  endTime: z.string().nullable().optional(), // HH:MM format
  hoursVaryByDay: z.boolean().optional(),
  hoursNotes: z.string().transform(decodeHtmlEntities).nullable().optional(),
  // OPE-1893 — the stated recurring schedule, verbatim; never turned into dates.
  scheduleText: z.string().max(500).transform(decodeHtmlEntities).nullable().optional(),
  venueId: z.string().uuid().nullable().optional(), // Link to existing venue if confirmed
  venueName: z.string().transform(decodeHtmlEntities).nullable().optional(),
  venueAddress: z.string().nullable().optional(),
  venueCity: z.string().nullable().optional(),
  venueState: z.string().nullable().optional(),
  ticketUrl: optionalLink(),
  ticketPriceMin: z.number().nullable().optional(),
  ticketPriceMax: z.number().nullable().optional(),
  imageUrl: z.string().nullable().optional(),
  categories: z.array(z.string()).nullable().optional(),
  // Vendor decision-support fields
  vendorFeeMin: z.number().nullable().optional(),
  vendorFeeMax: z.number().nullable().optional(),
  vendorFeeNotes: z.string().transform(decodeHtmlEntities).nullable().optional(),
  indoorOutdoor: z.enum(["INDOOR", "OUTDOOR", "MIXED"]).nullable().optional(),
  estimatedAttendance: z.number().int().nullable().optional(),
  eventScale: z.enum(["SMALL", "MEDIUM", "LARGE", "MAJOR"]).nullable().optional(),
  applicationUrl: optionalLink({ allowMailto: true }),
  // OPE-198 — vendor-application capture at intake (fed by the AI extractor +
  // the inbound-email spread). Date-only string; short apply-process prose.
  applicationDeadline: z.string().nullable().optional(),
  applicationInstructions: z.string().transform(decodeHtmlEntities).nullable().optional(),
  walkInsAllowed: z.boolean().nullable().optional(),
  // OPE-1988 (INJ1): http(s) only. Already strict (`.url()`), so a refusal
  // here changes nothing for a real page URL — only javascript:/data:/etc.
  sourceUrl: z
    .string()
    .url()
    .refine((v) => /^https?:$/i.test(new URL(v).protocol), "Must be an http(s) URL")
    .optional(),
  suggesterEmail: z.string().email().optional().or(z.literal("")),
  jsonLd: z.record(z.string(), z.unknown()).optional(),
  turnstileToken: z.string().optional(), // Turnstile verification token
  // Accept null in addition to undefined for both array fields. The AI
  // extractor (src/lib/url-import/ai-extractor.ts) emits
  // `specificDates: null` when no recurring dates are detected, and
  // the inbound-email workflow spreads `...extracted.event` into the
  // body verbatim. Before this change a bare-URL email submission
  // failed with `submit-400: Invalid input: expected array, received
  // null`, silently dropping real submissions (see inbound_emails
  // rows ebf88d81, b2667685, 3ee1848c — all 2026-05-22 → 2026-05-25).
  // Treat null the same as absent at this boundary; the downstream
  // expansion logic already truthy-checks `data.specificDates`.
  eventDays: z.array(eventDaySchema).nullable().optional(), // Per-day schedule
  // Recurring / multi-date support. When `specificDates` is provided the
  // submit pipeline expands it into eventDays rows (one per date) and sets
  // `discontinuousDates=true` on the resulting event row. Mutually
  // compatible with an explicit `eventDays` payload — eventDays wins.
  discontinuousDates: z.boolean().optional(),
  // OPE-479 — per-weekday gate hours parsed from a published hours block by the
  // URL extractor (0 = Sunday). The inbound-email pipeline spreads the extracted
  // event into this body, so without these two fields zod stripped them here.
  // Written to event_days only with a sourceUrl and when not `dayHoursShared`.
  dayHours: z
    .array(
      z.object({
        weekday: z.number().int().min(0).max(6),
        openTime: z.string().nullable(),
        closeTime: z.string().nullable(),
        notes: z.array(z.string()),
      })
    )
    .nullable()
    .optional(),
  dayHoursShared: z.boolean().optional(),
  specificDates: z.array(z.string()).nullable().optional(),
  submittedByUserId: z.string().optional(), // User who submitted (auto-filled for authenticated users)
  source: z.enum(["community", "vendor", "email"]).optional(), // Submission source
  // OPE-1558 — which public form a community submission came through. Only
  // `/list-your-event` sends it today. Recorded as an `events.tags` entry so the
  // self-listing funnel's last step ("published") can be read from the stored
  // row rather than reconstructed. Changes nothing about status or review.
  intakeForm: z.enum(["list-your-event"]).optional(),
  // Cohort 2 (analyst, 2026-06-01) — set by the inbound-email workflow
  // when findDuplicate returns a MEDIUM-confidence match (city_state_date
  // or similar_name_date). Surfaces the candidate inline on the
  // /admin/events PENDING queue with a "merge into this" button.
  // Trusted-internal field; not exposed via the public vendor / community
  // suggest forms.
  possibleDuplicateOf: z.string().nullable().optional(),
  // OPE-1286 — the promoter the inbound newsletter lane attributed the item to.
  // Honoured by the route ONLY for an internal caller, and only when the row
  // exists; a public caller's value is ignored, never trusted.
  promoterId: z.string().nullable().optional(),
  // OPE-477 — the `stagesSkipped` that /api/suggest-event/check-duplicate
  // returned for this candidate, relayed by the caller that ran it. Stored
  // as `events.dedup_stages_skipped`; absent means no check is on record.
  // Only the known stage names survive (encodeDedupStagesSkipped).
  dedupStagesSkipped: z.array(z.string().max(64)).max(10).nullable().optional(),
});
