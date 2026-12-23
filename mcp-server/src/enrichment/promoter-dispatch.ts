// Promoter pre-extraction dispatcher (OPE-36) — the promoter analog of the
// vendor-enrichment dispatch. One message = one promoter to enrich. The queue
// consumer fetches the promoter's own website (Browser-Rendering escalation),
// extracts fill-empty-only signals (og:image hero/logo, contact, social,
// description), STAGES proposals in promoter_enrichment_candidates, and — when
// the message is live (not dry-run) — auto-applies only the high-confidence
// ones (hero, single tel/mailto contact, recognized social domains,
// non-placeholder description).
//
// Resilience mirrors the vendor dispatcher: per-message try/ack/retry with
// exponential backoff. A fetch miss is NOT a retryable failure — a dead/blocked
// site is itself a signal; we mark BLOCKED (+ reason) and ack. Only an
// unexpected DB error retries → DLQ after max_retries.
import {
  buildFieldHistoryRows,
  recordFieldHistory,
  systemActor,
} from "@takemetothefair/db-schema/field-history";
import { and, eq, inArray } from "drizzle-orm";
import { applyHumanVeto } from "./human-veto.js";
import {
  computePromoterEnrichment,
  isPlaceholderDescription,
  PROMOTER_ENRICHMENT_EXHAUST_AFTER,
} from "@takemetothefair/constants";
import {
  sanitizeScrapedDescription,
  runChunkedInsert,
  computeRuleAgreement,
} from "@takemetothefair/utils";
import { promoters, promoterEnrichmentCandidates } from "../schema.js";
import { getDb, type Db } from "../db.js";
import { logError } from "../logger.js";
import { logEnrichment } from "../helpers.js";
import { isCeasedPromoter } from "../promoters/succession.js";
import { fetchVendorSite } from "./fetch-site.js";
import { extractPromoterSignals, type PromoterExtraction } from "./promoter-extract.js";
import { probePromoterImage } from "./promoter-image.js";
import { contactPageSignals, findContactLink } from "./contact-page.js";
import { writeGuardedFills, type GuardedFill } from "./guarded-fill.js";
import { jsonLdIdentitySummary } from "./extract.js";
import { applyPromoterSanityFlags, logoBelowIconSize } from "./promoter-sanity.js";
import { restageCreatedAt } from "./restage-created-at.js";

/** One promoter pre-extraction job. */
export interface PromoterEnrichmentMessage {
  promoterId: string;
  /** Groups a cron batch (or 'manual-<uuid>' for enrich_promoter). */
  jobRunId: string;
  /** Dry-run stages only; live also auto-applies high-confidence fills. */
  dryRun: boolean;
}

type QueueMessage<T> = {
  body: T;
  attempts?: number;
  ack: () => void;
  retry: (opts?: { delaySeconds?: number }) => void;
};
type Batch<T> = { queue: string; messages: readonly QueueMessage<T>[] };

/** The subset of Env the promoter-enrichment path needs (mirrors EnrichmentEnv). */
export interface PromoterEnrichmentEnv {
  DB: D1Database;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_BROWSER_RENDERING_TOKEN?: string;
  MAIN_APP?: { fetch: typeof fetch };
  MAIN_APP_URL?: string;
  INTERNAL_API_KEY?: string;
  ENRICHMENT_DRY_RUN?: string;
}

/** Promoter enrichment_blocked_reason values this dispatcher sets. */
type BlockedReason = "host_gated" | "js_gated" | "stale";

/** Map a fetchVendorSite failReason → a promoter enrichment_blocked_reason. */
function mapBlockedReason(failReason: string | undefined): BlockedReason {
  const r = failReason ?? "";
  if (r === "ssrf-blocked" || r === "bad-protocol" || r === "invalid-url") return "host_gated";
  // Browser-Rendering escalation was attempted and also failed → JS-gated.
  if (r.includes("br=")) return "js_gated";
  return "stale";
}

export async function handlePromoterEnrichmentBatch(
  batch: Batch<PromoterEnrichmentMessage>,
  env: PromoterEnrichmentEnv
): Promise<void> {
  const db = getDb(env.DB);
  for (const msg of batch.messages) {
    try {
      await processPromoterEnrichmentJob(db, env, msg.body);
      msg.ack();
    } catch (err) {
      await logError(env.DB, {
        level: "warn",
        source: "mcp:promoter-enrichment:dispatch",
        message: "promoter enrichment failed; retrying",
        error: err,
        context: { promoterId: msg.body?.promoterId, jobRunId: msg.body?.jobRunId },
      });
      // Exponential backoff on the message's own attempt counter (cap 5 min).
      const attempts = msg.attempts ?? 1;
      const delaySeconds = Math.min(300, 2 ** attempts);
      msg.retry({ delaySeconds });
    }
  }
}

