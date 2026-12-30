import type {
  ExtractedEventData,
  ExtractedEvent,
  FieldConfidence,
  EventConfidence,
  PageMetadata,
} from "./types";
import { withTimeout } from "@/lib/fetch-timeout";
import { EVENT_CATEGORIES } from "@/lib/constants";
import { groundDateInSource } from "./date-grounding";
import { reconcileVendorFee } from "./vendor-fee-parse";
import { WORKERS_AI_MODEL } from "@takemetothefair/constants";
import { repairFlattenedEditions } from "./deterministic/repair-editions";
import { parseHoursBlock } from "./deterministic/hours-block";
import { isTruncatedExcerpt } from "./truncated-excerpt";

// Logging: diagnostic output here uses console.warn so it surfaces in
// `wrangler tail` for an admin running an import while still satisfying the
// no-console lint rule (warn/error allowed). The "[AI Extractor]" prefix
// makes these easy to grep.

/**
 * Coerce a Workers AI `ai.run(...)` result into the raw response text.
 *
 * OPE-189: the model sometimes returns `{ response: <non-string> }` — for
 * OCR'd-poster input it came back as a nested object, and the old inline
 * `(response as {response?: string}).response || ""` yielded that object, so the
 * downstream `responseText.substring(...)` threw `.substring is not a function`
 * and every poster bounced (0 events). This never coerced, so the same crash was
 * latent for any URL input that made the model return a structured `.response`.
 *
 * Always returns a string: a string `.response` passes through; a non-string
 * `.response` (object/array) is JSON-stringified so the JSON-array/object regex
 * in the parsers can still recover events from it, rather than crashing.
 */
function responseToText(response: unknown): string {
  if (typeof response === "string") return response;
  const inner = (response as { response?: unknown } | null | undefined)?.response;
  if (typeof inner === "string") return inner;
  if (inner === null || inner === undefined) return "";
  try {
    return JSON.stringify(inner);
  } catch {
    return String(inner);
  }
}

const SYSTEM_PROMPT = `You are an expert at extracting event information from webpage text. You always respond with valid JSON only, no explanations.`;

const MULTI_EVENT_SYSTEM_PROMPT = `You are an expert at extracting multiple event listings from webpage text. You find ALL events mentioned and return them as a JSON array. You always respond with valid JSON only, no explanations.`;

/**
 * OPE-1316 Ask 2 (John, 2026-10-20) — the AI call's wall-clock limit, per kind
 * of caller. Measured 2026-10-06: the slow pages were slow because the model
 * WROTE too much (every sub-activity as its own all-null event, to the 4,096-
 * token cap), so the prompt now asks for top-level events and omits unknown
 * fields; THEN the limit was raised for callers nobody is waiting on.
 *
 *  - INTERACTIVE (the admin import page): 20 s — a person is watching.
 *  - UNATTENDED (the email workflow, its free-text path, the holdout sampler):
 *    90 s — the measured tail was 100 s before the output cut, and a timed-out
 *    extraction there costs a submission, not a spinner. The MCP workflow steps
 *    that wait on it (`EXTRACT_STEP_TIMEOUT`) were raised to 120 s to match.
 */
export const INTERACTIVE_AI_EXTRACT_TIMEOUT_MS = 20_000;
export const UNATTENDED_AI_EXTRACT_TIMEOUT_MS = 90_000;
/** The `caller` names (mcp-server `ExtractCaller`) that get the longer limit. */
export const UNATTENDED_EXTRACT_CALLERS: ReadonlySet<string> = new Set([
  "email-workflow",
  "email-free-text",
  "holdout-sampler",
]);

/** OPE-1316 Ask 2 — shared by both multi-event prompts. */
const TOP_LEVEL_ONLY_RULE = `TOP-LEVEL EVENTS ONLY: return the fair, festival, show, market or other event itself. Activities, contests, demonstrations, performances, competitions and exhibits that happen WITHIN an event (for example a tractor pull, sheep show, gymkhana or parade at a county fair) are NOT separate events — mention them in that event's description instead. Separate events on one page (a calendar listing several different shows, or several dates of a series) are still separate entries.`;
const OMIT_UNKNOWN_FIELDS_RULE = `OMIT any field the source does not state. Do NOT write it out as null — leave the key out entirely. Keep each object to the fields you actually found.`;

/**
 * OPE-531 — tell the model what day it is.
 *
 * The prompts ask for `"startDate": "YYYY-MM-DD"` and, until now, never said
 * what "now" was. Sources routinely print a bare "September 12th" and leave
 * the year to context the model does not have, so it had to either invent an
 * unanchored year or emit a yearless string that `sanitizeDate` then dropped.
 * Either way the VCS Makers Market submission stored `start_date NULL` from a
 * body that states its date three times.
 *
 * The parser-side fix (`resolveYearlessDate`) makes the yearless string
 * survive; this makes the model's own inference correct rather than arbitrary.
 * They are belt and braces on purpose — we cannot observe which branch a given
 * extraction takes (OPE-501), so both roads had to be paved.
 */
function buildDateContext(nowMs: number = Date.now()): string {
  const today = new Date(nowMs).toISOString().slice(0, 10);
  return `TODAY'S DATE: ${today}
If a date appears with no year (e.g. "September 12", "Labor Day weekend"), resolve it to the NEXT occurrence on or after today's date and emit the full YYYY-MM-DD. Never emit a date in the past. If the source states no date at all, use null — do NOT guess one.`;
}

const buildMultiEventPrompt = (
  content: string,
  contextInfo: string
) => `Extract ALL events from this webpage. The page may contain one event or multiple events. Return a JSON array of events.

WEBPAGE CONTENT (authoritative — prefer this over meta tags below if they disagree):
${content}

PAGE METADATA (may be stale — many sites' SEO meta tags lag the current page body by months or years; treat as a hint, not ground truth):
${contextInfo}

---
Return a JSON array where each event has these fields (omit any field not found — see the rule below):

[
  {
    "name": "event title/name",
    "description": "FACTUAL event description — what the event IS and what attendees can expect (activities, admission, who it's for). Do NOT describe the poster/flyer/graphic itself (never 'a promotional flyer for…', no colors/layout/design language). Max 2000 chars",
    "startDate": "YYYY-MM-DD format",
    "endDate": "YYYY-MM-DD format",
    "startTime": "HH:MM (24-hour) or null - opening time",
    "endTime": "HH:MM (24-hour) or null - closing time",
    "hoursVaryByDay": true/false - whether hours differ on different days,
    "hoursNotes": "any notes about hours or per-day variations (e.g., 'Fri 5-9pm, Sat-Sun 10am-6pm')",
    "scheduleText": "the recurring schedule IN THE SOURCE'S OWN WORDS when the event repeats on a pattern (e.g., 'Sundays June 14 – September 27, plus Thursdays July 2 – August 27'). Copy the wording; do NOT turn it into dates and do NOT add a year the source does not state",
    "specificDates": ["YYYY-MM-DD", ...] or null - if the event runs on scattered/non-consecutive dates (e.g., "first Friday of each month", specific scattered dates), list each date here instead of using startDate/endDate,
    "venueName": "the venue/place name where the event is held (e.g. 'Fryeburg Fairgrounds', 'Pembroke Town Common'). ALWAYS also fill venueCity + venueState from the stated location — never leave the venue/location ONLY in the description",
    "venueAddress": "street address",
    "venueCity": "city",
    "venueState": "2-letter state code (Maine=ME)",
    "isStatewide": true/false - true ONLY if the event has no single venue and happens across a whole state (e.g., "statewide tour", "across Maine", "participating farms throughout the state", "open studios across the state"). If a single venue is named, this must be false.,
    "stateCode": "2-letter state code for the event's state (always populate if determinable, e.g., 'ME' for a Maine event)",
    "ticketUrl": "URL for tickets",
    "ticketPriceMin": number or null,
    "ticketPriceMax": number or null,
    "imageUrl": "image URL",
    "categories": ["category1", "category2"] or null - MUST be from this exact list: ${EVENT_CATEGORIES.filter((c) => c !== "Other").join(", ")}, Other,
    "vendorFeeMin": number or null - minimum booth/vendor fee in dollars,
    "vendorFeeMax": number or null - maximum booth/vendor fee in dollars,
    "vendorFeeNotes": "details about vendor/booth fees (e.g., '$50 for 10x10, $75 for 10x20')",
    "indoorOutdoor": "INDOOR" or "OUTDOOR" or "MIXED" or null,
    "estimatedAttendance": number or null - expected attendance count,
    "applicationUrl": "URL for vendor applications",
    "applicationDeadline": "YYYY-MM-DD or null - the deadline for VENDORS to apply for a booth (NOT the event's own date; leave null unless clearly stated as an application/registration deadline)",
    "applicationInstructions": "how to apply when NO application URL is given (e.g. 'email organizer@example.com with product photos') - max 500 chars, or null",
    "walkInsAllowed": true/false/null - whether walk-in vendors are accepted
  }
]

${buildDateContext()}

IMPORTANT RULES:
0a. ${TOP_LEVEL_ONLY_RULE}
0b. ${OMIT_UNKNOWN_FIELDS_RULE}
1. Find ALL events on the page - there may be 1, 5, 10, or more events
2. Each event listing should be a separate object in the array
3. Convert ALL dates to YYYY-MM-DD format
4. Convert ALL times to HH:MM 24-hour format (10am = 10:00, 6pm = 18:00)
5. If the page lists multiple dates for different events, create separate entries
6. If only ONE event exists, still return it as an array with one element
7. Look for event listings, schedules, calendars, or multiple date entries
8. If hours vary by day (e.g., "Friday 5-9pm, Saturday 10am-6pm"), set hoursVaryByDay=true and put details in hoursNotes
9. If an event runs on scattered/non-consecutive dates (e.g., "June 5, July 3, August 7" or "first Friday of each month"), put them in specificDates instead of startDate/endDate
10. Look for vendor/booth fee information (e.g., "booth space: $50", "vendor fee: $100-$200")
11. Determine if the event is indoor, outdoor, or mixed based on venue description or mentions of tents, buildings, etc.
12. Look for expected attendance figures or past attendance numbers
13. Classify the event into one or more categories from the provided list. Use "Agricultural Fair" for county/state fairs with livestock/produce, "Craft Fair" or "Craft Show" for handmade goods, "Farmers Market" for produce markets, "Flea Market" for secondhand goods, "Home Show" for home improvement, etc.

EXAMPLE - if the page says "Springfield County Fair, June 12-15, 2025, Springfield Fairgrounds, 10am-8pm, $5-$10":
[{"name":"Springfield County Fair","description":"Annual county fair in Springfield","startDate":"2025-06-12","endDate":"2025-06-15","startTime":"10:00","endTime":"20:00","hoursVaryByDay":false,"venueName":"Springfield Fairgrounds","venueCity":"Springfield","ticketPriceMin":5,"ticketPriceMax":10,"categories":["Agricultural Fair"],"indoorOutdoor":"OUTDOOR"}]

JSON array response:`;

