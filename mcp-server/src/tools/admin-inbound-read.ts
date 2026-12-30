/**
 * OPE-499 — an agent read surface for the inbound-correspondence lane.
 *
 * `inbound_correspondence` is a named fault source, and every fault ever found
 * in it was found by a human opening /admin and reading. Four viewers shipped
 * (OPE-152, 155, 156, 187) and none had an MCP equivalent, so an agent asked to
 * review a submission could not read the submission — every finding was an
 * inference from the row the pipeline produced.
 *
 * The 2026-08-20 specimen is the case in point: a review of `c00f0865…` found a
 * fabricated 2026-09-01 → 09-30 span and six citations stamped to sources that
 * cannot support them, and had input-side facts only because John pasted the
 * admin record into chat by hand.
 *
 * All read-only, all admin-gated. No writers — these add no queue inflow, which
 * is why they are not Phase-0 gated.
 *
 * PII: submitter addresses are outside-contributor data. These tools are
 * admin-only, the same gate /admin sits behind, so they return what the admin
 * viewer returns and deliberately do NOT invent a looser policy.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import {
  adminActions,
  emailSendLedger,
  events,
  inboundEmails,
  inboundEmailSenders,
  inboundNewsletters,
  promoterContacts,
  promoterListArrivals,
  promoters,
  workflowRunSteps,
  containsCI,
} from "../schema.js";
import {
  CANDIDATE_REFUSED_ACTION,
  presentCandidateRefusal,
  type CandidateRefusalView,
} from "../email-handlers/candidate-refusal-read.js";
import { normalizeEmailAddress } from "@takemetothefair/db-schema";
import { presentPromoterContact } from "./admin-promoter-contacts.js";
import {
  ENRICH_NOTHING_STAGED_ACTION,
  ENRICH_PROPOSED_ACTION,
} from "../email-handlers/enrich-proposal.js";
import { ENRICH_APPLIED_ACTION } from "../email-handlers/enrich-auto-apply.js";
import { buildVendorInquiryBriefing } from "../inbound/vendor-inquiry-briefing.js";
import { jsonContent } from "../helpers.js";
import {
  safeParseArray,
  summarizeDispositions,
  type SourceDisposition,
} from "../source-dispositions.js";
import { mainAppFetch, type MainAppEnv } from "../main-app-fetch.js";
import type { Db } from "../db.js";
import type { AuthContext } from "../auth.js";

/**
 * OPE-944 — what each `original_sender_auth` value licenses a reader to say.
 *
 * A bare enum invites the reader to supply their own meaning, and the meaning
 * that gets supplied is usually "pass/fail". Four of these six are neither.
 * The notes are the point of the field: `key_unavailable` on a two-year-old
 * forward is ordinary key rotation, and reading it as forgery is the expensive
 * mistake this whole ticket exists to prevent.
 */
const ORIGINAL_SENDER_NOTES: Record<string, string> = {
  verified:
    "The forwarded message carried a DKIM signature that validates against the signing domain's published key. The signed headers and covered body are byte-identical to what that domain sent. Check `original_sender_domain_aligned` before treating it as the From domain vouching for the content. Report-only.",
  failed:
    "A signature was present and did NOT validate. Could be tampering, but a rewriting relay or mailing list produces this too. Report-only — nothing routes or blocks on it.",
  no_signature:
    "The forwarded message carried no DKIM signature at all. Common and not suspicious; plenty of small-town senders do not sign. It means we have no evidence either way, not evidence against.",
  key_unavailable:
    "A signature was present but its public key could not be read (DNS, or a retired selector). Deliberately NOT reported as a failure: selectors rotate, so an old but perfectly genuine forward loses its key long before it loses its authenticity.",
  unverifiable_inline_forward:
    "The body is a forward, but no message was attached — so the quoted `From:` line is prose that anyone could type, and there is nothing to check. Read `sender_auth` as describing the FORWARDER only. To get a verifiable forward, the sender must use 'Forward as attachment'.",
  not_forwarded:
    "Not a forward. `sender_auth` and the fields above already describe this message completely.",
};

/** MCP tool envelope around `jsonContent`, which returns a content ITEM. */
function contentOf(payload: unknown) {
  return { content: [jsonContent(payload)] };
}

/** Parse a JSON column without letting one malformed row kill the read. */
function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface OcrRecord {
  key: string;
  name: string;
  chars: number;
  outcome: string;
  markdown: string | null;
}

