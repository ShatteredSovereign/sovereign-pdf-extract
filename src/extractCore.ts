/**
 * In-process three-tier PDF and raster image extraction pipeline.
 *
 * @packageDocumentation
 */

import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api.js";
import {
  buildEscalationItems,
  renderEscalationCrops,
  runEscalationCallback,
} from "./escalation.js";
import type { Matrix6 } from "./geometry.js";
import { buildPageLayout } from "./layout.js";
import {
  DEFAULT_OCR_THRESHOLDS,
  runPageOcr,
  runStandaloneImageOcr,
} from "./ocrMerge.js";
import type { OcrEscalationSeed } from "./ocrMerge.js";
import { scanPageOperators } from "./operatorScan.js";
import { classifyPage } from "./pageClassifier.js";
import type { PageClassification } from "./pageClassifier.js";
import {
  inspectPageAnnotations,
  inspectPdfDocument,
  loadPdfDocument,
} from "./pdfLoader.js";
import { readPngDimensions, runPreflight } from "./preflight.js";
import type { PreflightInfo } from "./preflight.js";
import {
  resolveReviewLimits,
  ReviewCollector,
  UNREADABLE_SUMMARY,
} from "./reviewCatalog.js";
import type { BBox, PdfReviewStats } from "./reviewTypes.js";
import type {
  OcrRunSummary,
  PdfEmptyReason,
  PdfExtraction,
  PdfExtractOptions,
  PdfPage,
  SkippedPage,
} from "./types.js";

/** Default resource and security limits for extraction. */
export const DEFAULT_PDF_LIMITS = {
  maxPages: 5000,
  maxOutputChars: 50_000_000,
  perPageTimeoutMs: 20_000,
  timeoutMs: 120_000,
  memoryMb: 1536,
  maxRenderPixels: 40_000_000,
  escalationTimeoutMs: 30_000,
} as const;

const LOW_TEXT_MIN_BYTES = 200 * 1024;
const LOW_TEXT_CHARS_PER_KIB = 5;

function normalizeRotate(raw: number): 0 | 90 | 180 | 270 {
  const mod = ((raw % 360) + 360) % 360;
  if (mod === 90 || mod === 180 || mod === 270) return mod;
  return 0;
}

function buildEmptyExtraction(
  bytes: Uint8Array,
  reason: PdfEmptyReason,
  options: PdfExtractOptions,
): PdfExtraction {
  const result: PdfExtraction = {
    text: "",
    truncated: false,
    pageLimitReached: false,
    skippedPages: [],
    emptyReason: reason,
    pageCount: 0,
    pages: [],
  };
  if (options.review === true) {
    const collector = new ReviewCollector(resolveReviewLimits(options.reviewLimits));
    collector.add("input_unreadable", "doc", { format: "package" }, {
      summary: UNREADABLE_SUMMARY[reason],
    });
    result.review = collector.build(
      {
        inputBytes: bytes.byteLength,
        textChars: 0,
        partsRead: 0,
        mediaBytes: 0,
        pagesTotal: 0,
        pagesRead: 0,
        pagesOcrd: 0,
        imagesFound: 0,
      },
      false,
    );
  }
  return result;
}

async function attachReviewAndEscalations(input: {
  readonly result: PdfExtraction;
  readonly bytes: Uint8Array;
  readonly sourceHash: string;
  readonly isStandaloneImage: boolean;
  readonly options: PdfExtractOptions;
  readonly collector: ReviewCollector;
  readonly seeds: readonly OcrEscalationSeed[];
  readonly stats: PdfReviewStats;
  readonly dpi: number;
  readonly maxRenderPixels: number;
}): Promise<void> {
  const { result, bytes, sourceHash, isStandaloneImage, options, collector, seeds, stats, dpi, maxRenderPixels } = input;
  if (options.review !== true) return;
  result.review = collector.build(stats, false);
  if (seeds.length === 0) return;
  const escalations = buildEscalationItems(sourceHash, seeds, dpi);
  await renderEscalationCrops({
    items: escalations,
    pdfBytes: bytes,
    isStandaloneImage,
    dpi,
    maxRenderPixels,
    ...(options.ocr?.rasterizer !== undefined ? { rasterizer: options.ocr.rasterizer } : {}),
    ...(options.password !== undefined ? { password: options.password } : {}),
  });
  if (options.escalate !== undefined) {
    const timeoutMs = options.limits?.escalationTimeoutMs ?? DEFAULT_PDF_LIMITS.escalationTimeoutMs;
    await runEscalationCallback(escalations, options.escalate, timeoutMs);
  }
  result.escalations = escalations;
}