/**
 * Two-section variant of buildMultiEventPrompt for email submissions
 * (analyst D1, 2026-05-29 PM). Adds an EMAIL BODY (PRIMARY) section
 * BEFORE the webpage content; the AI is instructed to prefer dates
 * from the body over dates from the linked page. Linked pages are
 * often vendor-application forms whose displayed dates are stale
 * season templates; the body usually has the real upcoming date.
 */
const buildMultiEventPromptWithEmailBody = (
  content: string,
  contextInfo: string,
  emailBody: string
) => `Extract ALL events from this email submission. The sender included BOTH a body message and a linked webpage; you must combine them carefully. Return a JSON array of events.

EMAIL BODY (PRIMARY — when the sender's body and the linked page disagree about a date, prefer this section. The linked page may show a vendor-application form or season template with stale dates):
${emailBody}

LINKED PAGE CONTENT (secondary — supporting context for venue, fees, categories, etc; treat date fields here as suspect if the body specifies different ones):
${content}

LINKED PAGE METADATA (may be stale — many sites' SEO meta tags lag the current page body by months or years; treat as a hint, not ground truth):
${contextInfo}

CRITICAL DATE-PRIORITY RULES:
- When the EMAIL BODY mentions a specific upcoming date (e.g., "Saturday, August 15, 2026"), use it as startDate even if the LINKED PAGE CONTENT lists a different date.
- The exception is when the body's date is clearly a placeholder ("TBD", "date pending", "see website"); then fall back to the linked page.
- When both sources agree on a date, use that date with high confidence.
- When ONLY the linked page mentions a date (no date in body), use the linked page's date but treat it as lower-confidence (it may be a season-start template).

---
Return a JSON array where each event has these fields (omit any field not found — see the rule below):

[
  {
    "name": "event title/name",
    "description": "FACTUAL event description — what the event IS and what attendees can expect (activities, admission, who it's for). Do NOT describe the poster/flyer/graphic itself (never 'a promotional flyer for…', no colors/layout/design language). Max 2000 chars",
    "startDate": "YYYY-MM-DD format",
    "endDate": "YYYY-MM-DD format",
    "startTime": "HH:MM (24-hour) or null - opening time",
    "endTime": "HH:MM (24-hour) or null - closing time",
    "hoursVaryByDay": true/false - whether hours differ on different days,
    "hoursNotes": "any notes about hours or per-day variations",
    "scheduleText": "the recurring schedule IN THE SOURCE'S OWN WORDS when the event repeats on a pattern (e.g., 'Sundays June 14 – September 27, plus Thursdays July 2 – August 27'). Copy the wording; do NOT turn it into dates and do NOT add a year the source does not state",
    "specificDates": ["YYYY-MM-DD", ...] or null,
    "venueName": "the venue/place name where the event is held (e.g. 'Fryeburg Fairgrounds', 'Pembroke Town Common'). ALWAYS also fill venueCity + venueState from the stated location — never leave the venue/location ONLY in the description",
    "venueAddress": "street address",
    "venueCity": "city",
    "venueState": "2-letter state code (Maine=ME)",
    "isStatewide": true/false,
    "stateCode": "2-letter state code",
    "ticketUrl": "URL for tickets",
    "ticketPriceMin": number or null,
    "ticketPriceMax": number or null,
    "imageUrl": "image URL",
    "categories": ["category1", ...] or null - MUST be from this exact list: ${EVENT_CATEGORIES.filter((c) => c !== "Other").join(", ")}, Other,
    "vendorFeeMin": number or null,
    "vendorFeeMax": number or null,
    "vendorFeeNotes": "details about vendor/booth fees",
    "indoorOutdoor": "INDOOR" or "OUTDOOR" or "MIXED" or null,
    "estimatedAttendance": number or null,
    "applicationUrl": "URL for vendor applications",
    "applicationDeadline": "YYYY-MM-DD or null - the deadline for VENDORS to apply for a booth (NOT the event's own date; leave null unless clearly stated as an application/registration deadline)",
    "applicationInstructions": "how to apply when NO application URL is given (e.g. 'email organizer@example.com with product photos') - max 500 chars, or null",
    "walkInsAllowed": true/false/null
  }
]

${buildDateContext()}

IMPORTANT RULES:
0a. ${TOP_LEVEL_ONLY_RULE}
0b. ${OMIT_UNKNOWN_FIELDS_RULE}
1. Find ALL events mentioned in the body AND the linked page - there may be 1, 5, 10, or more.
2. Each event listing is a separate object in the array.
3. Convert ALL dates to YYYY-MM-DD format and ALL times to HH:MM 24-hour format.
4. If the body announces specific upcoming dates AND the linked page has a different recurring pattern, prefer the body's dates.
5. If only ONE event exists, still return it as an array with one element.

JSON array response:`;

