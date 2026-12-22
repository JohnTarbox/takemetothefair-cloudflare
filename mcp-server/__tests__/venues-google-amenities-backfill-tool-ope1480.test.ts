/**
 * OPE-1480 — `venues_google_amenities_backfill` proxies to the main-app route
 * and is a DRY RUN unless the caller says otherwise. A real run is billed Places
 * calls, so the default is the thing worth pinning.
 */
import { describe, expect, it } from "vitest";
import { CapturingMcpServer } from "./setup-db.js";
import { registerVenuesGoogleAmenitiesBackfillTool } from "../src/tools/venues-google-amenities-backfill.js";

const ADMIN = { userId: "u-admin", role: "ADMIN" as const };

function harness() {
  const sent: { url: string; body: Record<string, unknown>; key: string | null }[] = [];
  const env = {
    MAIN_APP_URL: "https://main.test",
    INTERNAL_API_KEY: "k",
    MAIN_APP: {
      fetch: (async (req: Request) => {
        sent.push({
          url: req.url,
          body: JSON.parse(await req.text()),
          key: req.headers.get("X-Internal-Key"),
        });
        return new Response(JSON.stringify({ dry_run: true, candidates: 3, next_after: null }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    },
  };
  const server = new CapturingMcpServer();
  registerVenuesGoogleAmenitiesBackfillTool(server as never, ADMIN as never, env);
  return { server, sent };
}

describe("venues_google_amenities_backfill (OPE-1480)", () => {
  it("defaults to a dry run and forwards scope over the internal key", async () => {
    const { server, sent } = harness();
    await server.handlers.get("venues_google_amenities_backfill")!({ scope: "upcoming" });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://main.test/api/admin/venues/google-amenities-backfill");
    expect(sent[0].body).toMatchObject({ dry_run: true, scope: "upcoming" });
    expect(sent[0].key).toBeTruthy();
  });

  it("only a literal dry_run:false makes a real run", async () => {
    const { server, sent } = harness();
    await server.handlers.get("venues_google_amenities_backfill")!({
      dry_run: false,
      scope: "upcoming",
      after: "v-9",
    });
    expect(sent[0].body).toMatchObject({ dry_run: false, scope: "upcoming", after: "v-9" });
  });

  it("is not registered for non-admins", () => {
    const server = new CapturingMcpServer();
    registerVenuesGoogleAmenitiesBackfillTool(
      server as never,
      { userId: "u", role: "VENDOR" } as never,
      {}
    );
    expect(server.handlers.has("venues_google_amenities_backfill")).toBe(false);
  });
});
