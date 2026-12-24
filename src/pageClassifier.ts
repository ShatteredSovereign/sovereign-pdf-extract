/**
 * Deterministic Tier 1 page classification, glyph-map heuristics and Tier 2 OCR candidate selection.
 *
 * @packageDocumentation
 */

import { bboxesOverlap } from "./geometry.js";
import type { BBox } from "./reviewTypes.js";
import type { PdfImageRegion, PdfLine, PdfPageKind } from "./types.js";

/** Tunable Tier 1 classification thresholds. */
export const CLASSIFIER_THRESHOLDS = {
  minNativeChars: 40,
  scannedImageAreaRatio: 0.5,
  ocrLayerInvisibleRatio: 0.7,
  minVectorTextOps: 200,
  minImageRegionAreaRatio: 0.04,
  minImageRegionWidthPts: 60,
  minImageRegionHeightPts: 20,
  unmappedHighRatio: 0.05,
} as const;

/** Glyph-map and garbled-text heuristic findings for a page. */
export interface TextQualityFindings {
  /** Number of unmapped/replacement/PUA/control characters. */
  readonly unmappedCount: number;
  /** Fraction of non-whitespace characters that are unmapped. */
  readonly unmappedRatio: number;
  /** True when unmapped glyphs exceed the high-severity threshold (> 5%). */
  readonly unmappedHigh: boolean;
  /** Lines containing unmapped glyphs (candidates for Tier 2 evidence). */
  readonly unmappedLines: readonly PdfLine[];
  /** True when text appears statistically garbled. */
  readonly suspectedGarbled: boolean;
}

/** Classification and Tier 2 candidate regions for a single page. */
export interface PageClassification {
  /** Deterministic page class. */
  readonly kind: PdfPageKind;
  /** Total non-whitespace extracted characters on the page. */
  readonly nonWhitespaceChars: number;
  /** Text quality findings. */
  readonly quality: TextQualityFindings;
  /** Uncovered image regions on a `native_with_images` page that could hold text. */
  readonly uncoveredImages: readonly PdfImageRegion[];
  /** True when Tier 2 OCR should run on this page (whole page, uncovered images, or unmapped lines). */
  readonly needsOcr: boolean;
}

function isDisallowedControl(code: number): boolean {
  if (code >= 0x7f && code <= 0x9f) return true;
  return code < 0x20 && code !== 9 && code !== 10 && code !== 12 && code !== 13;
}

function isUnmappedChar(code: number): boolean {
  if (code === 0xfffd) return true;
  if (code >= 0xe000 && code <= 0xf8ff) return true;
  if (code >= 0xf0000 && code <= 0xffffd) return true;
  return isDisallowedControl(code);
}

function countUnmappedInString(str: string): number {
  let count = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isUnmappedChar(cp)) count += 1;
  }
  return count;
}

function isSymbolOnlyToken(token: string): boolean {
  return token.length >= 4 && !/[A-Za-z0-9]/.test(token);
}

function detectGarbledText(lines: readonly PdfLine[], totalNonWs: number): boolean {
  const MIN_GARBLED_CHARS = 30;
  if (totalNonWs < MIN_GARBLED_CHARS) return false;
  const tokens = lines.flatMap((l) => l.text.split(/[\s\t]+/)).filter((t) => t.length > 0);
  if (tokens.length < 10) return false;
  const symbolOnly = tokens.filter(isSymbolOnlyToken).length;
  const GARBLED_SYMBOL_RATIO = 0.4;
  return symbolOnly / tokens.length > GARBLED_SYMBOL_RATIO;
}