const buildUserPrompt = (
  content: string,
  contextInfo: string
) => `Extract event details from this webpage content. Return ONLY a JSON object.

WEBPAGE CONTENT (authoritative — prefer this over meta tags below if they disagree):
${content}

PAGE METADATA (may be stale — many sites' SEO meta tags lag the current page body by months or years; treat as a hint, not ground truth):
${contextInfo}

---
Find and extract these fields. Use null for any field not found:

{
  "name": "event title/name",
  "description": "FACTUAL event description — what the event IS and what attendees can expect (activities, admission, who it's for). Do NOT describe the poster/flyer/graphic itself (never 'a promotional flyer for…', no colors/layout/design language). Max 2000 chars",
  "startDate": "YYYY-MM-DD format (e.g., February 01, 2026 = 2026-02-01)",
  "endDate": "YYYY-MM-DD format",
  "startTime": "HH:MM (24-hour) or null - opening time (e.g., 10am = 10:00, 6pm = 18:00)",
  "endTime": "HH:MM (24-hour) or null - closing time",
  "hoursVaryByDay": true/false - whether hours differ on different days,
  "hoursNotes": "any notes about hours or per-day variations (e.g., 'Fri 5-9pm, Sat-Sun 10am-6pm')",
  "scheduleText": "the recurring schedule IN THE SOURCE'S OWN WORDS when the event repeats on a pattern (e.g., 'Sundays June 14 – September 27, plus Thursdays July 2 – August 27'). Copy the wording; do NOT turn it into dates and do NOT add a year the source does not state",
  "specificDates": ["YYYY-MM-DD", ...] or null - if the event runs on scattered/non-consecutive dates, list each date here instead of using startDate/endDate,
  "venueName": "the venue/place name where the event is held (e.g. 'Fryeburg Fairgrounds', 'Pembroke Town Common'). ALWAYS also fill venueCity + venueState from the stated location — never leave the venue/location ONLY in the description",
  "venueAddress": "street address",
  "venueCity": "city",
  "venueState": "2-letter state code (Maine=ME, Massachusetts=MA, New Hampshire=NH)",
  "isStatewide": true/false - true ONLY if the event has no single venue and happens across a whole state (e.g., "statewide tour", "across Maine", "participating farms throughout the state"). False if a single venue is named.,
  "stateCode": "2-letter state code for the event's state (always populate if determinable)",
  "ticketUrl": "URL for tickets",
  "ticketPriceMin": number or null,
  "ticketPriceMax": number or null,
  "imageUrl": "image URL",
  "categories": ["category1", "category2"] or null - MUST be from this exact list: ${EVENT_CATEGORIES.filter((c) => c !== "Other").join(", ")}, Other,
  "vendorFeeMin": number or null - minimum booth/vendor fee in dollars,
  "vendorFeeMax": number or null - maximum booth/vendor fee in dollars,
  "vendorFeeNotes": "details about vendor/booth fees (e.g., '$50 for 10x10, $75 for 10x20')",
  "indoorOutdoor": "INDOOR" or "OUTDOOR" or "MIXED" or null,
  "estimatedAttendance": number or null - expected attendance count,
  "applicationUrl": "URL for vendor applications",
  "applicationDeadline": "YYYY-MM-DD or null - the deadline for VENDORS to apply for a booth (NOT the event's own date; leave null unless clearly stated as an application/registration deadline)",
  "applicationInstructions": "how to apply when NO application URL is given (e.g. 'email organizer@example.com with product photos') - max 500 chars, or null",
  "walkInsAllowed": true/false/null - whether walk-in vendors are accepted
}

${buildDateContext()}

IMPORTANT PARSING RULES:
1. Page titles often contain: "Event Name | Date Range | Venue" - parse these parts separately
2. Convert ALL dates to YYYY-MM-DD format:
   - "August 2-10, 2025" = startDate: "2025-08-02", endDate: "2025-08-10"
   - "February 01, 2026" = "2026-02-01"
   - "March 15-17, 2025" = startDate: "2025-03-15", endDate: "2025-03-17"
3. Convert ALL times to HH:MM 24-hour format (10am = 10:00, 6pm = 18:00)
4. Look for venue/location names like "Mount Sunapee Resort", "Fairgrounds", "Convention Center"
5. Extract the event NAME only (not dates or venue) for the "name" field
6. If hours vary by day (e.g., "Friday 5-9pm, Saturday 10am-6pm"), set hoursVaryByDay=true and put details in hoursNotes
7. If the event runs on scattered/non-consecutive dates (e.g., "June 5, July 3, August 7"), put them in specificDates instead of startDate/endDate
8. Look for vendor/booth fee information (e.g., "booth space: $50", "vendor fee: $100-$200")
9. Determine if the event is indoor, outdoor, or mixed based on venue description
10. Look for expected attendance figures or past attendance numbers
11. Classify the event into one or more categories from the provided list. Use "Agricultural Fair" for county/state fairs with livestock/produce, "Craft Fair" or "Craft Show" for handmade goods, "Farmers Market" for produce markets, "Flea Market" for secondhand goods, "Home Show" for home improvement, etc.

EXAMPLE - if the page says "Blue Hill Fair, Sept 4-7, 2025, Blue Hill Fairgrounds, Blue Hill ME, gates open 8am, closes 10pm":
{"name":"Blue Hill Fair","description":"Annual fair in Blue Hill, Maine","startDate":"2025-09-04","endDate":"2025-09-07","startTime":"08:00","endTime":"22:00","hoursVaryByDay":false,"hoursNotes":null,"venueName":"Blue Hill Fairgrounds","venueAddress":null,"venueCity":"Blue Hill","venueState":"ME","ticketUrl":null,"ticketPriceMin":null,"ticketPriceMax":null,"imageUrl":null,"categories":["Agricultural Fair"],"vendorFeeMin":null,"vendorFeeMax":null,"vendorFeeNotes":null,"indoorOutdoor":"OUTDOOR","estimatedAttendance":null,"applicationUrl":null,"walkInsAllowed":null}

JSON response:`;

/**
 * Extract event data from content using Cloudflare Workers AI
 */
export async function extractEventData(
  ai: Ai,
  content: string,
  metadata: PageMetadata
): Promise<{ extracted: ExtractedEventData; confidence: FieldConfidence }> {
  // Build context with metadata if available
  let contextInfo = "";
  if (metadata.title) {
    contextInfo += `Page title: ${metadata.title}\n`;
    // Hint about pipe-separated titles
    if (metadata.title.includes("|")) {
      contextInfo += `(Note: Title appears to have parts separated by "|" - parse each part)\n`;
    }
  }

  // Include meta description (often contains dates/times)
  if (metadata.description) {
    // A CMS excerpt is still WORTH sending — this page's carried the event
    // dates ("On November 7th & 8th") that appear nowhere in structured data.
    // What it must not do is arrive labelled like an authoritative summary,
    // which is how a sentence severed mid-clause got copied into the stored
    // description verbatim. Label it, and say what to do with it.
    contextInfo += isTruncatedExcerpt(metadata.description)
      ? `Page description (TRUNCATED EXCERPT — use for facts such as dates, but do NOT copy as the description; write from the page text below): ${metadata.description}\n`
      : `Page description: ${metadata.description}\n`;
  }

  // If we have JSON-LD structured data, include it for better extraction
  if (metadata.jsonLd) {
    contextInfo += `Structured data (JSON-LD):\n${JSON.stringify(metadata.jsonLd, null, 2)}\n\n`;
  }

  // Truncate content if too long (keep first 20KB to match multi-event)
  const truncatedContent =
    content.length > 20000 ? content.substring(0, 20000) + "\n[Content truncated...]" : content;

  const userPrompt = buildUserPrompt(truncatedContent, contextInfo);

  // Call Workers AI using messages format for better instruction following.
  console.warn("[AI Extractor] Calling Workers AI, content length:", truncatedContent.length);

  // Model id is centralized in @takemetothefair/constants (WORKERS_AI_MODEL)
  // so a deprecation is one edit, not three (K28). The `Parameters<...>[0]`
  // cast bypasses @cloudflare/workers-types' typed AiModels registry without
  // `any` — runtime accepts any model string Workers AI supports, including
  // ones not present in the generated registry.
  const response = await withTimeout(
    ai.run(WORKERS_AI_MODEL as Parameters<typeof ai.run>[0], {
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
      max_tokens: 1024,
      temperature: 0.1, // Low temperature for consistent structured output
    }),
    15000,
    "Workers AI single extraction"
  );

  // Log raw response for debugging
  const responseText = responseToText(response);
  console.warn("[AI Extractor] Raw AI response:", responseText.substring(0, 1500));

  // Parse the response
  const extracted = parseAiResponse(response as AiTextGenerationOutput, metadata);
  const confidence = calculateConfidence(extracted, metadata);

  console.warn("[AI Extractor] Parsed extraction:", JSON.stringify(extracted, null, 2));

  return { extracted, confidence };
}

/**
 * Extract MULTIPLE events from content using Cloudflare Workers AI
 * This is the preferred method for URL import as pages may contain multiple events
 *
 * D1 (analyst, 2026-05-29 PM): when `emailBody` is non-empty, the prompt is
 * built with TWO labeled sections — email body marked PRIMARY for dates,
 * fetched URL content secondary. The linked page may be a vendor-
 * application form whose displayed date is a stale season template
 * ("Every other Saturday beginning 4/11/2026") and the body usually
 * carries the real upcoming date. Past-date guard at
 * suggest-event/submit/route.ts:185 remains as a safety net.
 */
