/**
 * Fail-closed PDF gates applied after byte preflight and document load.
 *
 * @packageDocumentation
 */

import { buildEmptyExtraction } from "./extractImage.js";
import { loadPdfDocument, type LoadPdfResult } from "./pdfLoader.js";
import type { PreflightInfo } from "./preflight.js";
import type { PdfExtraction, PdfExtractOptions } from "./types.js";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api.js";

/** Reject a PDF that is missing `%%EOF` before invoking pdfjs-dist. */
export function missingEofFailure(
  bytes: Uint8Array,
  preflight: PreflightInfo,
  options: PdfExtractOptions,
): PdfExtraction | undefined {
  if (preflight.kind !== "pdf" || preflight.hasEof) return undefined;
  return buildEmptyExtraction(bytes, "invalid-pdf", options);
}

/**
 * Reject a trailer `/Encrypt` declaration that pdfjs-dist opened without a
 * password and without permission bits (dangling or ignored encryption).
 */
export async function danglingEncryptFailure(
  bytes: Uint8Array,
  doc: PDFDocumentProxy,
  preflight: PreflightInfo,
  options: PdfExtractOptions,
): Promise<PdfExtraction | undefined> {
  if (!preflight.trailerEncrypt || options.password !== undefined) return undefined;
  const permissions = await doc.getPermissions().catch(() => null);
  if (permissions !== null) return undefined;
  await doc.loadingTask.destroy().catch(() => undefined);
  return buildEmptyExtraction(bytes, "encrypted", options);
}

async function withLoadTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("LOAD_TIMEOUT"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Load a PDF under `timeoutMs`, mapping hangs and throws to `invalid-pdf`. */
export async function loadPdfOrFailure(
  bytes: Uint8Array,
  options: PdfExtractOptions,
  timeoutMs: number,
  maxImageSize: number,
): Promise<LoadPdfResult | PdfExtraction> {
  try {
    return await withLoadTimeout(
      loadPdfDocument(bytes, {
        maxImageSize,
        ...(options.password !== undefined ? { password: options.password } : {}),
      }),
      timeoutMs,
    );
  } catch {
    // Load hangs and parser throws become a structured invalid-pdf result.
    return buildEmptyExtraction(bytes, "invalid-pdf", options);
  }
}

/** True when a load helper returned a finished extraction instead of a document. */
export function isExtractionResult(value: LoadPdfResult | PdfExtraction): value is PdfExtraction {
  return "text" in value;
}
