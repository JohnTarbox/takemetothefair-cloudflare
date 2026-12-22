/**
 * Inbound email intent routing — pure-function map from recipient
 * address to a business intent. The Worker's email() entrypoint uses
 * this to decide:
 *   1. Which per-intent handler the InboundEmailWorkflow's `dispatch`
 *      step will call (mcp-server/src/email-handlers/<intent>.ts)
 *   2. Whether to message.forward() to the admin Gmail synchronously
 *      before workflow creation (some intents are admin-only;
 *      `submit` lands in D1 only, never forwarded)
 *
 * Intentionally a static map rather than CF's `routeAgentEmail` +
 * `createAddressBasedEmailResolver`. Reasons:
 *   - That framework couples each address to an Agent class (Durable
 *     Object), one DO per address. Our Workflow-based architecture is
 *     cleaner without dragging Agents in.
 *   - Our address list is small and stable; a pure-function map is the
 *     simplest thing that could work + is trivially vitest-testable.
 *
 * Add a new intent? Three steps:
 *   1. Add to EmailIntent union below
 *   2. Add entry to INTENT_MAP
 *   3. Create mcp-server/src/email-handlers/<intent>.ts implementing
 *      the HandlerResult contract from ./email-handlers/types.ts
 *   4. (in CF dashboard) Add an Email Routing rule for the new address
 *      → meetmeatthefair-mcp Worker
 */

export type EmailIntent =
  // ----- Pre-classifier address-based values (drizzle/0072) -----
  | "submit" // event submissions; legacy alias for new_event for the submit@ address path
  | "correction" // sender claims an event listing is wrong
  | "support" // general questions; covers support@ and hello@
  | "press" // media inquiries
  | "unsubscribe" // newsletter opt-out (actually flips the DB row)
  | "unknown" // catch-all; any recipient address not matched
  // ----- Classifier-only values (drizzle/0079) -----
  | "new_event" // post-classifier name for `submit` semantics; same workflow branch
  | "source_suggestion" // sender points us at a website/feed as a potential events source
  | "claim_request" // organizer claiming ownership of a listing
  | "vendor_inquiry" // vendor asking about listing/applications/profile
  | "event_question" // OPE-1248 — a reader asking about one event we list (hours, parking, access)
  | "spam" // quarantine — no auto-reply, no admin forward
  | "unclear" // confidence below threshold; admin triage
  | "multi" // parent of a multi-intent split (children carry the real intent)
  // ----- UR1 Phase 1 (2026-06-04) — user problem-report intake -----
  // `report@` and `feedback@` route here unconditionally. The classifier
  // can also tag misrouted reports landing on `support@` as
  // problem_report when the body matches problem-language keywords
  // ("broken", "doesn't work", "error", "404", "page won't load").
  | "problem_report"
  // OPE-202 — on-site fair PHOTO submissions (booth shots + general scenes)
  // to photos@. Separate lane from submit@ (which treats every attachment as
  // an event poster). Milestone 1 is receive + auth/trust gate + attachment
  // capture + ack; the vendor-write tail is downstream (OPE-204).
  | "photo_intake"
  // OPE-317 — a dedicated signup address John can hand out at shows. An
  // inbound email to it subscribes the SENDER through the normal double
  // opt-in, so the confirmation click still does the consenting.
  | "newsletter_subscribe"
  // OPE-328 — gemba@ observations, queued in D1 for an agent to post to Linear.
  | "gemba_observation"
  // OPE-1265 — lists@ / lists+<promoter-slug>@: promoter mailing lists we
  // subscribed our own address to. Address-bound (the classifier never runs on
  // it), never replied to, never forwarded.
  | "list_subscription"
  // OPE-1608 — an organizer asking how to get their events listed or to set up
  // a promoter account. Classifier-only; it gets a drafted reply, never an ack.
  | "promoter_onboarding";

