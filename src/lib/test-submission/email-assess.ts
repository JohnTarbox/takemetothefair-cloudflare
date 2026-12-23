/**
 * OPE-1625 piece 3 — the `[TEST]` email route's half in the main app.
 *
 * The MCP Worker's inbound workflow reads a test email the same way it reads a
 * real submission (the same fetch, OCR and extract calls), and sends the events
 * it read here. Each is mapped to the event form's fields with the suggest
 * form's own mapper (`suggestFormToFields`, which already takes the extractor's
 * `ExtractedEventData` shape) and judged by the same dry-run engine the Preview
 * button uses. Nothing is written but the piece-4 `test_submission_runs` note.
 */
import { z } from "zod";
import type { Cells } from "./engine";
import { suggestFormToFields } from "./form-fields";
import type { SourceLabel } from "./types";

/** Where one extracted event came from. */
export type EmailTestSourceKind = "flyer" | "page" | "email";

export const SOURCE_LABEL_FOR_KIND: Record<EmailTestSourceKind, SourceLabel> = {
  flyer: "from your flyer",
  page: "from the linked page",
  email: "from your email",
};

/** At most this many events are judged per test email. */
export const MAX_EMAIL_TEST_EVENTS = 10;

const str = z.string().max(5000).nullish();
const num = z.number().finite().nullish();

/** The extractor's fields this route reads; anything else is ignored. */
const extractedEventSchema = z.object({
  name: str,
  description: str,
  startDate: str,
  endDate: str,
  startTime: str,
  endTime: str,
  venueName: str,
  venueAddress: str,
  venueCity: str,
  venueState: str,
  isStatewide: z.boolean().nullish(),
  stateCode: str,
  ticketUrl: str,
  ticketPriceMin: num,
  ticketPriceMax: num,
  imageUrl: str,
  categories: z.array(z.string().max(200)).max(50).nullish(),
  vendorFeeMin: num,
  vendorFeeMax: num,
  applicationUrl: str,
});

export const emailTestBodySchema = z.object({
  events: z
    .array(
      z.object({
        kind: z.enum(["flyer", "page", "email"]),
        sourceUrl: z.string().max(2000).nullish(),
        event: extractedEventSchema,
      })
    )
    .min(1)
    .max(MAX_EMAIL_TEST_EVENTS),
});

export type EmailTestBody = z.infer<typeof emailTestBodySchema>;
type ExtractedFields = z.infer<typeof extractedEventSchema>;

/** One extracted event → the event form's fields. */
export function extractedToCells(ev: ExtractedFields, sourceUrl: string | null | undefined): Cells {
  return suggestFormToFields(
    {
      name: ev.name ?? null,
      description: ev.description ?? null,
      startDate: ev.startDate ?? null,
      endDate: ev.endDate ?? null,
      startTime: ev.startTime ?? null,
      endTime: ev.endTime ?? null,
      venueName: ev.venueName ?? null,
      venueAddress: ev.venueAddress ?? null,
      venueCity: ev.venueCity ?? null,
      venueState: ev.venueState ?? null,
      isStatewide: ev.isStatewide === true,
      stateCode: ev.stateCode ?? null,
      ticketUrl: ev.ticketUrl ?? null,
      ticketPriceMin: ev.ticketPriceMin ?? null,
      ticketPriceMax: ev.ticketPriceMax ?? null,
      imageUrl: ev.imageUrl ?? null,
      categories: ev.categories ?? null,
      vendorFeeMin: ev.vendorFeeMin ?? null,
      vendorFeeMax: ev.vendorFeeMax ?? null,
      applicationUrl: ev.applicationUrl ?? null,
    },
    sourceUrl ?? null
  );
}