function makeOcrSummary(adapter: NonNullable<PdfExtractOptions["ocr"]>, dpi: number, pagesOcrd: number, regionsOcrd: number): OcrRunSummary {
  const summary: OcrRunSummary = {
    adapterId: adapter.id,
    adapterVersion: adapter.version,
    dpi,
    pagesOcrd,
    regionsOcrd,
    thresholds: DEFAULT_OCR_THRESHOLDS,
  };
  if (adapter.modelSha256 !== undefined) summary.modelSha256 = adapter.modelSha256;
  return summary;
}

function resolveImagePageSize(bytes: Uint8Array, preflight: PreflightInfo, dpi: number): { widthPts: number; heightPts: number } {
  const dims = preflight.imageFormat === "png" ? readPngDimensions(bytes) : null;
  return {
    widthPts: dims !== null ? Math.round((dims.width * 72) / dpi) : 612,
    heightPts: dims !== null ? Math.round((dims.height * 72) / dpi) : 792,
  };
}

async function extractStandaloneImage(
  bytes: Uint8Array,
  preflight: PreflightInfo,
  options: PdfExtractOptions,
): Promise<PdfExtraction> {
  const dpi = options.ocrDpi ?? 300;
  const { widthPts, heightPts } = resolveImagePageSize(bytes, preflight, dpi);
  const fullBox: BBox = [0, 0, widthPts, heightPts];
  const collector = new ReviewCollector(resolveReviewLimits(options.reviewLimits));
  const page: PdfPage = { page: 1, width: widthPts, height: heightPts, rotate: 0, kind: "scanned", lines: [], images: [{ bbox: fullBox, areaRatio: 1 }] };
  const seeds: OcrEscalationSeed[] = [];
  let pagesOcrd = 0;

  if (options.ocr !== undefined) {
    const res = await runStandaloneImageOcr({
      imageBytes: bytes, widthPts, heightPts, dpi, languages: options.ocrLanguages ?? ["eng"],
      adapter: options.ocr, collector, thresholds: DEFAULT_OCR_THRESHOLDS,
    });
    page.lines = res.lines;
    seeds.push(...res.seeds);
    if (res.ran) pagesOcrd = 1;
  } else {
    collector.add("scanned_page", "p1", { format: "pdf", page: 1, bbox: fullBox, tier: 1 });
    seeds.push({ page: 1, bbox: fullBox, code: "scanned_page", tier: 1, text: "" });
  }

  const text = page.lines.map((l) => l.text).join("\n");
  const result: PdfExtraction = { text, truncated: false, pageLimitReached: false, skippedPages: [], pageCount: 1, pages: [page] };
  if (text.length === 0) result.emptyReason = "no-text";
  if (options.ocr !== undefined && pagesOcrd > 0) result.ocr = makeOcrSummary(options.ocr, dpi, 1, 1);

  await attachReviewAndEscalations({
    result, bytes, sourceHash: preflight.sourceHash, isStandaloneImage: true, options, collector, seeds, dpi,
    maxRenderPixels: options.limits?.maxRenderPixels ?? DEFAULT_PDF_LIMITS.maxRenderPixels,
    stats: { inputBytes: bytes.byteLength, textChars: text.length, partsRead: 1, mediaBytes: bytes.byteLength, pagesTotal: 1, pagesRead: 1, pagesOcrd, imagesFound: 1 },
  });
  return result;
}

function recordDocumentFlags(
  preflight: PreflightInfo,
  docInfo: Awaited<ReturnType<typeof inspectPdfDocument>>,
  collector: ReviewCollector,
): void {
  if (preflight.hasIncrementalUpdates) {
    collector.add("incremental_updates", "doc", { format: "pdf", tier: 1 });
  }
  if (docInfo.hasAcroForm) {
    collector.add("acroform_present", "doc", { format: "pdf", tier: 1 });
  }
  if (docInfo.hasXfa) {
    collector.add("xfa_form", "doc", { format: "pdf", tier: 1 });
  }
  if (docInfo.hasJavaScript) {
    collector.add("javascript_present", "doc", { format: "pdf", tier: 1 });
  }
  if (docInfo.attachmentCount > 0) {
    collector.add("embedded_file", "doc", { format: "pdf", tier: 1 }, { count: docInfo.attachmentCount });
  }
  if (docInfo.hasDigitalSignature) {
    collector.add("digital_signature_present", "doc", { format: "pdf", tier: 1 });
  }
  if (docInfo.encryptedPermissionsOnly) {
    collector.add("encrypted_permissions_only", "doc", { format: "pdf", tier: 1 });
  }
}

