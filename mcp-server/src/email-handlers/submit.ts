/**
 * `submit@` legs — orchestrated by InboundEmailWorkflow as three
 * separate `step.do` calls so each external API failure is checkpointed
 * independently.
 *
 * Why split: the previous single `step.do("dispatch")` re-ran fetch +
 * AI extract on every retry of the submit step. With Workers AI at the
 * 20s end of the latency distribution, repeating that work on a transient
 * submit-endpoint blip costs real money. After this split:
 *
 *   submit/fetch-url   → fetched content (cached on retry)
 *   submit/ai-extract  → extracted event JSON (cached on retry)
 *   submit/submit-event → POST /api/suggest-event/submit
 *
 * Failure semantics (the workflow's run() catches and maps to reply kinds):
 *   - 4xx fetch / extract / submit          → NonRetryableError prefixed
 *                                             "fetch-", "extract-", "submit-"
 *   - 5xx / network on fetch / submit       → plain Error, step retries
 *   - AI extract failure (any cause)        → NonRetryableError — audit
 *                                             showed Workers AI load
 *                                             timeouts don't recover on
 *                                             tight retries; one shot only
 *
 * The missing-URL case is handled in the workflow BEFORE calling
 * submitFetch (no throw, just early return with replyKind: "no-url").
 */

import { CANDIDATE_REFUSED_ACTION } from "./candidate-refusal-read.js";
import { NonRetryableError } from "cloudflare:workflows";
import { eq } from "drizzle-orm";
import type { HandlerEnv } from "./types.js";
import { adminActions, inboundEmailEvents, inboundEmails } from "../schema.js";
import { getDb } from "../db.js";
import { logError } from "../logger.js";
import {
  decideEventGrounding,
  type EventGroundingDecision,
  internalKeyToSend,
} from "@takemetothefair/utils";
import { emitExtractionFault } from "../faults/extraction-emitter.js";
import { stageEnrichOnMatch } from "./enrich-proposal.js";
import { mainAppFetchUrl } from "../main-app-fetch.js";

const SOURCE_FETCH = "mcp:email-handler:extract:fetch";
const SOURCE_EXTRACT = "mcp:email-handler:extract:ai";
const SOURCE_DEDUP = "mcp:email-handler:check-duplicate";
const SOURCE_SUBMIT = "mcp:email-handler:submit";

/** Cap the fetched content stored as step output. CF Workflows allows
 *  1 MiB per step output but smaller is better — and the AI prompt
 *  already caps below this. 100 KB is well under both. */
export const MAX_FETCH_CONTENT_LEN = 100_000;

/** OPE-837 — ceiling on discovered anchors carried through a workflow step. */
const MAX_LINKS = 300;

/**
 * Step output shape. The workflow's `Serializable<T>` constraint trips
 * on `unknown` and recursive JsonValue types (TS2589: type instantiation
 * excessively deep), so JSON-LD is forwarded as a serialized string and
 * parsed back in submitExtract. Round-trip is cheap; the alternative was
 * keeping the field out of the step boundary entirely, but the AI prompt
 * benefits from it for higher-accuracy extraction.
 */
export interface SubmitFetchResult {
  url: string;
  content: string;
  title: string | null;
  description: string | null;
  ogImage: string | null;
  /** JSON-stringified `jsonLd`, or null if the page had none. */
  jsonLdSerialized: string | null;
  /** OPE-837 — same-site anchors (plus known ticket-vendor hosts) found on the
   *  fetched page, with their visible text. Empty when the main app is on a
   *  deploy predating OPE-837, which degrades the crawl to today's behaviour
   *  rather than failing it. The submit@ crawl classifies these to decide
   *  which secondary pages carry price / roster / application fields. */
  links: Array<{ url: string; text: string }>;
  /** Which fetch path the main app used. `'standard'` for the cheap path,
   *  `'browser-rendering'` for the Cloudflare Browser Rendering escalation
   *  on 401/403/429/timeout. Forwarded to workflow's mark-done step which
   *  persists it to inbound_emails.fetch_method (drizzle/0078). */
  fetchMethod: "standard" | "browser-rendering";
  /** OPE-424 — `"http"` when the page could only be read over plain HTTP
   *  (the origin has no working TLS). Lower-confidence: the workflow flags
   *  the email for review. Absent on an older main-app deploy. */
  transport?: "https" | "http";
  /** OPE-1250 — set when `url` is the page a cross-host redirect landed on
   *  (a share.google / shortener link). The link the sender actually sent is
   *  kept here as secondary provenance; `url` is what dedup and citations use. */
  requestedUrl?: string;
}

/**
 * OPE-1250 — adopt a redirect's final URL only when it changed HOST. A share or
 * short link (share.google → wgme.com) is opaque and unique per share, so
 * storing it as `source_url` defeats URL dedup and provenance. A same-host
 * redirect (http→https, a trailing slash, www.) is left alone: existing
 * `source_url` dedup keys were stored in that form and must keep matching.
 */
export function adoptFinalUrl(requested: string, finalUrl: string | null | undefined): string {
  if (!finalUrl || finalUrl === requested) return requested;
  try {
    const host = (u: string) => new URL(u).hostname.toLowerCase().replace(/^www\./, "");
    const f = new URL(finalUrl);
    if (f.protocol !== "https:" && f.protocol !== "http:") return requested;
    return host(requested) === host(finalUrl) ? requested : finalUrl;
  } catch {
    return requested;
  }
}

export interface SubmitExtractResult {
  /** URL the event came from. Empty string in the B2 free-text path
   *  where there's no source URL — the workflow's submit-event leg
   *  omits sourceUrl from the API call in that case. */
  url: string;
  event: ExtractedEvent;
  /** Per-field confidence from the extract endpoint, keyed by field
   *  name ("name", "startDate", "venueName", ...). Used by the workflow
   *  to pick HIGH/MEDIUM/LOW reply tier (B3). Sparsely populated —
   *  fields the extractor didn't return are simply absent. */
  fieldConfidence?: Record<string, "high" | "medium" | "low">;
  /** Which extraction strategy produced the event:
   *  - 'json-ld'    — page's schema.org Event JSON-LD was complete enough
   *                   to skip the AI call entirely (PR-B path).
   *  - 'ai'         — fetch-then-AI-extract on a URL (default path).
   *  - 'free-text'  — no URL; body text fed directly to AI (PR-E B2 path).
   *  - 'thin'       — AI returned zero events; deterministic salvage
   *                   (calendar-link / month-day-range / OG title) produced
   *                   a partial event. mark-done sets inbound_emails.
   *                   flagged_for_review=1 on this path so the operator
   *                   review queue picks it up. K7 Tier 1, 2026-05-31.
   *  Forwarded to the workflow's mark-done step which persists it to
   *  inbound_emails.extraction_method (drizzle/0083). */
  extractionMethod: "json-ld" | "ai" | "free-text" | "thin";
  /** Total events the extractor detected on the page. Equal to
   *  `events.length`; kept as a numeric mirror for the reply-template
   *  signature where the field was first introduced (analyst D1 Phase 1,
   *  2026-05-29). */
  totalEventsDetected: number;
  /** Names of additional events the extractor detected (max 5).
   *  Phase-1 visibility field kept for the single-event reply path that
   *  no longer fires when fan-out runs. Unused on the multi-event reply
   *  (which lists outcomes per event via the ok-multi template). */
  additionalEventNames: string[];
  /** All events the extractor detected, in source-order. C1 Phase 2
   *  (analyst C1, 2026-05-30) — the workflow's fan-out branch reads from
   *  this array and runs one dedup+submit cycle per entry, producing
   *  N PENDING events for a multi-event landing page. `event` (= events[0])
   *  is preserved for the single-event reply path and any older readers. */
  events: ExtractedEvent[];
}

