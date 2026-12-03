// I1 vendor-enrichment dispatcher (Dev-Brief-I1, 2026-06-13) — MCP Worker queue
// consumer. One message = one vendor to enrich. The consumer fetches the
// vendor's own website (Browser-Rendering escalation), extracts fill-empty-only
// contact fields, applies the §5 safety rules, and STAGES proposals in
// vendor_enrichment_candidates. Nothing touches the live vendor row in dry-run
// mode (the Phase-1 default).
//
// Resilience: per-message try/ack/retry like the SYN1 dispatcher. A fetch miss
// is NOT a failure — a dead site is itself a signal; we stamp the attempt and
// ack. Only an unexpected DB error retries → DLQ after max_retries.
import { runChunkedInsert } from "@takemetothefair/utils";
import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { vendors, vendorEnrichmentCandidates } from "../schema.js";
import { getDb, type Db } from "../db.js";
import { logError } from "../logger.js";
import {
  logEnrichment,
  recomputeVendorCompleteness,
  triggerIndexNow,
  publicUrlFor,
} from "../helpers.js";
import { fetchVendorSite } from "./fetch-site.js";
import { extractVendorContact } from "./extract.js";
import { applyHumanVeto } from "./human-veto.js";
import { writeGuardedFills } from "./guarded-fill.js";
import { buildEnrichmentResult, domainLabel, sourceDomainRelatesToVendor } from "./safety-rules.js";
import type { VendorRowForEnrichment } from "./types.js";
import { restageCreatedAt } from "./restage-created-at.js";

/**
 * The auto-merge DECISION, separated from the write.
 *
 * Extracted for OPE-512 so the rule every gate guard depends on — "a flagged
 * candidate never auto-merges" — is testable without a database. That rule is
 * load-bearing far beyond this ticket: OPE-511's source-domain flags, the
 * city/state/area-code mismatches and the closed-business flag all block
 * merging through this single line, so if it ever stopped honouring flags,
 * several guards would silently stop guarding at once.
 */
export function decideFills(
  candidates: {
    field: string;
    proposedValue: string;
    currentValue: string | null;
    flags: string[];
  }[],
  fieldToColumn: Record<string, string>
): { update: Record<string, string>; applied: string[] } {
  const update: Record<string, string> = {};
  const applied: string[] = [];
  for (const c of candidates) {
    if (c.flags.length > 0) continue; // flagged → manual review only
    if (c.currentValue != null) continue; // not a true fill
    const col = fieldToColumn[c.field];
    if (!col) continue;
    update[col] = c.proposedValue;
    applied.push(c.field);
  }
  return { update, applied };
}

/** The column map the live path uses, exported so a test cannot drift from it.
 *  `description` is absent on purpose — it is never auto-published (§5). */
export const AUTO_MERGE_COLUMNS: Record<string, string> = {
  contact_phone: "contactPhone",
  contact_email: "contactEmail",
  social_links: "socialLinks",
  address: "address",
  city: "city",
  state: "state",
};

/** Test seam: the decision only, with the real column map. */
export function applyFillsForTest(
  candidates: {
    field: string;
    proposedValue: string;
    currentValue: string | null;
    flags: string[];
  }[]
): string[] {
  return decideFills(candidates, AUTO_MERGE_COLUMNS).applied;
}

/** Contact fields where one shared value across vendors is a duplicate signal.
 *  Address/city/state are deliberately excluded — two real vendors at one
 *  fairground or in one town share those legitimately and constantly. */
const SHARED_VALUE_FIELDS = new Set(["contact_phone", "contact_email"]);

/**
 * OPE-512 — mark any contact candidate whose value is already proposed for a
 * different vendor.
 *
 * Mutates `candidates` in place so the flag reaches BOTH the staged row and the
 * in-memory list `applyFills` reads; returning a copy would leave the live path
 * merging a value the queue shows as flagged.
 *
 * Best-effort: a lookup failure leaves the candidates unflagged and staged
 * rather than sinking the run — the same posture as the rest of this file. It
 * fails OPEN on purpose, because auto-merge is off and every candidate is
 * reviewed by a human today; when auto-merge is turned on under OPE-374 this
 * assumption is worth revisiting.
 */
