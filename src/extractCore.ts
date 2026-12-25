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
  recordTier1PageFlags,
} from "./extractFlags.js";
import { buildEmptyExtraction, extractStandaloneImage, makeOcrSummary } from "./extractImage.js";
import { buildPageLayout, type Matrix6 } from "./layout.js";
import {
  DEFAULT_OCR_THRESHOLDS,
  runPageOcr,
} from "./ocrMerge.js";
import type { OcrEscalationSeed } from "./ocrMerge.js";
import { scanPageOperators } from "./operatorScan.js";
import { classifyPage, type PageClassification } from "./pageClassifier.js";
import {
  inspectPageAnnotations,
  inspectPdfDocument,
  loadPdfDocument,
} from "./pdfLoader.js";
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
  SkippedPage,
} from "./types.js";
import { PDF_ROTATE_90, PDF_ROTATE_180, PDF_ROTATE_270, type PdfPageRotation } from "./types.js";

const LOW_TEXT_MIN_BYTES = 200 * 1024;
const LOW_TEXT_CHARS_PER_KIB = 5;

const BYTES_PER_KIB = 1024;

function toMatrix6(t: readonly number[]): Matrix6 {
  return [t[0] ?? 1, t[1] ?? 0, t[2] ?? 0, t[3] ?? 1, t[4] ?? 0, t[5] ?? 0];
}

function normalizeRotate(raw: number): PdfPageRotation {
  const mod = ((raw % 360) + 360) % 360;
  if (mod === PDF_ROTATE_90 || mod === PDF_ROTATE_180 || mod === PDF_ROTATE_270) return mod;
  return 0;
}


