/**
 * OPE-1812 — a sales pitch, or another directory asking us to confirm or buy a
 * listing THERE, is held on receipt by the OPE-278 solicitation hold.
 *
 * The classifier read these as organizers ("pricing", "listing", "show hosts"):
 * three opened an onboarding draft with a reply deadline, and two "confirm your
 * listing" mails drew a correction-ack.
 *
 * Two independent signals are required, so one stray phrase never holds mail:
 *   1. a cold-mail opt-out: "Reply STOP" / reply "remove"; AND
 *   2. a pitch about a listing that is not ours, or one being sold to us.
 * Measured on 2026-12-15 against all stored mail: no organizer or vendor
 * email has ever carried (1).
 *
 * Anything short of both goes on to the classifier and a person. A hold keeps
 * the row and flags it for review.
 */

const OPT_OUT_RE = /\breply\s+(?:with\s+)?["'“”‘’]?(?:stop|remove|unsubscribe)\b/i;

const FORWARDED_RE = /(^|\n)[\s>]*-{2,}[ \t]*Forwarded message|(^|\n)Begin forwarded message:/i;

/** "Your show is listed on X" / "confirm your listing" / "not confirmed by the host". */
const LISTED_ELSEWHERE: RegExp[] = [
  /\byour\s+(?:show|event|fair|festival|business|listing)\s+is\s+(?:now\s+)?listed\s+on\s+(?!meet\s+me\s+at\s+the\s+fair)/i,
  /\bnot\s+(?:yet\s+)?confirmed\s+by\s+the\s+(?:host|organizer|owner|promoter)\b/i,
  /\bverified\s+(?:host|organizer)\s+(?:mark|badge)\b/i,
];

const PRICE_PER_PERIOD_RE = /\$\s?\d[\d,.]*\s+(?:a|per)\s+(?:week|month|year)\b/i;
const FEATURE_YOUR_SHOW_RE =
  /\bfeatur(?:e|es|ing)\s+(?:your|every|each|one|all\s+your)\s+(?:show|event|fair|festival|listing)s?\b/i;

/** Bulk placement of someone else's customers. Two of these are needed. */
const BULK_LISTINGS: RegExp[] = [
  /\blistings?\s+partnership\b/i,
  /\bcustomers['’]\s+(?:business\s+)?listings\b/i,
  /\blistings\s+for\s+(?:many|multiple)\s+businesses\b/i,
  /\bpricing\s+per\s+listing\b/i,
];

export function detectDirectoryPitch(input: {
  subject: string | null | undefined;
  bodyText: string | null | undefined;
}): string | null {
  const subject = input.subject ?? "";
  const body = input.bodyText ?? "";
  // A person chose to send this on to us, so a person should see it.
  if (/^\s*(?:fwd?|fw)\s*:/i.test(subject) || FORWARDED_RE.test(body)) return null;
  if (!OPT_OUT_RE.test(body)) return null;

  const text = `${subject}\n${body}`;
  if (LISTED_ELSEWHERE.some((re) => re.test(text))) return "directory-pitch:listed-elsewhere";
  if (PRICE_PER_PERIOD_RE.test(text) && FEATURE_YOUR_SHOW_RE.test(text)) {
    return "directory-pitch:paid-placement";
  }
  if (BULK_LISTINGS.filter((re) => re.test(text)).length >= 2) {
    return "directory-pitch:bulk-listings";
  }
  return null;
}
