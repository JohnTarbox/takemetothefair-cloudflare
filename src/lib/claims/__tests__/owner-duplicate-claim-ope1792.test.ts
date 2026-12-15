/**
 * OPE-1792 — an owner must never file a second claim, and must never be
 * emailed "your claim was rejected" about one.
 *
 * Reproduces the CAMalot Woodcraft sequence from prod (2026-12-14) end to end
 * on real SQLite: signup records a PENDING EMAIL_MATCH claim → the verification
 * link approves it (`approvePendingEmailMatchClaims`) → seconds later the stale
 * `/claim/verify` tab posts evidence to `/api/claim/evidence`. Before the fix
 * that POST found no PENDING row and inserted a new PENDING EVIDENCE claim.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../../db/schema";

let raw: Database.Database;
let sessionUserId: string | null = null;
const enqueueEmail = vi.fn(async (_msg: unknown) => undefined);

vi.mock("@/lib/auth", () => ({
  auth: async () => (sessionUserId ? { user: { id: sessionUserId } } : null),
}));
vi.mock("@/lib/cloudflare", () => ({ getCloudflareDb: () => drizzle(raw, { schema }) }));
vi.mock("@/lib/logger", () => ({ logError: async () => undefined }));
vi.mock("@/lib/analytics/claim-funnel", () => ({
  trackClaimVerificationAttemptedServer: async () => undefined,
}));
vi.mock("@/lib/queues/producers", () => ({
  enqueueEmail: (msg: unknown) => enqueueEmail(msg),
}));
vi.mock("@/lib/email/send", () => ({ getSiteUrl: () => "https://example.test" }));

const { POST: postEvidence } = await import("@/app/api/claim/evidence/route");
const { approvePendingEmailMatchClaims } = await import("../resolve-claim-at-signup");
const { rejectClaim, listReviewableClaims } = await import("../admin-review");
const { userAlreadyOwnsEntity } = await import("../already-owns");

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
  CREATE TABLE admin_actions (
    id TEXT PRIMARY KEY, action TEXT NOT NULL, actor_user_id TEXT,
    target_type TEXT NOT NULL, target_id TEXT NOT NULL, payload_json TEXT,
    created_at INTEGER NOT NULL
  );
`;

const OWNER = "owner-1";
const STRANGER = "stranger-1";
const ADMIN = "admin-1";
const VENDOR_ID = "v-camalot";
const SLUG = "camalot-woodcraft";

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(SCHEMA_SQL);
  enqueueEmail.mockClear();
  sessionUserId = null;
  const insUser = raw.prepare(`INSERT INTO users (id, email, name) VALUES (?, ?, ?)`);
  insUser.run(OWNER, "owner@camalot.example", "Owner");
  insUser.run(STRANGER, "someone@else.example", "Stranger");
  insUser.run(ADMIN, "admin@example.com", "Admin");
  raw
    .prepare(
      `INSERT INTO vendors (id, user_id, business_name, slug, contact_email, claimed)
       VALUES (?, 'placeholder-user', 'CAMalot Woodcraft', ?, 'owner@camalot.example', 0)`
    )
    .run(VENDOR_ID, SLUG);
});
afterEach(() => raw.close());

function seedClaim(id: string, userId: string, method: string, status = "PENDING") {
  raw
    .prepare(
      `INSERT INTO entity_claims (id, entity_type, entity_id, user_id, method, status, created_at)
       VALUES (?, 'VENDOR', ?, ?, ?, ?, ?)`
    )
    .run(id, VENDOR_ID, userId, method, status, Math.floor(Date.now() / 1000));
}

function claimRows() {
  return raw
    .prepare(`SELECT id, user_id, method, status FROM entity_claims ORDER BY created_at, id`)
    .all() as Array<{ id: string; user_id: string; method: string; status: string }>;
}

function evidenceRequest(evidence = "Owner") {
  return new Request("http://localhost/api/claim/evidence", {
    method: "POST",
    body: JSON.stringify({ entityType: "VENDOR", slug: SLUG, evidence }),
  }) as never;
}

/** Signup's PENDING EMAIL_MATCH claim, then the verification link approves it. */
async function signupAndVerify() {
  seedClaim("c-email", OWNER, "EMAIL_MATCH");
  const db = drizzle(raw, { schema });
  const res = await approvePendingEmailMatchClaims(db as never, OWNER, "owner@camalot.example");
  expect(res.approved).toBe(1); // landmark: the approval really happened
}

