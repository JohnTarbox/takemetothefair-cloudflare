/**
 * OPE-1884 — suggest_event does not create a venue outside New England or from
 * a bare town name. It stores the event venue-less (the existing no-match
 * behaviour) and says why in warnings.venue_not_created.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { CapturingMcpServer, createTestDb, type TestDb } from "./setup-db.js";
import { registerVendorTools } from "../src/tools/vendor.js";
import { events, users, venues } from "../src/schema.js";

let db: TestDb;
let server: CapturingMcpServer;

beforeEach(() => {
  ({ db } = createTestDb());
  server = new CapturingMcpServer();
  db.insert(users).values({ id: "u1", email: "u1@test", role: "USER" }).run();
  registerVendorTools(server as never, db, { userId: "u1", role: "USER" } as never, undefined);
});

async function suggest(name: string, args: Record<string, unknown>) {
  const r = (await server.invoke("suggest_event", {
    name,
    start_date: "2027-03-13",
    end_date: "2027-03-14",
    description: "A show.",
    ...args,
  })) as { isError?: boolean; content: Array<{ text: string }> };
  const [row] = db.select().from(events).where(eq(events.name, name)).all();
  let body: Record<string, any> = {};
  try {
    body = JSON.parse(r.content[0].text);
  } catch {
    /* text response */
  }
  return { isError: !!r.isError, row, body, venueRows: db.select().from(venues).all() };
}

describe("suggest_event — OPE-1884 venue mint policy", () => {
  it("does not create a venue in PA; the event is stored venue-less with the reason", async () => {
    const r = await suggest("Lehigh Valley PET EXPO 2027", {
      venue_name: "The Allentown Agri-Plex",
      venue_city: "Allentown",
      venue_state: "PA",
    });
    expect(r.isError).toBe(false);
    expect(r.venueRows).toHaveLength(0);
    expect(r.row.venueId).toBeNull();
    expect(JSON.stringify(r.body)).toContain("state-outside-new-england");
  });

  it("does not create a venue named only for the town", async () => {
    const r = await suggest("Mystic Winter Market", {
      venue_name: "Mystic",
      venue_city: "Mystic",
      venue_state: "CT",
    });
    expect(r.venueRows).toHaveLength(0);
    expect(r.row.venueId).toBeNull();
    expect(JSON.stringify(r.body)).toContain("name-is-town-name");
  });

  it.each([
    ["Downtown Mystic", "Mystic", "CT"],
    ["Newburyport Community Center", "Newburyport", "MA"],
  ])("still creates %s", async (venue_name, venue_city, venue_state) => {
    const r = await suggest(`Show at ${venue_name}`, { venue_name, venue_city, venue_state });
    expect(r.venueRows).toHaveLength(1);
    expect(r.venueRows[0].name).toBe(venue_name);
    expect(r.row.venueId).toBe(r.venueRows[0].id);
    expect(JSON.stringify(r.body)).not.toContain("venue_not_created");
  });
});