async function flagDuplicateContactValues(
  db: Db,
  vendorId: string,
  candidates: { field: string; proposedValue: string; flags: string[] }[]
): Promise<void> {
  const contact = candidates.filter((c) => SHARED_VALUE_FIELDS.has(c.field));
  if (contact.length === 0) return;
  try {
    for (const c of contact) {
      const [hit] = await db
        .select({ otherVendorId: vendorEnrichmentCandidates.vendorId })
        .from(vendorEnrichmentCandidates)
        .where(
          and(
            eq(vendorEnrichmentCandidates.proposedField, c.field),
            eq(vendorEnrichmentCandidates.proposedValue, c.proposedValue),
            ne(vendorEnrichmentCandidates.vendorId, vendorId)
          )
        )
        .limit(1);
      if (hit && !c.flags.includes("duplicate_value_across_vendors")) {
        c.flags.push("duplicate_value_across_vendors");
      }
    }
  } catch {
    // See the docblock: fail open, do not sink the enrichment run.
  }
}

/**
 * OPE-511 — another vendor on this same website whose NAME matches its domain.
 *
 * Deliberately narrow. Sharing a domain is not by itself evidence of anything
 * (franchises, listing sites, a parent company), so the match also has to point
 * at the other vendor: `udderlygutters.com` matches "Udderly Gutters" and not
 * "Third Shift Fabrication", which is what makes the page theirs rather than
 * merely shared.
 *
 * Returns the other vendor's name for the log, or null. A null means "no such
 * vendor found", never "checked and clean" — the affinity flag covers the rest.
 */
async function findVendorClaimingDomain(
  db: ReturnType<typeof getDb>,
  vendorId: string,
  sourceUrl: string
): Promise<string | null> {
  const label = domainLabel(sourceUrl);
  if (!label) return null;
  try {
    const others = await db
      .select({ id: vendors.id, businessName: vendors.businessName, website: vendors.website })
      .from(vendors)
      .where(and(ne(vendors.id, vendorId), isNotNull(vendors.website)))
      .limit(5000);
    for (const o of others) {
      if (!o.website) continue;
      if (domainLabel(o.website) !== label) continue;
      if (sourceDomainRelatesToVendor(o.businessName, sourceUrl)) return o.businessName;
    }
  } catch {
    // A lookup failure must not sink the enrichment run; the affinity flag
    // still applies and the candidate still stages.
    return null;
  }
  return null;
}

/** One enrichment job. */
export interface VendorEnrichmentMessage {
  vendorId: string;
  /** Groups a cron batch (or 'manual-<uuid>' for enrich_vendor). */
  jobRunId: string;
  /** Dry-run stages only; live applies non-flagged fills (Phase 2). */
  dryRun: boolean;
}

type QueueMessage<T> = { body: T; ack: () => void; retry: () => void };
type Batch<T> = { queue: string; messages: readonly QueueMessage<T>[] };

/** The subset of Env the enrichment path needs. */
export interface EnrichmentEnv {
  DB: D1Database;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_BROWSER_RENDERING_TOKEN?: string;
  MAIN_APP?: { fetch: typeof fetch };
  MAIN_APP_URL?: string;
  INTERNAL_API_KEY?: string;
}

export async function handleEnrichmentBatch(
  batch: Batch<VendorEnrichmentMessage>,
  env: EnrichmentEnv
): Promise<void> {
  const db = getDb(env.DB);
  for (const msg of batch.messages) {
    try {
      await processEnrichmentJob(db, env, msg.body);
      msg.ack();
    } catch (err) {
      await logError(env.DB, {
        level: "warn",
        source: "mcp:enrichment:dispatch",
        message: "vendor enrichment failed; retrying",
        error: err,
        context: { vendorId: msg.body?.vendorId, jobRunId: msg.body?.jobRunId },
      });
      msg.retry();
    }
  }
}

