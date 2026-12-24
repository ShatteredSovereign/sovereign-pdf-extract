/**
 * Public types for `sovereign-pdf-extract`.
 *
 * @packageDocumentation
 */

import type {
  BBox,
  PdfReviewFlagCode,
  PdfReviewReport,
  ReviewLimits,
  SuggestedAction,
} from "./reviewTypes.js";

/** Reason why extraction returned empty text. */
export type PdfEmptyReason = "not-a-pdf" | "invalid-pdf" | "encrypted" | "no-text";

/** Deterministic page classification produced by Tier 1. */
export type PdfPageKind =
  | "native"
  | "native_with_images"
  | "scanned"
  | "ocr_layer"
  | "empty"
  | "vector_text";

/** Provenance of an extracted text line. */
export type PdfLineSource = "native" | "ocr" | "native_ocr_layer";

/** Word-level box and optional OCR confidence. */
export interface PdfWord {
  /** Word text as extracted. */
  text: string;
  /** Bounding box in display space (PDF points, top-left origin). */
  bbox: BBox;
  /** OCR confidence in permille (0-1000), only for OCR words. */
  ocrConfidence?: number;
}

/** Single extracted line on a page with display-space geometry and provenance. */
export interface PdfLine {
  /** One-based line number on the page in reading order. */
  line: number;
  /** Line text (columns separated by tabs). */
  text: string;
  /** Bounding box in display space (PDF points, top-left origin). */
  bbox: BBox;
  /** Provenance of this line. */
  source: PdfLineSource;
  /** Extraction tier that produced this line. */
  tier: 1 | 2;
  /** OCR confidence in permille (0-1000), only for OCR lines. */
  ocrConfidence?: number;
  /** Word-level boxes when provided by OCR. */
  words?: PdfWord[];
  /** True when drawn with PDF rendering mode 3 or 7 (invisible text). */
  invisible?: boolean;
}

/** Image paint region discovered on a page during Tier 1 operator scanning. */
export interface PdfImageRegion {
  /** Bounding box in display space (PDF points, top-left origin). */
  bbox: BBox;
  /** Fraction of page display area covered by this image (0-1). */
  areaRatio: number;
}

/** Single table cell detected by Tier 1 conservative table heuristics. */
export interface PdfTableCell {
  /** Cell text exactly as printed. */
  text: string;
  /** Bounding box in display space. */
  bbox: BBox;
}

/** Single table row. */
export interface PdfTableRow {
  /** Cells in left-to-right order. */
  cells: PdfTableCell[];
}

/** Detected tabular region on a page. */
export interface PdfTable {
  /** Bounding box enclosing the table. */
  bbox: BBox;
  /** Rows in top-to-bottom order. */
  rows: PdfTableRow[];
}

/** Standard right-angle PDF page rotation values in degrees. */
export const PDF_ROTATE_90 = 90;
/** Standard half-turn PDF page rotation value in degrees. */
export const PDF_ROTATE_180 = 180;
/** Standard three-quarter-turn PDF page rotation value in degrees. */
export const PDF_ROTATE_270 = 270;

/** Normalized PDF /Rotate angle in degrees. */
export type PdfPageRotation = 0 | typeof PDF_ROTATE_90 | typeof PDF_ROTATE_180 | typeof PDF_ROTATE_270;

/** Layout and provenance for a single page. */
export interface PdfPage {
  /** One-based page number. */
  page: number;
  /** Page display width in PDF points. */
  width: number;
  /** Page display height in PDF points. */
  height: number;
  /** Normalized PDF /Rotate angle. */
  rotate: PdfPageRotation;
  /** Tier 1 page classification. */
  kind: PdfPageKind;
  /** Extracted lines in reading order. */
  lines: PdfLine[];
  /** Image regions painted on the page. */
  images: PdfImageRegion[];
  /** Conservative table regions detected on the page, when present. */
  tables?: PdfTable[];
}

/** Record of a page that could not be extracted. */
export interface SkippedPage {
  /** One-based page number. */
  page: number;
  /** Reason the page was skipped. */
  reason: "timeout" | "error" | "budget";
}

/** Input passed to a Tier 2 offline OCR adapter. */
export interface OcrRecognitionInput {
  /** PNG-encoded image bytes of the page or crop. */
  image: Uint8Array;
  /** Dots per inch used to render the image. */
  dpi: number;
  /** Location of the image in display-space PDF points. */
  region: {
    /** One-based page number. */
    page: number;
    /** Bounding box in display points. */
    bbox: BBox;
  };
  /** Language codes to recognize (default `["eng"]`). */
  languages: readonly string[];
  /** Optional abort signal for timeouts. */
  signal?: AbortSignal;
}

