/**
 * OPE-1884 — may ingest create (mint) a new venue row from what it extracted?
 *
 * OPE-1882 removed junk venue rows by hand, and two kinds keep coming back
 * from ingest:
 *
 *   1. Venues outside New England. `former-toys-r-us-building` (IN),
 *      `national-museum-of-mathematics` (NY) and `the-allentown-agri-plex` (PA)
 *      were each created for an emailed event that was later rejected. The event
 *      goes, but the venue stays ACTIVE with its own public page.
 *   2. Venues that are only a town name. `mystic` ("Mystic", CT, no address) and
 *      `newburyport` (address "Newburyport, MA, USA") were minted from a place
 *      name with no actual venue in it.
 *
 * This is the ONE rule every ingest venue-insert site calls, so a fix cannot
 * land in only one of the paths (the `findDuplicate` lesson). A refusal leaves
 * the event venue-less, the existing no-match behaviour, so a reviewer decides.
 * It does not decide anything about the EVENT; region policy for events is
 * separate (`sourceOutsideNewEngland`).
 *
 * Manual admin creation (the admin venue form, MCP `create_venue`) is NOT
 * ingest and does not call this: an operator choosing to create a venue is a
 * decision, not an extraction. The site list is pinned by
 * src/lib/__tests__/venue-mint-policy-sites-ope1884.test.ts.
 */
import { NEW_ENGLAND_STATE_CODES } from "./source-state";
// Same import as promoter-dedup.ts: the canonical slugger, so "&", accents and
// punctuation normalize the way every stored slug does (#120).
import { createSlug } from "./index";

export type VenueMintPolicyRefusal =
  "state-outside-new-england" | "name-is-town-name" | "address-is-town-name";

const STATE_NAMES: Record<(typeof NEW_ENGLAND_STATE_CODES)[number], string> = {
  CT: "connecticut",
  MA: "massachusetts",
  ME: "maine",
  NH: "new hampshire",
  RI: "rhode island",
  VT: "vermont",
};

const NAME_TO_CODE = new Map<string, string>(
  Object.entries(STATE_NAMES).map(([code, name]) => [name, code])
);

/**
 * The two-letter New England code for a state given as a code ("me", " MA ")
 * or a full name ("Maine"), or null for anything else, blank included.
 */
export function newEnglandStateCode(state: string | null | undefined): string | null {
  const s = (state ?? "").trim();
  if (!s) return null;
  const upper = s.toUpperCase();
  if ((NEW_ENGLAND_STATE_CODES as readonly string[]).includes(upper)) return upper;
  return NAME_TO_CODE.get(s.toLowerCase().replace(/\s+/g, " ")) ?? null;
}

/** Compare in slug form: lowercase, punctuation and spacing folded (#120). */
function norm(s: string): string {
  return createSlug(s);
}

/**
 * True when `text` is just the town: "<city>", "<city>, <state>" or
 * "<city>, <state>, USA" (state as a code or full name; "US" / "United States"
 * accepted for the country). "Downtown Mystic" and "Newburyport Community
 * Center" are NOT town-only: anything beyond the town and state is a venue.
 */
export function isTownOnlyText(
  text: string | null | undefined,
  city: string | null | undefined,
  stateCode: string | null
): boolean {
  const t = norm(text ?? "");
  const c = norm(city ?? "");
  if (!t || !c) return false;
  const states = stateCode
    ? [stateCode, STATE_NAMES[stateCode as keyof typeof STATE_NAMES]].filter(Boolean)
    : [];
  const forms = new Set<string>([c]);
  for (const st of states) {
    forms.add(norm(`${city} ${st}`));
    for (const country of ["usa", "us", "united states", "united states of america"]) {
      forms.add(norm(`${city} ${st} ${country}`));
    }
  }
  return forms.has(t);
}

export interface VenueMintPolicyInput {
  name: string | null | undefined;
  address?: string | null;
  city: string | null | undefined;
  state: string | null | undefined;
}

/**
 * Why a venue must NOT be minted, or null when it may be.
 *
 * - `state-outside-new-england`: the state is not ME, NH, VT, MA, RI or CT
 *   (a code or full name). A blank state is refused too: it is not one of the
 *   six, and a venue with no state can never be placed on a state page.
 * - `name-is-town-name`: the name is only the town ("Mystic", "Mystic, CT").
 * - `address-is-town-name`: the address is only the town ("Newburyport, MA,
 *   USA"). A blank address stays allowed (established practice).
 */
export function venueMintPolicyRefusal(input: VenueMintPolicyInput): VenueMintPolicyRefusal | null {
  const code = newEnglandStateCode(input.state);
  if (!code) return "state-outside-new-england";
  if (isTownOnlyText(input.name, input.city, code)) return "name-is-town-name";
  if (isTownOnlyText(input.address, input.city, code)) return "address-is-town-name";
  return null;
}
