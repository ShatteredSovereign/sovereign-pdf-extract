/**
 * Bounded classic-PDF object index and page-tree walk.
 *
 * @packageDocumentation
 */

import {
  byteAt,
  findName,
  isDigit,
  parseRef,
  parseUint,
  skipWs,
  startsWith,
  type ObjSpan,
} from "./pdfBytes.js";

const MAX_OBJECTS = 50_000;
const MAX_TREE_DEPTH = 64;
const MAX_KIDS = 20_000;

function findEndstream(bytes: Uint8Array, from: number, limit: number): number {
  for (let i = from; i + 9 <= limit; i += 1) {
    if (startsWith(bytes, i, "endstream")) return i;
  }
  return -1;
}

function streamDataOffset(bytes: Uint8Array, streamAt: number): number {
  let dataAt = streamAt + 6;
  if (byteAt(bytes, dataAt) === 0x0d) dataAt += 1;
  if (byteAt(bytes, dataAt) === 0x0a) dataAt += 1;
  return dataAt;
}

function isStreamKeyword(bytes: Uint8Array, i: number, bodyStart: number): boolean {
  if (!startsWith(bytes, i, "stream")) return false;
  if (i === bodyStart) return true;
  const prev = byteAt(bytes, i - 1);
  return prev === 0x3e || prev === 0x0a || prev === 0x0d || prev === 0x20;
}

/** End offset of an object body, skipping stream payloads. */
export function objectBodyEnd(bytes: Uint8Array, bodyStart: number): number {
  const limit = bytes.length;
  for (let i = bodyStart; i + 6 <= limit; i += 1) {
    if (isStreamKeyword(bytes, i, bodyStart)) {
      const end = findEndstream(bytes, streamDataOffset(bytes, i), limit);
      return end === -1 ? limit : Math.min(limit, end + 9);
    }
    if (startsWith(bytes, i, "endobj")) return i;
  }
  return limit;
}

function objectHeaderAt(bytes: Uint8Array, i: number): { id: number; bodyStart: number } | undefined {
  if (!isDigit(byteAt(bytes, i))) return undefined;
  if (i > 0 && (isDigit(byteAt(bytes, i - 1)) || byteAt(bytes, i - 1) === 0x2e)) return undefined;
  const id = parseUint(bytes, i);
  if (id === undefined) return undefined;
  const gen = parseUint(bytes, skipWs(bytes, id.next));
  if (gen === undefined) return undefined;
  const objAt = skipWs(bytes, gen.next);
  if (!startsWith(bytes, objAt, "obj")) return undefined;
  return { id: id.value, bodyStart: skipWs(bytes, objAt + 3) };
}

/** Index classic `N G obj` bodies. Returns undefined when the object cap is exceeded. */
export function indexObjects(bytes: Uint8Array): Map<number, ObjSpan> | undefined {
  const out = new Map<number, ObjSpan>();
  for (let i = 0; i < bytes.length; i += 1) {
    const header = objectHeaderAt(bytes, i);
    if (header === undefined) continue;
    const bodyEnd = objectBodyEnd(bytes, header.bodyStart);
    out.set(header.id, { start: header.bodyStart, end: bodyEnd });
    if (out.size > MAX_OBJECTS) return undefined;
    i = Math.max(i, bodyEnd);
  }
  return out;
}

function trailerRootAt(bytes: Uint8Array, i: number): number | undefined {
  if (!startsWith(bytes, i, "trailer")) return undefined;
  const span = { start: i, end: Math.min(bytes.length, i + 1024) };
  const at = findName(bytes, span, "Root");
  if (at === -1) return undefined;
  return parseRef(bytes, skipWs(bytes, at))?.id;
}

/** Catalog object id from the last trailer `/Root`, if present. */
export function lastTrailerRoot(bytes: Uint8Array): number | undefined {
  let found: number | undefined;
  for (let i = 0; i + 7 <= bytes.length; i += 1) {
    const root = trailerRootAt(bytes, i);
    if (root !== undefined) found = root;
  }
  return found;
}

function dictHasType(bytes: Uint8Array, span: ObjSpan, typeName: string): boolean {
  const at = findName(bytes, span, "Type");
  if (at === -1) return false;
  return startsWith(bytes, skipWs(bytes, at), "/" + typeName);
}

function collectKids(bytes: Uint8Array, span: ObjSpan): number[] {
  const at = findName(bytes, span, "Kids");
  if (at === -1) return [];
  let i = skipWs(bytes, at);
  if (byteAt(bytes, i) !== 0x5b) return [];
  i += 1;
  const kids: number[] = [];
  while (i < span.end && kids.length < MAX_KIDS) {
    i = skipWs(bytes, i);
    if (byteAt(bytes, i) === 0x5d) break;
    const ref = parseRef(bytes, i);
    if (ref === undefined) break;
    kids.push(ref.id);
    i = ref.next;
  }
  return kids;
}

interface PageWalk {
  readonly bytes: Uint8Array;
  readonly objects: Map<number, ObjSpan>;
  readonly seen: Set<number>;
  readonly pages: number[];
}

function walkBlocked(ctx: PageWalk, nodeId: number, depth: number): boolean {
  if (depth > MAX_TREE_DEPTH || ctx.seen.has(nodeId)) return true;
  return ctx.pages.length >= MAX_KIDS;
}

function isLeafPage(bytes: Uint8Array, span: ObjSpan): boolean {
  return dictHasType(bytes, span, "Page") && !dictHasType(bytes, span, "Pages");
}

function walkKids(ctx: PageWalk, span: ObjSpan, depth: number): boolean {
  for (const kid of collectKids(ctx.bytes, span)) {
    if (!walkPages(ctx, kid, depth + 1)) return false;
  }
  return true;
}

function walkPages(ctx: PageWalk, nodeId: number, depth: number): boolean {
  if (walkBlocked(ctx, nodeId, depth)) return false;
  const span = ctx.objects.get(nodeId);
  if (span === undefined) return false;
  ctx.seen.add(nodeId);
  if (isLeafPage(ctx.bytes, span)) {
    ctx.pages.push(nodeId);
    return true;
  }
  return walkKids(ctx, span, depth);
}

function catalogPagesId(bytes: Uint8Array, objects: Map<number, ObjSpan>): number | undefined {
  const root = lastTrailerRoot(bytes);
  if (root === undefined) return undefined;
  const rootSpan = objects.get(root);
  if (rootSpan === undefined) return undefined;
  const pagesAt = findName(bytes, rootSpan, "Pages");
  if (pagesAt === -1) return undefined;
  return parseRef(bytes, skipWs(bytes, pagesAt))?.id;
}

/** Ordered page object ids, or undefined when the classic tree cannot be walked. */
export function pageObjectIds(bytes: Uint8Array, objects: Map<number, ObjSpan>): number[] | undefined {
  const pagesId = catalogPagesId(bytes, objects);
  if (pagesId === undefined) return undefined;
  const pages: number[] = [];
  const ctx: PageWalk = { bytes, objects, seen: new Set<number>(), pages };
  return walkPages(ctx, pagesId, 0) ? pages : undefined;
}

/** Stream payload start and end inside an object body. */
export function streamPayloadRange(bytes: Uint8Array, span: ObjSpan): { start: number; end: number } | undefined {
  for (let i = span.start; i + 6 <= span.end; i += 1) {
    if (!startsWith(bytes, i, "stream")) continue;
    const start = streamDataOffset(bytes, i);
    const endAt = findEndstream(bytes, start, span.end);
    return { start, end: endAt === -1 ? span.end : endAt };
  }
  return undefined;
}
