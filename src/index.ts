/**
 * Three-tier PDF and offline OCR text extractor for Grok Build. BYOK-only: no model calls.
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

export {
  applyUpdate,
  classifyInstallPath,
  defaultCommandRunner,
  detectInstallMode,
  detectLocalPackageManager,
  isGlobalInstall,
  spawnTarget,
  upgradeCommandFor,
} from "./selfUpdate.js";
export type {
  ApplyUpdateOptions,
  CommandRunner,
  InstallDetectInput,
  InstallMode,
  PackageManager,
  UpdateOutcome,
} from "./selfUpdate.js";
export {
  BUILD_AGE_HINT_DAYS,
  buildAgeDays,
  buildAgeHintLine,
  isAgeHintSuppressed,
  parseIsoDateUtc,
  TOOL_RELEASE_DATE,
} from "./updateNotice.js";
export type { BuildAgeHintInput } from "./updateNotice.js";
