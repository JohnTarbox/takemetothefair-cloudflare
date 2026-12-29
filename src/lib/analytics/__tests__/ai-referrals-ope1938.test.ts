import { describe, it, expect } from "vitest";
import {
  classifyAiAssistant,
  groupAiReferralsByMonth,
  lastMonths,
  normalizeMonth,
  AI_SOURCE_PREFILTER_SUBSTRINGS,
} from "../ai-referrals";
import { classifyTrafficSource } from "../traffic-attribution";

describe("OPE-1938 classifyAiAssistant", () => {
  it("classifies the values production actually stores (read 2026-12-28)", () => {
    expect(classifyAiAssistant("chatgpt.com")).toBe("chatgpt");
    expect(classifyAiAssistant("perplexity")).toBe("perplexity");
    expect(classifyAiAssistant("perplexity.ai")).toBe("perplexity");
    expect(classifyAiAssistant("gemini")).toBe("gemini");
    expect(classifyAiAssistant("copilot.com")).toBe("copilot");
  });

  it("matches every listed host, and subdomains of it", () => {
    expect(classifyAiAssistant("chat.openai.com")).toBe("chatgpt");
    expect(classifyAiAssistant("www.chatgpt.com")).toBe("chatgpt");
    expect(classifyAiAssistant("www.perplexity.ai")).toBe("perplexity");
    expect(classifyAiAssistant("gemini.google.com")).toBe("gemini");
    expect(classifyAiAssistant("bard.google.com")).toBe("gemini");
    expect(classifyAiAssistant("copilot.microsoft.com")).toBe("copilot");
    expect(classifyAiAssistant("claude.ai")).toBe("claude");
  });

  it("is case-insensitive and accepts full URLs", () => {
    expect(classifyAiAssistant("  ChatGPT.COM ")).toBe("chatgpt");
    expect(classifyAiAssistant("https://www.Perplexity.ai/search?q=fairs")).toBe("perplexity");
    expect(classifyAiAssistant("CLAUDE")).toBe("claude");
  });

  it("counts Bing only on the /chat path, never bare Bing search", () => {
    expect(classifyAiAssistant("www.bing.com/chat")).toBe("copilot");
    expect(classifyAiAssistant("https://www.bing.com/chat?q=x")).toBe("copilot");
    expect(classifyAiAssistant("bing.com")).toBeNull();
    expect(classifyAiAssistant("bing")).toBeNull();
    expect(classifyAiAssistant("www.bing.com/search?q=x")).toBeNull();
  });

  it("never matches by substring", () => {
    expect(classifyAiAssistant("notchatgpt.com")).toBeNull();
    expect(classifyAiAssistant("claude-monet-fair.org")).toBeNull();
    expect(classifyAiAssistant("chatgpt.com.evil.example")).toBeNull();
    expect(classifyAiAssistant("google.com")).toBeNull();
    expect(classifyAiAssistant("chatgpt-weekly")).toBeNull();
  });

  it("returns null for empty / GA4 placeholder values", () => {
    expect(classifyAiAssistant("")).toBeNull();
    expect(classifyAiAssistant(null)).toBeNull();
    expect(classifyAiAssistant(undefined)).toBeNull();
    expect(classifyAiAssistant("(direct)")).toBeNull();
    expect(classifyAiAssistant("(not set)")).toBeNull();
  });

  it("classifies what the landing beacon records, for referrer and utm_source alike", () => {
    const viaUtm = classifyTrafficSource({
      search: "?utm_source=chatgpt.com",
      referrer: "",
      selfHost: "meetmeatthefair.com",
    });
    expect(classifyAiAssistant(viaUtm.source)).toBe("chatgpt");
    const viaReferrer = classifyTrafficSource({
      search: "",
      referrer: "https://www.perplexity.ai/search/abc",
      selfHost: "meetmeatthefair.com",
    });
    expect(classifyAiAssistant(viaReferrer.source)).toBe("perplexity");
    const claudeRef = classifyTrafficSource({
      search: "",
      referrer: "https://claude.ai/",
      selfHost: "meetmeatthefair.com",
    });
    expect(classifyAiAssistant(claudeRef.source)).toBe("claude");
  });

  it("the GA4 pre-filter admits every source the classifier accepts", () => {
    const accepted = [
      "chatgpt.com",
      "chat.openai.com",
      "oai.com",
      "openai",
      "perplexity.ai",
      "gemini.google.com",
      "bard.google.com",
      "bard",
      "copilot.microsoft.com",
      "copilot.com",
      "claude.ai",
      "www.bing.com/chat",
    ];
    for (const s of accepted) {
      expect(classifyAiAssistant(s), s).not.toBeNull();
      expect(
        AI_SOURCE_PREFILTER_SUBSTRINGS.some((sub) => s.includes(sub)),
        `${s} would be filtered out of the GA4 report`
      ).toBe(true);
    }
  });
});