/** Single word recognized by an OCR adapter in pixel coordinates. */
export interface OcrWordResult {
  /** Word text. */
  text: string;
  /** Pixel bounding box [x0, y0, x1, y1]. */
  bboxPx: readonly [number, number, number, number];
  /** Confidence normalized to 0-1. */
  confidence: number;
}

/** Single line recognized by an OCR adapter in pixel coordinates. */
export interface OcrLineResult {
  /** Line text. */
  text: string;
  /** Pixel bounding box [x0, y0, x1, y1]. */
  bboxPx: readonly [number, number, number, number];
  /** Confidence normalized to 0-1. */
  confidence: number;
  /** Optional word-level boxes. */
  words?: OcrWordResult[];
}

/** Output returned by an OCR adapter. */
export interface OcrRecognitionResult {
  /** Recognized lines in reading order. */
  lines: OcrLineResult[];
  /** Optional detected skew angle in degrees. */
  skewDegrees?: number;
}

/** Rasterized PNG output from a page rasterizer. */
export interface RasterizedRegion {
  /** PNG image bytes. */
  png: Uint8Array;
  /** Effective DPI used (may be lower than requested if downscaled). */
  dpi: number;
  /** True when DPI was lowered to stay within `maxRenderPixels`. */
  downscaled: boolean;
  /** Pixel width of the rendered PNG. */
  widthPx: number;
  /** Pixel height of the rendered PNG. */
  heightPx: number;
}

/** Optional PDF page rasterizer paired with an OCR adapter. */
export interface PdfPageRasterizer {
  /** Render a full PDF page or clipped display-space region to PNG. */
  renderPage(input: {
    /** Raw PDF bytes. */
    pdfBytes: Uint8Array;
    /** One-based page number. */
    page: number;
    /** Target DPI (default 300). */
    dpi: number;
    /** Maximum rendered pixels (default 40_000_000). */
    maxRenderPixels: number;
    /** Optional crop region in display-space PDF points. */
    crop?: BBox;
    /** Optional password for encrypted PDFs. */
    password?: string;
  }): Promise<RasterizedRegion>;
}

/** Pluggable Tier 2 local offline OCR adapter. */
export interface OcrAdapter {
  /** Engine identifier, e.g. `"tesseract.js"` or `"rapidocr-onnx"`. */
  readonly id: string;
  /** Engine version string. */
  readonly version: string;
  /** Adapters must declare strictly offline operation. */
  readonly offline: true;
  /** Optional SHA-256 of the local model file(s) for reproducibility. */
  readonly modelSha256?: string;
  /** Optional rasterizer for rendering PDF pages to PNG. */
  readonly rasterizer?: PdfPageRasterizer;
  /** Recognize text from a PNG image. */
  recognize(input: OcrRecognitionInput): Promise<OcrRecognitionResult>;
  /** Optional cleanup hook called after extraction completes. */
  dispose?(): Promise<void>;
}

/** Confidence thresholds recorded in `OcrRunSummary`. */
export interface OcrThresholds {
  /** Line confidence below this permille triggers `ocr_low_confidence`. */
  readonly lineConfidencePermille: number;
  /** Amount-token word confidence below this permille triggers `ocr_low_confidence_amount`. */
  readonly amountConfidencePermille: number;
}

/** Summary of Tier 2 OCR execution attached to `PdfExtraction`. */
export interface OcrRunSummary {
  /** Adapter identifier. */
  adapterId: string;
  /** Adapter version. */
  adapterVersion: string;
  /** SHA-256 of local model data when reported by the adapter. */
  modelSha256?: string;
  /** Requested DPI. */
  dpi: number;
  /** Number of pages where OCR ran. */
  pagesOcrd: number;
  /** Number of individual regions recognized. */
  regionsOcrd: number;
  /** Thresholds used for confidence flags. */
  thresholds: OcrThresholds;
}

/** Extra reading returned by a Tier 3 caller-supplied vision callback. */
export interface EscalationResolution {
  /** Always labeled `"agent_read"`; never replaces extracted text or tier. */
  kind: "agent_read";
  /** Text returned by the external reader. */
  text: string;
  /** Optional confidence reported by the reader (0-1 or permille). */
  confidence?: number;
  /** Name of the model or person that produced this reading. */
  reader: string;
}

