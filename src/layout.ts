/**
 * Converts pdfjs-dist text runs into display-space lines, detects columns and conservative tables.
 *
 * @packageDocumentation
 */

import type { TextItem } from "pdfjs-dist/types/src/display/api.js";
import { applyMatrix, bboxesOverlap, isAmountToken, rectToDisplayBBox, round2 } from "./geometry.js";
import type { Matrix6 } from "./geometry.js";
import {
  assembleLine,
  detectTables,
  splitLineCells,
  type CandidateTableLine,
  type DisplayRun,
  type RawLine,
  type TextFlow,
} from "./layoutTables.js";
import type { BBox } from "./reviewTypes.js";
import type { PdfLine, PdfTable } from "./types.js";

export type { DisplayRun, Matrix6, TextFlow };

/** Result of building page lines, column order and conservative tables. */
export interface PageLayoutResult {
  /** Extracted lines in reading order with 1-based line numbers. */
  readonly lines: PdfLine[];
  /** True when any vertical (ttb) text runs were found. */
  readonly hasVerticalText: boolean;
  /** True when a multi-column split was applied. */
  readonly isMultiColumn: boolean;
  /** Conservative table regions detected on the page. */
  readonly tables: PdfTable[];
  /** True when tabular numeric alignment had unstable column boundaries. */
  readonly tableStructureUncertain: boolean;
  /** Count of non-whitespace characters marked invisible. */
  readonly invisibleChars: number;
}

function isTextItem(item: unknown): item is TextItem {
  return typeof item === "object" && item !== null && "str" in item && "transform" in item;
}

function computeItemMetrics(item: TextItem): { tx: number; ty: number; width: number; height: number; scaleY: number } {
  const [a = 0, b = 0, c = 0, d = 0, tx = 0, ty = 0] = item.transform as readonly number[];
  const scaleY = Math.hypot(c, d);
  const scaleX = Math.hypot(a, b);
  const height = item.height > 0 ? item.height : Math.max(scaleY, 1);
  const width = item.width > 0 ? item.width : Math.max(scaleX * item.str.length * 0.5, 1);
  return { tx, ty, width, height, scaleY };
}

function projectRun(
  item: TextItem,
  vpTransform: Matrix6,
  pageSize: { readonly width: number; readonly height: number },
  invisibleRegions: readonly BBox[],
): DisplayRun | null {
  const { width: pageWidth, height: pageHeight } = pageSize;
  if (item.str.trim().length === 0) return null;
  const { tx, ty, width, height, scaleY } = computeItemMetrics(item);
  const bbox = rectToDisplayBBox(vpTransform, [tx, ty, tx + width, ty + height], { width: pageWidth, height: pageHeight });
  const fontSize = Math.max(4, round2(Math.max(height, scaleY)));
  const vertical = item.dir === "ttb";
  const [originX, originY] = applyMatrix(vpTransform, tx, ty);
  const flow = baselineFlow(item, vpTransform, vertical);
  const invisible = invisibleRegions.some((reg) => bboxesOverlap(bbox, reg, 0.1));
  return { text: item.str, bbox, originX, originY, flow, fontSize, vertical, invisible };
}

/**
 * Classify the baseline direction of a text item after the viewport transform.
 * Vertical writing (`ttb`) keeps the existing horizontal-line grouping and reports `ltr`.
 */
function baselineFlow(item: TextItem, vp: Matrix6, vertical: boolean): TextFlow {
  if (vertical) return "ltr";
  const tr = item.transform as readonly number[];
  const a = tr[0] ?? 0;
  const b = tr[1] ?? 0;
  const dx = vp[0] * a + vp[2] * b;
  const dy = vp[1] * a + vp[3] * b;
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? "rtl" : "ltr";
  return dy > 0 ? "down" : "up";
}

function medianHeight(runs: readonly DisplayRun[]): number {
  if (runs.length === 0) return 12;
  const heights = runs.map((r) => Math.max(4, r.bbox[3] - r.bbox[1])).sort((a, b) => a - b);
  return heights[Math.floor(heights.length / 2)] ?? 12;
}