const PROMOTER_COLUMNS = {
  id: promoters.id,
  companyName: promoters.companyName,
  slug: promoters.slug,
  website: promoters.website,
  // OPE-1706 — the phone-region check compares an area code with this.
  state: promoters.state,
  heroImageUrl: promoters.heroImageUrl,
  logoUrl: promoters.logoUrl,
  description: promoters.description,
  socialLinks: promoters.socialLinks,
  contactEmail: promoters.contactEmail,
  contactPhone: promoters.contactPhone,
  enrichmentStatus: promoters.enrichmentStatus,
  enrichmentZeroYieldStreak: promoters.enrichmentZeroYieldStreak,
  enrichmentEmptyAttempts: promoters.enrichmentEmptyAttempts,
  operatingStatus: promoters.operatingStatus,
} as const;

/** Proposed-field → live promoter column (all six are review-applicable). */
const FIELD_TO_COLUMN: Record<string, keyof typeof promoters.$inferInsert> = {
  hero: "heroImageUrl",
  logo: "logoUrl",
  description: "description",
  social_links: "socialLinks",
  contact_email: "contactEmail",
  contact_phone: "contactPhone",
};

interface Proposal {
  field: string;
  proposedValue: string;
  method: string;
  confidence: number;
  flags: string[];
  /** Eligible for high-confidence auto-apply on a live (non-dry-run) run. */
  autoApply: boolean;
  /** OPE-1689 — the page this value came from, when it is not the homepage. */
  sourceUrl?: string;
}

function isEmpty(v: string | null | undefined): boolean {
  return v == null || v.trim() === "" || v.trim() === "{}" || v.trim() === "[]";
}

const AFFINITY_STOPWORDS = new Set(["the", "and", "inc", "llc", "org", "com", "net", "www"]);

function nameTokens(s: string | null | undefined): string[] {
  return (s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, " ")
    .split(" ")
    .filter((t) => t.length >= 3 && !AFFINITY_STOPWORDS.has(t));
}

/** The website's host label without www/TLD: `worcester4h.org` → `worcester4h`. */
function siteLabel(website: string | null | undefined): string | null {
  try {
    const host = new URL(website ?? "").hostname.toLowerCase().replace(/^www\./, "");
    const parts = host.split(".");
    return parts.length >= 2 ? parts[parts.length - 2] : null;
  } catch {
    return null;
  }
}

/**
 * A handle that identifies an account without NAMING it — a YouTube channel id
 * (`UCLn8aDb85tYvY…`), `profile.php?id=…`, a numeric group/page, or a bare path
 * word. It cannot show affinity either way, so it is not evidence.
 */
const SOCIAL_PATH_WORDS = new Set([
  "profilephp",
  "groups",
  "pages",
  "channel",
  "events",
  "showcase",
  "videos",
  "streams",
  "featured",
  "about",
  "user",
  "c",
]);

function isOpaqueHandle(handle: string): boolean {
  if (/^uc[a-z0-9]{20,}$/.test(handle)) return true;
  if (/^\d+$/.test(handle) || /\d{6,}/.test(handle)) return true;
  return SOCIAL_PATH_WORDS.has(handle);
}

/** The NAMED handle: the last path segment that is not a path word
 *  (`youtube.com/@holycrosslutheran-kennebunk/streams` → `holycrosslutherankennebunk`). */
function namedHandleOf(url: string): string | null {
  let segments: string[];
  try {
    segments = new URL(url).pathname.split("/").filter(Boolean);
  } catch {
    return null;
  }
  const words = segments.map((seg) => seg.toLowerCase().replace(/[^a-z0-9]/g, ""));
  while (words.length > 0 && SOCIAL_PATH_WORDS.has(words[words.length - 1])) words.pop();
  return words.length > 0 ? words[words.length - 1] || null : null;
}

/**
 * OPE-963 — does this social payload look like the promoter's OWN accounts?
 *
 * True when at least one NAMED handle contains one of the promoter's name
 * tokens (≥3 chars, stopwords removed), or it and the website's host label
 * contain one another. Opaque handles (channel ids, profile.php, numeric groups)
 * are ignored; a payload with no named handle at all is NOT affine — a human
 * looks.
 *
 * Why "at least one" and not "every": measured against the 205 social rows
 * already auto-applied in prod, requiring every link staged 67 (33%), most of
 * them genuine accounts that failed only on a YouTube channel id or a
 * profile.php URL. The specimens this exists for — state 4-H + UMass CAFE on a
 * county chapter, a theme vendor's accounts on SoWa Boston — have NO affine
 * handle at all, so "at least one" still stages them. Exported for tests.
 */
export function socialLinksHaveNameAffinity(
  socialJson: string,
  companyName: string | null | undefined,
  website: string | null | undefined
): boolean {
  let links: Record<string, string>;
  try {
    links = JSON.parse(socialJson) as Record<string, string>;
  } catch {
    return false;
  }
  const tokens = nameTokens(companyName);
  const label = siteLabel(website);
  return Object.values(links).some((url) => {
    const handle = namedHandleOf(url);
    if (!handle || handle.length < 3 || isOpaqueHandle(handle)) return false;
    if (tokens.some((t) => handle.includes(t))) return true;
    return (
      label !== null && label.length >= 3 && (label.includes(handle) || handle.includes(label))
    );
  });
}

/**
 * OPE-1706 — one social URL whose NAMED handle shares nothing with the
 * promoter's name or website. Opaque handles (channel ids, profile.php, numeric
 * groups) are not evidence either way and return false. Exported for tests.
 */
