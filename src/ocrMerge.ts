/**
 * Tier 2 offline OCR execution, coordinate mapping, confidence scoring and merge rules.
 *
 * @packageDocumentation
 */

import {
  compareOcrLayerAmounts,
  convertOcrLines,
  recordOcrConfidenceFlags,
} from "./ocrConfidence.js";
export { convertOcrLines, type OcrEscalationSeed };
import type { OcrEscalationSeed } from "./ocrConfidence.js";
import type { ReviewCollector } from "./reviewCatalog.js";
import { bboxesOverlap } from "./geometry.js";
import type { BBox } from "./reviewTypes.js";
import type {
  OcrAdapter,
  OcrLineResult,
  OcrThresholds,
  PdfLine,
  PdfPage,
} from "./types.js";
import type { PageClassification } from "./pageClassifier.js";

/** Default OCR confidence thresholds (spec 5.5). */
export const DEFAULT_OCR_THRESHOLDS: OcrThresholds = {
  lineConfidencePermille: 800,
  amountConfidencePermille: 900,
};

/** Result of running Tier 2 OCR on a single flagged page. */
export interface PageOcrResult {
  /** True when OCR actually executed on at least one region of this page. */
  readonly ran: boolean;
  /** Number of regions recognized on this page. */
  readonly regionsOcrd: number;
  /** Escalation seeds created from low-confidence lines or mismatches. */
  readonly escalationSeeds: OcrEscalationSeed[];
}

function renumberLines(lines: PdfLine[]): void {
  lines.sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line !== undefined) line.line = i + 1;
  }
}

/** Run Tier 2 OCR on a single flagged page and merge results according to spec 5.4. */
function collectUnmappedSeed(page: PdfPage, classification: PageClassification, seeds: OcrEscalationSeed[]): void {
  if (classification.quality.unmappedHigh && classification.quality.unmappedLines.length > 0) {
    for (const badLine of classification.quality.unmappedLines) {
      seeds.push({
        page: page.page,
        bbox: badLine.bbox,
        code: "unmapped_glyphs",
        tier: 1,
        text: badLine.text,
      });
    }
  }

}

/** Run Tier 2 OCR on a PDF page when required by its classification. */
export async function runPageOcr(input: {
  readonly pdfBytes: Uint8Array;
  readonly page: PdfPage;
  readonly classification: PageClassification;
  readonly adapter: OcrAdapter;
  readonly dpi: number;
  readonly languages: readonly string[];
  readonly maxRenderPixels: number;
  readonly password?: string;
  readonly collector: ReviewCollector;
  readonly thresholds: OcrThresholds;
}): Promise<PageOcrResult> {
  const { page, classification, adapter, collector } = input;
  const scope = `p${String(page.page)}`;
  const seeds: OcrEscalationSeed[] = [];

  if (!classification.needsOcr) {
    return { ran: false, regionsOcrd: 0, escalationSeeds: seeds };
  }
  if (adapter.rasterizer === undefined) {
    collector.add("ocr_unavailable", scope, { format: "pdf", page: page.page, tier: 2 });
    return { ran: false, regionsOcrd: 0, escalationSeeds: seeds };
  }

  const fullPageBox: BBox = [0, 0, page.width, page.height];
  if (
    classification.kind === "scanned" ||
    classification.kind === "ocr_layer" ||
    classification.kind === "vector_text"
  ) {
    return runWholePageOcr({ ...input, fullPageBox, scope, seeds });
  }

  if (classification.uncoveredImages.length > 0) {
    return runImageRegionsOcr({ ...input, scope, seeds });
  }

  collectUnmappedSeed(page, classification, seeds);
  return { ran: false, regionsOcrd: 0, escalationSeeds: seeds };
}