const INTENT_MAP: Record<string, EmailIntent> = {
  "submit@meetmeatthefair.com": "submit",
  "corrections@meetmeatthefair.com": "correction",
  "support@meetmeatthefair.com": "support",
  "hello@meetmeatthefair.com": "support",
  "press@meetmeatthefair.com": "press",
  "unsubscribe@meetmeatthefair.com": "unsubscribe",
  // OPE-317 — NB: add the CF Email Routing rule
  // subscribe@meetmeatthefair.com → meetmeatthefair-mcp Worker (dashboard step),
  // same as photos@ needed.
  "subscribe@meetmeatthefair.com": "newsletter_subscribe",
  "gemba@meetmeatthefair.com": "gemba_observation",
  // UR1 Phase 1 — dedicated problem-report intake addresses. Add Email
  // Routing rules in CF dashboard for both addresses → mcp Worker.
  "report@meetmeatthefair.com": "problem_report",
  "feedback@meetmeatthefair.com": "problem_report",
  // OPE-202 — photo intake. NB: add the CF Email Routing rule
  // photos@meetmeatthefair.com → meetmeatthefair-mcp Worker (dashboard step).
  "photos@meetmeatthefair.com": "photo_intake",
  // OPE-1265 — promoter mailing lists we subscribe to ourselves. Plus-tagged
  // per promoter (lists+maine-lobster-festival@…); stripPlusSegment routes the
  // tagged form here too. NB: the lists@ Email Routing rule → meetmeatthefair-mcp
  // Worker must exist (dashboard step). STOP before publishing this address.
  "lists@meetmeatthefair.com": "list_subscription",
};

/**
 * Strip an RFC 5233 sub-address (`local+tag@domain` → `local@domain`) so
 * plus-addressed mail resolves to the base address's intent. OPE-202 relies on
 * this so `photos+<event-slug>@` still routes to `photo_intake`.
 */
function stripPlusSegment(address: string): string {
  const at = address.indexOf("@");
  if (at < 0) return address;
  const local = address.slice(0, at);
  const plus = local.indexOf("+");
  return plus < 0 ? address : local.slice(0, plus) + address.slice(at);
}

/**
 * Extract the `+tag` sub-address segment from a recipient, or null when there
 * is none. OPE-202: `photos+summer-fair-2026@…` → `summer-fair-2026`, captured
 * as an explicit event hint for the downstream fair-resolver (OPE-203).
 */
export function parsePlusSegment(toAddress: string): string | null {
  const addr = toAddress.toLowerCase().trim();
  const at = addr.indexOf("@");
  if (at < 0) return null;
  const local = addr.slice(0, at);
  const plus = local.indexOf("+");
  if (plus < 0) return null;
  const seg = local.slice(plus + 1).trim();
  return seg.length > 0 ? seg : null;
}

/**
 * Map a classifier intent to a workflow-dispatch intent. The workflow's
 * dispatch table is keyed on the legacy 6-value union; this collapses the
 * 11-value classifier output onto that surface so the existing
 * email-handlers/<intent>.ts modules keep working unchanged.
 *
 * - `new_event` → `submit` (existing 3-leg submit pipeline)
 * - `source_suggestion` → `correction` (admin_actions audit + admin review;
 *   true 3-tier dedup against discovery_candidates is C.8 follow-up work)
 * - `claim_request` / `vendor_inquiry` → `support` (manual admin response
 *   until the unified vendor-tier launch wires dedicated handlers)
 * - `spam` → handled at the entrypoint (no workflow create); this mapping
 *   only fires if admin reclassifies → spam after the fact
 * - `unclear` → `unknown` (admin triage path)
 * - `multi` → `unknown` (parent row never dispatches; children carry the
 *   real intent)
 */
export function toWorkflowIntent(intent: EmailIntent): EmailIntent {
  switch (intent) {
    case "new_event":
      return "submit";
    case "source_suggestion":
    case "claim_request":
      return "correction";
    case "vendor_inquiry":
    case "event_question":
      return "support";
    case "spam":
    case "unclear":
    case "multi":
      return "unknown";
    default:
      return intent;
  }
}

