/**
 * Tier 2 offline OCR execution, coordinate mapping, confidence scoring and merge rules.
 *
 * @packageDocumentation
 */

import {
  bboxesOverlap,
  clampBBox,
  extractAmountTokens,
  isAmountToken,
} from "./geometry.js";
import type { ReviewCollector } from "./reviewCatalog.js";
import type { BBox, PdfReviewFlagCode } from "./reviewTypes.js";
import type {
  OcrAdapter,
  OcrLineResult,
  OcrThresholds,
  PdfLine,
  PdfPage,
  PdfWord,
} from "./types.js";
import type { PageClassification } from "./pageClassifier.js";

/** Default OCR confidence thresholds (spec 5.5). */
export const DEFAULT_OCR_THRESHOLDS: OcrThresholds = {
  lineConfidencePermille: 800,
  amountConfidencePermille: 900,
};

/** Escalation candidate produced during Tier 2 OCR merge. */
export interface OcrEscalationSeed {
  /** One-based page number. */
  readonly page: number;
  /** Display-space bounding box. */
  readonly bbox: BBox;
  /** Triggering flag code. */
  readonly code: PdfReviewFlagCode;
  /** Extraction tier. */
  readonly tier: 1 | 2;
  /** Current best text. */
  readonly text: string;
  /** OCR confidence in permille when available. */
  readonly ocrConfidence?: number;
}

/** Result of running Tier 2 OCR on a single flagged page. */
export interface PageOcrResult {
  /** True when OCR actually executed on at least one region of this page. */
  readonly ran: boolean;
  /** Number of regions recognized on this page. */
  readonly regionsOcrd: number;
  /** Escalation seeds created from low-confidence lines or mismatches. */
  readonly escalationSeeds: OcrEscalationSeed[];
}

function toPermille(confidence01: number): number {
  if (!Number.isFinite(confidence01)) return 0;
  return Math.max(0, Math.min(1000, Math.round(confidence01 * 1000)));
}

function pxToDisplayBBox(
  bboxPx: readonly [number, number, number, number],
  dpi: number,
  origin: BBox,
  pageWidth: number,
  pageHeight: number,
): BBox {
  const scale = 72 / Math.max(1, dpi);
  return clampBBox(
    [
      origin[0] + bboxPx[0] * scale,
      origin[1] + bboxPx[1] * scale,
      origin[0] + bboxPx[2] * scale,
      origin[1] + bboxPx[3] * scale,
    ],
    pageWidth,
    pageHeight,
  );
}

/** Convert adapter pixel-space OCR lines into display-space `PdfLine[]`. */
export function convertOcrLines(
  ocrLines: readonly OcrLineResult[],
  dpi: number,
  origin: BBox,
  pageWidth: number,
  pageHeight: number,
  startLineNumber: number,
): PdfLine[] {
  const out: PdfLine[] = [];
  for (const raw of ocrLines) {
    const text = raw.text.trim();
    if (text.length === 0) continue;
    const bbox = pxToDisplayBBox(raw.bboxPx, dpi, origin, pageWidth, pageHeight);
    const ocrConfidence = toPermille(raw.confidence);
    const line: PdfLine = {
      line: startLineNumber + out.length,
      text,
      bbox,
      source: "ocr",
      tier: 2,
      ocrConfidence,
    };
    if (raw.words !== undefined && raw.words.length > 0) {
      const words: PdfWord[] = raw.words
        .filter((w) => w.text.trim().length > 0)
        .map((w) => ({
          text: w.text.trim(),
          bbox: pxToDisplayBBox(w.bboxPx, dpi, origin, pageWidth, pageHeight),
          ocrConfidence: toPermille(w.confidence),
        }));
      if (words.length > 0) line.words = words;
    }
    out.push(line);
  }
  return out;
}

function recordOcrConfidenceFlags(
  pageNumber: number,
  lines: readonly PdfLine[],
  collector: ReviewCollector,
  thresholds: OcrThresholds,
  seeds: OcrEscalationSeed[],
): void {
  const scope = `p${String(pageNumber)}`;
  for (const line of lines) {
    const conf = line.ocrConfidence ?? 1000;
    if (conf < thresholds.lineConfidencePermille) {
      collector.add("ocr_low_confidence", scope, {
        format: "pdf",
        page: pageNumber,
        line: line.line,
        bbox: line.bbox,
        tier: 2,
        ocrConfidence: conf,
        source: "ocr",
      });
      seeds.push({
        page: pageNumber,
        bbox: line.bbox,
        code: "ocr_low_confidence",
        tier: 2,
        text: line.text,
        ocrConfidence: conf,
      });
    }
    checkAmountWordConfidence(pageNumber, line, collector, thresholds, seeds);
  }
}

