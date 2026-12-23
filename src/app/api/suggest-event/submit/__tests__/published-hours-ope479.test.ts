/**
 * OPE-479 — the published-hours write must actually be reachable.
 *
 * The email pipeline spreads the extracted event into this route's body. zod
 * strips keys the schema does not name, so before this ticket `dayHours`
 * reached the route and was silently dropped at validation. That is the
 * "parser nobody calls" shape (OPE-189, OPE-405, OPE-456) one layer later, so
 * the schema half is pinned here, and both routes are checked to hand the
 * helper's rows, with a source, to the shared day writer.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { submitEventSchema } from "../schema";

const ROOT = join(__dirname, "..", "..", "..", "..", "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

describe("submitEventSchema keeps the extractor's hours", () => {
  it("passes dayHours and dayHoursShared through instead of stripping them", () => {
    const parsed = submitEventSchema.parse({
      name: "MV Fair 2026",
      startDate: "2026-08-13",
      endDate: "2026-08-16",
      sourceUrl: "https://example.org/the-fair",
      dayHours: [{ weekday: 4, openTime: "10:00", closeTime: "23:00", notes: ["Barn 9 PM"] }],
      dayHoursShared: true,
    });
    expect(parsed.dayHours).toHaveLength(1);
    expect(parsed.dayHours![0]).toMatchObject({ weekday: 4, openTime: "10:00" });
    expect(parsed.dayHoursShared).toBe(true);
  });

  it("rejects a weekday outside 0-6", () => {
    const r = submitEventSchema.safeParse({
      name: "x",
      dayHours: [{ weekday: 7, openTime: "10:00", closeTime: "11:00", notes: [] }],
    });
    expect(r.success).toBe(false);
  });
});

describe("both creation paths write the helper's rows with a source", () => {
  for (const file of [
    "src/app/api/suggest-event/submit/route.ts",
    "src/app/api/admin/import-url/route.ts",
  ]) {
    it(file, () => {
      const src = read(file);
      // Anchored on call syntax, not the bare symbol, so the import line
      // cannot satisfy it.
      expect(src).toMatch(/eventDaysFromHours\(\s*\n?\s*(data|event)\.dayHours/);
      expect(src).toMatch(/dayHoursShared/);
      // The rows reach the writer together with a citation source.
      expect(src).toMatch(/insertEventDaysBatched\([\s\S]{0,500}sourceType: "other"/);
    });
  }
});