async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("PAGE_TIMEOUT"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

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

async function maybeRunTier2ForPage(input: {
  readonly bytes: Uint8Array;
  readonly page: PdfPage;
  readonly classification: PageClassification;
  readonly options: PdfExtractOptions;
  readonly collector: ReviewCollector;
  readonly seeds: OcrEscalationSeed[];
  readonly dpi: number;
  readonly languages: readonly string[];
  readonly maxRenderPixels: number;
}): Promise<{ ocrRan: boolean; regionsOcrd: number }> {
  const { options, classification } = input;
  if (options.ocr === undefined || !classification.needsOcr) {
    return { ocrRan: false, regionsOcrd: 0 };
  }
  const ocrRes = await runPageOcr({
    pdfBytes: input.bytes,
    page: input.page,
    classification,
    adapter: options.ocr,
    dpi: input.dpi,
    languages: input.languages,
    maxRenderPixels: input.maxRenderPixels,
    collector: input.collector,
    thresholds: DEFAULT_OCR_THRESHOLDS,
    ...(options.password !== undefined ? { password: options.password } : {}),
  });
  input.seeds.push(...ocrRes.escalationSeeds);
  return { ocrRan: ocrRes.ran, regionsOcrd: ocrRes.regionsOcrd };
}

async function processSinglePage(input: {
  readonly doc: PDFDocumentProxy;
  readonly bytes: Uint8Array;
  readonly pageNumber: number;
  readonly options: PdfExtractOptions;
  readonly collector: ReviewCollector;
  readonly seeds: OcrEscalationSeed[];
  readonly dpi: number;
  readonly languages: readonly string[];
  readonly maxRenderPixels: number;
}): Promise<{ page: PdfPage; mediaBytes: number; ocrRan: boolean; regionsOcrd: number }> {
  const { doc, pageNumber, options, collector, seeds } = input;
  const pdfPage = await doc.getPage(pageNumber);
  try {
    const rotate = normalizeRotate(pdfPage.rotate);
    const vp = pdfPage.getViewport({ scale: 1 });
    const vpTransform = toMatrix6(vp.transform);
    const width = Math.round(vp.width * 100) / 100;
    const height = Math.round(vp.height * 100) / 100;
    const [textContent, opScan, ann] = await Promise.all([
      pdfPage.getTextContent(),
      scanPageOperators(pdfPage, vpTransform, width, height),
      inspectPageAnnotations(pdfPage),
    ]);
    const layout = buildPageLayout(textContent.items, vpTransform, { width, height }, opScan.invisibleTextRegions);
    const classification = classifyPage({
      lines: layout.lines, images: opScan.images, imageAreaRatio: opScan.imageAreaRatio,
      vectorCount: opScan.vectorCount, invisibleChars: layout.invisibleChars,
    });
    if (classification.kind === "ocr_layer") {
      for (const l of layout.lines) l.source = "native_ocr_layer";
    }
    const page: PdfPage = { page: pageNumber, width, height, rotate, kind: classification.kind, lines: layout.lines, images: opScan.images };
    if (layout.tables.length > 0) page.tables = layout.tables;
    recordTier1PageFlags({ page, classification, layout, opScan, ann, ocrEnabled: options.ocr !== undefined, collector, seeds });
    const tier2 = await maybeRunTier2ForPage({ ...input, page, classification });
    return { page, mediaBytes: opScan.mediaBytes, ocrRan: tier2.ocrRan, regionsOcrd: tier2.regionsOcrd };
  } finally {
    pdfPage.cleanup();
  }
}

interface PageLoopTotals {
  readonly pages: PdfPage[];
  readonly skippedPages: SkippedPage[];
  readonly mediaBytes: number;
  readonly pagesOcrd: number;
  readonly regionsOcrd: number;
  readonly imagesFound: number;
}

async function runPageSafely(
  input: Parameters<typeof processSinglePage>[0] extends infer P ? Omit<P, "pageNumber"> & { readonly perPageTimeoutMs: number } : never,
  pageNumber: number,
  skippedPages: SkippedPage[],
): Promise<Awaited<ReturnType<typeof processSinglePage>> | null> {
  try {
    return await withTimeout(processSinglePage({ ...input, pageNumber }), input.perPageTimeoutMs);
  } catch (err: unknown) {
    const isTimeout = err instanceof Error && err.message === "PAGE_TIMEOUT";
    skippedPages.push({ page: pageNumber, reason: isTimeout ? "timeout" : "error" });
    input.collector.add("page_skipped", `p${String(pageNumber)}`, { format: "pdf", page: pageNumber, tier: 1 });
    return null;
  }
}

async function runPagesLoop(input: {
  readonly doc: PDFDocumentProxy;
  readonly bytes: Uint8Array;
  readonly pageNumbers: readonly number[];
  readonly options: PdfExtractOptions;
  readonly collector: ReviewCollector;
  readonly seeds: OcrEscalationSeed[];
  readonly dpi: number;
  readonly languages: readonly string[];
  readonly maxRenderPixels: number;
  readonly perPageTimeoutMs: number;
}): Promise<PageLoopTotals> {
  const pages: PdfPage[] = [];
  const skippedPages: SkippedPage[] = [];
  let mediaBytes = 0;
  let pagesOcrd = 0;
  let regionsOcrd = 0;
  let imagesFound = 0;
  for (const pageNumber of input.pageNumbers) {
    const res = await runPageSafely(input, pageNumber, skippedPages);
    if (res === null) continue;
    pages.push(res.page);
    mediaBytes += res.mediaBytes;
    imagesFound += res.page.images.length;
    if (res.ocrRan) pagesOcrd += 1;
    regionsOcrd += res.regionsOcrd;
  }
  return { pages, skippedPages, mediaBytes, pagesOcrd, regionsOcrd, imagesFound };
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

  const limits = { ...DEFAULT_PDF_LIMITS, ...options.limits };
  const dpi = options.ocrDpi ?? 300;
  const loaded = await loadPdfDocument(bytes, {
    maxImageSize: limits.maxRenderPixels,
    ...(options.password !== undefined ? { password: options.password } : {}),
  });
  if (!loaded.ok) return buildEmptyExtraction(bytes, loaded.reason, options);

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
