/**
 * Auto-reply template builder. Each ReplyKind maps to one template that
 * produces the EmailJobMessage shape the queue consumer expects
 * (queue-consumers.ts -> env.EMAIL.send via Cloudflare Email Sending).
 *
 * Templates are intentionally plain — escape user-controlled strings
 * (subject, eventName, url) and convert text newlines to <p>/<br> for
 * the HTML alternative. No framework, no Markdown, no fancy CSS — keeps
 * the deliverability surface area tight.
 *
 * Senders to rate-limited or `unknown` (catch-all) addresses never see
 * a reply — those paths pass replyKind=null upstream and skip this
 * builder entirely.
 */

import type { ReplyKind, ReplyParams } from "./email-handlers/types.js";
import { resolveReplyKind, type InboundFacts } from "./email-handlers/template-assertions.js";
// OPE-431 — one definition of "may this event URL go in an email".
import { isEmailableEventStatus } from "./email-handlers/public-event-url.js";
import { replySubject } from "@takemetothefair/utils";

interface EmailJobMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  from?: string;
  source: string;
}

const SUPPORT_LINE = "If you didn't mean to email us, you can ignore this message.";
const SIGN_OFF = "— Meet Me at the Fair";

/**
 * Multi-event landing-page note (analyst D1 Phase 1, 2026-05-29). When
 * the extractor pulled multiple events off one URL but the submit
 * pipeline only ingested the first as PENDING, surface a paragraph so
 * the sender knows we noticed the others and offers the path to fix.
 * Phase 2 (separate PR) will fan out into N PENDING events.
 *
 * Returns empty string when count <= 0 — caller can append
 * unconditionally without a wrapping guard.
 */
function buildAdditionalEventsNote(params: ReplyParams): string {
  const count =
    typeof params.additionalEventsDetected === "number" ? params.additionalEventsDetected : 0;
  if (count <= 0) return "";
  const names = Array.isArray(params.additionalEventNames)
    ? (params.additionalEventNames as string[])
    : [];
  const sample = names
    .slice(0, 3)
    .map((n) => `"${n}"`)
    .join(", ");
  const tail =
    sample.length > 0
      ? ` We noticed these additional events on the same page: ${sample}${names.length > 3 ? `, and ${names.length - 3} more` : ""}.`
      : "";
  return `\n\nWe also detected ${count} other event${count === 1 ? "" : "s"} on that page that we didn't ingest this time.${tail} If you'd like the others added too, please reply with their names and dates and we'll line them up.`;
}

/**
 * Build the outbound auto-reply for `replyKind`. Throws on null kind —
 * the workflow's send-reply step short-circuits before calling.
 */
export function buildReply(
  kind: Exclude<ReplyKind, null>,
  to: string,
  params: ReplyParams = {}
): EmailJobMessage {
  const subjectIn = (params.subject as string | undefined) ?? "";
  const replySubjectLine = replySubject(subjectIn).slice(0, 200);

  // OPE-771 — refuse to render a template whose factual claim about the inbound
  // is contradicted by the inbound row itself.
  //
  // Placed HERE because every auto-reply passes through this function, so a new
  // send path inherits the check instead of having to remember it. All three
  // historical instances (OPE-453 "you forgot the link", OPE-706 "hasn't been
  // read by a person", OPE-460 "thanks for submitting 6 events") were paths
  // that each did their own thing and each shipped a claim nothing verified.
  //
  // On a violation we substitute an ALREADY-APPROVED sibling template, never
  // silence and never new copy. `violations` rides on the returned job so the
  // caller can record the fault; a substitution that nobody could see would be
  // its own silent failure.
  const resolved = resolveReplyKind(kind, (params.assertionFacts as InboundFacts) ?? {});
  const effectiveKind = resolved.kind as Exclude<ReplyKind, null>;

  const baseText = renderText(effectiveKind, params);
  // OPE-720 — before the stale note and the widget, so the sign-off lands last.
  const withFanoutNote = appendFanoutTopicsNote(baseText, params);
  // OPE-458 scope 2 — before the widget, so the sign-off still lands last.
  const withStaleNote = appendStaleSourceNote(withFanoutNote, params);
  // Phase D.3 widget: append a "was this what you wanted?" block when
  // the workflow's send-reply step issued a receipt-moment token.
  const text = appendReceiptWidget(withStaleNote, params);
  const html = `<p>${escapeHtml(text).replace(/\n\n/g, "</p><p>").replace(/\n/g, "<br>")}</p>`;

  return {
    to,
    subject: replySubjectLine,
    text,
    html,
    // The ledger records what was actually SENT, not what was asked for.
    source: `email:${effectiveKind}`,
    ...(resolved.violations.length > 0
      ? {
          assertionViolations: resolved.violations,
          assertionSubstituted: resolved.substituted,
          requestedKind: kind,
        }
      : {}),
  };
}

/**
 * OPE-720 — say out loud that the message covered more than this reply answers.
 *
 * A multi-intent email now draws exactly ONE reply, chosen by
 * FANOUT_REPLY_RANK. Without this note that reply would be correct about its own
 * topic and silently mute about the rest: Emma Welford both corrected a listing
 * and asked to claim it, and a bare `correction-ack` would leave the claim
 * looking ignored.
 *
 * Applied to every reply kind rather than written into each one, for the same
 * reason as the stale-source note: the observation is about the MESSAGE, not the
 * intent, and is equally true whichever child ended up answering.
 *
 * It names the other topics and says they are being handled — it does not
 * promise an outcome for them, because this reply's sender has no idea what the
 * sibling handlers decided.
 */
function appendFanoutTopicsNote(baseText: string, params: ReplyParams): string {
  const raw = params.fanoutOtherIntents;
  if (!Array.isArray(raw) || raw.length === 0) return baseText;
  const labels = raw
    .filter((i): i is string => typeof i === "string" && i.length > 0)
    .map((i) => FANOUT_INTENT_LABELS[i] ?? null)
    .filter((l): l is string => l !== null);
  if (labels.length === 0) return baseText;

  const unique = [...new Set(labels)];
  const list =
    unique.length === 1
      ? unique[0]
      : `${unique.slice(0, -1).join(", ")} and ${unique[unique.length - 1]}`;
  const note =
    `\n\nYour message covered more than one thing — we also read it as ${list}. ` +
    `That part is being handled separately, so you may hear from us again about it. ` +
    `We're sending one reply rather than one per topic.`;

  const splitIdx = baseText.lastIndexOf("\n— ");
  if (splitIdx === -1) return `${baseText}${note}`;
  return `${baseText.slice(0, splitIdx)}${note}${baseText.slice(splitIdx)}`;
}

/**
 * Sender-facing wording for a routed intent. Deliberately plain English — the
 * raw enum values (`claim_request`, `source_suggestion`) are internal routing
 * vocabulary and mean nothing to the person reading the email.
 *
 * An intent absent from this map is omitted from the note rather than printed
 * raw: `spam` and `unclear` are triage states, and telling a sender we also read
 * their message as spam would be worse than saying nothing.
 */
