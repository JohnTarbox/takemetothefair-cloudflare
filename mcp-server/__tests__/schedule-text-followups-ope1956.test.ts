/**
 * OPE-1956 — `schedule_text` follow-ups from the #2054 review, MCP side.
 *
 * 1. A refused candidate (OPE-1253 `no-date`: a year-less recurring market)
 *    records its schedule, venue and times, and `get_inbound_email` shows them.
 *    Before this, `email.candidate_refused` rows were written and read by
 *    nothing — the schedule was visible only by a D1 query.
 * 2. Enrich-on-match offers `schedule_text` as a fill-empty proposal, staged for
 *    a human (never auto-applied).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./setup-db.js";
import type Database from "better-sqlite3";

vi.mock("../src/db.js", () => ({ getDb: () => db }));

import { adminActions, events, inboundEmails, promoters } from "../src/schema.js";
import { submitEvent, type SubmitExtractResult } from "../src/email-handlers/submit.js";
import { registerInboundReadTools } from "../src/tools/admin-inbound-read.js";
import {
  CANDIDATE_REFUSED_ACTION,
  presentCandidateRefusal,
} from "../src/email-handlers/candidate-refusal-read.js";
import {
  computeEnrichDisposition,
  stageEnrichOnMatch,
  ENRICH_PROPOSED_ACTION,
} from "../src/email-handlers/enrich-proposal.js";
import { AUTO_APPLY_FIELDS } from "../src/email-handlers/enrich-auto-apply.js";

let db: TestDb;
let raw: Database.Database;

const INBOUND = "in-mv1";
const MV1_LINE =
  "Oak Bluffs Open Market, Washington Park, Oak Bluffs. Sundays 9am–1pm. All summer.";

const EXTRACTION_FAULTS_SQL = `
  CREATE TABLE IF NOT EXISTS extraction_faults (
    signature TEXT PRIMARY KEY, source TEXT NOT NULL, family_id TEXT NOT NULL,
    detail TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
    count INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'proposed',
    ope_id TEXT, filed_at INTEGER, resolved_at INTEGER, created_at INTEGER NOT NULL
  );
`;

function refusedCandidate(): SubmitExtractResult {
  const event = {
    name: "Oak Bluffs Open Market",
    startDate: null,
    endDate: null,
    startTime: "09:00",
    endTime: "13:00",
    venueName: "Washington Park",
    venueCity: "Oak Bluffs",
    venueState: "MA",
    scheduleText: "Sundays 9am–1pm",
  } as unknown as SubmitExtractResult["event"];
  return {
    url: "",
    event,
    fieldConfidence: {},
    extractionMethod: "ai",
    totalEventsDetected: 1,
    additionalEventNames: [],
    events: [event],
  };
}

async function getInboundEmail() {
  const tools = new Map<string, (a: never) => Promise<{ content: Array<{ text: string }> }>>();
  const server = {
    tool: (name: string, _d: string, _s: unknown, cb: (a: never) => Promise<never>) => {
      tools.set(name, cb as never);
    },
  } as never;
  registerInboundReadTools(server, db as never, { role: "ADMIN", userId: "u1" } as never);
  const res = await tools.get("get_inbound_email")!({ inbound_email_id: INBOUND } as never);
  return JSON.parse(res.content[0].text);
}

beforeEach(() => {
  ({ db, raw } = createTestDb());
  raw.exec(EXTRACTION_FAULTS_SQL);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("a refused candidate must never be POSTed");
    })
  );
  db.insert(inboundEmails)
    .values({
      id: INBOUND,
      receivedAt: new Date("2026-08-17T23:51:46Z"),
      fromAddress: "organizer@example.org",
      toAddress: "submit@meetmeatthefair.com",
      subject: "MV 1",
      intent: "new_event",
      status: "processed",
      attachmentCount: 0,
      createdAt: new Date("2026-08-17T23:51:46Z"),
    } as never)
    .run();
});
afterEach(() => vi.unstubAllGlobals());

describe("item 1 — a refused candidate's schedule, venue and times are readable", () => {
  it("submitEvent records them on email.candidate_refused", async () => {
    await expect(
      submitEvent(
        { MAIN_APP_URL: "https://x", INTERNAL_API_KEY: "k", DB: raw } as never,
        refusedCandidate(),
        "organizer@example.org",
        { inboundEmailId: INBOUND, dedupWasBlind: false, sourceTexts: [MV1_LINE] }
      )
    ).rejects.toThrow(/submit-refused: no-date/);
    const [row] = db
      .select()
      .from(adminActions)
      .where(eq(adminActions.action, CANDIDATE_REFUSED_ACTION))
      .all();
    expect(row.targetId).toBe(INBOUND);
    expect(JSON.parse(row.payloadJson!)).toMatchObject({
      reason: "no-date",
      scheduleText: "Sundays 9am–1pm",
      venueName: "Washington Park",
      venueCity: "Oak Bluffs",
      venueState: "MA",
      startTime: "09:00",
      endTime: "13:00",
    });
  });

  it("get_inbound_email lists it under refused_candidates", async () => {
    await submitEvent(
      { MAIN_APP_URL: "https://x", INTERNAL_API_KEY: "k", DB: raw } as never,
      refusedCandidate(),
      "organizer@example.org",
      { inboundEmailId: INBOUND, dedupWasBlind: false, sourceTexts: [MV1_LINE] }
    ).catch(() => null);
    const out = await getInboundEmail();
    expect(out.refused_candidates).toHaveLength(1);
    expect(out.refused_candidates[0]).toMatchObject({
      reason: "no-date",
      name: "Oak Bluffs Open Market",
      schedule_text: "Sundays 9am–1pm",
      venue: { name: "Washington Park", city: "Oak Bluffs", state: "MA" },
      start_time: "09:00",
      end_time: "13:00",
    });
  });

  it("an email with no refusal reads as [] (landmark: the read ran), not null", async () => {
    const out = await getInboundEmail();
    expect(out.refused_candidates).toEqual([]);
  });

  it("a row from before OPE-1956 (no venue/time keys) reads venue as null", () => {
    const v = presentCandidateRefusal(
      JSON.stringify({ reason: "no-date", name: "X", scheduleText: "Tuesdays" }),
      1_798_000_000
    );
    expect(v).toMatchObject({ schedule_text: "Tuesdays", venue: null, start_time: null });
    expect(v.created_at).toMatch(/^2026-/);
  });

  it("a malformed payload still lists", () => {
    expect(presentCandidateRefusal("{not json", null)).toMatchObject({
      reason: null,
      dropped_fields: [],
    });
  });
});

describe("item 2 — enrich-on-match offers schedule_text, staged for a human", () => {
  it("proposes it when the event has none", () => {
    const d = computeEnrichDisposition({}, { scheduleText: "  Sundays 9am–1pm " });
    expect(d.proposals.schedule_text).toBe("Sundays 9am–1pm");
  });

  it("never overwrites a stored schedule; a different one is listed as unstaged", () => {
    const d = computeEnrichDisposition(
      { scheduleText: "Saturdays" },
      { scheduleText: "Sundays 9am–1pm" }
    );
    expect(d.proposals.schedule_text).toBeUndefined();
    expect(d.unstagedFields).toContain("schedule_text");
  });

  it("is not auto-applied for any sender", () => {
    expect(AUTO_APPLY_FIELDS.has("schedule_text")).toBe(false);
  });

  it("stageEnrichOnMatch reads the stored column and stages the extractor's scheduleText", async () => {
    db.insert(promoters)
      .values({ id: "p1", companyName: "P", slug: "p", claimed: false } as never)
      .run();
    const base = {
      promoterId: "p1",
      status: "APPROVED",
      lifecycleStatus: "SCHEDULED",
      startDate: new Date("2027-06-13T00:00:00Z"),
      endDate: new Date("2027-06-13T00:00:00Z"),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    db.insert(events)
      .values([
        { ...base, id: "e-empty", name: "Empty", slug: "empty" },
        { ...base, id: "e-held", name: "Held", slug: "held", scheduleText: "Saturdays" },
      ] as never)
      .run();
    for (const id of ["e-empty", "e-held"]) {
      await stageEnrichOnMatch(db as never, {
        existingEventId: id,
        url: null,
        event: { scheduleText: "Sundays 9am–1pm" },
        matchType: "venue_date",
        path: "single-high",
        inboundEmailId: INBOUND,
        fromAddress: "organizer@example.org",
      });
    }
    const rows = db.select().from(adminActions).all();
    const byTarget = Object.fromEntries(rows.map((r) => [r.targetId, r]));
    expect(byTarget["e-empty"].action).toBe(ENRICH_PROPOSED_ACTION);
    expect(JSON.parse(byTarget["e-empty"].payloadJson!).proposals).toEqual({
      schedule_text: "Sundays 9am–1pm",
    });
    // The held row proves the stored column was READ (not assumed empty).
    expect(JSON.parse(byTarget["e-held"].payloadJson!).unstagedFields).toContain("schedule_text");
  });
});
