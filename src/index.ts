/**
 * Local-first three-tier PDF and offline OCR text extractor.
 *
 * @packageDocumentation
 */

export { extractPdf, extractPdfText } from "./extract.js";
export { DEFAULT_PDF_LIMITS } from "./extractCore.js";
export { DEFAULT_OCR_THRESHOLDS } from "./ocrMerge.js";
export { exportEscalationsToDir, computeEscalationId } from "./escalation.js";
export { parsePageSpec, isAmountToken, extractAmountTokens } from "./geometry.js";
export {
  DEFAULT_MAX_FLAGS,
  DEFAULT_MAX_SAMPLES_PER_FLAG,
  FLAG_CATALOG,
  REVIEW_PENALTIES,
  computeFidelityScore,
  computeReviewTier,
} from "./reviewCatalog.js";

export type {
  BBox,
  PackageReviewLocation,
  PdfReviewFlagCode,
  PdfReviewLocation,
  PdfReviewReport,
  PdfReviewStats,
  ReviewCategory,
  ReviewFlag,
  ReviewLimits,
  ReviewLocation,
  ReviewSeverity,
  ReviewTier,
  SuggestedAction,
} from "./reviewTypes.js";

export type {
  EscalationItem,
  EscalationResolution,
  OcrAdapter,
  OcrLineResult,
  OcrRecognitionInput,
  OcrRecognitionResult,
  OcrRunSummary,
  OcrThresholds,
  OcrWordResult,
  PdfEmptyReason,
  PdfExtraction,
  PdfExtractOptions,
  PdfExtractTextOptions,
  PdfImageRegion,
  PdfLimits,
  PdfLine,
  PdfLineSource,
  PdfPage,
  PdfPageKind,
  PdfPageRasterizer,
  PdfTable,
  PdfTableCell,
  PdfTableRow,
  PdfWord,
  RasterizedRegion,
  SkippedPage,
  VisionCallback,
} from "./types.js";