async function renderAndRecognize(input: {
  readonly pdfBytes: Uint8Array;
  readonly pageNumber: number;
  readonly bbox: BBox;
  readonly crop?: BBox;
  readonly dpi: number;
  readonly languages: readonly string[];
  readonly maxRenderPixels: number;
  readonly password?: string;
  readonly adapter: OcrAdapter;
  readonly collector: ReviewCollector;
}): Promise<{ lines: PdfLine[]; skewDegrees?: number; dpi: number } | null> {
  const rasterizer = input.adapter.rasterizer;
  if (rasterizer === undefined) return null;
  const scope = `p${String(input.pageNumber)}`;
  const renderArgs: Parameters<typeof rasterizer.renderPage>[0] = {
    pdfBytes: input.pdfBytes,
    page: input.pageNumber,
    dpi: input.dpi,
    maxRenderPixels: input.maxRenderPixels,
    ...(input.crop !== undefined ? { crop: input.crop } : {}),
    ...(input.password !== undefined ? { password: input.password } : {}),
  };
  const rendered = await rasterizer.renderPage(renderArgs);
  if (rendered.downscaled) {
    input.collector.add("render_downscaled", scope, { format: "pdf", page: input.pageNumber, tier: 2 });
  }
  const recognized = await input.adapter.recognize({
    image: rendered.png,
    dpi: rendered.dpi,
    region: { page: input.pageNumber, bbox: input.bbox },
    languages: input.languages,
  });
  return {
    lines: [],
    dpi: rendered.dpi,
    ...(recognized.skewDegrees !== undefined ? { skewDegrees: recognized.skewDegrees } : {}),
    rawLines: recognized.lines,
  } as { lines: PdfLine[]; skewDegrees?: number; dpi: number; rawLines: readonly OcrLineResult[] };
}

function applyWholePageOcrResult(
  rr: { dpi: number; skewDegrees?: number; rawLines: readonly OcrLineResult[] },
  ctx: {
    readonly page: PdfPage;
    readonly classification: PageClassification;
    readonly collector: ReviewCollector;
    readonly thresholds: OcrThresholds;
    readonly fullPageBox: BBox;
    readonly scope: string;
    readonly seeds: OcrEscalationSeed[];
  },
): void {
  const { page, classification, collector, thresholds, fullPageBox, scope, seeds } = ctx;
  if (rr.skewDegrees !== undefined && Math.abs(rr.skewDegrees) > 1) {
    collector.add("page_skewed", scope, { format: "pdf", page: page.page, tier: 2 });
  }
  const ocrLines = convertOcrLines(rr.rawLines, rr.dpi, fullPageBox, { width: page.width, height: page.height, startLineNumber: 1 });
  if (classification.kind === "ocr_layer") {
    for (const l of page.lines) l.source = "native_ocr_layer";
    compareOcrLayerAmounts({ pageNumber: page.page, nativeLines: page.lines, ocrLines: ocrLines, collector: collector, seeds: seeds });
  } else {
    page.lines = ocrLines;
    collector.add("scanned_page_ocrd", scope, { format: "pdf", page: page.page, tier: 2, source: "ocr" });
  }
  recordOcrConfidenceFlags({ pageNumber: page.page, lines: ocrLines, collector: collector, thresholds: thresholds, seeds: seeds });
}

async function runWholePageOcr(input: {
  readonly pdfBytes: Uint8Array;
  readonly page: PdfPage;
  readonly classification: PageClassification;
  readonly adapter: OcrAdapter;
  readonly dpi: number;
  readonly languages: readonly string[];
  readonly maxRenderPixels: number;
  readonly password?: string;
  readonly collector: ReviewCollector;
  readonly thresholds: OcrThresholds;
  readonly fullPageBox: BBox;
  readonly scope: string;
  readonly seeds: OcrEscalationSeed[];
}): Promise<PageOcrResult> {
  const { page, classification, collector, thresholds, fullPageBox, scope, seeds } = input;
  try {
    const rr = (await renderAndRecognize({
      pdfBytes: input.pdfBytes,
      pageNumber: page.page,
      bbox: fullPageBox,
      dpi: input.dpi,
      languages: input.languages,
      maxRenderPixels: input.maxRenderPixels,
      adapter: input.adapter,
      collector,
      ...(input.password !== undefined ? { password: input.password } : {}),
    })) as ({ dpi: number; skewDegrees?: number; rawLines: readonly OcrLineResult[] } | null);
    if (rr === null) return { ran: false, regionsOcrd: 0, escalationSeeds: seeds };
    applyWholePageOcrResult(rr, { page, classification, collector, thresholds, fullPageBox, scope, seeds });
    return { ran: true, regionsOcrd: 1, escalationSeeds: seeds };
  } catch {
    collector.add("ocr_unavailable", scope, { format: "pdf", page: page.page, tier: 2 });
    return { ran: false, regionsOcrd: 0, escalationSeeds: seeds };
  }
}

