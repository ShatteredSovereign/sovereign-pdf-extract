/**
 * Display-space coordinate transforms, bounding-box math, amount-token matching and page-range parsing.
 *
 * @packageDocumentation
 */

import type { BBox } from "./reviewTypes.js";

/** Six-element 2D affine transformation matrix [a, b, c, d, e, f]. */
export type Matrix6 = readonly [number, number, number, number, number, number];

/** Round a coordinate to 2 decimal places (PDF points, spec 7.2). */
export function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

/** Multiply two 2D affine matrices (m1 * m2). */
export function multiplyMatrix(m1: Matrix6, m2: Matrix6): Matrix6 {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

/** Apply an affine matrix to a 2D point. */
export function applyMatrix(m: Matrix6, x: number, y: number): readonly [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** Transform a rectangle in PDF user space through a viewport matrix into a clamped display-space BBox. */
export function rectToDisplayBBox(
  vpTransform: Matrix6,
  rect: readonly [number, number, number, number],
  pageSize: { readonly width: number; readonly height: number },
): BBox {
  const [x0, y0, x1, y1] = rect;
  const { width: pageWidth, height: pageHeight } = pageSize;
  const corners = [
    applyMatrix(vpTransform, x0, y0),
    applyMatrix(vpTransform, x1, y0),
    applyMatrix(vpTransform, x0, y1),
    applyMatrix(vpTransform, x1, y1),
  ];
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  return clampBBox([minX, minY, maxX, maxY], pageWidth, pageHeight);
}

/** Clamp a bounding box to lie inside [0, pageWidth] x [0, pageHeight], rounded to 0.01. */
export function clampBBox(box: BBox, pageWidth: number, pageHeight: number): BBox {
  const x0 = round2(Math.max(0, Math.min(pageWidth, Math.min(box[0], box[2]))));
  const y0 = round2(Math.max(0, Math.min(pageHeight, Math.min(box[1], box[3]))));
  const x1 = round2(Math.max(x0, Math.min(pageWidth, Math.max(box[0], box[2]))));
  const y1 = round2(Math.max(y0, Math.min(pageHeight, Math.max(box[1], box[3]))));
  return [x0, y0, x1, y1];
}

/** Compute area of a bounding box in square points. */
export function bboxArea(box: BBox): number {
  return Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
}

/** Compute intersection area of two bounding boxes. */
export function bboxIntersectionArea(a: BBox, b: BBox): number {
  const ix0 = Math.max(a[0], b[0]);
  const iy0 = Math.max(a[1], b[1]);
  const ix1 = Math.min(a[2], b[2]);
  const iy1 = Math.min(a[3], b[3]);
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  return (ix1 - ix0) * (iy1 - iy0);
}

/** Return true when `a` and `b` overlap by at least `minRatio` of the smaller box's area. */
const DEFAULT_MIN_OVERLAP_RATIO = 0.2;
const MAX_PAGE_NUMBER = 1_000_000;

/** Return true when `a` and `b` overlap by at least `minRatio` of the smaller box's area. */
export function bboxesOverlap(a: BBox, b: BBox, minRatio = DEFAULT_MIN_OVERLAP_RATIO): boolean {
  const minArea = Math.min(bboxArea(a), bboxArea(b));
  if (minArea <= 0) return false;
  return bboxIntersectionArea(a, b) / minArea >= minRatio;
}

/** Compute the enclosing bounding box of a non-empty list of boxes. */
export function unionBBoxes(boxes: readonly BBox[]): BBox {
  if (boxes.length === 0) return [0, 0, 0, 0];
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const b of boxes) {
    x0 = Math.min(x0, b[0]);
    y0 = Math.min(y0, b[1]);
    x1 = Math.max(x1, b[2]);
    y1 = Math.max(y1, b[3]);
  }
  return [round2(x0), round2(y0), round2(x1), round2(y1)];
}

const AMOUNT_TOKEN_RE =
  /^(?:\()?[-+]?(?:[$€£¥]\s*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})[-+]?(?:\))?(?:\s?(?:CR|DR))?$|^(?:\()?[-+]?[$€£¥]\s?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,4})?[-+]?(?:\))?(?:\s?(?:CR|DR))?$/i;

/** Return true if a trimmed token looks like a financial amount or decimal figure. */
export function isAmountToken(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed.length === 0) return false;
  return AMOUNT_TOKEN_RE.test(trimmed);
}

function isPunctuation(code: number): boolean {
  return code === 0x2c || code === 0x3b || code === 0x3a;
}

/**
 * `part` without leading and trailing `,`, `;` and `:`. A scan from each end, so the time is linear
 * in the length even for a long run of punctuation (a `/^[,;:]+|[,;:]+$/g` replace is not).
 */
function trimPunctuation(part: string): string {
  let start = 0;
  let end = part.length;
  while (start < end && isPunctuation(part.charCodeAt(start))) start += 1;
  while (end > start && isPunctuation(part.charCodeAt(end - 1))) end -= 1;
  return part.slice(start, end);
}

/** Extract all amount tokens from a line of text. */
export function extractAmountTokens(text: string): string[] {
  const parts = text.split(/[\s\t]+/);
  const out: string[] = [];
  for (const part of parts) {
    const cleaned = trimPunctuation(part);
    if (isAmountToken(cleaned)) {
      out.push(cleaned);
    }
  }
  return out;
}

/**
 * Parse a 1-based page specification like `"1-5,9"` into sorted unique page numbers.
 * Throws an Error with a clear message on invalid syntax.
 */
function addPageRange(start: number, end: number, seg: string, pages: Set<number>): void {
  if (start < 1 || end < start || end > MAX_PAGE_NUMBER) throw new Error(`Invalid page range: "${seg}".`);
  for (let p = start; p <= end; p += 1) pages.add(p);
}

function addPageSegment(seg: string, pages: Set<number>): void {
  const rangeMatch = /^(\d+)-(\d+)$/.exec(seg);
  if (rangeMatch !== null) {
    addPageRange(Number(rangeMatch[1]), Number(rangeMatch[2]), seg, pages);
    return;
  }
  if (!/^\d+$/.test(seg)) throw new Error(`Invalid page number: "${seg}".`);
  const pageNum = Number(seg);
  if (pageNum < 1 || pageNum > MAX_PAGE_NUMBER) throw new Error(`Invalid page number: "${seg}".`);
  pages.add(pageNum);
}

/** Parse a 1-based page specification string (e.g. "1-3,5") into sorted unique page numbers. */
export function parsePageSpec(spec: string): number[] {
  const segments = spec.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (segments.length === 0) throw new Error("Empty page specification.");
  const pages = new Set<number>();
  for (const seg of segments) addPageSegment(seg, pages);
  return [...pages].sort((a, b) => a - b);
}
