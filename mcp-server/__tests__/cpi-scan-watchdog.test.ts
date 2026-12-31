/**
 * OPE-259 — dead-man's switch for the 06:00 CPI scan.
 *
 * The scan skipped 2026-07-19 with zero alarms. It is the evaluator for every
 * heartbeat/freeze/silence red, so when it dies the dashboard looks calm
 * because nothing is being measured — the worst possible failure shape.
 *
 * These pin the three things that decide whether this watchdog is trustworthy:
 * it fires on a real miss, it does NOT fire on ordinary jitter, and it never
 * throws into the cron that runs it.
 */
import { beforeEach, describe, it, expect, vi } from "vitest";
import {
  CPI_SCAN_STALE_HOURS,
  SAME_RUN_WINDOW_S,
  runScheduledCpiScanWatchdog,
} from "../src/cpi-scan-watchdog.js";
import { logError } from "../src/logger.js";

vi.mock("../src/logger.js", () => ({ logError: vi.fn(async () => {}) }));

const NOW = new Date("2026-07-21T08:00:00Z");

// OPE-1970 — several tests read `vi.mocked(logError).mock.calls`. Vitest 5
// already clears mocks between tests by default (`clearMocks: true`), so this
// is explicit rather than load-bearing today: it keeps these assertions honest
// if that default or this package's vitest config ever changes.
beforeEach(() => {
  vi.clearAllMocks();
});

/** env whose snapshot table reports `lastAtSeconds` (or null / a thrown error). */
function envWith(
  lastAtSeconds: number | null,
  opts: { withEmail?: boolean; throws?: boolean } = {}
) {
  const sent: Array<Record<string, unknown>> = [];
  const env = {
    DB: {
      prepare: () => ({
        first: async () => {
          if (opts.throws) throw new Error("D1 unavailable");
          return { last_at: lastAtSeconds };
        },
      }),
    },
    ALERT_EMAIL_TECHNICAL: opts.withEmail === false ? undefined : "alert@x.com,john@x.com",
    EMAIL_JOBS:
      opts.withEmail === false
        ? undefined
        : {
            send: async (m: Record<string, unknown>) => {
              sent.push(m);
            },
          },
  };
  return { env: env as never, sent };
}

/** seconds-epoch for `hours` before NOW */
const hoursAgo = (hours: number) => Math.floor((NOW.getTime() - hours * 3_600_000) / 1000);

type LogRow = { message: string; at: number; source?: string };

/**
 * Applies an error_logs query's own filters to `logs` — the `source = '…'`
 * literal, the bound `timestamp <op> ?`, and any `message LIKE '<prefix>%'`
 * literals (none = every message) — so a query that widens or narrows a filter
 * changes what the tests see. OPE-1970: SQL it cannot parse THROWS. It used to
 * fall back silently (operator → `<=`, source → matches nothing), so a changed
 * query could pass for the wrong reason.
 */
function answerErrorLogs(sql: string, args: unknown[], logs: LogRow[]) {
  const prefixes = [...sql.matchAll(/LIKE '([^']*)%'/g)].map((m) => m[1]);
  const source = /source = '([^']*)'/.exec(sql)?.[1];
  if (source === undefined) throw new Error(`error_logs fake: no source literal in: ${sql}`);
  const op = /timestamp (>=?|<=?) \?/.exec(sql)?.[1];
  if (op === undefined) throw new Error(`error_logs fake: unparsed timestamp operator in: ${sql}`);
  const since = Number(args[0]);
  const inWindow = (at: number) =>
    op === ">" ? at > since : op === ">=" ? at >= since : op === "<" ? at < since : at <= since;
  const hit = logs
    .filter(
      (l) =>
        (l.source ?? "cpi:stale-red-scan") === source &&
        inWindow(l.at) &&
        (prefixes.length === 0 || prefixes.some((p) => l.message.startsWith(p)))
    )
    .sort((a, b) => b.at - a.at)[0];
  return hit ? { message: hit.message, timestamp: hit.at } : null;
}