export async function extractMultipleEvents(
  ai: Ai,
  content: string,
  metadata: PageMetadata,
  emailBody?: string,
  // OPE-1316 Ask 2 — see INTERACTIVE/UNATTENDED_AI_EXTRACT_TIMEOUT_MS.
  timeoutMs: number = INTERACTIVE_AI_EXTRACT_TIMEOUT_MS
): Promise<{ events: ExtractedEvent[]; confidence: EventConfidence }> {
  // Build context with metadata if available
  let contextInfo = "";
  if (metadata.title) {
    contextInfo += `Page title: ${metadata.title}\n`;
    // Hint about pipe-separated titles
    if (metadata.title.includes("|")) {
      contextInfo += `(Note: Title appears to have parts separated by "|" - parse each part)\n`;
    }
  }

  // Include meta description (often contains dates/times)
  if (metadata.description) {
    // A CMS excerpt is still WORTH sending — this page's carried the event
    // dates ("On November 7th & 8th") that appear nowhere in structured data.
    // What it must not do is arrive labelled like an authoritative summary,
    // which is how a sentence severed mid-clause got copied into the stored
    // description verbatim. Label it, and say what to do with it.
    contextInfo += isTruncatedExcerpt(metadata.description)
      ? `Page description (TRUNCATED EXCERPT — use for facts such as dates, but do NOT copy as the description; write from the page text below): ${metadata.description}\n`
      : `Page description: ${metadata.description}\n`;
  }

  // If we have JSON-LD structured data, include it for better extraction
  if (metadata.jsonLd) {
    contextInfo += `Structured data (JSON-LD):\n${JSON.stringify(metadata.jsonLd, null, 2)}\n\n`;
  }

  // Truncate content if too long (keep first 20KB for multi-event to capture more listings)
  const truncatedContent =
    content.length > 20000 ? content.substring(0, 20000) + "\n[Content truncated...]" : content;

  const userPrompt =
    emailBody && emailBody.trim().length > 0
      ? buildMultiEventPromptWithEmailBody(truncatedContent, contextInfo, emailBody)
      : buildMultiEventPrompt(truncatedContent, contextInfo);

  // Call Workers AI using messages format.
  console.warn("[AI Extractor Multi] Calling Workers AI, content length:", truncatedContent.length);

  const response = await withTimeout(
    // See note on first ai.run call above re: centralized model id + cast.
    ai.run(WORKERS_AI_MODEL as Parameters<typeof ai.run>[0], {
      messages: [
        { role: "system", content: MULTI_EVENT_SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
      max_tokens: 4096, // More tokens for multiple events
      temperature: 0.1,
    }),
    timeoutMs,
    "Workers AI multi-event extraction"
  );

  // Log raw response for debugging
  const responseText = responseToText(response);
  console.warn("[AI Extractor Multi] Raw AI response:", responseText.substring(0, 2000));

  // Parse the response as array
  const events = parseMultiEventResponse(
    response as AiTextGenerationOutput,
    metadata,
    truncatedContent
  );
  const confidence = calculateMultiEventConfidence(events, metadata);

  console.warn("[AI Extractor Multi] Parsed", events.length, "events");

  return { events, confidence };
}

/**
 * Parse AI response expecting an array of events
 */
/**
 * Parse the model's response, then restore any published edition it flattened.
 *
 * The two steps are separate on purpose. Parsing is about reading what the
 * model said; the repair is about comparing that against what the page said,
 * and the page wins on dates. Keeping the repair here — rather than inside the
 * per-candidate `sanitizeEventData` — is what makes it possible at all: the
 * decision needs ALL the candidates at once, because the question is "how many
 * distinct years do these cover between them", which no single candidate can
 * answer.
 */
function parseMultiEventResponse(
  response: AiTextGenerationOutput,
  metadata: PageMetadata,
  sourceText = ""
): ExtractedEvent[] {
  const parsed = parseMultiEventResponseRaw(response, metadata, sourceText);

  // OPE-479 — a published hours block is machine-readable, and the model was
  // dropping it entirely. Parsed from the SOURCE, not from the model's output,
  // for the same reason the edition table is: the page is the authority, and
  // the model has already demonstrated it does not carry this content through.
  //
  // Attached to every candidate so a reviewer sees it. Whether it may be
  // WRITTEN is decided below (single candidate only); see `dayHours` in types.ts.
  const dayHours = parseHoursBlock(sourceText);
  const withHours = dayHours.length > 0 ? parsed.map((e) => ({ ...e, dayHours })) : parsed;

  if (dayHours.length > 0) {
    console.warn(
      `[AI Extractor Multi] OPE-479 — parsed a published hours block: ` +
        `${dayHours.length} day(s) with gate hours; written to event_days only for a ` +
        `single-candidate extraction with a source URL.`
    );
  }

  const { events: repaired, repairedYears } = repairFlattenedEditions(
    withHours,
    sourceText,
    (year) => `repaired-${year}-${Math.random().toString(36).slice(2, 8)}`
  );

  if (repairedYears.length > 0) {
    // Loud on purpose. These rows are sourced from the page's own date table,
    // but they were assembled by us rather than emitted by the extractor, and
    // a reviewer looking at an unexpected 2029 row deserves to find out why
    // from the logs rather than by guessing.
    console.warn(
      `[AI Extractor Multi] OPE-432 — extraction flattened the edition table; ` +
        `restored ${repairedYears.length} edition(s) from the source: ${repairedYears.join(", ")}`
    );
  }

  // OPE-479 edition rule (option a). The parsed block is not tied to any one
  // edition, so when the page yields more than one candidate the hours stay
  // reviewable on each of them but are marked SHARED, and the write paths
  // refuse to store them. Only a single-candidate extraction may write its
  // hours to `event_days`: "do not carry an edition's hours forward to an
  // edition the organizer has not published" (the 08-20 ruling).
  const events =
    dayHours.length > 0 && repaired.length > 1
      ? repaired.map((e) => (e.dayHours ? { ...e, dayHoursShared: true } : e))
      : repaired;

  return events;
}

function parseMultiEventResponseRaw(
  response: AiTextGenerationOutput,
  metadata: PageMetadata,
  // OPE-432 — the fetched page text, so an extracted date can be checked
  // against the source it supposedly came from. Optional: callers that have no
  // source (tests, metadata-only fallbacks) simply skip the check.
  sourceText = ""
): ExtractedEvent[] {
  const responseText = responseToText(response);

  if (!responseText) {
    // Fallback to single event from metadata
    return createFallbackEvent(metadata);
  }

  try {
    // Try to find JSON array in the response
    const arrayMatch = responseText.match(/\[[\s\S]*\]/);
    if (arrayMatch) {
      const parsed = JSON.parse(arrayMatch[0]);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((item, index) => sanitizeEventData(item, index, metadata, sourceText));
      }
    }

    // Try to find single JSON object (AI returned one event not in array)
    const objectMatch = responseText.match(/\{[\s\S]*\}/);
    if (objectMatch) {
      const parsed = JSON.parse(objectMatch[0]);
      // Check if it's a single event object (has name field)
      if (parsed.name || parsed.title) {
        return [sanitizeEventData(parsed, 0, metadata, sourceText)];
      }
      // Check if it's an object with an events array
      if (parsed.events && Array.isArray(parsed.events)) {
        return parsed.events.map((item: unknown, index: number) =>
          sanitizeEventData(item as Record<string, unknown>, index, metadata, sourceText)
        );
      }
    }
  } catch (error) {
    console.error("[AI Extractor Multi] JSON parse error:", error);
  }

  // Fallback: create single event from metadata if available
  return createFallbackEvent(metadata);
}

/**
 * Sanitize a single event from AI response
 */
export function sanitizeEventData(
  item: Record<string, unknown>,
  index: number,
  metadata: PageMetadata,
  sourceText = ""
): ExtractedEvent {
  // Get the raw start/end dates (may contain time)
  const rawStartDate = item.startDate || item.start_date || item.date;
  const rawEndDate = item.endDate || item.end_date;

  // Try to extract times from datetime strings if not explicitly provided
  let startTime = sanitizeTime(item.startTime || item.start_time);
  let endTime = sanitizeTime(item.endTime || item.end_time);

  // Fall back to extracting time from ISO datetime if not found
  if (!startTime && rawStartDate) {
    startTime = extractTimeFromDatetime(rawStartDate);
  }
  if (!endTime && rawEndDate) {
    endTime = extractTimeFromDatetime(rawEndDate);
  }

  // Parse specificDates array
  const rawSpecificDates = item.specificDates || item.specific_dates;
  let specificDates: string[] | null = null;
  if (Array.isArray(rawSpecificDates) && rawSpecificDates.length > 0) {
    specificDates = rawSpecificDates
      .map((d: unknown) => sanitizeDate(d))
      .filter((d): d is string => d !== null);
    if (specificDates.length === 0) specificDates = null;
  }

  // OPE-432 — refuse a date the source does not support.
  //
  // This page (marthasvineyardagriculturalsociety.org/the-fair) publishes an
  // explicit 2026-2029 table and the extractor produced a row dated 2024-08-15.
  // "2024" appears nowhere on it. A fabricated date is well-formed, passes
  // every schema check, and looks exactly like a real one — the source text is
  // the only place it can be caught.
  //
  // Only a PAST year absent from the source is dropped. A future year that is
  // absent is a plausible implicit-year inference (plenty of pages print
  // "August 15-18" with no year), and rejecting those would lose real
  // submissions. The asymmetry is deliberate: a wrong future date is visible on
  // the listing and an operator can fix it, whereas a fabricated past date is
  // silently filtered out of every forward-looking view and nobody ever sees it.
  const sanitizedStart = sanitizeDate(rawStartDate);
  const sanitizedEnd = sanitizeDate(rawEndDate);
  const startGrounding = groundDateInSource(sanitizedStart, sourceText, new Date().getFullYear());
  if (startGrounding.verdict === "fabricated") {
    console.warn(
      `[AI Extractor] dropping ungrounded start date ${sanitizedStart}: ${startGrounding.reason}`
    );
  }
  const groundedStart = startGrounding.verdict === "fabricated" ? null : sanitizedStart;
  // The end date rides with the start: keeping an end without its start would
  // leave a half-dated row that reads as a data-entry slip rather than a
  // rejected extraction.
  const groundedEnd = startGrounding.verdict === "fabricated" ? null : sanitizedEnd;

  const event: ExtractedEvent = {
    _extractId: `event-${index}-${Date.now()}`,
    _selected: true, // Default to selected
    name: sanitizeString(item.name || item.title),
    description: sanitizeDescription(item.description, 2000),
    startDate: groundedStart,
    endDate: groundedEnd,
    startTime,
    endTime,
    hoursVaryByDay: item.hoursVaryByDay === true || item.hours_vary_by_day === true,
    hoursNotes: sanitizeString(item.hoursNotes || item.hours_notes, 500),
    scheduleText: sanitizeString(item.scheduleText || item.schedule_text, 500),
    specificDates,
    venueName: sanitizeString(item.venueName || item.venue_name || item.venue || item.location),
    venueAddress: sanitizeString(item.venueAddress || item.venue_address || item.address),
    venueCity: sanitizeString(item.venueCity || item.venue_city || item.city),
    venueState: sanitizeState(item.venueState || item.venue_state || item.state),
    isStatewide: item.isStatewide === true || item.is_statewide === true,
    stateCode:
      sanitizeState(item.stateCode || item.state_code) ||
      sanitizeState(item.venueState || item.venue_state || item.state),
    // Only accept a genuine ticket/registration URL. The pre-2026-05-22 fallback
    // chain (… || item.url || item.link) silently copied the source page URL —
    // or a vendor-application form URL — into ticket_url, breaking trust in the
    // field. Mirrors the JSON-LD branch (jsonld-to-event.ts:66), which uses
    // offers.url only and leaves the field NULL when not present.
    ticketUrl: sanitizeUrl(item.ticketUrl || item.ticket_url),
    ticketPriceMin: sanitizePrice(
      item.ticketPriceMin || item.ticket_price_min || item.price_min || item.price
    ),
    ticketPriceMax: sanitizePrice(item.ticketPriceMax || item.ticket_price_max || item.price_max),
    imageUrl: sanitizeUrl(item.imageUrl || item.image_url || item.image),
    categories: sanitizeCategories(item.categories),
    // ⚠️ OPE-817 — `??`, not `||`. A genuine 0 is a FREE booth, which
    // organizers do advertise; `||` fell through to a snake_case alias the
    // model never emits, so free became null. OPE-526 established this and
    // these three lines still had the old operator.
    //
    // The values here are the MODEL's answer. `reconcileVendorFee` below
    // overrides them when the copy states an explicit per-unit price, because
    // the model got the arithmetic wrong non-deterministically: it read the
    // two-table bundle "2/$45" as a $45 per-table maximum on one row and
    // correctly as $25 on its sibling, from the same email.
    ...reconcileVendorFee({
      vendorFeeMin: sanitizePrice(item.vendorFeeMin ?? item.vendor_fee_min),
      vendorFeeMax: sanitizePrice(item.vendorFeeMax ?? item.vendor_fee_max),
      vendorFeeNotes: sanitizeString(item.vendorFeeNotes ?? item.vendor_fee_notes, 500),
    }),
    indoorOutdoor: sanitizeIndoorOutdoor(item.indoorOutdoor || item.indoor_outdoor),
    estimatedAttendance: sanitizePositiveInt(item.estimatedAttendance || item.estimated_attendance),
    applicationUrl: sanitizeUrl(item.applicationUrl || item.application_url),
    applicationDeadline: sanitizeDate(item.applicationDeadline || item.application_deadline),
    applicationInstructions: sanitizeString(
      item.applicationInstructions || item.application_instructions,
      500
    ),
    walkInsAllowed:
      item.walkInsAllowed === true || item.walk_ins_allowed === true
        ? true
        : item.walkInsAllowed === false || item.walk_ins_allowed === false
          ? false
          : null,
  };

  // Apply metadata fallbacks for first event
  if (index === 0) {
    if (!event.name && metadata.title) {
      event.name = metadata.title;
    }
    if (!event.imageUrl && metadata.ogImage) {
      event.imageUrl = metadata.ogImage;
    }
  }

  // Use og:image as fallback for all events if they have no image
  if (!event.imageUrl && metadata.ogImage) {
    event.imageUrl = metadata.ogImage;
  }

  return event;
}

/**
 * Create fallback event from metadata when AI extraction fails
 */
function createFallbackEvent(metadata: PageMetadata): ExtractedEvent[] {
  if (!metadata.title && !metadata.jsonLd) {
    return [];
  }

  const event: ExtractedEvent = {
    _extractId: `fallback-${Date.now()}`,
    _selected: true,
    name: metadata.title || null,
    description: null,
    startDate: null,
    endDate: null,
    startTime: null,
    endTime: null,
    hoursVaryByDay: false,
    hoursNotes: null,
    specificDates: null,
    venueName: null,
    venueAddress: null,
    venueCity: null,
    venueState: null,
    isStatewide: false,
    stateCode: null,
    ticketUrl: null,
    ticketPriceMin: null,
    ticketPriceMax: null,
    imageUrl: metadata.ogImage || null,
    categories: null,
    vendorFeeMin: null,
    vendorFeeMax: null,
    vendorFeeNotes: null,
    indoorOutdoor: null,
    estimatedAttendance: null,
    applicationUrl: null,
    applicationDeadline: null,
    applicationInstructions: null,
    walkInsAllowed: null,
  };

  // Extract from JSON-LD if available
  if (metadata.jsonLd) {
    const ld = metadata.jsonLd;
    if (ld.name) event.name = String(ld.name);
    if (ld.description) event.description = sanitizeString(String(ld.description), 2000);
    if (ld.startDate) {
      event.startDate = sanitizeDate(String(ld.startDate));
      // Try to extract time from JSON-LD datetime
      event.startTime = extractTimeFromDatetime(ld.startDate);
    }
    if (ld.endDate) {
      event.endDate = sanitizeDate(String(ld.endDate));
      event.endTime = extractTimeFromDatetime(ld.endDate);
    }

    const location = ld.location as Record<string, unknown> | undefined;
    if (location?.name) event.venueName = String(location.name);
  }

  return event.name ? [event] : [];
}

/**
 * OPE-838 — the ONE confidence ladder, shared by the single- and multi-event
 * paths so they cannot drift apart again.
 *
 *   value is null                  → "low"   (the extractor found nothing)
 *   JSON-LD names THIS field       → "high"  (a machine-readable assertion)
 *   otherwise                      → "medium"
 *
 * ⚠️ The middle rung is the fix. `calculateMultiEventConfidence` used to test
 * `!!metadata.jsonLd` — a PAGE-level boolean — and stamp its answer onto every
 * field of every event. That is one fact wearing the name of a different fact,
 * and it failed in both directions:
 *
 *   * No JSON-LD on the page → EVERY non-null field became "medium" → 0.6.
 *     That is the constant `0.6` OPE-838 measured on all three citations of the
 *     Maine Cheese Festival row, and the reason OPE-457 scope 3 could be
 *     "closed" while the observable never changed: the constant was never in
 *     the citation writer, it was here.
 *   * JSON-LD present → EVERY non-null field became "high" → 0.9, including
 *     fields the JSON-LD says nothing about. The over-claiming direction is the
 *     more dangerous one, because OPE-433 grades trust by this number.
 *
 * `calculateConfidence` (the single-event path) always had the per-field test
 * and was correct. This is that function's ladder, extracted rather than
 * re-implemented — a second copy is what produced the divergence.
 *
 * Two branches from the old single-event ladder are deliberately NOT carried
 * over: `key === "name" && metadata.title` and `key === "imageUrl" &&
 * metadata.ogImage` both returned "medium", which is what the final `else`
 * already returns. They read as signal and decided nothing.
 */
export function fieldConfidenceLadder(
  data: Record<string, unknown>,
  metadata: PageMetadata
): FieldConfidence {
  const confidence: FieldConfidence = {};
  for (const [key, value] of Object.entries(data)) {
    if (key.startsWith("_")) continue; // internal bookkeeping, not a field
    if (value === null || value === undefined) {
      confidence[key] = "low";
    } else if (metadata.jsonLd?.[key] !== undefined && metadata.jsonLd?.[key] !== null) {
      confidence[key] = "high";
    } else {
      confidence[key] = "medium";
    }
  }
  return confidence;
}

/**
 * Calculate confidence for multiple events
 */
function calculateMultiEventConfidence(
  events: ExtractedEvent[],
  metadata: PageMetadata
): EventConfidence {
  const confidence: EventConfidence = {};
  for (const event of events) {
    confidence[event._extractId] = fieldConfidenceLadder(
      event as unknown as Record<string, unknown>,
      metadata
    );
  }
  return confidence;
}

/**
 * Parse AI response and extract JSON
 */
function parseAiResponse(
  response: AiTextGenerationOutput,
  metadata: PageMetadata
): ExtractedEventData {
  const defaultData: ExtractedEventData = {
    name: null,
    description: null,
    startDate: null,
    endDate: null,
    startTime: null,
    endTime: null,
    hoursVaryByDay: false,
    hoursNotes: null,
    specificDates: null,
    venueName: null,
    venueAddress: null,
    venueCity: null,
    venueState: null,
    isStatewide: false,
    stateCode: null,
    ticketUrl: null,
    ticketPriceMin: null,
    ticketPriceMax: null,
    imageUrl: null,
    categories: null,
    vendorFeeMin: null,
    vendorFeeMax: null,
    vendorFeeNotes: null,
    indoorOutdoor: null,
    estimatedAttendance: null,
    applicationUrl: null,
    applicationDeadline: null,
    applicationInstructions: null,
    walkInsAllowed: null,
  };

  // Get the response text
  const responseText = responseToText(response);

  if (!responseText) {
    return fallbackFromMetadata(defaultData, metadata);
  }

  try {
    // Try to find JSON in the response
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return fallbackFromMetadata(defaultData, metadata);
    }

    const parsed = JSON.parse(jsonMatch[0]);

    // Try to extract times from datetime strings if not explicitly provided
    let startTime = sanitizeTime(parsed.startTime);
    let endTime = sanitizeTime(parsed.endTime);

    // Fall back to extracting time from ISO datetime if not found
    if (!startTime && parsed.startDate) {
      startTime = extractTimeFromDatetime(parsed.startDate);
    }
    if (!endTime && parsed.endDate) {
      endTime = extractTimeFromDatetime(parsed.endDate);
    }

    // Parse specificDates array
    let specificDates: string[] | null = null;
    const rawSpecificDates = parsed.specificDates || parsed.specific_dates;
    if (Array.isArray(rawSpecificDates) && rawSpecificDates.length > 0) {
      specificDates = rawSpecificDates
        .map((d: unknown) => sanitizeDate(d))
        .filter((d): d is string => d !== null);
      if (specificDates.length === 0) specificDates = null;
    }

    // Validate and sanitize each field
    const extracted: ExtractedEventData = {
      name: sanitizeString(parsed.name),
      description: sanitizeDescription(parsed.description, 2000),
      startDate: sanitizeDate(parsed.startDate),
      endDate: sanitizeDate(parsed.endDate),
      startTime,
      endTime,
      hoursVaryByDay: parsed.hoursVaryByDay === true,
      hoursNotes: sanitizeString(parsed.hoursNotes, 500),
      scheduleText: sanitizeString(parsed.scheduleText, 500),
      specificDates,
      venueName: sanitizeString(parsed.venueName),
      venueAddress: sanitizeString(parsed.venueAddress),
      venueCity: sanitizeString(parsed.venueCity),
      venueState: sanitizeState(parsed.venueState),
      isStatewide: parsed.isStatewide === true,
      stateCode: sanitizeState(parsed.stateCode) || sanitizeState(parsed.venueState),
      ticketUrl: sanitizeUrl(parsed.ticketUrl),
      ticketPriceMin: sanitizePrice(parsed.ticketPriceMin),
      ticketPriceMax: sanitizePrice(parsed.ticketPriceMax),
      imageUrl: sanitizeUrl(parsed.imageUrl),
      categories: sanitizeCategories(parsed.categories),
      vendorFeeMin: sanitizePrice(parsed.vendorFeeMin),
      vendorFeeMax: sanitizePrice(parsed.vendorFeeMax),
      vendorFeeNotes: sanitizeString(parsed.vendorFeeNotes, 500),
      indoorOutdoor: sanitizeIndoorOutdoor(parsed.indoorOutdoor),
      estimatedAttendance: sanitizePositiveInt(parsed.estimatedAttendance),
      applicationUrl: sanitizeUrl(parsed.applicationUrl),
      applicationDeadline: sanitizeDate(parsed.applicationDeadline),
      applicationInstructions: sanitizeString(parsed.applicationInstructions, 500),
      walkInsAllowed:
        parsed.walkInsAllowed === true ? true : parsed.walkInsAllowed === false ? false : null,
    };

    // Apply metadata fallbacks
    return fallbackFromMetadata(extracted, metadata);
  } catch {
    // JSON parsing failed, try to extract from metadata
    return fallbackFromMetadata(defaultData, metadata);
  }
}