const VENDOR_COLUMNS = {
  id: vendors.id,
  businessName: vendors.businessName,
  slug: vendors.slug,
  website: vendors.website,
  contactPhone: vendors.contactPhone,
  contactEmail: vendors.contactEmail,
  socialLinks: vendors.socialLinks,
  address: vendors.address,
  city: vendors.city,
  state: vendors.state,
  description: vendors.description,
  deletedAt: vendors.deletedAt,
} as const;

/**
 * Enrich one vendor end-to-end. Exported so the synchronous enrich_vendor MCP
 * tool can reuse the exact same path (no queue) and return the result inline.
 */
export async function processEnrichmentJob(
  db: Db,
  env: EnrichmentEnv,
  msg: VendorEnrichmentMessage
): Promise<EnrichmentRunSummary> {
  const [row] = await db
    .select(VENDOR_COLUMNS)
    .from(vendors)
    .where(eq(vendors.id, msg.vendorId))
    .limit(1);

  if (!row) return { vendorId: msg.vendorId, outcome: "not_found" };
  if (row.deletedAt) return { vendorId: msg.vendorId, outcome: "skipped", reason: "deleted" };
  if (!row.website || row.website.trim() === "") {
    await stampAttempt(db, msg.vendorId);
    await logEnrichment(db, {
      targetType: "vendor",
      targetId: msg.vendorId,
      source: "browser_enrich",
      status: "skipped",
      notes: "no website on file",
    });
    return { vendorId: msg.vendorId, outcome: "skipped", reason: "no_website" };
  }

  const sourceUrl = row.website.trim();
  const fetched = await fetchVendorSite(sourceUrl, env);
  if (!fetched.ok || !fetched.html) {
    // A dead/blocked site: stamp + log, then ack. Not a retryable error.
    await stampAttempt(db, msg.vendorId);
    await logEnrichment(db, {
      targetType: "vendor",
      targetId: msg.vendorId,
      source: "browser_enrich",
      status: "failure",
      notes: `fetch failed: ${fetched.failReason ?? "unknown"}`,
    });
    return { vendorId: msg.vendorId, outcome: "fetch_failed", reason: fetched.failReason };
  }

  const extraction = extractVendorContact(fetched.html, sourceUrl);
  const vendorRow: VendorRowForEnrichment = {
    id: row.id,
    businessName: row.businessName,
    website: row.website,
    contactPhone: row.contactPhone,
    contactEmail: row.contactEmail,
    socialLinks: row.socialLinks,
    address: row.address,
    city: row.city,
    state: row.state,
    description: row.description,
  };
  // OPE-511 — is this website actually somebody ELSE's?
  //
  // 564 vendors (22% of those with a site) share 180 domains, so "the vendor's
  // own website" is not a reliable authority — it is the field that gets
  // contaminated. When another vendor lists the same site AND the domain
  // matches THEIR name rather than ours, the page is theirs and everything on
  // it is suspect. That is the `Third Shift Fabrication` / `Udderly Gutters`
  // specimen exactly.
  const domainClaimedByVendor = await findVendorClaimingDomain(db, row.id, sourceUrl);

  const result = buildEnrichmentResult(vendorRow, extraction, {
    sourceUrl,
    finalUrl: fetched.finalUrl,
    domainClaimedByVendor,
  });

  // --- Domain problem: flag the vendor, stage nothing ---
  if (result.domainProblem) {
    await db
      .update(vendors)
      .set({ domainHijacked: true, enrichmentAttemptedAt: new Date() })
      .where(eq(vendors.id, msg.vendorId));
    await logEnrichment(db, {
      targetType: "vendor",
      targetId: msg.vendorId,
      source: "browser_enrich",
      status: "skipped",
      notes: `domain problem: ${result.domainProblem}`,
    });
    return {
      vendorId: msg.vendorId,
      outcome: "domain_problem",
      domainProblem: result.domainProblem,
      fetchMethod: fetched.fetchMethod,
    };
  }

  // OPE-512 — a contact value already proposed for ANOTHER vendor.
  //
  // Auto-merging these writes one phone or email onto several live vendor rows.
  // Three of the four clusters OPE-374 sampled are benign — one business with
  // several listings — and that is exactly why they must not merge: the shared
  // value is the cheapest duplicate-vendor signal we have, and merging it
  // silently turns a dedup lead into two rows nobody can distinguish later.
  //
  // Measured on prod 2026-08-23: 37 clusters over 77 vendors, and the names say
  // it plainly — "Gryffon Ridge" / "Gryphon Ridge Spice Merchants", "Hamlin's
  // Marina" / "Hamlin's Marine", "603 Perfect Blend LLC" / "603 Perfect Blend".
  //
  // Flagged at STAGING rather than at the merge step, deliberately: a flag on
  // the candidate row means the existing "no flagged candidate auto-merges"
  // rule in applyFills does the blocking, the dry-run and live paths agree by
  // construction, and a human draining the queue can SEE why it is there. A
  // check bolted onto the merge step alone would be invisible in the queue.
  await flagDuplicateContactValues(db, msg.vendorId, result.candidates);

  // OPE-249 — a value a human already REJECTED or REVERTED stages flagged, so
  // applyFills (which skips flagged rows) cannot put it straight back. Shared
  // with the promoter lane; see human-veto.ts for the measured specimens.
  applyHumanVeto(
    result.candidates,
    await db
      .select({
        field: vendorEnrichmentCandidates.proposedField,
        value: vendorEnrichmentCandidates.proposedValue,
        decision: vendorEnrichmentCandidates.decision,
      })
      .from(vendorEnrichmentCandidates)
      .where(
        and(
          eq(vendorEnrichmentCandidates.vendorId, msg.vendorId),
          // The vendor lane has no 'reverted' state — a rejection is its only veto.
          eq(vendorEnrichmentCandidates.decision, "rejected")
        )
      )
  );

  // Always refresh the staged proposals for this vendor (idempotent re-run).
  // OPE-1744 — read the pending rows' stamps BEFORE the delete, so an
  // unchanged proposal keeps its created_at and is not re-counted as inflow.
  const priorPending = await db
    .select({
      field: vendorEnrichmentCandidates.proposedField,
      value: vendorEnrichmentCandidates.proposedValue,
      createdAt: vendorEnrichmentCandidates.createdAt,
    })
    .from(vendorEnrichmentCandidates)
    .where(
      and(
        eq(vendorEnrichmentCandidates.vendorId, msg.vendorId),
        eq(vendorEnrichmentCandidates.decision, "pending")
      )
    );

  await db
    .delete(vendorEnrichmentCandidates)
    .where(
      and(
        eq(vendorEnrichmentCandidates.vendorId, msg.vendorId),
        eq(vendorEnrichmentCandidates.decision, "pending")
      )
    );

  const now = new Date();
  const createdAtFor = restageCreatedAt(priorPending, now);
  if (result.candidates.length > 0) {
    // OPE-1185 — chunked to D1's 100-param cap (~14 params/row: >7 candidates 500'd).
    await runChunkedInsert(result.candidates, (chunk) =>
      db.insert(vendorEnrichmentCandidates).values(
        chunk.map((c) => ({
          vendorId: msg.vendorId,
          jobRunId: msg.jobRunId,
          proposedField: c.field,
          currentValue: c.currentValue,
          proposedValue: c.proposedValue,
          sourceUrl,
          extractionMethod: c.method,
          fetchMethod: fetched.fetchMethod,
          confidence: c.confidence,
          flags: JSON.stringify(c.flags),
          createdAt: createdAtFor(c.field, c.proposedValue),
          decision: "pending" as const,
        }))
      )
    );
  }

  const fieldsChanged = result.candidates.map((c) => c.field);

  if (msg.dryRun) {
    await stampAttempt(db, msg.vendorId);
    await logEnrichment(db, {
      targetType: "vendor",
      targetId: msg.vendorId,
      source: "browser_enrich",
      status: result.candidates.length > 0 ? "success" : "skipped",
      fieldsChanged,
      notes: `dry-run: ${result.candidates.length} candidate(s) staged${
        result.vendorFlags.length ? `; flags=${result.vendorFlags.join(",")}` : ""
      }${result.suppressedNoOps ? `; no-ops suppressed=${result.suppressedNoOps}` : ""}`,
    });
    return {
      vendorId: msg.vendorId,
      outcome: "staged",
      candidateCount: result.candidates.length,
      vendorFlags: result.vendorFlags,
      fetchMethod: fetched.fetchMethod,
    };
  }

  // --- Phase 2: live auto-merge (only un-flagged fills) ---
  const applied = await applyFills(db, msg.vendorId, result.candidates);
  await stampAttempt(db, msg.vendorId);
  await logEnrichment(db, {
    targetType: "vendor",
    targetId: msg.vendorId,
    source: "browser_enrich",
    status: applied.length > 0 ? "success" : "skipped",
    fieldsChanged: applied,
    // OPE-504 — vendorFlags used to be recorded ONLY on the dry-run path, so
    // on the live path `non_business_website` and friends existed nowhere
    // durable. That mattered the moment no-op candidates were suppressed:
    // the redundant `website` candidate row was the flag's only trace here.
    notes: `auto-merge: applied ${applied.length} field(s)${
      result.vendorFlags.length ? `; flags=${result.vendorFlags.join(",")}` : ""
    }${result.suppressedNoOps ? `; no-ops suppressed=${result.suppressedNoOps}` : ""}`,
  });
  if (applied.length > 0) {
    await recomputeVendorCompleteness(db, msg.vendorId);
    // IndexNow re-crawl for the now-richer vendor page.
    await triggerIndexNow(publicUrlFor("vendors", row.slug), env, "vendor-enrich-merge");
  }
  return {
    vendorId: msg.vendorId,
    outcome: "merged",
    candidateCount: result.candidates.length,
    appliedFields: applied,
    vendorFlags: result.vendorFlags,
    fetchMethod: fetched.fetchMethod,
  };
}