/**
 * Strip the most common sender-signature blocks before feeding body text
 * to AI extraction. Signature lines confuse the extractor — it'll happily
 * pull "Bob Smith\nbob@example.com" into the event description if the
 * body is short. Two cuts:
 *
 *   1. Standard RFC 3676 signature delimiter: "-- " on its own line
 *      (trailing space optional per Gmail/Apple Mail practice).
 *   2. iOS/Android/Outlook default signatures. Cut from match onward.
 *
 * Conservative on purpose — a false cut on legitimate event text is worse
 * than leaving a few signature lines in. The 3000-char body cap upstream
 * limits the damage either way.
 *
 * Exported for unit tests.
 */
export function stripSignature(bodyText: string): string {
  let out = bodyText;
  // Cut 1: standard signature delimiter (must be on its own line).
  const sigDelim = out.search(/(^|\n)-- ?(\r?\n|$)/);
  if (sigDelim >= 0) {
    out = out.slice(0, sigDelim);
  }
  // Cut 2: mobile-mailer signatures.
  const mobileSig = out.search(
    /(^|\n)(Sent from my |Get Outlook for |Get the Outlook app|Sent via )/i
  );
  if (mobileSig >= 0) {
    out = out.slice(0, mobileSig);
  }
  return out.trim();
}

/**
 * OPE-174 #2 — strip the Gmail/Apple "forwarded message" preamble so the AI
 * extractor sees the real event content, not the forwarding metadata. Forwarded
 * event submissions (the common case — John forwards an organizer's email) begin
 * with a `---------- Forwarded message ----------` delimiter followed by a
 * From/Date/Subject/To header block. Left in, that block wastes the extraction
 * budget and derails date/name extraction (e.g. the AI reads `Date: Fri, Jul 10`
 * as the event date, or the `Subject:` line as the event name). The Riverfest
 * evidence (inbound_emails f5552b76) failed extraction with the header block in
 * place despite carrying clean event prose below it.
 *
 * Conservative: only strips when a forwarded delimiter is IMMEDIATELY followed by
 * a recognizable header block; otherwise returns the input unchanged. Takes the
 * LAST delimiter (innermost forward) so nested forwards resolve to the original
 * message. Never returns empty — falls back to the original if stripping would
 * consume everything. Exported for unit tests.
 */
export function stripForwardedPreamble(bodyText: string): string {
  const lines = bodyText.split(/\r?\n/);
  const DELIM = /^\s*(?:-{2,}\s*Forwarded message\s*-{2,}|Begin forwarded message:)\s*$/i;
  const HEADER = /^\s*(From|To|Cc|Bcc|Date|Sent|Subject|Reply-To|Message-ID)\s*:/i;

  let delimIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (DELIM.test(lines[i])) delimIdx = i;
  }
  if (delimIdx === -1) return bodyText;

  let i = delimIdx + 1;
  while (i < lines.length && lines[i].trim() === "") i++; // skip blanks after delimiter
  if (i >= lines.length || !HEADER.test(lines[i])) return bodyText; // no header block — don't strip
  while (i < lines.length && lines[i].trim() !== "") i++; // consume the header block (until blank)

  const rest = lines.slice(i).join("\n").trim();
  return rest.length > 0 ? rest : bodyText;
}

export interface SubmitEventResult {
  /** ID of the newly-created event. Workflow writes this to
   *  inbound_emails.resulting_event_id at mark-done. */
  id: string;
  slug: string;
  eventName: string;
  /**
   * OPE-325 — what the submit route actually did. `occurrence_exists` means NO
   * event was created: the edition already exists under its series, `id` is
   * that existing event, and the route sends no slug (the poster lane logged
   * "staged as PENDING event undefined" for exactly this, 2026-08-24).
   */
  routed: "created" | "occurrence" | "occurrence_exists";
}

export interface SubmitCheckDuplicateResult {
  isDuplicate: boolean;
  /**
   * OPE-804 — TRUE when no dedup stage could evaluate, so `isDuplicate: false`
   * carries no information.
   *
   * `source_url` NULL blinds stage 1; a missing `startDate` returns early and
   * blinds stages 2–5 together. A candidate with neither is compared to
   * nothing and still comes back "not a duplicate" — which is how the
   * CraftFest Cotuit duplicate (`4c1dd636`, 2026-07-17) was created against a
   * byte-identical APPROVED row committed 74 days earlier.
   *
   * ⚠️ Defaults to FALSE on every failure path below (network error, non-2xx,
   * unparseable body) DELIBERATELY. Those are dedup-endpoint failures, which
   * this function has always failed open on; turning them into "blind" would
   * flag every transient blip for review and bury the real cases.
   */
  dedupWasBlind?: boolean;
  /**
   * OPE-477 — the endpoint's `stagesSkipped`, on both shapes. Relayed to the
   * submit route so the created event stores it (`dedup_stages_skipped`).
   * Absent on the failure paths, which record "no check on record".
   */
  stagesSkipped?: string[];
  /** Match type when isDuplicate is true: "exact_url" or "similar_name_date".
   *  Empty when isDuplicate is false. Used by the workflow to pick the right
   *  reply phrasing. */
  matchType?: string;
  /** Existing event's id — workflow persists this as
   *  inbound_emails.resulting_event_id so /admin/inbound-emails can show
   *  "matched against" link without needing a name+date JOIN. */
  existingEventId?: string;
  /** Existing event's display name. Empty when isDuplicate is false. */
  existingEventName?: string;
  /** Existing event's slug — used to build the public URL in the reply. */
  existingEventSlug?: string;
  /** Existing event's status (PENDING | APPROVED | REJECTED | ...).
   *  The "already-exists" reply branches on this: only suggest the public
   *  URL when the matched event is publicly visible (APPROVED). PENDING
   *  matches just say "your submission is already in review" without
   *  linking — the public URL 404s until approval. */
  existingEventStatus?: string;
  /** Existing event's source URL. Passed to the B5 dedup-enrichment
   *  branch (Phase 1 log-only) so the workflow can classify whether the
   *  incoming source is a higher tier than what's already on file.
   *  See src/lib/source-tier.ts for the tier rules. */
  existingEventSourceUrl?: string | null;
  /**
   * OPE-450 — set when a human already ruled this candidate a duplicate.
   *
   * Informational at the call sites: the disposition is already carried by
   * `matchType === "prior_adjudication"`, which `classifyDedupTier` calls HIGH.
   * This exists so the workflow's step output records WHY a submission was
   * settled rather than created, which is otherwise unrecoverable from a
   * reply kind alone.
   */
  priorAdjudication?: {
    rejectedEventId: string;
    rejectedEventName: string;
    basis: string;
  };
}

