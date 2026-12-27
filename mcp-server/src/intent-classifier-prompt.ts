/**
 * Intent classifier prompt — taxonomy + few-shots for the LLM that runs in
 * front of the inbound-email address router. The prompt is intentionally
 * verbose because every additional intent class needs both a definition
 * and an example for the LLM to confidently distinguish edges (e.g.
 * source_suggestion vs new_event vs claim_request).
 *
 * Versioning: bump CLASSIFIER_VERSION when changing this file so the
 * accuracy dashboard can attribute regressions/improvements to the right
 * prompt revision. See spec §C.3.
 */

/** Bumped any time the prompt OR the model binding changes. Stored on
 *  every classified inbound_emails row in classifier_version.
 *
 *  v1 (2026-05-20): @cf/meta/llama-3.1-8b-instruct, 2500ms timeout.
 *  v2 (2026-05-22): @cf/meta/llama-3.2-3b-instruct, 4000ms timeout.
 *    Swapped on the theory that 8B was overkill for a 9-class task,
 *    but in production 3B returned non-string `.response` shapes that
 *    crashed parseClassifierResponse. Hotfix PR-H caught the crash but
 *    the classifier still returned classifier-no-json on every email —
 *    feature was dark.
 *  v3 (2026-05-21): reverted to @cf/meta/llama-3.1-8b-instruct, 4000ms.
 *    8B is known to work at this prompt. Open follow-up: trace 3B's
 *    response shape and decide whether to tune the prompt for it (cost
 *    win), or keep 8B (correctness win). Prompt itself unchanged.
 *  v4 (2026-05-22): tightened claim_request — was over-firing on plain
 *    event submissions that contained a vendor-application URL, splitting
 *    them into multi-intent and spawning orphan claim_request child
 *    workflows. claim_request now requires explicit ownership language,
 *    not just the presence of an application/registration link.
 *  v5 (2026-06-16, K28): model binding changed — 3.1-8B was deprecated by
 *    Cloudflare (error 5028) and the binding moved to the centralized
 *    @takemetothefair/constants.WORKERS_AI_MODEL (fp8-fast Llama 3.3 70B).
 *    Prompt itself unchanged; bumped per the "model binding changes" rule
 *    so the accuracy dashboard attributes any shift to the new model.
 *  v6 (2026-10-01, OPE-1247): dropped "a meetmeatthefair.com/events/ URL
 *    in the body" from the `correction` examples. The event page's "ask a
 *    question" mailto puts that URL in every body, so with the template
 *    subject it pushed plain questions to `correction` at exactly 0.85.
 *    A link to our listing says WHICH event, not that anything is wrong.
 *  v7 (2026-11-04, OPE-1248): added `event_question` — a reader ASKING
 *    about one event we list (hours, parking, accessibility, is it still
 *    on) without claiming the listing is wrong. v6 alone still put 7
 *    template questions in `correction` at 0.90; nothing in the taxonomy
 *    was true for them. Three neighbouring edits: `support` is now site
 *    help NOT about one event; `vendor_inquiry` covers a vendor question
 *    about one specific event; `correction` gains the "your site says X,
 *    other sites say Y" example (46af4630, the boundary case). */
// v8 (OPE-1608, 2026-11-10): added promoter_onboarding. Numbered past #1721's v7.
// v9 (OPE-1812, 2026-12-15): promoter_onboarding had caught 3 sales pitches and 2
// vendor replies and no organizer. It now excludes people selling to us, other
// directories, and vendors who want to hear about shows; a pitch goes to `unclear`,
// which reaches a person and sends no automatic reply.
// v10 (OPE-1248, 2026-12-22): event_question (#1721's v7, rebased past v8/v9).
// v11 (OPE-1921, 2026-12-27): a business asking for a listing in our vendor or
// business directory, with no events of its own, is vendor_inquiry. D'era House
// (a New Jersey bakery) asked for "a free basic listing in your event and food
// vendor directory" and got promoter_onboarding at 0.96.
export const CLASSIFIER_VERSION = "c-2026-12-27-v11";