function axisPositions(run: DisplayRun): { stack: number; along: number } {
  switch (run.flow) {
    case "rtl":
      return { stack: -run.originY, along: -run.originX };
    case "down":
      return { stack: -run.originX, along: run.originY };
    case "up":
      return { stack: run.originX, along: -run.originY };
    default:
      return { stack: (run.bbox[1] + run.bbox[3]) / 2, along: run.bbox[0] };
  }
}

const FLOW_ORDER: readonly TextFlow[] = ["ltr", "rtl", "down", "up"];

function groupIntoRawLines(runs: readonly DisplayRun[], yTolerance: number): RawLine[] {
  const flows = new Set(runs.map((r) => r.flow));
  if (flows.size <= 1 && flows.has("ltr")) return groupOneFlow(runs, yTolerance);
  const out: RawLine[] = [];
  for (const flow of FLOW_ORDER) {
    const subset = runs.filter((r) => r.flow === flow);
    if (subset.length > 0) out.push(...groupOneFlow(subset, flow === "ltr" ? yTolerance : turnedTolerance(subset)));
  }
  return out;
}

/** Line tolerance for turned text: a fraction of the font size, since bbox height is the text length there. */
function turnedTolerance(runs: readonly DisplayRun[]): number {
  const sizes = runs.map((r) => r.fontSize).sort((a, b) => a - b);
  const LINE_Y_TOLERANCE_RATIO = 0.4;
  const DEFAULT_FONT_PTS = 12;
  return Math.max(2, (sizes[Math.floor(sizes.length / 2)] ?? DEFAULT_FONT_PTS) * LINE_Y_TOLERANCE_RATIO);
}

function findMatchingLine(lines: readonly RawLine[], centerY: number, vertical: boolean, yTolerance: number): RawLine | undefined {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = lines[i];
    if (candidate === undefined) continue;
    if (Math.abs(candidate.baselineY - centerY) <= yTolerance && candidate.vertical === vertical) return candidate;
    if (centerY - candidate.baselineY > yTolerance * 2) break;
  }
  return undefined;
}

function groupOneFlow(runs: readonly DisplayRun[], yTolerance: number): RawLine[] {
  const pos = new Map<DisplayRun, { stack: number; along: number }>();
  for (const run of runs) pos.set(run, axisPositions(run));
  const at = (run: DisplayRun): { stack: number; along: number } => pos.get(run) ?? { stack: 0, along: 0 };
  const sorted = [...runs].sort((a, b) => at(a).stack - at(b).stack || at(a).along - at(b).along);
  const lines: RawLine[] = [];
  for (const run of sorted) {
    const centerY = at(run).stack;
    const target = findMatchingLine(lines, centerY, run.vertical, yTolerance);
    if (target !== undefined) target.runs.push(run);
    else lines.push({ runs: [run], baselineY: centerY, vertical: run.vertical });
  }
  for (const line of lines) line.runs.sort((a, b) => at(a).along - at(b).along);
  lines.sort((a, b) => a.baselineY - b.baselineY);
  return lines;
}

/**
 * Find a clear vertical gutter (whitespace band) splitting the page into two columns.
 * Returns the split x-coordinate in display points, or null if single-column.
 */
function isTrueTwoColumnSplit(runs: readonly DisplayRun[], splitX: number): boolean {
  const leftRuns = runs.filter((r) => r.bbox[2] <= splitX);
  const rightRuns = runs.filter((r) => r.bbox[0] >= splitX);
  if (leftRuns.length < 5 || rightRuns.length < 5 || leftRuns.length + rightRuns.length !== runs.length) {
    return false;
  }
  const rightAmounts = rightRuns.filter((r) => isAmountToken(r.text)).length;
  const RIGHT_AMOUNT_RATIO_THRESHOLD = 0.5;
  return rightAmounts / rightRuns.length < RIGHT_AMOUNT_RATIO_THRESHOLD;
}