interface ExtractedEvent {
  name: string;
  description?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  venueName?: string | null;
  venueAddress?: string | null;
  venueCity?: string | null;
  venueState?: string | null;
  ticketUrl?: string | null;
  imageUrl?: string | null;
  categories?: string[] | null;
  // Recurring / multi-date support. `specificDates` flows from the main-app
  // extract endpoint (either AI-enumerated or cadence-expander-backstop) and
  // the submit endpoint expands it into eventDays rows on its side. Set
  // `discontinuousDates=true` to mark the resulting event row.
  specificDates?: string[] | null;
  discontinuousDates?: boolean;
  // OPE-1893 — the stated recurring schedule in the source's own words
  // ("Sundays June 14 – September 27"); stored as events.schedule_text.
  scheduleText?: string | null;
  // OPE-198 — vendor-application fields. These flow from the main-app extract
  // endpoint and are forwarded verbatim via the `...extracted.event` spread in
  // submitEvent, so the submit endpoint (schema.ts) persists them. Typed here so
  // the two OPE-198 additions (applicationDeadline / applicationInstructions)
  // survive the spread with the rest.
  vendorFeeMin?: number | null;
  vendorFeeMax?: number | null;
  vendorFeeNotes?: string | null;
  indoorOutdoor?: "INDOOR" | "OUTDOOR" | "MIXED" | null;
  estimatedAttendance?: number | null;
  applicationUrl?: string | null;
  applicationDeadline?: string | null;
  applicationInstructions?: string | null;
  walkInsAllowed?: boolean | null;
}

/**
 * Step A: fetch URL via main-app /api/admin/import-url/fetch.
 *
 * Errors:
 *   - 4xx response → NonRetryableError "fetch-${status}"
 *   - upstream {success:false}  → NonRetryableError with upstream message
 *   - 5xx response or network   → plain Error, workflow retries
 */
/**
 * OPE-1370 (SSRF8) — the per-sender key for the main app's metered
 * `import-url-fetch` bucket. Every inbound-email fetch arrives from this
 * Worker's egress, so with no caller stamp they all counted under ONE IP key:
 * a stream of rotating senders could spend the shared 60/hour budget and
 * starve legitimate submissions. The address is hashed (never sent raw — the
 * key only needs to be stable per sender) and lowercased so case variants of
 * one mailbox share a bucket.
 */
