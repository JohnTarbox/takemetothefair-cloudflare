/** OPE-1615 item 6 — the classifier's daily figures and the sustained-rate alert. */
import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, type TestDb } from "./setup-db.js";
import {
  readClassifierHealth,
  runClassifierRollup,
  FALLBACK_RATE_FAULT,
  ROLLUP_HEARTBEAT_CODE,
} from "../src/inbound/classifier-health.js";
import { readOperatorQueues, totalWaiting } from "../src/operator-queue-notice.js";
import { FAULT_FAMILIES } from "../../src/lib/faults/family-registry";

const NOW = new Date("2026-12-17T06:00:00Z");
const nowSecs = Math.floor(NOW.getTime() / 1000);
const HOUR = 3600;

let db: TestDb;
let raw: {
  exec: (s: string) => void;
  prepare: (s: string) => {
    all: (...a: unknown[]) => unknown[];
    get: (...a: unknown[]) => unknown;
  };
};

/** An inbound email; `classified: false` is one that never got a verdict. */
function mail(id: string, hoursAgo: number, classified = true) {
  const at = nowSecs - hoursAgo * HOUR;
  raw.exec(`INSERT INTO inbound_emails (id, received_at, from_address, to_address, intent, classified_at, created_at)
    VALUES ('${id}', ${at}, 'a@example.com', 'submit@meetmeatthefair.com', 'submit', ${classified ? at : "NULL"}, ${at})`);
}
let n = 0;
function step(emailId: string, name: string, status: string, detail: object) {
  raw.exec(`INSERT INTO workflow_run_steps (id, instance_id, workflow_name, inbound_email_id, step_name, status, detail, recorded_at)
    VALUES ('s${n++}', 'i-${emailId}', 'inbound-email', '${emailId}', 'classify-retry/${name}', '${status}', '${JSON.stringify(detail)}', ${nowSecs})`);
}
const attempt = (id: string, k: number, ok: boolean) =>
  step(id, "attempt", ok ? "ok" : "skipped", { attempt: k });
function fallback(id: string, hoursAgo: number) {
  mail(id, hoursAgo, false);
  [1, 2, 3].forEach((k) => attempt(id, k, false));
  step(id, "fallback", "ok", { attempts: 3 });
}
function reply(id: string, hoursAgo: number, minutesLater: number, status = "sent") {
  raw.exec(`INSERT INTO email_send_ledger (message_id, sent_at, source, status, inbound_email_id)
    VALUES ('m${n++}', ${nowSecs - hoursAgo * HOUR + minutesLater * 60}, 'reply:x', '${status}', '${id}')`);
}

beforeEach(() => {
  const t = createTestDb();
  db = t.db;
  raw = t.raw as unknown as typeof raw;
});

describe("readClassifierHealth", () => {
  it("counts errors, recoveries per attempt, fallbacks and the first-reply delay", async () => {
    mail("plain", 2);
    mail("audit-noop", 2, false); // never reached the classifier
    mail("first", 3);
    attempt("first", 1, true);
    attempt("first", 1, true); // a replayed step row counts once
    reply("first", 3, 1, "failed");
    reply("first", 3, 4);
    reply("first", 3, 90);
    mail("second", 4);
    attempt("second", 1, false);
    attempt("second", 2, true);
    reply("second", 4, 12);
    fallback("gone", 5);
    mail("old", 40 * 24);
    attempt("old", 1, true);

    expect(await readClassifierHealth(db as never, NOW, 30)).toEqual({
      days: 30,
      reached: 4, // plain, first, second, gone
      errored: 3,
      recoveredByAttempt: { "1": 1, "2": 1 },
      fallbacks: 1,
      medianFirstReplyMin: 8,
    });
  });
});

describe("runClassifierRollup", () => {
  const faults = () =>
    raw.prepare(`SELECT message FROM error_logs WHERE source = 'mcp/classifier-health'`).all() as {
      message: string;
    }[];

  it("a quiet day still writes its row and stamp, and says nothing in the digest", async () => {
    mail("plain", 2);
    const r = await runClassifierRollup(db as never, { now: NOW });
    expect(r).toMatchObject({ alert: false, window: { reached: 1, errored: 0 } });
    expect(
      raw
        .prepare(`SELECT note FROM agent_heartbeats WHERE agent_code = ?`)
        .get(ROLLUP_HEARTBEAT_CODE)
    ).toEqual({ note: "reached=1 errored=0 fallbacks=0 alert=false" });
    const q = await readOperatorQueues(db as never, NOW, {});
    expect(q.lines.filter((l) => l.includes("OPE-1615"))).toEqual([]);
    expect(q.classifierFallbackAlert).toBe(0);
  });

  it("one fallback is above 1% of a small month, but is not a sustained rate", async () => {
    for (let i = 0; i < 20; i++) mail(`m${i}`, 48);
    fallback("one", 5);
    const r = await runClassifierRollup(db as never, { now: NOW });
    expect(r?.alert).toBe(false);
    expect(faults()).toEqual([]);
    const q = await readOperatorQueues(db as never, NOW, {});
    expect(q.lines.filter((l) => l.includes("OPE-1615"))).toEqual([
      "Email classifier retries (OPE-1615): 1 of 21 emails errored in 30d (4.8%); recovered: none; every retry failed: 1 (4.8%)",
    ]);
    expect(q.classifierFallbackAlert).toBe(0);
  });

  it("two fallbacks above 1% log a fault CPI can file, and count in the digest", async () => {
    for (let i = 0; i < 20; i++) mail(`m${i}`, 48);
    fallback("one", 5);
    fallback("two", 200);
    const r = await runClassifierRollup(db as never, { now: NOW });
    expect(r?.alert).toBe(true);
    expect(faults()).toHaveLength(1);
    expect(faults()[0].message.startsWith(FALLBACK_RATE_FAULT)).toBe(true);
    const family = FAULT_FAMILIES.find((f) => f.key === "FAM-CLASSIFIER-UNAVAILABLE");
    expect(family?.matchers).toContain(FALLBACK_RATE_FAULT);
    const q = await readOperatorQueues(db as never, NOW, {});
    expect(q.classifierFallbackAlert).toBe(1);
    expect(totalWaiting(q) - totalWaiting({ ...q, classifierFallbackAlert: 0 })).toBe(1);
  });

  it("two fallbacks at or under 1% stay quiet", async () => {
    for (let i = 0; i < 198; i++) mail(`m${i}`, 48);
    fallback("one", 5);
    fallback("two", 200);
    expect((await runClassifierRollup(db as never, { now: NOW }))?.alert).toBe(false);
  });
});
