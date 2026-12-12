/**
 * OPE-1781 — the service worker's queue pass, loaded from the REAL
 * public/snap-sw.js in a sandbox (the file is plain JS, not bundled), with
 * IndexedDB and the network replaced by in-memory fakes.
 *
 * Specimen: 2026-12-12, five shots sat "waiting to send" for up to 8 h. The old
 * pass stopped at the first failure (`break`) and nothing retried it.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { retryDelayMs, RETRY_BASE_MS, RETRY_MAX_MS } from "../snap-queue";

type Shot = {
  clientId: string;
  createdAt: number;
  rejectedStatus?: number;
  lastError?: string;
  tries?: number;
};
type Io = {
  list(): Promise<Shot[]>;
  put(s: Shot): Promise<void>;
  del(id: string): Promise<void>;
  upload(s: Shot): Promise<{ ok: boolean; status: number }>;
  notify(m: unknown): Promise<void>;
  now(): number;
};

function loadCore(): (io: Io) => Promise<{ remaining: number; lastError: string | null }> {
  const src = readFileSync(join(process.cwd(), "public/snap-sw.js"), "utf8");
  const self: Record<string, unknown> = { addEventListener: () => undefined };
  vm.runInNewContext(src, { self, setTimeout, clearTimeout, console });
  const core = self.snapFlushCore;
  if (typeof core !== "function") throw new Error("snap-sw.js no longer exposes snapFlushCore");
  return core as never;
}

function harness(shots: Shot[], answer: (s: Shot) => { ok: boolean; status: number } | Error) {
  const store = new Map(shots.map((s) => [s.clientId, { ...s }]));
  const tried: string[] = [];
  const messages: Array<{ type: string } & Record<string, unknown>> = [];
  const io: Io = {
    list: async () => [...store.values()],
    put: async (s) => void store.set(s.clientId, s),
    del: async (id) => void store.delete(id),
    upload: async (s) => {
      tried.push(s.clientId);
      const a = answer(s);
      if (a instanceof Error) throw a;
      return a;
    },
    notify: async (m) => void messages.push(m as never),
    now: () => 1_800_000_000_000,
  };
  return { io, store, tried, messages };
}

const core = loadCore();
const ok = { ok: true, status: 200 };

describe("snap-sw flushCore (OPE-1781)", () => {
  it("a failing shot no longer blocks the ones behind it, and is marked with why", async () => {
    const h = harness(
      [
        { clientId: "old-1438", createdAt: 1 },
        { clientId: "new-1440", createdAt: 2 },
        { clientId: "new-1441", createdAt: 3 },
      ],
      (s) => (s.clientId === "old-1438" ? { ok: false, status: 503 } : ok)
    );
    const r = await core(h.io);
    // Positive landmark: all three were attempted, oldest first.
    expect(h.tried).toEqual(["old-1438", "new-1440", "new-1441"]);
    expect([...h.store.keys()]).toEqual(["old-1438"]);
    expect(h.store.get("old-1438")).toMatchObject({ lastError: "HTTP 503", tries: 1 });
    expect(r).toEqual({ remaining: 1, lastError: "HTTP 503" });
    expect(h.messages.at(-1)).toMatchObject({
      type: "snap-queue",
      remaining: 1,
      lastError: "HTTP 503",
    });
  });

  it("a network error (offline / timeout) keeps the shot, counts the try, and moves on", async () => {
    const h = harness(
      [
        { clientId: "a", createdAt: 1, tries: 2 },
        { clientId: "b", createdAt: 2 },
      ],
      (s) => (s.clientId === "a" ? new Error("The operation was aborted.") : ok)
    );
    const r = await core(h.io);
    expect(h.store.get("a")).toMatchObject({ tries: 3 });
    expect(h.store.get("a")?.lastError).toMatch(/^no connection \(/);
    expect(h.store.has("b")).toBe(false);
    expect(r.remaining).toBe(1);
  });

  it("only a confirmed upload deletes a shot", async () => {
    const h = harness([{ clientId: "a", createdAt: 1 }], () => new Error("offline"));
    await core(h.io);
    expect(h.store.has("a")).toBe(true);
  });

  it("401/403 stops the pass — every shot would fail the same way — and keeps them all", async () => {
    const h = harness(
      [
        { clientId: "a", createdAt: 1 },
        { clientId: "b", createdAt: 2 },
      ],
      () => ({ ok: false, status: 401 })
    );
    const r = await core(h.io);
    expect(h.tried).toEqual(["a"]);
    expect(h.store.size).toBe(2);
    expect(r.lastError).toBe("signed out (HTTP 401)");
    expect(h.messages.some((m) => m.type === "snap-auth-required")).toBe(true);
  });

  it("a permanent 4xx parks the shot as rejected (not deleted) and the pass continues", async () => {
    const h = harness(
      [
        { clientId: "bad", createdAt: 1 },
        { clientId: "good", createdAt: 2 },
      ],
      (s) => (s.clientId === "bad" ? { ok: false, status: 413 } : ok)
    );
    const r = await core(h.io);
    expect(h.store.get("bad")).toMatchObject({ rejectedStatus: 413 });
    expect(h.store.has("good")).toBe(false);
    expect(r.remaining).toBe(0);
  });

  it("an already-rejected shot is not retried", async () => {
    const h = harness([{ clientId: "r", createdAt: 1, rejectedStatus: 415 }], () => ok);
    await core(h.io);
    expect(h.tried).toEqual([]);
  });
});

describe("retryDelayMs (OPE-1781)", () => {
  it("30 s, doubling, capped at 5 min — and never 'stop'", () => {
    expect(retryDelayMs(0)).toBe(RETRY_BASE_MS);
    expect(retryDelayMs(1)).toBe(60_000);
    expect(retryDelayMs(3)).toBe(240_000);
    expect(retryDelayMs(4)).toBe(RETRY_MAX_MS);
    expect(retryDelayMs(1000)).toBe(RETRY_MAX_MS);
    expect(retryDelayMs(-1)).toBe(RETRY_BASE_MS);
  });
});