export async function senderMeterKey(fromAddress: string): Promise<string> {
  const data = new TextEncoder().encode(fromAddress.trim().toLowerCase());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface SubmitFetchOptions {
  /** The original sender; metered per sender when present (SSRF8). */
  sender?: string | null;
}

export async function submitFetch(
  env: HandlerEnv,
  url: string,
  opts: SubmitFetchOptions = {}
): Promise<SubmitFetchResult> {
  const headers: Record<string, string> = {
    "x-internal-key": internalKeyToSend(env, env.INTERNAL_API_KEY),
  };
  if (opts.sender) {
    headers["X-MMATF-Entrypoint"] = "workflow";
    headers["X-MMATF-Sender"] = await senderMeterKey(opts.sender);
  }
  let res: Response;
  try {
    res = await mainAppFetchUrl(
      env,
      `${env.MAIN_APP_URL}/api/admin/import-url/fetch?url=${encodeURIComponent(url)}`,
      { headers }
    );
  } catch (err) {
    // Network error — retryable
    throw new Error(`fetch-network: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    const msg = `fetch-${res.status}`;
    if (res.status >= 400 && res.status < 500) {
      throw new NonRetryableError(msg);
    }
    throw new Error(msg);
  }
  const body = (await res.json().catch(() => null)) as
    | {
        success: true;
        content: string;
        links?: Array<{ url: string; text: string }>;
        title?: string | null;
        description?: string | null;
        ogImage?: string | null;
        jsonLd?: unknown;
        fetchMethod?: "standard" | "browser-rendering";
        transport?: "https" | "http";
        /** OPE-1250 — post-redirect URL, when it differs from the requested one. */
        finalUrl?: string;
      }
    | { success: false; error: string; fetchMethod?: "failed" | "pdf_unsupported" }
    | null;
  if (!body || !body.success) {
    const upstream = body && "error" in body ? body.error : "no-body";
    // PDF gets a distinct error prefix so the workflow's mark-done step
    // can persist fetch_method='pdf_unsupported' for analytics (drizzle/
    // 0078). The userMessage is already PDF-specific and flows through
    // to the reply via the existing fetch-upstream error path.
    // Analyst C2 (2026-05-29 backlog), Phase 1 visibility.
    if (body && body.fetchMethod === "pdf_unsupported") {
      throw new NonRetryableError(`fetch-pdf: ${upstream}`);
    }
    throw new NonRetryableError(`fetch-upstream: ${upstream}`);
  }
  const adopted = adoptFinalUrl(url, body.finalUrl);
  return {
    url: adopted,
    ...(adopted !== url ? { requestedUrl: url } : {}),
    content: body.content.slice(0, MAX_FETCH_CONTENT_LEN),
    // Capped so a link-farm footer cannot push a Workflow step output toward
    // the 1 MiB ceiling. The crawl cap is 15 pages; 300 candidates is far more
    // than that selection ever needs.
    links: (body.links ?? []).slice(0, MAX_LINKS),
    title: body.title ?? null,
    description: body.description ?? null,
    ogImage: body.ogImage ?? null,
    jsonLdSerialized:
      body.jsonLd === undefined || body.jsonLd === null ? null : JSON.stringify(body.jsonLd),
    // Default to 'standard' for the (rare) case where the main app is on an
    // older deploy that doesn't return the field. Better to under-count
    // browser-rendering than fail the workflow.
    fetchMethod: body.fetchMethod ?? "standard",
    ...(body.transport ? { transport: body.transport } : {}),
  };
}

/**
 * Step B: AI extract via main-app /api/admin/import-url/extract.
 *
 * Errors:
 *   - any failure mode → NonRetryableError. Audit doc finding: Workers
 *     AI load-timeouts don't recover on tight retries (same colo, same
 *     overloaded model). One shot, surface the upstream error to the
 *     workflow's catch.
 *
 * emailBody (analyst D1, 2026-05-29 PM): when an email submission carries
 * BOTH a URL and a body that mentions specific dates, the body's dates
 * are usually more authoritative than the linked page's (the linked page
 * is often a vendor-application form with a season-start template date).
 * Passed through to the AI extractor's two-section prompt which marks
 * the email body as PRIMARY and the fetched URL content as secondary.
 * Empty string when there's no usable email body (free-text path uses
 * submitFreeTextExtract instead, not this function).
 */
/**
 * OPE-1316 — who asked for this extraction. Recorded on the route's timing row
 * (success AND failure), so a latency distribution can be split by caller: the
 * unattended callers are the ones a longer limit would be for.
 */
export type ExtractCaller =
  "email-workflow" | "email-free-text" | "holdout-sampler" | "photo-intake";

export async function submitExtract(
  env: HandlerEnv,
  fetched: SubmitFetchResult,
  emailBody: string = "",
  caller: ExtractCaller = "email-workflow"
): Promise<SubmitExtractResult> {
  let res: Response;
  try {
    res = await mainAppFetchUrl(env, `${env.MAIN_APP_URL}/api/admin/import-url/extract`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-key": internalKeyToSend(env, env.INTERNAL_API_KEY),
      },
      body: JSON.stringify({
        content: fetched.content,
        url: fetched.url,
        metadata: {
          title: fetched.title,
          description: fetched.description,
          ogImage: fetched.ogImage,
          jsonLd: fetched.jsonLdSerialized ? JSON.parse(fetched.jsonLdSerialized) : null,
        },
        // Optional: forwarded only when non-empty so older /extract
        // route deploys (pre-D1) ignore the field gracefully.
        ...(emailBody.trim().length > 0 ? { emailBody: emailBody.slice(0, 8000) } : {}),
        caller,
      }),
    });
  } catch (err) {
    throw new NonRetryableError(
      `extract-network: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!res.ok) {
    // OPE-537 — carry the endpoint's own message, do not discard it.
    //
    // This threw `extract-400` and dropped the body. The endpoint had said
    // "Content is required", which names the failing field exactly — and
    // losing it turned a one-line diagnosis into three D1 queries against
    // telemetry columns. `submitFetch` above already captures upstream error
    // text this way; these two call sites did not, in the same file.
    //
    // Read defensively: a non-JSON body must not turn a 400 into a network
    // error, so the status stays the leading token either way.
    const upstream = await res
      .clone()
      .json()
      .then((b) => (b && typeof b === "object" && "error" in b ? String(b.error) : null))
      .catch(() => null);
    throw new NonRetryableError(`extract-${res.status}${upstream ? `: ${upstream}` : ""}`);
  }
  const body = (await res.json().catch(() => null)) as
    | {
        success: true;
        events: (ExtractedEvent & { _extractId?: string })[];
        count: number;
        confidence?: Record<string, Record<string, "high" | "medium" | "low">>;
        // 'thin' added 2026-05-31 (K7 Tier 1) — extract endpoint synthesizes
        // a single event from deterministic signals when AI returns 0.
        extractionMethod?: "json-ld" | "ai" | "thin";
      }
    | { success: false; error: string; aiFailure?: string }
    | null;
  if (!body || !body.success || body.events.length === 0) {
    const upstream =
      body && "error" in body ? body.error : body && body.success ? "zero-events" : "no-body";
    // OPE-1249 — the route's own record of WHY the AI failed, so a timeout is
    // classified as one instead of as `other`.
    const ai = body && !body.success && body.aiFailure ? ` [ai: ${body.aiFailure}]` : "";
    throw new NonRetryableError(`extract-upstream: ${upstream}${ai}`);
  }
  // Default extractionMethod to 'ai' when the upstream doesn't return the
  // field (older deploy / fallback path). The endpoint returns 'json-ld'
  // when the schema.org bypass triggered. fieldConfidence is keyed by the
  // event's _extractId — sparse when the extractor didn't surface
  // confidence for every field.
  const event = body.events[0];
  const extractId = event._extractId;
  // Multi-event landing pages (analyst D1, 2026-05-29 Phase 1): pass the
  // detected count through so the workflow can mention it in the reply.
  // Names of the un-ingested events (max 5) help the operator AND the
  // sender see specifically what we noticed but didn't take.
  const totalEventsDetected = body.events.length;
  const additionalEventNames =
    totalEventsDetected > 1
      ? body.events
          .slice(1, 6)
          .map((e) => (typeof e.name === "string" && e.name.length > 0 ? e.name : null))
          .filter((n): n is string => n !== null)
      : [];
  return {
    url: fetched.url,
    event,
    fieldConfidence: extractId && body.confidence ? body.confidence[extractId] : undefined,
    extractionMethod: body.extractionMethod ?? "ai",
    totalEventsDetected,
    additionalEventNames,
    events: body.events,
  };
}

/**
 * B2: free-text extraction. Called when classifier returned
 * sub_intent='free_text' AND there's no parsedUrl. Calls the same
 * /api/admin/import-url/extract endpoint with body text as content and
 * NO URL — the extractor doesn't care whether content came from a fetch
 * or an email body. Signature is stripped first to keep the AI from
 * dragging signature blocks into the event description.
 *
 * Minimum result (gated in the workflow): event.name + (startDate OR
 * venueName). Below that we fall back to the existing "no-url" reply
 * since we couldn't pull a usable event from the prose.
 *
 * Errors: same NonRetryableError model as submitExtract — Workers AI
 * load timeouts don't recover on tight retries.
 */
export async function submitFreeTextExtract(
  env: HandlerEnv,
  bodyText: string
): Promise<SubmitExtractResult> {
  // OPE-174 #2 — strip the forwarded-message header block first (else it derails
  // date/name extraction), then the trailing signature, then cap.
  const stripped = stripSignature(stripForwardedPreamble(bodyText)).slice(0, MAX_FETCH_CONTENT_LEN);
  let res: Response;
  try {
    res = await mainAppFetchUrl(env, `${env.MAIN_APP_URL}/api/admin/import-url/extract`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-key": internalKeyToSend(env, env.INTERNAL_API_KEY),
      },
      body: JSON.stringify({
        content: stripped,
        // No URL — extractor handles missing url gracefully (skip
        // ticketUrl fallback that defaults to sourceUrl on AI path).
        metadata: { title: null, description: null, ogImage: null, jsonLd: null },
        // OPE-1057 rework — name the caller so the route's timing row (OPE-1316)
        // counts free-text extractions; they were logged as `internal-unnamed`.
        caller: "email-free-text" satisfies ExtractCaller,
      }),
    });
  } catch (err) {
    throw new NonRetryableError(
      `extract-network: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!res.ok) {
    // OPE-537 — carry the endpoint's own message, do not discard it.
    //
    // This threw `extract-400` and dropped the body. The endpoint had said
    // "Content is required", which names the failing field exactly — and
    // losing it turned a one-line diagnosis into three D1 queries against
    // telemetry columns. `submitFetch` above already captures upstream error
    // text this way; these two call sites did not, in the same file.
    //
    // Read defensively: a non-JSON body must not turn a 400 into a network
    // error, so the status stays the leading token either way.
    const upstream = await res
      .clone()
      .json()
      .then((b) => (b && typeof b === "object" && "error" in b ? String(b.error) : null))
      .catch(() => null);
    throw new NonRetryableError(`extract-${res.status}${upstream ? `: ${upstream}` : ""}`);
  }
  const body = (await res.json().catch(() => null)) as
    | {
        success: true;
        events: (ExtractedEvent & { _extractId?: string })[];
        count: number;
        confidence?: Record<string, Record<string, "high" | "medium" | "low">>;
      }
    | { success: false; error: string; aiFailure?: string }
    | null;
  if (!body || !body.success || body.events.length === 0) {
    const upstream =
      body && "error" in body ? body.error : body && body.success ? "zero-events" : "no-body";
    // OPE-1249 — the route's own record of WHY the AI failed, so a timeout is
    // classified as one instead of as `other`.
    const ai = body && !body.success && body.aiFailure ? ` [ai: ${body.aiFailure}]` : "";
    throw new NonRetryableError(`extract-upstream: ${upstream}${ai}`);
  }
  const event = body.events[0];
  const extractId = event._extractId;
  // Free-text path: B2 body-only submissions occasionally extract 2+
  // events when the body mentions multiple ("we'll be at X on Jan 5 and
  // Y on Feb 10"). Same Phase 1 visibility as the URL path.
  const totalEventsDetected = body.events.length;
  const additionalEventNames =
    totalEventsDetected > 1
      ? body.events
          .slice(1, 6)
          .map((e) => (typeof e.name === "string" && e.name.length > 0 ? e.name : null))
          .filter((n): n is string => n !== null)
      : [];
  return {
    url: "",
    event,
    fieldConfidence: extractId && body.confidence ? body.confidence[extractId] : undefined,
    extractionMethod: "free-text",
    totalEventsDetected,
    additionalEventNames,
    events: body.events,
  };
}

/**
 * Step C-pre: duplicate check via main-app /api/suggest-event/submit/
 * check-duplicate. Two-stage detection runs server-side (exact source_url
 * match, then name+date Levenshtein); we just relay the result. Fails
 * OPEN — if the dedup call errors out, we proceed to submit (same risk
 * profile as the pre-2026-05-18 behavior where no dedup ran at all).
 * Failing closed would block all emails while dedup is down.
 *
 * On true duplicate: returns isDuplicate=true with the existing event's
 * slug + name. The workflow short-circuits before submit-event and
 * sends an "already-exists" auto-reply pointing to the existing event.
 */
export async function submitCheckDuplicate(
  env: HandlerEnv,
  extracted: SubmitExtractResult
): Promise<SubmitCheckDuplicateResult> {
  // K2 (analyst, 2026-05-31): forward venue strings so the dedup endpoint
  // can match on (venue OR city+state) + date as PRIMARY signal. Previously
  // this wire only sent {sourceUrl, name, startDate}, which made the email
  // pipeline weaker than suggest_event / update_event: the Winthrop Arts
  // Festival duplicate (PENDING 25ef60f0 vs APPROVED 4ee1de4a) slipped
  // through Levenshtein-on-name. The /check-duplicate endpoint resolves
  // venueId server-side via autoLinkVenue and joins through venues for
  // the city+state fallback.
  const body: {
    sourceUrl?: string;
    name?: string;
    startDate?: string;
    venueName?: string;
    venueAddress?: string;
    venueCity?: string;
    venueState?: string;
  } = {};
  // OPE-1286 — only a real URL. The free-text path (and the newsletter lane)
  // carries `url: ""`, and the route's schema is `z.string().url()`: an empty
  // string 400s the whole check, which this function reads as "not a
  // duplicate". Every free-text email submission was compared to nothing —
  // 0 of 26 ever came back already-exists or ok-medium-dup, against 6 of 52
  // `ai` and 5 of 10 `json-ld` (prod, 2026-10-20).
  if (extracted.url) body.sourceUrl = extracted.url;
  if (extracted.event.name) body.name = extracted.event.name;
  if (extracted.event.startDate) body.startDate = extracted.event.startDate;
  if (extracted.event.venueName) body.venueName = extracted.event.venueName;
  if (extracted.event.venueAddress) body.venueAddress = extracted.event.venueAddress;
  if (extracted.event.venueCity) body.venueCity = extracted.event.venueCity;
  if (extracted.event.venueState) body.venueState = extracted.event.venueState;

  let res: Response;
  try {
    res = await mainAppFetchUrl(env, `${env.MAIN_APP_URL}/api/suggest-event/check-duplicate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-key": internalKeyToSend(env, env.INTERNAL_API_KEY),
      },
      body: JSON.stringify(body),
    });
  } catch {
    return { isDuplicate: false };
  }
  if (!res.ok) {
    return { isDuplicate: false };
  }
  const data = (await res.json().catch(() => null)) as
    | {
        success: true;
        isDuplicate: boolean;
        // OPE-804 — the endpoint now says whether any stage could run.
        stagesSkipped?: string[];
        dedupWasBlind?: boolean;
        matchType?: string;
        // OPE-450 — present when a human already ruled on this candidate.
        priorAdjudication?: {
          rejectedEventId?: string;
          rejectedEventName?: string;
          basis?: string;
        };
        existingEvent?: {
          id?: string;
          name?: string;
          slug?: string;
          status?: string;
          sourceUrl?: string | null;
        };
      }
    | { success: false; error: string }
    | null;
  if (!data || !data.success || !data.isDuplicate) {
    // OPE-804 — relay the blindness on the NOT-duplicate shape. This is the
    // shape that creates a row, so it is the one where "we checked" versus
    // "we could not check" actually changes what should happen.
    return {
      isDuplicate: false,
      ...(data?.success && data.dedupWasBlind ? { dedupWasBlind: true } : {}),
      ...(data?.success && Array.isArray(data.stagesSkipped)
        ? { stagesSkipped: data.stagesSkipped }
        : {}),
    };
  }
  return {
    isDuplicate: true,
    ...(Array.isArray(data.stagesSkipped) ? { stagesSkipped: data.stagesSkipped } : {}),
    matchType: data.matchType,
    // OPE-450 — relayed so the workflow can say WHY it took the settled path
    // in its step output. The behaviour itself needs no branch here: the
    // endpoint returns matchType "prior_adjudication", `classifyDedupTier`
    // calls that HIGH, and every one of the five call sites already routes
    // HIGH to already-exists without creating a row. Wiring this at the one
    // shared relay rather than at five decision points is deliberate — a fix
    // wired into one of N parallel paths is this codebase's most-repeated
    // defect, and there are five paths here.
    priorAdjudication: data.priorAdjudication
      ? {
          rejectedEventId: data.priorAdjudication.rejectedEventId ?? "",
          rejectedEventName: data.priorAdjudication.rejectedEventName ?? "",
          basis: data.priorAdjudication.basis ?? "",
        }
      : undefined,
    existingEventId: data.existingEvent?.id,
    existingEventName: data.existingEvent?.name,
    existingEventSlug: data.existingEvent?.slug,
    existingEventStatus: data.existingEvent?.status,
    existingEventSourceUrl: data.existingEvent?.sourceUrl ?? null,
  };
}