export function socialUrlIsUnaffine(
  url: string,
  companyName: string | null | undefined,
  website: string | null | undefined
): boolean {
  const handle = namedHandleOf(url);
  if (!handle || handle.length < 3 || isOpaqueHandle(handle)) return false;
  return !socialLinksHaveNameAffinity(JSON.stringify({ x: url }), companyName, website);
}

/**
 * OPE-1706 — does the page's JSON-LD describe more than one business? True
 * when it names more than one distinct phone, or any named social account with
 * no affinity to the promoter. Purity Spring Resort's carried 605 and 949
 * numbers and Highway West Vacations' accounts next to its own. Exported for
 * tests.
 */
export function jsonLdHasMultipleEntities(
  html: string,
  companyName: string | null | undefined,
  website: string | null | undefined
): boolean {
  const { phones, socialUrls } = jsonLdIdentitySummary(html);
  if (phones.length > 1) return true;
  return socialUrls.some((u) => socialUrlIsUnaffine(u, companyName, website));
}

/** OPE-1707 — the confidence a jsonld social needs to auto-apply (the extractor emits 0.85). */
export const JSONLD_SOCIAL_CONFIDENCE_FLOOR = 0.85;

/**
 * OPE-1707 — the name-affinity gate a jsonld social must pass to auto-apply.
 * Flags it (so it stages, with a reason) when:
 *   - the payload mixes accounts: some named handle shares nothing with the
 *     promoter (`social_mixed_affinity`). We stage the WHOLE payload rather
 *     than apply the affine subset, because a page that lists a second
 *     business's accounts is not trustworthy about the first one's either;
 *   - the page's JSON-LD describes more than one business
 *     (`jsonld_multiple_entities`, OPE-1706), even if the extracted payload
 *     happened to keep only the promoter's own accounts. Purity Spring
 *     Resort's JSON-LD carried Highway West Vacations' accounts.
 * A fully unaffine payload already carries `social_no_name_affinity`.
 * Mutates in place; exported for tests.
 */
export function gateJsonLdSocial(
  proposals: {
    field: string;
    method: string;
    proposedValue: string;
    flags: string[];
    autoApply: boolean;
  }[],
  companyName: string | null | undefined,
  website: string | null | undefined,
  jsonLdMultipleEntities: boolean
): void {
  for (const p of proposals) {
    if (p.field !== "social_links" || p.method !== "jsonld") continue;
    if (p.flags.includes("social_no_name_affinity")) continue;
    let links: Record<string, string> = {};
    try {
      links = JSON.parse(p.proposedValue) as Record<string, string>;
    } catch {
      // An unparseable payload carries no links to judge.
    }
    if (Object.values(links).some((u) => socialUrlIsUnaffine(u, companyName, website))) {
      if (!p.flags.includes("social_mixed_affinity")) p.flags.push("social_mixed_affinity");
      p.autoApply = false;
    }
    if (jsonLdMultipleEntities) {
      if (!p.flags.includes("jsonld_multiple_entities")) p.flags.push("jsonld_multiple_entities");
      p.autoApply = false;
    }
  }
}

/**
 * OPE-1686 — a social payload the pipeline has TWO independent reasons to
 * distrust is dropped, not re-staged.
 *
 * The human veto (OPE-964/OPE-249) deliberately still STAGES a vetoed value,
 * because a human may change their mind. That is right for one signal. When the
 * same payload ALSO shares nothing with the promoter's name or site
 * (`social_no_name_affinity`, OPE-963), the human has already said no to a
 * value the rule itself doubted, and re-staging it only puts the same wrong
 * answer back in front of them every run. Specimen: SoWa Boston, AncoraThemes'
 * accounts off a theme footer, re-staged after a revert.
 *
 * Narrow on purpose: either flag ALONE still stages. A dropped proposal never
 * becomes a candidate row, so rule agreement simply excludes it rather than
 * counting it as an agreement. Mutates in place; exported for tests.
 */
export function dropVetoedUnaffineSocials(proposals: { field: string; flags: string[] }[]): number {
  let dropped = 0;
  for (let i = proposals.length - 1; i >= 0; i--) {
    const p = proposals[i];
    if (
      p.field === "social_links" &&
      p.flags.includes("social_no_name_affinity") &&
      (p.flags.includes("previously_reverted") || p.flags.includes("previously_rejected"))
    ) {
      proposals.splice(i, 1);
      dropped++;
    }
  }
  return dropped;
}

/**
 * Build the fill-empty-only proposal set from a promoter row + the extraction
 * (og:image already probed into hero/logo). Pure — no DB.
 */
