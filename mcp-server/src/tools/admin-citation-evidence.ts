/**
 * OPE-1693 step 3 — admin tools for the citation evidence PDFs.
 *
 * `get_citation_evidence` is the ONLY way to read a stored PDF: the bucket is
 * private, with no public domain. `capture_citation_evidence` runs the hourly
 * capture now, on a few owed citations, so a change can be checked without
 * waiting for the top of the hour.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { jsonContent } from "../helpers.js";
import type { AuthContext } from "../auth.js";
import {
  readCitationEvidence,
  runCitationEvidenceCapture,
  type EvidenceCaptureEnv,
} from "../citations/evidence-capture.js";

export function registerCitationEvidenceTools(
  server: McpServer,
  auth: AuthContext,
  env: EvidenceCaptureEnv
) {
  if (auth.role !== "ADMIN") return;

  server.tool(
    "get_citation_evidence",
    "OPE-1693 — the dated PDF of the organizer page behind a citation, kept as proof of what the page said. Returns when it was captured (or why the capture failed) and, when present and under 8 MB, the PDF itself as an embedded application/pdf resource. Only official_website citations are captured, by an hourly job (a temporary failure is retried up to 3 times, 6 h apart); PDFs are kept privately for two years.",
    { citation_id: z.string().min(1).max(64) },
    async (p) => {
      const { meta, pdfBase64 } = await readCitationEvidence(env, p.citation_id);
      const content: Array<
        | ReturnType<typeof jsonContent>
        | {
            type: "resource";
            resource: { uri: string; mimeType: string; blob: string };
          }
      > = [jsonContent(meta)];
      if (pdfBase64 && meta.evidence_pdf_key) {
        content.push({
          type: "resource",
          resource: {
            uri: `r2://mmatf-citation-evidence/${meta.evidence_pdf_key}`,
            mimeType: "application/pdf",
            blob: pdfBase64,
          },
        });
      }
      return { content };
    }
  );

  server.tool(
    "capture_citation_evidence",
    "OPE-1693 — run the hourly citation-evidence capture now, on up to `limit` (default 3, max 5) owed (event, url) pairs: active official_website citations from the last 30 days with no PDF yet, not given up on, and not tried in the last 6 h. Each costs one Cloudflare browser load (markdown + PDF) and counts against the 20-a-day cap (`budget` says what is left). Returns how many were captured and why any failed.",
    { limit: z.number().int().min(1).max(5).optional() },
    async (p) => ({
      content: [jsonContent(await runCitationEvidenceCapture(env, { limit: p.limit ?? 3 }))],
    })
  );
}
