/**
 * Bounded byte helpers for classic-PDF scanning.
 *
 * @packageDocumentation
 */

/** Inclusive-exclusive span inside a PDF byte buffer. */
export interface ObjSpan {
  /** First body byte. */
  readonly start: number;
  /** End offset, exclusive. */
  readonly end: number;
}

const MAX_PDF_INT = 1_000_000_000;

/** Read one byte, or 0 when the offset is outside the buffer. */
export function byteAt(bytes: Uint8Array, i: number): number {
  return bytes[i] ?? 0;
}

/** True for PDF whitespace bytes. */
export function isWs(b: number): boolean {
  if (b === 0x00 || b === 0x09 || b === 0x0a) return true;
  return b === 0x0c || b === 0x0d || b === 0x20;
}

/** True for ASCII digits. */
export function isDigit(b: number): boolean {
  return b >= 0x30 && b <= 0x39;
}

/** Skip PDF whitespace and return the next offset. */
export function skipWs(bytes: Uint8Array, i: number): number {
  let j = i;
  while (j < bytes.length && isWs(byteAt(bytes, j))) j += 1;
  return j;
}

/** True when `ascii` matches the buffer at offset `i`. */
export function startsWith(bytes: Uint8Array, i: number, ascii: string): boolean {
  if (i + ascii.length > bytes.length) return false;
  for (let k = 0; k < ascii.length; k += 1) {
    if (byteAt(bytes, i + k) !== ascii.charCodeAt(k)) return false;
  }
  return true;
}

/** Parse an unsigned integer at `i`, or undefined when none is present. */
export function parseUint(bytes: Uint8Array, i: number): { value: number; next: number } | undefined {
  if (!isDigit(byteAt(bytes, i))) return undefined;
  let value = 0;
  let j = i;
  while (j < bytes.length && isDigit(byteAt(bytes, j))) {
    value = value * 10 + (byteAt(bytes, j) - 0x30);
    if (value > MAX_PDF_INT) return undefined;
    j += 1;
  }
  return { value, next: j };
}

/** Parse an indirect reference `N G R` at `i`. */
export function parseRef(bytes: Uint8Array, i: number): { id: number; next: number } | undefined {
  const id = parseUint(bytes, i);
  if (id === undefined) return undefined;
  const gen = parseUint(bytes, skipWs(bytes, id.next));
  if (gen === undefined) return undefined;
  const rAt = skipWs(bytes, gen.next);
  if (byteAt(bytes, rAt) !== 0x52) return undefined;
  return { id: id.value, next: rAt + 1 };
}

/** Find `/Name` inside `span` and return the offset after the name. */
export function findName(bytes: Uint8Array, span: ObjSpan, name: string): number {
  const needle = "/" + name;
  for (let i = span.start; i + needle.length <= span.end; i += 1) {
    if (startsWith(bytes, i, needle)) return i + needle.length;
  }
  return -1;
}
