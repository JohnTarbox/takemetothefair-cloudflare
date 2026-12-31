"use client";

import { useState, useRef, useCallback, useEffect, useMemo } from "react";
import Link from "next/link";
import Script from "next/script";
import {
  ArrowLeft,
  Link2,
  Loader2,
  Check,
  AlertCircle,
  ExternalLink,
  Calendar,
  MapPin,
  DollarSign,
  ChevronRight,
  ChevronLeft,
  Sparkles,
  Mail,
  AlertTriangle,
  Clock,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  PreviewButton,
  PreviewPanel,
  usePreview,
} from "@/components/test-submission/preview-button";
import { PREFILL_BUTTON } from "@/components/test-submission/prefill-box";
import { suggestFormToFields } from "@/lib/test-submission/form-fields";
import { PREFILL_SOURCE_LABEL } from "@/lib/test-submission/prefill";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DailyScheduleInput, type EventDayInput } from "@/components/events/DailyScheduleInput";
import { singleDayHours } from "@/lib/url-import/single-day-hours";
import {
  trackEvent,
  trackFormSubmit,
  trackFunnelView,
  trackFunnelInteracted,
  makeSubmitAttemptTracker,
} from "@/lib/analytics";
import type { ExtractedEventData, FieldConfidence } from "@/lib/url-import/types";

type WizardStep =
  | "url-input"
  | "fetching"
  | "extracting"
  | "duplicate-check"
  | "venue-match"
  | "review"
  | "submitting"
  | "success";

// API response types
interface FetchResponse {
  success: boolean;
  content?: string;
  title?: string;
  description?: string;
  ogImage?: string;
  jsonLd?: Record<string, unknown>;
  error?: string;
  retryAfter?: number;
}

interface ExtractResponse {
  success: boolean;
  extracted?: ExtractedEventData;
  confidence?: FieldConfidence;
  error?: string;
}

interface DuplicateCheckResponse {
  success: boolean;
  isDuplicate?: boolean;
  matchType?: "exact_url" | "series_url" | "similar_name_date";
  /**
   * OPE-454 — false when the match only means "same source page" (an
   * organizer's /shows URL listing every edition). Gate the duplicate warning
   * on THIS, not on `isDuplicate`, or a submitter adding next year's edition
   * is told their event already exists.
   */
  identifiesSameEvent?: boolean;
  /** OPE-477 — dedup stages that could not run; relayed to submit and stored on the event. */
  stagesSkipped?: string[];
  similarity?: number;
  existingEvent?: {
    id: string;
    slug: string;
    name: string;
    startDate: Date | null;
    status: string;
  };
  error?: string;
}

interface SubmitResponse {
  success: boolean;
  event?: { id: string; slug: string; name: string };
  error?: string;
  retryAfter?: number;
}

// Turnstile widget types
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
  // OPE-173 — "invisible" is NOT a valid explicit-render size (Turnstile throws);
  // invisible/managed behavior is set on the sitekey in the Cloudflare dashboard.
  size?: "normal" | "compact" | "flexible";
  theme?: "light" | "dark" | "auto";
}

interface MatchedVenue {
  id: string;
  name: string;
  slug: string;
  city: string | null;
  state: string | null;
  address?: string | null;
  confidence: number;
}

interface VenueMatchResponse {
  success: boolean;
  matchFound?: boolean;
  bestMatch?: MatchedVenue;
  alternatives?: MatchedVenue[];
  error?: string;
}

