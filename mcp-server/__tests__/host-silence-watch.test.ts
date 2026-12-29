import { describe, it, expect, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  decideHostState,
  parseStampNote,
  transitionToMail,
  runHostSilenceWatch,
  recordHostHeartbeat,
  HOST_SILENCE_THRESHOLD_MS,
  HOST_WATCH_CODE,
  HOST_WATCHED_LANES,
  hostCode,
  hostRefusedCode,
} from "../src/host-silence-watch.js";
import { createTestDb } from "./setup-db.js";
import { agentHeartbeats } from "../src/schema.js";

const harness = vi.hoisted(() => ({ db: null as any }));
vi.mock("../src/db.js", () => ({ getDb: () => harness.db }));

const at = (iso: string) => new Date(iso);
const minsAfter = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
const hrs = (h: number) => h * 60;

describe("decideHostState (OPE-1637)", () => {
  const now = at("2026-11-11T23:00:00Z");
  it("is dormant with no host stamp, so deploy day never pages", () => {
    expect(decideHostState(null, now).state).toBe("dormant");
  });
  it("is ok just under 75 min and silent just over", () => {
    const under = new Date(now.getTime() - HOST_SILENCE_THRESHOLD_MS + 60_000);
    const over = new Date(now.getTime() - HOST_SILENCE_THRESHOLD_MS - 60_000);
    expect(decideHostState(under, now).state).toBe("ok");
    expect(decideHostState(over, now)).toEqual({ state: "silent", staleMinutes: 76 });
  });
});

describe("transitionToMail / parseStampNote", () => {
  it("mails exactly on entering silent and on leaving it", () => {
    expect(transitionToMail("ok", "silent")).toBe("silent");
    expect(transitionToMail(undefined, "silent")).toBe("silent");
    expect(transitionToMail("dormant", "silent")).toBe("silent");
    expect(transitionToMail("silent", "silent")).toBeNull();
    expect(transitionToMail("silent", "ok")).toBe("cleared");
    expect(transitionToMail("ok", "ok")).toBeNull();
    expect(transitionToMail("dormant", "ok")).toBeNull();
    expect(transitionToMail(undefined, "ok")).toBeNull();
  });
  it("parses only well-formed note parts, including @minute stamps", () => {
    const m = parseStampNote(
      "host=silent;junk;x=Bogus!;refused:developer-organize=stuck@29421000;norun:developer-w1fca=stale"
    );
    expect([...m.entries()]).toEqual([
      ["host", "silent"],
      ["refused:developer-organize", "stuck@29421000"],
      ["norun:developer-w1fca", "stale"], // a lane name with a digit must round-trip
    ]);
    expect(parseStampNote(null).size).toBe(0);
  });
});

