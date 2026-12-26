/**
 * Bounded classic-PDF Contents inspection for pages that extract as empty.
 *
 * pdfjs-dist can open a page whose `/Contents` is a nested array, a reference
 * cycle, or an undecodable stream and still return zero text and zero operators.
 * That looks identical to a blank page, so this walker resolves `/Contents` with
 * hop, depth and object caps and reports unreadability instead of a clean empty
 * result. Object-stream PDFs that cannot be indexed here are left to pdfjs-dist.
 *
 * @packageDocumentation
 */

import { byteAt, findName, isWs, skipWs, startsWith, parseRef, type ObjSpan } from "./pdfBytes.js";
import { indexObjects, objectBodyEnd, pageObjectIds, streamPayloadRange } from "./pdfObjects.js";

const MAX_REF_HOPS = 16;
const MAX_DIRECT_DICT_BYTES = 1_000_000;

type ContentsStatus = "empty" | "present" | "unreadable";

interface ResolveCtx {
  readonly bytes: Uint8Array;
  readonly objects: Map<number, ObjSpan>;
  readonly seen: Set<number>;
}

function streamPayloadNonEmpty(bytes: Uint8Array, span: ObjSpan): boolean {
  const range = streamPayloadRange(bytes, span);
  if (range === undefined) return false;
  for (let k = range.start; k < range.end; k += 1) {
    if (!isWs(byteAt(bytes, k))) return true;
  }
  return false;
}

function resolveRef(ctx: ResolveCtx, id: number, hops: number): ContentsStatus {
  if (ctx.seen.has(id)) return "unreadable";
  const span = ctx.objects.get(id);
  if (span === undefined) return "unreadable";
  ctx.seen.add(id);
  return resolveContents(ctx, span.start, hops + 1);
}

function resolveDirectDict(bytes: Uint8Array, at: number): ContentsStatus {
  const span = { start: at, end: Math.min(bytes.length, at + MAX_DIRECT_DICT_BYTES) };
  return streamPayloadNonEmpty(bytes, span) ? "present" : "empty";
}

function resolveContents(ctx: ResolveCtx, at: number, hops: number): ContentsStatus {
  if (hops > MAX_REF_HOPS) return "unreadable";
  const i = skipWs(ctx.bytes, at);
  const ref = parseRef(ctx.bytes, i);
  if (ref !== undefined) return resolveRef(ctx, ref.id, hops);
  if (byteAt(ctx.bytes, i) === 0x5b) return resolveContentsArray(ctx, i + 1, hops);
  if (startsWith(ctx.bytes, i, "<<")) return resolveDirectDict(ctx.bytes, i);
  return "unreadable";
}

function skipContentsArrayItem(bytes: Uint8Array, i: number): number {
  const ref = parseRef(bytes, i);
  if (ref !== undefined) return ref.next;
  if (!startsWith(bytes, i, "<<")) return i;
  return Math.max(i + 2, objectBodyEnd(bytes, i));
}

function arrayItemDone(bytes: Uint8Array, i: number): ContentsStatus | undefined {
  if (byteAt(bytes, i) === 0x5d) return "empty";
  if (byteAt(bytes, i) === 0x5b) return "unreadable";
  return undefined;
}

function closedArrayStatus(sawPresent: boolean): ContentsStatus {
  return sawPresent ? "present" : "empty";
}

type ArrayWalk =
  | { readonly kind: "done"; readonly status: ContentsStatus }
  | { readonly kind: "item"; readonly present: boolean; readonly next: number };

function nextArrayWalk(ctx: ResolveCtx, i: number, hops: number, sawPresent: boolean): ArrayWalk {
  const at = skipWs(ctx.bytes, i);
  const done = arrayItemDone(ctx.bytes, at);
  if (done === "unreadable") return { kind: "done", status: "unreadable" };
  if (done === "empty") return { kind: "done", status: closedArrayStatus(sawPresent) };
  const step = resolveArrayItem(ctx, at, hops);
  if (step === undefined) return { kind: "done", status: "unreadable" };
  return { kind: "item", present: step.present, next: step.next };
}

function resolveContentsArray(ctx: ResolveCtx, start: number, hops: number): ContentsStatus {
  let i = start;
  let sawPresent = false;
  while (i < ctx.bytes.length) {
    const step = nextArrayWalk(ctx, i, hops, sawPresent);
    if (step.kind === "done") return step.status;
    if (step.present) sawPresent = true;
    i = step.next;
  }
  return "unreadable";
}

function resolveArrayItem(
  ctx: ResolveCtx,
  i: number,
  hops: number,
): { present: boolean; next: number } | undefined {
  const status = resolveContents(ctx, i, hops);
  if (status === "unreadable") return undefined;
  const next = skipContentsArrayItem(ctx.bytes, i);
  if (next <= i) return undefined;
  return { present: status === "present", next };
}

function pageContentsStatus(ctx: ResolveCtx, pageId: number): "absent" | ContentsStatus {
  const span = ctx.objects.get(pageId);
  if (span === undefined) return "unreadable";
  const at = findName(ctx.bytes, span, "Contents");
  if (at === -1) return "absent";
  return resolveContents(ctx, at, 0);
}

/**
 * True when page `pageNumber` extracted no marks and its `/Contents` cannot be read.
 *
 * Blank pages with no `/Contents` or an empty stream return false. Nested arrays,
 * reference cycles, missing targets and non-empty streams that produced no
 * operators return true. Unindexable files return false so object-stream PDFs
 * stay on the pdfjs-dist path.
 *
 * @param bytes - Raw PDF bytes.
 * @param pageNumber - 1-based page number.
 */
export function emptyPageHasUnreadableContents(bytes: Uint8Array, pageNumber: number): boolean {
  const objects = indexObjects(bytes);
  if (objects === undefined) return false;
  const pages = pageObjectIds(bytes, objects);
  if (pages === undefined) return false;
  const pageId = pages[pageNumber - 1];
  if (pageId === undefined) return false;
  const ctx: ResolveCtx = { bytes, objects, seen: new Set<number>() };
  const status = pageContentsStatus(ctx, pageId);
  return status === "unreadable" || status === "present";
}
