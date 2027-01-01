export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { eq } from "drizzle-orm";
import { getCloudflareDb, getCloudflareEnv } from "@/lib/cloudflare";
import { events, adminActions } from "@/lib/db/schema";
import {
  validateLifecycleTransition,
  noOpRescheduleReason,
  swapDatesForLifecycle,
  isPublicLifecycle,
  type EventLifecycle,
} from "@/lib/event-lifecycle";
import { eventLifecycleUpdateSchema, validateRequestBody } from "@/lib/validations";
import { pingIndexNow, indexNowUrlFor } from "@/lib/indexnow";
import { logError } from "@/lib/logger";
import { normalizeEventDate } from "@/lib/event-dates";
import { rescheduledDatesConfirmed } from "@/lib/events/reschedule-dates-confirmed";

interface Params {
  params: Promise<{ id: string }>;
}

/**
 * PATCH /api/admin/events/[id]/lifecycle
 *
 * Transitions an event's lifecycle_status with full bookkeeping:
 *   - validates transition against LIFECYCLE_TRANSITIONS
 *   - writes lifecycle_status, lifecycle_status_changed_at, lifecycle_reason
 *   - swaps dates for RESCHEDULED (current → previous, new → current)
 *     and POSTPONED (current → previous, dates → null)
 *   - logs an admin_actions row keyed `event.lifecycle_change` with the
 *     previous + new lifecycle, reason, and slug (matches the pattern used by
 *     the MCP server's update_event_status transition logging)
 *   - fires IndexNow when public visibility is affected (a transition that
 *     crosses the isPublicLifecycle() boundary either direction)
 *
 * Auth: admin session only. (X-Internal-Key is intentionally not accepted
 * here — lifecycle is a deliberate human/admin decision, not a sweep.)
 */
