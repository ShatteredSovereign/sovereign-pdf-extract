/**
 * PDF operator-list scanner for image inventory, vector-path counts and invisible-text detection.
 *
 * @packageDocumentation
 */

import { OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFPageProxy } from "pdfjs-dist/types/src/display/api.js";
import { bboxArea, multiplyMatrix, rectToDisplayBBox } from "./geometry.js";
import type { Matrix6 } from "./geometry.js";
import type { BBox } from "./reviewTypes.js";
import type { PdfImageRegion } from "./types.js";

/** Findings from scanning a page's PDF operator list. */
export interface OperatorScanResult {
  /** Image regions painted on the page in display coordinates. */
  readonly images: PdfImageRegion[];
  /** Approximate union ratio of image area to page area (clamped to 1). */
  readonly imageAreaRatio: number;
  /** Count of vector path drawing operators on the page. */
  readonly vectorCount: number;
  /** True when rendering mode 3 or 7 was active during at least one text-show op. */
  readonly hasInvisibleText: boolean;
  /** Display-space boxes of text-show ops drawn in invisible rendering mode (3 or 7). */
  readonly invisibleTextRegions: BBox[];
  /** Estimated decoded media bytes for inline/mask images when known. */
  readonly mediaBytes: number;
}

const IDENTITY: Matrix6 = [1, 0, 0, 1, 0, 0];

const IMAGE_OPS = new Set<number>([
  OPS.paintImageXObject,
  OPS.paintInlineImageXObject,
  OPS.paintImageMaskXObject,
  OPS.paintImageXObjectRepeat,
  OPS.paintInlineImageXObjectGroup,
  OPS.paintImageMaskXObjectRepeat,
  OPS.paintImageMaskXObjectGroup,
]);

const VECTOR_OPS = new Set<number>([
  OPS.constructPath,
  OPS.stroke,
  OPS.closeStroke,
  OPS.fill,
  OPS.eoFill,
  OPS.fillStroke,
  OPS.eoFillStroke,
]);

const TEXT_SHOW_OPS = new Set<number>([
  OPS.showText,
  OPS.showSpacedText,
  OPS.nextLineShowText,
  OPS.nextLineSetSpacingShowText,
]);

interface GraphicsState {
  ctm: Matrix6;
  textRenderingMode: number;
  textMatrix: Matrix6;
  fontSize: number;
}

function cloneState(s: GraphicsState): GraphicsState {
  return {
    ctm: [...s.ctm] as unknown as Matrix6,
    textRenderingMode: s.textRenderingMode,
    textMatrix: [...s.textMatrix] as unknown as Matrix6,
    fontSize: s.fontSize,
  };
}

function extractSixNumbers(raw: unknown): readonly number[] | null {
  if (ArrayBuffer.isView(raw) && "length" in raw) {
    const arr = Array.from(raw as unknown as ArrayLike<number>);
    return arr.length >= 6 ? arr.slice(0, 6) : null;
  }
  if (Array.isArray(raw)) {
    if (raw.length === 1) return extractSixNumbers(raw[0]);
    if (raw.length >= 6) return raw.slice(0, 6).map(Number);
  }
  return null;
}

function asMatrix6(arg: unknown): Matrix6 | null {
  const nums = extractSixNumbers(arg);
  if (nums === null || nums.some((n) => !Number.isFinite(n))) return null;
  return [nums[0] ?? 1, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 1, nums[4] ?? 0, nums[5] ?? 0];
}

function estimateInlineImageBytes(op: number, args: unknown): number {
  if (op !== OPS.paintInlineImageXObject || !Array.isArray(args)) return 0;
  const first = args[0] as { data?: Uint8Array } | undefined;
  return first?.data instanceof Uint8Array ? first.data.byteLength : 0;
}

function computeImageBBox(
  ctm: Matrix6,
  vpTransform: Matrix6,
  pageWidth: number,
  pageHeight: number,
): BBox {
  const combined = multiplyMatrix(vpTransform, ctm);
  return rectToDisplayBBox(combined, 0, 0, 1, 1, pageWidth, pageHeight);
}

function computeInvisibleRegion(
  state: GraphicsState,
  vpTransform: Matrix6,
  pageWidth: number,
  pageHeight: number,
): BBox {
  const combined = multiplyMatrix(vpTransform, multiplyMatrix(state.ctm, state.textMatrix));
  const h = Math.max(4, Math.abs(state.fontSize));
  return rectToDisplayBBox(combined, 0, -h * 0.2, h * 20, h * 1.2, pageWidth, pageHeight);
}