async function buildProposals(
  row: Record<string, unknown>,
  ex: PromoterExtraction
): Promise<Proposal[]> {
  const proposals: Proposal[] = [];

  // --- hero / logo from the single og:image candidate ---
  if (ex.ogImage) {
    const probed = await probePromoterImage(ex.ogImage, {
      logoMediaIds: new Set(ex.logoMediaIds ?? []),
    });
    if (probed) {
      if (probed.classification === "hero" && isEmpty(row.heroImageUrl as string | null)) {
        proposals.push({
          field: "hero",
          proposedValue: probed.url,
          method: "og-image",
          confidence: probed.heroConfident ? 0.85 : 0.5,
          flags: [],
          // Hero auto-applies only when the full hero rule holds.
          autoApply: probed.heroConfident,
        });
      } else if (
        probed.classification === "logo" &&
        isEmpty(row.logoUrl as string | null) &&
        // OPE-1687 — the image already serving as this promoter's HERO is not
        // its logo. Mad River Valley Craft Fair's og:image auto-merged as the
        // hero in September (0.85); on 2026-11-18 the probe could not measure
        // it, it fell back to "logo", and the identical URL staged as a logo.
        probed.url.trim() !== ((row.heroImageUrl as string | null) ?? "").trim()
      ) {
        proposals.push({
          field: "logo",
          proposedValue: probed.url,
          method: "og-image",
          confidence: 0.5,
          // OPE-1714 — the size half of logo_favicon: only here is the probed
          // size known. The URL half runs in applyPromoterSanityFlags.
          flags: logoBelowIconSize(probed.width, probed.height) ? ["logo_favicon"] : [],
          // Logo is never auto-applied (a square og:image is often a hero crop
          // or a generic share card — a human confirms).
          autoApply: false,
        });
      }
    }
  }

  // --- description (fill-empty-only; empty ⇔ blank OR placeholder) ---
  if (ex.description && isPlaceholderDescription(row.description as string | null)) {
    const clean = sanitizeScrapedDescription(ex.description.value);
    if (clean.trim() !== "") {
      proposals.push({
        field: "description",
        proposedValue: clean,
        method: ex.description.method,
        confidence: ex.description.confidence,
        flags: [],
        // Non-placeholder description → high-confidence auto-apply.
        autoApply: !isPlaceholderDescription(clean),
      });
    }
  }

  // --- social_links (fill-empty-only; recognized domains only) ---
  if (ex.socialLinks && isEmpty(row.socialLinks as string | null)) {
    // OPE-963 — name affinity. Worcester County 4-H auto-applied the STATE 4-H
    // and UMass CAFE accounts: real, related, and not the chapter's. A handle
    // that shares nothing with the promoter's name or website is staged,
    // flagged, for a human — never applied. Mirrors OPE-249 fix #5's domain
    // affinity for regex-scraped email.
    const affine = socialLinksHaveNameAffinity(
      ex.socialLinks.value,
      row.companyName as string | null,
      row.website as string | null
    );
    proposals.push({
      field: "social_links",
      proposedValue: ex.socialLinks.value,
      method: ex.socialLinks.method,
      confidence: affine ? ex.socialLinks.confidence : ex.socialLinks.confidence * 0.5,
      flags: affine ? [] : ["social_no_name_affinity"],
      autoApply: affine,
    });
  }

  // --- contact_email (fill-empty-only) ---
  if (ex.contactEmail && isEmpty(row.contactEmail as string | null)) {
    proposals.push({
      field: "contact_email",
      proposedValue: ex.contactEmail.value,
      method: ex.contactEmail.method,
      confidence: ex.contactEmail.confidence,
      flags: [],
      // A single mailto: anchor (or JSON-LD email) is high-confidence.
      autoApply: ex.contactEmail.method === "mailto" || ex.contactEmail.method === "jsonld",
    });
  }

  // --- contact_phone (fill-empty-only) ---
  if (ex.contactPhone && isEmpty(row.contactPhone as string | null)) {
    proposals.push({
      field: "contact_phone",
      proposedValue: ex.contactPhone.value,
      method: ex.contactPhone.method,
      confidence: ex.contactPhone.confidence,
      flags: [],
      // A single tel: anchor (or JSON-LD telephone) is high-confidence.
      autoApply: ex.contactPhone.method === "tel" || ex.contactPhone.method === "jsonld",
    });
  }

  return proposals;
}

export interface PromoterEnrichmentRunSummary {
  promoterId: string;
  outcome: "staged" | "merged" | "blocked" | "no_source" | "not_found" | "exhausted" | "ceased";
  candidateCount?: number;
  /**
   * OPE-1279 — proposals whose (field, value) this promoter has never had a
   * candidate row for, under any decision. Re-staging is not new.
   */
  newCandidateCount?: number;
  /** OPE-1279 — consecutive empty LIVE attempts after this run (live runs only). */
  emptyAttempts?: number;
  appliedFields?: string[];
  /** OPE-1295 — affine social proposals held for review because the rule is not promotable. */
  socialStagedNotPromotable?: number;
  blockedReason?: BlockedReason;
  fetchMethod?: string;
  /** OPE-1689 — the same-site Contact page rendered as a second hop, when one was. */
  contactPageUrl?: string;
}

/**
 * OPE-1689 — one same-site hop to the Contact page, before a run can count as
 * empty. Runs ONLY when contact email or phone is still empty after the
 * homepage (on the row AND in this run's proposals), follows at most ONE link,
 * and goes through the same SSRF-guarded fetch — so a promoter costs at most
 * two renders. A failed or link-less hop adds nothing and is not an error.
 *
 * Proposals carry the contact page as their source_url. A value picked out of
 * a multi-person page is flagged `contact_page_multiple` and never auto-applies
 * (applyFills skips any flagged candidate). Returns the page URL used, or null.
 */