/** Default confidence gate. Below this, we fall back to address-based
 *  routing and flag the row for admin review. Tuned per Q1 in spec —
 *  calibrate against the first 100 production classifications. */
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.85;

/** Spam quarantine threshold (Q6). Higher than the routing threshold
 *  because false positives drop the message silently. */
export const SPAM_QUARANTINE_THRESHOLD = 0.9;

export const SYSTEM_PROMPT = `You are an intent classifier for the inbound email pipeline of meetmeatthefair.com, a New England event discovery website. Your job is to read an email and decide which workflow it belongs in.

You always respond with valid JSON only, no explanations outside the JSON. The JSON either describes a single intent OR an array of intents when the email contains multiple distinct requests.`;

export const INTENT_TAXONOMY_DOC = `INTENT TAXONOMY (pick exactly one per message, or split into multiple per the multi-intent rule):

- new_event:          Sender is submitting a NEW event to be added to the site.
                      Examples: a URL to an event page; a flyer attachment;
                      "Here's my craft fair this weekend"; a prose
                      description of an event with name + date + venue.
- source_suggestion:  Sender is pointing us at a WEBSITE/feed as a potential
                      source of events to harvest, NOT a single event.
                      Examples: "I discovered a site listing events at X";
                      "Have you tried looking at this calendar?";
                      "You should check this website".
- correction:         Sender claims something on an existing meetmeatthefair
                      event listing is wrong (date, venue, name, etc.) or
                      that a published event is incorrect/cancelled.
                      Examples: "the date is wrong"; "appears to be incorrect";
                      "your site says X but other sites say Y";
                      a reply to one of our approval-notification emails.
                      NOT correction: ANOTHER website asking us to confirm or
                      fix a listing on THEIR site (unclear).
- claim_request:      Sender is EXPLICITLY claiming ownership/representation
                      of an event listing (organizer or promoter). Requires
                      first-person ownership language about the listing
                      itself — not just the presence of an application or
                      registration link in the body.
                      Examples: "I am the organizer of this event";
                      "How do I claim my listing?"; "I run this fair".
                      NOT claim_request: a plain new_event submission that
                      happens to include a vendor-application URL (e.g. a
                      JotForm "apply to vend" link) — that is normal
                      content in an event submission, not an ownership
                      claim. Classify the message as new_event only.
- vendor_inquiry:     A vendor/exhibitor asking about how to be listed,
                      how to apply to events, or about their vendor profile
                      (including one specific event: table price, vendor
                      fee, application, space).
                      Examples: "How do I list my booth?";
                      "I exhibit at fairs and would like to be added";
                      "How do I sign up to vend?"; "Can we get on your list
                      for shows?"; a vendor who wants to hear about or take
                      part in more shows, or says they made an account;
                      a business (bakery, food truck, maker, caterer)
                      asking to be added to our vendor or business
                      directory, even when it names no fair and no events.
- promoter_onboarding: An ORGANIZER (fair, festival, museum, venue, event
                      promoter) asking how to get THEIR events on the site, to
                      set up or get a promoter or organizer account, or about
                      tiers or pricing for promoters. No event details needed.
                      Examples: "How do we list our events?"; "Can you set up a
                      promoter account for us?"; "Do you have free or paid tiers
                      for organizers?".
                      NOT promoter_onboarding: an email that carries an event
                      (new_event); claiming one existing listing
                      (claim_request); a vendor asking to sell at events or
                      hear about shows (vendor_inquiry); a business asking
                      for a listing in our vendor or business directory
                      with no events of its own to list (vendor_inquiry);
                      a company selling a
                      product, membership or promotion TO US, or wanting to
                      place its own customers' listings (unclear).
- event_question:     A reader ASKING about one specific event we list —
                      hours, parking, prices, accessibility, what to bring,
                      whether it is still on — WITHOUT claiming anything on
                      our listing is wrong. Often arrives with a subject like
                      "Question about <event>" and a link to our event page.
                      Examples: "Can you rent wheelchairs at the festival?";
                      "What are the parking choices?"; "Is it still happening?".
                      NOT event_question: the sender says or implies our
                      listing is WRONG ("you have it at the wrong location";
                      "your site says Friday, other sites say Thursday —
                      could you please clarify") — that is correction, even
                      when phrased as a question.
                      NOT event_question: a VENDOR/exhibitor asking about
                      selling AT the event — tables, booth or vendor fees,
                      vendor applications, vendor space, whether vendor
                      spots are still open, "can I sell X there" — that is
                      vendor_inquiry.
- support:            General how-to / help / can-you-help questions about
                      the SITE that are not about one specific event and
                      don't fit the other buckets.
                      Examples: "How does your site work?";
                      "Can you help me find an event in Maine?".
- press:              Media inquiry, partnership pitch, podcast invite,
                      writer asking for a quote.
                      Examples: "Writing for The Boston Globe...";
                      "We'd like to feature MMATF on our podcast".
- unsubscribe:        Opt-out request (newsletter or otherwise).
                      Examples: "Stop emailing me"; "Remove from your list";
                      "unsubscribe".
- spam:               Obvious junk — phishing, pharma keywords, off-topic
                      promotional, mass-marketed BCC lists, gambling, etc.
                      No New England event context.
- unclear:            Genuinely ambiguous OR you're below the confidence
                      threshold. Use sparingly — admin will route manually.
                      Also use this, at confidence 0.9, for a sales pitch to
                      us, or another directory asking us to confirm, claim or
                      buy a listing on THEIR site.

SUB-INTENT (for new_event ONLY — null for other intents):

- single_url:       Exactly one event URL in body, no attachments.
- multi_url:        Two or more distinct event URLs in body.
- free_text:        No URLs, prose description with event details.
- attachment_only:  No URLs, no descriptive prose, only PDF/JPG attachment.
- mixed:            URLs PLUS free-text supplementary details.

CONFIDENCE: 0.0 to 1.0. Use ≥0.85 when the signal is strong and unambiguous.
            Use 0.6–0.85 for plausible but mixed signals. Use <0.6 only when
            the email is genuinely confusing — that triggers admin fallback.

MULTI-INTENT RULE: If the email contains 2+ DISTINCT requests (e.g. a source
suggestion + a new-event URL + a correction in one message), return an
"intents" array with one object per child intent. Cap at 4 entries — if the
email has 5+ intents, return only your top 4 by confidence. The pipeline
will flag the rest for admin.

For each multi-intent child, include any reference clue that identifies
which target the intent points at (ref_url for source_suggestion / new_event,
ref_event_clue for correction / claim_request).`;