/**
 * Resolve a recipient address to an intent. Case-insensitive,
 * whitespace-tolerant. Unknown addresses fall through to "unknown" —
 * never throws, always returns a valid intent.
 */
export function resolveIntent(toAddress: string): EmailIntent {
  const normalized = stripPlusSegment(toAddress.toLowerCase().trim());
  return INTENT_MAP[normalized] ?? "unknown";
}

/**
 * OPE-315 — is this email *just photos*?
 *
 * Address-based routing sent a photo-only mail to submit@ down the event
 * -extraction lane, which tried to read prose that wasn't there, failed with
 * `no-url-prose-failed`, and replied "couldn't pull out key fields" — while the
 * photo-intake lane sat idle because it is keyed to photos@. Someone mailing
 * two booth photos from their phone got a rejection instead of "which fair?".
 *
 * The shape is unambiguous: at least one image attachment, and effectively no
 * body. "Effectively" matters because phone mail is never truly empty — it
 * carries a signature ("Sent from my iPhone") and a stray newline. Those are
 * stripped before measuring.
 *
 * Deliberately conservative on both sides:
 *   - a PDF-only mail is NOT photo-only; posters belong to the submit lane
 *   - any real sentence of body text means the sender said something, so the
 *     extraction lane should still get its chance
 */
const SIGNATURE_NOISE = [/^sent from my .*$/gim, /^get outlook for .*$/gim, /^sent via .*$/gim];

/** Body length (after signature-stripping) still considered "no message". */
const PHOTO_ONLY_MAX_BODY_CHARS = 40;

export function isPhotoOnlySubmission(input: {
  /** Matches postal-mime's Attachment subset — `mimeType`, same field the
   *  receive-time R2 capture keys on. Kept structural so the helper stays
   *  unit-testable without postal-mime. */
  attachments: ReadonlyArray<{ mimeType?: string | null }> | null | undefined;
  bodyText: string | null | undefined;
}): boolean {
  const images = (input.attachments ?? []).filter((a) =>
    (a.mimeType ?? "").toLowerCase().startsWith("image/")
  );
  if (images.length === 0) return false;

  let body = input.bodyText ?? "";
  for (const re of SIGNATURE_NOISE) body = body.replace(re, "");
  // Collapse whitespace so a body of only newlines/spaces reads as empty.
  body = body.replace(/\s+/g, " ").trim();
  return body.length <= PHOTO_ONLY_MAX_BODY_CHARS;
}

/**
 * Should the Worker's email() entrypoint call message.forward() to the
 * admin Gmail (SUBMIT_ADMIN_FORWARD env var)?
 *
 * - `submit` does NOT forward — submissions land as events.status=PENDING
 *   in D1 and are reviewed in the admin UI; forwarding would duplicate.
 * - Every other intent (including `unknown`) forwards so the admin
 *   inbox has a copy of the original message context.
 *
 * Must be called synchronously in the email() handler before it returns
 * — the ForwardableEmailMessage object's lifecycle ends with the
 * handler. The workflow can't forward later.
 */
export function shouldForwardToAdmin(intent: EmailIntent): boolean {
  // `submit` lands as a PENDING event in D1 (forwarding would duplicate).
  // OPE-202 `photo_intake` is likewise processed server-side + captured to R2;
  // forwarding a batch of full-size photos back to the admin's own Gmail (the
  // usual sender) is circular noise — the admin sees them in the inbound viewer.
  // OPE-317 `newsletter_subscribe` is fully handled server-side (the sender
  // gets the confirmation email); forwarding every show-floor signup to the
  // admin inbox would recreate the noise the alert diet just removed.
  // OPE-328 `gemba_observation` is John's own observation, queued for Linear.
  return (
    intent !== "submit" &&
    intent !== "photo_intake" &&
    intent !== "newsletter_subscribe" &&
    intent !== "gemba_observation" &&
    // OPE-1265 — newsletters at volume; they are processed, not read in Gmail.
    intent !== "list_subscription"
  );
}