async function addContactPageProposals(
  row: Record<string, unknown>,
  homepageHtml: string,
  homepageUrl: string,
  env: PromoterEnrichmentEnv,
  proposals: Proposal[]
): Promise<string | null> {
  const needEmail =
    isEmpty(row.contactEmail as string | null) &&
    !proposals.some((p) => p.field === "contact_email");
  const needPhone =
    isEmpty(row.contactPhone as string | null) &&
    !proposals.some((p) => p.field === "contact_phone");
  if (!needEmail && !needPhone) return null;

  const link = findContactLink(homepageHtml, homepageUrl);
  if (!link) return null;
  const page = await fetchVendorSite(link, env, { browser: "snapshot" });
  if (!page.ok || !page.html) return null;
  const pageUrl = page.finalUrl ?? link;

  const sig = contactPageSignals(page.html, pageUrl, { email: needEmail, phone: needPhone });
  if (sig.contactEmail) {
    proposals.push({
      field: "contact_email",
      proposedValue: sig.contactEmail.value,
      method: sig.contactEmail.method,
      confidence: sig.contactEmail.confidence,
      flags: sig.contactEmail.multiple ? ["contact_page_multiple"] : [],
      autoApply:
        !sig.contactEmail.multiple &&
        (sig.contactEmail.method === "mailto" || sig.contactEmail.method === "jsonld"),
      sourceUrl: pageUrl,
    });
  }
  if (sig.contactPhone) {
    proposals.push({
      field: "contact_phone",
      proposedValue: sig.contactPhone.value,
      method: sig.contactPhone.method,
      confidence: sig.contactPhone.confidence,
      flags: sig.contactPhone.multiple ? ["contact_page_multiple"] : [],
      autoApply:
        !sig.contactPhone.multiple &&
        (sig.contactPhone.method === "tel" || sig.contactPhone.method === "jsonld"),
      sourceUrl: pageUrl,
    });
  }
  return pageUrl;
}

/**
 * OPE-1279 — how many proposals are NEW: no prior candidate row for this
 * promoter carries the same (field, value), whatever its decision. Exported
 * for tests.
 */
export function countNewCandidates(
  proposals: readonly { field: string; proposedValue: string }[],
  prior: readonly { field: string; value: string }[]
): number {
  const seen = new Set(prior.map((c) => JSON.stringify([c.field, c.value])));
  return proposals.filter((p) => !seen.has(JSON.stringify([p.field, p.proposedValue]))).length;
}

/**
 * Enrich one promoter end-to-end. Exported so the synchronous enrich_promoter
 * MCP tool reuses the exact same path (no queue) and returns inline.
 */