/**
 * Apply metadata as fallback for missing fields
 */
function fallbackFromMetadata(
  data: ExtractedEventData,
  metadata: PageMetadata
): ExtractedEventData {
  // Use page title as event name if not extracted
  if (!data.name && metadata.title) {
    data.name = metadata.title;
  }

  // Use og:image as event image if not extracted
  if (!data.imageUrl && metadata.ogImage) {
    data.imageUrl = metadata.ogImage;
  }

  // Extract from JSON-LD if available
  if (metadata.jsonLd) {
    const ld = metadata.jsonLd;

    if (!data.name && ld.name) {
      data.name = String(ld.name);
    }

    if (!data.description && ld.description) {
      data.description = sanitizeString(String(ld.description), 2000);
    }

    if (!data.startDate && ld.startDate) {
      data.startDate = sanitizeDate(String(ld.startDate));
    }

    if (!data.endDate && ld.endDate) {
      data.endDate = sanitizeDate(String(ld.endDate));
    }

    // Extract times from JSON-LD datetime if not already set
    if (!data.startTime && ld.startDate) {
      data.startTime = extractTimeFromDatetime(ld.startDate);
    }
    if (!data.endTime && ld.endDate) {
      data.endTime = extractTimeFromDatetime(ld.endDate);
    }

    // Location from JSON-LD
    const location = ld.location as Record<string, unknown> | undefined;
    if (location) {
      if (!data.venueName && location.name) {
        data.venueName = String(location.name);
      }

      const address = location.address as Record<string, unknown> | string | undefined;
      if (address) {
        if (typeof address === "string") {
          if (!data.venueAddress) data.venueAddress = address;
        } else {
          if (!data.venueAddress && address.streetAddress) {
            data.venueAddress = String(address.streetAddress);
          }
          if (!data.venueCity && address.addressLocality) {
            data.venueCity = String(address.addressLocality);
          }
          if (!data.venueState && address.addressRegion) {
            data.venueState = sanitizeState(String(address.addressRegion));
          }
        }
      }
    }
  }

  // Keep stateCode in sync with venueState when the AI didn't populate it.
  if (!data.stateCode && data.venueState) {
    data.stateCode = data.venueState;
  }

  if (metadata.jsonLd) {
    const ld = metadata.jsonLd;

    // Image from JSON-LD
    if (!data.imageUrl && ld.image) {
      const image = ld.image;
      if (typeof image === "string") {
        data.imageUrl = sanitizeUrl(image);
      } else if (Array.isArray(image) && image[0]) {
        data.imageUrl = sanitizeUrl(
          typeof image[0] === "string"
            ? image[0]
            : ((image[0] as Record<string, unknown>).url as string)
        );
      } else if ((image as Record<string, unknown>).url) {
        data.imageUrl = sanitizeUrl(String((image as Record<string, unknown>).url));
      }
    }

    // Ticket URL from JSON-LD offers
    if (!data.ticketUrl && ld.offers) {
      const offers = ld.offers as Record<string, unknown> | Record<string, unknown>[];
      const offer = Array.isArray(offers) ? offers[0] : offers;
      if (offer?.url) {
        data.ticketUrl = sanitizeUrl(String(offer.url));
      }

      // Price from offers
      if (data.ticketPriceMin === null && offer?.price) {
        const price = sanitizePrice(offer.price);
        if (price !== null) {
          data.ticketPriceMin = price;
          data.ticketPriceMax = price;
        }
      }
      if (data.ticketPriceMin === null && offer?.lowPrice) {
        data.ticketPriceMin = sanitizePrice(offer.lowPrice);
      }
      if (data.ticketPriceMax === null && offer?.highPrice) {
        data.ticketPriceMax = sanitizePrice(offer.highPrice);
      }
    }
  }

  return data;
}

