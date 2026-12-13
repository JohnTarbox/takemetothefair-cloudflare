/**
 * OPE-1780 — John's 2026-12-13 ruling on the Augusta re-run.
 *
 *  1. A photo whose only proposal is a FAILED read (its row carries a
 *     `failure_reason`) is proposed again on a replay. The OPE-969 guard used to
 *     treat that failed row as "already proposed", so a committed replay read 9
 *     photos correctly and stored none of it.
 *  2. Re-running still converges once a real verdict is stored, and a photo that
 *     keeps failing does not pile up rows.
 *  3. `stageOnly` stages every would-write and writes nothing public, so the new
 *     rows can be read back before anything is approved.
 *  4. Every photo read pins temperature 0, so a re-read is repeatable.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "./setup-db.js";
import type { Db } from "../src/db.js";
import {
  adminActions,
  eventVendors,
  events,
  inboundEmails,
  promoters,
  vendors,
} from "../src/schema.js";
import {
  BOOTH_PROPOSED_ACTION,
  GALLERY_ATTACHED_ACTION,
  runBoothPipeline,
  type BoothPipelineEnv,
} from "../src/photo/booth-pipeline.js";

const attachGeneralPhotos = vi.fn(async (_env: unknown, _eventId: string, photos: unknown[]) => ({
  attached: photos.length,
  failed: 0,
}));
vi.mock("../src/photo/general-photos.js", () => ({
  attachGeneralPhotos: (env: unknown, eventId: string, photos: unknown[]) =>
    attachGeneralPhotos(env, eventId, photos),
}));

const EVENT = "ev-augusta";
const EMAIL = "ie-1780";
let db: TestDb;

const bucket = {
  get: vi.fn(async () => ({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })),
} as unknown as R2Bucket;

const booth = (over: Record<string, unknown> = {}) => ({
  response: JSON.stringify({
    kind: "booth",
    business_name: "Kim's Calendars",
    website: null,
    products: ["calendars"],
    confidence: 1,
    rationale: "banner on the stall",
    identifiable_minor: false,
    mounted_on: "vendor_table_or_tent",
    ...over,
  }),
});

/** The 2026-12-12 platform error, as every Augusta photo got it. */
const PLATFORM_8007 = new Error("8007: response_format.json_schema.name: Field required");

const failing = (): BoothPipelineEnv => ({
  AI: { run: vi.fn().mockRejectedValue(PLATFORM_8007) },
  VENDOR_ASSETS: bucket,
  PHOTO_VISION_ENABLED: "true",
});
const reading = (autoWrite = false, reply = booth()): BoothPipelineEnv => ({
  AI: { run: vi.fn().mockResolvedValue(reply) },
  VENDOR_ASSETS: bucket,
  PHOTO_VISION_ENABLED: "true",
  PHOTO_AUTOWRITE_ENABLED: autoWrite ? "true" : "false",
});

const photo = { key: "inbound-attachments/snap/0-a.jpg", name: "a.jpg" };
const run = (env: BoothPipelineEnv, opts: { stageOnly?: boolean } = {}) =>
  runBoothPipeline(env, db as unknown as Db, EMAIL, EVENT, [photo], opts);

const proposals = async () =>
  (await db.select().from(adminActions).where(eq(adminActions.action, BOOTH_PROPOSED_ACTION))).map(
    (r) => JSON.parse(r.payloadJson as string)
  );

beforeEach(() => {
  attachGeneralPhotos.mockClear();
  ({ db } = createTestDb());
  db.insert(promoters)
    .values({ id: "p1", companyName: "P", slug: "p" } as never)
    .run();
  db.insert(events)
    .values({
      id: EVENT,
      name: "Augusta Last Minute Christmas",
      slug: "augusta",
      promoterId: "p1",
      status: "APPROVED",
    } as never)
    .run();
  db.insert(inboundEmails)
    .values({
      id: EMAIL,
      receivedAt: new Date(),
      fromAddress: "john@pimboat.com",
      toAddress: "photos@meetmeatthefair.com",
      intent: "photo_intake",
      status: "received",
      attachmentCount: 1,
      flaggedForReview: 0,
      createdAt: new Date(),
    } as never)
    .run();
});

describe("OPE-1780 — a failed proposal does not block a real re-read", () => {
  it("ACCEPTANCE: failed read, then a real read → a NEW proposal with the verdict", async () => {
    await run(failing());
    const first = await proposals();
    // Landmark: the failed read DID stage a row, carrying its failure.
    expect(first).toHaveLength(1);
    expect(first[0].failure_reason).toMatch(/8007/);

    await run(reading());
    const after = await proposals();
    expect(after).toHaveLength(2);
    expect(after[1].failure_reason).toBeNull();
    expect(after[1].business_name).toBe("Kim's Calendars");
  });

  it("once a real verdict is stored, re-running converges (OPE-969 still holds)", async () => {
    await run(failing());
    await run(reading());
    await run(reading());
    expect(await proposals()).toHaveLength(2);
  });

  it("a photo that keeps failing does not pile up rows", async () => {
    await run(failing());
    await run(failing());
    expect(await proposals()).toHaveLength(1);
  });

  it("a failure after a real verdict adds nothing", async () => {
    await run(reading());
    await run(failing());
    const rows = await proposals();
    expect(rows).toHaveLength(1);
    expect(rows[0].failure_reason).toBeNull();
  });
});

describe("OPE-1780 — stageOnly writes nothing public", () => {
  it("ACCEPTANCE: a confidence-1.0 booth with auto-write ON is STAGED, flagged would_auto_write", async () => {
    const res = await run(reading(true), { stageOnly: true });
    expect(res.autoWritten).toEqual([]);
    expect(res.staged).toBe(1);
    const [p] = await proposals();
    expect(p.would_auto_write).toBe(true);
    expect(p.stage_kind).toBe("replay_stage_only");
    expect(await db.select().from(vendors)).toHaveLength(0);
    expect(await db.select().from(eventVendors)).toHaveLength(0);
  });

  it("the same photo WITHOUT stageOnly auto-writes (the control for the case above)", async () => {
    const res = await run(reading(true));
    expect(res.autoWritten).toHaveLength(1);
    expect(await db.select().from(vendors)).toHaveLength(1);
  });

  it("scenery is neither attached nor recorded as held, so a later live run can still attach it", async () => {
    await run(reading(true, booth({ kind: "scenery", business_name: null })), { stageOnly: true });
    expect(attachGeneralPhotos).not.toHaveBeenCalled();
    expect(
      await db.select().from(adminActions).where(eq(adminActions.action, GALLERY_ATTACHED_ACTION))
    ).toHaveLength(0);
  });
});

describe("OPE-1780 — every photo read pins temperature 0", () => {
  it("each ai.run call on the booth path passes temperature: 0", async () => {
    const env = reading(true);
    await run(env);
    const calls = (env.AI.run as ReturnType<typeof vi.fn>).mock.calls;
    // Landmark: identify + card-subject + presence, at least.
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [, input] of calls) expect(input).toMatchObject({ temperature: 0 });
  });
});
