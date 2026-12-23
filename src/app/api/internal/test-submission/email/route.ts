export const dynamic = "force-dynamic";
/**
 * OPE-1625 piece 3 — `POST /api/internal/test-submission/email`
 * `{ events: [{ kind: "flyer" | "page" | "email", sourceUrl?, event }] }`.
 *
 * Called only by the MCP Worker's inbound workflow for a `[TEST]` email to
 * submit@ (internal key). Returns one report per event, in the same shape as
 * every other test channel, and writes nothing but the piece-4
 * `test_submission_runs` note (channel `email`; no address, no contents).
 */
import { NextResponse } from "next/server";
import { withInternalKey } from "@/lib/api/with-auth";
import { assessFormFields } from "@/lib/test-submission/engine";
import {
  SOURCE_LABEL_FOR_KIND,
  emailTestBodySchema,
  extractedToCells,
} from "@/lib/test-submission/email-assess";
import { readOnlyDb } from "@/lib/test-submission/read-only-db";
import { recordTestRun } from "@/lib/test-submission/record-run";
import type { ItemReport } from "@/lib/test-submission/types";

export const POST = withInternalKey(
  { source: "test-submission-email" },
  async ({ request, db }) => {
    const parsed = emailTestBodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success)
      return NextResponse.json(
        { error: "invalid body", issues: parsed.error.issues.slice(0, 5) },
        { status: 400 }
      );

    const now = new Date();
    const ro = readOnlyDb(db);
    const items: ItemReport[] = [];
    for (const { kind, sourceUrl, event } of parsed.data.events) {
      items.push(
        await assessFormFields(ro, extractedToCells(event, sourceUrl), {
          now,
          source: SOURCE_LABEL_FOR_KIND[kind],
        })
      );
    }
    // The engine above only ever saw the read-only handle.
    await recordTestRun(db, "email", items, {
      sourceUrl: parsed.data.events.find((e) => e.sourceUrl)?.sourceUrl ?? null,
    });
    return NextResponse.json(
      { dry_run: true, items },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
);