/**
 * Step C: submit via main-app /api/suggest-event/submit.
 *
 * Errors:
 *   - 4xx response → NonRetryableError "submit-${status}"
 *   - 5xx response or network → plain Error, workflow retries
 */
/**
 * What the dedup step concluded, handed to the creation step that acts on it.
 *
 * OPE-804 — this parameter is **required**, and that is the point of it.
 *
 * Every event this workflow creates is created because a dedup verdict said it
 * was safe to. Before this type existed, that verdict was consumed at four
 * separate call sites and a fifth pipeline could create events without ever
 * consulting one — silently, because "no duplicate found" and "nothing was
 * compared" are the same boolean. Making the context mandatory means a new
 * creation path cannot compile until it states which verdict permitted it.
 */
export interface SubmitEventContext {
  /**
   * The inbound row this creation came from. Used to flag the row for review
   * when the verdict was blind.
   */
  inboundEmailId: string;
  /**
   * True when NO dedup stage could evaluate — see
   * `SubmitCheckDuplicateResult.dedupWasBlind`. Not "we found nothing";
   * "we compared nothing".
   */
  dedupWasBlind: boolean;
  /**
   * OPE-477 — the dedup verdict's `stagesSkipped`, stored on the created event
   * as `dedup_stages_skipped`. null/absent = no check on record (the endpoint
   * failed, or no check ran).
   */
  dedupStagesSkipped?: string[] | null;
  /**
   * Cohort 2 (analyst, 2026-06-01) — optional MEDIUM-confidence dedup tag.
   * When set, the route writes events.possible_duplicate_of so /admin/events
   * PENDING queue can surface the candidate inline with a merge button.
   * HIGH-confidence dedup short-circuits before calling submitEvent, so this
   * is only ever set on the MEDIUM path.
   */
  possibleDuplicateOf?: string | null;
  /**
   * OPE-465 — the exact source text(s) the extracted fields came from: the
   * fetched page, the email body, the OCR'd attachment.
   *
   * Optional, and absent means "no source captured", which grounds every
   * field as `supported` and drops nothing. That direction is deliberate: a
   * caller that has not been wired yet behaves exactly as it does today, and
   * a fetch failure never becomes a data-loss event.
   */
  sourceTexts?: string[];
  /**
   * OPE-1286 — the promoter the newsletter lane attributed this item to. The
   * main app honours it only from an internal caller, and only when the row
   * exists; absent, it resolves the owner from the source URL as before.
   */
  promoterId?: string | null;
}

