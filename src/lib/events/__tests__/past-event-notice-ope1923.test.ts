/**
 * OPE-1923 — the "this event is over" notice on a dated past event page.
 */
import { describe, expect, it } from "vitest";
import {
  pastEventNotice,
  pickNextEdition,
  showsPastNotice,
  type EditionCandidate,
  type NoticeEvent,
} from "../past-event-notice";

const NOW = new Date("2026-12-27T20:00:00Z");
const noon = (d: string) => new Date(`${d}T12:00:00Z`);

const PAST: NoticeEvent = {
  id: "e2026",
  status: "APPROVED",
  lifecycleStatus: "OCCURRED",
  startDate: noon("2026-10-24"),
  endDate: noon("2026-10-25"),
  seriesId: "s1",
  editionKey: null,
  series: { canonicalSlug: "harvest-festival-of-crafts", editionMode: "annual" },
  venue: { slug: "augusta-civic-center", name: "Augusta Civic Center" },
};

const cand = (over: Partial<EditionCandidate> = {}): EditionCandidate => ({
  id: "e2027",
  startDate: noon("2027-10-23"),
  endDate: noon("2027-10-24"),
  editionKey: null,
  datesConfirmed: true,
  status: "APPROVED",
  lifecycleStatus: "SCHEDULED",
  mergedInto: null,
  ...over,
});

const notice = (event: NoticeEvent, candidates: EditionCandidate[], hasOtherEditions = true) =>
  pastEventNotice({
    event,
    next: pickNextEdition(event, candidates, NOW),
    hasOtherEditions,
    now: NOW,
  });

describe("when the notice shows", () => {
  it("a future event shows nothing", () => {
    expect(
      showsPastNotice({ ...PAST, startDate: noon("2027-01-10"), endDate: noon("2027-01-11") }, NOW)
    ).toBe(false);
  });

  it("an event on its last day shows nothing (24h end-of-day grace)", () => {
    const lastDay = { ...PAST, startDate: noon("2026-12-26"), endDate: noon("2026-12-27") };
    expect(showsPastNotice(lastDay, NOW)).toBe(false);
    expect(notice(lastDay, [cand()])).toBeNull();
  });

  it.each(["CANCELLED", "NO_SHOW", "POSTPONED", "RESCHEDULED"])(
    "a %s event never reads 'is over'",
    (lifecycleStatus) => {
      expect(notice({ ...PAST, lifecycleStatus }, [cand()])).toBeNull();
    }
  );

  it("a rejected or pending event shows nothing", () => {
    expect(notice({ ...PAST, status: "REJECTED" }, [cand()])).toBeNull();
    expect(notice({ ...PAST, status: "PENDING" }, [cand()])).toBeNull();
  });
});

describe("which edition it links", () => {
  it("ACCEPTANCE: confirmed next edition → its dates and its canonical year page", () => {
    const n = notice(PAST, [cand()]);
    expect(n).toMatchObject({
      kind: "next-confirmed",
      lead: "This event is over.",
      href: "/events/harvest-festival-of-crafts/2027",
    });
    expect(n?.linkText).toBe("The next one is October 23–24, 2027.");
  });

  it("projected next edition → names the page, never a date", () => {
    for (const c of [
      cand({ datesConfirmed: false }),
      cand({ status: "TENTATIVE" }),
      cand({ lifecycleStatus: "TENTATIVE" }),
    ]) {
      const n = notice(PAST, [c]);
      expect(n).toMatchObject({ kind: "next-projected", linkText: "See the 2027 page." });
      expect(n?.linkText).not.toMatch(/Oct|23/);
    }
  });

  it("no later edition → the series hub when it has other editions", () => {
    expect(notice(PAST, [], true)).toMatchObject({
      kind: "none",
      href: "/events/harvest-festival-of-crafts",
    });
  });

  it("no later edition and no other editions → upcoming events at the venue", () => {
    expect(notice(PAST, [], false)).toMatchObject({
      kind: "none",
      href: "/venues/augusta-civic-center",
      linkText: "See upcoming events at Augusta Civic Center.",
    });
  });

  it("no series and no venue → the events list", () => {
    expect(notice({ ...PAST, seriesId: null, series: null, venue: null }, [], false)).toMatchObject(
      {
        href: "/events",
      }
    );
  });

  it("merged, rejected, cancelled and already-past candidates are ignored", () => {
    const n = notice(
      PAST,
      [
        cand({
          id: "merged",
          startDate: noon("2027-01-05"),
          endDate: noon("2027-01-05"),
          mergedInto: "x",
        }),
        cand({
          id: "rejected",
          startDate: noon("2027-02-05"),
          endDate: noon("2027-02-05"),
          status: "REJECTED",
        }),
        cand({
          id: "cancelled",
          startDate: noon("2027-03-05"),
          endDate: noon("2027-03-05"),
          lifecycleStatus: "CANCELLED",
        }),
        cand({ id: "past", startDate: noon("2026-11-05"), endDate: noon("2026-11-05") }),
        cand({ id: "self", startDate: noon("2027-04-05"), endDate: noon("2027-04-05") }),
        cand(),
      ].map((c) => (c.id === "self" ? { ...c, id: PAST.id } : c))
    );
    expect(n?.href).toBe("/events/harvest-festival-of-crafts/2027");
  });

  it("weekly series → the next occurrence by date", () => {
    const n = notice(PAST, [
      cand({ id: "b", startDate: noon("2027-01-09"), endDate: noon("2027-01-09") }),
      cand({ id: "a", startDate: noon("2027-01-02"), endDate: noon("2027-01-02") }),
    ]);
    expect(n?.linkText).toBe("The next one is January 2, 2027.");
  });

  it("multi-edition series → the same edition key, at its keyed address", () => {
    const brimfield: NoticeEvent = {
      ...PAST,
      startDate: noon("2026-09-08"),
      endDate: noon("2026-09-13"),
      editionKey: "2026-09",
      series: { canonicalSlug: "brimfield-antique-flea-market", editionMode: "multi" },
    };
    const n = notice(brimfield, [
      cand({
        id: "may",
        startDate: noon("2027-05-11"),
        endDate: noon("2027-05-16"),
        editionKey: "2027-05",
      }),
      cand({
        id: "sep",
        startDate: noon("2027-09-07"),
        endDate: noon("2027-09-12"),
        editionKey: "2027-09",
      }),
    ]);
    expect(n?.href).toBe("/events/brimfield-antique-flea-market/2027-09");
    expect(n?.linkText).toBe("The next one is September 7–12, 2027.");
  });

  it("multi-edition series with no same-key edition → the next by date", () => {
    const brimfield: NoticeEvent = {
      ...PAST,
      editionKey: "2026-09",
      series: { canonicalSlug: "brimfield-antique-flea-market", editionMode: "multi" },
    };
    const n = notice(brimfield, [
      cand({
        id: "may",
        startDate: noon("2027-05-11"),
        endDate: noon("2027-05-16"),
        editionKey: "2027-05",
      }),
    ]);
    expect(n?.href).toBe("/events/brimfield-antique-flea-market/2027-05");
  });

  it("a range across months and a single day read naturally", async () => {
    const { formatNoticeDates } = await import("../past-event-notice");
    expect(formatNoticeDates(noon("2027-10-30"), noon("2027-11-01"))).toBe(
      "October 30 – November 1, 2027"
    );
    expect(formatNoticeDates(noon("2027-10-23"), null)).toBe("October 23, 2027");
    expect(formatNoticeDates(noon("2027-12-31"), noon("2028-01-01"))).toBe(
      "December 31, 2027 – January 1, 2028"
    );
  });

  it("a past TENTATIVE event never confirmed to have happened doesn't say 'is over'", () => {
    const n = notice({ ...PAST, status: "TENTATIVE", lifecycleStatus: "TENTATIVE" }, [cand()]);
    expect(n?.lead).toBe("This event's date has passed.");
  });
});