function checkAmountWordConfidence(
  pageNumber: number,
  line: PdfLine,
  collector: ReviewCollector,
  thresholds: OcrThresholds,
  seeds: OcrEscalationSeed[],
): void {
  const scope = `p${String(pageNumber)}`;
  const words = line.words ?? [];
  for (const word of words) {
    const wConf = word.ocrConfidence ?? line.ocrConfidence ?? 1000;
    if (isAmountToken(word.text) && wConf < thresholds.amountConfidencePermille) {
      collector.add("ocr_low_confidence_amount", scope, {
        format: "pdf",
        page: pageNumber,
        line: line.line,
        bbox: word.bbox,
        tier: 2,
        ocrConfidence: wConf,
        source: "ocr",
      });
      seeds.push({
        page: pageNumber,
        bbox: word.bbox,
        code: "ocr_low_confidence_amount",
        tier: 2,
        text: word.text,
        ocrConfidence: wConf,
      });
    }
  }
}

function compareOcrLayerAmounts(
  pageNumber: number,
  nativeLines: readonly PdfLine[],
  ocrLines: readonly PdfLine[],
  collector: ReviewCollector,
  seeds: OcrEscalationSeed[],
): void {
  const scope = `p${String(pageNumber)}`;
  for (const nativeLine of nativeLines) {
    const nativeAmounts = extractAmountTokens(nativeLine.text);
    if (nativeAmounts.length === 0) continue;
    const overlapping = ocrLines.filter((ol) => bboxesOverlap(nativeLine.bbox, ol.bbox, 0.15));
    if (overlapping.length === 0) continue;
    const ocrAmounts = overlapping.flatMap((ol) => extractAmountTokens(ol.text));
    const differs =
      nativeAmounts.length !== ocrAmounts.length ||
      nativeAmounts.some((amt, idx) => amt !== ocrAmounts[idx]);
    if (differs) {
      collector.add("ocr_text_layer_mismatch", scope, {
        format: "pdf",
        page: pageNumber,
        line: nativeLine.line,
        bbox: nativeLine.bbox,
        tier: 2,
        source: "native_ocr_layer",
      });
      seeds.push({
        page: pageNumber,
        bbox: nativeLine.bbox,
        code: "ocr_text_layer_mismatch",
        tier: 2,
        text: nativeLine.text,
      });
    }
  }
}

function renumberLines(lines: PdfLine[]): void {
  lines.sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line !== undefined) line.line = i + 1;
  }
}

/** Run Tier 2 OCR on a single flagged page and merge results according to spec 5.4. */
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
    if (rr.skewDegrees !== undefined && Math.abs(rr.skewDegrees) > 1) {
      collector.add("page_skewed", scope, { format: "pdf", page: page.page, tier: 2 });
    }
    const ocrLines = convertOcrLines(rr.rawLines, rr.dpi, fullPageBox, page.width, page.height, 1);
    if (classification.kind === "ocr_layer") {
      for (const l of page.lines) l.source = "native_ocr_layer";
      compareOcrLayerAmounts(page.page, page.lines, ocrLines, collector, seeds);
    } else {
      page.lines = ocrLines;
      collector.add("scanned_page_ocrd", scope, { format: "pdf", page: page.page, tier: 2, source: "ocr" });
    }
    recordOcrConfidenceFlags(page.page, ocrLines, collector, thresholds, seeds);
    return { ran: true, regionsOcrd: 1, escalationSeeds: seeds };
  } catch {
    collector.add("ocr_unavailable", scope, { format: "pdf", page: page.page, tier: 2 });
    return { ran: false, regionsOcrd: 0, escalationSeeds: seeds };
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
  const { page, classification, collector, thresholds, scope, seeds } = input;
  let regionsOcrd = 0;
  const nativeBoxes = page.lines.map((l) => l.bbox);
  for (const img of classification.uncoveredImages) {
    try {
      const rr = (await renderAndRecognize({
        pdfBytes: input.pdfBytes,
        pageNumber: page.page,
        bbox: img.bbox,
        crop: img.bbox,
        dpi: input.dpi,
        languages: input.languages,
        maxRenderPixels: input.maxRenderPixels,
        adapter: input.adapter,
        collector,
        ...(input.password !== undefined ? { password: input.password } : {}),
      })) as ({ dpi: number; rawLines: readonly OcrLineResult[] } | null);
      if (rr === null) continue;
      const ocrLines = convertOcrLines(rr.rawLines, rr.dpi, img.bbox, page.width, page.height, page.lines.length + 1);
      const nonOverlapping = ocrLines.filter((ol) => !nativeBoxes.some((nb) => bboxesOverlap(ol.bbox, nb, 0.2)));
      if (nonOverlapping.length > 0) {
        page.lines.push(...nonOverlapping);
        recordOcrConfidenceFlags(page.page, nonOverlapping, collector, thresholds, seeds);
      }
      regionsOcrd += 1;
    } catch {
      collector.add("ocr_unavailable", scope, { format: "pdf", page: page.page, tier: 2 });
    }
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
    const lines = convertOcrLines(recognized.lines, dpi, fullBox, widthPts, heightPts, 1);
    collector.add("scanned_page_ocrd", "p1", {
      format: "pdf",
      page: 1,
      tier: 2,
      source: "ocr",
    });
    recordOcrConfidenceFlags(1, lines, collector, thresholds, seeds);
    return { lines, seeds, ran: true };
  } catch {
    collector.add("ocr_unavailable", "p1", { format: "pdf", page: 1, tier: 2 });
    return { lines: [], seeds, ran: false };
  }
}