function computeUnionAreaRatio(images: readonly PdfImageRegion[], pageArea: number): number {
  if (images.length === 0 || pageArea <= 0) return 0;
  // Conservative grid-free estimate: sum individual ratios capped at 1, or max if overlapping.
  let sum = 0;
  for (const img of images) {
    sum += img.areaRatio;
  }
  return Math.min(1, Math.round(sum * 10000) / 10000);
}

function stepMoveOrFont(op: number, args: readonly unknown[], state: GraphicsState): void {
  if (op === OPS.moveText) {
    const tx = Number(args[0] ?? 0);
    const ty = Number(args[1] ?? 0);
    if (Number.isFinite(tx) && Number.isFinite(ty)) {
      state.textMatrix = multiplyMatrix(state.textMatrix, [1, 0, 0, 1, tx, ty]);
    }
  } else if (op === OPS.setFont) {
    const sz = Number(args[1] ?? 12);
    if (Number.isFinite(sz) && sz !== 0) state.fontSize = Math.abs(sz);
  }
}

function stepTextOp(op: number, args: unknown, state: GraphicsState): void {
  if (op === OPS.beginText) {
    state.textMatrix = IDENTITY;
  } else if (op === OPS.setTextMatrix) {
    const m = asMatrix6(args);
    if (m !== null) state.textMatrix = m;
  } else if (Array.isArray(args)) {
    if (op === OPS.setTextRenderingMode) {
      state.textRenderingMode = Number(args[0] ?? 0);
    } else {
      stepMoveOrFont(op, args, state);
    }
  }
}

function stepStateOp(
  op: number,
  args: unknown,
  state: GraphicsState,
  stack: GraphicsState[],
): void {
  if (op === OPS.save) {
    stack.push(cloneState(state));
  } else if (op === OPS.restore) {
    const prev = stack.pop();
    if (prev !== undefined) Object.assign(state, prev);
  } else if (op === OPS.transform) {
    const m = asMatrix6(args);
    if (m !== null) state.ctm = multiplyMatrix(state.ctm, m);
  } else {
    stepTextOp(op, args, state);
  }
}

/** Scan a page's operator list for images, vector drawing counts and invisible text. */
export async function scanPageOperators(
  page: PDFPageProxy,
  vpTransform: Matrix6,
  pageWidth: number,
  pageHeight: number,
): Promise<OperatorScanResult> {
  const opList = await page.getOperatorList();
  const pageArea = Math.max(1, pageWidth * pageHeight);
  const stack: GraphicsState[] = [];
  const state: GraphicsState = {
    ctm: IDENTITY,
    textRenderingMode: 0,
    textMatrix: IDENTITY,
    fontSize: 12,
  };
  const images: PdfImageRegion[] = [];
  const invisibleTextRegions: BBox[] = [];
  let vectorCount = 0;
  let hasInvisibleText = false;
  let mediaBytes = 0;

  for (let i = 0; i < opList.fnArray.length; i += 1) {
    const op = opList.fnArray[i];
    if (op === undefined) continue;
    const args: unknown = opList.argsArray[i];
    stepStateOp(op, args, state, stack);

    if (IMAGE_OPS.has(op)) {
      const bbox = computeImageBBox(state.ctm, vpTransform, pageWidth, pageHeight);
      const areaRatio = Math.min(1, Math.round((bboxArea(bbox) / pageArea) * 10000) / 10000);
      if (areaRatio > 0) {
        images.push({ bbox, areaRatio });
      }
      mediaBytes += estimateInlineImageBytes(op, args);
    } else if (VECTOR_OPS.has(op)) {
      vectorCount += 1;
    } else if (TEXT_SHOW_OPS.has(op) && (state.textRenderingMode === 3 || state.textRenderingMode === 7)) {
      hasInvisibleText = true;
      invisibleTextRegions.push(computeInvisibleRegion(state, vpTransform, pageWidth, pageHeight));
    }
  }

  return {
    images,
    imageAreaRatio: computeUnionAreaRatio(images, pageArea),
    vectorCount,
    hasInvisibleText,
    invisibleTextRegions,
    mediaBytes,
  };
}
