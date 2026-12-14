/**
 * OPE-1790 — prefer the event's own roster before a photo CREATES a vendor.
 *
 * Found live at Augusta on 2026-12-13: a booth read at confidence 1.0 created
 * "Tree of Life" (a tree logo on the tablecloth, a "Magnesium Lotion" sign) for
 * a business already CONFIRMED on that event's 24-vendor roster: Rapha Salves
 * and Craftings LLC, whose products on file are "Salves, Lotions, …". The
 * vision model's confidence carries no information about that kind of misread,
 * so the guard keys on the roster instead. A would-create that shares a
 * product word or a name word with a vendor already on the event stages, with
 * those vendors listed, for a person to pick.
 *
 * Pure apart from `loadEventRoster`. A false positive only costs one review,
 * which is the direction this guard is allowed to fail in.
 */
import { and, eq, isNull } from "drizzle-orm";
import { eventVendors, vendors } from "../schema.js";

/** Words too common at a craft fair to say two vendors are the same business. */
const GENERIC = new Set([
  "accessory",
  "accessorie",
  "and",
  "art",
  "artisan",
  "arts",
  "company",
  "craft",
  "crafted",
  "crafting",
  "crafts",
  "creation",
  "custom",
  "decor",
  "design",
  "designs",
  "gift",
  "gifts",
  "goods",
  "hand",
  "handcrafted",
  "handmade",
  "holiday",
  "home",
  "item",
  "items",
  "llc",
  "local",
  "made",
  "maine",
  "more",
  "natural",
  "other",
  "product",
  "products",
  "shop",
  "small",
  "studio",
  "the",
  "unique",
  "with",
]);

/** Lowercased, de-pluralised words of 4+ letters that are not generic. */
export function meaningfulTokens(texts: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const t of texts) {
    for (const raw of t.toLowerCase().split(/[^a-z]+/)) {
      if (raw.length < 4) continue;
      const w = raw.length > 4 && raw.endsWith("s") ? raw.slice(0, -1) : raw;
      if (GENERIC.has(raw) || GENERIC.has(w)) continue;
      out.add(w);
    }
  }
  return out;
}

export interface RosterVendor {
  id: string;
  businessName: string;
  products: string[];
}

export interface RosterLookalike {
  id: string;
  businessName: string;
  /** The shared words, so the reviewer sees why. */
  shared: string[];
}

/** Roster vendors that share a meaningful product or name word with the candidate. */
export function rosterLookalikes(
  candidate: { name: string; products: readonly string[] },
  roster: readonly RosterVendor[]
): RosterLookalike[] {
  const mine = meaningfulTokens([candidate.name, ...candidate.products]);
  if (mine.size === 0) return [];
  const out: RosterLookalike[] = [];
  for (const v of roster) {
    const theirs = meaningfulTokens([v.businessName, ...v.products]);
    const shared = [...mine].filter((w) => theirs.has(w));
    if (shared.length > 0) out.push({ id: v.id, businessName: v.businessName, shared });
  }
  return out;
}

function parseProducts(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === "string");
  if (typeof raw !== "string" || raw === "") return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

// A structural handle: booth-pipeline and the tests pass different Drizzle flavours.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = any;

/** The live (not soft-deleted) vendors already linked to the event. */
export async function loadEventRoster(db: AnyDb, eventId: string): Promise<RosterVendor[]> {
  const rows: Array<{ id: string; businessName: string; products: unknown }> = await db
    .select({ id: vendors.id, businessName: vendors.businessName, products: vendors.products })
    .from(eventVendors)
    .innerJoin(vendors, eq(vendors.id, eventVendors.vendorId))
    .where(and(eq(eventVendors.eventId, eventId), isNull(vendors.deletedAt)));
  return rows.map((r) => ({
    id: r.id,
    businessName: r.businessName,
    products: parseProducts(r.products),
  }));
}

/** One line for a stage reason, capped like every other reason here. */
export function lookalikeReason(name: string, hits: readonly RosterLookalike[]): string {
  const list = hits
    .slice(0, 3)
    .map((h) => `"${h.businessName}" (${h.shared.join(", ")})`)
    .join("; ");
  return `would create new vendor "${name}", but this fair's roster already has ${list} — is it one of them?`.slice(
    0,
    300
  );
}
