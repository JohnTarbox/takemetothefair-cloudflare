/**
 * OPE-1724 item 1 (John's ruling A, 2026-12-22): a business card whose fields
 * were all held for review wrote nothing, so intake accounting must not count
 * it as `card_applied`. Specimen: Zay Wood's card (snap b321dd8b, 2026-11-28),
 * phone + email held, counted as applied.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./setup-db.js";
import { adminActions, inboundEmails } from "../src/schema.js";
import {
  CARD_STAGED_ONLY_OUTCOME,
  computeIntakeAccounting,
} from "../src/photo/intake-accounting.js";
import { CARD_APPLIED_ACTION } from "../src/photo/booth-pipeline.js";
import type { Db } from "../src/db.js";

const EVENT = "290769e0-1b97-4fd9-8cd8-808e850f845c";
const DAY = new Date("2026-11-28T15:00:00Z");
let db: TestDb;

beforeEach(() => {
  ({ db } = createTestDb());
});

const keyOf = (id: string) => `inbound-attachments/${id}/0-IMG.jpg`;

function cardEmail(id: string, payload: Record<string, unknown>) {
  db.insert(inboundEmails)
    .values({
      id,
      receivedAt: DAY,
      fromAddress: "jtarboxme@gmail.com",
      toAddress: "photos@meetmeatthefair.com",
      intent: "photo_intake",
      status: "replied",
      attachmentCount: 1,
      attachmentRefs: JSON.stringify([
        { key: keyOf(id), name: "IMG.jpg", mimeType: "image/jpeg", size: 2_000_000 },
      ]),
      resultingEventId: EVENT,
      flaggedForReview: 0,
      createdAt: DAY,
    } as never)
    .run();
  db.insert(adminActions)
    .values({
      action: CARD_APPLIED_ACTION,
      actorUserId: null,
      targetType: "inbound_email",
      targetId: id,
      payloadJson: JSON.stringify({ event_id: EVENT, photo_key: keyOf(id), ...payload }),
      createdAt: DAY,
    } as never)
    .run();
}

const acct = () =>
  computeIntakeAccounting(
    db as unknown as Db,
    new Date("2026-11-28T00:00:00Z"),
    new Date("2026-11-29T00:00:00Z")
  );

describe("OPE-1724 — a card that wrote nothing is not 'applied'", () => {
  it("ACCEPTANCE: Zay Wood's shape (written [], phone+email held) counts as staged-only, with the held fields listed", async () => {
    cardEmail("zay", {
      vendor_id: "399e9aa9-zay",
      written: [],
      staged: ["contact_phone", "contact_email"],
      conflicts: [],
      already_pending: [],
    });
    const a = await acct();
    expect(a.outcomes.card_applied).toBe(0);
    expect(a.outcomes[CARD_STAGED_ONLY_OUTCOME]).toBe(1);
    expect(a.unaccounted_count).toBe(0);
    expect(a.card_staged_only).toEqual([
      {
        inbound_email_id: "zay",
        photo_key: keyOf("zay"),
        vendor_id: "399e9aa9-zay",
        held_fields: ["contact_phone", "contact_email"],
        conflicts: [],
      },
    ]);
  });

  it("a card that wrote at least one field still counts as card_applied", async () => {
    cardEmail("wrote", { vendor_id: "v1", written: ["city"], staged: ["contact_phone"] });
    const a = await acct();
    expect(a.outcomes.card_applied).toBe(1);
    expect(a.outcomes[CARD_STAGED_ONLY_OUTCOME]).toBe(0);
    expect(a.card_staged_only).toEqual([]);
  });

  it("an already-pending field is listed as held; duplicates collapse", async () => {
    cardEmail("pend", {
      vendor_id: "v2",
      written: [],
      staged: ["contact_email"],
      already_pending: ["contact_email", "contact_name"],
      conflicts: ["website"],
    });
    const a = await acct();
    expect(a.card_staged_only[0]).toMatchObject({
      held_fields: ["contact_email", "contact_name"],
      conflicts: ["website"],
    });
  });

  it("a row with no `written` array (older shape) is not reclassified — unknown is not zero", async () => {
    cardEmail("legacy", { vendor_id: "v3" });
    const a = await acct();
    expect(a.outcomes.card_applied).toBe(1);
    expect(a.outcomes[CARD_STAGED_ONLY_OUTCOME]).toBe(0);
  });
});
