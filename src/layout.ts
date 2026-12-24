/**
 * Converts pdfjs-dist text runs into display-space lines, detects columns and conservative tables.
 *
 * @packageDocumentation
 */

import type { TextItem } from "pdfjs-dist/types/src/display/api.js";
import {
  applyMatrix,
  bboxesOverlap,
  isAmountToken,
  rectToDisplayBBox,
  round2,
  unionBBoxes,
} from "./geometry.js";
import type { Matrix6 } from "./geometry.js";
import type { BBox } from "./reviewTypes.js";
import type { PdfLine, PdfTable, PdfTableCell, PdfTableRow } from "./types.js";

/**
 * Direction the baseline advances on the displayed page.
 * `ltr` is ordinary horizontal text. `rtl`, `down` and `up` occur when the page `/Rotate`
 * entry (or a rotated text matrix) turns horizontal text by 180, 90 or 270 degrees.
 */
export type TextFlow = "ltr" | "rtl" | "down" | "up";

/** Internal text run projected into display coordinates. */
export interface DisplayRun {
  /** Baseline start point in display coordinates. */
  readonly originX: number;
  readonly originY: number;
  /** Direction the baseline advances on the displayed page. */
  readonly flow: TextFlow;
  /** Non-empty text string. */
  readonly text: string;
  /** Display-space bounding box. */
  readonly bbox: BBox;
  /** Approximate font height in display points. */
  readonly fontSize: number;
  /** True when the run has top-to-bottom vertical writing direction. */
  readonly vertical: boolean;
  /** True when overlapping an invisible rendering-mode (3 or 7) text region. */
  readonly invisible: boolean;
}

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

function projectRun(
  item: TextItem,
  vpTransform: Matrix6,
  pageWidth: number,
  pageHeight: number,
  invisibleRegions: readonly BBox[],
): DisplayRun | null {
  if (item.str.trim().length === 0) return null;
  const tr = item.transform as readonly number[];
  const tx = tr[4] ?? 0;
  const ty = tr[5] ?? 0;
  const scaleY = Math.hypot(tr[2] ?? 0, tr[3] ?? 0);
  const scaleX = Math.hypot(tr[0] ?? 0, tr[1] ?? 0);
  const height = item.height > 0 ? item.height : Math.max(scaleY, 1);
  const width = item.width > 0 ? item.width : Math.max(scaleX * item.str.length * 0.5, 1);
  const bbox = rectToDisplayBBox(vpTransform, tx, ty, tx + width, ty + height, pageWidth, pageHeight);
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

interface RawLine {
  runs: DisplayRun[];
  baselineY: number;
  vertical: boolean;
}

/**
 * Position of a run along its reading axis (the axis lines are stacked on) and along its baseline.
 * For `ltr` the reading axis is display y and the baseline axis is display x, which is the
 * original behaviour. Turned text swaps or reverses those axes so lines stay separate and ordered.
 */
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

function groupIntoRawLines(runs: readonly DisplayRun[], yTolerance: number): RawLine[] {
  const flows = new Set(runs.map((r) => r.flow));
  if (flows.size > 1 || !flows.has("ltr")) {
    // Turned text (or a mix): group each flow on its own axes, in flow order ltr, rtl, down, up.
    const order: readonly TextFlow[] = ["ltr", "rtl", "down", "up"];
    const out: RawLine[] = [];
    for (const flow of order) {
      const subset = runs.filter((r) => r.flow === flow);
      if (subset.length > 0) out.push(...groupOneFlow(subset, flow === "ltr" ? yTolerance : turnedTolerance(subset)));
    }
    return out;
  }
  return groupOneFlow(runs, yTolerance);
}

/** Line tolerance for turned text: a fraction of the font size, since bbox height is the text length there. */
function turnedTolerance(runs: readonly DisplayRun[]): number {
  const sizes = runs.map((r) => r.fontSize).sort((a, b) => a - b);
  return Math.max(2, (sizes[Math.floor(sizes.length / 2)] ?? 12) * 0.4);
}

function groupOneFlow(runs: readonly DisplayRun[], yTolerance: number): RawLine[] {
  const pos = new Map<DisplayRun, { stack: number; along: number }>();
  for (const run of runs) pos.set(run, axisPositions(run));
  const at = (run: DisplayRun): { stack: number; along: number } => pos.get(run) ?? { stack: 0, along: 0 };
  const sorted = [...runs].sort((a, b) => at(a).stack - at(b).stack || at(a).along - at(b).along);
  const lines: RawLine[] = [];
  for (const run of sorted) {
    const centerY = at(run).stack;
    let target: RawLine | undefined;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = lines[i];
      if (candidate === undefined) continue;
      if (Math.abs(candidate.baselineY - centerY) <= yTolerance && candidate.vertical === run.vertical) {
        target = candidate;
        break;
      }
      if (centerY - candidate.baselineY > yTolerance * 2) break;
    }
    if (target !== undefined) {
      target.runs.push(run);
    } else {
      lines.push({ runs: [run], baselineY: centerY, vertical: run.vertical });
    }
  }
  for (const line of lines) {
    line.runs.sort((a, b) => at(a).along - at(b).along);
  }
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
  return rightAmounts / rightRuns.length < 0.5;
}