/** Single flagged region queued for Tier 3 escalation or human review. */
export interface EscalationItem {
  /** Deterministic 16-hex-char identifier derived from source hash, page, bbox and code. */
  id: string;
  /** One-based page number. */
  page: number;
  /** Display-space bounding box of the flagged region. */
  bbox: BBox;
  /** Flag code that triggered escalation. */
  code: PdfReviewFlagCode;
  /** Extraction tier that produced the current reading. */
  tier: 1 | 2;
  /** Current best extracted text for the region. */
  text: string;
  /** OCR confidence in permille when available. */
  ocrConfidence?: number;
  /** Optional cropped PNG data or exported file path. */
  crop?: {
    /** Relative filename when exported via `--export-escalations`. */
    path?: string;
    /** Raw PNG bytes when rendered in memory. */
    png?: Uint8Array;
    /** Effective DPI of the crop. */
    dpi: number;
  };
  /** Recommended reviewer action. */
  suggestedAction: SuggestedAction;
  /** Optional extra reading from a caller-supplied Tier 3 callback. */
  resolution?: EscalationResolution;
}

/** Caller-supplied Tier 3 callback invoked sequentially on escalation crops. */
export type VisionCallback = (
  item: EscalationItem,
  cropPng: Uint8Array,
) => Promise<{
  /** Text read by the external vision model or reviewer. */
  text: string;
  /** Optional confidence. */
  confidence?: number;
  /** Identifier of the model or person. */
  reader: string;
}>;

/** Resource and security limits for PDF extraction. */
export interface PdfLimits {
  /** Maximum pages to extract (default 5000). */
  maxPages?: number;
  /** Maximum UTF-16 code units in `text` before truncation (default 50_000_000). */
  maxOutputChars?: number;
  /** Per-page wall-clock timeout in ms (default 20_000). */
  perPageTimeoutMs?: number;
  /** Overall extraction wall-clock timeout in ms (default 120_000). */
  timeoutMs?: number;
  /** Memory limit in MiB for the isolated child process (default 1536). */
  memoryMb?: number;
  /** Maximum pixels for a single rendered image or page (default 40_000_000). */
  maxRenderPixels?: number;
  /** Per-item timeout in ms for Tier 3 `escalate` callbacks (default 30_000). */
  escalationTimeoutMs?: number;
}

/** Options for {@link extractPdf}. */
export interface PdfExtractOptions {
  /** Include deterministic review report. */
  review?: boolean;
  /** Limits on the review report. */
  reviewLimits?: ReviewLimits;
  /** Include page layout (always populated in API; controls CLI JSON omission). */
  layout?: boolean;
  /** Optional offline Tier 2 OCR adapter. */
  ocr?: OcrAdapter;
  /** Target DPI for Tier 2 OCR and Tier 3 crops (default 300). */
  ocrDpi?: number;
  /** Languages passed to the OCR adapter (default `["eng"]`). */
  ocrLanguages?: readonly string[];
  /** Optional Tier 3 callback for flagged crops. Never mutates text, lines or tier. */
  escalate?: VisionCallback;
  /** Explicit 1-based page numbers to extract (default: all pages up to `maxPages`). */
  pages?: readonly number[];
  /** Password for user-password-encrypted PDFs (never guessed). */
  password?: string;
  /** Resource and timeout limits. */
  limits?: PdfLimits;
  /** Run PDF parsing in an isolated child process (default false in library API, true in CLI). */
  isolate?: boolean;
  /** On Linux, attempt `bwrap --unshare-net` around the isolated child process when available. */
  useBubblewrap?: boolean;
  /** Optional module specifier for loading an OCR adapter inside an isolated child process. */
  ocrModuleSpecifier?: string;
}

/** Options for {@link extractPdfText}. */
export type PdfExtractTextOptions = Omit<PdfExtractOptions, "review" | "reviewLimits" | "escalate">;

/** Full result returned by {@link extractPdf}. */
export interface PdfExtraction {
  /** Extracted text: pages joined by `"\f"`, lines by `"\n"`, cells by `"\t"`. */
  text: string;
  /** True when `maxOutputChars` cut the extracted text short. */
  truncated: boolean;
  /** True when `maxPages` stopped extraction before the last page. */
  pageLimitReached: boolean;
  /** Pages that timed out, errored, or hit budget. */
  skippedPages: SkippedPage[];
  /** Set when input could not be read or yielded no text. */
  emptyReason?: PdfEmptyReason;
  /** Total page count declared by the document. */
  pageCount: number;
  /** Per-page layout and line provenance. */
  pages: PdfPage[];
  /** Deterministic review report, present when `{ review: true }`. */
  review?: PdfReviewReport;
  /** Summary of Tier 2 OCR execution, present when an OCR adapter ran. */
  ocr?: OcrRunSummary;
  /** Selective Tier 3 escalation items, present with `review: true` when items exist. */
  escalations?: EscalationItem[];
}
