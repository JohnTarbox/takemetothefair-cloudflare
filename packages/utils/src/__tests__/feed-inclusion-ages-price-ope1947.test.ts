/**
 * OPE-1947 — an age band in a price or ticket sentence does not make a public
 * event a children's program. Specimen: Shelburne Museum's Winter Lights,
 * dropped every night by `\bages \d` matching its price line (14 of 14
 * labelled false drops in the 2026-12-21 drop sample).
 */
import { describe, it, expect } from "vitest";
import { DEFAULT_INCLUSION_RULES, decideInclusion, inclusionRuleKey } from "../feeds/inclusion";
import type { FeedEvent } from "../feeds/feed-event";

const ev = (title: string, description: string): FeedEvent =>
  ({
    title,
    description,
    categories: [],
    organizerEmails: [],
    startDate: "2026-12-17",
    endDate: "2026-12-17",
  }) as unknown as FeedEvent;

const WINTER_LIGHTS =
  "Shelburne Museum glows with thousands of lights for kids and grown-ups alike. " +
  "Online advance purchase : $20 adults / $10 children ages 3–17 / Free for children under 3. " +
  "These are timed tickets, so please arrive at your entry time.";

describe("OPE-1947 — age band in a price line", () => {
  it("keeps the Winter Lights specimen", () => {
    const v = decideInclusion(ev("Winter Lights", WINTER_LIGHTS), DEFAULT_INCLUSION_RULES);
    expect(v).toEqual({ included: true, reason: "default include" });
  });

  it.each([
    ["Tickets: ages 3-12 $5, adults $10.", "ticket sentence"],
    ["Admission is $8; ages 3 and under free.", "admission sentence"],
    ["$12 adults, $6 kids ages 4-12.", "adults before the age"],
    ["Kids ages 4-12 get in for $6, free for members.", "free for after the age"],
  ])("does not treat a price line as a program: %s (%s)", (line) => {
    const v = decideInclusion(
      ev("Holiday Open House", `Fun for kids. ${line}`),
      DEFAULT_INCLUSION_RULES
    );
    expect(v.included).toBe(true);
  });

  it.each([
    ["Kids robotics club for ages 8-12. Register online.", "program_description:\\bkids?\\b"],
    ["Homeschool STEM day, ages 7-11.", "program_description:\\bstem\\b"],
    ["Weekly class for ages 6-9; $15 per session", null],
    ["Junior naturalists, ages 5 and up. Tickets go fast!", "program_description:\\bjunior\\b"],
  ])("still drops a real program: %s", (desc, key) => {
    const v = decideInclusion(ev("Saturday at the Museum", desc), DEFAULT_INCLUSION_RULES);
    expect(v.included).toBe(false);
    if (key) expect(inclusionRuleKey(v.reason)).toBe(key);
  });

  it("an age band elsewhere in a description that also prices tickets still drops", () => {
    const desc = "Drop-in art class for ages 6-10. Tickets are $5 at the door.";
    expect(decideInclusion(ev("Art Afternoon", desc), DEFAULT_INCLUSION_RULES).included).toBe(
      false
    );
  });

  it("a decimal price does not end the sentence", () => {
    const desc = "Join us! Online: $10.50 adults, children ages 3-12 half price.";
    expect(
      decideInclusion(ev("Lantern Walk", `Kids welcome. ${desc}`), DEFAULT_INCLUSION_RULES).included
    ).toBe(true);
  });

  it("a title naming an age band is still a program title", () => {
    const v = decideInclusion(ev("Lego Club: ages 6-10", ""), DEFAULT_INCLUSION_RULES);
    expect(v.included).toBe(false);
  });
});