/**
 * OPE-1253 — what the email lane must never turn into an event row.
 *
 * `suggest_event` refuses a dateless create ("start_date is required so
 * duplicate-detection can run"); the email lane had no such floor. 20
 * `email_submission` rows were created with no start_date, 7 still PENDING on
 * 2026-09-30, among them "Weekly Polls on Facebook" (a link label in a
 * forwarded newsletter) and "- YouTube" (a page title). None could be deduped.
 */
export type EmailCandidateRefusal = "no-date" | "non-event-name" | "over-split-year";

/** Platform link labels and page titles that read as names but are not events. */
const NON_EVENT_NAME_PATTERNS: RegExp[] = [
  // "Weekly Polls on Facebook", "Follow us on Instagram"
  /\bon\s+(facebook|instagram|twitter|x|tiktok|youtube|linkedin|pinterest|threads)\s*$/i,
  // "- YouTube", "| Facebook" — a page-title suffix with the title stripped off
  /^\s*[-–—|:]\s*(youtube|facebook|instagram|tiktok|twitter|x|linkedin)\s*$/i,
  // a bare platform name
  /^\s*(youtube|facebook|instagram|tiktok|twitter|linkedin|pinterest)\s*$/i,
  // "Watch on YouTube", "Watch now", "Watch the video"
  /^\s*watch\s+(on|now|live|the\s+video|our|this)\b/i,
  // "Follow us", "Like us", "Subscribe", "Join us on …"
  /^\s*(follow|like|subscribe\s+to|join)\s+us\b/i,
];

export function emailCandidateRefusal(ev: {
  name?: string | null;
  startDate?: string | null;
}): EmailCandidateRefusal | null {
  const name = (ev.name ?? "").trim();
  if (!name || NON_EVENT_NAME_PATTERNS.some((r) => r.test(name))) return "non-event-name";
  if (!ev.startDate) return "no-date";
  return null;
}

/**
 * The refusal as submitEvent will see it: AFTER grounding, which can itself
 * drop an unsupported start_date (OPE-465 abstention) — so a candidate that
 * arrived dated can still be one that would be written dateless.
 */
export function refusalForCandidate(
  extracted: Pick<SubmitExtractResult, "event">,
  sourceTexts: string[] = []
): EmailCandidateRefusal | null {
  const grounding = decideEventGrounding({
    startDate: extracted.event.startDate,
    endDate: extracted.event.endDate,
    sources: sourceTexts,
  });
  const startDate = grounding.dropFields.includes("start_date") ? null : extracted.event.startDate;
  return refusalAfterGrounding(extracted.event.name, startDate, grounding);
}

/**
 * The one rule, given a grounding verdict. OPE-465's ruling (John, 2026-09-30)
 * is kept as the single exception: a source that says the details are not
 * available YET ("information … will be sent out later this year" — the UMF
 * December fair) is still created, and flagged into the review queue. Every
 * other dateless candidate is refused.
 */
function refusalAfterGrounding(
  name: string | null | undefined,
  startDate: string | null | undefined,
  grounding: EventGroundingDecision
): EmailCandidateRefusal | null {
  const refusal = emailCandidateRefusal({ name, startDate });
  if (refusal === "no-date" && grounding.refuseCreate) return null;
  return refusal;
}

/**
 * OPE-1253 — a refused candidate is never a silent drop. Same channels as
 * OPE-465's ungrounded-field record: one extraction fault per dropped field,
 * an `admin_actions(action='email.candidate_refused')` row naming the inbound
 * email and the verdicts, and the inbound row flagged for review. Never throws.
 */
export async function recordCandidateRefusal(
  env: HandlerEnv,
  extracted: Pick<SubmitExtractResult, "event" | "url">,
  sourceTexts: string[],
  inboundEmailId: string,
  reason: EmailCandidateRefusal
): Promise<void> {
  try {
    const db = getDb(env.DB);
    const grounding = decideEventGrounding({
      startDate: extracted.event.startDate,
      endDate: extracted.event.endDate,
      sources: sourceTexts,
    });
    for (const field of grounding.dropFields) {
      const result = grounding.results.find((r) => r.field === field);
      await emitExtractionFault(db, {
        signature: `extract.unsupported_field:${field}`,
        source: SOURCE_SUBMIT,
        familyId: "extract.unsupported_field",
        detail: result?.reason ?? null,
      });
    }
    await db.insert(adminActions).values({
      action: CANDIDATE_REFUSED_ACTION,
      actorUserId: null,
      targetType: "inbound_email",
      targetId: inboundEmailId,
      payloadJson: JSON.stringify({
        reason,
        name: extracted.event.name ?? null,
        extractedStartDate: extracted.event.startDate ?? null,
        // OPE-1893 — a refused year-less recurring candidate keeps its stated
        // schedule on the record, so the reviewer sees what the organizer said.
        scheduleText: extracted.event.scheduleText ?? null,
        // OPE-1956 — where and when, so a reviewer reading the refusal in
        // get_inbound_email can place the event without re-reading the email.
        venueName: extracted.event.venueName ?? null,
        venueAddress: extracted.event.venueAddress ?? null,
        venueCity: extracted.event.venueCity ?? null,
        venueState: extracted.event.venueState ?? null,
        startTime: extracted.event.startTime ?? null,
        endTime: extracted.event.endTime ?? null,
        sourceUrl: extracted.url || null,
        droppedFields: grounding.dropFields,
        verdicts: grounding.results.map((r) => ({
          field: r.field,
          verdict: r.verdict,
          reason: r.reason,
        })),
      }),
      createdAt: new Date(),
    });
    await db
      .update(inboundEmails)
      .set({ flaggedForReview: 1 })
      .where(eq(inboundEmails.id, inboundEmailId));
  } catch (err) {
    await logError(getDb(env.DB), {
      source: SOURCE_SUBMIT,
      message: "candidate-refusal record failed",
      error: err,
    }).catch(() => {});
  }
}