function recordLayoutAndQualityFlags(
  page: PdfPage,
  classification: PageClassification,
  layout: ReturnType<typeof buildPageLayout>,
  hasInvisibleText: boolean,
  collector: ReviewCollector,
): void {
  const p = page.page;
  const scope = `p${String(p)}`;
  if (page.rotate !== 0) collector.add("page_rotated", scope, { format: "pdf", page: p, tier: 1 });
  if (layout.hasVerticalText) collector.add("vertical_text", scope, { format: "pdf", page: p, tier: 1 });
  if (layout.isMultiColumn) collector.add("multi_column_layout", scope, { format: "pdf", page: p, tier: 1 });
  if (layout.tableStructureUncertain) collector.add("table_structure_uncertain", scope, { format: "pdf", page: p, tier: 1 });
  if (hasInvisibleText) {
    const ratio = classification.nonWhitespaceChars > 0 ? layout.invisibleChars / classification.nonWhitespaceChars : 1;
    collector.add("invisible_text", scope, { format: "pdf", page: p, tier: 1 }, { severity: ratio > 0.2 ? "high" : "warn" });
  }
  if (classification.quality.unmappedCount > 0) {
    collector.add("unmapped_glyphs", scope, { format: "pdf", page: p, tier: 1 }, {
      count: classification.quality.unmappedCount,
      severity: classification.quality.unmappedHigh ? "high" : "warn",
    });
  }
  if (classification.quality.suspectedGarbled) {
    collector.add("suspected_garbled_text", scope, { format: "pdf", page: p, tier: 1 });
  }
}

function recordAnnotationFlags(
  pageNumber: number,
  ann: Awaited<ReturnType<typeof inspectPageAnnotations>>,
  collector: ReviewCollector,
): void {
  const scope = `p${String(pageNumber)}`;
  if (ann.textAnnotationCount > 0) {
    collector.add("annotation_text_not_extracted", scope, { format: "pdf", page: pageNumber, tier: 1 }, { count: ann.textAnnotationCount });
  }
  if (ann.fileAttachmentCount > 0) {
    collector.add("embedded_file", scope, { format: "pdf", page: pageNumber, tier: 1 }, { count: ann.fileAttachmentCount });
  }
  if (ann.launchActionCount > 0) {
    collector.add("launch_action_present", scope, { format: "pdf", page: pageNumber, tier: 1 }, { count: ann.launchActionCount });
  }
}

function recordTier1PageFlags(input: {
  readonly page: PdfPage;
  readonly classification: PageClassification;
  readonly layout: ReturnType<typeof buildPageLayout>;
  readonly opScan: Awaited<ReturnType<typeof scanPageOperators>>;
  readonly ann: Awaited<ReturnType<typeof inspectPageAnnotations>>;
  readonly ocrEnabled: boolean;
  readonly collector: ReviewCollector;
  readonly seeds: OcrEscalationSeed[];
}): void {
  const { page, classification, layout, opScan, ann, ocrEnabled, collector, seeds } = input;
  recordLayoutAndQualityFlags(page, classification, layout, opScan.hasInvisibleText, collector);
  recordAnnotationFlags(page.page, ann, collector);
  if (!ocrEnabled) {
    recordUnocrdPageFlags(page.page, [0, 0, page.width, page.height], classification, collector, seeds);
  }
}

