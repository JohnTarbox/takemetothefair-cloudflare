/**
 * OPE-1780 — booth-photo vision failed on every photo on 2026-12-12: Workers AI
 * began validating `response_format` against the OpenAI shape and rejected our
 * bare-schema `json_schema` with 8007 "json_schema.name: Field required", and the
 * model began answering in the `chat.completion` shape.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import Database from "better-sqlite3";

vi.mock("../src/logger.js", () => ({ logError: vi.fn().mockResolvedValue(undefined) }));

import { logError } from "../src/logger.js";
import {
  VISION_RESPONSE_FORMAT,
  identifyBooth,
  parseVisionReply,
  parsePresenceReply,
  parseCardSubjectReply,
  unwrapAiReply,
  type VisionAi,
} from "../src/photo/vision.js";
import {
  CARD_RESPONSE_FORMAT,
  readBusinessCard,
  parseCardReply,
} from "../src/photo/business-card.js";
import { POSTER_RESPONSE_FORMAT, readPoster, parsePosterReply } from "../src/photo/read-poster.js";
import {
  checkVisionFailureRate,
  visionAlarmShouldFire,
  VISION_FAILURE_ALARM_SOURCE,
  PHOTO_OUTCOME_ACTIONS,
} from "../src/photo/vision-failure-alarm.js";

/**
 * The platform's validator, as measured 2026-12-12 over the REST API: the
 * request is refused unless `json_schema` carries a `name` and its schema under
 * `schema`. Our old shape (the schema directly in `json_schema`) reproduces the
 * production error verbatim.
 */
function platformValidate(input: { response_format?: unknown }): void {
  const rf = input.response_format as
    { type?: string; json_schema?: { name?: unknown; schema?: unknown } } | undefined;
  if (!rf) return;
  if (rf.type !== "json_schema") return;
  if (typeof rf.json_schema?.name !== "string" || !rf.json_schema.name) {
    throw new Error(
      "8007: {'loc': ('body','response_format','ResponseFormat','json_schema','name'), 'msg': 'Field required'}"
    );
  }
  if (!rf.json_schema.schema || typeof rf.json_schema.schema !== "object") {
    throw new Error("8007: json_schema.schema missing");
  }
}

/** The reply shape the model now returns (chat.completion). */
function completion(content: string) {
  return {
    id: "x",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  };
}

const FORMATS = {
  booth: VISION_RESPONSE_FORMAT,
  card: CARD_RESPONSE_FORMAT,
  poster: POSTER_RESPONSE_FORMAT,
} as const;

describe("every response_format names its schema (OPE-1780)", () => {
  for (const [label, rf] of Object.entries(FORMATS)) {
    it(`${label}: json_schema has a name and an object schema, nothing else at the top`, () => {
      expect(rf.type).toBe("json_schema");
      expect(typeof rf.json_schema.name).toBe("string");
      expect(rf.json_schema.name.length).toBeGreaterThan(0);
      expect(rf.json_schema.schema.type).toBe("object");
      // The old shape put the schema's own keys here; the platform now rejects it.
      expect(Object.keys(rf.json_schema).sort()).toEqual(["name", "schema"]);
      expect(() => platformValidate({ response_format: rf })).not.toThrow();
    });
  }

  it("the validator itself rejects the pre-OPE-1780 shape (driven to failure)", () => {
    const old = { type: "json_schema", json_schema: VISION_RESPONSE_FORMAT.json_schema.schema };
    expect(() => platformValidate({ response_format: old })).toThrow(/json_schema','name'/);
  });
});

describe("the live callers send a shape the platform accepts and read its reply", () => {
  const boothReply = JSON.stringify({
    kind: "booth",
    name: "Maple Hollow Farm",
    website: null,
    products: ["maple syrup"],
    confidence: 0.9,
    rationale: "sign reads Maple Hollow Farm",
    identifiable_minor: false,
  });

  it("identifyBooth: no failureReason, a real name", async () => {
    const ai: VisionAi = {
      run: vi.fn(async (_m: string, input: { response_format?: unknown }) => {
        platformValidate(input);
        return completion(boothReply);
      }),
    };
    const id = await identifyBooth(ai, new Uint8Array([1, 2, 3]));
    expect(id.failureReason).toBeUndefined();
    expect(id.businessName).toBe("Maple Hollow Farm");
  });

  it("readBusinessCard: no failureReason, a business name", async () => {
    const f = (value: string | null) => ({ value, confidence: 0.9 });
    const reply = JSON.stringify({
      business_name: f("Petal & Pearl"),
      contact_name: f(null),
      phone: f(null),
      email: f(null),
      website: f(null),
      social: { value: [], confidence: 0 },
      street: f(null),
      city: f(null),
      state: f(null),
      zip: f(null),
    });
    const ai: VisionAi = {
      run: vi.fn(async (_m: string, input: { response_format?: unknown }) => {
        platformValidate(input);
        return completion(reply);
      }),
    };
    const card = await readBusinessCard(ai, new Uint8Array([1, 2, 3]));
    expect(card.failureReason).toBeUndefined();
    expect(card.businessName?.value).toBe("Petal & Pearl");
  });

  it("readPoster: no failure_reason, the event name", async () => {
    const reply = JSON.stringify({
      event_name: "Last Minute Christmas Fair",
      dates: ["2026-12-12"],
      hours: null,
      price: null,
      location: null,
      raw_text: "Last Minute Christmas Fair",
      confidence: 0.8,
    });
    const ai = {
      run: vi.fn(async (_m: string, input: { response_format?: unknown }) => {
        platformValidate(input);
        return completion(reply);
      }),
    };
    const r = await readPoster(ai as never, new Uint8Array([1, 2, 3]));
    expect(r.failure_reason).toBeNull();
    expect(r.event_name).toBe("Last Minute Christmas Fair");
  });
});

describe("unwrapAiReply — chat.completion and the older shapes all parse", () => {
  it("lifts choices[0].message.content into { response }", () => {
    expect(unwrapAiReply(completion("hi"))).toEqual({ response: "hi" });
  });
  it("leaves { response } and strings alone", () => {
    expect(unwrapAiReply({ response: "x" })).toEqual({ response: "x" });
    expect(unwrapAiReply("x")).toBe("x");
    expect(unwrapAiReply(null)).toBeNull();
  });
  it("passes an unknown object through for the parser to classify", () => {
    const o = { choices: [] };
    expect(unwrapAiReply(o)).toBe(o);
  });
  it("every parser reads a chat.completion reply", () => {
    expect(
      parseVisionReply(
        completion(
          '{"kind":"booth","name":"A","website":null,"products":[],"confidence":0.5,"rationale":"r","identifiable_minor":false}'
        )
      ).businessName
    ).toBe("A");
    expect(parsePresenceReply(completion('{"mounted_on":"booth"}'))).not.toBeUndefined();
    expect(parseCardSubjectReply(completion('{"main_subject":"business_card"}'))).toBe(
      "business_card"
    );
    expect(
      parseCardReply(completion('{"business_name":{"value":"B","confidence":0.9}}')).businessName
        ?.value
    ).toBe("B");
    expect(
      parsePosterReply(completion('{"event_name":"C","dates":[],"raw_text":"C","confidence":0.5}'))
        .event_name
    ).toBe("C");
  });
});

// ── The alarm ───────────────────────────────────────────────────────────────

/** Minimal D1 over better-sqlite3: prepare → bind → first. */
function d1Over(db: Database.Database): D1Database {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      let args: unknown[] = [];
      const bound = {
        bind(...a: unknown[]) {
          args = a;
          return bound;
        },
        async first<T>() {
          return (stmt.get(...(args as never[])) as T) ?? null;
        },
      };
      return bound;
    },
  } as unknown as D1Database;
}