function countColumnBins(runs: readonly DisplayRun[], bins: number, binWidth: number): number[] {
  const counts = new Array<number>(bins).fill(0);
  for (const run of runs) {
    const start = Math.max(0, Math.floor(run.bbox[0] / binWidth));
    const end = Math.min(bins - 1, Math.floor(run.bbox[2] / binWidth));
    for (let b = start; b <= end; b += 1) counts[b] = (counts[b] ?? 0) + 1;
  }
  return counts;
}

function detectColumnSplitX(runs: readonly DisplayRun[], pageWidth: number): number | null {
  const MIN_TWO_COLUMN_WIDTH_PTS = 200;
  if (runs.length < 10 || pageWidth < MIN_TWO_COLUMN_WIDTH_PTS) return null;
  const bins = 40;
  const binWidth = pageWidth / bins;
  const counts = countColumnBins(runs, bins, binWidth);
  const minBin = Math.floor(bins * 0.35);
  const maxBin = Math.ceil(bins * 0.65);
  for (let b = minBin; b <= maxBin; b += 1) {
    if ((counts[b] ?? 0) !== 0) continue;
    const splitX = (b + 0.5) * binWidth;
    if (isTrueTwoColumnSplit(runs, splitX)) return splitX;
  }
  return null;
}

function projectPageRuns(
  items: readonly unknown[],
  vpTransform: Matrix6,
  pageSize: { readonly width: number; readonly height: number },
  invisibleRegions: readonly BBox[],
): DisplayRun[] {
  const runs: DisplayRun[] = [];
  for (const item of items) {
    if (!isTextItem(item)) continue;
    const projected = projectRun(item, vpTransform, pageSize, invisibleRegions);
    if (projected !== null) runs.push(projected);
  }
  return runs;
}

function assembleOrderedLines(
  orderedRaw: readonly RawLine[],
  columnGapPts: number,
): { lines: PdfLine[]; tableCandidates: CandidateTableLine[] } {
  const lines: PdfLine[] = [];
  const tableCandidates: CandidateTableLine[] = [];
  for (const raw of orderedRaw) {
    const assembled = assembleLine(raw, lines.length + 1, columnGapPts);
    if (assembled.text.length === 0) continue;
    lines.push(assembled);
    tableCandidates.push(splitLineCells(raw, assembled, columnGapPts));
  }
  return { lines, tableCandidates };
}

/** Reconstruct display-space lines, columns, and conservative tables for a PDF page. */
export function buildPageLayout(
  items: readonly unknown[],
  vpTransform: Matrix6,
  pageSize: { readonly width: number; readonly height: number },
  invisibleRegions: readonly BBox[],
): PageLayoutResult {
  const { width: pageWidth } = pageSize;
  const runs = projectPageRuns(items, vpTransform, pageSize, invisibleRegions);
  if (runs.length === 0) {
    return { lines: [], hasVerticalText: false, isMultiColumn: false, tables: [], tableStructureUncertain: false, invisibleChars: 0 };
  }
  const hasVerticalText = runs.some((r) => r.vertical);
  let invisibleChars = 0;
  for (const r of runs) {
    if (r.invisible) invisibleChars += r.text.replace(/\s+/g, "").length;
  }
  const medH = medianHeight(runs);
  const yTol = Math.max(2, medH * 0.4);
  const columnGapPts = Math.max(12, medH * 1.5);
  const splitX = detectColumnSplitX(runs, pageWidth);
  const orderedRaw: RawLine[] =
    splitX !== null
      ? [...groupIntoRawLines(runs.filter((r) => r.bbox[2] <= splitX), yTol), ...groupIntoRawLines(runs.filter((r) => r.bbox[0] >= splitX), yTol)]
      : groupIntoRawLines(runs, yTol);
  const { lines, tableCandidates } = assembleOrderedLines(orderedRaw, columnGapPts);
  const { tables, uncertain } = detectTables(tableCandidates);
  return { lines, hasVerticalText, isMultiColumn: splitX !== null, tables, tableStructureUncertain: uncertain, invisibleChars };
}
