"use client";

/**
 * OPE-1558 — one screen, no login. See src/lib/list-your-event/payload.ts for
 * why this posts to the existing /api/suggest-event/submit rather than a new
 * writer.
 *
 * Flow: fill → (dedup check) → submit → confirmation. The dedup check is the
 * same `findDuplicate` every other intake uses (via /check-duplicate). On a
 * same-event hit the organizer is NOT dead-ended (OPE-636's lesson): they can
 * open the existing listing, email a correction to it, or say "mine is a
 * different event" and list anyway — the route still records the match as
 * `possible_duplicate_of` for the reviewer, so the escape costs no safety.
 */

import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import Link from "next/link";
import Script from "next/script";
import { AlertTriangle, Check, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EVENT_CATEGORIES, PUBLIC_EVENT_STATUSES } from "@/lib/constants";
import {
  track,
  trackFunnelInteracted,
  trackFunnelView,
  makeSubmitAttemptTracker,
} from "@/lib/analytics";
import {
  EMPTY_LIST_YOUR_EVENT_INPUT,
  LIST_YOUR_EVENT_STATE_OPTIONS,
  buildListYourEventPayload,
  validateListYourEvent,
  type ListYourEventErrors,
  type ListYourEventField,
  type ListYourEventInput,
} from "@/lib/list-your-event/payload";
import {
  LIST_SUBMIT_HELD_EVENT,
  LIST_SUBMIT_OUTCOME_EVENT,
  invalidFields,
  invalidFieldsMessage,
  type ListSubmitOutcome,
} from "@/lib/list-your-event/submit-outcome";

// Turnstile widget types — must stay structurally identical to the copies in
// suggest-event/page.tsx and (auth)/register/page.tsx, or the global
// augmentation conflicts at type-check.
declare global {
  interface Window {
    turnstile?: {
      render: (container: string | HTMLElement, options: TurnstileOptions) => string;
      reset: (widgetId: string) => void;
      remove: (widgetId: string) => void;
      getResponse: (widgetId: string) => string | undefined;
    };
  }
}

interface TurnstileOptions {
  sitekey: string;
  callback?: (token: string) => void;
  "expired-callback"?: () => void;
  "error-callback"?: (error: string) => void;
  // OPE-173 — "invisible" is NOT a valid explicit-render size (Turnstile throws).
  size?: "normal" | "compact" | "flexible";
  theme?: "light" | "dark" | "auto";
}

interface ExistingEvent {
  id: string;
  slug: string;
  name: string;
  startDate: string | null;
  status: string;
}

interface DuplicateResponse {
  success: boolean;
  isDuplicate?: boolean;
  identifiesSameEvent?: boolean;
  /** OPE-477 — dedup stages that could not run; relayed to submit and stored on the event. */
  stagesSkipped?: string[];
  existingEvent?: ExistingEvent;
}

interface SubmitResponse {
  success: boolean;
  error?: string;
  retryAfter?: number;
  event?: { id: string; slug?: string; name: string };
  receiptSent?: boolean;
  /** "occurrence_exists" = this edition was already held, so nothing was stored. */
  routed?: "occurrence" | "occurrence_exists";
}

type Phase = "form" | "duplicate" | "submitting" | "done";

const PUBLIC_STATUSES = new Set<string>(PUBLIC_EVENT_STATUSES);

/**
 * OPE-1977 — how long a press waits for the security check before it gives up
 * and asks the visitor to finish it. A managed check can need a click, so this
 * is generous; nothing typed is lost when it runs out.
 */
export const HOLD_TIMEOUT_MS = 60_000;

const CHECK_PENDING_MESSAGE =
  "Not sent yet. Please finish the security check above, then press List my event again.";
const CHECK_FAILED_MESSAGE =
  "Not sent yet. The security check above didn't load. Refresh the page and try again, or try another browser.";

