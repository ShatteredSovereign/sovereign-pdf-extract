/**
 * Secure pdfjs-dist loader and document-level security/metadata inspection.
 *
 * Enforces local-only asset paths, disables eval/scripting/XFA, and caps image size.
 *
 * @packageDocumentation
 */

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist/types/src/display/api.js";
import type { PdfEmptyReason } from "./types.js";

/** Resolved local asset directory URLs inside the installed `pdfjs-dist` package. */
export interface PdfJsAssetUrls {
  /** Directory URL for packed CMaps. */
  readonly cMapUrl: string;
  /** Directory URL for standard fonts. */
  readonly standardFontDataUrl: string;
  /** Directory URL for WASM decoders. */
  readonly wasmUrl: string;
  /** Directory URL for ICC profiles. */
  readonly iccUrl: string;
}

let cachedAssetUrls: PdfJsAssetUrls | null = null;

function dirToFileUrl(dirPath: string): string {
  const url = pathToFileURL(dirPath).href;
  return url.endsWith("/") ? url : url + "/";
}

/** Resolve local asset directories inside `pdfjs-dist` so zero network fetches occur. */
export function resolvePdfJsAssetUrls(): PdfJsAssetUrls {
  if (cachedAssetUrls !== null) return cachedAssetUrls;
  const req = createRequire(import.meta.url);
  const pkgPath = req.resolve("pdfjs-dist/package.json");
  const root = dirname(pkgPath);
  cachedAssetUrls = {
    cMapUrl: dirToFileUrl(join(root, "cmaps")),
    standardFontDataUrl: dirToFileUrl(join(root, "standard_fonts")),
    wasmUrl: dirToFileUrl(join(root, "wasm")),
    iccUrl: dirToFileUrl(join(root, "iccs")),
  };
  return cachedAssetUrls;
}

/** Result of attempting to load a PDF document. */
export type LoadPdfResult =
  | { readonly ok: true; readonly doc: PDFDocumentProxy }
  | { readonly ok: false; readonly reason: PdfEmptyReason };

/** Map a pdfjs-dist error object to a deterministic `PdfEmptyReason`. */
export function classifyLoadError(err: unknown): PdfEmptyReason {
  if (typeof err !== "object" || err === null) return "invalid-pdf";
  const name = "name" in err ? String(err.name) : "";
  const message = "message" in err ? String(err.message) : "";
  return name === "PasswordException" || /password/i.test(message) ? "encrypted" : "invalid-pdf";
}

/**
 * Load a PDF from raw bytes using hardened pdfjs-dist settings.
 *
 * Always uses `isEvalSupported: false`, `enableScripting: false`, `enableXfa: false`,
 * local asset URLs, and a pixel cap on decoded images.
 */
const DEFAULT_MAX_IMAGE_PIXELS = 40_000_000;

/** Load a PDF document from bytes with bounded image allocation. */
export async function loadPdfDocument(
  bytes: Uint8Array,
  options: { readonly password?: string; readonly maxImageSize?: number } = {},
): Promise<LoadPdfResult> {
  const assets = resolvePdfJsAssetUrls();
  // Copy bytes because pdfjs-dist may transfer/detach the underlying buffer.
  const data = new Uint8Array(bytes);
  const params: Record<string, unknown> = {
    data,
    verbosity: 0,
    isEvalSupported: false,
    enableScripting: false,
    enableXfa: false,
    useSystemFonts: false,
    disableFontFace: true,
    stopAtErrors: false,
    maxImageSize: options.maxImageSize ?? DEFAULT_MAX_IMAGE_PIXELS,
    cMapUrl: assets.cMapUrl,
    cMapPacked: true,
    standardFontDataUrl: assets.standardFontDataUrl,
    wasmUrl: assets.wasmUrl,
    iccUrl: assets.iccUrl,
  };
  if (options.password !== undefined) {
    params["password"] = options.password;
  }
  const task = getDocument(params);
  try {
    const doc = await task.promise;
    return { ok: true, doc };
  } catch (err: unknown) {
    try {
      await task.destroy();
    } catch {
      // Ignore cleanup errors on failed load.
    }
    return { ok: false, reason: classifyLoadError(err) };
  }
}

/** Document-level security and structural findings from Tier 1 inspection. */
export interface DocumentInspection {
  /** True when the document has interactive AcroForm fields. */
  readonly hasAcroForm: boolean;
  /** True when the document contains XFA forms. */
  readonly hasXfa: boolean;
  /** True when the document declares JavaScript actions. */
  readonly hasJavaScript: boolean;
  /** Number of embedded file attachments. */
  readonly attachmentCount: number;
  /** True when digital signature fields are present. */
  readonly hasDigitalSignature: boolean;
  /** True when encrypted with owner-password-only (opened with empty user password). */
  readonly encryptedPermissionsOnly: boolean;
}

