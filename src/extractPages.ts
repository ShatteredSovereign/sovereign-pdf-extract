/**
 * Per-page Tier 1 extraction, OCR merge and the bounded page loop.
 *
 * @packageDocumentation
 */

import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api.js";
import { emptyPageHasUnreadableContents } from "./contentsInspect.js";
import { recordTier1PageFlags } from "./extractFlags.js";
import { buildPageLayout, type Matrix6 } from "./layout.js";
import { DEFAULT_OCR_THRESHOLDS, runPageOcr } from "./ocrMerge.js";
import type { OcrEscalationSeed } from "./ocrMerge.js";
import { scanPageOperators } from "./operatorScan.js";
import { classifyPage, type PageClassification } from "./pageClassifier.js";
import { inspectPageAnnotations } from "./pdfLoader.js";
import type { ReviewCollector } from "./reviewCatalog.js";
import type { PdfExtractOptions, PdfPage, SkippedPage } from "./types.js";
import { PDF_ROTATE_90, PDF_ROTATE_180, PDF_ROTATE_270, type PdfPageRotation } from "./types.js";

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

function rejectUnreadableEmptyPage(input: {
  readonly bytes: Uint8Array;
  readonly pageNumber: number;
  readonly lineCount: number;
  readonly imageCount: number;
  readonly vectorCount: number;
}): void {
  if (input.lineCount > 0 || input.imageCount > 0 || input.vectorCount > 0) return;
  if (emptyPageHasUnreadableContents(input.bytes, input.pageNumber)) throw new Error("UNREADABLE_CONTENTS");
}

function markOcrLayer(kind: PageClassification["kind"], lines: PdfPage["lines"]): void {
  if (kind !== "ocr_layer") return;
  for (const line of lines) line.source = "native_ocr_layer";
}

function assemblePage(input: {
  readonly pageNumber: number;
  readonly width: number;
  readonly height: number;
  readonly rotate: PdfPageRotation;
  readonly classification: PageClassification;
  readonly layout: ReturnType<typeof buildPageLayout>;
  readonly images: PdfPage["images"];
}): PdfPage {
  markOcrLayer(input.classification.kind, input.layout.lines);
  const page: PdfPage = {
    page: input.pageNumber, width: input.width, height: input.height, rotate: input.rotate,
    kind: input.classification.kind, lines: input.layout.lines, images: input.images,
  };
  if (input.layout.tables.length > 0) page.tables = input.layout.tables;
  return page;
}

async function readNativePage(pdfPage: Awaited<ReturnType<PDFDocumentProxy["getPage"]>>): Promise<{
  rotate: PdfPageRotation;
  width: number;
  height: number;
  layout: ReturnType<typeof buildPageLayout>;
  opScan: Awaited<ReturnType<typeof scanPageOperators>>;
  ann: Awaited<ReturnType<typeof inspectPageAnnotations>>;
}> {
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
  return { rotate, width, height, layout, opScan, ann };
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
    const native = await readNativePage(pdfPage);
    rejectUnreadableEmptyPage({
      bytes: input.bytes, pageNumber, lineCount: native.layout.lines.length, imageCount: native.opScan.images.length, vectorCount: native.opScan.vectorCount,
    });
    const classification = classifyPage({
      lines: native.layout.lines, images: native.opScan.images, imageAreaRatio: native.opScan.imageAreaRatio,
      vectorCount: native.opScan.vectorCount, invisibleChars: native.layout.invisibleChars,
    });
    const page = assemblePage({
      pageNumber, width: native.width, height: native.height, rotate: native.rotate, classification, layout: native.layout, images: native.opScan.images,
    });
    recordTier1PageFlags({
      page, classification, layout: native.layout, opScan: native.opScan, ann: native.ann, ocrEnabled: options.ocr !== undefined, collector, seeds,
    });
    const tier2 = await maybeRunTier2ForPage({ ...input, page, classification });
    return { page, mediaBytes: native.opScan.mediaBytes, ocrRan: tier2.ocrRan, regionsOcrd: tier2.regionsOcrd };
  } finally {
    pdfPage.cleanup();
  }
}

/** Totals collected while walking selected pages. */
export interface PageLoopTotals {
  /** Successfully extracted pages. */
  readonly pages: PdfPage[];
  /** Pages that timed out or failed. */
  readonly skippedPages: SkippedPage[];
  /** Estimated decoded media bytes. */
  readonly mediaBytes: number;
  /** Pages on which OCR ran. */
  readonly pagesOcrd: number;
  /** OCR regions processed. */
  readonly regionsOcrd: number;
  /** Image paints found. */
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

/** Extract the selected pages, skipping any that time out or fail. */
export async function runPagesLoop(input: {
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
