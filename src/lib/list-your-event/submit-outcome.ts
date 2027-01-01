/**
 * OPE-1845 — what happened after "List my event" was pressed.
 *
 * `list_submitted` is beaconed on the PRESS, before any validation (OPE-364), so
 * on its own it cannot tell a lost listing from a refused one. On 2026-12-06 a
 * visitor pressed four times, the browser refused all four, and nothing anywhere
 * recorded why: no request was ever made, so no server log could have.
 *
 * Every press now also beacons `list_submit_outcome`. The two rows pair on
 * `attempt` within a visit, and a press with NO outcome is a real loss (the tab
 * closed mid-request, or the page crashed). One press can carry two outcomes:
 * `duplicate_shown`, then `stored` if they choose "Mine is a different event".
 *
 * Field NAMES only — never what the visitor typed.
 */
import type { ListYourEventErrors, ListYourEventField } from "./payload";

export const LIST_SUBMIT_OUTCOME_EVENT = "list_submit_outcome";

/**
 * OPE-1977 — a press made while the security check was still running is HELD
 * and sent when the check finishes. This beacons at the hold; the press's final
 * `list_submit_outcome` (same `attempt`) then carries `held: true`. A held row
 * with no outcome is a visitor who left while waiting.
 */
export const LIST_SUBMIT_HELD_EVENT = "list_submit_held";

export type ListSubmitOutcome =
  /** An event row was written. */
  | "stored"
  /** The server already holds this edition, so it wrote nothing. */
  | "already_listed"
  /** The "We may already have this one" panel was shown; nothing sent yet. */
  | "duplicate_shown"
  /** Refused in the browser: `fields` says which. */
  | "invalid_fields"
  /**
   * Refused in the browser: no Turnstile token. `check` is pending | failed.
   * Since OPE-1977 a pending check holds the press instead, so `pending` now
   * means a held press whose check ran out of time (`held: true`).
   */
  | "check_incomplete"
  /** 429 from the submit route. */
  | "rate_limited"
  /** Any other refusal from the submit route; `status` is its HTTP status. */
  | "refused"
  /** The request failed, or the reply was not readable. */
  | "unreachable";

/** Fields in the order they appear on screen, with the label the visitor sees. */
const FIELD_LABELS: ReadonlyArray<readonly [ListYourEventField, string]> = [
  ["name", "Event name"],
  ["startDate", "First day"],
  ["endDate", "Last day"],
  ["town", "Town"],
  ["state", "State"],
  ["venueName", "Venue"],
  ["category", "Type of event"],
  ["website", "Website"],
  ["email", "Your email"],
];

/** The fields with an error, top of the form first. */
export function invalidFields(errors: ListYourEventErrors): ListYourEventField[] {
  return FIELD_LABELS.filter(([f]) => errors[f]).map(([f]) => f);
}

/**
 * The line shown beside the button. On a phone the highlighted fields are
 * scrolled off the top of the screen, so "fix the highlighted fields" pointed at
 * something the visitor could not see. Name them.
 */
export function invalidFieldsMessage(errors: ListYourEventErrors): string {
  const labels = FIELD_LABELS.filter(([f]) => errors[f]).map(([, label]) => label);
  return `Not sent yet. Please check: ${labels.join(", ")}.`;
}