describe("runHostSilenceWatch end to end (OPE-1637 + OPE-1889)", () => {
  let db: any;
  let sent: any[];
  let env: any;
  const t0 = at("2026-12-20T05:30:00Z");

  beforeEach(() => {
    ({ db: harness.db } = createTestDb());
    db = harness.db;
    sent = [];
    env = {
      DB: {} as any,
      EMAIL_JOBS: { send: async (m: any) => void sent.push(m) },
      ALERT_EMAIL_TECHNICAL: "alert@example.com",
    };
  });

  const stampNote = async () =>
    (
      await db.select().from(agentHeartbeats).where(eq(agentHeartbeats.agentCode, HOST_WATCH_CODE))
    )[0]?.note as string;
  const post = (lane: any, kind: any, m: number, note: string | null = null) =>
    recordHostHeartbeat({} as any, lane, note, minsAfter(t0, m), kind);
  const watch = (m: number) => runHostSilenceWatch(env, { now: minsAfter(t0, m) });
  /** Every lane fires and runs at minute m (a healthy hour). */
  const allHealthy = async (m: number) => {
    for (const l of HOST_WATCHED_LANES) await post(l, "run", m);
  };

  it("accepts all five lanes", () => {
    expect([...HOST_WATCHED_LANES]).toEqual([
      "developer-claude-code",
      "developer-cardworks",
      "developer-w1fca",
      "developer-organize",
      "developer-aprs",
    ]);
  });

  it("(a) replays a machine outage: one mail going silent, none while down, one when back", async () => {
    await allHealthy(0);
    let r = await watch(30);
    expect(r.host.state).toBe("ok");
    expect(sent).toHaveLength(0);

    r = await watch(90);
    expect(r.host.state).toBe("silent");
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain("Battleship silent 90 min");
    expect(sent[0].to).toBe("alert@example.com");

    await watch(150);
    await watch(210);
    expect(sent).toHaveLength(1);
    expect(await stampNote()).toContain("host=silent");

    await allHealthy(240);
    r = await watch(250);
    expect(r.host.state).toBe("ok");
    expect(sent).toHaveLength(2);
    expect(sent[1].subject).toContain("Battleship is back");
  });

  it("(a) one lane still firing keeps the machine alarm quiet", async () => {
    await allHealthy(0);
    await post("developer-aprs", "fire", 80);
    const r = await watch(90);
    expect(r.host.state).toBe("ok");
    expect(sent.filter((m) => /Battleship/.test(m.subject))).toHaveLength(0);
  });

  it("stays dormant (and says so in its stamp) until the first host stamp exists", async () => {
    const r = await watch(0);
    expect(r.host.state).toBe("dormant");
    expect(r.lanes.every((l) => l.noRun === "dormant")).toBe(true);
    expect(sent).toHaveLength(0);
    expect(await stampNote()).toContain("host=dormant");
  });

  it("(b) a refusal over 2h with no run since mails once, repeats every 4h, and clears once on the next run", async () => {
    await allHealthy(0);
    // Organize starts being refused at +30 and keeps being refused; cron keeps firing.
    for (let m = 30; m <= hrs(9); m += 30) {
      await post("developer-organize", "refused", m, "uncommitted changes: src/a.ts");
      for (const l of HOST_WATCHED_LANES) if (l !== "developer-organize") await post(l, "run", m);
    }
    const [row] = await db
      .select()
      .from(agentHeartbeats)
      .where(eq(agentHeartbeats.agentCode, hostRefusedCode("developer-organize")));
    expect(row.lastSeenAt.toISOString()).toBe(minsAfter(t0, 30).toISOString()); // FIRST refusal kept

    await watch(hrs(2)); // refused 1.5h: not yet
    expect(sent).toHaveLength(0);
    await watch(hrs(3)); // 2.5h: ONE mail with the reason
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain("developer-organize refused for 2.5 h");
    expect(sent[0].text).toContain("uncommitted changes: src/a.ts");
    expect(sent[0].text).toContain("a reminder every 4 hours"); // organize never settles at :00
    await watch(hrs(4));
    await watch(hrs(6));
    expect(sent).toHaveLength(1); // no repeat inside 4h
    await watch(hrs(7)); // 4h after the first mail: reminder
    expect(sent).toHaveLength(2);
    expect(sent[1].subject).toContain("still refused");
    // (c) would also fire for organize around now; (b) already covers it.
    expect(sent.some((m) => /no completed queue run/.test(m.subject))).toBe(false);

    await post("developer-organize", "run", hrs(9) + 10);
    await watch(hrs(10));
    expect(sent).toHaveLength(3);
    expect(sent[2].subject).toBe("✅ developer-organize is no longer being refused");
    for (const l of HOST_WATCHED_LANES) await post(l, "run", hrs(10) + 30); // cron still alive
    await watch(hrs(11));
    expect(sent).toHaveLength(3); // exactly one "cleared"
  });

  it("(b) review fix: ONE refusal followed by fires that pass the sync and skip never reads as stuck", async () => {
    // Real cron order per invocation: a `fire` post, then `refused` only if sync_worktree refused.
    await allHealthy(0);
    await post("developer-organize", "fire", 30, "cron fire");
    await post("developer-organize", "refused", 30, "uncommitted changes: src/a.ts");
    // Every later fire passes the sync and the pre-check skips (rc=4): no run is posted.
    for (let m = 60; m <= hrs(6); m += 30) {
      await post("developer-organize", "fire", m, "cron fire");
      for (const l of HOST_WATCHED_LANES) if (l !== "developer-organize") await post(l, "run", m);
    }
    for (let h = 1; h <= 6; h++) await watch(hrs(h) + 1);
    expect(sent.filter((m) => /refused/.test(m.subject))).toHaveLength(0);
    // The streak ended at the first non-refused invocation: the row is gone.
    const rows = await db
      .select()
      .from(agentHeartbeats)
      .where(eq(agentHeartbeats.agentCode, hostRefusedCode("developer-organize")));
    expect(rows).toHaveLength(0);
  });

  it("(b) review fix: a refusal streak in real cron order (fire, then refused) still alarms after 2h", async () => {
    await allHealthy(0);
    for (let m = 30; m <= hrs(3); m += 30) {
      await post("developer-organize", "fire", m, "cron fire");
      await post("developer-organize", "refused", m, "uncommitted changes: <src/a&b.ts>");
      for (const l of HOST_WATCHED_LANES) if (l !== "developer-organize") await post(l, "run", m);
    }
    await watch(hrs(3) + 1);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain("developer-organize refused for 2.5 h");
    // The reason is HTML-escaped in the html part.
    expect(sent[0].html).toContain("&lt;src/a&amp;b.ts&gt;");
    expect(sent[0].html).not.toContain("<src/a&b.ts>");
  });

  it("(b) review fix: a fire that passed the sync after a long streak is not mailed as stuck, even before the next fire ends the streak", async () => {
    await allHealthy(0);
    for (let m = 30; m <= hrs(3); m += 30) {
      await post("developer-organize", "fire", m, "cron fire");
      await post("developer-organize", "refused", m, "uncommitted changes: src/a.ts");
      for (const l of HOST_WATCHED_LANES) if (l !== "developer-organize") await post(l, "run", m);
    }
    // Fixed just before the 3h30 fire: that fire passes the sync and skips (no run, no refusal).
    await post("developer-organize", "fire", hrs(3) + 30, "cron fire");
    for (const l of HOST_WATCHED_LANES)
      if (l !== "developer-organize") await post(l, "run", hrs(3) + 30);
    // The refusal row still exists (only the NEXT fire ends the streak), but the latest post wasn't a refusal.
    await watch(hrs(3) + 40);
    expect(sent).toHaveLength(0);
  });

  it("(c) review fix: a 12h machine outage mails only the Battleship pair, not five no-run alarms", async () => {
    await allHealthy(0);
    for (let h = 1; h <= 12; h++) await watch(hrs(h));
    expect(sent.map((m) => m.subject).filter((s) => /no completed queue run/.test(s))).toHaveLength(
      0
    );
    expect(sent).toHaveLength(1); // Battleship silent
    // Back at 12h: every lane fires; their forced runs take a while to finish.
    for (const l of HOST_WATCHED_LANES) await post(l, "fire", hrs(12) + 55);
    await watch(hrs(13));
    expect(sent).toHaveLength(2);
    expect(sent[1].subject).toContain("Battleship is back");
    for (const l of HOST_WATCHED_LANES) await post(l, "run", hrs(13) + 30);
    for (let h = 14; h <= 18; h++) {
      for (const l of HOST_WATCHED_LANES) await post(l, "fire", hrs(h) - 30, "cron fire");
      await watch(hrs(h));
    }
    expect(sent).toHaveLength(2); // no no-run mails, no "completed a run again" mails
  });

  it("(c) a lane with no completed run for 10h mails once, and once more when a run lands", async () => {
    await allHealthy(0);
    for (let m = 30; m <= hrs(11); m += 30) {
      for (const l of HOST_WATCHED_LANES)
        await post(l, l === "developer-w1fca" ? "fire" : "run", m);
    }
    await watch(hrs(10));
    expect(sent).toHaveLength(0);
    await watch(hrs(10) + 30);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain("developer-w1fca: no completed queue run for 10 h");
    await watch(hrs(11));
    expect(sent).toHaveLength(1);
    await post("developer-w1fca", "run", hrs(11) + 5);
    await watch(hrs(12));
    expect(sent).toHaveLength(2);
    expect(sent[1].subject).toContain("developer-w1fca completed a queue run again");
  });

  it("(c) a lane that fires but has NEVER posted a run goes stale 10h after the watch first sees it", async () => {
    // Everyone else healthy; aprs only ever fires.
    for (let m = 0; m <= hrs(12); m += 30) {
      for (const l of HOST_WATCHED_LANES) await post(l, l === "developer-aprs" ? "fire" : "run", m);
      if (m % 60 === 0) await watch(m + 1);
    }
    const aprs = sent.filter((m) => m.subject.includes("developer-aprs"));
    expect(aprs).toHaveLength(1);
    expect(aprs[0].subject).toContain("no completed queue run");
  });

  const others = (...out: string[]) => HOST_WATCHED_LANES.filter((l) => !out.includes(l));
  const noRunMails = () => sent.filter((m) => /completed (a )?queue run/.test(m.subject));

  it("(c) a shared cause that stops all five lanes at different hours sends one mail, one update, one clear", async () => {
    // Last runs are spread over 5h, then every run fails (rc=1) while cron keeps firing.
    for (const [i, l] of HOST_WATCHED_LANES.entries()) await post(l, "run", hrs(i));
    for (let h = 5; h <= 20; h++) {
      for (const l of HOST_WATCHED_LANES) await post(l, "fire", hrs(h) - 5, "cron fire");
      await watch(hrs(h) + 1);
    }
    expect(noRunMails()).toHaveLength(2);
    expect(sent[0].subject).toContain("developer-claude-code: no completed queue run for 10 h");
    // 4h later: the four lanes that joined since, in one mail that names all five.
    expect(sent[1].subject).toContain("Now 5 lanes with no completed queue run");
    for (const l of HOST_WATCHED_LANES) expect(sent[1].text).toContain(l);
    expect(sent[1].text).toContain("usage limit");

    // The limit resets. Four lanes finish a run: still one stopped, so no "cleared" yet.
    for (const l of others("developer-aprs")) await post(l, "run", hrs(20) + 30);
    await watch(hrs(21));
    expect(sent).toHaveLength(2);
    await post("developer-aprs", "run", hrs(21) + 30);
    await watch(hrs(22));
    expect(sent).toHaveLength(3);
    expect(sent[2].subject).toBe("✅ All 5 stopped lanes have completed a queue run again");
    // Closed: the next stop is a new alert, not an update.
    expect(await stampNote()).not.toMatch(/norun/);
  });

  it("(c) an outage while a lane is already stopped never reads as that lane recovering", async () => {
    await allHealthy(0);
    const stopped = "developer-w1fca";
    const tick = async (h: number) => {
      for (const l of others(stopped)) await post(l, "run", hrs(h) - 5);
      await post(stopped, "fire", hrs(h) - 5, "cron fire");
      await watch(hrs(h));
    };
    for (let h = 1; h <= 11; h++) await tick(h);
    expect(sent).toHaveLength(1); // w1fca stopped
    for (let h = 12; h <= 15; h++) await watch(hrs(h)); // Battleship down
    for (let h = 16; h <= 18; h++) await tick(h); // back; w1fca still fires without finishing
    expect(sent.map((m) => m.subject).slice(1)).toEqual([
      expect.stringContaining("Battleship silent"),
      expect.stringContaining("Battleship is back"),
    ]);
    await post(stopped, "run", hrs(18) + 10);
    await watch(hrs(19));
    expect(sent).toHaveLength(4);
    expect(sent[3].subject).toBe("✅ developer-w1fca completed a queue run again");
  });

  it("(b)+(c) a refusal streak over 10h that ends in a run sends one cleared mail, not two", async () => {
    await allHealthy(0);
    const lane = "developer-organize";
    for (let h = 1; h <= 13; h++) {
      for (const l of others(lane)) await post(l, "run", hrs(h) - 5);
      await post(lane, "fire", hrs(h) - 5, "cron fire");
      await post(lane, "refused", hrs(h) - 5, "uncommitted changes: a.ts");
      await watch(hrs(h));
    }
    const before = sent.length;
    expect(sent.every((m) => /refused/.test(m.subject))).toBe(true);
    // Unblocked: the run starts, one more fire finds the lock held, then the run ends.
    await post(lane, "fire", hrs(13) + 25, "cron fire");
    await post(lane, "fire", hrs(13) + 55, "cron fire");
    for (const l of others(lane)) await post(l, "run", hrs(14) - 5);
    await watch(hrs(14));
    await post(lane, "run", hrs(14) + 10);
    for (const l of others(lane)) await post(l, "run", hrs(15) - 5);
    await watch(hrs(15));
    expect(sent.slice(before).map((m) => m.subject)).toEqual([
      "✅ developer-organize is no longer being refused",
    ]);
  });

  it("(b)+(c) a lane that stops being refused but never finishes a run still gets its no-run alarm", async () => {
    await allHealthy(0);
    const lane = "developer-organize";
    for (let h = 1; h <= 26; h++) {
      for (const l of others(lane)) await post(l, "run", hrs(h) - 5);
      await post(lane, "fire", hrs(h) - 5, "cron fire");
      if (h <= 13) await post(lane, "refused", hrs(h) - 5, "uncommitted changes: a.ts");
      await watch(hrs(h));
      // The refusal clears at 15h, and the lane then has a fresh 10h to finish a run.
      if (h === 24) expect(noRunMails()).toHaveLength(0);
    }
    expect(noRunMails()).toHaveLength(1);
    expect(noRunMails()[0].subject).toContain("developer-organize: no completed queue run");
  });

  it("(c) a healthy lane at the longest possible gap (6.5h idle, then a 3h run) mails nothing", async () => {
    // organize, 2026-12-16: 11 skips, then a run that held the lock; 8.6h between run ends.
    const lane = "developer-organize";
    await allHealthy(0);
    for (let m = 30; m < hrs(9) + 30; m += 30) {
      for (const l of others(lane)) await post(l, "run", m);
      await post(lane, "fire", m, "cron fire");
      if (m % 60 === 0) await watch(m + 1);
    }
    await post(lane, "run", hrs(9) + 30);
    await watch(hrs(10));
    await watch(hrs(10) + 30);
    expect(sent).toHaveLength(0);
  });

  it("(b) a watch that reads between a lane's fire and its refused post still alarms on time", async () => {
    // The MMATF lane fires at :00, the minute the watch runs.
    const lane = "developer-claude-code";
    await allHealthy(0);
    for (let m = 30; m <= hrs(3); m += 30) {
      for (const l of others(lane)) await post(l, "run", m);
      await post(lane, "fire", m, "cron fire");
      if (m === hrs(3)) await watch(m); // before the refused post
      await post(lane, "refused", m, "uncommitted changes: a.ts");
    }
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain("developer-claude-code refused for 2.5 h");
    expect(sent[0].text).toContain("uncommitted changes: a.ts");
  });

  it("(b) OPE-1935: a lane fixed just before the fire 2h into its streak is not mailed while its good run starts", async () => {
    // The 2026-11-24 lane log: developer-claude-code refused 18:00-19:30 UTC, then the
    // 20:00 fire passed the sync and its run ended rc=0. The watch reads at :22 past.
    const lane = "developer-claude-code";
    const t = (hhmmss: string) => at(`2026-11-24T${hhmmss}Z`);
    const healthyOthers = async (d: Date) => {
      for (const l of others(lane)) await recordHostHeartbeat({} as any, l as any, null, d, "run");
    };
    await healthyOthers(t("17:30:00"));
    await recordHostHeartbeat({} as any, lane, null, t("17:30:00"), "run");
    for (const hm of ["18:00", "18:30", "19:00", "19:30"]) {
      await healthyOthers(t(`${hm}:00`));
      await recordHostHeartbeat({} as any, lane, "cron fire", t(`${hm}:00`), "fire");
      // Stamps are whole seconds and a refusal posts 1-3 s after its fire (lane logs).
      await recordHostHeartbeat({} as any, lane, "dirty worktree", t(`${hm}:01`), "refused");
    }
    await runHostSilenceWatch(env, { now: t("19:00:22") }); // 1h in: nothing either way
    await healthyOthers(t("20:00:00"));
    // Worst case (independent review of #2041): the good fire lands a second LATER in
    // its minute than the first refusal, so fire - first refusal is 2h01s.
    await recordHostHeartbeat({} as any, lane, "cron fire", t("20:00:02"), "fire");
    // The refusal row still exists, and only 20s have passed since the 20:00 fire.
    expect(
      await db
        .select()
        .from(agentHeartbeats)
        .where(eq(agentHeartbeats.agentCode, hostRefusedCode(lane)))
    ).toHaveLength(1);
    const res = await runHostSilenceWatch(env, { now: t("20:00:22") });
    expect(res.lanes.find((l) => l.lane === lane)?.refused).toBe("ok");
    // The 20:00 run ends rc=0; the next hour's watch has nothing to clear.
    await recordHostHeartbeat({} as any, lane, "run ok", t("20:24:00"), "run");
    await healthyOthers(t("20:30:00"));
    await recordHostHeartbeat({} as any, lane, "cron fire", t("20:30:00"), "fire");
    await healthyOthers(t("21:00:00"));
    await recordHostHeartbeat({} as any, lane, "cron fire", t("21:00:00"), "fire");
    await runHostSilenceWatch(env, { now: t("21:00:22") });
    expect(sent).toHaveLength(0);
  });

  it("(b) OPE-1935: the same streak NOT fixed still alarms at the next hour's settling fire", async () => {
    const lane = "developer-claude-code";
    const t = (hhmmss: string) => at(`2026-11-24T${hhmmss}Z`);
    const healthyOthers = async (d: Date) => {
      for (const l of others(lane)) await recordHostHeartbeat({} as any, l as any, null, d, "run");
    };
    // Last real run 09:30, so (c)'s 10h passes at 19:30, before (b) is known stuck.
    await healthyOthers(t("09:30:00"));
    await recordHostHeartbeat({} as any, lane, null, t("09:30:00"), "run");
    for (const hm of ["18:00", "18:30", "19:00", "19:30", "20:00", "20:30", "21:00"]) {
      await healthyOthers(t(`${hm}:00`));
      await recordHostHeartbeat({} as any, lane, "cron fire", t(`${hm}:00`), "fire");
      if (hm.endsWith(":00") && hm !== "18:00")
        await runHostSilenceWatch(env, { now: t(`${hm}:22`) });
      await recordHostHeartbeat({} as any, lane, "dirty worktree", t(`${hm}:21`), "refused");
    }
    // 20:00:22 knows the streak only to the 20:00 fire (2h, not over): quiet.
    // 21:00:22 knows it to the 21:00 fire (3h): one mail, read between fire and refusal.
    // (c) holds while the refusal is over 2h by the clock, so no "no completed run" mail.
    expect(sent.map((m) => m.subject)).toHaveLength(1);
    expect(sent[0].subject).toContain("developer-claude-code refused for 3 h");
  });

  describe("(b) OPE-1936: the 4-hourly reminder for a settling MMATF fire", () => {
    const lane = "developer-claude-code";
    const t = (dayHhmmss: string) => at(`2026-11-${dayHhmmss}Z`);
    const healthyOthers = async (d: Date) => {
      for (const l of others(lane)) await recordHostHeartbeat({} as any, l as any, null, d, "run");
    };
    /** Each half hour: fire at :00, refusal at :01 (1-3 s later in the lane logs). */
    const refusedHalfHour = async (day: string, hm: string) => {
      await healthyOthers(t(`${day}T${hm}:00`));
      await recordHostHeartbeat({} as any, lane, "cron fire", t(`${day}T${hm}:00`), "fire");
      await recordHostHeartbeat({} as any, lane, "dirty worktree", t(`${day}T${hm}:01`), "refused");
    };
    const watchAt = (dayHhmmss: string) => runHostSilenceWatch(env, { now: t(dayHhmmss) });
    /** Refused from 18:00 on the 24th; mailed stuck at 21:00; quiet through 00:30. */
    const stuckThroughMidnight = async () => {
      await healthyOthers(t("24T17:30:00"));
      await recordHostHeartbeat({} as any, lane, null, t("24T17:30:00"), "run");
      const halfHours = ["18:00", "18:30", "19:00", "19:30", "20:00", "20:30", "21:00"];
      for (const hm of [...halfHours, "21:30", "22:00", "22:30", "23:00", "23:30"]) {
        await refusedHalfHour("24", hm);
        if (hm.endsWith(":00") && hm !== "18:00") await watchAt(`24T${hm}:22`);
      }
      for (const hm of ["00:00", "00:30"]) {
        await refusedHalfHour("25", hm);
        if (hm === "00:00") await watchAt("25T00:00:22");
      }
      expect(sent.map((m) => m.subject)).toEqual([
        expect.stringContaining("developer-claude-code refused for 3 h"),
      ]);
    };

    it("a lane fixed before the fire 4h after its mail gets no reminder, then one cleared mail", async () => {
      await stuckThroughMidnight();
      // Fixed just before 01:00: the fire passes the sync (no refusal), its run starts.
      await healthyOthers(t("25T01:00:00"));
      await recordHostHeartbeat({} as any, lane, "cron fire", t("25T01:00:02"), "fire");
      await watchAt("25T01:00:22");
      expect(sent).toHaveLength(1); // no "still refused" while the good run starts
      await recordHostHeartbeat({} as any, lane, "run ok", t("25T01:25:00"), "run");
      for (const hm of ["01:30", "02:00"]) {
        await healthyOthers(t(`25T${hm}:00`));
        await recordHostHeartbeat({} as any, lane, "cron fire", t(`25T${hm}:00`), "fire");
      }
      await watchAt("25T02:00:22");
      await healthyOthers(t("25T03:00:00"));
      await recordHostHeartbeat({} as any, lane, "cron fire", t("25T03:00:00"), "fire");
      await watchAt("25T03:00:22");
      expect(sent.map((m) => m.subject)).toEqual([
        expect.stringContaining("refused for 3 h"),
        "✅ developer-claude-code is no longer being refused",
      ]);
    });

    it("a lane still stuck gets its reminder by the 02:00 watch", async () => {
      await stuckThroughMidnight();
      for (const hm of ["01:00", "01:30", "02:00"]) {
        await refusedHalfHour("25", hm);
        if (hm.endsWith(":00")) await watchAt(`25T${hm}:22`);
      }
      expect(sent).toHaveLength(2);
      expect(sent[1].subject).toContain("developer-claude-code still refused for 8 h");
      // 21:00 -> 02:00: held an hour every cycle, and the mail says so.
      expect(sent[0].text).toContain("a reminder every 5 hours");
    });
  });

  describe("(b) OPE-1937: settle-window edges", () => {
    const lane = "developer-claude-code";
    const t = (hhmmss: string) => at(`2026-11-24T${hhmmss}Z`);
    const healthyOthers = async (d: Date) => {
      for (const l of others(lane)) await recordHostHeartbeat({} as any, l as any, null, d, "run");
    };
    /** Refused at every half hour 18:00-19:30 (first refusal 18:00:01), watch 19:00:22 quiet. */
    const refusedTo1930 = async () => {
      await healthyOthers(t("17:30:00"));
      await recordHostHeartbeat({} as any, lane, null, t("17:30:00"), "run");
      for (const hm of ["18:00", "18:30", "19:00", "19:30"]) {
        await healthyOthers(t(`${hm}:00`));
        await recordHostHeartbeat({} as any, lane, "cron fire", t(`${hm}:00`), "fire");
        await recordHostHeartbeat({} as any, lane, "dirty worktree", t(`${hm}:01`), "refused");
        if (hm === "19:00") await runHostSilenceWatch(env, { now: t("19:00:22") });
      }
      await healthyOthers(t("20:00:00"));
    };

    it("a watch that reads BEFORE the :00 fire posts does not mail a lane fixed for that fire", async () => {
      await refusedTo1930();
      // The 20:00 fire posts late (20:00:08); the watch reads at 20:00:05 and sees only
      // the 19:30 refusal. Without the hold, 20:00:05 - 18:00:01 > 2h reads as stuck.
      const res = await runHostSilenceWatch(env, { now: t("20:00:05") });
      expect(res.lanes.find((l) => l.lane === lane)?.refused).toBe("ok");
      expect(sent).toHaveLength(0);
      // That fire was the fixed one: it passes the sync and its run succeeds.
      await recordHostHeartbeat({} as any, lane, "cron fire", t("20:00:08"), "fire");
      await recordHostHeartbeat({} as any, lane, "run ok", t("20:24:00"), "run");
      for (const hm of ["20:30", "21:00"]) {
        await healthyOthers(t(`${hm}:00`));
        await recordHostHeartbeat({} as any, lane, "cron fire", t(`${hm}:02`), "fire");
      }
      await runHostSilenceWatch(env, { now: t("21:00:12") });
      expect(sent).toHaveLength(0);
    });

    it("the same streak NOT fixed is held an hour, never dropped", async () => {
      await refusedTo1930();
      await runHostSilenceWatch(env, { now: t("20:00:05") }); // read before the fire posts
      expect(sent).toHaveLength(0);
      await recordHostHeartbeat({} as any, lane, "cron fire", t("20:00:08"), "fire");
      await recordHostHeartbeat({} as any, lane, "dirty worktree", t("20:00:09"), "refused");
      for (const hm of ["20:30", "21:00"]) {
        await healthyOthers(t(`${hm}:00`));
        await recordHostHeartbeat({} as any, lane, "cron fire", t(`${hm}:02`), "fire");
        await recordHostHeartbeat({} as any, lane, "dirty worktree", t(`${hm}:03`), "refused");
      }
      await runHostSilenceWatch(env, { now: t("21:00:12") });
      expect(sent.map((m) => m.subject)).toEqual([
        expect.stringContaining("developer-claude-code refused for 3 h"),
      ]);
    });

    it("MMATF's first stuck mail from a NON-settling read still states its real cadence, 5 hours", async () => {
      await refusedTo1930();
      for (const hm of ["20:00", "20:30", "21:00"]) {
        if (hm !== "20:00") await healthyOthers(t(`${hm}:00`));
        await recordHostHeartbeat({} as any, lane, "cron fire", t(`${hm}:00`), "fire");
        await recordHostHeartbeat({} as any, lane, "dirty worktree", t(`${hm}:01`), "refused");
      }
      // The watch starts 3 min late this once: the 21:00 fire is not settling.
      await runHostSilenceWatch(env, { now: t("21:03:00") });
      expect(sent).toHaveLength(1);
      expect(sent[0].subject).toContain("developer-claude-code refused for 3 h");
      expect(sent[0].text).toContain("a reminder every 5 hours");
    });

    it("a lane that fires off the watch minute (cardworks at :06) is told 4 hours", async () => {
      const cw = "developer-cardworks";
      const u = (hhmmss: string) => at(`2026-11-24T${hhmmss}Z`);
      for (const l of others(cw))
        await recordHostHeartbeat({} as any, l as any, null, u("17:36:00"), "run");
      await recordHostHeartbeat({} as any, cw, null, u("17:36:00"), "run");
      for (const hm of ["18:06", "18:36", "19:06", "19:36", "20:06", "20:36"]) {
        for (const l of others(cw))
          await recordHostHeartbeat({} as any, l as any, null, u(`${hm}:00`), "run");
        await recordHostHeartbeat({} as any, cw, "cron fire", u(`${hm}:02`), "fire");
        await recordHostHeartbeat({} as any, cw, "dirty worktree", u(`${hm}:03`), "refused");
      }
      await runHostSilenceWatch(env, { now: u("21:00:12") });
      expect(sent).toHaveLength(1);
      expect(sent[0].subject).toContain("developer-cardworks refused for 2.9 h");
      expect(sent[0].text).toContain("a reminder every 4 hours");
    });
  });

  it("(c) a lane crossing the limit just after cron stops leaves it to the Battleship alarm", async () => {
    const lane = "developer-organize";
    await allHealthy(0);
    for (let m = 30; m <= hrs(9) + 30; m += 30) {
      for (const l of others(lane)) await post(l, "run", m);
      await post(lane, "fire", m, "cron fire");
    }
    // Cron dies after 9h30; at 10h30 the machine is not "silent" yet (60 min).
    const r = await watch(hrs(10) + 30);
    expect(r.host.state).toBe("ok");
    expect(sent).toHaveLength(0);
    await watch(hrs(11) + 30);
    expect(sent.map((m) => m.subject)).toEqual([expect.stringContaining("Battleship silent")]);
  });

  it("(c) a lane whose own cron stopped while the others fire is still reported, and says so", async () => {
    const lane = "developer-aprs";
    await allHealthy(0);
    for (let m = 30; m <= hrs(11); m += 30) for (const l of others(lane)) await post(l, "run", m);
    await watch(hrs(11));
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain("developer-aprs: no completed queue run for 11 h");
    expect(sent[0].text).toContain("own cron has stopped firing");
  });

  it("(b) one refusal before an outage never reads as a streak when the machine returns", async () => {
    const lane = "developer-cardworks";
    await allHealthy(0);
    await post(lane, "fire", 36, "cron fire");
    await post(lane, "refused", 36, "git fetch failed");
    for (let h = 1; h <= 9; h++) await watch(hrs(h));
    // Back at 9h50: other lanes fire before the 10h watch, this one only after it.
    await post("developer-aprs", "fire", hrs(9) + 54, "cron fire");
    await watch(hrs(10));
    expect(sent.map((m) => m.subject)).toEqual([
      expect.stringContaining("Battleship silent"),
      expect.stringContaining("Battleship is back"),
    ]);
    // Refused again on its first fire back: the 2h clock starts here, not before the outage.
    for (let m = hrs(10) + 6; m <= hrs(13); m += 30) {
      for (const l of others(lane)) await post(l, "run", m);
      await post(lane, "fire", m, "cron fire");
      await post(lane, "refused", m, "git fetch failed");
      if (m === hrs(11) + 36) await watch(hrs(12));
    }
    expect(sent).toHaveLength(2);
    await watch(hrs(13));
    expect(sent).toHaveLength(3);
    expect(sent[2].subject).toContain("developer-cardworks refused for 2.9 h");
  });

  it("(b) the streak also restarts when the first post back is a refusal whose fire post was lost", async () => {
    const lane = "developer-cardworks";
    await allHealthy(0);
    await post(lane, "refused", 36, "git fetch failed");
    await watch(hrs(3)); // silent
    for (const l of others(lane)) await post(l, "run", hrs(4) - 6);
    await post(lane, "refused", hrs(4) - 5, "git fetch failed"); // no fire post before it
    await watch(hrs(4));
    expect(sent.some((m) => /refused/.test(m.subject))).toBe(false);
  });

  it("(b) a lane still refused after an outage is not mailed as cleared, even between its two posts", async () => {
    const lane = "developer-claude-code";
    await allHealthy(0);
    const refuse = async (m: number) => {
      for (const l of others(lane)) await post(l, "run", m);
      await post(lane, "fire", m, "cron fire");
      await post(lane, "refused", m, "uncommitted changes: a.ts");
    };
    for (let m = 30; m <= hrs(3); m += 30) await refuse(m);
    await watch(hrs(3) + 5); // stuck
    await watch(hrs(5)); // silent
    await post(lane, "fire", hrs(8), "cron fire");
    await watch(hrs(8)); // back; this fire's refused post has not arrived
    expect(sent.map((m) => m.subject)).toEqual([
      expect.stringContaining("refused for 2.6 h"),
      expect.stringContaining("Battleship silent"),
      expect.stringContaining("Battleship is back"),
    ]);
  });

  it("(b) a run between two refusal streaks sends its cleared mail, and the new streak is a new alarm", async () => {
    const lane = "developer-organize";
    await allHealthy(0);
    const refuse = async (from: number, to: number) => {
      for (let m = from; m <= to; m += 30) {
        for (const l of others(lane)) await post(l, "run", m);
        await post(lane, "fire", m, "cron fire");
        await post(lane, "refused", m, "uncommitted changes: a.ts");
      }
    };
    await refuse(30, hrs(3));
    await watch(hrs(3) + 5);
    await refuse(hrs(3) + 30, hrs(4));
    await post(lane, "run", hrs(4) + 20);
    await refuse(hrs(4) + 36, hrs(5));
    await watch(hrs(5));
    await refuse(hrs(5) + 6, hrs(7));
    await watch(hrs(7));
    expect(sent.map((m) => m.subject)).toEqual([
      expect.stringContaining("developer-organize refused for 2.6 h"),
      "✅ developer-organize completed a queue run after being refused",
      expect.stringContaining("developer-organize refused for 2.4 h"),
    ]);
    expect(sent[1].text).toContain("refused again since");
  });

  it("(c) picks up a refused lane whose own cron then dies, once (b) goes quiet", async () => {
    const lane = "developer-organize";
    await allHealthy(0);
    for (let h = 1; h <= 12; h++) {
      for (const l of others(lane)) await post(l, "run", hrs(h) - 5);
      if (h <= 4) {
        await post(lane, "fire", hrs(h) - 5, "cron fire");
        await post(lane, "refused", hrs(h) - 5, "uncommitted changes: a.ts");
      }
      await watch(hrs(h));
    }
    expect(noRunMails()).toHaveLength(1);
    expect(noRunMails()[0].text).toContain("own cron has stopped firing");
  });

  it("(c) a failed send neither opens nor closes the alert", async () => {
    await allHealthy(0);
    const fires = async (h: number, kind: string) => {
      for (const l of HOST_WATCHED_LANES)
        await post(l, l === "developer-aprs" ? kind : "run", hrs(h) - 5);
    };
    const good = env.EMAIL_JOBS.send;
    const bad = async () => {
      throw new Error("queue down");
    };
    for (let h = 1; h <= 10; h++) {
      await fires(h, "fire");
      await watch(hrs(h));
    }
    env.EMAIL_JOBS.send = bad;
    await fires(11, "fire");
    await watch(hrs(11));
    expect(await stampNote()).not.toContain("norun-alert");
    env.EMAIL_JOBS.send = good;
    await fires(12, "fire");
    await watch(hrs(12));
    expect(sent).toHaveLength(1);
    env.EMAIL_JOBS.send = bad;
    await fires(13, "run");
    await watch(hrs(13));
    expect(await stampNote()).toContain("norun-alert");
    env.EMAIL_JOBS.send = good;
    await fires(14, "run");
    await watch(hrs(14));
    expect(sent).toHaveLength(2);
    expect(sent[1].subject).toContain("developer-aprs completed a queue run again");
  });

  it("(a) reads the note the previous version wrote, so a deploy mid-outage still mails the recovery", async () => {
    await allHealthy(0);
    await watch(10);
    await db
      .update(agentHeartbeats)
      .set({ note: "developer-claude-code=silent" })
      .where(eq(agentHeartbeats.agentCode, HOST_WATCH_CODE));
    await watch(20);
    expect(sent.map((m) => m.subject)).toEqual([expect.stringContaining("Battleship is back")]);
  });

  it("retries a mail whose send failed instead of recording it as sent", async () => {
    await allHealthy(0);
    await watch(30);
    env.EMAIL_JOBS.send = async () => {
      throw new Error("queue down");
    };
    await watch(90);
    expect(await stampNote()).toContain("host=ok");
    env.EMAIL_JOBS.send = async (m: any) => void sent.push(m);
    await watch(150);
    expect(sent).toHaveLength(1);
  });

  it("writes host stamps as kind='host', never 'agent', so the daily watchdog can't be kept quiet by them", async () => {
    await post("developer-claude-code", "fire", 0, "fire");
    await post("developer-cardworks", "run", 0);
    await post("developer-organize", "refused", 0, "x");
    const [row] = await db
      .select()
      .from(agentHeartbeats)
      .where(eq(agentHeartbeats.agentCode, hostCode("developer-claude-code")));
    expect(row.kind).toBe("host");
    const agentRows = await db
      .select()
      .from(agentHeartbeats)
      .where(eq(agentHeartbeats.kind, "agent"));
    expect(agentRows).toHaveLength(0);
  });
});
