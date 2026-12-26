/**
 * In-process three-tier PDF and raster image extraction pipeline.
 *
 * @packageDocumentation
 */

import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api.js";
import {
  attachReviewAndEscalations,
  DEFAULT_PDF_LIMITS,
  recordDocumentFlags,
} from "./extractFlags.js";
import { buildEmptyExtraction, extractStandaloneImage, makeOcrSummary } from "./extractImage.js";
import { runPagesLoop, type PageLoopTotals } from "./extractPages.js";
import type { OcrEscalationSeed } from "./ocrMerge.js";
import { inspectPdfDocument } from "./pdfLoader.js";
import { danglingEncryptFailure, isExtractionResult, loadPdfOrFailure, missingEofFailure } from "./pdfGates.js";
import { runPreflight } from "./preflight.js";
import {
  resolveReviewLimits,
  ReviewCollector,
  UNREADABLE_SUMMARY,
} from "./reviewCatalog.js";
import type {
  PdfExtraction,
  PdfExtractOptions,
  PdfPage,
} from "./types.js";

const LOW_TEXT_MIN_BYTES = 200 * 1024;
const LOW_TEXT_CHARS_PER_KIB = 5;
const BYTES_PER_KIB = 1024;

function selectPageNumbers(
  numPages: number,
  requested: readonly number[] | undefined,
  maxPages: number,
): { selected: number[]; pageLimitReached: boolean } {
  const all =
    requested !== undefined
      ? [...new Set(requested.filter((p) => Number.isInteger(p) && p >= 1 && p <= numPages))]
      : Array.from({ length: numPages }, (_, idx) => idx + 1);
  return all.length > maxPages
    ? { selected: all.slice(0, maxPages), pageLimitReached: true }
    : { selected: all, pageLimitReached: false };
}

function assembleDocumentText(pages: readonly PdfPage[], maxOutputChars: number): {
  text: string;
  truncated: boolean;
} {
  const joined = pages.map((p) => p.lines.map((l) => l.text).join("\n")).join("\f");
  if (joined.length > maxOutputChars) {
    return { text: joined.slice(0, maxOutputChars), truncated: true };
  }
  return { text: joined, truncated: false };
}

function applyEmptyReason(
  result: PdfExtraction,
  totals: PageLoopTotals,
  textLength: number,
  collector: ReviewCollector,
): void {
  const allErrored = totals.pages.length === 0 && totals.skippedPages.length > 0 && totals.skippedPages.every((s) => s.reason === "error");
  if (allErrored) {
    result.emptyReason = "invalid-pdf";
    collector.add("input_unreadable", "doc", { format: "package" }, { summary: UNREADABLE_SUMMARY["invalid-pdf"] });
  } else if (textLength === 0) {
    result.emptyReason = "no-text";
  }
}

function finalizePdfExtraction(ctx: {
  readonly bytes: Uint8Array;
  readonly totals: PageLoopTotals;
  readonly pageCount: number;
  readonly pageLimitReached: boolean;
  readonly maxOutputChars: number;
  readonly dpi: number;
  readonly options: PdfExtractOptions;
  readonly collector: ReviewCollector;
}): PdfExtraction {
  const { bytes, totals, pageCount, pageLimitReached, maxOutputChars, dpi, options, collector } = ctx;
  const { text, truncated } = assembleDocumentText(totals.pages, maxOutputChars);
  if (truncated) collector.add("output_truncated", "doc", { format: "pdf", tier: 1 });
  if (bytes.byteLength >= LOW_TEXT_MIN_BYTES && text.length * BYTES_PER_KIB < LOW_TEXT_CHARS_PER_KIB * bytes.byteLength) {
    collector.add("low_text_for_size", "doc", { format: "pdf", tier: 1 });
  }
  const result: PdfExtraction = { text, truncated, pageLimitReached, skippedPages: totals.skippedPages, pageCount, pages: totals.pages };
  applyEmptyReason(result, totals, text.length, collector);
  if (options.ocr !== undefined && totals.pagesOcrd > 0) {
    result.ocr = makeOcrSummary(options.ocr, dpi, totals.pagesOcrd, totals.regionsOcrd);
  }
  return result;
}