describe("vision failure-rate alarm (OPE-1780 item 4)", () => {
  const NOW = new Date("2026-12-12T22:40:00Z");
  const today = Math.floor(Date.parse("2026-12-12T12:00:00Z") / 1000);
  const yesterday = Math.floor(Date.parse("2026-12-11T12:00:00Z") / 1000);
  let db: Database.Database;

  beforeEach(() => {
    vi.mocked(logError).mockClear();
    db = new Database(":memory:");
    db.exec(`CREATE TABLE admin_actions (id TEXT, action TEXT, payload_json TEXT, created_at INTEGER);
             CREATE TABLE error_logs (id TEXT, source TEXT, timestamp INTEGER);`);
  });

  function photos(
    n: number,
    failed: number,
    at = today,
    action: string = PHOTO_OUTCOME_ACTIONS[0]
  ) {
    const ins = db.prepare(`INSERT INTO admin_actions VALUES (?, ?, ?, ?)`);
    for (let i = 0; i < n; i++) {
      const payload =
        i < failed ? { failure_reason: "ai-run-threw: 8007" } : { business_name: "x" };
      ins.run(`${at}-${action}-${i}`, action, JSON.stringify(payload), at);
    }
  }

  it("threshold: strictly more than half of at least 5", () => {
    expect(visionAlarmShouldFire(4, 4)).toBe(false);
    expect(visionAlarmShouldFire(5, 3)).toBe(true);
    expect(visionAlarmShouldFire(6, 3)).toBe(false);
    expect(visionAlarmShouldFire(20, 20)).toBe(true);
  });

  it("fires one error-level row on the 12-12 shape (20 of 20 failed)", async () => {
    photos(18, 18);
    photos(2, 2, today, "vendor.card_proposed");
    const r = await checkVisionFailureRate(d1Over(db), NOW);
    expect(r).toMatchObject({ total: 20, failed: 20, fired: true });
    expect(logError).toHaveBeenCalledOnce();
    expect(vi.mocked(logError).mock.calls[0][1]).toMatchObject({
      level: "error",
      source: VISION_FAILURE_ALARM_SOURCE,
    });
  });

  it("stays quiet on the 11-28 shape (40 photos, 0 failed) — with a positive landmark", async () => {
    photos(19, 0);
    photos(17, 0, today, "vendor.photo_autowritten");
    photos(4, 0, today, "vendor.card_applied");
    const r = await checkVisionFailureRate(d1Over(db), NOW);
    expect(r).toMatchObject({ total: 40, failed: 0, fired: false });
    expect(logError).not.toHaveBeenCalled();
  });

  it("debounces to one row per UTC day", async () => {
    photos(10, 9);
    db.prepare(`INSERT INTO error_logs VALUES ('e', ?, ?)`).run(
      VISION_FAILURE_ALARM_SOURCE,
      today + 60
    );
    const r = await checkVisionFailureRate(d1Over(db), NOW);
    expect(r).toMatchObject({ fired: false, alreadyAlerted: true });
    expect(logError).not.toHaveBeenCalled();
  });

  it("yesterday's failures do not count toward today", async () => {
    photos(10, 10, yesterday);
    photos(2, 2);
    const r = await checkVisionFailureRate(d1Over(db), NOW);
    expect(r).toMatchObject({ total: 2, failed: 2, fired: false });
  });

  it("never throws — a broken D1 returns null", async () => {
    const broken = {
      prepare: () => {
        throw new Error("D1 down");
      },
    } as unknown as D1Database;
    await expect(checkVisionFailureRate(broken, NOW)).resolves.toBeNull();
  });
});
