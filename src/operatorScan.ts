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
const MAX_GRAPHICS_STACK_DEPTH = 1024;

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

function copyMatrix6(m: Matrix6): Matrix6 {
  return [m[0], m[1], m[2], m[3], m[4], m[5]];
}

function cloneState(s: GraphicsState): GraphicsState {
  return {
    ctm: copyMatrix6(s.ctm),
    textRenderingMode: s.textRenderingMode,
    textMatrix: copyMatrix6(s.textMatrix),
    fontSize: s.fontSize,
  };
}

function isNumericTypedArray(raw: ArrayBufferView): raw is Float64Array | Float32Array | Int32Array | Uint32Array | Int16Array | Uint16Array | Int8Array | Uint8Array {
  return ArrayBuffer.isView(raw) && !(raw instanceof DataView) && "length" in raw;
}

function viewSixNumbers(raw: ArrayBufferView): readonly number[] | null {
  if (!isNumericTypedArray(raw) || raw.length < 6) return null;
  return Array.from(raw.subarray(0, 6));
}

function arraySixNumbers(raw: readonly unknown[]): readonly number[] | null {
  if (raw.length === 1) return extractSixNumbers(raw[0]);
  if (raw.length < 6) return null;
  return raw.slice(0, 6).map(Number);
}

function extractSixNumbers(raw: unknown): readonly number[] | null {
  if (ArrayBuffer.isView(raw)) return viewSixNumbers(raw);
  if (Array.isArray(raw)) return arraySixNumbers(raw);
  return null;
}

function asMatrix6(arg: unknown): Matrix6 | null {
  const nums = extractSixNumbers(arg);
  if (nums === null || nums.length < 6 || !nums.every(Number.isFinite)) return null;
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = nums;
  return [a, b, c, d, e, f];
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
  return rectToDisplayBBox(combined, [0, 0, 1, 1], { width: pageWidth, height: pageHeight });
}

function computeInvisibleRegion(
  state: GraphicsState,
  vpTransform: Matrix6,
  pageWidth: number,
  pageHeight: number,
): BBox {
  const combined = multiplyMatrix(vpTransform, multiplyMatrix(state.ctm, state.textMatrix));
  const h = Math.max(4, Math.abs(state.fontSize));
  const DESCENDER_RATIO = 0.2;
  const ESTIMATED_RUN_WIDTH_EM = 20;
  const ASCENDER_RATIO = 1.2;
  return rectToDisplayBBox(combined, [0, -h * DESCENDER_RATIO, h * ESTIMATED_RUN_WIDTH_EM, h * ASCENDER_RATIO], { width: pageWidth, height: pageHeight });
}

function computeUnionAreaRatio(images: readonly PdfImageRegion[], pageArea: number): number {
  if (images.length === 0 || pageArea <= 0) return 0;
  // Conservative grid-free estimate: sum individual ratios capped at 1, or max if overlapping.
  let sum = 0;
  for (const img of images) {
    sum += img.areaRatio;
  }
  const AREA_RATIO_SCALE = 10_000;
  return Math.min(1, Math.round(sum * AREA_RATIO_SCALE) / AREA_RATIO_SCALE);
}

function applyMoveText(args: readonly unknown[], state: GraphicsState): void {
  const tx = Number(args[0] ?? 0);
  const ty = Number(args[1] ?? 0);
  if (Number.isFinite(tx) && Number.isFinite(ty)) {
    state.textMatrix = multiplyMatrix(state.textMatrix, [1, 0, 0, 1, tx, ty]);
  }
}

function stepMoveOrFont(op: number, args: readonly unknown[], state: GraphicsState): void {
  if (op === OPS.moveText) { applyMoveText(args, state); return; }
  if (op !== OPS.setFont) return;
  const sz = Number(args[1] ?? 12);
  if (Number.isFinite(sz) && sz !== 0) state.fontSize = Math.abs(sz);
}

function stepTextOp(op: number, args: unknown, state: GraphicsState): void {
  if (op === OPS.beginText) { state.textMatrix = IDENTITY; return; }
  if (op === OPS.setTextMatrix) {
    const m = asMatrix6(args);
    if (m !== null) state.textMatrix = m;
    return;
  }
  if (!Array.isArray(args)) return;
  if (op === OPS.setTextRenderingMode) { state.textRenderingMode = Number(args[0] ?? 0); return; }
  stepMoveOrFont(op, args, state);
}

function pushGraphicsState(stack: GraphicsState[], state: GraphicsState): void {
  if (stack.length < MAX_GRAPHICS_STACK_DEPTH) stack.push(cloneState(state));
}

function stepStateOp(op: number, args: unknown, state: GraphicsState, stack: GraphicsState[]): void {
  if (op === OPS.save) { pushGraphicsState(stack, state); return; }
  if (op === OPS.restore) {
    const prev = stack.pop();
    if (prev !== undefined) Object.assign(state, prev);
    return;
  }
  if (op === OPS.transform) {
    const m = asMatrix6(args);
    if (m !== null) state.ctm = multiplyMatrix(state.ctm, m);
    return;
  }
  stepTextOp(op, args, state);
}

/** Scan a page's operator list for images, vector drawing counts and invisible text. */
function isInvisibleTextShowOp(op: number, mode: number): boolean {
  return TEXT_SHOW_OPS.has(op) && (mode === 3 || mode === 7);
}

function recordImageOp(
  op: number,
  args: unknown,
  ctx: {
    readonly state: GraphicsState;
    readonly vpTransform: Matrix6;
    readonly pageWidth: number;
    readonly pageHeight: number;
    readonly pageArea: number;
    readonly images: PdfImageRegion[];
  },
): number {
  const bbox = computeImageBBox(ctx.state.ctm, ctx.vpTransform, ctx.pageWidth, ctx.pageHeight);
  const areaRatio = Math.min(1, Math.round((bboxArea(bbox) / ctx.pageArea) * 10000) / 10000);
  if (areaRatio > 0) ctx.images.push({ bbox, areaRatio });
  return estimateInlineImageBytes(op, args);
}

/** Scan a PDF page operator list for images, vectors, and invisible text regions. */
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
      mediaBytes += recordImageOp(op, args, { state, vpTransform, pageWidth, pageHeight, pageArea, images });
    } else if (VECTOR_OPS.has(op)) {
      vectorCount += 1;
    } else if (isInvisibleTextShowOp(op, state.textRenderingMode)) {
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