const FANOUT_INTENT_LABELS: Record<string, string> = {
  new_event: "an event submission",
  submit: "an event submission",
  correction: "a correction to a listing",
  claim_request: "a request to claim a listing",
  vendor_inquiry: "a vendor question",
  event_question: "a question about an event",
  source_suggestion: "a suggestion for a source to follow",
  promoter_onboarding: "a question about listing your events",
  press: "a press inquiry",
  support: "a general question",
  unsubscribe: "an unsubscribe request",
  newsletter_subscribe: "a newsletter sign-up",
  problem_report: "a report of something wrong on the site",
  photo_intake: "photos for a listing",
};

/**
 * OPE-458 scope 2 — tell the sender their SOURCE looks stale, not just that
 * their events landed in the past.
 *
 * Applied to every reply kind rather than written into each one, because the
 * observation is about the page they sent us and is equally true whether we
 * created one event, several, or none.
 *
 * Says what we saw and asks; it does not assert the page is abandoned. We read
 * one page once, and the organizer may simply publish late. And it never
 * proposes a corrected year — if the page does not say 2026, guessing 2026 is
 * the fabrication OPE-433 and this ticket both forbid.
 */
function appendStaleSourceNote(baseText: string, params: ReplyParams): string {
  const domains = params.staleSourceDomains;
  if (!Array.isArray(domains) || domains.length === 0) return baseText;
  const list = domains.filter((d): d is string => typeof d === "string" && d.length > 0);
  if (list.length === 0) return baseText;

  const subject =
    list.length === 1 ? list[0] : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
  const note =
    `\n\nOne thing worth flagging: every date we could read from ${subject} has already ` +
    `passed, which usually means the page hasn't been updated for this year rather than ` +
    `that the events are over. We've held these for a human to look at instead of ` +
    `publishing them with old dates — and we haven't guessed at new ones. If you have ` +
    `this year's dates, just reply with them and we'll get the listing right.`;

  // Keep the sign-off last, same splice the receipt widget uses.
  const splitIdx = baseText.lastIndexOf("\n— ");
  if (splitIdx === -1) return `${baseText}${note}`;
  return `${baseText.slice(0, splitIdx)}${note}${baseText.slice(splitIdx)}`;
}