export async function processPromoterEnrichmentJob(
  db: Db,
  env: PromoterEnrichmentEnv,
  msg: PromoterEnrichmentMessage
): Promise<PromoterEnrichmentRunSummary> {
  const [row] = await db
    .select(PROMOTER_COLUMNS)
    .from(promoters)
    .where(eq(promoters.id, msg.promoterId))
    .limit(1);

  if (!row) return { promoterId: msg.promoterId, outcome: "not_found" };

  // --- OPE-979: a business that stopped trading is not re-enriched ---
  // Its site now says it closed; anything extracted from it is either the
  // closure notice or a stale fact. Checked here, not only in the selector, so
  // enrich_promoter and an already-queued message obey it too. Nothing is
  // written: the row's enrichment state stays as the operator left it.
  if (isCeasedPromoter(row.operatingStatus)) {
    await logEnrichment(db, {
      targetType: "promoter",
      targetId: msg.promoterId,
      source: "browser_enrich",
      status: "skipped",
      notes: `operating_status ${row.operatingStatus} — not re-enriched (OPE-979)`,
    });
    return { promoterId: msg.promoterId, outcome: "ceased" };
  }

  // --- No website → NO_SOURCE, nothing to enrich from ---
  if (!row.website || row.website.trim() === "") {
    await db
      .update(promoters)
      .set({ enrichmentStatus: "NO_SOURCE", enrichmentAttemptedAt: new Date() })
      .where(eq(promoters.id, msg.promoterId));
    await logEnrichment(db, {
      targetType: "promoter",
      targetId: msg.promoterId,
      source: "browser_enrich",
      status: "skipped",
      notes: "no website on file",
    });
    return { promoterId: msg.promoterId, outcome: "no_source" };
  }

  const sourceUrl = row.website.trim();
  // OPE-1693 step 2 (John's option A): plain fetch first, unchanged; when it
  // is refused, the browser fallback is one `/snapshot` load, not `/content`.
  const fetched = await fetchVendorSite(sourceUrl, env, { browser: "snapshot" });

  // --- Fetch failure → BLOCKED (+ mapped reason), stamp, ack ---
  if (!fetched.ok || !fetched.html) {
    const reason = mapBlockedReason(fetched.failReason);
    await db
      .update(promoters)
      .set({
        enrichmentStatus: "BLOCKED",
        enrichmentBlockedReason: reason,
        enrichmentAttemptedAt: new Date(),
      })
      .where(eq(promoters.id, msg.promoterId));
    await logEnrichment(db, {
      targetType: "promoter",
      targetId: msg.promoterId,
      source: "browser_enrich",
      status: "failure",
      notes: `fetch failed: ${fetched.failReason ?? "unknown"} → ${reason}`,
    });
    return { promoterId: msg.promoterId, outcome: "blocked", blockedReason: reason };
  }

  const extraction = extractPromoterSignals(fetched.html, sourceUrl);
  const proposals = await buildProposals(row as Record<string, unknown>, extraction);
  const contactPageUrl = await addContactPageProposals(
    row as Record<string, unknown>,
    fetched.html,
    fetched.finalUrl ?? sourceUrl,
    env,
    proposals
  );

  // OPE-1706 — cheap sanity checks (phone region, role mailbox, JSON-LD naming
  // two businesses, offsite / stock-photo logo). Each adds a flag; a flagged
  // contact stages instead of auto-applying. After the Contact-page hop, so its
  // contacts are checked too.
  const jsonLdMultipleEntities = jsonLdHasMultipleEntities(
    fetched.html,
    row.companyName,
    row.website
  );
  applyPromoterSanityFlags(proposals, {
    state: row.state,
    name: row.companyName,
    website: row.website,
    finalUrl: fetched.finalUrl ?? null,
    jsonLdMultipleEntities,
  });
  // OPE-1707 — a jsonld social auto-applies again, so it gets its own gate.
  gateJsonLdSocial(proposals, row.companyName, row.website, jsonLdMultipleEntities);

  // OPE-964 — a value a human REVERTED is never auto-applied again. Under
  // fill-empty-only the revert leaves the field empty, so without this the next
  // render would re-propose the identical value and auto-merge it straight
  // back — the undo would last one cycle. It still stages (a human may change
  // their mind); the flag keeps it out of applyFills, which skips flagged rows.
  //
  // OPE-249 (bounce 2026-09-23) — and a value a human REJECTED, for the same
  // reason. This guard read only 'reverted', so a rejection bought one cycle:
  // #1955 (maine-grain-alliance, a twitter search URL) was rejected 08-26 and
  // the identical value auto-merged as #2875 on 09-15; #1901 → #2843 (The
  // Weston Craft Show, Squarespace's own accounts) the same way. A rejection
  // is the stronger of the two human verdicts; it cannot be the weaker veto.
  //
  // OPE-1279 — read EVERY prior candidate, not only the vetoed ones: the same
  // rows also answer "is this proposal NEW?" (applyHumanVeto ignores any
  // decision that is not a veto). Read BEFORE the pending rows are cleared
  // below, so last run's re-staged-but-unreviewed proposal still counts as seen.
  const priorCandidates = await db
    .select({
      field: promoterEnrichmentCandidates.proposedField,
      value: promoterEnrichmentCandidates.proposedValue,
      decision: promoterEnrichmentCandidates.decision,
    })
    .from(promoterEnrichmentCandidates)
    .where(eq(promoterEnrichmentCandidates.promoterId, msg.promoterId));
  applyHumanVeto(proposals, priorCandidates);
  dropVetoedUnaffineSocials(proposals);
  const newCandidateCount = countNewCandidates(proposals, priorCandidates);

  // Idempotent re-run: clear this promoter's still-open proposals, then restage
  // (honors the one-pending-per-field partial unique index).
  // OPE-1744 — read the pending rows' stamps BEFORE the delete, so an
  // unchanged proposal keeps its created_at and is not re-counted as inflow.
  const priorPending = await db
    .select({
      field: promoterEnrichmentCandidates.proposedField,
      value: promoterEnrichmentCandidates.proposedValue,
      createdAt: promoterEnrichmentCandidates.createdAt,
    })
    .from(promoterEnrichmentCandidates)
    .where(
      and(
        eq(promoterEnrichmentCandidates.promoterId, msg.promoterId),
        eq(promoterEnrichmentCandidates.decision, "pending")
      )
    );

  await db
    .delete(promoterEnrichmentCandidates)
    .where(
      and(
        eq(promoterEnrichmentCandidates.promoterId, msg.promoterId),
        eq(promoterEnrichmentCandidates.decision, "pending")
      )
    );

  const now = new Date();
  const createdAtFor = restageCreatedAt(priorPending, now);
  if (proposals.length > 0) {
    // OPE-1185 — chunked to D1's 100-param cap (~14 params/row: >7 candidates 500'd).
    await runChunkedInsert(proposals, (chunk) =>
      db.insert(promoterEnrichmentCandidates).values(
        chunk.map((p) => ({
          promoterId: msg.promoterId,
          jobRunId: msg.jobRunId,
          proposedField: p.field,
          // OPE-964 — what the field holds NOW, so a later revert restores it
          // exactly (a placeholder description, an empty "{}") instead of NULL.
          currentValue: (FIELD_TO_COLUMN[p.field]
            ? ((row as Record<string, unknown>)[FIELD_TO_COLUMN[p.field]] ?? null)
            : null) as string | null,
          proposedValue: p.proposedValue,
          sourceUrl: p.sourceUrl ?? sourceUrl,
          extractionMethod: p.method,
          fetchMethod: fetched.fetchMethod,
          confidence: p.confidence,
          flags: JSON.stringify(p.flags),
          createdAt: createdAtFor(p.field, p.proposedValue),
          decision: "pending" as const,
        }))
      )
    );
  }

  const stagedFields = proposals.map((p) => p.field);

  // OPE-962 — consecutive successful fetches that staged nothing at all. Kept
  // as telemetry only since OPE-1279: it never reached its threshold in prod
  // (0 EXHAUSTED rows on 2026-10-15) because a site that re-proposes the SAME
  // logo or phone every run resets it forever. EXHAUSTED is now decided by
  // enrichment_empty_attempts on LIVE runs below.
  const streak = proposals.length === 0 ? (row.enrichmentZeroYieldStreak ?? 0) + 1 : 0;

  // --- Dry-run: stage only, stamp the attempt (never moves toward EXHAUSTED) ---
  if (msg.dryRun) {
    await db
      .update(promoters)
      .set({ enrichmentAttemptedAt: now, enrichmentZeroYieldStreak: streak })
      .where(eq(promoters.id, msg.promoterId));
    await logEnrichment(db, {
      targetType: "promoter",
      targetId: msg.promoterId,
      source: "browser_enrich",
      status: proposals.length > 0 ? "success" : "skipped",
      fieldsChanged: stagedFields,
      notes: `dry-run: ${proposals.length} candidate(s) staged`,
    });
    return {
      promoterId: msg.promoterId,
      outcome: "staged",
      candidateCount: proposals.length,
      newCandidateCount,
      fetchMethod: fetched.fetchMethod,
      ...(contactPageUrl ? { contactPageUrl } : {}),
    };
  }

  // --- Live: auto-apply the high-confidence fills (fill-empty-only) ---
  const socialStagedNotPromotable = await holdSocialUnlessPromotable(db, proposals);
  const applied = await applyFills(db, msg.promoterId, proposals, row);
  await recomputeAndStamp(db, msg.promoterId, applied.length > 0);
  // OPE-1279 — an EMPTY live attempt applied nothing AND staged nothing new
  // (re-staging last run's unreviewed logo is not progress). Any applied field
  // or new candidate resets the count to 0, so a promoter that gains a field
  // cannot be exhausted on that run. At the threshold the promoter leaves the
  // queue. The status update is conditional on the RECOMPUTED status still
  // being NEEDS_ENRICHMENT, so operator-owned IN_PROGRESS/BLOCKED and a
  // promoter whose coverage just completed are never touched.
  const emptyAttempt = applied.length === 0 && newCandidateCount === 0;
  const emptyAttempts = emptyAttempt ? (row.enrichmentEmptyAttempts ?? 0) + 1 : 0;
  await db
    .update(promoters)
    .set({ enrichmentZeroYieldStreak: streak, enrichmentEmptyAttempts: emptyAttempts })
    .where(eq(promoters.id, msg.promoterId));
  let exhausted = false;
  if (emptyAttempts >= PROMOTER_ENRICHMENT_EXHAUST_AFTER) {
    const moved = await db
      .update(promoters)
      .set({ enrichmentStatus: "EXHAUSTED" })
      .where(
        and(eq(promoters.id, msg.promoterId), eq(promoters.enrichmentStatus, "NEEDS_ENRICHMENT"))
      )
      .returning({ id: promoters.id });
    exhausted = moved.length > 0;
  }
  await logEnrichment(db, {
    targetType: "promoter",
    targetId: msg.promoterId,
    source: "browser_enrich",
    status: applied.length > 0 ? "success" : "skipped",
    fieldsChanged: applied,
    notes:
      `auto-apply: applied ${applied.length} field(s)` +
      (socialStagedNotPromotable > 0 ? ` — social_links held: rule not promotable` : "") +
      ` — ${newCandidateCount} new candidate(s), empty attempts ${emptyAttempts}` +
      (exhausted ? ` — EXHAUSTED (OPE-1279)` : ""),
  });

  return {
    promoterId: msg.promoterId,
    outcome: exhausted ? "exhausted" : "merged",
    candidateCount: proposals.length,
    newCandidateCount,
    emptyAttempts,
    appliedFields: applied,
    socialStagedNotPromotable,
    fetchMethod: fetched.fetchMethod,
    ...(contactPageUrl ? { contactPageUrl } : {}),
  };
}

