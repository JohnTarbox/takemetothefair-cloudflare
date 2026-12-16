/**
 * OPE-1823 — create_occurrence must reach the main app over the MAIN_APP service
 * binding. Its public fetch to our own zone returned HTTP 522 from the `mmatf_`
 * token path, so every scripted call failed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CapturingMcpServer } from "./setup-db.js";
import { registerCreateOccurrenceTool } from "../src/tools/admin-create-occurrence.js";

afterEach(() => vi.unstubAllGlobals());

describe("create_occurrence transport", () => {
  it("uses the binding, never the public URL, and passes null image, categories and tags", async () => {
    const publicFetch = vi.fn();
    vi.stubGlobal("fetch", publicFetch);
    const seen: Request[] = [];
    const server = new CapturingMcpServer();
    registerCreateOccurrenceTool(server as never, { userId: "u", role: "ADMIN" } as never, {
      MAIN_APP_URL: "https://meetmeatthefair.com",
      INTERNAL_API_KEY: "k",
      MAIN_APP: {
        fetch: async (req: Request) => {
          seen.push(req);
          return Response.json({ created: true, occurrence_id: "e1", slug: "a-2027", year: 2027 });
        },
      },
    });
    const args = {
      series_id: "s1",
      year: 2027,
      image_url: null,
      categories: ["Festival"],
      tags: ["dates-pending-official"],
    };
    const out = (await server.invoke("create_occurrence", args)) as {
      content: Array<{ text: string }>;
    };
    expect(JSON.parse(out.content[0].text)).toMatchObject({ created: true, slug: "a-2027" });
    expect(publicFetch).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0].url).pathname).toBe("/api/admin/occurrences/create");
    expect(await seen[0].json()).toEqual(args);
  });
});