/**
 * Calculate confidence levels for extracted fields.
 *
 * OPE-838 — delegates to `fieldConfidenceLadder`, which IS this function's
 * former body. Kept as a named entry point because the single-event call site
 * reads better for it; the logic must not be duplicated here again.
 */
function calculateConfidence(data: ExtractedEventData, metadata: PageMetadata): FieldConfidence {
  return fieldConfidenceLadder(data as unknown as Record<string, unknown>, metadata);
}

/**
 * Sanitize helpers
 */
/**
 * `sanitizeString` for the description field, with one extra rule: a value
 * that looks like a CMS excerpt is dropped rather than stored.
 *
 * Called on the raw model output, so it also catches the case that motivated
 * it — the model copying a truncated `Page description:` out of the prompt
 * verbatim instead of writing from the body prose it was also given.
 * See ./truncated-excerpt.ts for why a dropped field beats a severed one.
 */
function sanitizeDescription(value: unknown, maxLength: number): string | null {
  // BEFORE sanitizeString — it appends its own "..." at maxLength, which
  // this would then read as a truncation marker on every long description.
  if (isTruncatedExcerpt(value)) return null;
  return sanitizeString(value, maxLength);
}

function sanitizeString(value: unknown, maxLength?: number): string | null {
  if (value === null || value === undefined) return null;
  let str = String(value).trim();
  if (str === "" || str.toLowerCase() === "null") return null;
  if (maxLength && str.length > maxLength) {
    str = str.substring(0, maxLength - 3) + "...";
  }
  return str;
}