/** Analyze extracted page lines for missing ToUnicode maps and garbled text. */
export function analyzeTextQuality(lines: readonly PdfLine[], totalNonWs: number): TextQualityFindings {
  let unmappedCount = 0;
  const unmappedLines: PdfLine[] = [];
  for (const line of lines) {
    const c = countUnmappedInString(line.text);
    if (c > 0) {
      unmappedCount += c;
      unmappedLines.push(line);
    }
  }
  const unmappedRatio = totalNonWs > 0 ? unmappedCount / totalNonWs : 0;
  const unmappedHigh = unmappedCount > 0 && unmappedRatio > CLASSIFIER_THRESHOLDS.unmappedHighRatio;
  const suspectedGarbled = detectGarbledText(lines, totalNonWs);
  return { unmappedCount, unmappedRatio, unmappedHigh, unmappedLines, suspectedGarbled };
}

function isSignificantUncoveredImage(img: PdfImageRegion, lineBoxes: readonly BBox[]): boolean {
  const w = img.bbox[2] - img.bbox[0];
  const h = img.bbox[3] - img.bbox[1];
  if (
    img.areaRatio < CLASSIFIER_THRESHOLDS.minImageRegionAreaRatio ||
    w < CLASSIFIER_THRESHOLDS.minImageRegionWidthPts ||
    h < CLASSIFIER_THRESHOLDS.minImageRegionHeightPts
  ) {
    return false;
  }
  const IMAGE_TEXT_OVERLAP_RATIO = 0.2;
  return !lineBoxes.some((lb) => bboxesOverlap(img.bbox, lb, IMAGE_TEXT_OVERLAP_RATIO));
}

/** Classify a page and determine whether Tier 2 OCR is needed. */
export function classifyPage(input: {
  readonly lines: readonly PdfLine[];
  readonly images: readonly PdfImageRegion[];
  readonly imageAreaRatio: number;
  readonly vectorCount: number;
  readonly invisibleChars: number;
}): PageClassification {
  let nonWhitespaceChars = 0;
  for (const line of input.lines) {
    nonWhitespaceChars += line.text.replace(/\s+/g, "").length;
  }
  const quality = analyzeTextQuality(input.lines, nonWhitespaceChars);
  const lineBoxes = input.lines.map((l) => l.bbox);
  const uncoveredImages = input.images.filter((img) => isSignificantUncoveredImage(img, lineBoxes));

  const kind = pickPageKind({
    nonWhitespaceChars,
    imageAreaRatio: input.imageAreaRatio,
    vectorCount: input.vectorCount,
    invisibleChars: input.invisibleChars,
    uncoveredCount: uncoveredImages.length,
  });
  const needsOcr =
    kind === "scanned" ||
    kind === "ocr_layer" ||
    kind === "vector_text" ||
    uncoveredImages.length > 0 ||
    quality.unmappedHigh;

  return { kind, nonWhitespaceChars, quality, uncoveredImages, needsOcr };
}

function isOcrLayerPage(imageAreaRatio: number, nonWhitespaceChars: number, invisibleChars: number): boolean {
  if (nonWhitespaceChars <= 0 || imageAreaRatio < CLASSIFIER_THRESHOLDS.scannedImageAreaRatio) return false;
  return invisibleChars / nonWhitespaceChars >= CLASSIFIER_THRESHOLDS.ocrLayerInvisibleRatio;
}

function pickPageKind(input: {
  readonly nonWhitespaceChars: number;
  readonly imageAreaRatio: number;
  readonly vectorCount: number;
  readonly invisibleChars: number;
  readonly uncoveredCount: number;
}): PdfPageKind {
  const { nonWhitespaceChars, imageAreaRatio, vectorCount, invisibleChars, uncoveredCount } = input;
  if (isOcrLayerPage(imageAreaRatio, nonWhitespaceChars, invisibleChars)) return "ocr_layer";
  if (nonWhitespaceChars >= CLASSIFIER_THRESHOLDS.minNativeChars) return uncoveredCount > 0 ? "native_with_images" : "native";
  if (imageAreaRatio >= CLASSIFIER_THRESHOLDS.scannedImageAreaRatio) return "scanned";
  return vectorCount >= CLASSIFIER_THRESHOLDS.minVectorTextOps ? "vector_text" : "empty";
}