function appendReceiptWidget(baseText: string, params: ReplyParams): string {
  const correctUrl = params.feedbackCorrectUrl as string | undefined;
  const wrongIntentUrl = params.feedbackWrongIntentUrl as string | undefined;
  const cancelUrl = params.feedbackCancelUrl as string | undefined;
  if (!correctUrl && !wrongIntentUrl && !cancelUrl) return baseText;

  const widget = [
    "",
    "Was this what you wanted?",
    correctUrl ? `  ✅ Yes, that's right: ${correctUrl}` : null,
    wrongIntentUrl ? `  ✏️ I meant something else: ${wrongIntentUrl}` : null,
    cancelUrl ? `  ❌ Cancel — don't add this: ${cancelUrl}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  // Insert before the SIGN_OFF if present so the sign-off stays last.
  // Splice on the last occurrence of "\n— " (the dash starting the
  // sign-off line) — robust against future template tweaks.
  const splitIdx = baseText.lastIndexOf("\n— ");
  if (splitIdx === -1) {
    return `${baseText}\n${widget}`;
  }
  return `${baseText.slice(0, splitIdx)}\n${widget}${baseText.slice(splitIdx)}`;
}

function renderText(kind: Exclude<ReplyKind, null>, params: ReplyParams): string {
  switch (kind) {
    case "ok": {
      const eventName = (params.eventName as string | undefined) ?? "your event";
      // OPE-68 — outcome-aware attachment copy. When the poster/PDF actually
      // produced this event, say so; when there were attachments but this
      // event came from the body/URL, keep a soft "reply if we missed
      // anything on the flyer" line instead of the old "we don't process
      // attachments yet" placeholder.
      const attachmentEventsCreated = Number(params.attachmentEventsCreated ?? 0);
      const hasAttachments = !!params.hasAttachments;
      const attachmentNote =
        attachmentEventsCreated > 0
          ? "\n\nWe read the poster/PDF you attached and pulled the event details straight from it — please double-check the listing once it's approved and reply if anything needs fixing."
          : hasAttachments
            ? "\n\nNote: if your flyer image or PDF had details we couldn't read, just reply with them (or a link) and we'll update the listing."
            : "";
      const multiEventNote = buildAdditionalEventsNote(params);
      return `Thanks for submitting "${eventName}" to Meet Me at the Fair!

Your submission is being reviewed by our team. Approved events typically appear within 24 hours.${attachmentNote}${multiEventNote}

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    // B3: MEDIUM confidence — extractor pulled an event but flagged
    // some critical fields as uncertain. PENDING event was still created
    // (admin reviews like normal), but the sender is invited to reply
    // with the unsure fields to speed up the review.
    case "ok-medium": {
      const eventName = (params.eventName as string | undefined) ?? "your event";
      const unsure = (params.unsureFields as string | undefined) ?? "";
      const unsureClause = unsure ? ` — specifically the ${unsure}` : "";
      const correctionFormUrl = (params.correctionFormUrl as string | undefined) ?? "";
      // When the extracted name itself is in the unsure list, don't quote
      // it — quoting a dubious value back to the sender reads as "we're
      // confident about this name even though we just said it's unsure"
      // (e.g. AI extracted "Next Business Meeting" from a club homepage
      // and listed event_name among the unsure fields, the original
      // template said: "Thanks for submitting \"Next Business Meeting\"
      // … the event name was hard to pin down"). Generic phrasing avoids
      // the contradiction.
      const nameIsUnsure = isNameUnsure(unsure);
      const opening = nameIsUnsure
        ? `Thanks for emailing Meet Me at the Fair about your event submission!`
        : `Thanks for submitting "${eventName}" to Meet Me at the Fair!`;
      // PR-N B4: when a correction form URL is available, prefer it to
      // the "reply with corrections" prose ask — much higher completion
      // rate than free-text-reply correction.
      const correctionAsk = correctionFormUrl
        ? `If you can correct anything we missed, use this form (link valid for 30 days):\n${correctionFormUrl}`
        : `If you can reply with anything we missed, it'll speed up the review.`;
      return `${opening}

We've captured your submission and our team will review it within 24 hours. A couple of details were a little hard to pin down${unsureClause}. ${correctionAsk}

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    // B1: multi-URL submission. Workflow fanned out across N URLs and
    // produced one reply summarizing all outcomes. resultsText is a
    // newline-joined block built by the workflow (kept as a single
    // string in replyParams to satisfy the JSON-serializable-primitive
    // constraint on HandlerResult.replyParams).
    case "ok-multi": {
      const count = Number(params.eventCount ?? 0);
      const resultsText = (params.resultsText as string | undefined) ?? "";
      // OPE-1894 (John, 2026-12-23) — name the links the cap skipped. Approved
      // wording, verbatim.
      const skipped = ((params.skippedLinksText as string | undefined) ?? "")
        .split("\n")
        .filter(Boolean);
      const overflowLine = skipped.length
        ? `\n\nNote: your email had ${Number(params.linksTotal)} links and we read ${Number(params.linksRead)} of them. We didn't open these:\n${skipped.map((u) => `• ${u}`).join("\n")}\nReply with any of them on their own and we'll handle those too.`
        : "";
      // OPE-460 scope 4 — only promise a review when there is something to
      // review. `count` is now events that landed (created + already-exists,
      // see countOutcomes), so a submission where every source failed reports 0
      // — and following that with "our team will review pending submissions
      // within 24 hours" would promise work on nothing.
      //
      // Removing a line that does not apply, not new copy. Also worth not
      // adding a second unmet 24-hour promise while /suggest-event's own is
      // standing at 0-of-6 met.
      const reviewLine =
        count > 0 ? "\n\nOur team will review pending submissions within 24 hours." : "";
      // OPE-460 (John, 2026-10-04) — when every source failed, `count` is 0 and
      // "Thanks for submitting 0 events" was accurate but read badly. Approved
      // headline, verbatim.
      const headline =
        count > 0
          ? `Thanks for submitting ${count} event${count === 1 ? "" : "s"} to Meet Me at the Fair!`
          : "We couldn't read any of the links you sent.";
      return `${headline}

${resultsText}${reviewLine}${overflowLine}

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    // B3: LOW confidence — extractor pulled a minimal event but most
    // critical fields are uncertain. PENDING event still created, but
    // the sender's reply (with date + venue + name) is essentially
    // required for the event to be useful.
    case "ok-low": {
      const eventName = (params.eventName as string | undefined) ?? "your event";
      const unsure = (params.unsureFields as string | undefined) ?? "";
      const unsureClause = unsure ? ` (we're not yet confident about: ${unsure})` : "";
      const correctionFormUrl = (params.correctionFormUrl as string | undefined) ?? "";
      // Same rule as ok-medium: don't quote a name we flagged as unsure.
      const nameIsUnsure = isNameUnsure(unsure);
      const opening = nameIsUnsure
        ? `Thanks for emailing Meet Me at the Fair!`
        : `Thanks for emailing Meet Me at the Fair about "${eventName}"!`;
      // PR-N B4: prefer the form when available. The prose ask stays as
      // the fallback (workflow may fail to issue the token; the reply
      // still needs to ask for corrections in that case).
      const correctionAsk = correctionFormUrl
        ? `Please fill in the missing details using this form (link valid for 30 days):\n${correctionFormUrl}`
        : `Please reply with the date(s), venue name + address, and a short description of the event.`;
      return `${opening}

We captured the basics${unsureClause}, but to make sure your event shows up correctly we need a few more details. ${correctionAsk} Our team will review and publish once we have what we need.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    // OPE-185 — event DRAFTED from the email body prose (URL-less forwarded
    // submission, or an un-fetchable URL). Distinct low-confidence copy per the
    // OPE-6 STOP-gate: the event is PENDING and will be reviewed before publishing.
    // Copy approved by John 2026-07-13.
    case "ok-low-body-extract": {
      return `Thanks — we've drafted an event listing from the details in your message. Our team will review it before it's published, so keep an eye out. If anything looks off, just reply and let us know.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    // Cohort 2 (2026-06-01) MEDIUM-confidence dedup hit. New PENDING
    // event was created and tagged with possible_duplicate_of, but the
    // sender is told it MAY be a duplicate. The operator's admin queue
    // surfaces the candidate inline with a one-click merge button —
    // they confirm or reject. Distinct from "already-exists" (HIGH
    // dedup: no new event created) and from "ok-medium" (low field
    // confidence, non-duplicate).
    case "ok-medium-dup": {
      const eventName = (params.eventName as string | undefined) ?? "your event";
      const candidateName = (params.candidateName as string | undefined) ?? "an existing event";
      const candidateUrl = (params.candidateUrl as string | undefined) ?? "";
      const candidateLine = candidateUrl
        ? `  ${candidateName}\n  ${candidateUrl}`
        : `  ${candidateName}`;
      return `Thanks for submitting "${eventName}" to Meet Me at the Fair!

We've captured your submission, but it might be the same event as one already on our site:

${candidateLine}

Our team will compare them within 24 hours and either merge yours with the existing listing or publish it as a separate event. If you're sure they're different, just reply with a quick note (different organizer, different town, etc.) and we'll publish yours separately.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "no-url": {
      const hasAttachments = !!params.hasAttachments;
      // OPE-68 — softer, outcome-aware copy: we DID try to read any flyer/PDF;
      // if we couldn't, ask for the details or a link rather than implying we
      // ignore attachments outright.
      const attachmentNote = hasAttachments
        ? "If your event details were only in an attached flyer or PDF that we couldn't read, please reply with the date and location (or a link) and we'll take it from there.\n\n"
        : "";
      return `Thanks for emailing Meet Me at the Fair!

We couldn't find a link to the event in your message. To submit an event, please reply with a URL to the event's official page (a fair website, ticket page, or social media post all work).

${attachmentNote}${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "unfetchable-url": {
      // OPE-453. Same rule the `empty-message` copy below is built on: say what
      // we OBSERVED, not what they did.
      //
      // `no-url` says "we couldn't find a link in your message." When a URL is
      // sitting in `inbound_emails.parsed_url`, that sentence is false, and it
      // is false in the direction that blames the sender for our failure.
      //
      // OPE-1316 — split by what actually happened to the link, per John's
      // 2026-11-03 ruling (texts B and C verbatim, closing "If you didn't mean
      // to email us…" line removed: everyone here sent us a link on purpose).
      // `linkOutcome` is set by the branch that observed it (link-reply.ts):
      //   fetched-no-event → B. The row is flagged for review in the same
      //                      pass, which is what makes "a person will take a
      //                      look" true.
      //   fetch-failed     → C. The cause sentence names a shortener only when
      //                      one was detected.
      //   unset            → the link was never fetched (the GH #244 free-text
      //                      override). Neither B nor C is true there, so the
      //                      pre-ruling copy stays until that case is ruled on.
      const tried = typeof params.attemptedUrl === "string" ? params.attemptedUrl : null;
      const triedLine = tried ? `The link we tried was:\n  ${tried}\n\n` : "";
      if (params.linkOutcome === "fetched-no-event") {
        return `Thanks for emailing Meet Me at the Fair!

We opened the page you sent but couldn't pick out the event details from it automatically. A person on our side will take a look.

${triedLine}If it's quicker, reply with the event's name, dates and town in a line of text and we'll add it from that.

${SIGN_OFF}`;
      }
      if (params.linkOutcome === "fetch-failed") {
        const cause =
          typeof params.causeSentence === "string"
            ? params.causeSentence
            : "The site didn't let our reader in.";
        return `Thanks for emailing Meet Me at the Fair!

We found a link in your message but couldn't open it. ${cause}

${triedLine}If you can, reply with the event's own page — the fair's website, a ticket page, or the organizer's post — or just the event's name, dates and town in a line of text.

${SIGN_OFF}`;
      }
      return `Thanks for emailing Meet Me at the Fair!

We found a link in your message but couldn't read the event details from it — some links (shorteners, redirects, and pages that need JavaScript) don't open for us.

${triedLine}If you can, reply with the event's own page — the fair's website, a ticket page, or the organizer's post — and we'll take it from there. The date and town in a plain sentence works too.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "ai-answer-link": {
      // OPE-1591 — text approved by John 2026-11-08, option 1, "as written".
      // The "may already list" paragraph appears only on a text match, and says
      // "may" because a text match is weaker than reply A's exact link match.
      const matchedName =
        typeof params.textMatchedEventName === "string" ? params.textMatchedEventName : null;
      const matchedUrl =
        typeof params.textMatchedEventUrl === "string" ? params.textMatchedEventUrl : null;
      const maybeListed =
        matchedName && matchedUrl
          ? `It looks like we may already list this one: ${matchedName}\n  ${matchedUrl}\n\n`
          : "";
      return `Thanks for emailing Meet Me at the Fair!

${maybeListed}That link is a Google AI answer, so we can't see the organizer's page from it, and we don't use AI answers as a source.

If you can, reply with the organizer's own website or Facebook event, or just the event's name, dates and town in a line of text.

${SIGN_OFF}`;
    }
    case "already-listed-link": {
      // OPE-1316 reply A, approved 2026-11-03 (closing line removed). Reached
      // only on an EXACT link match against a public event's source_url
      // (link-reply.ts) — never on a text match, which named the wrong fair on
      // de188d66.
      const name = String(params.listedEventName ?? "");
      const dates = String(params.listedEventDates ?? "");
      const url = String(params.listedEventUrl ?? "");
      const heading = dates ? `${name} — ${dates}` : name;
      return `Thanks for emailing Meet Me at the Fair!

That event is already listed with us:
  ${heading}
  ${url}

If anything there is wrong or out of date, or you have dates for a new year, just reply to this email and we'll update it.

${SIGN_OFF}`;
    }
    case "empty-message": {
      // OPE-407. Two rules govern this copy, both learned from the case that
      // produced it:
      //
      //   1. Say what we OBSERVED, not what they did. The sender's phone failed
      //      to attach the photo; a stranger reading "you forgot to attach
      //      something" has been told they made a mistake we cannot actually
      //      verify they made. "arrived with nothing in it" is true either way.
      //   2. Name the count when it is a batch, so six failed sends read as one
      //      event to fix rather than one they might dismiss as a fluke.
      const count = Number(params.emptyCount ?? 1);
      const opening =
        count > 1
          ? `We received ${count} emails from you in the last few minutes, and each one arrived with nothing in it — no attachment, no text, no subject.`
          : `Your email arrived with nothing in it — no attachment, no text, no subject.`;
      const advice =
        count > 1
          ? "If you were sending photos, they did not make it out of your mail app. Sending them again — a couple at a time, and waiting for each to finish uploading before hitting send — usually does it."
          : "If you were sending a photo or a flyer, it did not attach. Sending it again usually works; waiting for the upload to finish before hitting send helps if you are on a phone.";
      return `Thanks for emailing Meet Me at the Fair!

${opening}

${advice}

If you meant to send event details as text, just reply with the event name, date, and location (or a link) and we'll take it from there.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "unrouted-hold-ask": {
      // OPE-357. The rule OPE-327 laid down: when we cannot place an email, the
      // answer must be a QUESTION, never a terminal "we could not understand
      // your message". A stranger who wrote to us for the first time and got a
      // dead end has no way to know a single missing word was the problem.
      //
      // Deliberately does NOT name our internal routing, projects, or the fact
      // that a router failed — that is our plumbing, not their concern. It asks
      // the one thing that unblocks them.
      return `Thanks for emailing Meet Me at the Fair!

We want to make sure this reaches the right place, and your message did not mention which fair or event it is about.

Could you reply with the name of the fair or event (and the town, if you know it)? If you were sending photos, a link, or vendor details, just reply to this email and include them again — everything you already sent is saved and waiting.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    // OPE-1505 Ask 4 — copy approved by John, 2026-11-10. Trusted senders only.
    case "trusted-listing-match": {
      const applied = params.appliedFields as string | undefined;
      const outcome = [
        ...(applied ? [`We filled in these empty fields from the email: ${applied}.`] : []),
        ...(params.staged ? ["The rest is queued for review in the admin inbox."] : []),
      ].join("\n");
      return `Thanks for emailing Meet Me at the Fair!

This matches our listing for ${params.eventName as string}: ${params.eventUrl as string}
${outcome ? `\n${outcome}\n` : ""}
Nothing on the listing that already had a value was changed.

${SIGN_OFF}`;
    }
    case "trusted-no-match": {
      return `Thanks for emailing Meet Me at the Fair!

We couldn't match this to a listing we have, and couldn't read enough from it to draft a new one. It's saved in the admin inbox for a manual look.

${SIGN_OFF}`;
    }
    case "no-url-prose-failed": {
      // Used when classifier said free_text (no URL) AND extractor ran on
      // the body AND the result didn't carry enough fields. The user did
      // include details; the soft ask is "give us the structured fields"
      // rather than the dismissive "please send a link." See GH #244.
      const hasAttachments = !!params.hasAttachments;
      // OPE-68 — outcome-aware: we tried to read the flyer/PDF; if some detail
      // was only there and unreadable, ask for the structured fields.
      const attachmentNote = hasAttachments
        ? "If some details were only in an attached flyer or PDF we couldn't read, reply with the event name, date, and location (or a link) and we'll add it.\n\n"
        : "";
      return `Thanks for emailing Meet Me at the Fair!

We received your event details but couldn't reliably pull out the key fields. Could you reply with the event name, start date, and location (venue or address)? If there's an official page for the event — a Facebook event, ticket site, or organizer page — a link works too.

${attachmentNote}${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "extract-failed": {
      const url = (params.url as string | undefined) ?? "the page you linked";
      return `Thanks for emailing Meet Me at the Fair!

We couldn't extract event details from ${url}. Our team has been notified and will review it manually. If you have a different link with clearer event details (date, location, hours), feel free to reply with it.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "submit-failed": {
      return `Thanks for emailing Meet Me at the Fair!

We received your event submission but ran into a problem saving it. Our team has been notified and will follow up if needed.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "sweep-exceeded": {
      const url = (params.url as string | undefined) ?? "the page you linked";
      return `Thanks for emailing Meet Me at the Fair!

We tried multiple times to process your submission for ${url} but ran into the same problem each time. Our team has been notified and will review it manually — you don't need to do anything. If you have a different link with clearer event details (date, location, hours), feel free to reply with it.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "submission-approved": {
      // Fires when admin transitions a submitter-attributed event from
      // PENDING/TENTATIVE → APPROVED. Generic phrasing about edits ("some
      // details may have been adjusted during review") covers the common
      // case where admin fixed dates/venue before approving, without
      // committing to specifics.
      const eventName = (params.eventName as string | undefined) ?? "your event";
      const eventUrl = (params.eventUrl as string | undefined) ?? null;
      const urlLine = eventUrl ? `\n\nSee the live listing: ${eventUrl}\n` : "";
      return `Good news — ${eventName} has been approved and is now live on Meet Me at the Fair.${urlLine}

We've reviewed and approved your submission. Some details may have been adjusted during review; please check the listing and reply to this thread if anything needs correction.

Thanks for helping us keep the directory current.

${SIGN_OFF}`;
    }
    case "already-exists": {
      // The dedup endpoint can match by exact source_url OR by name+date
      // similarity ≥0.85 within ±7 days. Reply branches on the matched
      // event's status:
      //  - APPROVED / CONFIRMED / lifecycle-public → show the public URL
      //  - PENDING / REJECTED / TENTATIVE / etc.  → suppress URL (it
      //    would 404 — /events/[slug] gates on isPublicEventStatus).
      //    Sender still gets a clear "already in our system" ack with
      //    the same corrections invitation.
      const eventName = (params.eventName as string | undefined) ?? "this event";
      const eventUrl = (params.eventUrl as string | undefined) ?? null;
      const existingStatus = (params.existingEventStatus as string | undefined) ?? "";
      // OPE-431 — this check predates the ticket and was correct here; it was
      // the two ok-multi renderers in the workflow that lacked it. Routed
      // through the shared helper now so all three share ONE definition and a
      // fourth caller can't reintroduce the gap.
      const isPubliclyVisible = isEmailableEventStatus(existingStatus);
      const urlLine =
        eventUrl && isPubliclyVisible ? `\n\nYou can see our listing here: ${eventUrl}\n` : "";
      const reviewLine = !isPubliclyVisible
        ? "\n\nIt's currently in review and will go live within 24 hours of approval — we'll email you again when it does.\n"
        : "";
      return `Thanks for emailing Meet Me at the Fair!

Good news — we already have ${eventName} in our directory.${urlLine}${reviewLine}

If you noticed something missing or out of date, please reply to this thread with the correction and our team will take a look.

${SIGN_OFF}`;
    }
    case "correction-ack": {
      // OPE-1134 — ⚠️ PROPOSED COPY, awaiting John's approval on the ticket.
      // Since OPE-766 this sends on ARRIVAL, so "reviewed shortly" was a promise
      // with nothing behind it. What stays is only what a row can prove: it was
      // recorded. "If we need more detail, we'll reply" is kept because the
      // correction lane has a real needs-more-info reply (correction-needs-info).
      return `Thanks for letting us know!

We've recorded your correction request. This is an automatic reply — it hasn't been read by a person yet. If we need more detail, we'll reply to this email.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "vendor-inquiry-ack": {
      // OPE-1134 — ⚠️ PROPOSED COPY, awaiting John's approval. New: a vendor
      // asking how to take part got the bug-report support-ack. Every pointer
      // here is checked against the live site: event pages carry the
      // organizer's application link where we have it, and vendor pages show
      // "Claim this free listing". No promise of a human reply (OPE-367).
      return `Thanks for writing to Meet Me at the Fair.

We've received your message and logged it. This is an automatic reply — it hasn't been read by a person yet.

In the meantime, two things that often answer vendor questions:
- Each fair runs its own vendor applications. Where we have the organizer's application link, it's on that event's page on our site.
- If your business is listed with us, you can claim the listing for free and keep it up to date yourself — find it at https://meetmeatthefair.com/vendors and look for "Claim this free listing".

You can reply to this email; it reaches the same place.

${SIGN_OFF}`;
    }
    case "claim-request-ack": {
      // OPE-1134 — ⚠️ PROPOSED COPY, awaiting John's approval. New: a claim
      // request was answered "we've recorded your correction request".
      return `Thanks for writing to Meet Me at the Fair.

We've received your request about a listing and logged it. This is an automatic reply — it hasn't been read by a person yet.

You can claim a business listing for free yourself from its page on our site — look for "Claim this free listing". If you've tried that and something went wrong, reply to this email with the listing's link and what happened; it reaches the same place.

${SIGN_OFF}`;
    }
    // OPE-1615 — the fallback after every classifier retry failed reuses the
    // approved support-ack copy verbatim; no new wording (John's ruling).
    case "ack-after-classifier-failure":
    case "support-ack": {
      // OPE-367 (R3) — copy approved by John 2026-08-13, submission pointer
      // dropped on his call.
      //
      // The previous version made a promise nothing kept ("our team will get
      // back to you soon") and gave event-submission instructions to everyone —
      // including Katie, who was reporting that our signup page was unusable on
      // her phone. Compliant, purposeful, and useless to the recipient.
      //
      // What is deliberately ABSENT, and must stay absent until it is true:
      //
      //  - No promise of a human reply. R1 (OPE-365) now opens a
      //    `support_obligations` row, but measured 2026-08-13 that queue held
      //    20 open at a 21-day average against 2 answered. The record exists;
      //    the draining does not. Promising a response would rebuild the exact
      //    defect this rewrite removes, one layer deeper. When the queue is
      //    actually drained, this copy can be upgraded — and should be.
      //  - No submission instructions. They were the only concrete advice and
      //    were irrelevant to the intent that matters most here.
      //
      // NOT branched on `classified_sub_intent`: it is NULL on 100% of support
      // emails (26/26, checked in prod). Branching on it would have produced
      // code that looks intent-aware and behaves identically for everyone.
      //
      // "You can reply to this email" is true in the direction that matters —
      // EMAIL_REPLY_ENABLED gates US replying OUT, not the customer replying
      // IN; an inbound reply arrives and is logged like any other message. It
      // deliberately stops short of implying a response will follow.
      return `Thanks for writing to Meet Me at the Fair.

We've received your message and logged it. This is an automatic reply — it hasn't been read by a person yet.

If you're reporting something that isn't working, it helps to know which page you were on and what device you were using. You can reply to this email; it reaches the same place.

${SIGN_OFF}`;
    }
    case "thread-reply-ack": {
      // OPE-706 — copy approved by John 2026-08-31, verbatim, in the ruling
      // comment. Do NOT edit it without a fresh approval.
      //
      // Why this wording, so it is not "improved" back into the defect:
      //
      //  - Every clause is checkable against a row: the mail arrived, it is
      //    threaded, and an obligation exists against the same conversation.
      //  - THE READING-STATE CLAIM IS GONE, DELIBERATELY. "It hasn't been read
      //    by a person yet" is the actual defect; no rewording of that sentence
      //    survives contact with a thread where someone plainly has read them.
      //    Do not reintroduce a variant of it.
      //  - No promise about WHEN. Per OPE-367: do not promise what nothing
      //    keeps. That constraint has not changed just because a human is in
      //    the thread — the support-obligations queue is still not drained.
      return `Thanks for writing back.

This is an automatic note to confirm your reply reached us — there's no need to send it again. It's attached to your existing thread, and it's gone to the person you've been corresponding with.

${SIGN_OFF}`;
    }
    case "problem-report-ack": {
      // UR1 Phase 1 (2026-06-04). Sent in response to anything landing on
      // report@ / feedback@. Intentionally short — we don't want to
      // imply a manual response is coming on every report; the operator
      // only replies when there's something to communicate back.
      return `Thanks for letting us know — we've logged your report.

If your report coincided with a site outage, it's been flagged HIGH priority and the technical team has been alerted. Otherwise we'll review it and act on what you've described; we may reply directly if we need more detail.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "press-ack": {
      // OPE-1134 — ⚠️ PROPOSED COPY, awaiting John's approval. "A team member
      // will follow up shortly with media materials" was false: `press` has no
      // handler that sends materials (OPE-761).
      return `Thanks for your interest in Meet Me at the Fair!

We've received your message and logged it. This is an automatic reply — it hasn't been read by a person yet. If your inquiry is time-sensitive, please reply with your deadline.

${SIGN_OFF}`;
    }
    // OPE-202 — photo-intake acks. photoCount + eventHint come from the
    // photo_intake handler; the EXIF tip is on both so senders learn to send
    // full-size attachments (GPS + timestamp survive) for the fair-resolver.
    case "photo-intake-ack": {
      const n = Number(params.photoCount ?? 0);
      const hint = (params.eventHint as string | undefined) ?? "";
      const noun = n === 1 ? "photo" : "photos";
      const hintLine = hint ? `\n\nWe noted the event hint "${hint}" from your address.` : "";

      // OPE-1705 slice 3 — only business cards, matched with no fair. Said as
      // what happened, so the copy never promises a fair match that is not
      // coming ("we'll match them to the fair").
      if (params.cardsOnly === true) {
        const matched = Number(params.cardsMatched ?? 0);
        const created = Number(params.cardsCreated ?? 0);
        const proposed = Number(params.cardsProposed ?? 0);
        const cardNames = Array.isArray(params.cardVendorNames)
          ? (params.cardVendorNames as string[])
          : [];
        const lines: string[] = [];
        if (matched > 0) lines.push(`${matched} matched an existing vendor`);
        if (created > 0) lines.push(`${created} added as a new vendor`);
        if (proposed > 0) lines.push(`${proposed} kept for review`);
        const namesLine = cardNames.length ? `\n\nVendors: ${cardNames.join(", ")}` : "";
        return `Thanks — we received ${n} ${noun} for Meet Me at the Fair and read ${n === 1 ? "it" : "them"} as business card${n === 1 ? "" : "s"}, not tied to any fair.

Result: ${lines.length ? lines.join("; ") : "kept for review"}.${namesLine}

Contact details from a card (email, phone, name) are never published on their own — each one waits for review. The card image itself is never shown on the site.${hintLine}

${SUPPORT_LINE}

${SIGN_OFF}`;
      }

      // OPE-203 — the resolver names the fair. Absent on a pre-OPE-203 ack (or
      // any future caller that doesn't resolve), so fall back to the original
      // "we'll match them" copy rather than printing "matched to undefined".
      const matchedName = (params.resolvedEventName as string | undefined) ?? "";
      if (!matchedName) {
        return `Thanks — we received ${n} ${noun} for Meet Me at the Fair.${hintLine}

We'll match them to the fair and get to work; you'll hear back with a summary of what we did.

Tip: for best results, send photos at ACTUAL/FULL size as attachments (not resized or inline) — that preserves the location + timestamp we use to identify which fair they're from.

${SUPPORT_LINE}

${SIGN_OFF}`;
      }

      const method = params.matchMethod === "override" ? "you named it" : "location + timestamp";
      const date = (params.matchedDate as string | undefined) ?? "";
      const venue = (params.venueName as string | undefined) ?? "";
      const dist = params.distanceMiles;
      const whereLine =
        venue && dist !== null && dist !== undefined
          ? `\nVenue:   ${venue} (${dist} mi from where the ${noun} were taken)`
          : venue
            ? `\nVenue:   ${venue}`
            : "";
      const dateLine = date ? `\nDate:    ${date}` : "";

      // OPE-204 Milestone A — report what the vision pass staged, if it ran.
      const staged = Number(params.boothsStaged ?? 0);
      const names = Array.isArray(params.boothNames) ? (params.boothNames as string[]) : [];

      // OPE-205 §1 — itemize the booths that were actually WRITTEN.
      //
      // The handler has been sending these four fields since OPE-204 Milestone
      // B landed, and this builder dropped every one of them. That is a
      // producer/consumer gap of the kind that costs nothing while a flag is
      // off and lies the moment it flips: the old copy said flatly "nothing has
      // been added to the site yet", which is true only while
      // PHOTO_AUTOWRITE_ENABLED is "false". Turn the gate on and the same
      // sentence would go out beside vendors this run had just created.
      //
      // So the claim is now derived from what happened rather than asserted.
      const autoCreated = Number(params.autoCreated ?? 0);
      const autoLinked = Number(params.autoLinked ?? 0);
      const autoFailed = Number(params.autoFailed ?? 0);
      const autoNames = Array.isArray(params.autoWrittenNames)
        ? (params.autoWrittenNames as string[])
        : [];
      const autoTotal = autoCreated + autoLinked;

      const spotted = staged + autoTotal;
      const spottedNames = [...autoNames, ...names];

      const addedParts: string[] = [];
      if (autoCreated > 0) {
        addedParts.push(`${autoCreated} new vendor${autoCreated === 1 ? "" : "s"} added`);
      }
      if (autoLinked > 0) {
        // "already existed, now linked" and "already linked" are one line on
        // purpose: from the sender's side both mean "that booth is on the
        // fair's page now", and splitting them would ask John to care about an
        // internal distinction to read his own reply.
        addedParts.push(
          `${autoLinked} existing vendor${autoLinked === 1 ? "" : "s"} linked to this fair`
        );
      }

      const boothParts: string[] = [];
      if (spotted > 0) {
        boothParts.push(
          `We spotted ${spotted} booth${spotted === 1 ? "" : "s"}${
            spottedNames.length > 0 ? `: ${spottedNames.join(", ")}` : ""
          }.`
        );
      }
      if (addedParts.length > 0) boothParts.push(`${addedParts.join(", ")}.`);
      if (staged > 0) {
        boothParts.push(
          `${autoTotal > 0 ? `${staged} more ${staged === 1 ? "is" : "are"}` : `${staged === 1 ? "This is" : "These are"}`} held for review — not added yet.`
        );
      }
      // Failures are REPORTED, never swallowed. A booth we recognised and then
      // failed to write is the case most worth hearing about, because it looks
      // identical to "not recognised" from the outside.
      if (autoFailed > 0) {
        boothParts.push(
          `${autoFailed} booth${autoFailed === 1 ? "" : "s"} could not be saved — we have kept ${autoFailed === 1 ? "it" : "them"} and will look.`
        );
      }
      // OPE-205 §1 — the "couldn't identify" bucket.
      //
      // The ticket also asks for the photo itself to come BACK attached. The
      // outbound rail cannot do that: Cloudflare's send path here carries text
      // and HTML only, with no attachment support (the attachment handling in
      // this file is all INBOUND-facing). Saying the count is the half that is
      // buildable today; re-attaching needs an outbound-attachment capability
      // that does not exist and is called out in the AGENT DONE note rather
      // than quietly dropped.
      const unidentified = Number(params.photosUnidentified ?? 0);
      if (unidentified > 0) {
        boothParts.push(
          `We could not make out ${unidentified} photo${unidentified === 1 ? "" : "s"} — if ${unidentified === 1 ? "it was a booth" : "those were booths"}, reply with the name and we will add ${unidentified === 1 ? "it" : "them"}.`
        );
      }

      const boothLine = boothParts.length > 0 ? `\n\n${boothParts.join(" ")}` : "";

      // OPE-403 — say what happened to the PHOTOS, not just which fair we
      // matched. This reply used to stop after "Matched by:", and a submitter
      // reasonably read that as "they're on the site". On 2026-08-15 that was
      // false five times: the fair was matched correctly and zero photos were
      // stored, because the attach path is gated off.
      //
      // Deliberately makes no promise about WHEN. The row is flagged for review
      // and surfaced by the reconciliation sweep, so "queued for review" is a
      // fact something actually keeps — unlike the support-ack OPE-367 had to
      // rewrite for promising a follow-up nothing tracked. Anything stronger
      // than "queued" would be that same mistake in a new lane.
      const stored = Number(params.photosStored ?? 0);
      const storageBlocked = (params.photosStorageBlocked as string | null | undefined) ?? null;
      const storageLine = storageBlocked
        ? `\n\nNot published yet: ${n === 1 ? "this photo is" : "these photos are"} queued for review and ${n === 1 ? "is" : "are"} not on the site.`
        : stored > 0
          ? `\n\nAdded to the fair's photo gallery: ${stored} ${stored === 1 ? "photo" : "photos"}.`
          : "";

      return `Thanks — we received ${n} ${noun} for Meet Me at the Fair.${hintLine}

Matched to: ${matchedName}${dateLine}${whereLine}
Matched by: ${method}${boothLine}${storageLine}

If that's not the right fair, reply and tell us which one — or resend to photos+<event-slug>@meetmeatthefair.com to name it explicitly.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    // OPE-203 — trusted sender, but we could not pin the fair. Distinct from
    // photo-intake-held (which is about the SENDER not being verified): the
    // photos are fine, we just won't guess which fair they belong to.
    case "photo-intake-unresolved": {
      const n = Number(params.photoCount ?? 0);
      const noun = n === 1 ? "photo" : "photos";
      const ask = (params.holdAsk as string | undefined) ?? "we could not identify the fair";
      const detail = (params.holdDetail as string | undefined) ?? "";
      const detailLine = detail ? `\n\nCandidates we saw: ${detail}.` : "";
      const sawDate = (params.sawDate as string | undefined) ?? "";
      const sawLine = sawDate ? `\n\nWe did read a capture date of ${sawDate}.` : "";

      return `Thanks — we received ${n} ${noun} for Meet Me at the Fair, but we couldn't work out which fair they're from, so we've held them rather than guess.

Why: ${ask}.${detailLine}${sawLine}

To fix it, either:
  1. Reply to this email naming the fair, or
  2. Resend to photos+<event-slug>@meetmeatthefair.com — e.g. photos+fryeburg-fair@meetmeatthefair.com — which names the fair explicitly and skips the guesswork.

Tip: send photos at ACTUAL/FULL size as attachments (not resized or inline). Most mail apps offer to shrink images, and that strips the location + timestamp we use to identify the fair. On iPhone, Settings → Camera → Formats → "Most Compatible" also helps (HEIC photos can't be read here).

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    // OPE-325 — the image announced an event rather than documenting one.
    // Asking "which fair?" about a flyer for a fair that doesn't exist yet is
    // unanswerable, which is exactly what happened with the Maynard poster.
    case "photo-intake-poster": {
      const headline = (params.posterHeadline as string | undefined) ?? "an event";
      const excerpt = (params.posterExcerpt as string | undefined) ?? "";
      const excerptBlock = excerpt ? `\n\nWhat we read:\n${excerpt}\n` : "";
      const staged = (params.staged as string | undefined) ?? "failed";

      // Say what actually happened. "Queued for review" when we staged nothing
      // would be a small lie, and the sender would wait for something that
      // isn't coming.
      const outcomeLine =
        staged === "created"
          ? `We've added it as a pending listing for ${headline} — a reviewer will check the details before it goes live.`
          : staged === "duplicate"
            ? `We already have a listing for ${headline}, so we've matched your poster to it rather than creating a duplicate.`
            : `We couldn't pull clean details out of it automatically, so we've passed it to a person to enter by hand.`;

      return `Thanks — that looks like a poster announcing ${headline}, rather than photos from a fair that's already listed.

${outcomeLine}${excerptBlock}
If we've misread anything above, just reply with the correction and it'll reach the same reviewer.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "photo-intake-held": {
      const n = Number(params.photoCount ?? 0);
      const noun = n === 1 ? "photo" : "photos";
      return `Thanks — we received ${n} ${noun} for Meet Me at the Fair, and they're held for our team to review.

Because we couldn't automatically verify this message came from a recognized sender, we won't process the photos automatically — a person will take a look.

Tip: for best results, send photos at ACTUAL/FULL size as attachments (not resized or inline) so the location + timestamp are preserved.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    // OPE-254 Defect 2 — a reply naming the fair recovered one or more held
    // photo batches; the photos were attached to the event gallery.
    case "photo-intake-resolved": {
      const name = (params.resolvedEventName as string | undefined) ?? "the fair";
      const attached = Number(params.galleryAttached ?? 0);
      const failed = Number(params.galleryFailed ?? 0);
      const emails = Number(params.emailCount ?? 0);
      const photoNoun = attached === 1 ? "photo" : "photos";
      const batchNote =
        emails > 1 ? ` from ${emails} of your earlier messages` : emails === 1 ? " you sent" : "";
      const failedLine =
        failed > 0
          ? `\n\n(${failed} ${failed === 1 ? "photo" : "photos"} couldn't be attached — we'll take a look.)`
          : "";

      return `Got it — thanks for naming the fair. We matched the ${photoNoun}${batchNote} to ${name} and added ${attached} ${photoNoun} to that event's gallery.${failedLine}

Nothing you need to do — no need to resend.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    // OPE-1263 — copy approved by John 2026-12-22 ("All three"), as written in
    // the 2026-10-06 receipt on the ticket. Do not edit without a new approval.
    // OPE-1264 scope 6 — copy approved by John 2026-12-22 (1:28 PM ET main
    // reply; 2:18 PM ET sign-off and both variants). Lines come from
    // planNewsletterReply. Do not edit without a new approval.
    case "newsletter-forward-ack": {
      const promoter = ((params.newsletterPromoterName as string | undefined) ?? "").trim();
      const opening = promoter
        ? `Thanks for forwarding the ${promoter} newsletter!`
        : "Thanks for forwarding this newsletter!";
      if (params.newsletterNoDatedEvents === true) {
        return `${opening}
We read it, but didn't find any dated events in it, so nothing was added or changed.

${SUPPORT_LINE}

${SIGN_OFF}`;
      }
      const lines = Array.isArray(params.newsletterLines)
        ? (params.newsletterLines as unknown[]).filter((l): l is string => typeof l === "string")
        : [];
      const notAdded = (params.newsletterNotAdded as string | undefined) ?? "";
      return [
        opening,
        "We read it for dated events. Here's what we did with each one:",
        ...lines.map((l) => `• ${l}`),
        ...(notAdded ? [`Not added (no year given, or already past): ${notAdded}.`] : []),
        "",
        SUPPORT_LINE,
        "",
        SIGN_OFF,
      ].join("\n");
    }
    case "photo-intake-reply-unmatched": {
      const n = Number(params.photoCount ?? 0);
      const noun = n === 1 ? "photo" : "photos";
      const said = ((params.replyFirstLine as string | undefined) ?? "").trim() || "your reply";
      return `Thanks — we got your reply, but we couldn't match "${said}" to a fair we list, so your ${n} ${noun} ${n === 1 ? "is" : "are"} still held.

Any one of these will do it:

  1. Reply with the link to the event's page on meetmeatthefair.com (e.g. https://meetmeatthefair.com/events/fryeburg-fair/2026), or
  2. Reply with the fair's full name as it appears on our site, or
  3. Resend the photos to photos+<event-slug>@meetmeatthefair.com.

If the fair isn't on our site yet, just say so and we'll add it and attach your photos by hand.

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "unsubscribe-ack": {
      return `You've been unsubscribed.

Your email address has been removed from our newsletter. You won't receive further marketing emails from Meet Me at the Fair. (Transactional messages — like replies to event submissions — may still be sent.)

${SIGN_OFF}`;
    }
    case "unsubscribe-unclear": {
      // OPE-466 — we were routed here as an unsubscribe, but nothing the sender
      // wrote asks to be removed. Do not assert a state change that did not
      // happen; give them one unambiguous action instead.
      //
      // "UNSUBSCRIBE" is the instruction on purpose: it is one of the phrases
      // the handler's own matcher accepts, so following this reply is
      // guaranteed to work. And because a quoted transcript is stripped before
      // matching, quoting THIS message back does not count as asking.
      return `We got your message, but we couldn't tell what you'd like us to do.

It reached the address we use for unsubscribe requests, so we want to be careful: we have NOT changed anything about your subscription.

If you'd like to stop receiving our newsletter, just reply with the single word UNSUBSCRIBE and we'll take care of it right away. If you meant something else, reply and tell us — a real person reads these.

${SIGN_OFF}`;
    }
    case "source-suggestion-ack": {
      const host = (params.suggestedHost as string | undefined) ?? "";
      const informalUsageCount = Number(params.informalUsageCount ?? 0);
      const tier = (params.tier as string | undefined) ?? "";
      const hostLine = host ? ` (${host})` : "";

      // Tier 1: already registered as an active source via email_source_suggestions.
      if (tier === "registered") {
        return `Thanks for the source suggestion!

We already pull events from ${host || "this source"} — it's on our active discovery list. If you noticed a specific event missing from the site, please reply with the URL and we'll take a look.

${SIGN_OFF}`;
      }

      // Tier 2: informal usage — flagged for admin to formally register.
      if (tier === "informal" || (!tier && informalUsageCount > 0 && host)) {
        return `Thanks for the source suggestion!

We already pull events informally from ${host} — we have ${informalUsageCount} event${informalUsageCount === 1 ? "" : "s"} on the site sourced from there. We've flagged this for our team to formally register the source in our discovery queue.

If you noticed a specific event missing, please reply with the URL and we'll take a look.

${SIGN_OFF}`;
      }

      // Tier 3 (default): fresh suggestion queued for admin review.
      return `Thanks for the source suggestion!

We've added your suggestion${hostLine} to our discovery queue. Our team reviews these regularly and we'll let you know if we start pulling events from it.

${SIGN_OFF}`;
    }
    case "correction-applied": {
      const note = (params.note as string | undefined) ?? "";
      const noteBlock = note ? `\n\nAdmin note: ${note}\n` : "";
      return `Thanks for the correction!

We've applied your update. The change should be visible on the site within a few minutes.${noteBlock}

${SUPPORT_LINE}

${SIGN_OFF}`;
    }
    case "correction-rejected": {
      const note = (params.note as string | undefined) ?? "";
      const noteBlock = note
        ? `\n\nAdmin note: ${note}\n`
        : "\n\nIf you have additional details (a source link, official announcement, etc.), please reply with them and we'll take another look.\n";
      return `Thanks for reaching out about a correction.

After reviewing, we weren't able to apply this change as-is.${noteBlock}

${SIGN_OFF}`;
    }
    case "correction-needs-info": {
      const note = (params.note as string | undefined) ?? "";
      const noteBlock = note
        ? `\n\nWhat we need: ${note}\n`
        : "\n\nCould you reply with a source (official announcement, fair website, etc.)?\n";
      return `Thanks for reaching out about a correction.

We need a bit more information before we can apply the change.${noteBlock}

${SIGN_OFF}`;
    }
    case "press-handled": {
      const note = (params.note as string | undefined) ?? "";
      const noteBlock = note ? `\n\n${note}\n` : "";
      return `Thanks for your interest in Meet Me at the Fair!

Our team has reviewed your inquiry and a member should have followed up directly. If you haven't heard from us within a business day, please reply to this thread.${noteBlock}

${SIGN_OFF}`;
    }
    case "blank-question":
      // OPE-985 Ask B — APPROVED VERBATIM by John, 2026-09-20. Any deviation
      // from this string goes back to him; do not edit it for tone or length.
      // It observes what arrived rather than blaming the sender, and it asks
      // for exactly one thing.
      return `Thanks for writing to Meet Me at the Fair. Your message came through with only the link to the event page in it — the question itself didn't make it. Could you reply with what you'd like to know?

${SIGN_OFF}`;
    case "press-needs-info": {
      const note = (params.note as string | undefined) ?? "";
      const noteBlock = note
        ? `\n\nWhat we need: ${note}\n`
        : "\n\nCould you share your outlet, deadline, and the angle you're working on?\n";
      return `Thanks for your interest in Meet Me at the Fair!

We'd love to help with your story. To match you with the right materials, we need a bit more context.${noteBlock}

${SIGN_OFF}`;
    }
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Whether the unsureFields list (a comma-separated string the workflow
 * builds from summarizeUnsureFields) flags the event name as unsure.
 * Matches the label string "event name" that summarizeUnsureFields emits
 * for `name`. Loose match — also catches stray variants ("name", "event
 * title") if those ever get added. Exported for unit tests.
 */
export function isNameUnsure(unsureFields: string): boolean {
  if (!unsureFields) return false;
  return /\bevent name\b|\bname\b|\btitle\b/i.test(unsureFields);
}
