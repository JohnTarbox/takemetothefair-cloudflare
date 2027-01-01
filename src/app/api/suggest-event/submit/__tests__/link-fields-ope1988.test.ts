/**
 * OPE-1988 (INJ1) — the public suggest-event form accepted `javascript:` and
 * `data:` in ticketUrl / applicationUrl (bare `z.string()`) and sourceUrl
 * (`z.string().url()`). Red on the pre-fix schema.
 */
import { describe, expect, it } from "vitest";
import { submitEventSchema } from "../schema";

const base = { name: "Test Fair" };

describe("suggest-event link fields (OPE-1988)", () => {
  it("drops a javascript:/data: ticketUrl and applicationUrl instead of storing it", () => {
    const out = submitEventSchema.parse({
      ...base,
      ticketUrl: "javascript:alert(1)//",
      applicationUrl: "data:text/html,<script>alert(1)</script>",
    });
    expect(out.ticketUrl).toBeNull();
    expect(out.applicationUrl).toBeNull();
  });

  it("refuses a javascript: sourceUrl", () => {
    expect(
      submitEventSchema.safeParse({ ...base, sourceUrl: "javascript:alert(1)//" }).success
    ).toBe(false);
  });

  it("keeps real links, upgrades a bare domain, and allows mailto: for applications", () => {
    const out = submitEventSchema.parse({
      ...base,
      ticketUrl: "www.fairtickets.test/buy",
      applicationUrl: "mailto:vendors@fair.test",
      sourceUrl: "https://fair.test/2027",
    });
    expect(out.ticketUrl).toBe("https://www.fairtickets.test/buy");
    expect(out.applicationUrl).toBe("mailto:vendors@fair.test");
    expect(out.sourceUrl).toBe("https://fair.test/2027");
  });

  it("does not fail the submission over an odd link (extractor / email input)", () => {
    const r = submitEventSchema.safeParse({
      ...base,
      ticketUrl: "see website",
      applicationUrl: "",
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.ticketUrl).toBeNull();
      expect(r.data.applicationUrl).toBe("");
    }
  });

  it("nulls an over-long link instead of failing the submission", () => {
    const r = submitEventSchema.safeParse({
      ...base,
      ticketUrl: "https://fair.test/?" + "a".repeat(3000),
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.ticketUrl).toBeNull();
  });
});
