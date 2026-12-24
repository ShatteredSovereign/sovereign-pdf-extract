/**
 * OCR coordinate conversion, confidence scoring, and amount cross-checks.
 *
 * @packageDocumentation
 */

import {
  bboxesOverlap,
  clampBBox,
  extractAmountTokens,
  isAmountToken,
} from "./geometry.js";
import type { PdfReviewFlagCode } from "./reviewTypes.js";

/** Escalation candidate produced during Tier 2 OCR merge. */
export interface OcrEscalationSeed {
  readonly page: number;
  readonly bbox: BBox;
  readonly code: PdfReviewFlagCode;
  readonly tier: 1 | 2;
  readonly text: string;
  readonly ocrConfidence?: number;
}
import type { ReviewCollector } from "./reviewCatalog.js";
import type { BBox } from "./reviewTypes.js";
import type { OcrLineResult, OcrThresholds, PdfLine, PdfWord } from "./types.js";

function toPermille(confidence01: number): number {
  if (!Number.isFinite(confidence01)) return 0;
  return Math.max(0, Math.min(1000, Math.round(confidence01 * 1000)));
}

function pxToDisplayBBox(
  bboxPx: readonly [number, number, number, number],
  dpi: number,
  origin: BBox,
  pageSize: { readonly width: number; readonly height: number },
): BBox {
  const { width: pageWidth, height: pageHeight } = pageSize;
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
function convertOneOcrLine(
  raw: OcrLineResult,
  lineNumber: number,
  dpi: number,
  geom: { readonly origin: BBox; readonly width: number; readonly height: number },
): PdfLine | null {
  const text = raw.text.trim();
  if (text.length === 0) return null;
  const pageSize = { width: geom.width, height: geom.height };
  const bbox = pxToDisplayBBox(raw.bboxPx, dpi, geom.origin, pageSize);
  const words: PdfWord[] | undefined = raw.words
    ?.map((w) => ({ text: w.text.trim(), bbox: pxToDisplayBBox(w.bboxPx, dpi, geom.origin, pageSize), ocrConfidence: toPermille(w.confidence) }))
    .filter((w) => w.text.length > 0);
  const line: PdfLine = { line: lineNumber, text, bbox, source: "ocr", tier: 2, ocrConfidence: toPermille(raw.confidence) };
  if (words !== undefined && words.length > 0) line.words = words;
  return line;
}

/** Convert pixel-space OCR lines into display-space {@link PdfLine} records. */
export function convertOcrLines(
  ocrLines: readonly OcrLineResult[],
  dpi: number,
  origin: BBox,
  pageSpec: { readonly width: number; readonly height: number; readonly startLineNumber: number },
): PdfLine[] {
  const geom = { origin, width: pageSpec.width, height: pageSpec.height };
  const result: PdfLine[] = [];
  for (const raw of ocrLines) {
    const line = convertOneOcrLine(raw, pageSpec.startLineNumber + result.length, dpi, geom);
    if (line !== null) result.push(line);
  }
  return result;
}

/** Record low-confidence OCR flags and escalation seeds for a page. */
export function recordOcrConfidenceFlags(ctx: {
  readonly pageNumber: number;
  readonly lines: readonly PdfLine[];
  readonly collector: ReviewCollector;
  readonly thresholds: OcrThresholds;
  readonly seeds: OcrEscalationSeed[];
}): void {
  const { pageNumber, lines, collector, thresholds, seeds } = ctx;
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
    checkAmountWordConfidence({ pageNumber, line, collector, thresholds, seeds });
  }
}

function checkAmountWordConfidence(ctx: {
  readonly pageNumber: number;
  readonly line: PdfLine;
  readonly collector: ReviewCollector;
  readonly thresholds: OcrThresholds;
  readonly seeds: OcrEscalationSeed[];
}): void {
  const { pageNumber, line, collector, thresholds, seeds } = ctx;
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

/** Cross-check native OCR layer amounts against fresh Tier 2 OCR lines. */
export function compareOcrLayerAmounts(ctx: {
  readonly pageNumber: number;
  readonly nativeLines: readonly PdfLine[];
  readonly ocrLines: readonly PdfLine[];
  readonly collector: ReviewCollector;
  readonly seeds: OcrEscalationSeed[];
}): void {
  const { pageNumber, nativeLines, ocrLines, collector, seeds } = ctx;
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

