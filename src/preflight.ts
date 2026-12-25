/**
 * Fast byte-level preflight checks before invoking pdfjs-dist.
 *
 * @packageDocumentation
 */

import { createHash } from "node:crypto";

/** Supported non-PDF raster image formats routed directly to Tier 2 OCR. */
export type RasterImageFormat = "png" | "jpeg" | "tiff";

/** Result of byte-level preflight inspection. */
export interface PreflightInfo {
  /** Input classification. */
  kind: "pdf" | "image" | "unknown";
  /** Raster format when `kind === "image"`. */
  imageFormat?: RasterImageFormat;
  /** SHA-256 hex digest of the input bytes for deterministic escalation IDs. */
  sourceHash: string;
  /** True when multiple `%%EOF` markers suggest incremental updates. */
  hasIncrementalUpdates: boolean;
  /** True when an `/XFA` dictionary key appears in raw PDF bytes. */
  hasXfaMarker: boolean;
}

const PDF_HEADER_WINDOW = 1024;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-

function hasPdfMagic(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, PDF_HEADER_WINDOW);
  for (let i = 0; i <= limit - PDF_MAGIC.length; i += 1) {
    if (
      bytes[i] === PDF_MAGIC[0] &&
      bytes[i + 1] === PDF_MAGIC[1] &&
      bytes[i + 2] === PDF_MAGIC[2] &&
      bytes[i + 3] === PDF_MAGIC[3] &&
      bytes[i + 4] === PDF_MAGIC[4]
    ) {
      return true;
    }
  }
  return false;
}

function matchesPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  return prefix.every((b, idx) => bytes[idx] === b);
}

const IMAGE_SIGNATURES: ReadonlyArray<readonly [RasterImageFormat, readonly number[]]> = [
  ["png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ["jpeg", [0xff, 0xd8, 0xff]],
  ["tiff", [0x49, 0x49, 0x2a, 0x00]],
  ["tiff", [0x4d, 0x4d, 0x00, 0x2a]],
];

function detectImageFormat(bytes: Uint8Array): RasterImageFormat | undefined {
  for (const [format, sig] of IMAGE_SIGNATURES) {
    if (matchesPrefix(bytes, sig)) return format;
  }
  return undefined;
}

function countOccurrences(haystack: Uint8Array, needle: readonly number[]): number {
  let count = 0;
  const max = haystack.length - needle.length;
  for (let i = 0; i <= max; i += 1) {
    let matched = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      count += 1;
      i += needle.length - 1;
    }
  }
  return count;
}

const EOF_NEEDLE = [0x25, 0x25, 0x45, 0x4f, 0x46] as const; // %%EOF
const XFA_NEEDLE = [0x2f, 0x58, 0x46, 0x41] as const; // /XFA

function buildPdfPreflight(bytes: Uint8Array, sourceHash: string): PreflightInfo {
  const eofCount = countOccurrences(bytes, EOF_NEEDLE);
  const hasXfaMarker = countOccurrences(bytes, XFA_NEEDLE) > 0;
  return {
    kind: "pdf",
    sourceHash,
    hasIncrementalUpdates: eofCount > 1,
    hasXfaMarker,
  };
}

/** Inspect raw input bytes before loading pdfjs-dist. */
export function runPreflight(bytes: Uint8Array): PreflightInfo {
  const sourceHash = createHash("sha256").update(bytes).digest("hex");
  if (matchesPrefix(bytes, PDF_MAGIC)) return buildPdfPreflight(bytes, sourceHash);
  const imageFormat = detectImageFormat(bytes);
  if (imageFormat !== undefined) {
    return {
      kind: "image",
      imageFormat,
      sourceHash,
      hasIncrementalUpdates: false,
      hasXfaMarker: false,
    };
  }
  if (hasPdfMagic(bytes)) return buildPdfPreflight(bytes, sourceHash);
  return {
    kind: "unknown",
    sourceHash,
    hasIncrementalUpdates: false,
    hasXfaMarker: false,
  };
}

/** Read pixel width and height from a PNG header, or return null if invalid. */
export function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const PNG_IHDR_MIN_BYTES = 24;
  if (bytes.length < PNG_IHDR_MIN_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) return null;
  return { width, height };
}