export function registerInboundReadTools(
  server: McpServer,
  db: Db,
  auth: AuthContext,
  env?: MainAppEnv & {
    INBOUND_EMAIL?: { get(id: string): Promise<{ status(): Promise<unknown> }> };
  }
) {
  if (auth.role !== "ADMIN") return;

  // --- get_inbound_email ---------------------------------------------------
  server.tool(
    "get_inbound_email",
    "Read one inbound email in full — the INPUT side of a submission. Returns sender, subject, the complete body (not the 500-char excerpt), the parsed URL, classifier intent, workflow instance id, reply kind, resulting event, attachment refs/skips, an OCR summary per attachment, and (OPE-1894) one disposition per source found — every body URL, the body and each attachment, as attempted / extracted / no-event / failed:<why> / skipped:<why>. Use this before writing any finding about a submission, so the finding cites what arrived rather than inferring it from the row that came out. Read-only. Admin only.",
    {
      inbound_email_id: z.string().describe("inbound_emails.id"),
      include_body_html: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Include the raw HTML body as well as the text body. Off by default — it is large and rarely what you want."
        ),
      include_ocr_text: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include each attachment's full OCR markdown. Off makes the response a summary."),
    },
    async (params) => {
      const [row] = await db
        .select()
        .from(inboundEmails)
        .where(eq(inboundEmails.id, params.inbound_email_id))
        .limit(1);

      if (!row) {
        return {
          content: [
            jsonContent({
              error: "inbound_email_not_found",
              inbound_email_id: params.inbound_email_id,
            }),
          ],
        };
      }

      const ocr = safeJson<OcrRecord[]>(row.attachmentOcr, []);
      const refs = safeJson<unknown[]>(row.attachmentRefs, []);
      const skips = safeJson<unknown[]>(row.attachmentSkips, []);
      const sourceDispositions = row.sourceDispositions
        ? safeParseArray<SourceDisposition>(row.sourceDispositions)
        : null;

      // The events this email produced. `resulting_event_id` is singular — an
      // email that created six events records one — so this reports the column
      // AND says so, rather than implying it is the whole answer. The
      // one-to-many link table is OPE-464's scope.
      const resulting = row.resultingEventId
        ? await db
            .select({ id: events.id, name: events.name, slug: events.slug, status: events.status })
            .from(events)
            .where(eq(events.id, row.resultingEventId))
            .limit(1)
        : [];

      // OPE-761 scope 5 — "was this auto-acked?" answered here, not by a
      // second query.
      //
      // `inbound_emails.reply_kind` is SINGLE-VALUED and is overwritten by
      // whatever replied last. Jordan Sample's `ce16f4a1` row reads
      // `reply_kind='manual'` because a human eventually answered it by hand —
      // which makes it look handled and destroys the evidence that no automated
      // acknowledgment ever fired. The ledger keeps every send, so it is the
      // only surviving record of what actually left the building, and the
      // distinction it preserves is the one that matters: an automated ack is
      // the machine saying "received", a manual reply is a person having
      // noticed. Reading the first as the second is how a five-hour silence to
      // a state agency reads as a handled row.
      //
      // Fail-soft for the same reason as the briefing below: the row is what
      // the caller came for.
      let acknowledgment: {
        auto_acked: boolean;
        auto_acked_at: string | null;
        auto_ack_source: string | null;
        manual_replied_at: string | null;
        total_sends: number;
        note: string;
      } | null = null;
      try {
        const sends = await db
          .select({
            source: emailSendLedger.source,
            sentAt: emailSendLedger.sentAt,
            status: emailSendLedger.status,
          })
          .from(emailSendLedger)
          .where(eq(emailSendLedger.inboundEmailId, row.id))
          .orderBy(emailSendLedger.sentAt);

        // "Automated" is every `reply:*` send that is not the manual one. Kept
        // as an explicit exclusion rather than an allow-list of known ack
        // sources: a new lane's ack must count as an ack the day it ships, and
        // an allow-list that has not heard of it would report `false` — the
        // silent direction.
        const auto = sends.find(
          (s) => s.source?.startsWith("reply:") && s.source !== "reply:manual"
        );
        const manual = sends.find((s) => s.source === "reply:manual");
        acknowledgment = {
          auto_acked: !!auto,
          auto_acked_at: auto?.sentAt?.toISOString() ?? null,
          auto_ack_source: auto?.source ?? null,
          manual_replied_at: manual?.sentAt?.toISOString() ?? null,
          total_sends: sends.length,
          note: "Derived from email_send_ledger, NOT from inbound_emails.reply_kind — that column is single-valued and a later manual reply overwrites the automated one. On the correction/press/claim_request lanes an `auto_acked_at` roughly 7 days after `received_at` is the workflow's admin-decision waitForEvent TIMING OUT, not a prompt acknowledgment (OPE-761).",
        };
      } catch {
        acknowledgment = null;
      }

      // OPE-1152 — what enrich-on-match staged (or recorded as dropped) for
      // this email. Fail-soft: the row is what the caller came for.
      let enrichOnMatch: Array<Record<string, unknown>> | null = null;
      try {
        const rows = await db
          .select({
            id: adminActions.id,
            action: adminActions.action,
            targetId: adminActions.targetId,
            payloadJson: adminActions.payloadJson,
            createdAt: adminActions.createdAt,
          })
          .from(adminActions)
          .where(
            and(
              // OPE-1660 — the applied row too: since OPE-1506 a match can WRITE
              // fields, and a read that only lists staged rows hides every write.
              inArray(adminActions.action, [
                ENRICH_PROPOSED_ACTION,
                ENRICH_NOTHING_STAGED_ACTION,
                ENRICH_APPLIED_ACTION,
              ]),
              sql`json_extract(${adminActions.payloadJson}, '$.inboundEmailId') = ${row.id}`
            )
          )
          .orderBy(adminActions.createdAt);
        enrichOnMatch = rows.map((r) => {
          const p = safeJson<Record<string, unknown>>(r.payloadJson, {});
          const createdAt = r.createdAt instanceof Date ? r.createdAt.toISOString() : r.createdAt;
          if (r.action === ENRICH_APPLIED_ACTION) {
            return {
              action: r.action,
              event_id: r.targetId,
              created_at: createdAt,
              path: p.path ?? null,
              match_type: p.matchType ?? null,
              basis: p.basis ?? null,
              applied_fields: Array.isArray(p.fields) ? p.fields : [],
            };
          }
          return {
            action: r.action,
            event_id: r.targetId,
            created_at: createdAt,
            path: p.path ?? null,
            match_type: p.matchType ?? null,
            proposals: p.proposals ?? {},
            extracted_fields: p.extractedFields ?? [],
            unstaged_fields: p.unstagedFields ?? [],
            // OPE-1660 — the OPE-1506 auto-apply verdict the stager recorded:
            // `basis` null + `reason` = DECLINED and why; `applied` = what was
            // written. Absent (null) = the match had no auto-apply-eligible
            // field, or the row predates OPE-1506 — the rule never ran. This was
            // on the row all along and dropped here, so a decline read as a
            // rule that should have fired.
            auto_apply: p.autoApply ?? null,
          };
        });
      } catch {
        enrichOnMatch = null;
      }

      // OPE-1956 — candidates the email lane REFUSED to create (OPE-1253
      // `no-date` etc.), with the stated schedule, venue and times the refusal
      // recorded. Written since OPE-1893 / OPE-1956 and read by nothing until
      // now. Fail-soft like the block above: null = the read failed.
      let refusedCandidates: CandidateRefusalView[] | null = null;
      try {
        const refusals = await db
          .select({ payloadJson: adminActions.payloadJson, createdAt: adminActions.createdAt })
          .from(adminActions)
          .where(
            and(
              eq(adminActions.action, CANDIDATE_REFUSED_ACTION),
              eq(adminActions.targetType, "inbound_email"),
              eq(adminActions.targetId, row.id)
            )
          )
          .orderBy(adminActions.createdAt);
        refusedCandidates = refusals.map((r) =>
          presentCandidateRefusal(r.payloadJson, r.createdAt)
        );
      } catch {
        refusedCandidates = null;
      }

      // OPE-1265 — mail to lists@: attribution, and a double-opt-in's confirm
      // link (opened BY HAND — nothing fetches it). Null for every other row.
      const [listArrival] = await db
        .select()
        .from(promoterListArrivals)
        .where(eq(promoterListArrivals.inboundEmailId, row.id))
        .limit(1)
        .catch(() => []);

      // OPE-1330 — is this sender a recorded promoter contact? Every contact row
      // for the From address (one per promoter), so the reader sees status,
      // method and first-validated next to matched_entities. [] when none.
      // OPE-1660 — keyed exactly as resolveAutoApplyBasis keys it (trimmed,
      // lower-cased From), so this reports the value the rule saw.
      const [trustRow] = await db
        .select({ status: inboundEmailSenders.trustStatus })
        .from(inboundEmailSenders)
        .where(eq(inboundEmailSenders.email, row.fromAddress.trim().toLowerCase()))
        .limit(1)
        .catch(() => [] as Array<{ status: string }>);
      const senderTrustStatus = trustRow?.status ?? "unknown";

      const senderAddr = normalizeEmailAddress(row.fromAddress);
      const contactRows = senderAddr
        ? await db
            .select({
              c: promoterContacts,
              companyName: promoters.companyName,
              slug: promoters.slug,
            })
            .from(promoterContacts)
            .leftJoin(promoters, eq(promoters.id, promoterContacts.promoterId))
            .where(eq(promoterContacts.email, senderAddr))
            .catch(() => [])
        : [];

      // OPE-1264 — recognised as a promoter newsletter: markers, whose it is and
      // on what basis. Null for every other row.
      const [newsletter] = await db
        .select()
        .from(inboundNewsletters)
        .where(eq(inboundNewsletters.inboundEmailId, row.id))
        .limit(1)
        .catch(() => []);

      // OPE-604 — on a `vendor_inquiry`, assemble the answer's inputs.
      //
      // Attached to the READ rather than left to the operator because the six
      // lookups are the same every time and three of them are invisible from
      // /admin: whether the event's dates are supported by anything, whether
      // the sender is already a vendor under a differently-spaced name, and
      // what we already sent them.
      //
      // Fail-soft: a briefing that throws must not take the email read with
      // it. The row is what the operator came for; the briefing is an aid.
      let briefing: Awaited<ReturnType<typeof buildVendorInquiryBriefing>> | null = null;
      let briefingError: string | null = null;
      // OPE-764 scope 4 — the briefing runs on EVERY intent, not just
      // `vendor_inquiry`.
      //
      // OPE-604 scoped it to `vendor_inquiry`, which is 5 emails in the entire
      // record. The five correspondents whose cases motivated OPE-764 were
      // `correction`, `support` and `claim_request` — the intents where the
      // value actually is, and precisely the ones the narrow scope excluded.
      // The assembly is intent-agnostic: it looks up the sender, the event the
      // subject names, and what we already sent them, and every intent's
      // operator needs those.
      if (row.intent !== null) {
        try {
          briefing = await buildVendorInquiryBriefing(db, {
            id: row.id,
            fromAddress: row.fromAddress,
            subject: row.subject,
            parsedUrl: row.parsedUrl,
            bodyText: row.bodyText ?? row.bodyTextExcerpt ?? null,
            receivedAt: row.receivedAt ?? null,
          });
        } catch (err) {
          briefingError = err instanceof Error ? err.message : String(err);
        }
      }

      return {
        content: [
          jsonContent({
            id: row.id,
            received_at: row.receivedAt?.toISOString() ?? null,
            from_address: row.fromAddress,
            to_address: row.toAddress,
            subject: row.subject,
            intent: row.intent,
            status: row.status,
            // OPE-604, widened to every intent by OPE-764 scope 4. Null only
            // when the row has no classified intent at all, so a consumer can
            // still tell "not applicable" from "assembly failed" (which sets
            // `vendor_inquiry_briefing_error`).
            vendor_inquiry_briefing: briefing,
            ...(briefingError ? { vendor_inquiry_briefing_error: briefingError } : {}),
            ...(row.intent !== null
              ? {
                  vendor_inquiry_briefing_note:
                    "Assembled inputs only — NO reply prose is generated here, deliberately (OPE-604). Read `warnings` before quoting any date or figure to the sender: a `dates_confirmed=true with 0 active citations` row asserts dates nothing supports.",
                }
              : {}),
            reply_kind: row.replyKind,
            /**
             * OPE-763 — the sender-authenticity signals, report-only.
             *
             * `sender_auth` is derived so a consumer never re-parses the
             * header; `auth_results_raw` is kept verbatim so a consumer can
             * disagree with our derivation.
             *
             * NULL across the board means the row PREDATES capture
             * (drizzle/0259) — no backfill is possible, the headers were never
             * stored. That is a different fact from `sender_auth: "unknown"`,
             * which means we looked and the transport gave us nothing usable.
             */
            sender_auth: row.senderAuth,
            auth_results_raw: row.authResultsRaw,
            spf_result: row.spfResult,
            dkim_result: row.dkimResult,
            dmarc_result: row.dmarcResult,
            from_display_name: row.fromDisplayName,
            reply_to: row.replyTo,
            return_path: row.returnPath,
            sending_host: row.sendingHost,
            /**
             * OPE-944 — the ORIGINAL sender, sitting next to the forwarder's
             * verdict so the two can never be confused for one another.
             *
             * Every field above describes the hop that reached us. On a forward
             * that is the FORWARDER: `9fc287ef` reads `dkim=pass
             * header.d=gmail.com`, `sender_auth: partial` — all true, and all
             * about Carolyn's Gmail, not the Town of New Gloucester whose
             * packet we published a 59-vendor roster from.
             *
             * `unverifiable_inline_forward` is the value to read carefully: it
             * means the body IS a forward and the quoted `From:` line is prose
             * that nothing can check. It is not a failure — it is the absence
             * of evidence, stated so it cannot be mistaken for a pass.
             */
            original_sender_address: row.originalSenderAddress,
            original_sender_auth: row.originalSenderAuth,
            original_sender_domain_aligned:
              row.originalSenderDomainAligned === null
                ? null
                : row.originalSenderDomainAligned === 1,
            original_sender_note:
              row.originalSenderAuth === null
                ? "NULL — this row predates OPE-944 capture (drizzle/0280). An inline forward could in principle be re-read from the stored body; a signature never can, because no .eml was ever stored."
                : (ORIGINAL_SENDER_NOTES[row.originalSenderAuth] ??
                  "Report-only. Nothing routes, blocks, sends or changes trust on this value."),
            /**
             * OPE-764 — who this sender resolves to in our own data.
             *
             * `matched_entities` is the answer and carries EVERY match;
             * the scalars are the highest-confidence one. `portal.ct.gov`
             * legitimately matches two CT DEEP vendor rows, and reporting one
             * of them as "the" match would be a fabrication dressed as a
             * result.
             */
            matched_entities: safeJson<unknown[]>(row.matchedEntities, []),
            promoter_contacts: contactRows.map((r) =>
              presentPromoterContact(r.c, { companyName: r.companyName, slug: r.slug })
            ),
            matched_entity_type: row.matchedEntityType,
            matched_entity_id: row.matchedEntityId,
            match_basis: row.matchBasis,
            match_confidence: row.matchConfidence,
            match_note:
              row.matchBasis === null
                ? "NULL — this row predates OPE-764 resolution (drizzle/0260). Not backfilled by design: resolution reflects the entity graph AT RECEIPT, and stamping today's graph onto an older row would record a match that did not exist when the person wrote."
                : "Report-only — nothing routes, blocks, sends or changes trust on this. `confidence` is ORDINAL (contact-email 1 > website-domain 0.7 > brand-name 0.4), NOT a probability. Do NOT quote a matched record back to the sender unchecked: 90.7% of live events claim confirmed dates with no citation.",
            sender_auth_note:
              row.senderAuth === null
                ? "NULL — this row predates OPE-763 capture (drizzle/0259). Not recoverable; the headers were never stored."
                : "Report-only. Nothing routes, blocks or sends on this value. A display name that disagrees with the address, or a reply_to/return_path pointing elsewhere, is the classic spoof tell — read them together with sender_auth, not instead of it.",
            // OPE-761 — read this instead of `reply_kind` when the question is
            // "did we acknowledge them?". `null` means the ledger read failed,
            // which is distinguishable from `{auto_acked: false}`.
            acknowledgment,
            list_arrival: listArrival ?? null,
            // OPE-1285 — `items` is the parsed item list with each item's
            // disposition (matched / discrepancy / unmatched / skipped).
            newsletter: newsletter
              ? {
                  ...newsletter,
                  items: (() => {
                    try {
                      return newsletter.itemsJson ? JSON.parse(newsletter.itemsJson) : null;
                    } catch {
                      return null;
                    }
                  })(),
                }
              : null,
            workflow_instance_id: row.workflowInstanceId,
            message_id: row.messageId,
            parsed_url: row.parsedUrl,
            // Stated explicitly because it is a live trap: the column is
            // SINGULAR. An email whose body carried four links records one.
            parsed_url_note:
              "inbound_emails.parsed_url stores ONE url. If the body carried several, the others are not on this row — check event_data_citations for the event this produced.",
            body_text: row.bodyText ?? row.bodyTextExcerpt ?? null,
            body_text_is_excerpt_only: !row.bodyText && !!row.bodyTextExcerpt,
            ...(params.include_body_html ? { body_html: row.bodyHtml } : {}),
            raw_size: row.rawSize,
            error: row.error,
            resulting_event_id: row.resultingEventId,
            resulting_event: resulting[0] ?? null,
            resulting_event_note:
              "Singular by schema — an email that created several events records only one here (OPE-464).",
            enrich_on_match: enrichOnMatch,
            enrich_on_match_note:
              "OPE-1152 — one row per match against an EXISTING event: `dedup.enrich_proposed` (fill-empty proposals still STAGED for a human) or `dedup.enrich_nothing_staged` (`unstaged_fields` = carried by the email but the event already holds a different value; compare by hand). OPE-1506 — a `dedup.enrich_applied` row means fields WERE written (`applied_fields`, old → new, with citations). Each staged row's `auto_apply` is the auto-apply verdict: `basis` null + `reason` = declined and why (e.g. the sender is not `trusted` — see `sender_trust_status`); `auto_apply: null` = the rule never ran (no eligible field). `auto_apply.held` = fields a safety check kept staged, with the reason (John 2026-12-22: parking/accessibility text cut off mid-sentence; `vendor_fee_notes` is never auto-applied, so it is never eligible). `null` means the read failed. Empty = no match was staged from this email (or it predates OPE-1152).",
            refused_candidates: refusedCandidates,
            refused_candidates_note:
              "OPE-1956 — events the email lane REFUSED to create from this email (`reason`, e.g. `no-date` for a year-less recurring market), with the organizer's stated `schedule_text`, venue and times as extracted. Nothing was written for these; create one by hand if it is real. `venue`/`start_time`/`end_time` are null on refusals recorded before 2026-12-30. `null` means the read failed; empty = nothing was refused.",
            // OPE-1660 — the trust annotation the OPE-1506 `trusted` basis (and
            // the trusted fast-path) actually read. `unknown` covers "no row":
            // a sender the analyst regards as trusted is not trusted to the
            // pipeline until `set_email_sender_trust` records it.
            sender_trust_status: senderTrustStatus,
            attachment_count: row.attachmentCount,
            attachment_refs: refs,
            attachment_skips: skips,
            // OPE-1894 — one disposition per source this email carried: every
            // body URL (past the cap, denylisted and AI-answer ones included),
            // the body, each attachment. `null` = the submit routing never ran
            // for this row (or it predates drizzle/0465).
            source_dispositions: sourceDispositions,
            source_dispositions_summary: sourceDispositions
              ? summarizeDispositions(sourceDispositions)
              : null,
            source_dispositions_at: row.sourceDispositionsAt
              ? row.sourceDispositionsAt.toISOString()
              : null,
            attachment_ocr: ocr.map((o) => ({
              key: o.key,
              name: o.name,
              chars: o.chars,
              outcome: o.outcome,
              ...(params.include_ocr_text !== false ? { markdown: o.markdown } : {}),
            })),
            // OPE-409 — the previous wording read "it is not recoverable",
            // where "it" scans as THE ATTACHMENT. On 2026-08-21 an agent read it
            // that way, concluded a fair's official poster was unreachable, and
            // told John so — while the file sat in `attachment_refs` on this
            // same response. What is unrecoverable is the OCR TEXT.
            attachment_ocr_note:
              ocr.length === 0 && row.attachmentCount > 0
                ? "No OCR TEXT stored — discarded after extraction before OPE-499, and not regenerable. The ATTACHMENT ITSELF is retained: see attachment_refs[].key, and call fetch_inbound_attachment to read its bytes."
                : undefined,
          }),
        ],
      };
    }
  );

  // --- fetch_inbound_attachment --------------------------------------------
  //
  // OPE-409 step 2. The bytes of an inbound attachment have always been
  // reachable — anonymously, from the public CDN — and that is the exposure this
  // ticket exists to close. The moment it closes, the ONLY route is the
  // admin-gated `/api/admin/inbound-emails/[id]/attachments/[index]`, which
  // takes a browser session or the `X-Internal-Key` that only our own Workers
  // hold. Neither is callable by an agent holding an MCP token.
  //
  // So the lockdown cannot ship without this tool: closing the public path first
  // would trade a low-severity exposure for a real operational loss, namely the
  // ability to rescue photos the pipeline drops.
  //
  // Discoverability is part of the requirement, not a nicety. On 2026-08-21 an
  // agent working a live repair concluded a fair's official poster was
  // unrecoverable and told John so — the reasoning was "no MCP tool returns the
  // bytes", which was TRUE, and the conclusion was false, because the CDN was
  // serving it. A recovery path that only exists in a ticket gets rediscovered
  // the hard way. Hence this tool, and hence the `attachment_ocr_note` above
  // pointing straight at it.
  server.tool(
    "fetch_inbound_attachment",
    "Read the BYTES of one inbound-email attachment (poster, flyer, PDF) — base64, with its name and mime type. This is the authenticated recovery path: use it when an attachment's content matters and no OCR text was stored, and after the public inbound-attachments/ CDN prefix is closed. Get the index from get_inbound_email's attachment_refs. Read-only. Admin only.",
    {
      inbound_email_id: z.string().describe("inbound_emails.id"),
      index: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe("Position in attachment_refs, from get_inbound_email."),
    },
    async (params: { inbound_email_id: string; index: number }) => {
      if (!env?.INTERNAL_API_KEY && !env?.MAIN_APP) {
        return contentOf({
          ok: false,
          error: "unconfigured",
          detail:
            "Neither MAIN_APP binding nor INTERNAL_API_KEY is set on this Worker, so the authenticated attachment route cannot be reached.",
        });
      }

      let res: Response;
      try {
        res = await mainAppFetch(
          env,
          `/api/admin/inbound-emails/${encodeURIComponent(params.inbound_email_id)}/attachments/${params.index}`,
          "fetch"
        );
      } catch (err) {
        return contentOf({
          ok: false,
          error: "fetch-failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }

      if (!res.ok) {
        // Surface the real status. A 401 here means the internal key is wrong,
        // which is a deployment fault and must not read as "no such attachment".
        return contentOf({
          ok: false,
          error: `http-${res.status}`,
          detail:
            res.status === 401
              ? "The route rejected our internal key — a Worker configuration fault, not a missing attachment."
              : res.status === 404
                ? "No attachment at that index for that email."
                : await res.text().catch(() => ""),
        });
      }

      const buf = await res.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const contentType = res.headers.get("content-type") ?? "application/octet-stream";
      const disposition = res.headers.get("content-disposition") ?? "";
      const nameMatch = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);

      // Base64 inflates by ~4/3, and a tool response has to survive being read
      // by a model. Above the cap, return the metadata and say plainly that the
      // bytes were withheld — a truncated base64 blob is worse than none,
      // because it decodes to a corrupt file that looks like a real answer.
      const MAX_INLINE_BYTES = 1_500_000;
      if (bytes.byteLength > MAX_INLINE_BYTES) {
        // OPE-409 — over the cap is no longer a dead end.
        //
        // This branch used to return `{ok: true, inlined: false}` and stop: a
        // refusal that reports success. Measured across the archive it fired
        // for 52 of 88 attachments (59%), including all five of OPE-409's
        // reference-case photos at 3.67-5.49 MB — so the recovery path
        // declined the majority of what it exists to recover, and the 08-23
        // live proof passed only because it happened to use a 160 KB object.
        //
        // The cap itself stays. It is not arbitrary: base64 inflates 4/3 and
        // this result is read into a model's context, so a 7 MB object is a
        // ~9.3 MB string that no context holds. Raising it would move the
        // failure, not remove it. Instead the bytes leave the MCP channel
        // entirely, behind a 10-minute single-attachment slot — the same move
        // K17 made for uploads, pointed the other way.
        const slot = env
          ? await issueDownloadSlot(env, params.inbound_email_id, params.index)
          : null;
        return contentOf({
          ok: true,
          inlined: false,
          reason: "too-large",
          size: bytes.byteLength,
          max_inline_bytes: MAX_INLINE_BYTES,
          content_type: contentType,
          filename: nameMatch?.[1] ?? null,
          ...(slot
            ? {
                download_url: slot.download_url,
                expires_at: slot.expires_at,
                note: "Bytes withheld from this result (base64 of this size will not fit a model context). Fetch download_url directly — it needs no credential, serves the full object, and expires. It is on meetmeatthefair.com, not the CDN, so it also survives the inbound-attachments lockdown; upload_event_image can be handed this URL.",
              }
            : {
                download_url: null,
                note: "Bytes withheld, and minting a download slot FAILED — so this attachment is currently unreachable programmatically. That is a fault worth reporting, not a size limitation. A human can still download it from /admin/inbound-emails.",
              }),
        });
      }

      let binary = "";
      for (const b of bytes) binary += String.fromCharCode(b);

      return contentOf({
        ok: true,
        inlined: true,
        size: bytes.byteLength,
        content_type: contentType,
        filename: nameMatch?.[1] ?? null,
        base64: btoa(binary),
      });
    }
  );

  // OPE-409 — mint a short-lived download slot for one attachment.
  //
  // Returns null rather than throwing: a slot failure must not turn a
  // successful metadata read into an error, but it also must not be silent —
  // the caller reports it explicitly above, because "unreachable" and "too
  // large" demand different responses and had been rendering identically.
  async function issueDownloadSlot(
    e: NonNullable<typeof env>,
    inboundEmailId: string,
    index: number
  ): Promise<{ download_url: string; expires_at: string } | null> {
    try {
      const r = await mainAppFetch(
        e,
        "/api/admin/inbound-emails/attachment-download-slot",
        "fetch",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ inbound_email_id: inboundEmailId, index }),
        }
      );
      if (!r.ok) return null;
      const j = (await r.json()) as {
        success?: boolean;
        download_url?: string;
        expires_at?: string;
      };
      if (!j?.success || !j.download_url || !j.expires_at) return null;
      return { download_url: j.download_url, expires_at: j.expires_at };
    } catch {
      return null;
    }
  }

  // --- list_inbound_emails -------------------------------------------------
  server.tool(
    "list_inbound_emails",
    "List inbound emails with filters — the measurement surface the 2026-08-18 pass had to do by hand. Filter by intent, status, reply_kind, sender, and a received-at window. Returns a summary row each (no bodies); use get_inbound_email for one in full. Read-only. Admin only.",
    {
      intent: z.string().optional().describe("e.g. 'submit', 'photo_intake'"),
      status: z.string().optional().describe("e.g. 'received', 'replied', 'failed'"),
      reply_kind: z
        .string()
        .optional()
        .describe("e.g. 'ok-multi', 'no-url', 'no-url-prose-failed'"),
      from_address: z.string().optional().describe("Exact or partial sender address."),
      received_after: z.string().optional().describe("ISO date/datetime, inclusive."),
      received_before: z.string().optional().describe("ISO date/datetime, inclusive."),
      has_attachments: z
        .boolean()
        .optional()
        .describe("Only emails that arrived with attachments."),
      limit: z.number().int().min(1).max(200).optional().default(50),
    },
    async (params) => {
      const conds = [];
      if (params.intent) conds.push(eq(inboundEmails.intent, params.intent));
      if (params.status) conds.push(eq(inboundEmails.status, params.status));
      if (params.reply_kind) conds.push(eq(inboundEmails.replyKind, params.reply_kind));
      if (params.from_address)
        conds.push(containsCI(inboundEmails.fromAddress, params.from_address));
      if (params.received_after) {
        const d = new Date(params.received_after);
        if (!Number.isNaN(d.getTime())) conds.push(gte(inboundEmails.receivedAt, d));
      }
      if (params.received_before) {
        const d = new Date(params.received_before);
        if (!Number.isNaN(d.getTime())) conds.push(lte(inboundEmails.receivedAt, d));
      }

      const rows = await db
        .select({
          id: inboundEmails.id,
          receivedAt: inboundEmails.receivedAt,
          fromAddress: inboundEmails.fromAddress,
          toAddress: inboundEmails.toAddress,
          subject: inboundEmails.subject,
          intent: inboundEmails.intent,
          status: inboundEmails.status,
          replyKind: inboundEmails.replyKind,
          // OPE-763 — the two auth signals worth having in a LIST view. The
          // raw header and the per-method results stay on the detail read:
          // scanning a list, the question is "which of these did not
          // authenticate", and a NULL here means the row predates capture
          // rather than that the message failed.
          senderAuth: inboundEmails.senderAuth,
          fromDisplayName: inboundEmails.fromDisplayName,
          // OPE-764 — the recognition answer in a list view: WAS this sender
          // somebody we already hold, and on what evidence. The full match
          // array stays on the detail read.
          matchBasis: inboundEmails.matchBasis,
          matchedEntityType: inboundEmails.matchedEntityType,
          matchedEntityId: inboundEmails.matchedEntityId,
          attachmentCount: inboundEmails.attachmentCount,
          attachmentOcr: inboundEmails.attachmentOcr,
          resultingEventId: inboundEmails.resultingEventId,
          error: inboundEmails.error,
        })
        .from(inboundEmails)
        .where(conds.length > 0 ? and(...conds) : undefined)
        .orderBy(desc(inboundEmails.receivedAt))
        .limit(params.limit ?? 50);

      const filtered = params.has_attachments ? rows.filter((r) => r.attachmentCount > 0) : rows;

      return {
        content: [
          jsonContent({
            count: filtered.length,
            emails: filtered.map((r) => ({
              inbound_email_id: r.id,
              received_at: r.receivedAt?.toISOString() ?? null,
              from_address: r.fromAddress,
              to_address: r.toAddress,
              subject: r.subject,
              intent: r.intent,
              status: r.status,
              reply_kind: r.replyKind,
              attachment_count: r.attachmentCount,
              has_stored_ocr: !!r.attachmentOcr,
              resulting_event_id: r.resultingEventId,
              error: r.error,
            })),
          }),
        ],
      };
    }
  );

  // --- get_sent_emails -----------------------------------------------------
  server.tool(
    "get_sent_emails",
    "Read what we actually TOLD a submitter — the ledgered outbound side, including the rendered body. Filter by inbound_email_id, message_id, or recipient. Note this is different from list_pending_replies, which only shows replies the EMAIL_REPLY_ENABLED gate REFUSED to send; this shows what went out. Read-only. Admin only.",
    {
      inbound_email_id: z
        .string()
        .optional()
        .describe("Replies sent in response to this inbound email."),
      message_id: z.string().optional().describe("A specific ledger row."),
      recipient: z.string().optional().describe("Exact or partial recipient address."),
      include_body: z.boolean().optional().default(true),
      limit: z.number().int().min(1).max(100).optional().default(20),
    },
    async (params) => {
      const conds = [];
      if (params.inbound_email_id)
        conds.push(eq(emailSendLedger.inboundEmailId, params.inbound_email_id));
      if (params.message_id) conds.push(eq(emailSendLedger.messageId, params.message_id));
      if (params.recipient) conds.push(containsCI(emailSendLedger.recipient, params.recipient));

      if (conds.length === 0) {
        return {
          content: [
            jsonContent({
              error: "filter_required",
              detail:
                "Pass inbound_email_id, message_id or recipient. An unfiltered dump of outbound mail is not a useful read and is a lot of contributor PII.",
            }),
          ],
        };
      }

      const rows = await db
        .select()
        .from(emailSendLedger)
        .where(and(...conds))
        .orderBy(desc(emailSendLedger.sentAt))
        .limit(params.limit ?? 20);

      return {
        content: [
          jsonContent({
            count: rows.length,
            sent: rows.map((r) => ({
              message_id: r.messageId,
              sent_at: r.sentAt?.toISOString() ?? null,
              recipient: r.recipient,
              subject: r.subject,
              source: r.source,
              provider: r.provider,
              status: r.status,
              delivery_status: r.deliveryStatus,
              delivery_detail: r.deliveryDetail,
              error: r.error,
              inbound_email_id: r.inboundEmailId,
              ...(params.include_body !== false
                ? { body_text: r.bodyText, body_html: r.bodyHtml }
                : {}),
            })),
          }),
        ],
      };
    }
  );

  // --- get_workflow_instance (OPE-501) -------------------------------------
  server.tool(
    "get_workflow_instance",
    "Open a Workflow run by its workflow_instance_id (or by inbound_email_id) — the identifier that was previously surfaced everywhere and accepted by nothing. Returns the live instance status from the Workflows binding PLUS the per-step record: which steps ran, which were SKIPPED and why, and the source list the pipeline fanned out over. Use this to tell 'the step ran and produced nothing' apart from 'the step never ran' — different defects with different fixes. Read-only. Admin only.",
    {
      workflow_instance_id: z.string().optional(),
      inbound_email_id: z
        .string()
        .optional()
        .describe("Resolve the run from the email that caused it."),
    },
    async (params) => {
      let instanceId = params.workflow_instance_id ?? null;
      let emailId = params.inbound_email_id ?? null;

      if (!instanceId && !emailId) {
        return {
          content: [jsonContent({ error: "workflow_instance_id_or_inbound_email_id_required" })],
          isError: true,
        };
      }

      // Resolve either direction (item 3).
      if (!instanceId && emailId) {
        const [row] = await db
          .select({ wf: inboundEmails.workflowInstanceId })
          .from(inboundEmails)
          .where(eq(inboundEmails.id, emailId))
          .limit(1);
        instanceId = row?.wf ?? null;
        if (!instanceId) {
          return {
            content: [
              jsonContent({
                error: "no_workflow_instance_for_email",
                inbound_email_id: emailId,
                detail:
                  "The email row carries no workflow_instance_id — it may predate the workflow, or never have been routed.",
              }),
            ],
            isError: true,
          };
        }
      }

      const steps = await db
        .select()
        .from(workflowRunSteps)
        .where(eq(workflowRunSteps.instanceId, instanceId as string))
        .orderBy(workflowRunSteps.recordedAt);

      if (!emailId) emailId = steps[0]?.inboundEmailId ?? null;

      // Live instance state from the binding. This is INSTANCE-level only —
      // Cloudflare's WorkflowInstance.status() returns { status, error?, output? }
      // and never per-step history, which is exactly why the steps above are
      // persisted rather than read back.
      let liveStatus: unknown = null;
      let liveStatusError: string | null = null;
      if (env?.INBOUND_EMAIL) {
        try {
          const inst = await env.INBOUND_EMAIL.get(instanceId as string);
          liveStatus = await inst.status();
        } catch (err) {
          liveStatusError = err instanceof Error ? err.message : String(err);
        }
      } else {
        liveStatusError = "INBOUND_EMAIL binding not available in this context";
      }

      const resulting = emailId
        ? await db
            .select({ id: events.id, name: events.name, slug: events.slug, status: events.status })
            .from(events)
            .where(
              eq(
                events.id,
                sql`(SELECT resulting_event_id FROM inbound_emails WHERE id = ${emailId})`
              )
            )
            .limit(1)
        : [];

      return {
        content: [
          jsonContent({
            workflow_instance_id: instanceId,
            inbound_email_id: emailId,
            live_status: liveStatus,
            live_status_error: liveStatusError,
            live_status_note:
              "Instance-level only. Cloudflare's WorkflowInstance.status() returns { status, error?, output? } and carries no per-step history; `steps` below is the persisted record.",
            step_count: steps.length,
            steps: steps.map((s2) => ({
              step: s2.stepName,
              status: s2.status,
              detail: s2.detail ? safeJson<unknown>(s2.detail, s2.detail) : null,
              duration_ms: s2.durationMs,
              recorded_at: s2.recordedAt?.toISOString() ?? null,
            })),
            steps_note:
              steps.length === 0
                ? "No step records. Runs before OPE-501 shipped are opaque — this is not backfillable."
                : undefined,
            resulting_event: resulting[0] ?? null,
          }),
        ],
      };
    }
  );
}
