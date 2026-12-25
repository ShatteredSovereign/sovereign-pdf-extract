/**
 * Review flag recording and Tier 3 escalation attachment for PDF extraction.
 *
 * @packageDocumentation
 */

import {
  buildEscalationItems,
  renderEscalationCrops,
  runEscalationCallback,
} from "./escalation.js";
import type { buildPageLayout } from "./layout.js";
import type { OcrEscalationSeed } from "./ocrMerge.js";
import type { PreflightInfo } from "./preflight.js";
import type { scanPageOperators } from "./operatorScan.js";
import type { PageClassification } from "./pageClassifier.js";
import type { inspectPageAnnotations, inspectPdfDocument } from "./pdfLoader.js";
import type { ReviewCollector } from "./reviewCatalog.js";
import type { BBox, PdfReviewStats } from "./reviewTypes.js";
import type { PdfExtraction, PdfExtractOptions, PdfPage } from "./types.js";

export const DEFAULT_PDF_LIMITS = {
  maxPages: 5000,
  maxOutputChars: 50_000_000,
  perPageTimeoutMs: 20_000,
  timeoutMs: 120_000,
  memoryMb: 1536,
  maxRenderPixels: 40_000_000,
  escalationTimeoutMs: 30_000,
} as const;

function isScanIncomplete(result: PdfExtraction): boolean {
  return result.truncated || result.pageLimitReached || result.skippedPages.length > 0;
}

/** Attach review report and optional Tier 3 escalations to an extraction result. */
export async function attachReviewAndEscalations(input: {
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
  result.review = collector.build(stats, isScanIncomplete(result));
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


/** Record document-level preflight and PDF catalog review flags. */
export function recordDocumentFlags(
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

function recordTextQualityFlags(
  p: number,
  scope: string,
  classification: PageClassification,
  collector: ReviewCollector,
): void {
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

function recordLayoutAndQualityFlags(ctx: {
  readonly page: PdfPage;
  readonly classification: PageClassification;
  readonly layout: ReturnType<typeof buildPageLayout>;
  readonly hasInvisibleText: boolean;
  readonly collector: ReviewCollector;
}): void {
  const { page, classification, layout, hasInvisibleText, collector } = ctx;
  const p = page.page;
  const scope = `p${String(p)}`;
  const loc = { format: "pdf" as const, page: p, tier: 1 as const };
  const checks: readonly [boolean, "page_rotated" | "vertical_text" | "multi_column_layout" | "table_structure_uncertain"][] = [
    [page.rotate !== 0, "page_rotated"],
    [layout.hasVerticalText, "vertical_text"],
    [layout.isMultiColumn, "multi_column_layout"],
    [layout.tableStructureUncertain, "table_structure_uncertain"],
  ];
  for (const [cond, code] of checks) if (cond) collector.add(code, scope, loc);
  if (hasInvisibleText) {
    const ratio = classification.nonWhitespaceChars > 0 ? layout.invisibleChars / classification.nonWhitespaceChars : 1;
    const HIGH_INVISIBLE_RATIO = 0.2;
    collector.add("invisible_text", scope, loc, { severity: ratio > HIGH_INVISIBLE_RATIO ? "high" : "warn" });
  }
  recordTextQualityFlags(p, scope, classification, collector);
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

/** Record Tier 1 layout, annotation, and un-OCR'd page flags. */
export function recordTier1PageFlags(input: {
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
  recordLayoutAndQualityFlags({ page, classification, layout, hasInvisibleText: opScan.hasInvisibleText, collector });
  recordAnnotationFlags(page.page, ann, collector);
  if (!ocrEnabled) {
    recordUnocrdPageFlags({ pageNumber: page.page, fullBox: [0, 0, page.width, page.height], classification, collector, seeds });
  }
}

/** Record review flags and escalation seeds for a page without OCR. */
export function recordUnocrdPageFlags(ctx: {
  readonly pageNumber: number;
  readonly fullBox: BBox;
  readonly classification: PageClassification;
  readonly collector: ReviewCollector;
  readonly seeds: OcrEscalationSeed[];
}): void {
  const { pageNumber, fullBox, classification, collector, seeds } = ctx;
  const scope = `p${String(pageNumber)}`;
  const kindCode =
    classification.kind === "scanned" ? "scanned_page"
    : classification.kind === "vector_text" ? "vector_text_page"
    : classification.kind === "ocr_layer" ? "ocr_text_layer_unverified"
    : undefined;
  if (kindCode !== undefined) {
    const extra = kindCode === "ocr_text_layer_unverified" ? { source: "native_ocr_layer" as const } : {};
    collector.add(kindCode, scope, { format: "pdf", page: pageNumber, bbox: fullBox, tier: 1, ...extra });
    seeds.push({ page: pageNumber, bbox: fullBox, code: kindCode, tier: 1, text: "" });
    return;
  }
  for (const img of classification.uncoveredImages) {
    collector.add("image_region_text_possible", scope, { format: "pdf", page: pageNumber, bbox: img.bbox, tier: 1 });
    seeds.push({ page: pageNumber, bbox: img.bbox, code: "image_region_text_possible", tier: 1, text: "" });
  }
}


