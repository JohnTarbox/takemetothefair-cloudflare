/**
 * OPE-1793 — posting "verify another way" evidence BEFORE clicking the
 * verification link must not knock an EMAIL_MATCH claim out of auto-approval.
 *
 * The verify callback (`approvePendingEmailMatchClaims`) selects only
 * `method = 'EMAIL_MATCH'`. The evidence route used to rewrite the user's
 * PENDING claim to `method = 'EVIDENCE'`, so the link the user then clicked
 * approved nothing and the claim waited for a human.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "@/lib/db/schema";

const SCHEMA_SQL = `
  CREATE TABLE users (
    origin TEXT NOT NULL DEFAULT 'registration',
    id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT,
    password_hash TEXT, email_verified INTEGER
  );
  CREATE TABLE vendors (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, business_name TEXT NOT NULL,
    slug TEXT NOT NULL, contact_email TEXT, website TEXT,
    claimed INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER, claimed_by TEXT,
    deleted_at INTEGER, updated_at INTEGER
  );
  CREATE TABLE promoters (
    id TEXT PRIMARY KEY, user_id TEXT, company_name TEXT NOT NULL, slug TEXT NOT NULL,
    contact_email TEXT, website TEXT, claimed INTEGER NOT NULL DEFAULT 0,
    claimed_at INTEGER, claimed_by TEXT, updated_at INTEGER
  );
  CREATE TABLE user_roles (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, role TEXT NOT NULL,
    granted_at INTEGER NOT NULL, granted_by TEXT
  );
  CREATE UNIQUE INDEX user_roles_user_role_unique ON user_roles (user_id, role);
  CREATE TABLE entity_claims (
    id TEXT PRIMARY KEY, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
    user_id TEXT NOT NULL, method TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING',
    evidence TEXT, created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT
  );
`;

let raw: Database.Database;
let db: ReturnType<typeof drizzle<typeof schema>>;

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "owner-1", email: "owner@acme.example" } })),
}));
vi.mock("@/lib/cloudflare", () => ({ getCloudflareDb: vi.fn(() => db) }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/analytics/claim-funnel", () => ({
  trackClaimVerificationAttemptedServer: async () => undefined,
}));

const { POST } = await import("../evidence/route");
const { approvePendingEmailMatchClaims } = await import("@/lib/claims/resolve-claim-at-signup");

function post(evidence: string) {
  return POST(
    new NextRequest("http://localhost/api/claim/evidence", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entityType: "VENDOR", slug: "acme-foods", evidence }),
    })
  );
}

function seedClaim(method: string) {
  raw
    .prepare(
      `INSERT INTO entity_claims (id, entity_type, entity_id, user_id, method, status, created_at)
       VALUES ('c1', 'VENDOR', 'v1', 'owner-1', ?, 'PENDING', ?)`
    )
    .run(method, Math.floor(Date.now() / 1000));
}

const claim = () =>
  raw.prepare(`SELECT method, status, evidence FROM entity_claims WHERE id = 'c1'`).get() as {
    method: string;
    status: string;
    evidence: string | null;
  };

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  db = drizzle(raw, { schema });
  raw
    .prepare(`INSERT INTO users (id, email, name) VALUES ('owner-1', 'owner@acme.example', 'O')`)
    .run();
  raw
    .prepare(
      `INSERT INTO vendors (id, user_id, business_name, slug, contact_email)
       VALUES ('v1', 'placeholder', 'Acme Foods', 'acme-foods', 'owner@acme.example')`
    )
    .run();
});
afterEach(() => raw.close());

describe("OPE-1793 — evidence keeps an automatic claim method", () => {
  it("EMAIL_MATCH: evidence is attached, the method is kept, and the verification link still approves", async () => {
    seedClaim("EMAIL_MATCH");

    const res = await post("I'm the owner");
    expect(res.status).toBe(200);
    expect(claim()).toEqual({
      method: "EMAIL_MATCH",
      status: "PENDING",
      evidence: "I'm the owner",
    });

    const approved = await approvePendingEmailMatchClaims(
      db as never,
      "owner-1",
      "owner@acme.example"
    );
    expect(approved.approved).toBe(1);
    expect(claim().status).toBe("APPROVED");
    expect(raw.prepare(`SELECT user_id, claimed FROM vendors WHERE id = 'v1'`).get()).toEqual({
      user_id: "owner-1",
      claimed: 1,
    });
  });

  it("DOMAIN_MATCH is kept too", async () => {
    seedClaim("DOMAIN_MATCH");
    expect((await post("proof")).status).toBe(200);
    expect(claim()).toMatchObject({ method: "DOMAIN_MATCH", evidence: "proof" });
  });

  it("any other method still becomes EVIDENCE (unchanged behaviour)", async () => {
    seedClaim("ADMIN");
    expect((await post("proof")).status).toBe(200);
    expect(claim()).toMatchObject({ method: "EVIDENCE", evidence: "proof" });
  });
});