/**
 * OPE-1295 — is the social_links rule for this extraction method `promotable`
 * right now? The SAME figure `get_promoter_enrichment_rule_agreement` reports
 * (`computeRuleAgreement`, ≥95% over ≥20 clean human decisions), read from the
 * candidates table at run time, so the gate opens by itself once enough human
 * reviews accumulate — there is no flag to flip. Exported for tests.
 */
export async function socialRulePromotable(db: Db, method: string): Promise<boolean> {
  const rows = await db
    .select({
      decision: promoterEnrichmentCandidates.decision,
      proposedField: promoterEnrichmentCandidates.proposedField,
      extractionMethod: promoterEnrichmentCandidates.extractionMethod,
      reviewedBy: promoterEnrichmentCandidates.reviewedBy,
      flags: promoterEnrichmentCandidates.flags,
    })
    .from(promoterEnrichmentCandidates)
    .where(
      and(
        eq(promoterEnrichmentCandidates.proposedField, "social_links"),
        eq(promoterEnrichmentCandidates.extractionMethod, method)
      )
    );
  return computeRuleAgreement(rows).some((e) => e.extractionMethod === method && e.promotable);
}

/**
 * OPE-1295 — an affine social payload auto-applied on name affinity alone, and
 * 70 such applies since 09-23 drew ~70% human agreement (John, 2026-10-04:
 * auto-apply only when the rule is promotable). Affinity stays a condition;
 * this adds the rule's measured accuracy as a second one. A held proposal is
 * already staged as a pending candidate, so it simply waits for a reviewer.
 *
 * Queries only when a live run actually holds an apply-eligible social
 * proposal. Returns how many were held, for the run's result and log.
 */
