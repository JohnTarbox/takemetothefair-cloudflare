/**
 * OPE-1839 — create_occurrence says where an edition came from. Daily discovery
 * falls back to this tool when suggest_event finds an existing series, and every
 * such row used to be stored as `admin_manual`.
 *
 * These assert what the tool sends to POST /api/admin/occurrences/create. What
 * the route's core then stores is covered in the main app's
 * src/lib/series/__tests__/occurrence-payload-ope581.test.ts.
 */
import { describe, expect, it } from "vitest";
import { CapturingMcpServer } from "./setup-db.js";
import { registerCreateOccurrenceTool } from "../src/tools/admin-create-occurrence.js";

async function call(args: Record<string, unknown>, reply: Record<string, unknown> = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const server = new CapturingMcpServer();
  registerCreateOccurrenceTool(server as never, { userId: "u", role: "ADMIN" } as never, {
    MAIN_APP_URL: "https://meetmeatthefair.com",
    INTERNAL_API_KEY: "k",
    MAIN_APP: {
      fetch: async (req: Request) => {
        sent.push((await req.json()) as Record<string, unknown>);
        return Response.json({ created: true, occurrence_id: "e1", year: 2027, ...reply });
      },
    },
  });
  const out = (await server.invoke("create_occurrence", {
    series_id: "s1",
    year: 2027,
    ...args,
  })) as { content: Array<{ text: string }> };
  expect(sent).toHaveLength(1);
  return { body: sent[0], result: JSON.parse(out.content[0].text) as Record<string, unknown> };
}

describe("create_occurrence source (OPE-1839)", () => {
  it("daily-discovery is stored as discovery", async () => {
    const { body, result } = await call({
      source_label: "daily-discovery",
      source_url: "https://negunshows.com/houlton",
    });
    expect(body).toEqual({
      series_id: "s1",
      year: 2027,
      source_url: "https://negunshows.com/houlton",
      source_name: "daily-discovery",
      ingestion_method: "discovery",
    });
    expect(result.warnings).toBeUndefined();
  });

  it("with no source fields, sends exactly what it sent before", async () => {
    const { body } = await call({});
    expect(body).toEqual({ series_id: "s1", year: 2027 });
  });

  it("a URL or name without a label does not claim an ingestion method", async () => {
    const { body } = await call({ source_url: "https://a.example/x", source_name: "a.example" });
    expect(body.source_url).toBe("https://a.example/x");
    expect(body.source_name).toBe("a.example");
    expect(body).not.toHaveProperty("ingestion_method");
  });

  it("an explicit source_name is kept while the label still classifies", async () => {
    const { body } = await call({ source_label: "daily-discovery", source_name: "facebook" });
    expect(body.source_name).toBe("facebook");
    expect(body.ingestion_method).toBe("discovery");
  });

  it("an unknown label warns and names the fallback, only when a row was created", async () => {
    const args = { source_label: "carrier-pigeon", source_url: "https://a.example/x" };
    const made = await call(args);
    expect(made.body.ingestion_method).toBe("direct_scrape");
    expect(JSON.stringify(made.result.warnings)).toMatch(/carrier-pigeon.*direct_scrape/);
    const existing = await call(args, { created: false, reason: "occurrence_exists" });
    expect(existing.result.warnings).toBeUndefined();
  });
});