describe("runScheduledCpiScanWatchdog", () => {
  it("stays quiet on a normal daily gap (~24h)", async () => {
    // The scan runs at 06:00 and the watchdog at 08:00, so a healthy observed
    // age is ~26h. A 24h threshold would false-fire here every single day.
    const { env, sent } = envWith(hoursAgo(26));
    const out = await runScheduledCpiScanWatchdog(env, NOW);

    expect(out.stale).toBe(false);
    expect(out.alerted).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("does not fire exactly at the threshold — only past it", async () => {
    const { env, sent } = envWith(hoursAgo(CPI_SCAN_STALE_HOURS));
    expect((await runScheduledCpiScanWatchdog(env, NOW)).stale).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("fires on a genuinely skipped day", async () => {
    // The 2026-07-19 shape: one whole run missed, so the newest evidence is
    // ~2 days old by the time the watchdog looks.
    const { env, sent } = envWith(hoursAgo(50));
    const out = await runScheduledCpiScanWatchdog(env, NOW);

    expect(out.stale).toBe(true);
    expect(out.alerted).toBe(true);
    expect(sent).toHaveLength(1);
    expect(String(sent[0].subject)).toContain("CPI scan appears DEAD");
    // Goes to the operator channel, which now dual-delivers to John's Gmail.
    expect(sent[0].to).toBe("alert@x.com,john@x.com");
    // The body must explain WHY a dead scan is worse than a missed job.
    expect(String(sent[0].text)).toContain("EVALUATES every heartbeat probe");
  });

  it("treats a never-written table as idle, not as a dead scan", async () => {
    // queue_drain_snapshots shipped recently (OPE-247). Alarming on an empty
    // table would train the operator to ignore this alert before it matters.
    const { env, sent } = envWith(null);
    const out = await runScheduledCpiScanWatchdog(env, NOW);

    expect(out.stale).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("records staleness even when email is unconfigured", async () => {
    const { env, sent } = envWith(hoursAgo(50), { withEmail: false });
    const out = await runScheduledCpiScanWatchdog(env, NOW);

    expect(out.stale).toBe(true);
    expect(out.alerted).toBe(false); // logged, not emailed
    expect(sent).toHaveLength(0);
  });

  it("never throws into the cron branch", async () => {
    const { env } = envWith(null, { throws: true });
    await expect(runScheduledCpiScanWatchdog(env, NOW)).resolves.toMatchObject({ stale: false });
  });
});

/**
 * OPE-1968 — the second leg: the scan RUNS (fresh snapshots) but has not
 * COMPLETED. Since OPE-1967 a degraded run holds back every digest, so a check
 * that fails every morning would silence the whole scan with no alarm.
 */
describe("runScheduledCpiScanWatchdog — completeness leg (OPE-1968)", () => {
  const REASON = "scan degraded (heartbeat); held back resolve, count and digest";

  /**
   * `logs` are error_logs rows (source cpi:stale-red-scan). The fake applies
   * the query's own filters — the bound `timestamp > ?` and the
   * `message LIKE '<prefix>%'` literals it finds in the SQL — so a query that
   * widens or narrows either filter changes what these tests see.
   */
  function sqlEnv(o: {
    snapshotAt: number | null;
    completeAt: number | null;
    reason?: string | null;
    logs?: LogRow[];
    completeReadThrows?: boolean;
    logsReadThrows?: boolean;
  }) {
    const sent: Array<Record<string, unknown>> = [];
    const queries: string[] = [];
    const logs = o.logs ?? (o.reason ? [{ message: o.reason, at: hoursAgo(1) }] : []);
    const answer = (sql: string, args: unknown[]) => {
      queries.push(sql);
      if (sql.includes("queue_drain_snapshots")) return { last_at: o.snapshotAt };
      if (sql.includes("weekly_inventory_state")) {
        if (o.completeReadThrows) throw new Error("D1 unavailable");
        return { complete_at: o.completeAt };
      }
      if (sql.includes("error_logs")) {
        if (o.logsReadThrows) throw new Error("D1 unavailable");
        return answerErrorLogs(sql, args, logs);
      }
      throw new Error(`unexpected query: ${sql}`);
    };
    const env = {
      DB: {
        prepare: (sql: string) => ({
          first: async () => answer(sql, []),
          bind: (...args: unknown[]) => ({ first: async () => answer(sql, args) }),
        }),
      },
      ALERT_EMAIL_TECHNICAL: "alert@x.com",
      EMAIL_JOBS: {
        send: async (m: Record<string, unknown>) => {
          sent.push(m);
        },
      },
    };
    return { env: env as never, sent, queries };
  }

  it("the error_logs fake refuses SQL it cannot parse instead of guessing", () => {
    // OPE-1970 — it used to fall back to `<=` for an unknown operator and to
    // "matches nothing" for an unknown source, so a changed query could pass.
    const logs = [{ message: REASON, at: hoursAgo(1) }];
    expect(() =>
      answerErrorLogs("SELECT message FROM error_logs WHERE timestamp > ?", [0], logs)
    ).toThrow(/source/);
    expect(() =>
      answerErrorLogs(
        "SELECT message FROM error_logs WHERE source = 'cpi:stale-red-scan' AND timestamp BETWEEN ? AND ?",
        [0, 1],
        logs
      )
    ).toThrow(/operator/);
    // ...and still answers the shapes the watchdog does send (positive landmark).
    expect(
      answerErrorLogs(
        "SELECT message FROM error_logs WHERE source = 'cpi:stale-red-scan' AND timestamp > ?",
        [hoursAgo(2)],
        logs
      )
    ).toMatchObject({ message: REASON });
  });

  it("stays quiet after ONE degraded morning (~24h since the last complete run)", async () => {
    const { env, sent } = sqlEnv({ snapshotAt: hoursAgo(0.5), completeAt: hoursAgo(24.4) });
    const out = await runScheduledCpiScanWatchdog(env, NOW);
    expect(out.degraded).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("alarms after two degraded mornings, naming what failed", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(0.5),
      completeAt: hoursAgo(48.4),
      reason: REASON,
    });
    const out = await runScheduledCpiScanWatchdog(env, NOW);

    expect(out.stale).toBe(false); // the scan is alive...
    expect(out.degraded).toBe(true); // ...but not completing
    expect(out.degradedAlerted).toBe(true);
    expect(sent).toHaveLength(1);
    expect(String(sent[0].subject)).toContain("CPI scan DEGRADED");
    expect(String(sent[0].text)).toContain(REASON);
    expect(String(sent[0].text)).toContain("held back");
  });

  it("still alarms when no failure row explains it", async () => {
    const { env, sent } = sqlEnv({ snapshotAt: hoursAgo(0.5), completeAt: hoursAgo(72) });
    const out = await runScheduledCpiScanWatchdog(env, NOW);
    expect(out.degradedAlerted).toBe(true);
    expect(String(sent[0].text)).toContain("no failure row logged since the last complete run");
  });

  // OPE-1969 — the reason must describe THIS outage, not an older one.
  it("names today's failure even when it is not a 'scan degraded' row", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(0.5),
      completeAt: hoursAgo(48.4),
      logs: [
        { message: REASON, at: hoursAgo(49) }, // before the last complete run
        { message: "steady-state write failed; digest unaffected", at: hoursAgo(24.4) },
        { message: "stale-red scan failed", at: hoursAgo(0.4) },
        // newer, but not a reason the run is incomplete
        { message: "queue-drain snapshot write failed; reds unaffected", at: hoursAgo(0.3) },
        // newer and matching, but another source's row
        { message: "stale-red scan failed", at: hoursAgo(0.2), source: "mcp:other" },
      ],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].text)).toContain("Newest reason: stale-red scan failed");
  });

  it("does not quote a reason from before the last complete run", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(0.5),
      completeAt: hoursAgo(48.4),
      logs: [{ message: REASON, at: hoursAgo(60) }],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].text)).not.toContain(REASON);
    expect(String(sent[0].text)).toContain("no failure row logged since the last complete run");
  });

  it("a row logged in the same second as the last complete write is not quoted", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(0.5),
      completeAt: hoursAgo(48.4),
      logs: [{ message: REASON, at: hoursAgo(48.4) }],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].text)).not.toContain(REASON);
  });

  it("names the completing write when it is what failed", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(0.5),
      completeAt: hoursAgo(48.4),
      logs: [{ message: "steady-state write failed; digest unaffected", at: hoursAgo(0.4) }],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].text)).toContain("Newest reason: steady-state write failed");
  });

  it("is idle when the count has never been written", async () => {
    const { env, sent } = sqlEnv({ snapshotAt: hoursAgo(0.5), completeAt: null });
    const out = await runScheduledCpiScanWatchdog(env, NOW);
    expect(out.degraded).toBeUndefined();
    expect(out.lastCompleteAt).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it("does not double-alarm a DEAD scan: only the dead alert goes out", async () => {
    const { env, sent, queries } = sqlEnv({ snapshotAt: hoursAgo(50), completeAt: hoursAgo(50) });
    const out = await runScheduledCpiScanWatchdog(env, NOW);
    expect(out.stale).toBe(true);
    expect(sent).toHaveLength(1);
    expect(String(sent[0].subject)).toContain("appears DEAD");
    // The completeness leg's reason query (`SELECT message FROM`, where the
    // liveness reads select `message, timestamp`) never runs on a stale scan...
    expect(queries.some((q) => q.startsWith("SELECT message FROM error_logs"))).toBe(false);
    // ...while the liveness read did run (positive landmark).
    expect(queries.some((q) => q.startsWith("SELECT message, timestamp FROM error_logs"))).toBe(
      true
    );
  });

  // OPE-1970 — a gatherQueueFlows throw every morning: no snapshot AND no
  // complete run, so both clocks are stale, but the cron is firing.
  const QUEUE_DEGRADED = "scan degraded (queue-drain); held back resolve, count and digest";

  it("both clocks stale but the scan logged this morning: 'running but FAILING', not DEAD", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(50),
      logs: [
        {
          message: "queue-drain load failed; degrading to KPI + fault + integration reds",
          at: hoursAgo(0.42),
        },
        { message: QUEUE_DEGRADED, at: hoursAgo(0.41) },
      ],
    });
    const out = await runScheduledCpiScanWatchdog(env, NOW);
    expect(out.stale).toBe(true);
    expect(out.alerted).toBe(true);
    expect(sent).toHaveLength(1);
    expect(String(sent[0].subject)).not.toContain("DEAD");
    expect(String(sent[0].subject)).toContain("running but FAILING");
    expect(String(sent[0].text)).toContain(`Newest row it logged: ${QUEUE_DEGRADED}`);
    expect(String(sent[0].text)).toContain(new Date(hoursAgo(0.41) * 1000).toISOString());
  });

  // OPE-1974 — quote the row that explains the run, not whatever came last.
  it("quotes the run's summary row over a later side failure from the same run", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(50),
      logs: [
        { message: QUEUE_DEGRADED, at: hoursAgo(0.42) },
        {
          message:
            "stale-red signal persistence failed — resolution state did NOT advance (digest delivery unaffected)",
          at: hoursAgo(0.41),
        },
      ],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].text)).toContain(`Newest row it logged: ${QUEUE_DEGRADED}`);
  });

  it("quotes today's failed completing write over an older hand-run's degraded row", async () => {
    // #2063 review: a hand-run logged `scan degraded` earlier in the window;
    // today's cron run passed its checks but both writes failed.
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(50),
      logs: [
        { message: QUEUE_DEGRADED, at: hoursAgo(6) },
        { message: "queue-drain snapshot write failed; reds unaffected", at: hoursAgo(0.42) },
        { message: "steady-state write failed; digest unaffected", at: hoursAgo(0.41) },
      ],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].text)).toContain(
      "Newest row it logged: steady-state write failed; digest unaffected"
    );
  });

  // OPE-1976 — today's run was killed after a side row, before its own summary.
  it("does not quote an earlier run's summary when today's run logged only a side row", async () => {
    const side = "queue-drain load failed; degrading to KPI + fault + integration reds";
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(50),
      logs: [
        {
          message: "scan degraded (heartbeat); held back resolve, count and digest",
          at: hoursAgo(6),
        },
        { message: side, at: hoursAgo(0.4) },
      ],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].subject)).toContain("running but FAILING");
    expect(String(sent[0].text)).toContain(`Newest row it logged: ${side}`);
    expect(String(sent[0].text)).not.toContain("scan degraded (heartbeat)");
  });

  it("a summary row just inside the same-run window is still preferred", async () => {
    const side = "stale-red signal persistence failed — resolution state did NOT advance";
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(50),
      logs: [
        { message: QUEUE_DEGRADED, at: hoursAgo(0.5) },
        { message: side, at: hoursAgo(0.5) + SAME_RUN_WINDOW_S },
      ],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].text)).toContain(`Newest row it logged: ${QUEUE_DEGRADED}`);
  });

  it("with no summary row, still quotes the newest row (it proves the scan ran)", async () => {
    const side = "queue-drain load failed; degrading to KPI + fault + integration reds";
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(50),
      logs: [{ message: side, at: hoursAgo(0.4) }],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].subject)).toContain("running but FAILING");
    expect(String(sent[0].text)).toContain(`Newest row it logged: ${side}`);
  });

  it("does not claim the cron is firing: a hand-run looks the same", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(50),
      logs: [{ message: QUEUE_DEGRADED, at: hoursAgo(0.4) }],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    for (const body of [String(sent[0].text), String(sent[0].html)]) {
      expect(body).not.toMatch(/cron is firing/i);
      expect(body).toContain("by hand");
    }
  });

  it("a row the LAST real run wrote just after its snapshot does not make a dead scan look alive", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(74),
      logs: [{ message: QUEUE_DEGRADED, at: hoursAgo(49.99) }],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].subject)).toContain("appears DEAD");
  });

  it("yesterday's failing run does not make a cron that has since died look alive", async () => {
    // Day N 07:35: the scan logs and fails. Then the cron stops. At 08:00 on
    // day N+1 that row is ~24.4h old: inside the 30h staleness threshold, but
    // not today's run.
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(48.4),
      completeAt: hoursAgo(72.4),
      logs: [{ message: QUEUE_DEGRADED, at: hoursAgo(24.4) }],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].subject)).toContain("appears DEAD");
  });

  it("another source's recent row is not evidence the scan ran", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(50),
      logs: [{ message: "anything", at: hoursAgo(0.4), source: "mcp:schedule:cpi-scan-watchdog" }],
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].subject)).toContain("appears DEAD");
  });

  it("if the liveness read fails, the DEAD alarm still goes out", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(50),
      logs: [{ message: QUEUE_DEGRADED, at: hoursAgo(0.4) }],
      logsReadThrows: true,
    });
    const out = await runScheduledCpiScanWatchdog(env, NOW);
    expect(out.alerted).toBe(true);
    expect(String(sent[0].subject)).toContain("appears DEAD");
  });

  it("running-but-failing with email unconfigured: logged as not configured, not emailed", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(50),
      logs: [{ message: QUEUE_DEGRADED, at: hoursAgo(0.4) }],
    });
    (env as { ALERT_EMAIL_TECHNICAL?: string }).ALERT_EMAIL_TECHNICAL = undefined;
    const out = await runScheduledCpiScanWatchdog(env, NOW);
    expect(out.alerted).toBe(false);
    expect(sent).toHaveLength(0);
    const messages = vi.mocked(logError).mock.calls.map(([, e]) => String(e.message));
    expect(messages.some((m) => /failing but ALERT_EMAIL_TECHNICAL/.test(m))).toBe(true);
    expect(messages.some((m) => /^CPI scan running but failing/.test(m))).toBe(true);
    // Exactly this run's two rows: earlier tests' calls must not leak in.
    expect(messages).toHaveLength(2);
  });

  // OPE-1969 — since OPE-1968 a failed snapshot write no longer stops a run
  // completing, so stale snapshots alone are not a dead scan.
  it("stale snapshots but a recent complete run: says the WRITE is failing, not DEAD", async () => {
    const { env, sent } = sqlEnv({ snapshotAt: hoursAgo(50), completeAt: hoursAgo(0.4) });
    const out = await runScheduledCpiScanWatchdog(env, NOW);
    expect(out.stale).toBe(true);
    expect(out.alerted).toBe(true);
    expect(sent).toHaveLength(1);
    expect(String(sent[0].subject)).not.toContain("DEAD");
    expect(String(sent[0].subject)).toContain("queue snapshots not written");
    expect(String(sent[0].text)).toContain("queue-drain snapshot write failed");
  });

  it("a complete run exactly at the threshold still counts as completing", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(CPI_SCAN_STALE_HOURS),
    });
    await runScheduledCpiScanWatchdog(env, NOW);
    expect(String(sent[0].subject)).toContain("queue snapshots not written");
  });

  it("snapshot-only alarm with email unconfigured: logged as not configured, not emailed", async () => {
    const { env, sent } = sqlEnv({ snapshotAt: hoursAgo(50), completeAt: hoursAgo(0.4) });
    (env as { ALERT_EMAIL_TECHNICAL?: string }).ALERT_EMAIL_TECHNICAL = undefined;
    const out = await runScheduledCpiScanWatchdog(env, NOW);
    expect(out.alerted).toBe(false);
    expect(sent).toHaveLength(0);
    expect(
      vi
        .mocked(logError)
        .mock.calls.some(([, e]) =>
          /snapshots stale but ALERT_EMAIL_TECHNICAL/.test(String(e.message))
        )
    ).toBe(true);
  });

  it("if the completeness read fails, the DEAD alarm still goes out", async () => {
    const { env, sent } = sqlEnv({
      snapshotAt: hoursAgo(50),
      completeAt: hoursAgo(0.4),
      completeReadThrows: true,
    });
    const out = await runScheduledCpiScanWatchdog(env, NOW);
    expect(out.alerted).toBe(true);
    expect(String(sent[0].subject)).toContain("appears DEAD");
  });
});
