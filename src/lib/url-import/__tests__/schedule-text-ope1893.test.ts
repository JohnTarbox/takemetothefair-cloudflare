/**
 * OPE-1893 — a prose body naming several recurring events yields one candidate
 * per event, each carrying the organizer's own schedule wording, and no
 * invented dates. The schedule survives every hop that could silently drop it:
 * the extractor's sanitizer, and the submit schema (zod strips unknown keys,
 * which is exactly how OPE-479's dayHours were once lost).
 */
import { describe, it, expect } from "vitest";
import { extractMultipleEvents } from "../ai-extractor";
import type { PageMetadata } from "../types";
import { submitEventSchema } from "@/app/api/suggest-event/submit/schema";

const md = {} as PageMetadata;

// The stored "MV 1" body (OPE-1893), as the five events it names.
const MV1_BODY = `Martha's Vineyard summer markets:
- Vineyard Artisans Festivals, Grange Hall, West Tisbury. Sundays June 14 – September 27, plus Thursdays July 2 – August 27, 10am–2pm.
- Featherstone Flea & Fine Arts Markets, Featherstone campus, Oak Bluffs. Tuesdays, late June to late August, 9:30am–2pm.
- Edgartown Village Market, Main Street, Edgartown. Tuesdays 9am–2pm.
- Oak Bluffs Open Market, Washington Park, Oak Bluffs. Sundays 9am–1pm.
- Tivoli Day, Oak Bluffs street festival, September.`;

const MV1_AI = [
  {
    name: "Vineyard Artisans Festivals",
    venueName: "Grange Hall",
    venueCity: "West Tisbury",
    venueState: "MA",
    startTime: "10:00",
    endTime: "14:00",
    scheduleText: "Sundays June 14 – September 27, plus Thursdays July 2 – August 27",
  },
  {
    name: "Featherstone Flea & Fine Arts Markets",
    venueName: "Featherstone campus",
    venueCity: "Oak Bluffs",
    venueState: "MA",
    startTime: "09:30",
    endTime: "14:00",
    scheduleText: "Tuesdays, late June to late August",
  },
  {
    name: "Edgartown Village Market",
    venueName: "Main Street",
    venueCity: "Edgartown",
    venueState: "MA",
    startTime: "09:00",
    endTime: "14:00",
    scheduleText: "Tuesdays",
  },
  {
    name: "Oak Bluffs Open Market",
    venueName: "Washington Park",
    venueCity: "Oak Bluffs",
    venueState: "MA",
    startTime: "09:00",
    endTime: "13:00",
    scheduleText: "Sundays",
  },
  {
    name: "Tivoli Day",
    venueCity: "Oak Bluffs",
    venueState: "MA",
    scheduleText: "September",
  },
];

function mkAi(resp: unknown, seen: string[] = []) {
  return {
    run: async (_model: string, input: { messages?: Array<{ content: string }> }) => {
      for (const m of input?.messages ?? []) seen.push(m.content);
      return resp;
    },
  } as never;
}

describe("OPE-1893 — recurring schedule text", () => {
  it("asks the model for the schedule in the source's own words, never as dates", async () => {
    const seen: string[] = [];
    await extractMultipleEvents(mkAi({ response: "[]" }, seen), MV1_BODY, md);
    const prompt = seen.join("\n");
    expect(prompt).toContain('"scheduleText"');
    expect(prompt).toMatch(/do NOT turn it into dates/);
  });

  it("the MV 1 body yields five candidates with venue, hours and schedule, and no dates", async () => {
    const ai = mkAi({ response: JSON.stringify(MV1_AI) });
    const { events } = await extractMultipleEvents(ai, MV1_BODY, md);
    expect(events).toHaveLength(5);
    expect(events.map((e) => e.name)).toEqual(MV1_AI.map((e) => e.name));
    for (const [i, e] of events.entries()) {
      expect(e.scheduleText).toBe(MV1_AI[i].scheduleText);
      expect(e.startDate).toBeNull();
      expect(e.endDate).toBeNull();
      expect(e.specificDates).toBeNull();
    }
    expect(events[0].venueName).toBe("Grange Hall");
    expect(events[0].startTime).toBe("10:00");
    expect(events[0].endTime).toBe("14:00");
    expect(events[3].venueName).toBe("Washington Park");
  });

  it("a single-event body still yields exactly one candidate (regression)", async () => {
    const ai = mkAi({
      response: JSON.stringify([
        { name: "Harvest Craft Fair", startDate: "2027-10-03", venueName: "Town Common" },
      ]),
    });
    const { events } = await extractMultipleEvents(ai, "Harvest Craft Fair, Oct 3 2027", md);
    expect(events).toHaveLength(1);
    expect(events[0].scheduleText ?? null).toBeNull();
  });

  it("accepts the snake_case key and caps the length at 500", async () => {
    const long = "Sundays ".repeat(100);
    const ai = mkAi({
      response: JSON.stringify([
        { name: "A Market", schedule_text: "Saturdays May – October" },
        { name: "B Market", scheduleText: long },
      ]),
    });
    const { events } = await extractMultipleEvents(ai, "A Market Saturdays; B Market Sundays", md);
    expect(events[0].scheduleText).toBe("Saturdays May – October");
    expect(events[1].scheduleText!.length).toBeLessThanOrEqual(500);
  });

  it("the submit schema keeps scheduleText (zod would otherwise strip it)", () => {
    const parsed = submitEventSchema.parse({
      name: "Vineyard Artisans Festivals",
      scheduleText: "Sundays June 14 &amp; Thursdays July 2",
    });
    expect(parsed.scheduleText).toBe("Sundays June 14 & Thursdays July 2");
  });
});
