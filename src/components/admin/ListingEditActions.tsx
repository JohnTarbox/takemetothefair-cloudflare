"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";

/** OPE-1560 — approve or reject one proposed listing edit. */
export function ListingEditActions({ proposalId }: { proposalId: string }) {
  const router = useRouter();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function decide(action: "approve" | "reject") {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/admin/listing-edits/${encodeURIComponent(proposalId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, note }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; warnings?: unknown };
      if (!res.ok) {
        setMessage(data.error ?? `Request failed (${res.status})`);
        return;
      }
      if (data.warnings) alert(`Applied, with warnings: ${JSON.stringify(data.warnings)}`);
      router.refresh();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        aria-label="Note to the promoter"
        placeholder="Note to the promoter (optional)"
        value={note}
        maxLength={1000}
        onChange={(e) => setNote(e.target.value)}
        className="h-10 min-w-64 flex-1 rounded-md border border-border bg-card px-3 text-sm"
      />
      <Button type="button" size="sm" disabled={busy} onClick={() => decide("approve")}>
        Approve
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => decide("reject")}
      >
        Reject
      </Button>
      {message ? (
        <p role="alert" className="w-full text-sm text-destructive">
          {message}
        </p>
      ) : null}
    </div>
  );
}