async function ocrSingleImageRegion(
  imgBox: BBox,
  nativeBoxes: readonly BBox[],
  input: {
    readonly pdfBytes: Uint8Array;
    readonly page: PdfPage;
    readonly adapter: OcrAdapter;
    readonly dpi: number;
    readonly languages: readonly string[];
    readonly maxRenderPixels: number;
    readonly password?: string;
    readonly collector: ReviewCollector;
    readonly thresholds: OcrThresholds;
    readonly scope: string;
    readonly seeds: OcrEscalationSeed[];
  },
): Promise<boolean> {
  const { page, collector, thresholds, scope, seeds } = input;
  try {
    const rr = (await renderAndRecognize({
      pdfBytes: input.pdfBytes, pageNumber: page.page, bbox: imgBox, crop: imgBox,
      dpi: input.dpi, languages: input.languages, maxRenderPixels: input.maxRenderPixels,
      adapter: input.adapter, collector,
      ...(input.password !== undefined ? { password: input.password } : {}),
    })) as ({ dpi: number; rawLines: readonly OcrLineResult[] } | null);
    if (rr === null) return false;
    const ocrLines = convertOcrLines(rr.rawLines, rr.dpi, imgBox, { width: page.width, height: page.height, startLineNumber: page.lines.length + 1 });
    const nonOverlapping = ocrLines.filter((ol) => !nativeBoxes.some((nb) => bboxesOverlap(ol.bbox, nb, 0.2)));
    if (nonOverlapping.length > 0) {
      page.lines.push(...nonOverlapping);
      recordOcrConfidenceFlags({ pageNumber: page.page, lines: nonOverlapping, collector, thresholds, seeds });
    }
    return true;
  } catch {
    collector.add("ocr_unavailable", scope, { format: "pdf", page: page.page, tier: 2 });
    return false;
  }
}

async function runImageRegionsOcr(input: {
  readonly pdfBytes: Uint8Array;
  readonly page: PdfPage;
  readonly classification: PageClassification;
  readonly adapter: OcrAdapter;
  readonly dpi: number;
  readonly languages: readonly string[];
  readonly maxRenderPixels: number;
  readonly password?: string;
  readonly collector: ReviewCollector;
  readonly thresholds: OcrThresholds;
  readonly scope: string;
  readonly seeds: OcrEscalationSeed[];
}): Promise<PageOcrResult> {
  const { page, classification, seeds } = input;
  let regionsOcrd = 0;
  const nativeBoxes = page.lines.map((l) => l.bbox);
  for (const img of classification.uncoveredImages) {
    const ran = await ocrSingleImageRegion(img.bbox, nativeBoxes, input);
    if (ran) regionsOcrd += 1;
  }
  if (regionsOcrd > 0) renumberLines(page.lines);
  return { ran: regionsOcrd > 0, regionsOcrd, escalationSeeds: seeds };
}

/** Run Tier 2 OCR directly on a standalone raster image (PNG, JPEG, TIFF). */
export async function runStandaloneImageOcr(input: {
  readonly imageBytes: Uint8Array;
  readonly widthPts: number;
  readonly heightPts: number;
  readonly dpi: number;
  readonly languages: readonly string[];
  readonly adapter: OcrAdapter;
  readonly collector: ReviewCollector;
  readonly thresholds: OcrThresholds;
}): Promise<{ lines: PdfLine[]; seeds: OcrEscalationSeed[]; ran: boolean }> {
  const { imageBytes, widthPts, heightPts, dpi, languages, adapter, collector, thresholds } = input;
  const fullBox: BBox = [0, 0, widthPts, heightPts];
  const seeds: OcrEscalationSeed[] = [];
  try {
    const recognized = await adapter.recognize({
      image: imageBytes,
      dpi,
      region: { page: 1, bbox: fullBox },
      languages,
    });
    if (recognized.skewDegrees !== undefined && Math.abs(recognized.skewDegrees) > 1) {
      collector.add("page_skewed", "p1", { format: "pdf", page: 1, tier: 2 });
    }
    const lines = convertOcrLines(recognized.lines, dpi, fullBox, { width: widthPts, height: heightPts, startLineNumber: 1 });
    collector.add("scanned_page_ocrd", "p1", {
      format: "pdf",
      page: 1,
      tier: 2,
      source: "ocr",
    });
    recordOcrConfidenceFlags({ pageNumber: 1, lines: lines, collector: collector, thresholds: thresholds, seeds: seeds });
    return { lines, seeds, ran: true };
  } catch {
    collector.add("ocr_unavailable", "p1", { format: "pdf", page: 1, tier: 2 });
    return { lines: [], seeds, ran: false };
  }
}
