/**
 * OPE-1625 — one test-submission report item (what would happen, problems, what
 * we read with each field's source). Shared by the "Check my calendar" page and
 * the Preview button on the suggest and portal forms, so a promoter sees the
 * same words whichever way they test.
 */
import type { ItemReport } from "@/lib/test-submission/types";

export function ReportItem({ item }: { item: ItemReport }) {
  const o = item.outcome;
  const read = item.read.filter((r) => r.value !== null);
  return (
    <li className="rounded-md border border-border p-4 space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-semibold">{item.title || "(no title)"}</h3>
        <span className="text-sm font-medium">
          {o.kind === "new"
            ? "Would pick up"
            : o.kind === "match"
              ? "Already listed"
              : "Would skip"}
        </span>
      </div>
      <p className="text-sm">{o.summary}</p>
      {o.kind === "match" && o.listing.url && (
        <p className="text-sm">
          Listing:{" "}
          <a href={o.listing.url} className="underline" target="_blank" rel="noreferrer">
            {o.listing.name ?? o.listing.url}
          </a>
        </p>
      )}
      {o.kind === "match" && o.changes.length > 0 && (
        <ul className="text-sm list-disc pl-5">
          {o.changes.map((c) => (
            <li key={c.field}>
              {c.field}: {c.current ?? "(blank)"} → {c.proposed ?? "(blank)"}
            </li>
          ))}
        </ul>
      )}
      {item.problems.length > 0 && (
        <ul className="text-sm list-disc pl-5">
          {item.problems.map((p) => (
            <li key={`${p.code}-${p.field ?? ""}`}>
              <span className="font-medium">{p.severity === "error" ? "Problem" : "Check"}:</span>{" "}
              {p.message}
            </li>
          ))}
        </ul>
      )}
      {read.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer">What we read</summary>
          <dl className="mt-2 grid grid-cols-1 sm:grid-cols-[10rem_1fr] gap-x-4 gap-y-1">
            {read.map((r) => (
              <div key={r.field} className="contents">
                <dt className="text-muted-foreground">{r.label}</dt>
                <dd className="break-words">
                  {r.value} <span className="text-muted-foreground">({r.source})</span>
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </li>
  );
}
