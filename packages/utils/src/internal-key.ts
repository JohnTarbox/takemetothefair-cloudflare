/**
 * OPE-1758 — rotate INTERNAL_API_KEY with zero downtime, without ever knowing the old value.
 *
 * Both MMATF Workers SEND `X-Internal-Key` and both VERIFY it, so a plain swap has a
 * window: whichever Worker takes the new value first stops accepting the old one while
 * the other is still sending it (the 2026-06-10 outage). A "previous value" slot would
 * close it only if someone could supply the old value — and Cloudflare never reveals a
 * secret, and keys we generate are deliberately not backed up (OPE-1757 §4).
 *
 * So the new value arrives in a SECOND slot, and what a Worker SENDS is switched
 * separately from what it ACCEPTS:
 *
 *   accept  INTERNAL_API_KEY, and INTERNAL_API_KEY_NEXT when set
 *   send    INTERNAL_API_KEY_NEXT when INTERNAL_API_KEY_SEND_NEXT === "1" and NEXT is set,
 *           else INTERNAL_API_KEY
 *
 * Rotation (rotate.py runs it with the one new value N held in memory):
 *   1. NEXT = N on both        accept {old, N}, send old
 *   2. SEND_NEXT = 1 on both   senders move to N one by one; both values accepted throughout
 *   3. CURRENT = N on both     everyone already sends N
 *   4. delete SEND_NEXT, NEXT  send CURRENT = N, accept N. The old value is no longer accepted.
 * No step needs the old value, and at no moment does a Worker send something the other refuses.
 */
import { timingSafeEqualString } from "./timing-safe-equal";

export interface InternalKeyEnv {
  INTERNAL_API_KEY?: string;
  /** The incoming value during a rotation. Accepted when set; sent only once SEND_NEXT is "1". */
  INTERNAL_API_KEY_NEXT?: string;
  /** "1" = send INTERNAL_API_KEY_NEXT instead of INTERNAL_API_KEY (rotation step 2). */
  INTERNAL_API_KEY_SEND_NEXT?: string;
}

/**
 * The value to put in an outbound `X-Internal-Key` header. Pass the caller's own
 * (already narrowed) `env.INTERNAL_API_KEY` as `current`, so a site that checked
 * `if (!env.INTERNAL_API_KEY) return` keeps its `string` type.
 */
export function internalKeyToSend<K extends string | undefined>(
  env: InternalKeyEnv,
  current: K
): K {
  if (env.INTERNAL_API_KEY_SEND_NEXT === "1" && env.INTERNAL_API_KEY_NEXT) {
    return env.INTERNAL_API_KEY_NEXT as K;
  }
  return current;
}

/**
 * Constant-time: does `presented` equal the current key, or the NEXT key while one is set?
 * An unset or empty slot never matches (timingSafeEqualString refuses empty on either side),
 * so a missing NEXT cannot turn an empty or absent header into a pass.
 */
export async function internalKeyAccepted(
  presented: string | null | undefined,
  env: InternalKeyEnv
): Promise<boolean> {
  if (await timingSafeEqualString(presented, env.INTERNAL_API_KEY)) return true;
  if (!env.INTERNAL_API_KEY_NEXT) return false;
  return timingSafeEqualString(presented, env.INTERNAL_API_KEY_NEXT);
}