describe("a next edition whose year address shows a different member (review round 1)", () => {
  it("is not linked by its date; the notice points at the series' upcoming dates", () => {
    const n = pastEventNotice({
      event: PAST,
      next: cand(),
      hasOtherEditions: true,
      nextAddressable: false,
      now: NOW,
    });
    expect(n).toMatchObject({
      kind: "none",
      linkText: "See upcoming dates for this event.",
      href: "/events/harvest-festival-of-crafts",
    });
  });
});

describe("loadNextEdition against a real database", () => {
  // Same-year annual series: January (past, the page) and March (next). The
  // year address /events/<series>/2027 renders January, so March is not
  // addressable — the Boxborough shape the review found in prod.
  const SQL = `CREATE TABLE events (
    id TEXT PRIMARY KEY, series_id TEXT, start_date INTEGER, end_date INTEGER,
    edition_key TEXT, dates_confirmed INTEGER, status TEXT, lifecycle_status TEXT,
    merged_into TEXT
  );`;
  const sec = (d: string) => Math.floor(noon(d).getTime() / 1000);

  async function run(rows: [string, string, string | null][], now: Date, current: NoticeEvent) {
    const Database = (await import("better-sqlite3")).default;
    const { drizzle } = await import("drizzle-orm/better-sqlite3");
    const { loadNextEdition } = await import("../past-event-notice");
    const raw = new Database(":memory:");
    raw.exec(SQL);
    for (const [id, start, key] of rows) {
      raw
        .prepare("INSERT INTO events VALUES (?, 's1', ?, ?, ?, 1, 'APPROVED', 'SCHEDULED', NULL)")
        .run(id, sec(start), sec(start), key);
    }
    return loadNextEdition(drizzle(raw) as never, current, now);
  }

  it("same year: the later member is not addressable", async () => {
    const now = new Date("2027-01-05T12:00:00Z");
    const jan = { ...PAST, id: "jan", startDate: noon("2027-01-03"), endDate: noon("2027-01-03") };
    const out = await run(
      [
        ["jan", "2027-01-03", null],
        ["mar", "2027-03-14", null],
      ],
      now,
      jan
    );
    expect(out.next?.id).toBe("mar");
    expect(out.nextAddressable).toBe(false);
    const n = pastEventNotice({ event: jan, ...out, now });
    expect(n?.href).toBe("/events/harvest-festival-of-crafts");
    expect(n?.linkText).not.toContain("March");
  });

  it("next year: the next member owns its year address", async () => {
    const out = await run(
      [
        ["e2026", "2026-10-24", null],
        ["e2027", "2027-10-23", null],
      ],
      NOW,
      PAST
    );
    expect(out).toMatchObject({ nextAddressable: true, hasOtherEditions: true });
    expect(out.next?.id).toBe("e2027");
  });
});
