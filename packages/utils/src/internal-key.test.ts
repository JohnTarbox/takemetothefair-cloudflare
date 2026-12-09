/**
 * OPE-1758 — INTERNAL_API_KEY accept/send rules. The point of the scheme is that
 * a rotation never needs the OLD value and never has a moment where one Worker
 * sends a key the other refuses, so the main test walks two Workers through every
 * intermediate state the four rotation steps can produce — including each step
 * applied to only one Worker — and checks both call directions in each.
 */
import { describe, it, expect } from "vitest";
import { internalKeyAccepted, internalKeyToSend, type InternalKeyEnv } from "./internal-key";

const OLD = "old-key-0123456789abcdef";
const NEW = "new-key-fedcba9876543210";

describe("internalKeyAccepted", () => {
  it("accepts the current key and refuses others", async () => {
    expect(await internalKeyAccepted(OLD, { INTERNAL_API_KEY: OLD })).toBe(true);
    expect(await internalKeyAccepted(NEW, { INTERNAL_API_KEY: OLD })).toBe(false);
  });

  it("accepts the NEXT key while one is set", async () => {
    const env = { INTERNAL_API_KEY: OLD, INTERNAL_API_KEY_NEXT: NEW };
    expect(await internalKeyAccepted(OLD, env)).toBe(true);
    expect(await internalKeyAccepted(NEW, env)).toBe(true);
  });

  it("an empty or missing NEXT never matches an empty or missing header", async () => {
    for (const next of [undefined, ""]) {
      const env = { INTERNAL_API_KEY: OLD, INTERNAL_API_KEY_NEXT: next };
      for (const presented of [undefined, null, ""]) {
        expect(await internalKeyAccepted(presented, env)).toBe(false);
      }
    }
    // and with no current key at all, nothing passes
    expect(await internalKeyAccepted("", { INTERNAL_API_KEY: "", INTERNAL_API_KEY_NEXT: "" })).toBe(
      false
    );
    expect(await internalKeyAccepted(undefined, {})).toBe(false);
  });
});

describe("internalKeyToSend", () => {
  it("sends the current key by default", () => {
    expect(internalKeyToSend({ INTERNAL_API_KEY: OLD }, OLD)).toBe(OLD);
  });
  it("does not send NEXT merely because it is set (receivers may not have it yet)", () => {
    expect(internalKeyToSend({ INTERNAL_API_KEY: OLD, INTERNAL_API_KEY_NEXT: NEW }, OLD)).toBe(OLD);
  });
  it("sends NEXT once SEND_NEXT is 1", () => {
    const env = {
      INTERNAL_API_KEY: OLD,
      INTERNAL_API_KEY_NEXT: NEW,
      INTERNAL_API_KEY_SEND_NEXT: "1",
    };
    expect(internalKeyToSend(env, OLD)).toBe(NEW);
  });
  it("SEND_NEXT without a NEXT value falls back to the current key, never an empty header", () => {
    for (const next of [undefined, ""]) {
      const env = {
        INTERNAL_API_KEY: OLD,
        INTERNAL_API_KEY_NEXT: next,
        INTERNAL_API_KEY_SEND_NEXT: "1",
      };
      expect(internalKeyToSend(env, OLD)).toBe(OLD);
    }
  });
});

describe("a full two-Worker rotation has no failing moment and needs no old value", () => {
  type Step = (env: InternalKeyEnv) => InternalKeyEnv;
  // The four steps rotate.py runs, each applied to one Worker at a time. N is the
  // only value any step writes — no step reads or writes OLD.
  const steps: Step[] = [
    (e) => ({ ...e, INTERNAL_API_KEY_NEXT: NEW }),
    (e) => ({ ...e, INTERNAL_API_KEY_SEND_NEXT: "1" }),
    (e) => ({ ...e, INTERNAL_API_KEY: NEW }),
    (e) => {
      const { INTERNAL_API_KEY_SEND_NEXT: _s, INTERNAL_API_KEY_NEXT: _n, ...rest } = e;
      return rest;
    },
  ];

  async function bothDirectionsWork(a: InternalKeyEnv, b: InternalKeyEnv) {
    const aToB = await internalKeyAccepted(internalKeyToSend(a, a.INTERNAL_API_KEY), b);
    const bToA = await internalKeyAccepted(internalKeyToSend(b, b.INTERNAL_API_KEY), a);
    return aToB && bToA;
  }

  it("every intermediate state authenticates in both directions, whichever Worker goes first", async () => {
    let app: InternalKeyEnv = { INTERNAL_API_KEY: OLD };
    let mcp: InternalKeyEnv = { INTERNAL_API_KEY: OLD };
    let checked = 0;
    for (const step of steps) {
      expect(await bothDirectionsWork(app, mcp)).toBe(true);
      // app first, then mcp …
      expect(await bothDirectionsWork(step(app), mcp)).toBe(true);
      // … or mcp first, then app
      expect(await bothDirectionsWork(app, step(mcp))).toBe(true);
      app = step(app);
      mcp = step(mcp);
      checked += 3;
    }
    expect(await bothDirectionsWork(app, mcp)).toBe(true);
    expect(checked).toBe(12); // positive landmark: the loop really walked all four steps
  });

  it("after the last step the old key is refused and the new one accepted", async () => {
    const end = steps.reduce((e, s) => s(e), { INTERNAL_API_KEY: OLD } as InternalKeyEnv);
    expect(await internalKeyAccepted(OLD, end)).toBe(false);
    expect(await internalKeyAccepted(NEW, end)).toBe(true);
  });

  it("control: a plain swap without the NEXT slot DOES have a failing moment", async () => {
    const swap: Step = (e) => ({ ...e, INTERNAL_API_KEY: NEW });
    expect(
      await bothDirectionsWork(swap({ INTERNAL_API_KEY: OLD }), { INTERNAL_API_KEY: OLD })
    ).toBe(false);
  });
});
