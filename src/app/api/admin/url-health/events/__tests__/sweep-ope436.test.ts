/**
 * OPE-436 — the event outbound-link sweep, end to end on sqlite.
 *
 * Amendment H: the estate holds known-bad AND known-good links, so a sweep that
 * flags everything, or nothing, fails. Every case asserts `examined`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "@/lib/db/schema";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let raw: InstanceType<typeof Database>;
vi.mock("@/lib/api-auth", () => ({ isAuthorized: async () => true }));
vi.mock("@/lib/cloudflare", () => ({ getCloudflareDb: () => db }));
vi.mock("@/lib/logger", () => ({ logError: async () => {} }));

/** url → status, or null for "never connected". Unlisted URL = test bug. */
let PAGES: Record<string, number | null>;
const fetched: string[] = [];

const NOW = Math.floor(Date.now() / 1000);

beforeEach(() => {
  fetched.length = 0;
  raw = new Database(":memory:");
  raw.exec(`
    CREATE TABLE events (id TEXT PRIMARY KEY, status TEXT, merged_into TEXT, start_date INTEGER, end_date INTEGER,
      ticket_url TEXT, application_url TEXT, source_url TEXT);
    CREATE TABLE url_health_checks (id TEXT PRIMARY KEY, url TEXT NOT NULL, source_field TEXT NOT NULL,
      verdict TEXT NOT NULL, http_status INTEGER, signals TEXT, detail TEXT, body_bytes INTEGER,
      checked_at INTEGER NOT NULL);
    CREATE TABLE health_issues (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, source TEXT NOT NULL,
      issue_type TEXT NOT NULL, severity TEXT NOT NULL, url TEXT, message TEXT,
      first_detected_at INTEGER NOT NULL, last_detected_at INTEGER NOT NULL, resolved_at INTEGER,
      resolution_reason TEXT, last_reverified_at INTEGER);
  `);
  db = drizzle(raw, { schema });
  const ins = raw.prepare(
    `INSERT INTO events (id, status, merged_into, end_date, ticket_url, application_url, source_url) VALUES (?,?,?,?,?,?,?)`
  );
  // Live: the typo'd specimen + a healthy one, sharing a healthy source_url.
  ins.run(
    "mv",
    "APPROVED",
    null,
    NOW + 86400 * 30,
    "http://www.marthasvinveyardagriculturalsociety.org/",
    "https://brooklynfair.org/apply",
    "https://good.example/fair"
  );
  ins.run("ok", "APPROVED", null, NOW + 86400 * 30, "https://good.example/fair", null, null);
  // NOT live — must never be fetched.
  ins.run("past", "APPROVED", null, NOW - 86400 * 10, "https://past.example/", null, null);
  ins.run("tomb", "REJECTED", "ok", NOW + 86400, "https://tomb.example/", null, null);
  ins.run("merged", "APPROVED", "ok", NOW + 86400, "https://merged.example/", null, null);

  PAGES = {
    "http://www.marthasvinveyardagriculturalsociety.org/": 530,
    "https://brooklynfair.org/apply": 526,
    "http://brooklynfair.org/apply": 302,
    "https://good.example/fair": 200,
  };
  vi.stubGlobal("fetch", async (input: string | Request) => {
    const u = typeof input === "string" ? input : input.url;
    fetched.push(u);
    if (!(u in PAGES)) throw new Error(`unexpected fetch ${u}`);
    const s = PAGES[u];
    if (s === null) throw new TypeError("connect failed");
    return new Response("<html><body>page</body></html>", {
      status: s,
      headers: s >= 300 && s < 400 ? { location: "http://brooklynfair.org/apply/" } : {},
    });
  });
  PAGES["http://brooklynfair.org/apply/"] = 200;
});

const { POST } = await import("../sweep/route");
const run = async () =>
  (await (await POST(new Request("http://localhost/x", { method: "POST" }))).json()) as Record<
    string,
    number
  >;
const openIssues = () =>
  raw
    .prepare(`SELECT issue_type, severity, url FROM health_issues WHERE resolved_at IS NULL`)
    .all() as { issue_type: string; severity: string; url: string }[];

/** Age every check by a day, as if the next daily run were starting. */
const nextDay = () =>
  raw.prepare(`UPDATE url_health_checks SET checked_at = checked_at - 86400`).run();

describe("OPE-436 — event link sweep", () => {
  it("covers ticket/application/source on LIVE events only, one probe per URL", async () => {
    const r = await run();
    // mv: ticket + application + source; ok: ticket (same URL as mv's source, own field).
    expect(r.examined).toBe(4);
    expect(r.never_checked_before).toBe(4);
    expect(fetched.some((u) => /past|tomb|merged/.test(u))).toBe(false);
    // good.example is in two fields but fetched once.
    expect(fetched.filter((u) => u === "https://good.example/fair")).toHaveLength(1);
    expect(r).toMatchObject({ dns_failure: 1, tls_error_http_ok: 1, ok: 2 });
    const fields = raw
      .prepare(`SELECT DISTINCT source_field f FROM url_health_checks ORDER BY f`)
      .all()
      .map((x) => (x as { f: string }).f);
    expect(fields).toEqual([
      "events.application_url",
      "events.source_url@link-liveness",
      "events.ticket_url",
    ]);
  });

  it("ACCEPTANCE: the typo'd ticket_url raises an ERROR on the SECOND daily pass, not the first", async () => {
    const first = await run();
    expect(first.raised).toBe(0);
    expect(openIssues()).toEqual([]);

    nextDay();
    const second = await run();
    expect(second.examined).toBe(4);
    expect(openIssues()).toContainEqual({
      issue_type: "URL_HEALTH_DNS_FAILURE",
      severity: "ERROR",
      url: "http://www.marthasvinveyardagriculturalsociety.org/",
    });
    // The healthy link stays green — no row for it.
    expect(openIssues().some((i) => i.url === "https://good.example/fair")).toBe(false);
  });

  it("OPE-424: the self-signed site is INFO (works over http), never an outage", async () => {
    await run();
    nextDay();
    await run();
    const tls = openIssues().filter((i) => i.url === "https://brooklynfair.org/apply");
    expect(tls).toEqual([
      {
        issue_type: "URL_HEALTH_TLS_ERROR_HTTP_OK",
        severity: "INFO",
        url: "https://brooklynfair.org/apply",
      },
    ]);
  });

  it("a fixed link closes its row (verified_fixed)", async () => {
    await run();
    nextDay();
    await run();
    expect(openIssues().some((i) => i.issue_type === "URL_HEALTH_DNS_FAILURE")).toBe(true);
    PAGES["http://www.marthasvinveyardagriculturalsociety.org/"] = 200;
    nextDay();
    await run();
    expect(openIssues().some((i) => i.issue_type === "URL_HEALTH_DNS_FAILURE")).toBe(false);
  });

  it("a single timeout neither opens a row nor closes a standing one", async () => {
    await run();
    nextDay();
    await run(); // DNS row now open
    PAGES["http://www.marthasvinveyardagriculturalsociety.org/"] = null;
    nextDay();
    const r = await run();
    expect(r.timeout).toBe(1);
    expect(openIssues().some((i) => i.issue_type === "URL_HEALTH_DNS_FAILURE")).toBe(true);
    expect(openIssues().some((i) => i.issue_type === "URL_HEALTH_TIMEOUT")).toBe(false);
  });

  it("does not re-check inside 20h — a second call the same day examines nothing", async () => {
    expect((await run()).examined).toBe(4);
    const again = await run();
    expect(again.examined).toBe(0);
    expect(openIssues()).toEqual([]);
  });
});