function recordUnocrdPageFlags(
  pageNumber: number,
  fullBox: BBox,
  classification: PageClassification,
  collector: ReviewCollector,
  seeds: OcrEscalationSeed[],
): void {
  const scope = `p${String(pageNumber)}`;
  if (classification.kind === "scanned") {
    collector.add("scanned_page", scope, { format: "pdf", page: pageNumber, bbox: fullBox, tier: 1 });
    seeds.push({ page: pageNumber, bbox: fullBox, code: "scanned_page", tier: 1, text: "" });
  } else if (classification.kind === "vector_text") {
    collector.add("vector_text_page", scope, { format: "pdf", page: pageNumber, bbox: fullBox, tier: 1 });
    seeds.push({ page: pageNumber, bbox: fullBox, code: "vector_text_page", tier: 1, text: "" });
  } else if (classification.kind === "ocr_layer") {
    collector.add("ocr_text_layer_unverified", scope, {
      format: "pdf",
      page: pageNumber,
      bbox: fullBox,
      tier: 1,
      source: "native_ocr_layer",
    });
    seeds.push({
      page: pageNumber,
      bbox: fullBox,
      code: "ocr_text_layer_unverified",
      tier: 1,
      text: "",
    });
  } else if (classification.uncoveredImages.length > 0) {
    for (const img of classification.uncoveredImages) {
      collector.add("image_region_text_possible", scope, {
        format: "pdf",
        page: pageNumber,
        bbox: img.bbox,
        tier: 1,
      });
      seeds.push({
        page: pageNumber,
        bbox: img.bbox,
        code: "image_region_text_possible",
        tier: 1,
        text: "",
      });
    }
  }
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
      ? requested.filter((p) => p >= 1 && p <= numPages)
      : Array.from({ length: numPages }, (_, idx) => idx + 1);
  if (all.length > maxPages) {
    return { selected: all.slice(0, maxPages), pageLimitReached: true };
  }
  return { selected: all, pageLimitReached: false };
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
    const vpTransform = vp.transform as unknown as Matrix6;
    const width = Math.round(vp.width * 100) / 100;
    const height = Math.round(vp.height * 100) / 100;
    const [textContent, opScan, ann] = await Promise.all([
      pdfPage.getTextContent(),
      scanPageOperators(pdfPage, vpTransform, width, height),
      inspectPageAnnotations(pdfPage),
    ]);
    const layout = buildPageLayout(textContent.items, vpTransform, width, height, opScan.invisibleTextRegions);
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
    try {
      const res = await withTimeout(processSinglePage({ ...input, pageNumber }), input.perPageTimeoutMs);
      pages.push(res.page);
      mediaBytes += res.mediaBytes;
      imagesFound += res.page.images.length;
      if (res.ocrRan) pagesOcrd += 1;
      regionsOcrd += res.regionsOcrd;
    } catch (err: unknown) {
      const isTimeout = err instanceof Error && err.message === "PAGE_TIMEOUT";
      skippedPages.push({ page: pageNumber, reason: isTimeout ? "timeout" : "error" });
      input.collector.add("page_skipped", `p${String(pageNumber)}`, { format: "pdf", page: pageNumber, tier: 1 });
    }
  }
  return { pages, skippedPages, mediaBytes, pagesOcrd, regionsOcrd, imagesFound };
}

function finalizePdfExtraction(
  bytes: Uint8Array,
  totals: PageLoopTotals,
  pageCount: number,
  pageLimitReached: boolean,
  maxOutputChars: number,
  dpi: number,
  options: PdfExtractOptions,
  collector: ReviewCollector,
): PdfExtraction {
  const { text, truncated } = assembleDocumentText(totals.pages, maxOutputChars);
  if (truncated) collector.add("output_truncated", "doc", { format: "pdf", tier: 1 });
  if (bytes.byteLength >= LOW_TEXT_MIN_BYTES && text.length * 1024 < LOW_TEXT_CHARS_PER_KIB * bytes.byteLength) {
    collector.add("low_text_for_size", "doc", { format: "pdf", tier: 1 });
  }
  const result: PdfExtraction = { text, truncated, pageLimitReached, skippedPages: totals.skippedPages, pageCount, pages: totals.pages };
  const allErrored = totals.pages.length === 0 && totals.skippedPages.length > 0 && totals.skippedPages.every((s) => s.reason === "error");
  if (allErrored) {
    result.emptyReason = "invalid-pdf";
    collector.add("input_unreadable", "doc", { format: "package" }, { summary: UNREADABLE_SUMMARY["invalid-pdf"] });
  } else if (text.length === 0) {
    result.emptyReason = "no-text";
  }
  if (options.ocr !== undefined && totals.pagesOcrd > 0) {
    result.ocr = makeOcrSummary(options.ocr, dpi, totals.pagesOcrd, totals.regionsOcrd);
  }
  return result;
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
  let pageCount: number;
  let pageLimitReached: boolean;
  let totals: PageLoopTotals;
  try {
    pageCount = loaded.doc.numPages;
    const docInfo = await inspectPdfDocument(loaded.doc, preflight.hasXfaMarker, options.password !== undefined);
    recordDocumentFlags(preflight, docInfo, collector);
    const selection = selectPageNumbers(pageCount, options.pages, limits.maxPages);
    pageLimitReached = selection.pageLimitReached;
    if (pageLimitReached) collector.add("page_limit_reached", "doc", { format: "pdf", tier: 1 });
    totals = await runPagesLoop({
      doc: loaded.doc, bytes, pageNumbers: selection.selected, options, collector, seeds, dpi,
      languages: options.ocrLanguages ?? ["eng"], maxRenderPixels: limits.maxRenderPixels, perPageTimeoutMs: limits.perPageTimeoutMs,
    });
  } finally {
    await loaded.doc.loadingTask.destroy().catch(() => undefined);
  }

  const result = finalizePdfExtraction(bytes, totals, pageCount, pageLimitReached, limits.maxOutputChars, dpi, options, collector);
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
