/**
 * OPE-1723 — `merge_vendor` is atomic, and resolves unique-key collisions
 * instead of failing on them.
 *
 * Found live 2026-11-29 (Smokin Tin Roof): the event-link transfer committed,
 * then `UPDATE vendor_enrichment_candidates SET vendor_id = keeper` threw on
 * `idx_vec_pending_field` — UNIQUE (vendor_id, proposed_field) WHERE
 * decision='pending' (drizzle/0316:64) — because both rows held a pending
 * `social_links` proposal. The duplicate was left live, event-less and with no
 * redirect.
 *
 * The harness's shared `shimBatch` runs statements one at a time with NO
 * rollback, so a rollback test against it could never fail for the right
 * reason. These tests install a TRANSACTIONAL shim (better-sqlite3
 * `transaction()`, matching D1 batch semantics) and assert that precondition
 * first, so the "nothing changed" test is not vacuous.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { CapturingMcpServer, createTestDb } from "./setup-db.js";
import { registerMergeVendorTool, VENDOR_MERGE_REVIEWER } from "../src/tools/admin-merge-vendor.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_AUTH = { userId: "u-admin", role: "ADMIN" as const };

// The two vendor tables the shared harness does not carry, from their
// migrations (0170 verbatim up to its heartbeat seed; 0322's final shape).
const SELF_REPORTED_SQL = (() => {
  const sql = readFileSync(
    path.join(DIR, "../../drizzle/0170_ope239_vendor_self_reported_events.sql"),
    "utf8"
  );
  const end = sql.indexOf("INSERT INTO heartbeat_probes");
  if (end < 0 || !sql.includes("idx_vsre_vendor_event"))
    throw new Error("0170 shape changed — the loader is reading the wrong file");
  return sql.slice(0, end);
})();
const CLAIM_EVIDENCE_SQL = `
  CREATE TABLE vendor_claim_evidence (
    id TEXT PRIMARY KEY,
    vendor_id TEXT NOT NULL,
    user_id TEXT, claimant_name TEXT, claimant_email TEXT,
    business_name TEXT NOT NULL,
    declared_website TEXT,
    signals TEXT NOT NULL DEFAULT '{}',
    corroboration TEXT NOT NULL DEFAULT 'UNAVAILABLE',
    corroboration_detail TEXT,
    score INTEGER NOT NULL DEFAULT 0,
    band TEXT NOT NULL DEFAULT 'NEEDS_REVIEW',
    reasons TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    assessed_at INTEGER, reviewed_at INTEGER, reviewed_by TEXT
  );
  CREATE UNIQUE INDEX idx_vce_vendor ON vendor_claim_evidence (vendor_id);
  CREATE TABLE user_favorites (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
    favoritable_type TEXT NOT NULL, favoritable_id TEXT NOT NULL, created_at INTEGER
  );
`;

let raw: ReturnType<typeof createTestDb>["raw"];
let db: ReturnType<typeof createTestDb>["db"];
let server: CapturingMcpServer;

const all = (q: string, ...p: unknown[]) => raw.prepare(q).all(...p);
const one = (q: string, ...p: unknown[]) => raw.prepare(q).get(...p) as Record<string, unknown>;

function candidate(
  id: number,
  vendorId: string,
  field: string,
  value: string,
  decision = "pending"
) {
  raw
    .prepare(
      `INSERT INTO vendor_enrichment_candidates
         (id, vendor_id, job_run_id, proposed_field, proposed_value, source_url,
          extraction_method, created_at, decision)
       VALUES (?, ?, 'run-1', ?, ?, 'https://smokintinroof.com', 'jsonld', 1, ?)`
    )
    .run(id, vendorId, field, value, decision);
}

async function merge(preview: boolean) {
  const r = (await server.invoke("merge_vendor", {
    keeper_vendor_id: "keep",
    duplicate_vendor_id: "dup",
    preview,
  })) as { isError?: boolean; content: Array<{ text: string }> };
  const text = r.content[0].text;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* error text */
  }
  return { isError: !!r.isError, text, json };
}

beforeEach(() => {
  ({ db, raw } = createTestDb());
  raw.pragma("foreign_keys = OFF");
  raw["exec"](SELF_REPORTED_SQL);
  raw["exec"](CLAIM_EVIDENCE_SQL);
  // D1's batch() is a transaction; mirror it.
  (db as unknown as { batch: (s: Array<{ run: () => unknown }>) => Promise<unknown[]> }).batch =
    async (stmts) => raw.transaction(() => stmts.map((s) => s.run()))();
  server = new CapturingMcpServer();
  registerMergeVendorTool(server as never, db as never, ADMIN_AUTH);

  raw["exec"](`
    INSERT INTO vendors (id, user_id, business_name, slug) VALUES
      ('keep', 'u-keep', 'Smokin Tin Roof', 'smokin-tin-roof'),
      ('dup',  'u-dup',  'Smokin Tin Roof', 'smokin-tin-roof-1');
    INSERT INTO event_vendors (id, event_id, vendor_id) VALUES ('ev-dup', 'e1', 'dup');
  `);
});