/**
 * Build the user prompt with the email's headers + body. Body capped at
 * 3000 chars per spec §C.3 — longer is rarely informative and burns tokens.
 */
export function buildUserPrompt(input: {
  toAddress: string;
  fromAddress: string;
  senderTrustTier: string;
  isReplyToOurThread: boolean;
  attachmentCount: number;
  attachmentTypes: string[];
  subject: string;
  bodyText: string;
}): string {
  const body = (input.bodyText || "").slice(0, 3000);
  const attTypes = input.attachmentTypes.length ? input.attachmentTypes.join(", ") : "(none)";

  return `Classify this inbound email.

${INTENT_TAXONOMY_DOC}

---
RESPONSE FORMAT (return ONE of these two shapes):

Single-intent (most emails):
{
  "intent": "new_event",
  "sub_intent": "single_url",
  "confidence": 0.94,
  "rationale": "one sentence explaining the classification"
}

Multi-intent (when the email has 2+ distinct requests):
{
  "intents": [
    {
      "intent": "source_suggestion",
      "ref_url": "https://example.com/events/",
      "confidence": 0.92,
      "rationale": "..."
    },
    {
      "intent": "new_event",
      "sub_intent": "single_url",
      "ref_url": "https://facebook.com/...",
      "confidence": 0.88,
      "rationale": "..."
    }
  ]
}

---
EMAIL CONTEXT:
to_address: ${input.toAddress}
from_address: ${input.fromAddress}
sender_trust_tier: ${input.senderTrustTier}
is_reply_to_our_thread: ${input.isReplyToOurThread}
attachment_count: ${input.attachmentCount}
attachment_types: ${attTypes}
subject: ${input.subject || "(no subject)"}
body (first 3000 chars):
${body}

JSON response:`;
}