export function ListEventForm({ defaultState = "" }: { defaultState?: string } = {}) {
  // OPE-1559 — a per-state landing page pre-selects its state.
  const [input, setInput] = useState<ListYourEventInput>({
    ...EMPTY_LIST_YOUR_EVENT_INPUT,
    state: defaultState,
  });
  const [errors, setErrors] = useState<ListYourEventErrors>({});
  const [formError, setFormError] = useState("");
  const [phase, setPhase] = useState<Phase>("form");
  const [duplicate, setDuplicate] = useState<ExistingEvent | null>(null);
  const [result, setResult] = useState<{
    name: string;
    receiptSent: boolean;
    alreadyListed: boolean;
  } | null>(null);

  // Turnstile — the route requires a token from an anonymous caller.
  const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  const [turnstileToken, setTurnstileToken] = useState("");
  // OPE-1845 — "still working" and "will never finish" need different advice.
  const [checkFailed, setCheckFailed] = useState(false);
  const widgetId = useRef<string | null>(null);
  const widgetRef = useRef<HTMLDivElement>(null);

  const removeTurnstile = useCallback(() => {
    if (window.turnstile && widgetId.current) {
      try {
        window.turnstile.remove(widgetId.current);
      } catch {
        // already gone
      }
    }
    widgetId.current = null;
  }, []);

  const initTurnstile = useCallback(() => {
    if (!siteKey || !window.turnstile || !widgetRef.current) return;
    removeTurnstile();
    // OPE-1977 — a new widget means a new check. A token from an earlier
    // widget is either spent or about to expire with nothing to renew it.
    setTurnstileToken("");
    setCheckFailed(false);
    // OPE-173 — no explicit `size`; the sitekey's dashboard mode decides.
    // Caught, as in register/page.tsx (OPE-361 §4): this runs from an effect,
    // where a throw would blank the page via the error boundary. A failed
    // render is reported as a failed check, so a press says so.
    try {
      widgetId.current = window.turnstile.render(widgetRef.current, {
        sitekey: siteKey,
        callback: (t: string) => {
          setTurnstileToken(t);
          setCheckFailed(false);
        },
        "expired-callback": () => setTurnstileToken(""),
        "error-callback": () => {
          setTurnstileToken("");
          setCheckFailed(true);
        },
      });
    } catch (err) {
      console.error("Turnstile render failed; form stays usable", err);
      widgetId.current = null;
      setCheckFailed(true);
    }
  }, [siteKey, removeTurnstile]);

  const resetTurnstile = useCallback(() => {
    if (window.turnstile && widgetId.current) {
      try {
        window.turnstile.reset(widgetId.current);
      } catch {
        // widget gone
      }
    }
    setTurnstileToken("");
  }, []);

  // OPE-1977 — the "done" and "duplicate" screens replace the form, so the
  // widget's element leaves the page with it. Whenever the form comes back, it
  // gets a NEW element, and nothing rendered a check into that one: the script's
  // onLoad has already fired, and a mount-only effect had already run. The form
  // then refused every press with "finish the security check" until a reload.
  // So: render a widget each time the form is on screen (this also covers a
  // script loaded by an earlier client navigation), and remove it when the form
  // leaves. The token is kept on the way out — "Mine is a different event"
  // still needs it — and cleared by the next render.
  const formOnScreen = phase === "form" || phase === "submitting";
  useEffect(() => {
    if (!formOnScreen) return;
    if (window.turnstile) initTurnstile();
    return removeTurnstile;
  }, [formOnScreen, initTurnstile, removeTurnstile]);

  // Funnel step 1, once per mount.
  useEffect(() => {
    trackFunnelView("list");
  }, []);

  // Funnel step 2, latched to first touch (the beacon is rate-limited; see
  // funnel-steps.ts — re-firing per keystroke would drop the steps measured).
  const interacted = useRef(false);
  const markInteracted = useCallback(() => {
    if (interacted.current) return;
    interacted.current = true;
    trackFunnelInteracted("list");
  }, []);
  const trackAttempt = useMemo(() => makeSubmitAttemptTracker("list"), []);

  // OPE-1845 — every press reports how it ended, including the ones refused
  // here in the browser, which no server log can ever see.
  const attempt = useRef(0);
  const reportOutcome = (outcome: ListSubmitOutcome, detail: Record<string, unknown> = {}) =>
    track(LIST_SUBMIT_OUTCOME_EVENT, { attempt: attempt.current, outcome, ...detail });
  const formRef = useRef<HTMLFormElement>(null);

  // OPE-1977 — a press made while the check is still running is held and sent
  // when the token arrives, instead of being refused and forgotten.
  const [held, setHeld] = useState(false);

  const set = (field: ListYourEventField) => (value: string) => {
    markInteracted();
    setInput((prev) => ({ ...prev, [field]: value }));
    if (errors[field]) setErrors((prev) => ({ ...prev, [field]: undefined }));
  };

  const categoryOptions = useMemo(
    () => [
      { value: "", label: "Choose one (optional)" },
      ...[...EVENT_CATEGORIES].sort().map((c) => ({ value: c, label: c })),
    ],
    []
  );

  // OPE-477 — a ref, not state: submit() runs in the same tick as the check
  // that sets it, before a state update would be visible.
  const dedupStagesSkipped = useRef<string[] | null>(null);
  // OPE-1977 — "Mine is a different event" finishes the same press, so its
  // outcome carries the same detail (`held: true`) as the duplicate_shown one.
  const duplicateDetail = useRef<Record<string, unknown>>({});

  const submit = async (detail: Record<string, unknown> = {}) => {
    setPhase("submitting");
    setFormError("");
    try {
      const res = await fetch("/api/suggest-event/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...buildListYourEventPayload(input),
          turnstileToken: turnstileToken || undefined,
          dedupStagesSkipped: dedupStagesSkipped.current ?? undefined,
        }),
      });
      const data = (await res.json()) as SubmitResponse;
      if (!data.success) {
        if (res.status === 429) {
          reportOutcome("rate_limited", detail);
          const minutes = Math.ceil((data.retryAfter || 3600) / 60);
          setFormError(
            `Too many submissions from this connection. Please try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`
          );
        } else {
          reportOutcome("refused", { status: res.status, ...detail });
          setFormError(data.error || "We couldn't save your event. Please try again.");
        }
        resetTurnstile();
        setPhase("form");
        return;
      }
      const alreadyListed = data.routed === "occurrence_exists";
      reportOutcome(alreadyListed ? "already_listed" : "stored", detail);
      setResult({
        name: data.event?.name ?? input.name.trim(),
        receiptSent: !!data.receiptSent,
        alreadyListed,
      });
      setPhase("done");
    } catch {
      reportOutcome("unreachable", detail);
      setFormError("We couldn't reach the server. Check your connection and try again.");
      resetTurnstile();
      setPhase("form");
    }
  };

  /** Dedup check, then submit. Only called with a token in hand (or no sitekey). */
  const send = async (detail: Record<string, unknown> = {}) => {
    setPhase("submitting");
    setFormError("");
    const payload = buildListYourEventPayload(input);
    try {
      dedupStagesSkipped.current = null;
      const res = await fetch("/api/suggest-event/check-duplicate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: payload.name,
          startDate: payload.startDate,
          venueName: payload.venueName,
          venueCity: payload.venueCity,
          venueState: payload.venueState,
          sourceUrl: payload.sourceUrl ?? null,
        }),
      });
      const dup = (await res.json()) as DuplicateResponse;
      dedupStagesSkipped.current =
        dup.success && Array.isArray(dup.stagesSkipped) ? dup.stagesSkipped : null;
      // OPE-454 — gate on identifiesSameEvent, not isDuplicate: a series URL
      // match means "same organizer page", not "same event".
      if (dup.success && dup.isDuplicate && dup.identifiesSameEvent && dup.existingEvent) {
        reportOutcome("duplicate_shown", detail);
        duplicateDetail.current = detail;
        setDuplicate(dup.existingEvent);
        setPhase("duplicate");
        return;
      }
    } catch {
      // A dedup outage must not cost the organizer their listing. The submit
      // route runs its own duplicate detection and flags the row for review.
    }
    await submit(detail);
  };

  /** Validates what is on screen now; on failure reports it and points at it. */
  const fieldsValid = (detail: Record<string, unknown> = {}) => {
    const v = validateListYourEvent(input);
    setErrors(v);
    const bad = invalidFields(v);
    if (bad.length === 0) return true;
    reportOutcome("invalid_fields", { fields: bad, ...detail });
    setFormError(invalidFieldsMessage(v));
    // Synchronous, inside the tap: iOS ignores focus() outside a user gesture.
    const first = formRef.current?.elements.namedItem(bad[0]);
    if (first instanceof HTMLElement) {
      first.focus({ preventScroll: true });
      first.scrollIntoView?.({ block: "center" });
    }
    return false;
  };

  // The held press ends exactly one way: sent when the token arrives, or
  // released with the reason when the check fails or runs out of time. Its
  // final outcome carries `held: true`, so held presses can be counted.
  const releaseHeld = useEffectEvent((how: "token" | "failed" | "timeout") => {
    setHeld(false);
    if (how === "failed") {
      reportOutcome("check_incomplete", { check: "failed", held: true });
      setFormError(CHECK_FAILED_MESSAGE);
      return;
    }
    if (how === "timeout") {
      reportOutcome("check_incomplete", { check: "pending", held: true });
      setFormError(CHECK_PENDING_MESSAGE);
      return;
    }
    // Re-validate: the fields stay editable while the press waits.
    if (!fieldsValid({ held: true })) return;
    void send({ held: true });
  });
  useEffect(() => {
    if (!held) return;
    if (turnstileToken) return releaseHeld("token");
    if (checkFailed) return releaseHeld("failed");
    const t = setTimeout(() => releaseHeld("timeout"), HOLD_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [held, turnstileToken, checkFailed]);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Funnel step 3 on the ATTEMPT, before any validation or POST (OPE-364
    // rework), and markInteracted first so submitted ≤ interacted by
    // construction.
    markInteracted();
    attempt.current = trackAttempt();

    if (!fieldsValid()) return;
    if (siteKey && !turnstileToken) {
      if (checkFailed) {
        reportOutcome("check_incomplete", { check: "failed" });
        setFormError(CHECK_FAILED_MESSAGE);
        return;
      }
      // Still running: hold the press. The effect below sends it.
      track(LIST_SUBMIT_HELD_EVENT, { attempt: attempt.current });
      setFormError("");
      setHeld(true);
      return;
    }
    await send();
  };

  if (phase === "done" && result) {
    return (
      <div className="rounded-lg border border-border bg-card p-6" role="status">
        <div className="flex items-center gap-2 text-lg font-semibold text-foreground">
          <Check className="h-5 w-5 text-green-600" aria-hidden />
          {result.alreadyListed ? (
            <>We already have {result.name}.</>
          ) : (
            <>Thanks — we&apos;ve got {result.name}.</>
          )}
        </div>
        <p className="mt-3 text-foreground">
          {result.alreadyListed ? (
            <>It&apos;s already in our system for that year, so we didn&apos;t add it again.</>
          ) : (
            <>
              Every listing is checked by a person before it goes live on the site, so it won&apos;t
              show up right away.
            </>
          )}
        </p>
        {result.receiptSent ? (
          <p className="mt-3 text-foreground">
            We&apos;ve emailed a receipt to <strong>{input.email.trim()}</strong>. If anything needs
            changing, reply to that email and it will reach us.
          </p>
        ) : (
          <p className="mt-3 text-foreground">
            If anything needs changing, email{" "}
            <a className="text-royal hover:underline" href="mailto:corrections@meetmeatthefair.com">
              corrections@meetmeatthefair.com
            </a>{" "}
            with the event name.
          </p>
        )}
        <div className="mt-6 flex flex-wrap gap-3">
          <Button
            type="button"
            onClick={() => {
              setInput((prev) => ({
                ...EMPTY_LIST_YOUR_EVENT_INPUT,
                state: defaultState,
                email: prev.email,
              }));
              setResult(null);
              setDuplicate(null);
              resetTurnstile();
              setPhase("form");
            }}
          >
            List another event
          </Button>
          <Link
            href="/events"
            className="inline-flex items-center rounded-lg border border-border px-4 py-2 text-sm"
          >
            Browse events
          </Link>
        </div>
      </div>
    );
  }

  if (phase === "duplicate" && duplicate) {
    const isPublic = PUBLIC_STATUSES.has(duplicate.status);
    const correctionHref = `mailto:corrections@meetmeatthefair.com?subject=${encodeURIComponent(
      `Correction: ${duplicate.name}`
    )}`;
    return (
      <div className="rounded-lg border border-amber-300 bg-amber-50 p-6 text-amber-950">
        <div className="flex items-center gap-2 text-lg font-semibold">
          <AlertTriangle className="h-5 w-5" aria-hidden />
          We may already have this one
        </div>
        <p className="mt-3">
          <strong>{duplicate.name}</strong>
          {duplicate.startDate ? ` (${duplicate.startDate.slice(0, 10)})` : ""}{" "}
          {isPublic ? "is already listed." : "has already been sent in and is waiting for review."}
        </p>
        <p className="mt-2">
          If it&apos;s yours and something is wrong or missing, the quickest fix is to tell us what
          to change.
        </p>
        <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:flex-wrap">
          {isPublic && (
            <Link
              href={`/events/${duplicate.slug}`}
              className="inline-flex items-center justify-center rounded-lg border border-amber-400 bg-white px-4 py-2 text-sm"
            >
              View the listing
            </Link>
          )}
          <a
            href={correctionHref}
            className="inline-flex items-center justify-center rounded-lg border border-amber-400 bg-white px-4 py-2 text-sm"
          >
            Send a correction
          </a>
          <Button
            type="button"
            variant="outline"
            onClick={() => void submit(duplicateDetail.current)}
          >
            Mine is a different event — list it
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setDuplicate(null);
              setPhase("form");
            }}
          >
            Back to the form
          </Button>
        </div>
      </div>
    );
  }

  const busy = phase === "submitting";

  return (
    <form
      ref={formRef}
      onSubmit={onSubmit}
      onFocus={markInteracted}
      noValidate
      className="space-y-4"
    >
      {siteKey && (
        <Script
          src="https://challenges.cloudflare.com/turnstile/v0/api.js"
          strategy="afterInteractive"
          onLoad={initTurnstile}
          onError={() => setCheckFailed(true)}
        />
      )}

      <Input
        label="Event name"
        name="name"
        required
        autoComplete="off"
        placeholder="e.g. Hollis Elementary PTG Holiday Craft Fair"
        value={input.name}
        onChange={(e) => set("name")(e.target.value)}
        error={errors.name}
      />

      <div className="grid grid-cols-2 gap-3">
        <Input
          label="First day"
          name="startDate"
          type="date"
          required
          value={input.startDate}
          onChange={(e) => set("startDate")(e.target.value)}
          error={errors.startDate}
        />
        <Input
          label="Last day (if more than one)"
          name="endDate"
          type="date"
          min={input.startDate || undefined}
          value={input.endDate}
          onChange={(e) => set("endDate")(e.target.value)}
          error={errors.endDate}
        />
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Input
          label="Town"
          name="town"
          required
          autoComplete="address-level2"
          value={input.town}
          onChange={(e) => set("town")(e.target.value)}
          error={errors.town}
        />
        <Select
          label="State"
          name="state"
          required
          value={input.state}
          onChange={(e) => set("state")(e.target.value)}
          error={errors.state}
          options={[{ value: "", label: "Choose…" }, ...LIST_YOUR_EVENT_STATE_OPTIONS]}
        />
      </div>

      <Input
        label="Venue (optional)"
        name="venueName"
        placeholder="e.g. Town Hall, a school, a fairground"
        value={input.venueName}
        onChange={(e) => set("venueName")(e.target.value)}
        error={errors.venueName}
      />

      <Select
        label="Type of event (optional)"
        name="category"
        value={input.category}
        onChange={(e) => set("category")(e.target.value)}
        options={categoryOptions}
      />

      <Input
        label="Event website or Facebook page (optional)"
        name="website"
        inputMode="url"
        autoComplete="url"
        placeholder="example.com"
        value={input.website}
        onChange={(e) => set("website")(e.target.value)}
        error={errors.website}
      />

      <Input
        label="Your email"
        name="email"
        type="email"
        required
        autoComplete="email"
        value={input.email}
        onChange={(e) => set("email")(e.target.value)}
        error={errors.email}
        aria-describedby="email-use"
      />
      <p id="email-use" className="-mt-2 text-sm text-muted-foreground">
        Only used to reach you about this listing. Not shown on the site.
      </p>

      <div ref={widgetRef} className="flex justify-center" />

      {formError && (
        <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">
          {formError}
        </p>
      )}

      {held && (
        <p role="status" className="rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-900">
          Your event will be sent as soon as the security check above finishes.
        </p>
      )}

      <Button type="submit" className="w-full" disabled={busy || held}>
        {busy ? (
          <>
            <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
            Sending…
          </>
        ) : held ? (
          <>
            <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
            Waiting for the security check…
          </>
        ) : (
          "List my event — free"
        )}
      </Button>
      <p className="text-center text-sm text-muted-foreground">
        No account needed. A person reviews every listing before it goes live.
      </p>
    </form>
  );
}