export async function PATCH(request: NextRequest, { params }: Params) {
  const session = await auth();
  if (!session || session.user.role !== "ADMIN") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;

  const parsed = await validateRequestBody(request, eventLifecycleUpdateSchema);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error, issues: parsed.issues }, { status: 400 });
  }
  const {
    new_lifecycle,
    reason,
    new_start_date,
    new_end_date,
    previous_start_date,
    previous_end_date,
  } = parsed.data;

  const db = getCloudflareDb();
  try {
    const [current] = await db
      .select({
        id: events.id,
        slug: events.slug,
        lifecycleStatus: events.lifecycleStatus,
        // OPE-487 — needed for the terminal-correction check below.
        lifecycleStatusChangedAt: events.lifecycleStatusChangedAt,
        // OPE-1099 — tells a calendar-inferred OCCURRED from an observed one.
        lifecycleReason: events.lifecycleReason,
        startDate: events.startDate,
        endDate: events.endDate,
      })
      .from(events)
      .where(eq(events.id, id))
      .limit(1);
    if (!current) {
      return NextResponse.json({ error: "Event not found" }, { status: 404 });
    }

    const from = current.lifecycleStatus as EventLifecycle;
    const to = new_lifecycle as EventLifecycle;

    // OPE-487 — passing the row's own facts enables the terminal-correction
    // escape: a terminal value that was NEVER transitioned (NULL changed_at) on
    // an event that has not happened yet (future start_date) can be corrected to
    // a non-terminal state. Both conditions are required; see the constants
    // definition for why the NULL check alone would open 191 legitimately-past
    // rows to resurrection.
    const check = validateLifecycleTransition(from, to, {
      lifecycleStatusChangedAt: current.lifecycleStatusChangedAt ?? null,
      lifecycleReason: current.lifecycleReason ?? null,
      startDate: current.startDate ?? null,
      // OPE-1218 — an inferred OCCURRED opens to RESCHEDULED only onto a future date.
      newStartDate:
        to === "RESCHEDULED" && new_start_date ? normalizeEventDate(new_start_date) : null,
    });
    if (!check.ok) {
      return NextResponse.json(
        {
          error: "invalid_transition",
          message: check.reason,
          from,
          to,
          allowed: check.allowed,
          // OPE-675 — see the MCP tool: the route, plus what taking it costs.
          ...(check.route ? { route: check.route } : {}),
          ...(check.hint ? { hint: check.hint } : {}),
        },
        { status: 400 }
      );
    }

    // OPE-1219 — same refusal as the MCP tool: a reschedule onto the row's own
    // current start would record the new date as previous.
    if (to === "RESCHEDULED") {
      const noOp = noOpRescheduleReason({
        currentStartDate: current.startDate ?? null,
        newStartDate: new_start_date ? normalizeEventDate(new_start_date) : null,
        previousSupplied: Boolean(previous_start_date),
      });
      if (noOp) {
        return NextResponse.json(
          { error: "noop_reschedule", message: noOp, from, to },
          { status: 400 }
        );
      }
    }
    // An explicit previous pair wins over the row's current dates (OPE-1218 parity).
    const suppliedPrevStart = previous_start_date ? normalizeEventDate(previous_start_date) : null;
    const suppliedPrevEnd = previous_start_date
      ? normalizeEventDate(previous_end_date ?? previous_start_date)
      : null;

    // Compute date updates for RESCHEDULED / POSTPONED.
    let dateUpdate: {
      startDate?: Date | null;
      endDate?: Date | null;
      previousStartDate?: Date | null;
      previousEndDate?: Date | null;
      datesConfirmed?: boolean;
    } = {};
    // OPE-2024 — the gate's warning, returned to the caller when it wrote false.
    let datesConfirmedWarning: string | undefined;
    if (to === "RESCHEDULED") {
      const swap = swapDatesForLifecycle(
        { startDate: current.startDate ?? null, endDate: current.endDate ?? null },
        {
          // OPE-482: a rescheduled date arrives as a bare YYYY-MM-DD; raw
          // `new Date()` anchors it at midnight UTC, which renders a day early.
          startDate: normalizeEventDate(new_start_date),
          endDate: normalizeEventDate(new_end_date),
        }
      );
      dateUpdate = {
        startDate: swap.startDate,
        endDate: swap.endDate,
        previousStartDate: suppliedPrevStart ?? swap.previousStartDate,
        previousEndDate: suppliedPrevEnd ?? swap.previousEndDate,
        // OPE-2024 — TRUE only when a qualifying citation carries the new date.
        datesConfirmed: false,
      };
      const gate = await rescheduledDatesConfirmed(db, id, swap.startDate ?? null);
      dateUpdate.datesConfirmed = gate.value;
      datesConfirmedWarning = gate.warning;
    } else if (to === "POSTPONED") {
      // Postpone: save current dates as previous, clear current dates.
      // datesConfirmed → false signals "we don't know when this will be" to
      // the rest of the rendering pipeline.
      dateUpdate = {
        startDate: null,
        endDate: null,
        previousStartDate: suppliedPrevStart ?? current.startDate ?? null,
        previousEndDate: suppliedPrevEnd ?? current.endDate ?? null,
        datesConfirmed: false,
      };
    }

    const now = new Date();
    await db
      .update(events)
      .set({
        lifecycleStatus: to,
        lifecycleStatusChangedAt: now,
        lifecycleReason: reason ?? null,
        updatedAt: now,
        ...dateUpdate,
      })
      .where(eq(events.id, id));

    await db.insert(adminActions).values({
      action: "event.lifecycle_change",
      actorUserId: session.user.id,
      targetType: "event",
      targetId: id,
      payloadJson: JSON.stringify({
        previous_lifecycle: from,
        new_lifecycle: to,
        reason: reason ?? null,
        slug: current.slug,
      }),
      createdAt: now,
    });

    // IndexNow on public-visibility boundary crossings. Both directions
    // matter — going private (→ CANCELLED) should remove from index; going
    // public again (CANCELLED → SCHEDULED) should re-submit.
    if (isPublicLifecycle(from) !== isPublicLifecycle(to)) {
      const env = getCloudflareEnv();
      await pingIndexNow(
        db,
        indexNowUrlFor("events", current.slug),
        env,
        `event-lifecycle-${to.toLowerCase()}`
      );
    }

    return NextResponse.json({
      success: true,
      from,
      to,
      ...(datesConfirmedWarning ? { warnings: { dates_confirmed: datesConfirmedWarning } } : {}),
    });
  } catch (error) {
    await logError(db, {
      message: "Failed to update event lifecycle",
      error,
      source: "api/admin/events/[id]/lifecycle",
      request,
    });
    return NextResponse.json({ error: "Failed to update lifecycle" }, { status: 500 });
  }
}