async function runDocumentExtraction(input: {
  readonly doc: PDFDocumentProxy;
  readonly bytes: Uint8Array;
  readonly preflight: ReturnType<typeof runPreflight>;
  readonly options: PdfExtractOptions;
  readonly limits: { readonly maxPages: number; readonly maxRenderPixels: number; readonly perPageTimeoutMs: number };
  readonly dpi: number;
  readonly collector: ReviewCollector;
  readonly seeds: OcrEscalationSeed[];
}): Promise<{ pageCount: number; pageLimitReached: boolean; totals: PageLoopTotals }> {
  const { doc, bytes, preflight, options, limits, dpi, collector, seeds } = input;
  try {
    const pageCount = doc.numPages;
    const docInfo = await inspectPdfDocument(doc, preflight.hasXfaMarker, options.password !== undefined);
    recordDocumentFlags(preflight, docInfo, collector);
    const selection = selectPageNumbers(pageCount, options.pages, limits.maxPages);
    if (selection.pageLimitReached) collector.add("page_limit_reached", "doc", { format: "pdf", tier: 1 });
    const totals = await runPagesLoop({
      doc, bytes, pageNumbers: selection.selected, options, collector, seeds, dpi,
      languages: options.ocrLanguages ?? ["eng"], maxRenderPixels: limits.maxRenderPixels, perPageTimeoutMs: limits.perPageTimeoutMs,
    });
    return { pageCount, pageLimitReached: selection.pageLimitReached, totals };
  } finally {
    await doc.loadingTask.destroy().catch(() => undefined);
  }
}

/** Run the complete in-process extraction pipeline on raw PDF or image bytes. */
export async function extractPdfInProcess(
  bytes: Uint8Array,
  options: PdfExtractOptions = {},
): Promise<PdfExtraction> {
  const preflight = runPreflight(bytes);
  if (preflight.kind === "unknown") return buildEmptyExtraction(bytes, "not-a-pdf", options);
  if (preflight.kind === "image") return extractStandaloneImage(bytes, preflight, options);
  const missingEof = missingEofFailure(bytes, preflight, options);
  if (missingEof !== undefined) return missingEof;

  const limits = { ...DEFAULT_PDF_LIMITS, ...options.limits };
  const dpi = options.ocrDpi ?? 300;
  const loaded = await loadPdfOrFailure(bytes, options, limits.timeoutMs, limits.maxRenderPixels);
  if (isExtractionResult(loaded)) return loaded;
  if (!loaded.ok) return buildEmptyExtraction(bytes, loaded.reason, options);
  const dangling = await danglingEncryptFailure(bytes, loaded.doc, preflight, options);
  if (dangling !== undefined) return dangling;

  const collector = new ReviewCollector(resolveReviewLimits(options.reviewLimits));
  const seeds: OcrEscalationSeed[] = [];
  const { pageCount, pageLimitReached, totals } = await runDocumentExtraction({
    doc: loaded.doc, bytes, preflight, options, limits, dpi, collector, seeds,
  });

  const result = finalizePdfExtraction({ bytes, totals, pageCount, pageLimitReached, maxOutputChars: limits.maxOutputChars, dpi, options, collector });
  await attachReviewAndEscalations({
    result, bytes, sourceHash: preflight.sourceHash, isStandaloneImage: false, options, collector, seeds, dpi,
    maxRenderPixels: limits.maxRenderPixels,
    stats: {
      inputBytes: bytes.byteLength, textChars: result.text.length, partsRead: totals.pages.length, mediaBytes: totals.mediaBytes,
      pagesTotal: pageCount, pagesRead: totals.pages.length, pagesOcrd: totals.pagesOcrd, imagesFound: totals.imagesFound,
    },
  });
  return result;
}

export { DEFAULT_PDF_LIMITS };