export default function SuggestEventPage() {
  // Wizard state
  const [step, setStep] = useState<WizardStep>("url-input");
  const [error, setError] = useState("");

  // URL input state
  const [url, setUrl] = useState("");
  const [manualPaste, setManualPaste] = useState(false);
  const [pastedContent, setPastedContent] = useState("");
  const [flyer, setFlyer] = useState<File | null>(null);
  // What the flyer said, kept to tag the fields still holding it.
  const [flyerData, setFlyerData] = useState<ExtractedEventData | null>(null);

  // Fetched content state
  const [fetchedContent, setFetchedContent] = useState("");
  const [fetchedJsonLd, setFetchedJsonLd] = useState<Record<string, unknown> | null>(null);

  // Extracted data state
  const [extractedData, setExtractedData] = useState<ExtractedEventData>({
    name: null,
    description: null,
    startDate: null,
    endDate: null,
    startTime: null,
    endTime: null,
    hoursVaryByDay: false,
    hoursNotes: null,
    specificDates: null,
    venueName: null,
    venueAddress: null,
    venueCity: null,
    venueState: null,
    isStatewide: false,
    stateCode: null,
    ticketUrl: null,
    ticketPriceMin: null,
    ticketPriceMax: null,
    imageUrl: null,
    categories: null,
    vendorFeeMin: null,
    vendorFeeMax: null,
    vendorFeeNotes: null,
    indoorOutdoor: null,
    estimatedAttendance: null,
    applicationUrl: null,
    walkInsAllowed: null,
  });
  const [confidence, setConfidence] = useState<FieldConfidence>({});
  const [eventDays, setEventDays] = useState<EventDayInput[]>([]);

  // Duplicate check state
  const [duplicateEvent, setDuplicateEvent] = useState<
    DuplicateCheckResponse["existingEvent"] | null
  >(null);
  const [duplicateMatchType, setDuplicateMatchType] = useState<string | null>(null);
  // OPE-477 — null until a duplicate check answered (stored as "no check on record").
  const [dedupStagesSkipped, setDedupStagesSkipped] = useState<string[] | null>(null);

  // Venue match state
  const [matchedVenue, setMatchedVenue] = useState<MatchedVenue | null>(null);
  const [alternativeVenues, setAlternativeVenues] = useState<MatchedVenue[]>([]);
  const [confirmedVenueId, setConfirmedVenueId] = useState<string | null>(null);

  // User input state
  const [suggesterEmail, setSuggesterEmail] = useState("");

  // Success state
  const [createdEvent, setCreatedEvent] = useState<{
    id: string;
    slug: string;
    name: string;
  } | null>(null);

  // Turnstile state
  const [turnstileToken, setTurnstileToken] = useState<string>("");
  const [_turnstileReady, setTurnstileReady] = useState(false);
  const turnstileWidgetId = useRef<string | null>(null);
  const turnstileContainerRef = useRef<HTMLDivElement>(null);

  // Get the Turnstile site key from environment
  const turnstileSiteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;

  // OPE-364 — funnel step 1. Once per mount; `submit_view` vs
  // `submit_form_interacted` is the "did anyone who landed here manage to touch
  // the form" ratio that a views-and-conversions funnel cannot express.
  useEffect(() => {
    trackFunnelView("submit");
  }, []);

  // OPE-364 — funnel step 2, latched to first touch. A ref rather than state:
  // latching must not re-render a wizard mid-typing, and the beacon is rate
  // limited to 60/hour per anonymous client, so re-firing would drop the very
  // steps being measured.
  const interactionTracked = useRef(false);
  const trackSubmitAttempt = useMemo(() => makeSubmitAttemptTracker("submit"), []);
  const markInteracted = useCallback(() => {
    if (interactionTracked.current) return;
    interactionTracked.current = true;
    trackFunnelInteracted("submit");
  }, []);

  // Initialize Turnstile widget
  const initTurnstile = useCallback(() => {
    if (!turnstileSiteKey || !window.turnstile || !turnstileContainerRef.current) {
      return;
    }

    // Remove existing widget if any
    if (turnstileWidgetId.current) {
      try {
        window.turnstile.remove(turnstileWidgetId.current);
      } catch {
        // Widget might already be removed
      }
    }

    // OPE-173 — render with the sitekey's own widget mode (no explicit `size`;
    // "invisible" is invalid here and throws on init).
    // OPE-1978 — caught, as in register/page.tsx (OPE-361 §4): the mount
    // effect below runs this inside React, where a throw (OPE-173 is a real
    // instance) would blank the page via the error boundary. Uncaught, the
    // form stays usable but tokenless and the server refuses with a message.
    try {
      turnstileWidgetId.current = window.turnstile.render(turnstileContainerRef.current, {
        sitekey: turnstileSiteKey,
        callback: (token: string) => {
          setTurnstileToken(token);
        },
        "expired-callback": () => {
          setTurnstileToken("");
        },
        "error-callback": () => {
          setTurnstileToken("");
        },
      });
    } catch (err) {
      console.error("Turnstile render failed; form stays usable", err);
      turnstileWidgetId.current = null;
    }

    setTurnstileReady(true);
  }, [turnstileSiteKey]);

  // OPE-1978 — arriving by in-app navigation after another page loaded the
  // script: next/script does not call onLoad again for a loaded script, so
  // render here. Same guard as register/page.tsx.
  useEffect(() => {
    if (window.turnstile && turnstileSiteKey && !turnstileWidgetId.current) {
      initTurnstile();
    }
  }, [initTurnstile, turnstileSiteKey]);

  // Reset Turnstile after submission
  const resetTurnstile = useCallback(() => {
    if (window.turnstile && turnstileWidgetId.current) {
      try {
        window.turnstile.reset(turnstileWidgetId.current);
      } catch {
        // Widget might not exist
      }
    }
    setTurnstileToken("");
  }, []);

  // URL validation
  const isValidUrl = (urlString: string): boolean => {
    try {
      const parsed = new URL(urlString);
      return ["http:", "https:"].includes(parsed.protocol);
    } catch {
      return false;
    }
  };

  // Step: Fetch URL
  const handleFetch = async () => {
    if (!manualPaste && !isValidUrl(url)) {
      setError("Please enter a valid URL");
      return;
    }

    setError("");
    setFlyerData(null);

    if (manualPaste) {
      if (!pastedContent.trim()) {
        setError("Please paste some content");
        return;
      }
      setFetchedContent(pastedContent);
      setStep("extracting");
      await handleExtract(pastedContent);
      return;
    }

    setStep("fetching");

    try {
      const res = await fetch(`/api/suggest-event/fetch?url=${encodeURIComponent(url)}`);
      const data = (await res.json()) as FetchResponse;

      if (!data.success) {
        // Handle rate limiting
        if (res.status === 429) {
          const retryAfter = data.retryAfter || 3600;
          const minutes = Math.ceil(retryAfter / 60);
          setError(
            `Too many requests. Please try again in ${minutes} minute${minutes > 1 ? "s" : ""}.`
          );
        } else {
          setError(data.error || "Failed to fetch page");
        }
        setStep("url-input");
        return;
      }

      setFetchedContent(data.content || "");
      setFetchedJsonLd(data.jsonLd || null);

      setStep("extracting");
      await handleExtract(data.content || "", {
        title: data.title,
        description: data.description,
        ogImage: data.ogImage,
        jsonLd: data.jsonLd,
      });
    } catch {
      setError("Failed to fetch page. Try pasting the content manually.");
      setStep("url-input");
    }
  };

  // OPE-1625 (John, 2026-12-23) — start from a flyer photo or PDF. The prefill
  // endpoint reads it (dry run, saves nothing); from there the wizard is the
  // same as for a link: duplicate check, venue match, review.
  const handleFlyer = async () => {
    if (!flyer) return;
    const body = new FormData();
    body.append("file", flyer);
    // A flyer has no source page: drop anything left from a link or a paste.
    setUrl("");
    setPastedContent("");
    setFetchedContent("");
    setFetchedJsonLd(null);
    setConfidence({});
    setConfirmedVenueId(null);
    setError("");
    setStep("extracting");
    // The file input remounts empty when this step comes back.
    setFlyer(null);
    try {
      const res = await fetch("/api/v1/prefill-event", { method: "POST", body });
      const data = (await res.json()) as {
        extracted?: ExtractedEventData;
        error?: { message: string };
      };
      if (!res.ok || !data.extracted) {
        setError(data.error?.message ?? "We could not read that.");
        setStep("url-input");
        return;
      }
      setExtractedData(data.extracted);
      setEventDays(singleDayHours(data.extracted));
      setFlyerData(data.extracted);
      setStep("duplicate-check");
      await handleDuplicateCheck(data.extracted, "");
    } catch {
      setError("We could not reach the server. Try again.");
      setStep("url-input");
    }
  };

  // Step: AI Extract
  const handleExtract = async (
    content: string,
    metadata?: {
      title?: string;
      description?: string;
      ogImage?: string;
      jsonLd?: Record<string, unknown>;
    }
  ) => {
    try {
      const res = await fetch("/api/suggest-event/extract", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content,
          url,
          metadata: metadata || {},
        }),
      });
      const data = (await res.json()) as ExtractResponse;

      if (data.extracted) {
        setExtractedData(data.extracted);
        setEventDays(singleDayHours(data.extracted));
        setConfidence(data.confidence || {});
      }

      // Check for duplicates
      setStep("duplicate-check");
      await handleDuplicateCheck(data.extracted || extractedData);
    } catch {
      setError("Failed to extract event data. Please fill in manually.");
      setStep("review");
    }
  };

  // Step: Check for duplicates
  const handleDuplicateCheck = async (eventData: ExtractedEventData, sourceUrl: string = url) => {
    try {
      setDedupStagesSkipped(null);
      const res = await fetch("/api/suggest-event/check-duplicate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceUrl: sourceUrl || undefined,
          name: eventData.name || undefined,
          startDate: eventData.startDate || undefined,
        }),
      });
      const data = (await res.json()) as DuplicateCheckResponse;
      setDedupStagesSkipped(
        data.success && Array.isArray(data.stagesSkipped) ? data.stagesSkipped : null
      );

      // `identifiesSameEvent !== false` rather than `=== true`: an older
      // main-app deploy omits the field, and the safe reading of "absent" is
      // the pre-OPE-454 behavior (warn) rather than silently skipping the
      // duplicate check entirely.
      if (data.isDuplicate && data.existingEvent && data.identifiesSameEvent !== false) {
        setDuplicateEvent(data.existingEvent);
        setDuplicateMatchType(data.matchType || null);
        // Stay on duplicate-check step to show warning
      } else {
        // No duplicate, check for venue matches
        setDuplicateEvent(null);
        setDuplicateMatchType(null);
        await handleVenueMatch(eventData);
      }
    } catch {
      // Error checking duplicates - proceed to review
      setStep("review");
    }
  };

  // Step: Check for venue matches
  const handleVenueMatch = async (eventData: ExtractedEventData) => {
    // Only check if we have a venue name
    if (!eventData.venueName) {
      setStep("review");
      return;
    }

    setStep("venue-match");

    try {
      const res = await fetch("/api/suggest-event/match-venue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          venueName: eventData.venueName,
          venueCity: eventData.venueCity || undefined,
          venueState: eventData.venueState || undefined,
        }),
      });
      const data = (await res.json()) as VenueMatchResponse;

      if (data.matchFound && data.bestMatch) {
        setMatchedVenue(data.bestMatch);
        setAlternativeVenues(data.alternatives || []);
        // Stay on venue-match step to show confirmation
      } else {
        // No venue match found, proceed to review
        setMatchedVenue(null);
        setAlternativeVenues([]);
        setStep("review");
      }
    } catch {
      // Error matching venue - proceed to review without venue link
      setStep("review");
    }
  };

  // Confirm the matched venue
  const confirmVenue = (venueId: string) => {
    setConfirmedVenueId(venueId);
    setStep("review");
  };

  // Skip venue linking
  const skipVenueMatch = () => {
    setConfirmedVenueId(null);
    setMatchedVenue(null);
    setStep("review");
  };

  // Proceed despite duplicate warning
  const proceedAnyway = async () => {
    setDuplicateEvent(null);
    await handleVenueMatch(extractedData);
  };

  // Step: Submit event
  // OPE-1625 — Preview: a dry run of the reviewed fields; saves nothing.
  const preview = usePreview(() => suggestFormToFields(extractedData, url || null));

  const handleSubmit = async () => {
    if (!extractedData.name?.trim()) {
      setError("Event name is required");
      return;
    }

    setError("");
    setStep("submitting");

    // OPE-364 rework — funnel step 3, emitted on the user's ATTEMPT, before the
    // POST and before any server-side validation, rate limit or Turnstile gate.
    //
    // It previously fired only after `data.success`, so every failure path
    // returned before it. That made the submit funnel unable to distinguish
    // "nobody tried to submit" from "everyone tried and the server rejected
    // them all" — the exact blind spot this ticket exists to remove, and the
    // opposite of what `register_submitted` was deliberately built to do (see
    // the note at register/page.tsx). Same ticket, two funnels, one of them
    // carrying the defect the other was designed to avoid.
    //
    // It also made the step unprovable without creating a real production
    // event: the only way to emit it was to succeed. On the attempt, a
    // deliberately-invalid submission demonstrates the step and writes nothing.
    // OPE-1500 — numbered per mount; the read path counts attempt 1 as the
    // step. markInteracted() first, so `submitted <= interacted` holds by
    // construction even for a submit no change/focus event preceded.
    markInteracted();
    trackSubmitAttempt();

    try {
      const res = await fetch("/api/suggest-event/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...extractedData,
          venueId: confirmedVenueId || undefined,
          sourceUrl: url || undefined,
          suggesterEmail: suggesterEmail || undefined,
          jsonLd: fetchedJsonLd || undefined,
          turnstileToken: turnstileToken || undefined,
          eventDays: eventDays.length > 0 ? eventDays : undefined,
          dedupStagesSkipped: dedupStagesSkipped ?? undefined,
        }),
      });

      const data = (await res.json()) as SubmitResponse;

      if (!data.success) {
        // Handle rate limiting
        if (res.status === 429) {
          const retryAfter = data.retryAfter || 3600;
          const minutes = Math.ceil(retryAfter / 60);
          setError(
            `Too many requests. Please try again in ${minutes} minute${minutes > 1 ? "s" : ""}.`
          );
        } else {
          setError(data.error || "Failed to submit event");
        }
        resetTurnstile();
        setStep("review");
        return;
      }

      setCreatedEvent(data.event || null);
      setStep("success");
      // ENG1.3 (2026-06-09) — dual-emit during 30-day cutover window
      // (legacy event_suggest stays for trendline continuity;
      // suggest_event_public_submit is the GA4 Recommended Events
      // naming with form_audience custom dim). Cutover follow-up PR
      // on 2026-07-09 drops the legacy emit. See docs/eng1-audit.md.
      trackEvent("event_suggest", {
        category: "conversion",
        label: extractedData.name || undefined,
      });
      trackFormSubmit("suggest_event_public", {
        event_name: extractedData.name || undefined,
      });
    } catch {
      setError("Failed to submit event. Please try again.");
      resetTurnstile();
      setStep("review");
    }
  };

  // Reset wizard
  const resetWizard = () => {
    setStep("url-input");
    setUrl("");
    setManualPaste(false);
    setPastedContent("");
    setFlyer(null);
    setFlyerData(null);
    setFetchedContent("");
    setFetchedJsonLd(null);
    setExtractedData({
      name: null,
      description: null,
      startDate: null,
      endDate: null,
      startTime: null,
      endTime: null,
      hoursVaryByDay: false,
      hoursNotes: null,
      specificDates: null,
      venueName: null,
      venueAddress: null,
      venueCity: null,
      venueState: null,
      isStatewide: false,
      stateCode: null,
      ticketUrl: null,
      ticketPriceMin: null,
      ticketPriceMax: null,
      imageUrl: null,
      categories: null,
      vendorFeeMin: null,
      vendorFeeMax: null,
      vendorFeeNotes: null,
      indoorOutdoor: null,
      estimatedAttendance: null,
      applicationUrl: null,
      walkInsAllowed: null,
    });
    setConfidence({});
    setEventDays([]);
    setDuplicateEvent(null);
    setDuplicateMatchType(null);
    setMatchedVenue(null);
    setAlternativeVenues([]);
    setConfirmedVenueId(null);
    setSuggesterEmail("");
    setCreatedEvent(null);
    setError("");
    resetTurnstile();
  };

  // Confidence badge component
  const ConfidenceBadge = ({ field }: { field: keyof ExtractedEventData }) => {
    // A flyer read has no confidence scores; say where the value came from
    // until the person changes it.
    if (flyerData?.[field] && flyerData[field] === extractedData[field]) {
      return (
        <span className="ml-1 text-xs font-normal text-muted-foreground">
          ({PREFILL_SOURCE_LABEL.flyer})
        </span>
      );
    }
    const level = confidence[field];
    if (!level) return null;

    const colors = {
      high: "bg-green-500",
      medium: "bg-yellow-500",
      low: "bg-red-500",
    };

    return (
      <span
        className={`inline-block w-2 h-2 rounded-full ${colors[level]} ml-1`}
        title={`${level} confidence`}
      />
    );
  };

  // Format date for display
  const formatDateForDisplay = (dateStr: string | null) => {
    if (!dateStr) return "TBD";
    try {
      const date = new Date(dateStr);
      return date.toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      });
    } catch {
      return dateStr;
    }
  };

  return (
    // OPE-364 — funnel interaction latched at the CONTAINER via capture phase.
    //
    // This is a multi-step wizard with ~15 scattered onChange handlers; editing
    // each one would be 15 chances to miss one, and any field added later would
    // silently not count. `onFocusCapture` sees every descendant field
    // regardless, including ones that do not exist yet.
    //
    // Focus rather than change: OPE-361's fault was that the control could not
    // be REACHED. A user who taps into a field and gives up has still proved the
    // form was usable, and that is the distinction this step exists to draw.
    <div className="max-w-3xl mx-auto px-4 py-8" onFocusCapture={markInteracted}>
      {/* Turnstile Script */}
      {turnstileSiteKey && (
        <Script
          src="https://challenges.cloudflare.com/turnstile/v0/api.js"
          strategy="afterInteractive"
          onLoad={initTurnstile}
        />
      )}

      {/* OPE-173 — Turnstile widget container. Visible so an interactive/managed
          challenge is solvable; an invisible-mode sitekey renders nothing here. */}
      <div ref={turnstileContainerRef} className="flex justify-center" />

      {/* Header */}
      <div className="mb-6">
        <Link
          href="/"
          className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="w-4 h-4 mr-1" />
          Back to Home
        </Link>
      </div>

      <div className="mb-8">
        <h1 className="text-2xl font-bold text-foreground">Suggest an Event</h1>
        <p className="text-muted-foreground mt-1">
          Know about an upcoming fair, festival, or market? Help the community by suggesting it!
        </p>
      </div>

      {/* Progress indicator */}
      {step !== "success" && (
        <div className="flex items-center gap-2 mb-6 text-sm">
          <span
            className={`flex items-center gap-1.5 ${step === "url-input" ? "text-royal font-medium" : "text-muted-foreground"}`}
          >
            <span
              className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold ${step === "url-input" ? "bg-secondary text-secondary-foreground" : ["review", "submitting"].includes(step) ? "bg-green-100 text-green-700" : "bg-muted text-muted-foreground"}`}
            >
              1
            </span>
            Source
          </span>
          <div className="flex-1 h-px bg-muted" />
          <span
            className={`flex items-center gap-1.5 ${step === "review" ? "text-royal font-medium" : "text-muted-foreground"}`}
          >
            <span
              className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold ${step === "review" ? "bg-secondary text-secondary-foreground" : step === "submitting" ? "bg-green-100 text-green-700" : "bg-muted text-muted-foreground"}`}
            >
              2
            </span>
            Review
          </span>
          <div className="flex-1 h-px bg-muted" />
          <span
            className={`flex items-center gap-1.5 ${step === "submitting" ? "text-royal font-medium" : "text-muted-foreground"}`}
          >
            <span
              className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold bg-muted text-muted-foreground`}
            >
              3
            </span>
            Submit
          </span>
        </div>
      )}

      {/* Error Display */}
      {error && (
        <div className="mb-4 p-3 bg-red-50 text-red-600 rounded-md text-sm flex items-center gap-2">
          <AlertCircle className="w-4 h-4 flex-shrink-0" />
          {error}
        </div>
      )}

      {/* Step: URL Input */}
      {step === "url-input" && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Link2 className="w-5 h-5" />
              Enter Event URL
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Paste a link to the event page and we&apos;ll automatically extract the details.
              You&apos;ll be able to review and edit everything before submitting.
            </p>

            <div className="bg-muted rounded-lg p-3 text-xs text-muted-foreground space-y-1">
              <p className="font-medium text-foreground">What happens next:</p>
              <p>1. We&apos;ll extract the event name, dates, location, and description</p>
              <p>2. You review and correct any details</p>
              {/* OPE-412 — John, 2026-08-27: replace the 24–48h promise.
                  It was met 0 of 6 times (fastest 19.0 days, average 33.6), and a
                  printed deadline nothing keeps costs more than no deadline. */}
              <p>3. Every suggestion is reviewed by a person before it&apos;s published</p>
            </div>

            {!manualPaste ? (
              <>
                <div>
                  <Label htmlFor="url">Event Page URL</Label>
                  <div className="flex gap-2 mt-1">
                    <Input
                      id="url"
                      type="url"
                      placeholder="https://example.com/event-page"
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      className="flex-1"
                    />
                    <Button onClick={handleFetch} disabled={!url}>
                      Fetch Page
                    </Button>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setManualPaste(true)}
                  className="text-sm text-royal hover:text-navy underline underline-offset-2"
                >
                  Don&apos;t have a URL? Enter details manually instead
                </button>
              </>
            ) : (
              <>
                <div>
                  <Label htmlFor="pastedContent">Paste Page Content</Label>
                  <textarea
                    id="pastedContent"
                    className="mt-1 w-full h-48 rounded-lg border border-border px-3 py-2 text-sm"
                    placeholder="Paste the event page content here..."
                    value={pastedContent}
                    onChange={(e) => setPastedContent(e.target.value)}
                  />
                </div>
                <div>
                  <Label htmlFor="urlManual">Source URL (optional)</Label>
                  <Input
                    id="urlManual"
                    type="url"
                    placeholder="https://example.com/event-page"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    className="mt-1"
                  />
                </div>
                <div className="flex gap-2">
                  <Button onClick={handleFetch} disabled={!pastedContent.trim()}>
                    Extract Event Data
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setManualPaste(false);
                      setPastedContent("");
                    }}
                  >
                    Back to URL
                  </Button>
                </div>
              </>
            )}

            <div className="border-t border-border pt-4">
              <Label htmlFor="flyer">Upload a flyer (photo or PDF)</Label>
              <div className="flex flex-wrap items-center gap-2 mt-1">
                <input
                  id="flyer"
                  type="file"
                  accept="image/*,application/pdf"
                  onChange={(e) => setFlyer(e.target.files?.[0] ?? null)}
                  className="block flex-1 min-w-0 text-sm"
                />
                <Button type="button" variant="outline" onClick={handleFlyer} disabled={!flyer}>
                  {PREFILL_BUTTON}
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Step: Fetching */}
      {step === "fetching" && (
        <Card>
          <CardContent className="py-12 text-center">
            <Loader2 className="w-12 h-12 text-royal mx-auto mb-4 animate-spin" />
            <h3 className="text-lg font-medium text-foreground">Fetching page content...</h3>
            <p className="text-muted-foreground mt-2">This may take a few seconds</p>
          </CardContent>
        </Card>
      )}

      {/* Step: Extracting */}
      {step === "extracting" && (
        <Card>
          <CardContent className="py-12 text-center">
            <Sparkles className="w-12 h-12 text-purple-600 mx-auto mb-4 animate-pulse" />
            <h3 className="text-lg font-medium text-foreground">Analyzing the content...</h3>
            <p className="text-muted-foreground mt-2">AI is extracting event details</p>
          </CardContent>
        </Card>
      )}

      {/* Step: Duplicate Check Warning */}
      {step === "duplicate-check" && duplicateEvent && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-amber-600">
              <AlertTriangle className="w-5 h-5" />
              Possible Duplicate Found
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-foreground">
              {duplicateMatchType === "exact_url"
                ? "An event from this URL already exists in our database."
                : "A similar event already exists in our database."}
            </p>

            <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg">
              <h4 className="font-medium text-foreground">{duplicateEvent.name}</h4>
              {duplicateEvent.startDate && (
                <p className="text-sm text-muted-foreground mt-1">
                  <Calendar className="w-3 h-3 inline mr-1" />
                  {formatDateForDisplay(duplicateEvent.startDate.toString())}
                </p>
              )}
              <p className="text-sm text-muted-foreground mt-1">Status: {duplicateEvent.status}</p>
              <Link
                href={`/events/${duplicateEvent.slug}`}
                className="text-sm text-royal hover:underline mt-2 inline-flex items-center"
                target="_blank"
              >
                View existing event
                <ExternalLink className="w-3 h-3 ml-1" />
              </Link>
            </div>

            <div className="flex justify-between pt-4">
              <Button variant="outline" onClick={() => setStep("url-input")}>
                <ChevronLeft className="w-4 h-4 mr-1" />
                Try Different URL
              </Button>
              <Button onClick={proceedAnyway} variant="outline">
                Submit Anyway
                <ChevronRight className="w-4 h-4 ml-1" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Step: Duplicate check loading (no duplicate found) */}
      {step === "duplicate-check" && !duplicateEvent && (
        <Card>
          <CardContent className="py-12 text-center">
            <Loader2 className="w-12 h-12 text-royal mx-auto mb-4 animate-spin" />
            <h3 className="text-lg font-medium text-foreground">Checking for duplicates...</h3>
          </CardContent>
        </Card>
      )}

      {/* Step: Venue Match Confirmation */}
      {step === "venue-match" && matchedVenue && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-royal">
              <MapPin className="w-5 h-5" />
              Venue Found in Database
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-foreground">
              We found a venue that matches &quot;{extractedData.venueName}&quot;. Would you like to
              link this event to it?
            </p>

            <div className="p-4 bg-brand-blue-light border border-info-soft rounded-lg">
              <h4 className="font-medium text-foreground">{matchedVenue.name}</h4>
              <p className="text-sm text-muted-foreground mt-1">
                <MapPin className="w-3 h-3 inline mr-1" />
                {[matchedVenue.address, matchedVenue.city, matchedVenue.state]
                  .filter(Boolean)
                  .join(", ") || "Location details not available"}
              </p>
              <p className="text-xs text-muted-foreground mt-1">
                Match confidence: {matchedVenue.confidence}%
              </p>
              <Link
                href={`/venues/${matchedVenue.slug}`}
                className="text-sm text-royal hover:underline mt-2 inline-flex items-center"
                target="_blank"
              >
                View venue page
                <ExternalLink className="w-3 h-3 ml-1" />
              </Link>
            </div>

            {alternativeVenues.length > 0 && (
              <div className="mt-4">
                <p className="text-sm text-muted-foreground mb-2">Other possible matches:</p>
                <div className="space-y-2">
                  {alternativeVenues.map((venue) => (
                    <button
                      key={venue.id}
                      onClick={() => confirmVenue(venue.id)}
                      className="w-full text-left p-3 bg-muted hover:bg-muted border border-border rounded-lg transition-colors"
                    >
                      <span className="font-medium text-foreground">{venue.name}</span>
                      <span className="text-sm text-muted-foreground ml-2">
                        {venue.city}, {venue.state} ({venue.confidence}%)
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="flex justify-between pt-4 border-t">
              <Button variant="outline" onClick={skipVenueMatch}>
                Skip - Don&apos;t Link Venue
              </Button>
              <Button onClick={() => confirmVenue(matchedVenue.id)}>
                <Check className="w-4 h-4 mr-1" />
                Yes, Link This Venue
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Step: Venue Match Loading (checking for matches) */}
      {step === "venue-match" && !matchedVenue && (
        <Card>
          <CardContent className="py-12 text-center">
            <Loader2 className="w-12 h-12 text-royal mx-auto mb-4 animate-spin" />
            <h3 className="text-lg font-medium text-foreground">Checking for matching venues...</h3>
          </CardContent>
        </Card>
      )}

      {/* Step: Review & Edit */}
      {step === "review" && (
        <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
          {/* Left: Source Content (hidden on mobile) */}
          <div className="hidden lg:block lg:col-span-2">
            <Card className="h-full">
              <CardHeader>
                <CardTitle className="text-sm">Source Content</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="max-h-[600px] overflow-y-auto text-sm text-muted-foreground whitespace-pre-wrap bg-muted p-3 rounded-lg">
                  {fetchedContent || "No content available"}
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Right: Editable Form */}
          <div className="lg:col-span-3">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Sparkles className="w-5 h-5 text-purple-600" />
                  Event Details
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                {/* Event Name */}
                <div>
                  <Label htmlFor="eventName">
                    Event Name *
                    <ConfidenceBadge field="name" />
                  </Label>
                  <Input
                    id="eventName"
                    autoComplete="off"
                    value={extractedData.name || ""}
                    onChange={(e) => setExtractedData({ ...extractedData, name: e.target.value })}
                    className="mt-1"
                  />
                </div>

                {/* Description */}
                <div>
                  <Label htmlFor="description">
                    Description
                    <ConfidenceBadge field="description" />
                  </Label>
                  <textarea
                    id="description"
                    className="mt-1 w-full h-24 rounded-lg border border-border px-3 py-2 text-sm"
                    value={extractedData.description || ""}
                    onChange={(e) =>
                      setExtractedData({
                        ...extractedData,
                        description: e.target.value,
                      })
                    }
                  />
                </div>

                {/* Dates & Times */}
                <div className="border-t pt-4 mt-4">
                  <Label className="flex items-center gap-2 mb-3">
                    <Calendar className="w-4 h-4" />
                    Dates & Times
                  </Label>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <Label htmlFor="startDate">
                        Start Date
                        <ConfidenceBadge field="startDate" />
                      </Label>
                      <Input
                        id="startDate"
                        type="date"
                        value={extractedData.startDate?.substring(0, 10) || ""}
                        onChange={(e) =>
                          setExtractedData({
                            ...extractedData,
                            startDate: e.target.value || null,
                          })
                        }
                        className="mt-1"
                      />
                    </div>
                    <div>
                      <Label htmlFor="endDate">
                        End Date
                        <ConfidenceBadge field="endDate" />
                      </Label>
                      <Input
                        id="endDate"
                        type="date"
                        value={extractedData.endDate?.substring(0, 10) || ""}
                        onChange={(e) =>
                          setExtractedData({
                            ...extractedData,
                            endDate: e.target.value || null,
                          })
                        }
                        className="mt-1"
                      />
                    </div>
                  </div>

                  {/* Event Hours */}
                  {extractedData.startDate && (
                    <div className="mt-4">
                      <Label className="flex items-center gap-2 mb-3">
                        <Clock className="w-4 h-4" />
                        Event Hours (optional)
                      </Label>

                      {/* Show AI-detected hours notes if present */}
                      {extractedData.hoursNotes && (
                        <div className="mb-3 p-3 bg-purple-50 border border-purple-200 rounded-lg">
                          <p className="text-sm text-purple-800">
                            <Sparkles className="w-3 h-3 inline mr-1" />
                            AI detected: {extractedData.hoursNotes}
                          </p>
                        </div>
                      )}

                      <DailyScheduleInput
                        startDate={extractedData.startDate}
                        endDate={extractedData.endDate || extractedData.startDate}
                        initialDays={eventDays}
                        initialEnabled={extractedData.hoursVaryByDay}
                        onChange={setEventDays}
                      />
                    </div>
                  )}
                </div>

                {/* Venue Info */}
                <div className="border-t pt-4 mt-4">
                  <Label className="flex items-center gap-2 mb-3">
                    <MapPin className="w-4 h-4" />
                    Location (optional)
                  </Label>

                  {/* Show linked venue indicator */}
                  {confirmedVenueId && matchedVenue && (
                    <div className="mb-4 p-3 bg-green-50 border border-green-200 rounded-lg flex items-center justify-between">
                      <div>
                        <p className="text-sm font-medium text-green-800">
                          <Check className="w-4 h-4 inline mr-1" />
                          Linked to: {matchedVenue.name}
                        </p>
                        <p className="text-xs text-green-600">
                          {matchedVenue.city}, {matchedVenue.state}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setConfirmedVenueId(null);
                          setMatchedVenue(null);
                        }}
                        className="text-green-700 hover:text-green-900"
                      >
                        Remove
                      </Button>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-4">
                    <div className="col-span-2">
                      <Label htmlFor="venueName">
                        Venue Name
                        <ConfidenceBadge field="venueName" />
                      </Label>
                      <Input
                        id="venueName"
                        value={extractedData.venueName || ""}
                        onChange={(e) =>
                          setExtractedData({
                            ...extractedData,
                            venueName: e.target.value || null,
                          })
                        }
                        placeholder="e.g., Fairgrounds, Convention Center"
                        className="mt-1"
                      />
                    </div>
                    <div className="col-span-2">
                      <Label htmlFor="venueAddress">
                        Street Address
                        <ConfidenceBadge field="venueAddress" />
                      </Label>
                      <Input
                        id="venueAddress"
                        value={extractedData.venueAddress || ""}
                        onChange={(e) =>
                          setExtractedData({
                            ...extractedData,
                            venueAddress: e.target.value || null,
                          })
                        }
                        placeholder="e.g., 123 Main Street"
                        className="mt-1"
                      />
                    </div>
                    <div>
                      <Label htmlFor="venueCity">
                        City
                        <ConfidenceBadge field="venueCity" />
                      </Label>
                      <Input
                        id="venueCity"
                        value={extractedData.venueCity || ""}
                        onChange={(e) =>
                          setExtractedData({
                            ...extractedData,
                            venueCity: e.target.value || null,
                          })
                        }
                        placeholder="e.g., Portland"
                        className="mt-1"
                      />
                    </div>
                    <div>
                      <Label htmlFor="venueState">
                        State
                        <ConfidenceBadge field="venueState" />
                      </Label>
                      <Input
                        id="venueState"
                        value={extractedData.venueState || ""}
                        onChange={(e) =>
                          setExtractedData({
                            ...extractedData,
                            venueState: e.target.value || null,
                          })
                        }
                        placeholder="e.g., ME"
                        maxLength={2}
                        className="mt-1"
                      />
                    </div>
                  </div>
                </div>

                {/* Ticket Info */}
                <div className="border-t pt-4 mt-4">
                  <Label className="flex items-center gap-2 mb-3">
                    <DollarSign className="w-4 h-4" />
                    Ticket Information (optional)
                  </Label>
                  <div className="grid grid-cols-3 gap-4">
                    <div>
                      <Label htmlFor="ticketPriceMin">Min Price</Label>
                      <div className="relative mt-1">
                        <DollarSign className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                        <Input
                          id="ticketPriceMin"
                          type="number"
                          min="0"
                          step="0.01"
                          value={extractedData.ticketPriceMin ?? ""}
                          onChange={(e) =>
                            setExtractedData({
                              ...extractedData,
                              ticketPriceMin: e.target.value ? parseFloat(e.target.value) : null,
                            })
                          }
                          className="pl-8"
                        />
                      </div>
                    </div>
                    <div>
                      <Label htmlFor="ticketPriceMax">Max Price</Label>
                      <div className="relative mt-1">
                        <DollarSign className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                        <Input
                          id="ticketPriceMax"
                          type="number"
                          min="0"
                          step="0.01"
                          value={extractedData.ticketPriceMax ?? ""}
                          onChange={(e) =>
                            setExtractedData({
                              ...extractedData,
                              ticketPriceMax: e.target.value ? parseFloat(e.target.value) : null,
                            })
                          }
                          className="pl-8"
                        />
                      </div>
                    </div>
                    <div>
                      <Label htmlFor="ticketUrl">Ticket URL</Label>
                      <Input
                        id="ticketUrl"
                        type="url"
                        value={extractedData.ticketUrl || ""}
                        onChange={(e) =>
                          setExtractedData({
                            ...extractedData,
                            ticketUrl: e.target.value || null,
                          })
                        }
                        className="mt-1"
                        placeholder="https://..."
                      />
                    </div>
                  </div>
                </div>

                {/* Image URL */}
                <div>
                  <Label htmlFor="imageUrl">
                    Event Image URL
                    <ConfidenceBadge field="imageUrl" />
                  </Label>
                  <div className="flex gap-2 mt-1">
                    <Input
                      id="imageUrl"
                      type="url"
                      value={extractedData.imageUrl || ""}
                      onChange={(e) =>
                        setExtractedData({
                          ...extractedData,
                          imageUrl: e.target.value || null,
                        })
                      }
                      className="flex-1"
                      placeholder="https://..."
                    />
                    {extractedData.imageUrl && (
                      <div className="w-16 h-10 rounded border overflow-hidden flex-shrink-0">
                        <img
                          src={extractedData.imageUrl}
                          alt="Preview"
                          className="w-full h-full object-cover"
                          onError={(e) => {
                            (e.target as HTMLImageElement).style.display = "none";
                          }}
                        />
                      </div>
                    )}
                  </div>
                </div>

                {/* Your Email (optional) */}
                <div className="border-t pt-4 mt-4">
                  <Label htmlFor="suggesterEmail" className="flex items-center gap-2">
                    <Mail className="w-4 h-4" />
                    Your Email (optional)
                  </Label>
                  <Input
                    id="suggesterEmail"
                    type="email"
                    value={suggesterEmail}
                    onChange={(e) => setSuggesterEmail(e.target.value)}
                    placeholder="your@email.com"
                    className="mt-1"
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    We&apos;ll notify you when your suggestion is reviewed (optional)
                  </p>
                </div>

                {/* Navigation */}
                <div className="flex justify-between pt-4 border-t">
                  <Button variant="outline" onClick={() => setStep("url-input")}>
                    <ChevronLeft className="w-4 h-4 mr-1" />
                    Back
                  </Button>
                  <div className="flex items-center gap-2">
                    <PreviewButton
                      onClick={preview.run}
                      loading={preview.state.kind === "loading"}
                    />
                    <Button onClick={handleSubmit}>
                      Submit Event
                      <ChevronRight className="w-4 h-4 ml-1" />
                    </Button>
                  </div>
                </div>
                <PreviewPanel state={preview.state} />
              </CardContent>
            </Card>
          </div>
        </div>
      )}

      {/* Step: Submitting */}
      {step === "submitting" && (
        <Card>
          <CardContent className="py-12 text-center">
            <Loader2 className="w-12 h-12 text-royal mx-auto mb-4 animate-spin" />
            <h3 className="text-lg font-medium text-foreground">Submitting your suggestion...</h3>
            <p className="text-muted-foreground mt-2">Please wait</p>
          </CardContent>
        </Card>
      )}

      {/* Step: Success */}
      {step === "success" && (
        <Card>
          <CardContent className="py-12">
            <div className="text-center">
              <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
                <Check className="w-8 h-8 text-green-600" />
              </div>
              <h3 className="text-xl font-bold text-foreground mb-2">Thank You!</h3>
              <p className="text-muted-foreground mb-2">
                Your event suggestion has been submitted for review.
                {suggesterEmail && " We'll notify you once it's approved."}
              </p>
              <p className="text-sm text-muted-foreground mb-6">
                Every suggestion is reviewed by a person before it&apos;s published.
              </p>

              {createdEvent && (
                <div className="max-w-md mx-auto mb-6 p-4 bg-muted rounded-lg">
                  <p className="font-medium text-foreground">{createdEvent.name}</p>
                  <p className="text-sm text-muted-foreground mt-1">
                    Pending review — you&apos;ll see it on the site once approved.
                  </p>
                </div>
              )}

              <div className="flex justify-center gap-4">
                <Button onClick={resetWizard}>Suggest Another Event</Button>
                <Link href="/events">
                  <Button variant="outline">
                    Browse Events
                    <ExternalLink className="w-4 h-4 ml-2" />
                  </Button>
                </Link>
              </div>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