describe("precondition: the test batch is really atomic", () => {
  it("a failing statement rolls back the statements before it", async () => {
    raw["exec"](
      `CREATE TRIGGER boom BEFORE INSERT ON vendor_slug_history BEGIN SELECT RAISE(ABORT, 'x'); END;`
    );
    const { vendors, vendorSlugHistory } = await import("../src/schema.js");
    const { eq } = await import("drizzle-orm");
    await expect(
      db.batch([
        db.update(vendors).set({ businessName: "CHANGED" }).where(eq(vendors.id, "dup")),
        db.insert(vendorSlugHistory).values({
          id: "h",
          vendorId: "keep",
          oldSlug: "a",
          newSlug: "b",
          changedAt: new Date(),
        } as never),
      ] as never)
    ).rejects.toThrow();
    expect(one(`SELECT business_name FROM vendors WHERE id='dup'`).business_name).toBe(
      "Smokin Tin Roof"
    );
  });
});

describe("pending enrichment-candidate collision (the Smokin Tin Roof shape)", () => {
  beforeEach(() => {
    candidate(20017, "keep", "social_links", '{"facebook":"smokintinroof"}');
    candidate(23274, "dup", "social_links", '{"facebook":"smokintinroof"}');
    candidate(23275, "dup", "description", "BBQ trailer");
    candidate(23000, "dup", "social_links", "{}", "rejected"); // history
  });

  it("commits: keeper keeps ONE pending social_links, dup's is superseded, dup tombstoned with redirect", async () => {
    const r = await merge(false);
    expect(r.isError, r.text).toBe(false);
    expect(r.json.merged).toBe(true);

    expect(
      all(
        `SELECT id, decision FROM vendor_enrichment_candidates
          WHERE vendor_id='keep' AND proposed_field='social_links' AND decision='pending'`
      )
    ).toEqual([{ id: 20017, decision: "pending" }]);
    expect(
      one(
        `SELECT vendor_id, decision, reviewed_by FROM vendor_enrichment_candidates WHERE id=23274`
      )
    ).toEqual({
      vendor_id: "keep",
      decision: "rejected",
      reviewed_by: VENDOR_MERGE_REVIEWER,
    });
    // No collision on description → repointed and still pending.
    expect(
      one(`SELECT vendor_id, decision FROM vendor_enrichment_candidates WHERE id=23275`)
    ).toEqual({
      vendor_id: "keep",
      decision: "pending",
    });
    // History repoints untouched.
    expect(
      one(`SELECT vendor_id, decision FROM vendor_enrichment_candidates WHERE id=23000`)
    ).toEqual({
      vendor_id: "keep",
      decision: "rejected",
    });
    expect(
      all(`SELECT count(*) AS n FROM vendor_enrichment_candidates WHERE vendor_id='dup'`)
    ).toEqual([{ n: 0 }]);

    const d = one(`SELECT slug, redirect_to_vendor_id, deleted_at FROM vendors WHERE id='dup'`);
    expect(d.slug).toBe("smokin-tin-roof-1-merged-dup");
    expect(d.redirect_to_vendor_id).toBe("keep");
    expect(d.deleted_at).not.toBeNull();
    expect(all(`SELECT vendor_id, old_slug, new_slug FROM vendor_slug_history`)).toEqual([
      { vendor_id: "keep", old_slug: "smokin-tin-roof-1", new_slug: "smokin-tin-roof" },
    ]);
    expect(all(`SELECT vendor_id FROM event_vendors WHERE id='ev-dup'`)).toEqual([
      { vendor_id: "keep" },
    ]);
  });

  it("collides on the FIELD, not the value — a different pending value is superseded too", async () => {
    raw
      .prepare(`UPDATE vendor_enrichment_candidates SET proposed_value='{"ig":"x"}' WHERE id=23274`)
      .run();
    const r = await merge(false);
    expect(r.isError, r.text).toBe(false);
    expect(one(`SELECT decision FROM vendor_enrichment_candidates WHERE id=23274`).decision).toBe(
      "rejected"
    );
  });

  it("preview names the collision as a warning and writes nothing", async () => {
    const r = await merge(true);
    expect(r.isError).toBe(false);
    expect(r.json.merged).toBe(false);
    expect(r.json.collisions.enrichment_candidates_superseded).toBe(1);
    expect(r.json.collisions.enrichment_candidate_fields_superseded).toEqual(["social_links"]);
    expect(r.json.warnings.join("\n")).toMatch(/pending enrichment candidate.*social_links/);
    // Landmark: the preview did examine the duplicate's rows.
    expect(r.json.transfers.enrichment_candidates).toBe(3);
    expect(
      one(`SELECT vendor_id, decision FROM vendor_enrichment_candidates WHERE id=23274`)
    ).toEqual({
      vendor_id: "dup",
      decision: "pending",
    });
    expect(one(`SELECT deleted_at FROM vendors WHERE id='dup'`).deleted_at).toBeNull();
  });

  it("a clean pair previews with zero collisions and no collision warning", async () => {
    raw.prepare(`DELETE FROM vendor_enrichment_candidates WHERE vendor_id='keep'`).run();
    const r = await merge(true);
    expect(r.json.collisions.enrichment_candidates_superseded).toBe(0);
    expect(r.json.warnings.join("\n")).not.toMatch(/enrichment candidate/);
  });
});

