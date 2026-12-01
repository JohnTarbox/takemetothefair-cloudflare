/**
 * OPE-1731 — one submit@ email (inbound 4b9c71fd) minted 18 public CONFIRMED
 * vendors out of a blog post's prose, staged the organizer's monthly MEETING
 * as the sale's hours, and acknowledged one event row as two events.
 *
 * Each block pins one of those three faults against the prod specimen.
 */
import { describe, expect, it, vi } from "vitest";
import { extractInlineRoster } from "@takemetothefair/utils";
import wakefield from "../../packages/utils/src/__tests__/fixtures/ope1731-wakefield-winter-artisan-sale.json";
import {
  isLinkableVendorName,
  linkRosterBatch,
  planRosterBatches,
  rosterPageTiesToOccurrence,
} from "../src/email-handlers/roster-link.js";
import {
  computeEnrichDisposition,
  filterDayHoursToOccurrence,
} from "../src/email-handlers/enrich-proposal.js";
import { collapseSameEventOutcomes, countOutcomes } from "../src/email-handlers/outcome-counts.js";

// Event 02c7ddf5 as stored in prod: 2026-12-04 12:00Z → 2026-12-06 12:00Z (Fri–Sun).
const START = new Date(1796385600 * 1000);
const END = new Date(1796558400 * 1000);

describe("OPE-1731 acceptance — offline replay of the roster lane for inbound 4b9c71fd", () => {
  it("creates zero vendor records from the specimen page", async () => {
    const createOrLink = vi.fn();
    const names = extractInlineRoster(wakefield.text);
    let created = 0;
    for (const batch of planRosterBatches(names)) {
      const out = await linkRosterBatch(
        {} as never,
        { eventId: "02c7ddf5", names: batch, sourceUrl: wakefield.url },
        {
          actorUserId: null,
          recomputeVendorCompleteness: vi.fn(),
          logEnrichment: vi.fn(),
          createOrLink,
        }
      );
      created += out.created;
    }
    expect(names).toEqual([]);
    expect(createOrLink).not.toHaveBeenCalled();
    expect(created).toBe(0);
  });

  it("the write gate alone refuses all 11 prose rows prod minted (defence in depth)", async () => {
    const prose = wakefield.prodRoster.filter((n) => !/^[A-Z]/.test(n));
    expect(prose).toHaveLength(11);
    const createOrLink = vi.fn(async () => ({ ok: true, wasCreated: true }) as never);
    const out = await linkRosterBatch(
      {} as never,
      { eventId: "02c7ddf5", names: prose, sourceUrl: wakefield.url },
      {
        actorUserId: null,
        recomputeVendorCompleteness: vi.fn(),
        logEnrichment: vi.fn(),
        createOrLink,
      }
    );
    expect(out.rejected).toBe(11);
    expect(createOrLink).not.toHaveBeenCalled();
  });

  it("the write gate still admits a real business name", () => {
    expect(isLinkableVendorName("Barters Island Bees, Inc")).toBe(true);
    expect(isLinkableVendorName("Lori Del Genis")).toBe(true);
  });
});

describe("rosterPageTiesToOccurrence — scope 3", () => {
  it("ties the specimen page to Dec 4–6 by its dates", () => {
    expect(
      rosterPageTiesToOccurrence(
        { title: wakefield.title, text: wakefield.text },
        { startDate: START, endDate: END }
      )
    ).toBe(true);
  });

  it("ties a page that names the occurrence year (the OPE-837 shape)", () => {
    expect(
      rosterPageTiesToOccurrence(
        { title: "Vendors", text: "2026 Artisan Vendors (to-date): Alpha, Beta, Gamma" },
        { startDate: START, endDate: END }
      )
    ).toBe(true);
  });

  it("does NOT tie a general artists page whose only year is the copyright", () => {
    expect(
      rosterPageTiesToOccurrence(
        { title: "Our Artists", text: "Members: Alpha, Beta, Gamma. © 2026 Arts Collaborative" },
        { startDate: START, endDate: END }
      )
    ).toBe(false);
  });

  it("does NOT tie a page about a different month", () => {
    expect(
      rosterPageTiesToOccurrence(
        { title: "Spring show", text: "Join us May 4 for the spring exhibit" },
        { startDate: START, endDate: END }
      )
    ).toBe(false);
  });

  it("accepts abbreviated months and ordinals", () => {
    expect(
      rosterPageTiesToOccurrence(
        { title: null, text: "Sat., Dec. 5th, 11am" },
        { startDate: START, endDate: END }
      )
    ).toBe(true);
  });
});

describe("staged hours — scope 4", () => {
  const meeting = [{ weekday: 3, openTime: "19:00", closeTime: "20:00", notes: [] }];

  it("drops the Wednesday meeting hours for a Fri–Sun occurrence", () => {
    expect(filterDayHoursToOccurrence(meeting, START, END)).toEqual([]);
  });

  it("keeps Friday/Saturday/Sunday hours", () => {
    const sale = [
      { weekday: 5, openTime: "17:00", closeTime: "20:00", notes: [] },
      { weekday: 6, openTime: "11:00", closeTime: "16:00", notes: [] },
      { weekday: 0, openTime: "11:00", closeTime: "16:00", notes: [] },
    ];
    expect(filterDayHoursToOccurrence(sale, START, END)).toEqual(sale);
  });

  it("does not filter when the dates are unknown", () => {
    expect(filterDayHoursToOccurrence(meeting, null, null)).toEqual(meeting);
  });

  it("the staged proposal for inbound 4b9c71fd carries no hours", () => {
    const d = computeEnrichDisposition(
      { hasDayHours: false, startDate: START, endDate: END },
      { dayHours: meeting }
    );
    expect(d.proposals["event_days.hours"]).toBeUndefined();
    // Positive landmark: the same input WITHOUT dates still stages it, so the
    // assertion above is the filter, not a proposal path that stopped running.
    const undated = computeEnrichDisposition({ hasDayHours: false }, { dayHours: meeting });
    expect(undated.proposals["event_days.hours"]).toEqual({ dayHours: meeting });
  });
});

describe("ack — scope 5", () => {
  it("one event row is one line and one count", () => {
    const outcomes = [
      { kind: "created" as const, eventName: "Annual Winter Artisan Sale", eventId: "02c7ddf5" },
      {
        kind: "already-exists" as const,
        eventName: "Annual Winter Artisan Sale",
        eventId: "02c7ddf5",
      },
    ];
    expect(countOutcomes(outcomes).landed).toBe(2); // the prod reply's "2 events"
    const shown = collapseSameEventOutcomes(outcomes);
    expect(shown).toHaveLength(1);
    expect(shown[0].kind).toBe("created");
    expect(countOutcomes(shown).landed).toBe(1);
  });

  it("keeps distinct rows and failures without an id", () => {
    const outcomes = [
      { kind: "created" as const, eventId: "a" },
      { kind: "already-exists" as const, eventId: "b" },
      { kind: "fetch-failed" as const },
      { kind: "fetch-failed" as const },
    ];
    expect(collapseSameEventOutcomes(outcomes)).toHaveLength(4);
  });
});