function detectColumnSplitX(runs: readonly DisplayRun[], pageWidth: number): number | null {
  if (runs.length < 10 || pageWidth < 200) return null;
  const bins = 40;
  const binWidth = pageWidth / bins;
  const counts = new Array<number>(bins).fill(0);
  for (const run of runs) {
    const start = Math.max(0, Math.floor(run.bbox[0] / binWidth));
    const end = Math.min(bins - 1, Math.floor(run.bbox[2] / binWidth));
    for (let b = start; b <= end; b += 1) {
      counts[b] = (counts[b] ?? 0) + 1;
    }
  }
  // Search middle 35%-65% of page width for an empty gutter with substantial runs on both sides.
  const minBin = Math.floor(bins * 0.35);
  const maxBin = Math.ceil(bins * 0.65);
  for (let b = minBin; b <= maxBin; b += 1) {
    if ((counts[b] ?? 0) === 0) {
      const splitX = (b + 0.5) * binWidth;
      if (isTrueTwoColumnSplit(runs, splitX)) return splitX;
    }
  }
  return null;
}

function assembleLine(raw: RawLine, lineNumber: number, columnGapPts: number): PdfLine {
  const parts: string[] = [];
  let prev: DisplayRun | null = null;
  let invisibleCount = 0;
  for (const run of raw.runs) {
    if (run.invisible) invisibleCount += 1;
    if (prev !== null) {
      const gap = baselineGap(prev, run);
      const fs = Math.max(prev.fontSize, run.fontSize);
      if (gap >= columnGapPts) {
        parts.push("\t");
      } else if (gap > fs * 0.2 && !prev.text.endsWith(" ") && !run.text.startsWith(" ")) {
        parts.push(" ");
      }
    }
    parts.push(run.text);
    prev = run;
  }
  const text = parts.join("").trim();
  const bbox = unionBBoxes(raw.runs.map((r) => r.bbox));
  const line: PdfLine = {
    line: lineNumber,
    text,
    bbox,
    source: "native",
    tier: 1,
  };
  if (invisibleCount > 0) {
    line.invisible = true;
  }
  return line;
}

/**
 * Distance between the end of `prev` and the start of `run` along the baseline, in display points.
 * Horizontal left-to-right text uses the original bbox measure. Turned text measures between
 * baseline origins along its own direction, because its axis-aligned bbox does not follow the baseline.
 */
function baselineGap(prev: DisplayRun, run: DisplayRun): number {
  switch (run.flow) {
    case "rtl":
      return prev.originX - run.originX - runAdvance(prev);
    case "down":
      return run.originY - prev.originY - runAdvance(prev);
    case "up":
      return prev.originY - run.originY - runAdvance(prev);
    default:
      return run.bbox[0] - prev.bbox[2];
  }
}