describe("atomicity — a failure part-way leaves both rows exactly as they were", () => {
  it("slug-history write fails AFTER the event-link and candidate statements: nothing moved", async () => {
    candidate(23275, "dup", "description", "BBQ trailer");
    raw["exec"](
      `CREATE TRIGGER boom BEFORE INSERT ON vendor_slug_history BEGIN SELECT RAISE(ABORT, 'history down'); END;`
    );
    const r = await merge(false);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/rolled back/);

    expect(all(`SELECT vendor_id FROM event_vendors WHERE id='ev-dup'`)).toEqual([
      { vendor_id: "dup" },
    ]);
    expect(one(`SELECT vendor_id FROM vendor_enrichment_candidates WHERE id=23275`).vendor_id).toBe(
      "dup"
    );
    expect(
      one(`SELECT slug, redirect_to_vendor_id, deleted_at FROM vendors WHERE id='dup'`)
    ).toEqual({
      slug: "smokin-tin-roof-1",
      redirect_to_vendor_id: null,
      deleted_at: null,
    });
    // And a re-run, once the fault clears, completes the merge.
    raw["exec"](`DROP TRIGGER boom`);
    const again = await merge(false);
    expect(again.isError, again.text).toBe(false);
    expect(all(`SELECT vendor_id FROM event_vendors WHERE id='ev-dup'`)).toEqual([
      { vendor_id: "keep" },
    ]);
  });
});

describe("scope 4 — the other unique keys a repoint can hit", () => {
  it("self-reported events (vendor_id, event_id): the keeper's report wins, the dup's other reports move", async () => {
    raw["exec"](`
      INSERT INTO vendor_self_reported_events (id, vendor_id, event_id, created_at) VALUES
        ('sk', 'keep', 'e1', 1), ('sd1', 'dup', 'e1', 1), ('sd2', 'dup', 'e2', 1);
    `);
    const p = await merge(true);
    expect(p.json.collisions.self_reported_events_dropped_as_duplicate).toBe(1);
    const r = await merge(false);
    expect(r.isError, r.text).toBe(false);
    expect(all(`SELECT id, vendor_id FROM vendor_self_reported_events ORDER BY id`)).toEqual([
      { id: "sd2", vendor_id: "keep" },
      { id: "sk", vendor_id: "keep" },
    ]);
  });

  it("claim evidence (one per vendor): when both have one, the dup's stays on the tombstone", async () => {
    raw["exec"](`
      INSERT INTO vendor_claim_evidence (id, vendor_id, business_name, created_at) VALUES
        ('ck', 'keep', 'STR', 1), ('cd', 'dup', 'STR', 1);
    `);
    const p = await merge(true);
    expect(p.json.collisions.claim_evidence_left_on_duplicate).toBe(1);
    const r = await merge(false);
    expect(r.isError, r.text).toBe(false);
    expect(all(`SELECT id, vendor_id FROM vendor_claim_evidence ORDER BY id`)).toEqual([
      { id: "cd", vendor_id: "dup" },
      { id: "ck", vendor_id: "keep" },
    ]);
  });

  it("favourites: a user on both rows keeps one, others move", async () => {
    raw["exec"](`
      INSERT INTO user_favorites (id, user_id, favoritable_type, favoritable_id) VALUES
        ('fk', 'u1', 'VENDOR', 'keep'), ('fd1', 'u1', 'VENDOR', 'dup'), ('fd2', 'u2', 'VENDOR', 'dup');
    `);
    const r = await merge(false);
    expect(r.isError, r.text).toBe(false);
    expect(r.json.collisions.favourites_dropped_as_duplicate).toBe(1);
    expect(all(`SELECT id, favoritable_id FROM user_favorites ORDER BY id`)).toEqual([
      { id: "fd2", favoritable_id: "keep" },
      { id: "fk", favoritable_id: "keep" },
    ]);
  });

  it("claim evidence on the dup only: it moves to the keeper", async () => {
    raw["exec"](
      `INSERT INTO vendor_claim_evidence (id, vendor_id, business_name, created_at) VALUES ('cd', 'dup', 'STR', 1);`
    );
    const r = await merge(false);
    expect(r.isError, r.text).toBe(false);
    expect(one(`SELECT vendor_id FROM vendor_claim_evidence WHERE id='cd'`).vendor_id).toBe("keep");
  });
});