/**
 * Apply only safe fills: a fresh value into an empty column, with NO flags.
 * Flagged or conflict candidates stay staged for manual review. Returns the
 * list of vendor columns actually written, and marks those candidate rows
 * 'auto_merged'.
 */
async function applyFills(
  db: Db,
  vendorId: string,
  candidates: {
    field: string;
    proposedValue: string;
    currentValue: string | null;
    flags: string[];
  }[]
): Promise<string[]> {
  // ONE map, shared with `applyFillsForTest`. A second copy here is exactly how
  // a test starts asserting against a column set production no longer uses.
  const { update, applied: decided } = decideFills(candidates, AUTO_MERGE_COLUMNS);
  if (decided.length === 0) return [];
  // OPE-1393 (CLB6) — `decideFills` judged "empty" from the row read BEFORE the
  // site fetch. Each write re-checks `col IS NULL` so a value an operator typed
  // in meanwhile is never overwritten; only the fills that land count.
  const applied = await writeGuardedFills(
    db,
    vendors,
    vendors.id,
    vendorId,
    decided.map((field) => {
      const key = AUTO_MERGE_COLUMNS[field];
      return { field, key, value: update[key], readValue: null };
    })
  );
  if (applied.length === 0) return [];
  // Mark ONLY the fields we actually applied as auto_merged. Flagged/conflict
  // candidates (e.g. a city_mismatch) stay 'pending' for manual review.
  await db
    .update(vendorEnrichmentCandidates)
    .set({ decision: "auto_merged", reviewedAt: new Date(), reviewedBy: "auto-merge" })
    .where(
      and(
        eq(vendorEnrichmentCandidates.vendorId, vendorId),
        eq(vendorEnrichmentCandidates.decision, "pending"),
        inArray(vendorEnrichmentCandidates.proposedField, applied)
      )
    );
  return applied;
}

/** Stamp enrichment_attempted_at so the cron rotates forward (any outcome). */
async function stampAttempt(db: Db, vendorId: string): Promise<void> {
  await db
    .update(vendors)
    .set({ enrichmentAttemptedAt: new Date() })
    .where(eq(vendors.id, vendorId));
}

export interface EnrichmentRunSummary {
  vendorId: string;
  outcome: "staged" | "merged" | "domain_problem" | "fetch_failed" | "skipped" | "not_found";
  reason?: string;
  candidateCount?: number;
  appliedFields?: string[];
  vendorFlags?: string[];
  domainProblem?: string;
  fetchMethod?: string;
}