describe("OPE-1938 monthly grouping", () => {
  it("lastMonths lists UTC calendar months oldest first, across a year boundary", () => {
    expect(lastMonths(new Date("2026-02-15T12:00:00Z"), 4)).toEqual([
      "2025-11",
      "2025-12",
      "2026-01",
      "2026-02",
    ]);
    expect(lastMonths(new Date("2026-12-31T23:59:59Z"), 1)).toEqual(["2026-12"]);
  });

  it("normalizeMonth accepts GA4 yearMonth and D1 strftime forms", () => {
    expect(normalizeMonth("202612")).toBe("2026-12");
    expect(normalizeMonth("2026-12")).toBe("2026-12");
    expect(normalizeMonth("Dec 2026")).toBeNull();
  });

  it("sums visitors and clicks per month and per assistant, zero-filling empty months", () => {
    const months = ["2026-10", "2026-11", "2026-12"];
    const out = groupAiReferralsByMonth({
      months,
      visitorRows: [
        { month: "202611", source: "chatgpt.com", visitors: 10, sessions: 12 },
        { month: "202611", source: "chat.openai.com", visitors: 2, sessions: 2 },
        { month: "202612", source: "perplexity", visitors: 3, sessions: 4 },
        { month: "202612", source: "google", visitors: 500, sessions: 900 }, // not AI
        { month: "202601", source: "claude.ai", visitors: 7, sessions: 7 }, // out of range
      ],
      clickRows: [
        { month: "2026-11", source: "chatgpt.com", clicks: 5 },
        { month: "2026-12", source: "copilot.com", clicks: 1 },
        { month: "2026-12", source: "perplexity.ai", clicks: 2 },
        { month: "2026-12", source: "bing", clicks: 40 }, // search, not AI
      ],
    });

    expect(out.map((m) => m.month)).toEqual(months);
    expect(out[0]).toMatchObject({ visitors: 0, sessions: 0, clicks: 0 });
    expect(out[1]).toMatchObject({ visitors: 12, sessions: 14, clicks: 5 });
    expect(out[1].bySource.chatgpt).toEqual({ visitors: 12, sessions: 14, clicks: 5 });
    expect(out[2]).toMatchObject({ visitors: 3, sessions: 4, clicks: 3 });
    expect(out[2].bySource.perplexity).toEqual({ visitors: 3, sessions: 4, clicks: 2 });
    expect(out[2].bySource.copilot.clicks).toBe(1);
    expect(out[2].bySource.claude).toEqual({ visitors: 0, sessions: 0, clicks: 0 });
  });

  it("GA4 unavailable → visitors null (not 0), clicks still counted", () => {
    const out = groupAiReferralsByMonth({
      months: ["2026-12"],
      visitorRows: null,
      clickRows: [{ month: "2026-12", source: "chatgpt.com", clicks: 4 }],
    });
    expect(out[0].visitors).toBeNull();
    expect(out[0].sessions).toBeNull();
    expect(out[0].clicks).toBe(4);
  });
});