describe("OPE-1792 — EMAIL_MATCH auto-approve, then an immediate second claim", () => {
  it("the evidence route refuses the owner's second claim and records nothing", async () => {
    await signupAndVerify();
    sessionUserId = OWNER;

    const res = await postEvidence(evidenceRequest());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ alreadyYours: true });

    // Exactly the approved claim — no PENDING EVIDENCE duplicate.
    expect(claimRows()).toEqual([
      { id: "c-email", user_id: OWNER, method: "EMAIL_MATCH", status: "APPROVED" },
    ]);
  });

  it("still records evidence for a non-owner (the guard is not a blanket refusal)", async () => {
    await signupAndVerify();
    sessionUserId = STRANGER;

    const res = await postEvidence(evidenceRequest("I run the booth"));
    expect(res.status).toBe(200);
    const pending = claimRows().filter((r) => r.status === "PENDING");
    expect(pending).toEqual([expect.objectContaining({ user_id: STRANGER, method: "EVIDENCE" })]);
  });

  it("still records evidence for a not-yet-owner with a PENDING claim", async () => {
    seedClaim("c-pending", OWNER, "EVIDENCE");
    sessionUserId = OWNER;
    const res = await postEvidence(evidenceRequest("Owner"));
    expect(res.status).toBe(200);
    expect(claimRows()).toHaveLength(1);
  });
});

describe("OPE-1792 — rejecting a claim whose claimant already owns the listing", () => {
  it("sends NO email, reports claimantNotified=false, and audits the suppression", async () => {
    await signupAndVerify();
    // A duplicate filed before the guard existed (the prod CAMalot row).
    seedClaim("c-dup", OWNER, "EVIDENCE");

    const listed = await listReviewableClaims(drizzle(raw, { schema }) as never);
    expect(listed).toEqual([expect.objectContaining({ id: "c-dup", claimantAlreadyOwns: true })]);

    const res = await rejectClaim(drizzle(raw, { schema }) as never, {
      claimId: "c-dup",
      actorUserId: ADMIN,
      reason: "Duplicate of the approved claim",
    });
    expect(res).toMatchObject({ ok: true, claimantNotified: false, claimantAlreadyOwns: true });
    expect(enqueueEmail).not.toHaveBeenCalled();

    // Ownership untouched; the original APPROVED claim is untouched too.
    const v = raw.prepare(`SELECT user_id, claimed FROM vendors WHERE id = ?`).get(VENDOR_ID);
    expect(v).toEqual({ user_id: OWNER, claimed: 1 });
    expect(Object.fromEntries(claimRows().map((r) => [r.id, r.status]))).toEqual({
      "c-email": "APPROVED",
      "c-dup": "REJECTED",
    });
    const payload = JSON.parse(
      (
        raw.prepare(`SELECT payload_json FROM admin_actions WHERE action LIKE '%reject'`).get() as {
          payload_json: string;
        }
      ).payload_json
    );
    expect(payload).toMatchObject({ claimantAlreadyOwns: true, emailSuppressed: true });
  });

  it("still emails a claimant who does NOT own the listing (positive control)", async () => {
    seedClaim("c-stranger", STRANGER, "EVIDENCE");
    const listed = await listReviewableClaims(drizzle(raw, { schema }) as never);
    expect(listed).toEqual([
      expect.objectContaining({ id: "c-stranger", claimantAlreadyOwns: false }),
    ]);

    const res = await rejectClaim(drizzle(raw, { schema }) as never, {
      claimId: "c-stranger",
      actorUserId: ADMIN,
      reason: "Could not verify",
    });
    expect(res).toMatchObject({ ok: true, claimantNotified: true, claimantAlreadyOwns: false });
    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    expect(enqueueEmail.mock.calls[0][0]).toMatchObject({ to: "someone@else.example" });
  });
});

describe("userAlreadyOwnsEntity", () => {
  const db = () => drizzle(raw, { schema }) as never;

  it("false for an unclaimed listing", async () => {
    expect(await userAlreadyOwnsEntity(db(), "VENDOR", VENDOR_ID, OWNER)).toBe(false);
  });

  it("true from the entity row alone (user_id + claimed)", async () => {
    raw.prepare(`UPDATE vendors SET user_id = ?, claimed = 1 WHERE id = ?`).run(OWNER, VENDOR_ID);
    expect(await userAlreadyOwnsEntity(db(), "VENDOR", VENDOR_ID, OWNER)).toBe(true);
    expect(await userAlreadyOwnsEntity(db(), "VENDOR", VENDOR_ID, STRANGER)).toBe(false);
  });

  it("true from an APPROVED claim alone; a PENDING or REJECTED one does not count", async () => {
    seedClaim("c-p", OWNER, "EVIDENCE", "PENDING");
    seedClaim("c-r", OWNER, "EVIDENCE", "REJECTED");
    expect(await userAlreadyOwnsEntity(db(), "VENDOR", VENDOR_ID, OWNER)).toBe(false);
    seedClaim("c-a", OWNER, "ADMIN", "APPROVED");
    expect(await userAlreadyOwnsEntity(db(), "VENDOR", VENDOR_ID, OWNER)).toBe(true);
  });
});