/** Length of a run along its baseline. For turned text the axis-aligned bbox extent along that axis is exact. */
function runAdvance(run: DisplayRun): number {
  return run.flow === "down" || run.flow === "up" ? run.bbox[3] - run.bbox[1] : run.bbox[2] - run.bbox[0];
}

interface CandidateTableLine {
  readonly line: PdfLine;
  readonly cells: PdfTableCell[];
  readonly amountXs: number[];
}

function splitLineCells(raw: RawLine, line: PdfLine, columnGapPts: number): CandidateTableLine {
  const cells: PdfTableCell[] = [];
  let group: DisplayRun[] = [];
  for (const run of raw.runs) {
    const prev = group[group.length - 1];
    if (prev !== undefined && run.bbox[0] - prev.bbox[2] >= columnGapPts) {
      cells.push({
        text: group.map((g) => g.text).join(" ").trim(),
        bbox: unionBBoxes(group.map((g) => g.bbox)),
      });
      group = [run];
    } else {
      group.push(run);
    }
  }
  if (group.length > 0) {
    cells.push({
      text: group.map((g) => g.text).join(" ").trim(),
      bbox: unionBBoxes(group.map((g) => g.bbox)),
    });
  }
  const amountXs = cells.filter((c) => isAmountToken(c.text)).map((c) => c.bbox[2]);
  return { line, cells, amountXs };
}

function detectTables(candidates: readonly CandidateTableLine[]): {
  tables: PdfTable[];
  uncertain: boolean;
} {
  const tables: PdfTable[] = [];
  let uncertain = false;
  let run: CandidateTableLine[] = [];

  const flush = (): void => {
    if (run.length >= 3) {
      const colCounts = new Set(run.map((r) => r.cells.length));
      if (colCounts.size > 2) uncertain = true;
      const rows: PdfTableRow[] = run.map((r) => ({ cells: r.cells }));
      const bbox = unionBBoxes(run.map((r) => r.line.bbox));
      tables.push({ bbox, rows });
    }
    run = [];
  };

  for (const cand of candidates) {
    if (cand.amountXs.length >= 2) {
      run.push(cand);
    } else {
      flush();
    }
  }
  flush();
  return { tables, uncertain };
}

/** Convert pdfjs-dist `getTextContent().items` into structured display-space lines and tables. */
export function buildPageLayout(
  items: readonly unknown[],
  vpTransform: Matrix6,
  pageWidth: number,
  pageHeight: number,
  invisibleRegions: readonly BBox[],
): PageLayoutResult {
  const runs: DisplayRun[] = [];
  for (const item of items) {
    if (!isTextItem(item)) continue;
    const projected = projectRun(item, vpTransform, pageWidth, pageHeight, invisibleRegions);
    if (projected !== null) runs.push(projected);
  }
  if (runs.length === 0) {
    return {
      lines: [],
      hasVerticalText: false,
      isMultiColumn: false,
      tables: [],
      tableStructureUncertain: false,
      invisibleChars: 0,
    };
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
  const isMultiColumn = splitX !== null;

  const orderedRaw: RawLine[] =
    splitX !== null
      ? [
          ...groupIntoRawLines(runs.filter((r) => r.bbox[2] <= splitX), yTol),
          ...groupIntoRawLines(runs.filter((r) => r.bbox[0] >= splitX), yTol),
        ]
      : groupIntoRawLines(runs, yTol);

  const lines: PdfLine[] = [];
  const tableCandidates: CandidateTableLine[] = [];
  for (const raw of orderedRaw) {
    const assembled = assembleLine(raw, lines.length + 1, columnGapPts);
    if (assembled.text.length === 0) continue;
    lines.push(assembled);
    tableCandidates.push(splitLineCells(raw, assembled, columnGapPts));
  }

  const { tables, uncertain } = detectTables(tableCandidates);
  return {
    lines,
    hasVerticalText,
    isMultiColumn,
    tables,
    tableStructureUncertain: uncertain,
    invisibleChars,
  };
}
