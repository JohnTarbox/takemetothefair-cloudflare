"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";

/** OPE-1560 — ask to have a submitted event moved under this promoter. */
export function ClaimEventButton({ eventId, pending }: { eventId: string; pending: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (pending) return <span className="text-sm text-muted-foreground">Waiting for review</span>;

  async function claim() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/promoter/events/${eventId}/claim`, { method: "POST" });
      if (res.ok) router.refresh();
      else setError("Could not send your claim. Try again.");
    } catch {
      setError("Could not send your claim. Check your connection.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      {error ? (
        <span role="alert" className="text-sm text-destructive">
          {error}
        </span>
      ) : null}
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={claim}>
        I run this event
      </Button>
    </div>
  );
}
