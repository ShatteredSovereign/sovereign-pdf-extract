/**
 * Line assembly and conservative table detection for PDF layout reconstruction.
 *
 * @packageDocumentation
 */

import { isAmountToken, unionBBoxes } from "./geometry.js";
/** Dominant writing direction of a projected text run. */
export type TextFlow = "ltr" | "rtl" | "down" | "up";

/** A single text run projected into display coordinates. */
export interface DisplayRun {
  readonly originX: number;
  readonly originY: number;
  readonly flow: TextFlow;
  readonly text: string;
  readonly bbox: BBox;
  readonly fontSize: number;
  readonly vertical: boolean;
  readonly invisible: boolean;
}

/** Runs grouped onto a single baseline before line assembly. */
export interface RawLine {
  readonly runs: DisplayRun[];
  readonly baselineY: number;
  readonly vertical: boolean;
}
import type { BBox } from "./reviewTypes.js";
import type { PdfLine, PdfTable, PdfTableCell, PdfTableRow } from "./types.js";

/** Assemble a raw run group into a display-ordered {@link PdfLine}. */
function separatorBetweenRuns(prev: DisplayRun, run: DisplayRun, columnGapPts: number): string {
  const gap = baselineGap(prev, run);
  if (gap >= columnGapPts) return "\t";
  const fs = Math.max(prev.fontSize, run.fontSize);
  const WORD_GAP_FONT_RATIO = 0.2;
  if (gap > fs * WORD_GAP_FONT_RATIO && !prev.text.endsWith(" ") && !run.text.startsWith(" ")) return " ";
  return "";
}

/** Assemble a raw run group into a display-ordered {@link PdfLine}. */
export function assembleLine(raw: RawLine, lineNumber: number, columnGapPts: number): PdfLine {
  const parts: string[] = [];
  for (const [i, run] of raw.runs.entries()) {
    const prev = i > 0 ? raw.runs[i - 1] : undefined;
    const sep = prev !== undefined ? separatorBetweenRuns(prev, run, columnGapPts) : "";
    if (sep !== "") parts.push(sep);
    parts.push(run.text);
  }
  const text = parts.join("").trim();
  const invisibleCount = raw.runs.filter((r) => r.invisible).length;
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

/** Candidate multi-cell line evaluated during conservative table detection. */
export interface CandidateTableLine {
  readonly line: PdfLine;
  readonly cells: PdfTableCell[];
  readonly amountXs: number[];
}

/** Split a raw line into candidate table cells separated by column gaps. */
export function splitLineCells(raw: RawLine, line: PdfLine, columnGapPts: number): CandidateTableLine {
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

/** Detect conservative multi-row table regions from candidate cell lines. */
export function detectTables(candidates: readonly CandidateTableLine[]): {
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
