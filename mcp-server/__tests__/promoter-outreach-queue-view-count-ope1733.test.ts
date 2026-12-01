import { describe, it, expect } from "vitest";
import { CapturingMcpServer, createTestDb } from "./setup-db.js";
import { registerPromoterOutreachQueueTool } from "../src/tools/admin-promoter-outreach-queue.js";

/**
 * OPE-1733 — the weekly promoter-outreach lane ranks candidates by view_count.
 * Before this field was on the queue row, that lane called
 * get_event_details_admin once per candidate just to read the integer.
 *
 * Each event gets a DIFFERENT view count, so a mapping that returned one
 * event's count on another's row (or a constant default) fails here.
 */
describe("list_promoter_outreach_queue carries view_count (OPE-1733)", () => {
  it("returns each event's own view_count on its row", async () => {
    const { db, raw } = createTestDb();
    raw
      .prepare(
        `INSERT INTO promoters (id, company_name, slug) VALUES ('p-1','Test Promoter','p-1')`
      )
      .run();
    const start = Math.floor(Date.now() / 1000) + 86400 * 30;
    const seeded: Record<string, number> = { "ev-a": 7, "ev-b": 0, "ev-c": 4213 };
    for (const [id, views] of Object.entries(seeded)) {
      raw
        .prepare(
          `INSERT INTO events (id, slug, name, status, promoter_id, start_date, dates_confirmed, lifecycle_status, view_count)
           VALUES (?,?,?,'APPROVED','p-1',?,0,'SCHEDULED',?)`
        )
        .run(id, id, `Event ${id}`, start, views);
    }

    const server = new CapturingMcpServer();
    registerPromoterOutreachQueueTool(server as never, db, {
      userId: "u-admin",
      role: "ADMIN",
    } as never);
    const res = (await server.invoke("list_promoter_outreach_queue", { limit: 50 })) as {
      content: Array<{ text: string }>;
    };
    const out = JSON.parse(res.content[0].text) as {
      queue: Array<{ slug: string; view_count: number }>;
    };

    // Positive landmark: all three seeded events reached the queue, so the
    // per-row assertions below examined three rows, not zero.
    expect(out.queue.map((q) => q.slug).sort()).toEqual(Object.keys(seeded).sort());
    for (const row of out.queue) {
      expect(row.view_count, row.slug).toBe(seeded[row.slug]);
    }
  });
});