const MONTH_NAMES: Record<string, string> = {
  january: "01",
  jan: "01",
  february: "02",
  feb: "02",
  march: "03",
  mar: "03",
  april: "04",
  apr: "04",
  may: "05",
  june: "06",
  jun: "06",
  july: "07",
  jul: "07",
  august: "08",
  aug: "08",
  september: "09",
  sep: "09",
  sept: "09",
  october: "10",
  oct: "10",
  november: "11",
  nov: "11",
  december: "12",
  dec: "12",
};

/**
 * OPE-531 — resolve a month-day date that carries no year.
 *
 * The VCS Makers Market submission (inbound `a0e400a9`) says "Saturday,
 * September 12th, 10 AM-3 PM" and prints no year anywhere in the body. It
 * landed with `start_date NULL`, because every branch of `sanitizeDate` above
 * this one requires an explicit 4-digit year, and the native-`Date` fallback
 * does not rescue it either: `new Date("September 12th")` is Invalid Date, and
 * `new Date("September 12")` yields **2001**-09-12, which the `year >= 2020`
 * guard then rejects. So a yearless date did not merely fail to parse — it
 * failed silently, and the row was acked to the submitter as a clean success.
 *
 * Yearless dates are not an edge case in this corpus. Posters, Facebook event
 * bodies and "SAVE THE DATE" notices routinely print "September 12" and leave
 * the year to context, which is precisely the case `date-grounding.ts` already
 * anticipates: it grades an absent-but-future year as `inferred` and KEEPS it.
 * That verdict was unreachable from here, because nothing upstream ever
 * produced a date for it to judge.
 *
 * ── Why the NEXT occurrence, not the current year ─────────────────────────
 *
 * Resolving "January 10" to the current year on 2026-12-20 produces a date
 * three hundred days in the past. `groundDateInSource` would then grade it
 * `fabricated` (absent AND past) and drop it — the same NULL we started with,
 * reached by a longer road. Worse, if it survived it would be the failure mode
 * that module calls the worst of the three: a past date is filtered out of
 * every forward-looking view, so nobody ever sees it to correct it.
 *
 * Next-occurrence keeps the result in the future, where grounding's `inferred`
 * verdict applies and where a wrong guess is visible on the listing for an
 * operator to fix. That asymmetry is deliberate and is the same one
 * `date-grounding.ts` documents.
 *
 * `nowMs` is injected rather than read from the clock so the behaviour is
 * testable and so a run near a year boundary is reproducible — the same
 * convention `groundDateInSource` uses for `nowYear`.
 */
export function resolveYearlessDate(value: string, nowMs: number = Date.now()): string | null {
  const str = value.trim();

  // An optional leading weekday ("Saturday," / "Sat") is common in prose and
  // carries no information we need — the calendar decides the weekday.
  // Full names are listed FIRST: JS alternation is ordered, so a leading
  // `tue` would otherwise win against "Tuesday" and strand "sday" in the
  // string, which then matches nothing.
  const withoutWeekday = str.replace(
    /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues|tue|weds|wed|thurs|thur|thu|fri|sat|sun)\.?\s*,?\s*/i,
    ""
  );

  // "September 12" / "September 12th" / "Sept 12"
  let monthKey: string | undefined;
  let dayStr: string | undefined;
  const monthDay = withoutWeekday.match(/^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?$/i);
  if (monthDay) {
    monthKey = monthDay[1].toLowerCase();
    dayStr = monthDay[2];
  } else {
    // "12 September" / "12th September"
    const dayMonth = withoutWeekday.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)$/i);
    if (dayMonth) {
      monthKey = dayMonth[2].toLowerCase();
      dayStr = dayMonth[1];
    }
  }
  if (monthKey === undefined || dayStr === undefined) return null;

  const month = MONTH_NAMES[monthKey];
  if (!month) return null;
  const day = parseInt(dayStr, 10);
  if (day < 1 || day > 31) return null;

  const now = new Date(nowMs);
  const nowYear = now.getUTCFullYear();
  const monthNum = parseInt(month, 10);

  // Try this year, then the next two. The extra years are not padding: they
  // cover 29 February, which exists only in a leap year, so "February 29"
  // submitted in 2026 resolves to 2028 rather than being silently dropped.
  for (let i = 0; i < 4; i++) {
    const year = nowYear + i;
    // Round-trip through UTC to reject a day the month does not have —
    // `Date.UTC(2026, 1, 30)` rolls forward into March rather than failing.
    const candidate = new Date(Date.UTC(year, monthNum - 1, day));
    if (candidate.getUTCMonth() !== monthNum - 1 || candidate.getUTCDate() !== day) continue;
    // Compare against today's calendar date, not the instant: an event
    // happening later TODAY must resolve to today, not to next year.
    const todayUtc = Date.UTC(nowYear, now.getUTCMonth(), now.getUTCDate());
    if (candidate.getTime() < todayUtc) continue;
    return `${year}-${month}-${String(day).padStart(2, "0")}`;
  }
  return null;
}

/**
 * OPE-587 — does this string state a DAY, or only a month/season/year?
 *
 * The native-`Date` fallback below does not fail on an underspecified date; it
 * invents one. `new Date("Fall 2026")` is 1 January, `new Date("March 2026")`
 * is 1 March, `new Date("2026")` is 1 January. That fabricated day then lands
 * on a live `start_date` and flows into the date gates and the sitemap — a
 * concrete claim nobody made, which is the OPE-465 fabrication direction in
 * miniature.
 *
 * ## Why a rule rather than a list of bad strings
 *
 * The obvious fix is to match "Fall 2026", "March 2026", "2026" and abstain.
 * That is a denylist, and the next unlisted shape ("Spring '27", "2026-06",
 * "late summer 2026") fabricates again in exactly the same way — silently,
 * because fabrication produces a valid-looking date rather than an error.
 *
 * So the invariant is inverted: the fallback may only accept input that states
 * a day. Strip the 4-digit year, and if no 1-2 digit number survives, no day
 * was given. "Thu, Sep 25, 2026" keeps its 25 and parses; "March 2026" is left
 * with "March" and abstains.
 *
 * Every fully-specified format is matched by an earlier branch, so this guards
 * only the fallback — it cannot reject a date the function already understood.
 */
export function statesNoDayOfMonth(str: string): boolean {
  // `YYYY-MM` is the one shape that survives the year-strip with a number that
  // is NOT a day: "2026-06" -> "-06". Handled explicitly, because `new Date`
  // reads it as the 1st and it is a realistic thing for an extractor to emit.
  if (/^\d{4}-\d{1,2}$/.test(str.trim())) return true;
  const withoutYear = str.replace(/\b\d{4}\b/g, " ");
  return !/\d{1,2}/.test(withoutYear);
}

