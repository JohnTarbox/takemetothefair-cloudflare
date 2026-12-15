/**
 * OPE-1812 — a reply in a vendor's conversation with us stays in the vendor lane.
 *
 * Pam Carr (a winery) asked about a market (`vendor_inquiry`), got a written
 * answer, and replied "can we get on your list for shows?" and then "I just
 * created an account for us". The classifier sees one message at a time and
 * called both `promoter_onboarding`, which drafts "we'd be glad to list your
 * events". The conversation's history says otherwise.
 *
 * The first reply carried no In-Reply-To or References, so headers alone cannot
 * say it is a reply: our quoted attribution line can.
 *
 * Only `promoter_onboarding` is ever changed, and not when the sender's own
 * words ask to list events or for an organizer account: a vendor can also run a
 * show.
 */
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { inboundEmails } from "../schema.js";
import type { Db } from "../db.js";
import type { IntentClassification } from "../intent-classifier.js";
import { isReplyToOurThread } from "../intent-fastpath.js";

/** How far back an earlier vendor email still counts as the same conversation. */
export const VENDOR_CONVERSATION_DAYS = 90;

/** "On Dec 10, 2026, at 5:32 PM, Meet Me at the Fair <notify@…> wrote:", quoted or not. */
const OUR_ATTRIBUTION_RE =
  /(^|\n)[ \t>]*On\b[^\n]{0,120}\n?[^\n]{0,120}@(?:[a-z0-9-]+\.)?meetmeatthefair\.com>\s*wrote:/i;

/** A reply to us, by its headers or by the copy of our message it quotes. */
export function isReplyInOurConversation(input: {
  inReplyTo: string | null;
  references: string | null;
  subject: string | null | undefined;
  bodyText: string | null | undefined;
}): boolean {
  if (isReplyToOurThread(input.inReplyTo, input.references)) return true;
  return /^\s*re\s*:/i.test(input.subject ?? "") && OUR_ATTRIBUTION_RE.test(input.bodyText ?? "");
}

const EVENT_NOUN = "(?:events?|fairs?|festivals?|shows?|markets?)";
const ONBOARDING_ASK: RegExp[] = [
  new RegExp(
    `\\b(?:list|add|post|submit|share|promote|publish)\\s+(?:all\\s+)?(?:of\\s+)?(?:our|my)\\s+(?:\\w+\\s+){0,2}${EVENT_NOUN}\\b`,
    "i"
  ),
  new RegExp(
    `\\bget\\s+(?:our|my)\\s+(?:\\w+\\s+){0,2}${EVENT_NOUN}\\s+(?:listed|on|added)\\b`,
    "i"
  ),
  new RegExp(
    `\\b(?:we|i)\\s+(?:also\\s+)?(?:run|host|organi[sz]e|put\\s+on)\\s+(?:\\w+\\s+){0,4}${EVENT_NOUN}\\b`,
    "i"
  ),
  /\b(?:promot[eo]r|organi[sz]er)(?:'s)?\s+(?:account|page|profile)\b/i,
];

/** The sender says, in their own words, that they have events to list. */
export function hasOnboardingAsk(senderText: string): boolean {
  return ONBOARDING_ASK.some((re) => re.test(senderText));
}

/** An earlier email from this address that was in the vendor lane, or null. */
export async function findPriorVendorEmail(
  db: Db,
  input: { fromAddress: string; before: Date }
): Promise<string | null> {
  const since = new Date(input.before.getTime() - VENDOR_CONVERSATION_DAYS * 86_400_000);
  const [row] = await db
    .select({ id: inboundEmails.id })
    .from(inboundEmails)
    .where(
      and(
        sql`lower(${inboundEmails.fromAddress}) = ${input.fromAddress.trim().toLowerCase()}`,
        eq(inboundEmails.classifiedIntent, "vendor_inquiry"),
        lt(inboundEmails.receivedAt, input.before),
        gte(inboundEmails.receivedAt, since)
      )
    )
    .orderBy(desc(inboundEmails.receivedAt))
    .limit(1);
  return row?.id ?? null;
}

/**
 * Move an onboarding verdict back to the vendor lane when this is a reply in a
 * vendor's conversation. Shared by the entrypoint and the OPE-1615 retry.
 * Returns the input array itself when nothing changes; reads the database only
 * when there is an onboarding verdict to question.
 */
export async function keepInVendorLane(
  db: Db,
  intents: IntentClassification[],
  input: { isReply: boolean; senderText: string; fromAddress: string; before: Date }
): Promise<IntentClassification[]> {
  if (!input.isReply) return intents;
  if (!intents.some((c) => c.intent === "promoter_onboarding")) return intents;
  if (hasOnboardingAsk(input.senderText)) return intents;
  const prior = await findPriorVendorEmail(db, input);
  if (!prior) return intents;
  // One vendor verdict is enough: never two children asking the same thing.
  const hasVendor = intents.some((c) => c.intent === "vendor_inquiry");
  return intents.flatMap((c): IntentClassification[] => {
    if (c.intent !== "promoter_onboarding") return [c];
    if (hasVendor) return [];
    return [
      {
        ...c,
        intent: "vendor_inquiry",
        rationale: `${c.rationale} [kept in the vendor lane: reply in a vendor conversation, earlier email ${prior}]`,
      },
    ];
  });
}