/** Prefix of the error submitEvent throws for a refused candidate. */
export const SUBMIT_REFUSED_PREFIX = "submit-refused: ";

/**
 * OPE-1253 — newsletter click-trackers. Opaque, expiring, unique per send:
 * useless as provenance or a dedup key. A tracker that redirected is replaced
 * by its destination upstream (adoptFinalUrl, OPE-1250); one that did not is
 * stored as NO source_url rather than as the tracker.
 */
const CLICK_TRACKER_HOST_SUFFIXES = [
  "rs6.net",
  "ccsend.com",
  "mlsend.com",
  "list-manage.com",
  "mailchi.mp",
  "sendgrid.net",
  "hubspotlinks.com",
];

export function isClickTrackerUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return CLICK_TRACKER_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
  } catch {
    return false;
  }
}

export async function submitEvent(
  env: HandlerEnv,
  extracted: SubmitExtractResult,
  fromAddress: string,
  context: SubmitEventContext
): Promise<SubmitEventResult> {
  const possibleDuplicateOf = context.possibleDuplicateOf;

  // OPE-465 — verify before write. This is the ONE chokepoint every creating
  // branch funnels through (single-URL, free-text, fan-out, multi-source), so
  // a check here cannot be wired into one of several parallel paths, which is
  // this codebase's most-repeated defect shape.
  const grounding = decideEventGrounding({
    startDate: extracted.event.startDate,
    endDate: extracted.event.endDate,
    sources: context.sourceTexts ?? [],
  });
  const groundedEvent: SubmitExtractResult["event"] = { ...extracted.event };
  for (const field of grounding.dropFields) {
    // Abstention: the value is NOT written. A required-field constraint must
    // never be satisfiable by inference — if the source gave month precision,
    // the row carries no date rather than an invented one.
    if (field === "start_date") groundedEvent.startDate = null;
    if (field === "end_date") groundedEvent.endDate = null;
  }

  // OPE-1253 — the floor, at the one chokepoint every creating branch funnels
  // through. Callers pre-check with refusalForCandidate so a refused candidate
  // gets a recorded disposition; this throw is the backstop for any path that
  // does not, and it fires AFTER grounding because grounding can drop the date.
  const refusal = refusalAfterGrounding(groundedEvent.name, groundedEvent.startDate, grounding);
  if (refusal) {
    await recordCandidateRefusal(
      env,
      extracted,
      context.sourceTexts ?? [],
      context.inboundEmailId,
      refusal
    );
    throw new NonRetryableError(`${SUBMIT_REFUSED_PREFIX}${refusal}`);
  }

  let res: Response;
  try {
    const submitBody: Record<string, unknown> = {
      ...groundedEvent,
      source: "email",
      suggesterEmail: fromAddress,
    };
    // Omit sourceUrl entirely when free-text-extracted (no source URL
    // exists). The submitEventSchema requires sourceUrl to be a valid
    // URL when present, so passing empty-string would fail validation.
    // OPE-1253 — never a newsletter click-tracker.
    if (extracted.url && !isClickTrackerUrl(extracted.url)) {
      submitBody.sourceUrl = extracted.url;
    }
    if (possibleDuplicateOf) {
      submitBody.possibleDuplicateOf = possibleDuplicateOf;
    }
    if (context.promoterId) {
      submitBody.promoterId = context.promoterId;
    }
    // OPE-477 — the dedup verdict's skipped stages, stored on the new event.
    if (context.dedupStagesSkipped) {
      submitBody.dedupStagesSkipped = context.dedupStagesSkipped;
    }
    res = await mainAppFetchUrl(env, `${env.MAIN_APP_URL}/api/suggest-event/submit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-key": internalKeyToSend(env, env.INTERNAL_API_KEY),
      },
      body: JSON.stringify(submitBody),
    });
  } catch (err) {
    throw new Error(`submit-network: ${err instanceof Error ? err.message : String(err)}`);
  }
  const body = (await res.json().catch(() => null)) as
    | {
        success: true;
        routed?: "occurrence" | "occurrence_exists";
        event: { id: string; slug: string };
        /** OPE-1152 — the candidate the route tagged the new row against. */
        possibleDuplicateOf?: string | null;
      }
    | { success: false; error: string }
    | null;
  if (!res.ok || !body || !body.success) {
    const upstream = body && "error" in body ? body.error : `submit-${res.status}`;
    if (res.status >= 400 && res.status < 500) {
      throw new NonRetryableError(`submit-${res.status}: ${upstream}`);
    }
    throw new Error(`submit-${res.status}: ${upstream}`);
  }
  const created = {
    id: body.event.id,
    slug: body.event.slug,
    eventName: extracted.event.name,
    routed: body.routed ?? ("created" as const),
  };

  // OPE-463 (review bounce 2026-09-23) — the one-to-many link, written HERE.
  // `inbound_email_events` shipped in #1187 and stayed EMPTY: 0 rows against 36
  // emails that created events, because nothing inserted into it. This is the
  // chokepoint every creating branch funnels through (single-URL, free-text,
  // fan-out, multi-source, the poster lane), so one write covers them all —
  // and a fan-out that creates six events writes six links, which is the whole
  // point: `resulting_event_id` can only ever hold one.
  // `occurrence_exists` created nothing, so it links nothing. Idempotent on the
  // (inbound_email_id, event_id) unique index; fail-soft, because a missing
  // link must never fail an event that now exists.
  if (context.inboundEmailId && created.routed !== "occurrence_exists") {
    try {
      await getDb(env.DB)
        .insert(inboundEmailEvents)
        .values({
          inboundEmailId: context.inboundEmailId,
          eventId: created.id,
          createdAt: new Date(),
        })
        .onConflictDoNothing();
    } catch (err) {
      await logError(env.DB, {
        level: "warn",
        source: "submit:inbound-email-events",
        message: "could not record the inbound_email → event link",
        error: err,
        context: { inboundEmailId: context.inboundEmailId, eventId: created.id },
      });
    }
  }

  // OPE-465 scope 4 — emit, don't just suppress. A verifier that silently
  // drops bad fields fixes the data and hides the defect, and this lane would
  // lose the only automatic signal it has for extractor fabrication.
  //
  // OPE-465 (John, 2026-09-30) — "details to follow" is FLAGGED, not refused.
  // `refuseCreate` is the verifier's "the source says the details do not exist
  // yet, and no supported date remains" — the UMF December fair. The event is
  // still created (a refusal would need new customer-facing copy), but it lands
  // in the review queue. This had to be its own trigger: the UMF specimen has
  // no dates at all, so nothing is DROPPED and the dropFields branch never ran.
  if (grounding.dropFields.length > 0 || grounding.refuseCreate) {
    await recordUngroundedFields(env, grounding, created, context.inboundEmailId);
  }

  // OPE-804 — the event exists now. If the dedup that permitted it compared
  // nothing, say so where a person will see it, because the row itself looks
  // identical to one that passed a real check.
  if (context.dedupWasBlind) {
    await recordBlindDedupCreation(env, extracted, created, context.inboundEmailId);
  }

  // OPE-1152 — the submit route is itself a MATCH surface, and both of its
  // match outcomes used to drop the email's content with no record:
  //   - `occurrence_exists`: the edition already exists under its series, so
  //     nothing was created and the content went nowhere (New Gloucester,
  //     inbound 9fc287ef — replied `ok-medium`, staged nothing).
  //   - `possibleDuplicateOf`: a PENDING row was created and tagged against an
  //     existing event (Hackmatack, 09eccd4f — three PENDING twins, all later
  //     rejected, the vendor terms applied to the keeper by hand).
  // Stage against the matched event in both cases. Staging only, never throws.
  const matchedEventId =
    created.routed === "occurrence_exists"
      ? created.id
      : (body.possibleDuplicateOf ?? context.possibleDuplicateOf ?? null);
  if (matchedEventId) {
    try {
      await stageEnrichOnMatch(getDb(env.DB), {
        existingEventId: matchedEventId,
        url: extracted.url,
        event: groundedEvent as unknown as Record<string, unknown>,
        matchType:
          created.routed === "occurrence_exists" ? "occurrence_exists" : "possible_duplicate",
        path: created.routed === "occurrence_exists" ? "occurrence-exists" : "possible-duplicate",
        inboundEmailId: context.inboundEmailId || null,
        fromAddress,
      });
    } catch (err) {
      await logError(getDb(env.DB), {
        source: "mcp:workflow:enrich-proposal",
        message: "dedup enrich-proposal capture failed (submit route match)",
        error: err,
        context: { matchedEventId, routed: created.routed },
      }).catch(() => {});
    }
  }

  return created;
}

/**
 * OPE-465 scope 4 — record the fields the source did not support.
 *
 * Three writes, each the channel an existing neighbour already uses rather
 * than a fourth invented one:
 *
 *  1. `extraction_faults` via the OPE-463 emitter — `extract.unsupported_field:<field>`
 *     is emitter 1 from that ticket, which was written and left uncalled
 *     pending this one. One signature per field, so a recurrence bumps the
 *     count instead of splitting one fault's history.
 *  2. `admin_actions(action='extract.ungrounded')` — the durable trail,
 *     alongside `dedup.blind`.
 *  3. `inbound_emails.flagged_for_review = 1` — the queue an operator opens.
 *     SET only; it never clears an operator's own flag.
 *
 * ⚠️ Never throws, for the same reason as its neighbour: the event exists by
 * the time this runs, and throwing would make the workflow retry a create
 * that already happened.
 */
async function recordUngroundedFields(
  env: HandlerEnv,
  grounding: EventGroundingDecision,
  created: SubmitEventResult,
  inboundEmailId: string
): Promise<void> {
  try {
    const db = getDb(env.DB);
    for (const field of grounding.dropFields) {
      const result = grounding.results.find((r) => r.field === field);
      await emitExtractionFault(db, {
        signature: `extract.unsupported_field:${field}`,
        source: SOURCE_SUBMIT,
        familyId: "extract.unsupported_field",
        detail: result?.reason ?? null,
      });
    }
    if (grounding.refuseCreate) {
      await emitExtractionFault(db, {
        signature: "extract.details_forthcoming",
        source: SOURCE_SUBMIT,
        familyId: "extract.details_forthcoming",
        detail: grounding.reason,
      });
    }
    await db.insert(adminActions).values({
      action: "extract.ungrounded",
      actorUserId: null,
      targetType: "event",
      targetId: created.id,
      payloadJson: JSON.stringify({
        inboundEmailId,
        eventName: created.eventName,
        eventSlug: created.slug,
        droppedFields: grounding.dropFields,
        // OPE-465 — the source says the details are not available yet.
        detailsForthcoming: grounding.refuseCreate,
        reason: grounding.reason,
        // The verdicts, so a review does not have to re-derive them — and so
        // a wrong drop is arguable against the text that caused it.
        verdicts: grounding.results.map((r) => ({
          field: r.field,
          verdict: r.verdict,
          reason: r.reason,
          span: r.span,
        })),
      }),
      createdAt: new Date(),
    });
    await db
      .update(inboundEmails)
      .set({ flaggedForReview: 1 })
      .where(eq(inboundEmails.id, inboundEmailId));
  } catch (err) {
    await logError(getDb(env.DB), {
      source: SOURCE_SUBMIT,
      message: "ungrounded-field annotation failed",
      error: err,
    }).catch(() => {});
  }
}

/**
 * Record that an event was created behind a dedup verdict that evaluated
 * nothing (OPE-804).
 *
 * Two writes, matching what the adjacent dedup paths already do rather than
 * inventing a third channel:
 *
 *  1. `admin_actions(action='dedup.blind')` — the durable, queryable trail,
 *     alongside `dedup.would_enrich` and `dedup.enrich_proposed`.
 *  2. `inbound_emails.flagged_for_review = 1` — puts the row in the queue an
 *     operator actually opens. SET only; never clears an operator's own flag.
 *
 * ⚠️ Never throws. A failure to *annotate* a created event must not fail the
 * submission that already succeeded — the event is in the database by the time
 * we get here, and throwing would make the workflow retry a create that
 * already happened.
 */
async function recordBlindDedupCreation(
  env: HandlerEnv,
  extracted: SubmitExtractResult,
  created: SubmitEventResult,
  inboundEmailId: string
): Promise<void> {
  try {
    const db = getDb(env.DB);
    await db.insert(adminActions).values({
      action: "dedup.blind",
      actorUserId: null,
      targetType: "event",
      targetId: created.id,
      payloadJson: JSON.stringify({
        inboundEmailId,
        eventName: created.eventName,
        eventSlug: created.slug,
        // The two facts that made the check impossible, recorded so the
        // review does not have to re-derive them.
        hadSourceUrl: Boolean(extracted.url),
        startDate: extracted.event.startDate ?? null,
      }),
      createdAt: new Date(),
    });
    await db
      .update(inboundEmails)
      .set({ flaggedForReview: 1 })
      .where(eq(inboundEmails.id, inboundEmailId));
  } catch (err) {
    await logError(getDb(env.DB), {
      source: SOURCE_SUBMIT,
      message: "blind-dedup annotation failed",
      error: err,
    }).catch(() => {});
  }
}

// SOURCE_* constants exported for the workflow's error-log calls.
export const SUBMIT_SOURCES = {
  fetch: SOURCE_FETCH,
  extract: SOURCE_EXTRACT,
  dedup: SOURCE_DEDUP,
  submit: SOURCE_SUBMIT,
} as const;
