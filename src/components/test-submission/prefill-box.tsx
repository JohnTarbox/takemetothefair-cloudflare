"use client";

/**
 * OPE-1625 phase 2, piece 2 — the "Start from a flyer or link" box above the
 * promoter portal's event form. (The public suggest form has its own first step
 * for a link, pasted text or, since John's OK on 2026-12-23, a flyer, which it
 * sends to the same endpoint.) It sends a link,
 * pasted text or a flyer to `POST /api/v1/prefill-event` (dry run, saves
 * nothing) and hands what we read to the form, which fills itself in for the
 * person to check. The report (match, problems, what we read and from where)
 * is shown under the box.
 *
 * On-screen wording approved by John, 2026-12-22 (comment 8b8e0128 item 2,
 * "Approve all four"), word for word — change it only with his OK:
 *   heading     "Start from a flyer or link"
 *   helper      "Paste a link to your event page, paste your announcement, or
 *                upload a flyer (photo or PDF). We'll fill in the form below
 *                for you to check. Nothing is saved until you press Submit."
 *   button      "Fill in the form"
 *   field tags  "from your flyer" / "from the linked page" / "from your text"
 *               (PREFILL_SOURCE_LABEL in src/lib/test-submission/prefill.ts)
 */
import { useRef, useState } from "react";
import { Wand2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ReportItem } from "@/components/test-submission/report-item";
import type { ExtractedEventData } from "@/lib/url-import/types";
import type { PrefillKind } from "@/lib/test-submission/prefill";
import type { ItemReport } from "@/lib/test-submission/types";

export const PREFILL_HEADING = "Start from a flyer or link";
export const PREFILL_HELPER =
  "Paste a link to your event page, paste your announcement, or upload a flyer (photo or PDF). We'll fill in the form below for you to check. Nothing is saved until you press Submit.";
export const PREFILL_BUTTON = "Fill in the form";

export interface PrefillFilled {
  kind: PrefillKind;
  extracted: ExtractedEventData;
  item: ItemReport;
}

type State =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "done"; item: ItemReport };

export function PrefillBox({ onFilled }: { onFilled: (r: PrefillFilled) => void }) {
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [state, setState] = useState<State>({ kind: "idle" });
  const fileRef = useRef<HTMLInputElement>(null);

  async function run() {
    const body = new FormData();
    if (file) body.append("file", file);
    else body.append("text", text);
    setState({ kind: "loading" });
    try {
      const res = await fetch("/api/v1/prefill-event", { method: "POST", body });
      const data = (await res.json()) as Partial<PrefillFilled> & {
        error?: { message: string };
      };
      if (!res.ok || !data.extracted || !data.item || !data.kind) {
        setState({ kind: "error", message: data.error?.message ?? "We could not read that." });
        return;
      }
      setState({ kind: "done", item: data.item });
      onFilled({ kind: data.kind, extracted: data.extracted, item: data.item });
    } catch {
      setState({ kind: "error", message: "We could not reach the server. Try again." });
    }
  }

  const ready = !!file || text.trim().length > 0;

  return (
    <section
      aria-labelledby="prefill-heading"
      className="rounded-md border border-border bg-muted/30 p-4 space-y-3"
    >
      <h2 id="prefill-heading" className="font-semibold">
        {PREFILL_HEADING}
      </h2>
      <p className="text-sm text-muted-foreground">{PREFILL_HELPER}</p>
      <textarea
        aria-label="Link or announcement"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value && file) {
            setFile(null);
            if (fileRef.current) fileRef.current.value = "";
          }
        }}
        rows={3}
        maxLength={20000}
        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
      />
      <input
        ref={fileRef}
        type="file"
        aria-label="Flyer (photo or PDF)"
        accept="image/*,application/pdf"
        onChange={(e) => {
          const f = e.target.files?.[0] ?? null;
          setFile(f);
          if (f) setText("");
        }}
        className="block text-sm"
      />
      <Button
        type="button"
        variant="outline"
        onClick={run}
        isLoading={state.kind === "loading"}
        disabled={!ready || state.kind === "loading"}
      >
        <Wand2 className="w-4 h-4 mr-1" />
        {PREFILL_BUTTON}
      </Button>
      <div aria-live="polite">
        {state.kind === "error" && <p className="text-sm text-red-700">{state.message}</p>}
        {state.kind === "done" && (
          <ul>
            <ReportItem item={state.item} />
          </ul>
        )}
      </div>
    </section>
  );
}
