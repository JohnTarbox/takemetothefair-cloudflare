export const dynamic = "force-dynamic";
import { NextResponse } from "next/server";
import { isAuthorized } from "@/lib/api-auth";
import { getCloudflareDb, getCloudflareEnv } from "@/lib/cloudflare";
import {
  AI_REFERRAL_DEFAULT_MONTHS,
  AI_REFERRAL_MAX_MONTHS,
  loadAiReferralReport,
} from "@/lib/analytics/ai-referrals-read";

/**
 * GET /api/admin/analytics/ai-referrals
 * OPE-1938 — monthly visitors (GA4) and outbound clicks (D1) whose traffic
 * source is an AI assistant (ChatGPT, Perplexity, Gemini, Copilot, Claude).
 *
 * Query params:
 *   months  - calendar months to return, newest last (default 6, max 24)
 *   refresh - "1"/"true" bypasses the 10-minute GA4 cache
 *
 * Response: { success: true, data: AiReferralReport }. A GA4 failure does not
 * fail the request: visitors come back null and `data.ga4Error` says why.
 * Auth: admin session OR X-Internal-Key header (MCP server).
 */
export async function GET(request: Request) {
  if (!(await isAuthorized(request))) {
    return NextResponse.json(
      { success: false, error: "unauthorized", message: "Admin access required" },
      { status: 401 }
    );
  }

  const url = new URL(request.url);
  const monthsRaw = parseInt(url.searchParams.get("months") ?? "", 10);
  const months = Number.isFinite(monthsRaw)
    ? Math.min(Math.max(monthsRaw, 1), AI_REFERRAL_MAX_MONTHS)
    : AI_REFERRAL_DEFAULT_MONTHS;
  const refreshParam = url.searchParams.get("refresh");
  const skipCache = refreshParam === "1" || refreshParam === "true";

  try {
    const data = await loadAiReferralReport(getCloudflareDb(), getCloudflareEnv(), {
      months,
      skipCache,
    });
    return NextResponse.json({ success: true, data });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: "unknown", message }, { status: 500 });
  }
}