export function sanitizeDate(value: unknown, nowMs: number = Date.now()): string | null {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  if (str === "" || str.toLowerCase() === "null" || str.toLowerCase() === "tbd") return null;

  // Try to parse and format the date
  try {
    // If it's already in ISO format, validate and return
    if (/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?/.test(str)) {
      const date = new Date(str);
      if (!isNaN(date.getTime())) {
        // Return in YYYY-MM-DDTHH:MM:SS format if time present, otherwise YYYY-MM-DD
        if (str.includes("T")) {
          return date.toISOString().substring(0, 19);
        }
        return str.substring(0, 10);
      }
    }

    // Handle MM/DD/YYYY or M/D/YYYY format
    const slashMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (slashMatch) {
      const month = slashMatch[1].padStart(2, "0");
      const day = slashMatch[2].padStart(2, "0");
      let year = slashMatch[3];
      if (year.length === 2) {
        year = parseInt(year) > 50 ? `19${year}` : `20${year}`;
      }
      return `${year}-${month}-${day}`;
    }

    // Handle "Month Day, Year" format (e.g., "January 15, 2025")

    const monthDayYear = str.match(/^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})$/i);
    if (monthDayYear) {
      const monthNum = MONTH_NAMES[monthDayYear[1].toLowerCase()];
      if (monthNum) {
        const day = monthDayYear[2].padStart(2, "0");
        return `${monthDayYear[3]}-${monthNum}-${day}`;
      }
    }

    // Handle "Day Month Year" format (e.g., "15 January 2025")
    const dayMonthYear = str.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+),?\s*(\d{4})$/i);
    if (dayMonthYear) {
      const monthNum = MONTH_NAMES[dayMonthYear[2].toLowerCase()];
      if (monthNum) {
        const day = dayMonthYear[1].padStart(2, "0");
        return `${dayMonthYear[3]}-${monthNum}-${day}`;
      }
    }

    // OPE-531 — a month-day with no year, resolved to its next occurrence.
    //
    // Must sit BEFORE the native-Date fallback below, which does not merely
    // fail on these: `new Date("September 12")` returns 2001-09-12, and the
    // `year >= 2020` guard then discards it. The result was a silent null on
    // input a human reads without hesitation.
    const yearless = resolveYearlessDate(str, nowMs);
    if (yearless) return yearless;

    // OPE-587 — abstain rather than fabricate a day nobody stated.
    //
    // Placed immediately before the fallback and nowhere else: every branch
    // above has already matched a fully-specified date, so this can only ever
    // reject input the fallback would have guessed at.
    if (statesNoDayOfMonth(str)) return null;

    // Try native Date parsing as fallback
    const date = new Date(str);
    if (!isNaN(date.getTime())) {
      // Check if the year is reasonable (between 2020 and 2100)
      const year = date.getFullYear();
      if (year >= 2020 && year <= 2100) {
        return date.toISOString().substring(0, 10);
      }
    }
  } catch {
    // Parsing failed
  }

  return null;
}

function sanitizeState(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const str = String(value).trim().toUpperCase();
  if (str === "" || str.toLowerCase() === "null") return null;

  // If already 2-letter code, return it
  if (/^[A-Z]{2}$/.test(str)) {
    return str;
  }

  // Common state name to abbreviation mapping
  const stateMap: Record<string, string> = {
    ALABAMA: "AL",
    ALASKA: "AK",
    ARIZONA: "AZ",
    ARKANSAS: "AR",
    CALIFORNIA: "CA",
    COLORADO: "CO",
    CONNECTICUT: "CT",
    DELAWARE: "DE",
    FLORIDA: "FL",
    GEORGIA: "GA",
    HAWAII: "HI",
    IDAHO: "ID",
    ILLINOIS: "IL",
    INDIANA: "IN",
    IOWA: "IA",
    KANSAS: "KS",
    KENTUCKY: "KY",
    LOUISIANA: "LA",
    MAINE: "ME",
    MARYLAND: "MD",
    MASSACHUSETTS: "MA",
    MICHIGAN: "MI",
    MINNESOTA: "MN",
    MISSISSIPPI: "MS",
    MISSOURI: "MO",
    MONTANA: "MT",
    NEBRASKA: "NE",
    NEVADA: "NV",
    "NEW HAMPSHIRE": "NH",
    "NEW JERSEY": "NJ",
    "NEW MEXICO": "NM",
    "NEW YORK": "NY",
    "NORTH CAROLINA": "NC",
    "NORTH DAKOTA": "ND",
    OHIO: "OH",
    OKLAHOMA: "OK",
    OREGON: "OR",
    PENNSYLVANIA: "PA",
    "RHODE ISLAND": "RI",
    "SOUTH CAROLINA": "SC",
    "SOUTH DAKOTA": "SD",
    TENNESSEE: "TN",
    TEXAS: "TX",
    UTAH: "UT",
    VERMONT: "VT",
    VIRGINIA: "VA",
    WASHINGTON: "WA",
    "WEST VIRGINIA": "WV",
    WISCONSIN: "WI",
    WYOMING: "WY",
  };

  return stateMap[str] || str.substring(0, 2);
}

function sanitizeUrl(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  if (str === "" || str.toLowerCase() === "null") return null;

  try {
    const url = new URL(str);
    return url.href;
  } catch {
    // Not a valid absolute URL
    return null;
  }
}

function sanitizePrice(value: unknown): number | null {
  if (value === null || value === undefined) return null;

  if (typeof value === "number") {
    return value >= 0 ? value : null;
  }

  const str = String(value).trim();
  if (str === "" || str.toLowerCase() === "null") return null;

  // Extract numeric value (handles "$10", "10.00", "$10.99 USD", etc.)
  const match = str.match(/[\d.]+/);
  if (match) {
    const num = parseFloat(match[0]);
    return !isNaN(num) && num >= 0 ? num : null;
  }

  return null;
}

/**
 * Sanitize time value to HH:MM 24-hour format
 */
function sanitizeTime(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  if (str === "" || str.toLowerCase() === "null" || str.toLowerCase() === "tbd") return null;

  // Already in HH:MM format
  if (/^\d{1,2}:\d{2}$/.test(str)) {
    const [hours, minutes] = str.split(":").map(Number);
    if (hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59) {
      return `${hours.toString().padStart(2, "0")}:${minutes.toString().padStart(2, "0")}`;
    }
  }

  // Handle 12-hour format like "10am", "6pm", "10:30am", "6:30 PM"
  const ampmMatch = str.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|AM|PM)$/i);
  if (ampmMatch) {
    let hours = parseInt(ampmMatch[1], 10);
    const minutes = ampmMatch[2] ? parseInt(ampmMatch[2], 10) : 0;
    const isPM = ampmMatch[3].toLowerCase() === "pm";

    if (hours >= 1 && hours <= 12 && minutes >= 0 && minutes <= 59) {
      if (isPM && hours !== 12) hours += 12;
      if (!isPM && hours === 12) hours = 0;
      return `${hours.toString().padStart(2, "0")}:${minutes.toString().padStart(2, "0")}`;
    }
  }

  // Try to extract time from ISO datetime string (2026-02-01T10:00:00)
  const isoMatch = str.match(/T(\d{2}):(\d{2})/);
  if (isoMatch) {
    const hours = parseInt(isoMatch[1], 10);
    const minutes = parseInt(isoMatch[2], 10);
    if (hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59) {
      return `${hours.toString().padStart(2, "0")}:${minutes.toString().padStart(2, "0")}`;
    }
  }

  return null;
}

function sanitizeIndoorOutdoor(value: unknown): "INDOOR" | "OUTDOOR" | "MIXED" | null {
  if (value === null || value === undefined) return null;
  const str = String(value).trim().toUpperCase();
  if (str === "INDOOR" || str === "OUTDOOR" || str === "MIXED") return str;
  if (str.includes("INDOOR") && str.includes("OUTDOOR")) return "MIXED";
  if (str.includes("INDOOR") || str.includes("INSIDE")) return "INDOOR";
  if (str.includes("OUTDOOR") || str.includes("OUTSIDE")) return "OUTDOOR";
  return null;
}

function sanitizePositiveInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = typeof value === "number" ? value : parseInt(String(value), 10);
  if (isNaN(num) || num <= 0) return null;
  return Math.round(num);
}

/**
 * Validate and filter categories against EVENT_CATEGORIES.
 * Uses case-insensitive matching to handle AI variations.
 */
function sanitizeCategories(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;

  const validSet = new Map<string, string>(EVENT_CATEGORIES.map((c) => [c.toLowerCase(), c]));

  const result: string[] = [];
  for (const v of value) {
    if (typeof v !== "string") continue;
    const match = validSet.get(v.toLowerCase().trim());
    if (match) result.push(match);
  }

  return result.length > 0 ? result : null;
}

/**
 * Extract time from an ISO datetime string if present
 */
function extractTimeFromDatetime(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();

  // Check for ISO datetime format with time component
  const isoMatch = str.match(/^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})/);
  if (isoMatch) {
    const hours = parseInt(isoMatch[1], 10);
    const minutes = parseInt(isoMatch[2], 10);
    // Only return if it's not midnight (which is often a default placeholder)
    if (
      (hours !== 0 || minutes !== 0) &&
      hours >= 0 &&
      hours <= 23 &&
      minutes >= 0 &&
      minutes <= 59
    ) {
      return `${hours.toString().padStart(2, "0")}:${minutes.toString().padStart(2, "0")}`;
    }
  }

  return null;
}