function fieldEntryLists(fields: unknown): readonly (readonly unknown[])[] {
  if (fields === null || fields === undefined) return [];
  if (fields instanceof Map) {
    return [...fields.values()].filter((v): v is readonly unknown[] => Array.isArray(v));
  }
  if (typeof fields === "object") {
    return Object.values(fields as Record<string, unknown>).filter(
      (v): v is readonly unknown[] => Array.isArray(v),
    );
  }
  return [];
}

function isSignatureEntry(entry: unknown): boolean {
  return typeof entry === "object" && entry !== null && "type" in entry && entry.type === "signature";
}

function hasSignatureField(fields: unknown): boolean {
  return fieldEntryLists(fields).some((entries) => entries.some(isSignatureEntry));
}

async function safeCall<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return promise.catch(() => fallback);
}

function detectXfa(doc: PDFDocumentProxy, metadata: { info?: unknown } | null, hasXfaMarker: boolean): boolean {
  const info = metadata?.info as Record<string, unknown> | undefined;
  return hasXfaMarker || doc.isPureXfa || Boolean(info?.["IsXFAPresent"]);
}

/** Inspect document-level metadata, forms, JS actions, attachments and encryption permissions. */
export async function inspectPdfDocument(
  doc: PDFDocumentProxy,
  hasXfaMarker: boolean,
  passwordSupplied: boolean,
): Promise<DocumentInspection> {
  const [fieldObjects, hasJavaScript, attachments, permissions, metadata] = await Promise.all([
    safeCall(doc.getFieldObjects(), null),
    safeCall(doc.hasJSActions(), false),
    safeCall(doc.getAttachments(), null),
    safeCall(doc.getPermissions(), null),
    safeCall(doc.getMetadata(), null),
  ]);
  return {
    hasAcroForm: fieldEntryLists(fieldObjects).length > 0,
    hasXfa: detectXfa(doc, metadata, hasXfaMarker),
    hasJavaScript,
    attachmentCount: attachments !== null ? Object.keys(attachments).length : 0,
    hasDigitalSignature: hasSignatureField(fieldObjects),
    encryptedPermissionsOnly: !passwordSupplied && permissions !== null,
  };
}

/** Page-level annotation inspection results. */
export interface PageAnnotationFindings {
  /** Number of FreeText/Stamp/Text annotations with non-empty contents. */
  readonly textAnnotationCount: number;
  /** Number of FileAttachment annotations on the page. */
  readonly fileAttachmentCount: number;
  /** Number of Launch actions or non-web unsafeUrl targets on the page. */
  readonly launchActionCount: number;
}

const SAFE_URL_SCHEME = /^(?:https?:|mailto:|tel:)/i;

function isUnsafeAnnotation(ann: Record<string, unknown>): boolean {
  const action = typeof ann["action"] === "string" ? ann["action"] : "";
  if (action === "Launch") return true;
  const unsafeUrl = typeof ann["unsafeUrl"] === "string" ? ann["unsafeUrl"].trim() : "";
  if (unsafeUrl.length > 0 && !SAFE_URL_SCHEME.test(unsafeUrl)) {
    return true;
  }
  return false;
}

function hasAnnotationContents(ann: Record<string, unknown>): boolean {
  const subtype = typeof ann["subtype"] === "string" ? ann["subtype"] : "";
  if (subtype !== "FreeText" && subtype !== "Stamp" && subtype !== "Text") return false;
  const contentsObj = ann["contentsObj"] as { str?: unknown } | undefined;
  const str = typeof contentsObj?.str === "string" ? contentsObj.str.trim() : "";
  const raw = typeof ann["contents"] === "string" ? ann["contents"].trim() : "";
  return str.length > 0 || raw.length > 0;
}

function tallyAnnotation(raw: unknown, counts: { text: number; file: number; launch: number }): void {
  if (typeof raw !== "object" || raw === null) return;
  const ann = raw as Record<string, unknown>;
  if (hasAnnotationContents(ann)) counts.text += 1;
  if (ann["subtype"] === "FileAttachment") counts.file += 1;
  if (isUnsafeAnnotation(ann)) counts.launch += 1;
}

/** Inspect page annotations for text notes, embedded attachments and Launch actions. */
export async function inspectPageAnnotations(page: PDFPageProxy): Promise<PageAnnotationFindings> {
  const annotations = await safeCall(page.getAnnotations({ intent: "display" }), []);
  const counts = { text: 0, file: 0, launch: 0 };
  for (const raw of annotations) tallyAnnotation(raw, counts);
  return { textAnnotationCount: counts.text, fileAttachmentCount: counts.file, launchActionCount: counts.launch };
}
