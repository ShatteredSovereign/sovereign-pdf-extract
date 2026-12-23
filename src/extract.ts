/**
 * Public extraction entry points: `extractPdf` and `extractPdfText`.
 *
 * @packageDocumentation
 */

import { extractPdfInProcess } from "./extractCore.js";
import { extractPdfIsolated } from "./sandbox.js";
import type { PdfExtraction, PdfExtractOptions, PdfExtractTextOptions } from "./types.js";

/**
 * Extract structured text, page layout, optional deterministic review flags and
 * optional Tier 2 OCR / Tier 3 escalations from a PDF or raster image.
 *
 * @param bytes - Raw PDF or PNG/JPEG/TIFF bytes.
 * @param options - Extraction, OCR, escalation, review and isolation options.
 */
export async function extractPdf(
  bytes: Uint8Array,
  options: PdfExtractOptions = {},
): Promise<PdfExtraction> {
  if (options.isolate === true) {
    return extractPdfIsolated(bytes, options);
  }
  return extractPdfInProcess(bytes, options);
}

/**
 * Convenience wrapper returning only the extracted text string.
 *
 * @param bytes - Raw PDF or PNG/JPEG/TIFF bytes.
 * @param options - Extraction options.
 */
export async function extractPdfText(
  bytes: Uint8Array,
  options: PdfExtractTextOptions = {},
): Promise<string> {
  const result = await extractPdf(bytes, options);
  return result.text;
}
