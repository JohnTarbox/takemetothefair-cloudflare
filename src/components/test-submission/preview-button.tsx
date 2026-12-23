"use client";

/**
 * OPE-1625 phase 2, piece 1 — the **Preview** button beside Submit on the
 * suggest form and the promoter portal's event form. It sends the form's
 * current values to `POST /api/v1/preview-event` (dry run, writes nothing) and
 * shows the same report every test channel shows.
 *
 * On-screen wording approved by John, 2026-12-22 ("Approve 1 and 3"), word for
 * word — change it only with his OK:
 *   button  "Preview"
 *   heading "Here's what we'd list. Nothing has been saved yet."
 *   footer  "Looks right? Press Submit. Want to change something? Edit the form
 *            and preview again."
 */
import { useState } from "react";
import { Eye } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ReportItem } from "@/components/test-submission/report-item";
import type { Cells } from "@/lib/test-submission/engine";
import type { ItemReport } from "@/lib/test-submission/types";

export const PREVIEW_HEADING = "Here's what we'd list. Nothing has been saved yet.";
export const PREVIEW_FOOTER =
  "Looks right? Press Submit. Want to change something? Edit the form and preview again.";

type State =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "done"; item: ItemReport };

export function usePreview(getFields: () => Cells) {
  const [state, setState] = useState<State>({ kind: "idle" });

  async function run() {
    setState({ kind: "loading" });
    try {
      const res = await fetch("/api/v1/preview-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fields: getFields() }),
      });
      const body = (await res.json()) as { item?: ItemReport; error?: { message: string } };
      if (!res.ok || !body.item)
        setState({ kind: "error", message: body.error?.message ?? "We could not preview that." });
      else setState({ kind: "done", item: body.item });
    } catch {
      setState({ kind: "error", message: "We could not reach the preview. Try again." });
    }
  }

  return { state, run, reset: () => setState({ kind: "idle" }) };
}

export function PreviewButton({ onClick, loading }: { onClick: () => void; loading: boolean }) {
  return (
    <Button
      type="button"
      variant="outline"
      onClick={onClick}
      isLoading={loading}
      disabled={loading}
    >
      <Eye className="w-4 h-4 mr-1" />
      Preview
    </Button>
  );
}

export function PreviewPanel({ state }: { state: State }) {
  if (state.kind === "idle" || state.kind === "loading") return <div aria-live="polite" />;
  return (
    <div aria-live="polite" className="rounded-md border border-border bg-muted/30 p-4 space-y-3">
      {state.kind === "error" ? (
        <p className="text-red-700">{state.message}</p>
      ) : (
        <>
          <h3 className="font-semibold">{PREVIEW_HEADING}</h3>
          <ul>
            <ReportItem item={state.item} />
          </ul>
          <p className="text-sm">{PREVIEW_FOOTER}</p>
        </>
      )}
    </div>
  );
}