async function holdSocialUnlessPromotable(db: Db, proposals: Proposal[]): Promise<number> {
  let held = 0;
  for (const p of proposals) {
    if (p.field !== "social_links" || !p.autoApply || p.flags.length > 0) continue;
    // OPE-1707 — John, 2026-11-22: a social read from the site's OWN JSON-LD
    // auto-applies again (72 auto-merged 07-01 → 10-01 at 98.7% machine
    // agreement), behind the stricter jsonld gate in gateJsonLdSocial instead
    // of this one. The 10-04 ruling this gate implements named `social-link`
    // values, and jsonld (6 human decisions) could never reach its 20-decision
    // floor, so it had silently become stage-only too. `social-link` still
    // waits for promotion here.
    if (p.method === "jsonld" && p.confidence >= JSONLD_SOCIAL_CONFIDENCE_FLOOR) continue;
    if (await socialRulePromotable(db, p.method)) continue;
    p.autoApply = false;
    held++;
  }
  return held;
}

/**
 * Apply only high-confidence fills into empty promoter columns. Flagged or
 * non-auto-apply proposals stay staged for manual review. Marks the applied
 * candidate rows 'auto_merged'. Returns the promoter fields actually written.
 */
async function applyFills(
  db: Db,
  promoterId: string,
  proposals: Proposal[],
  read: Record<string, unknown>
): Promise<string[]> {
  const fills: GuardedFill[] = [];
  for (const p of proposals) {
    if (!p.autoApply) continue;
    if (p.flags.length > 0) continue;
    const col = FIELD_TO_COLUMN[p.field];
    if (!col) continue;
    fills.push({
      field: p.field,
      key: col,
      value: p.proposedValue,
      readValue: (read[col] as string | null | undefined) ?? null,
    });
  }
  if (fills.length === 0) return [];
  // OPE-1393 (CLB6) — "empty" was judged from the row read BEFORE the site
  // fetch. Each write lands only where the column still holds that read value
  // (`IS NULL` for a null read), so an operator's value typed in meanwhile is
  // never overwritten; only the fills that land count as applied.
  const applied = await writeGuardedFills(db, promoters, promoters.id, promoterId, fills);
  if (applied.length === 0) return [];
  // OPE-1653 — each landed fill matched its read value (the guard), so that is
  // what it replaced.
  const landed = fills.filter((f) => applied.includes(f.field));
  await recordFieldHistory(
    db,
    buildFieldHistoryRows({
      table: promoters,
      entityType: "promoter",
      entityId: promoterId,
      before: Object.fromEntries(landed.map((f) => [f.key, f.readValue])),
      patch: Object.fromEntries(landed.map((f) => [f.key, f.value])),
      actor: systemActor("promoter-enrichment-auto-merge"),
      source: "mcp:enrichment/promoter-dispatch.applyFills",
    })
  );
  await db
    .update(promoterEnrichmentCandidates)
    .set({ decision: "auto_merged", reviewedAt: new Date(), reviewedBy: "auto-merge" })
    .where(
      and(
        eq(promoterEnrichmentCandidates.promoterId, promoterId),
        eq(promoterEnrichmentCandidates.decision, "pending"),
        inArray(promoterEnrichmentCandidates.proposedField, applied)
      )
    );
  return applied;
}

/**
 * Recompute enrichment_status/coverage from the promoter's now-current fields
 * (via computePromoterEnrichment) and stamp the attempt. Sets last_enriched_at
 * only when something was actually written this run.
 */
async function recomputeAndStamp(db: Db, promoterId: string, didApply: boolean): Promise<void> {
  const [p] = await db
    .select({
      website: promoters.website,
      heroImageUrl: promoters.heroImageUrl,
      logoUrl: promoters.logoUrl,
      description: promoters.description,
      socialLinks: promoters.socialLinks,
      contactEmail: promoters.contactEmail,
      contactPhone: promoters.contactPhone,
      enrichmentStatus: promoters.enrichmentStatus,
    })
    .from(promoters)
    .where(eq(promoters.id, promoterId))
    .limit(1);
  if (!p) return;
  const enrichment = computePromoterEnrichment(p, p.enrichmentStatus);
  const now = new Date();
  await db
    .update(promoters)
    .set({
      enrichmentStatus: enrichment.status,
      enrichmentCoverage: enrichment.coverageJson,
      enrichmentAttemptedAt: now,
      ...(didApply ? { lastEnrichedAt: now } : {}),
    })
    .where(eq(promoters.id, promoterId));
}
