"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { VenueComboSearch } from "@/components/venue-combo-search";
import { formatDate } from "@/lib/utils";
import type { ListingDay, PromoterListing } from "@/lib/listing-edits";

type Venue = React.ComponentProps<typeof VenueComboSearch>["venues"][number];

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * OPE-1560. Hours are a plain list, not DailyScheduleInput: that component fills
 * in 10:00–18:00 for a day nobody gave hours for, which here would be submitted
 * as the organizer's own claim.
 */
export function ListingEditForm({ initial }: { initial: PromoterListing }) {
  const router = useRouter();
  const [form, setForm] = useState(initial.form);
  const [note, setNote] = useState(
    initial.latest?.decision === "pending" ? (initial.latest.note ?? "") : ""
  );
  const [venues, setVenues] = useState<Venue[]>([]);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    fetch("/api/venues")
      .then((r) => (r.ok ? r.json() : []))
      .then((v) => setVenues(v as Venue[]))
      .catch(() => {});
  }, []);

  const text =
    (key: "name" | "description" | "ticketUrl" | "endDate") =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setForm((f) => ({ ...f, [key]: e.target.value }));

  /** Moving the first day moves the last day and the hours with it. */
  function moveStart(next: string) {
    setForm((f) => {
      if (!next || !f.startDate) return { ...f, startDate: next };
      const shift = Math.round((Date.parse(next) - Date.parse(f.startDate)) / DAY_MS);
      return {
        ...f,
        startDate: next,
        endDate: f.endDate ? addDays(f.endDate, shift) : f.endDate,
        eventDays: f.eventDays.map((d) => ({ ...d, date: addDays(d.date, shift) })),
      };
    });
  }

  const setDay = (i: number, patch: Partial<ListingDay>) =>
    setForm((f) => ({
      ...f,
      eventDays: f.eventDays.map((d, j) => (j === i ? { ...d, ...patch } : d)),
    }));

  function addDay() {
    setForm((f) => {
      const last = f.eventDays.at(-1);
      const date = last ? addDays(last.date, 1) : f.startDate;
      if (!date) return f;
      const day = {
        date,
        openTime: null,
        closeTime: null,
        notes: null,
        closed: false,
        vendorOnly: false,
      };
      return { ...f, eventDays: [...f.eventDays, day] };
    });
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/promoter/events/${initial.id}/edit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.name,
          description: form.description,
          startDate: form.startDate ?? "",
          endDate: form.endDate ?? "",
          ...(form.venueId ? { venueId: form.venueId } : {}),
          ticketUrl: form.ticketUrl,
          eventDays: form.eventDays,
          note,
        }),
      });
      const data = (await res.json()) as { outcome?: string; error?: string };
      if (!res.ok) {
        setMessage({ kind: "error", text: data.error ?? "Could not send your changes." });
        return;
      }
      setMessage({
        kind: "ok",
        text:
          data.outcome === "withdrawn"
            ? "Your earlier changes were withdrawn."
            : "Sent for review. You can keep editing until we review it.",
      });
      router.refresh();
    } catch {
      setMessage({
        kind: "error",
        text: "Could not send your changes. Check your connection and try again.",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardContent className="pt-6">
        {initial.latest ? <LatestStatus latest={initial.latest} /> : null}
        <form onSubmit={onSubmit} className="space-y-5">
          <Input label="Event name" required value={form.name} onChange={text("name")} />
          <div>
            <label htmlFor="description" className="block text-sm font-medium text-foreground mb-1">
              Description
            </label>
            <textarea
              id="description"
              rows={6}
              value={form.description ?? ""}
              onChange={text("description")}
              className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm"
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              label="First day"
              type="date"
              value={form.startDate ?? ""}
              onChange={(e) => moveStart(e.target.value)}
            />
            <Input
              label="Last day"
              type="date"
              value={form.endDate ?? ""}
              onChange={text("endDate")}
            />
          </div>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-foreground">Hours</legend>
            {form.eventDays.map((day, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2 text-sm">
                <input
                  type="date"
                  required
                  aria-label={`Day ${i + 1} date`}
                  value={day.date}
                  onChange={(e) => setDay(i, { date: e.target.value })}
                  className="h-10 rounded-md border border-border bg-card px-2"
                />
                <input
                  type="time"
                  aria-label={`Day ${i + 1} opens`}
                  value={day.openTime ?? ""}
                  onChange={(e) => setDay(i, { openTime: e.target.value || null })}
                  className="h-10 rounded-md border border-border bg-card px-2"
                />
                <span>to</span>
                <input
                  type="time"
                  aria-label={`Day ${i + 1} closes`}
                  value={day.closeTime ?? ""}
                  onChange={(e) => setDay(i, { closeTime: e.target.value || null })}
                  className="h-10 rounded-md border border-border bg-card px-2"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove day ${i + 1}`}
                  onClick={() =>
                    setForm((f) => ({ ...f, eventDays: f.eventDays.filter((_, j) => j !== i) }))
                  }
                >
                  <Trash2 className="w-4 h-4" />
                </Button>
              </div>
            ))}
            <Button type="button" variant="outline" size="sm" onClick={addDay}>
              <Plus className="w-4 h-4 mr-1" /> Add a day
            </Button>
          </fieldset>
          <div>
            <p className="text-sm font-medium text-foreground mb-1">Venue</p>
            <VenueComboSearch
              venues={venues}
              selectedVenueId={form.venueId ?? ""}
              onVenueSelect={(venueId) => setForm((f) => ({ ...f, venueId: venueId || null }))}
              disabled={saving}
            />
          </div>
          <Input
            label="Tickets or event website"
            type="url"
            value={form.ticketUrl ?? ""}
            onChange={text("ticketUrl")}
          />
          <div>
            <label htmlFor="note" className="block text-sm font-medium text-foreground mb-1">
              Anything else we should change?
            </label>
            <textarea
              id="note"
              rows={3}
              maxLength={2000}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm"
            />
          </div>
          {message ? (
            <p
              role="status"
              className={`text-sm ${message.kind === "error" ? "text-destructive" : "text-foreground"}`}
            >
              {message.text}
            </p>
          ) : null}
          <Button type="submit" disabled={saving}>
            {saving ? "Sending…" : "Send for review"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function LatestStatus({ latest }: { latest: NonNullable<PromoterListing["latest"]> }) {
  const when = formatDate(latest.createdAt);
  return (
    <p className="mb-5 rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground">
      {latest.decision === "pending"
        ? `Your changes from ${when} are waiting for review. They're filled in below.`
        : latest.decision === "approved"
          ? `Your changes from ${when} were approved.`
          : `Your changes from ${when} were not applied.`}
      {latest.reviewNote ? ` ${latest.reviewNote}` : null}
    </p>
  );
}
