/**
 * Flag catalog, deterministic integer scoring, deduplication and capping for PDF review reports.
 *
 * Scoring constants, tier rules, caps and sort order are identical to
 * `sovereign-ooxml-text-extract` v0.3.0.
 *
 * @packageDocumentation
 */

import type { PdfEmptyReason } from "./types.js";
import type {
  PdfReviewFlagCode,
  ReviewCategory,
  ReviewSeverity,
  SuggestedAction,
} from "./reviewTypes.js";

/** Default maximum sample locations retained per flag. */
export const DEFAULT_MAX_SAMPLES_PER_FLAG = 5;
/** Default maximum flags returned in a report. */
export const DEFAULT_MAX_FLAGS = 100;

/** Resolved integer limits for a review run. */
export interface ResolvedReviewLimits {
  /** Maximum samples per flag. */
  readonly maxSamplesPerFlag: number;
  /** Maximum flags returned before omission. */
  readonly maxFlags: number;
}

interface CatalogEntry {
  readonly severity: ReviewSeverity;
  readonly category: ReviewCategory;
  readonly summary: string;
  readonly suggestedAction: SuggestedAction;
}

export const SEVERITY_RANK: Readonly<Record<ReviewSeverity, number>> = {
  high: 0,
  warn: 1,
  info: 2,
};

/** Exact v0.3.0 penalty table, exported for parity testing. */
export const REVIEW_PENALTIES: Readonly<
  Record<ReviewSeverity, { readonly first: number; readonly extra: number; readonly cap: number }>
> = {
  high: { first: 40, extra: 5, cap: 60 },
  warn: { first: 12, extra: 2, cap: 24 },
  info: { first: 2, extra: 1, cap: 6 },
};

/** Fixed English summaries for `input_unreadable` by empty reason. */
export const UNREADABLE_SUMMARY: Readonly<Record<PdfEmptyReason, string>> = {
  "not-a-pdf": "Input does not start with a valid PDF header or supported image signature.",
  "invalid-pdf": "Input could not be parsed as a valid PDF document.",
  encrypted: "Input is password-encrypted and could not be opened without a valid password.",
  "no-text": "Document contains no extractable text.",
};

/** Constant metadata per flag code. Summaries are fixed English constants, never document text. */
export const FLAG_CATALOG: Readonly<Record<PdfReviewFlagCode, CatalogEntry>> = {
  input_unreadable: {
    severity: "high",
    category: "unreadable",
    summary: "Input could not be read as a valid PDF document.",
    suggestedAction: "human_review",
  },
  output_truncated: {
    severity: "high",
    category: "truncation",
    summary: "Extracted text was cut short by maxOutputChars.",
    suggestedAction: "increase_budget",
  },
  embedded_image: {
    severity: "warn",
    category: "unextracted-content",
    summary: "Page contains embedded image media whose visual content is not extracted as text.",
    suggestedAction: "vision_pass",
  },
  embedded_object: {
    severity: "high",
    category: "unextracted-content",
    summary: "Document contains embedded files or objects whose contents are not extracted.",
    suggestedAction: "human_review",
  },
  low_text_for_size: {
    severity: "high",
    category: "unextracted-content",
    summary: "Document produced very little text relative to its size or image content.",
    suggestedAction: "vision_pass",
  },
  review_scan_incomplete: {
    severity: "warn",
    category: "truncation",
    summary: "Review scan did not complete for all pages.",
    suggestedAction: "human_review",
  },
  scanned_page: {
    severity: "high",
    category: "unextracted-content",
    summary: "Page appears to be scanned with little or no native text and OCR was not run.",
    suggestedAction: "vision_pass",
  },
  scanned_page_ocrd: {
    severity: "warn",
    category: "anomaly",
    summary: "Scanned page was read via local OCR rather than native PDF text.",
    suggestedAction: "human_review",
  },
  image_region_text_possible: {
    severity: "warn",
    category: "unextracted-content",
    summary: "Native page contains an uncovered image region large enough to hold text.",
    suggestedAction: "vision_pass",
  },
  vector_text_page: {
    severity: "high",
    category: "unextracted-content",
    summary: "Page has many vector paths with minimal text and may contain outlined text.",
    suggestedAction: "vision_pass",
  },
  ocr_text_layer_unverified: {
    severity: "warn",
    category: "anomaly",
    summary: "Page contains a hidden OCR text layer that was not independently verified.",
    suggestedAction: "vision_pass",
  },
  ocr_text_layer_mismatch: {
    severity: "high",
    category: "anomaly",
    summary: "Hidden PDF OCR layer disagrees with local OCR on an amount token.",
    suggestedAction: "human_review",
  },
  ocr_low_confidence: {
    severity: "warn",
    category: "anomaly",
    summary: "Local OCR line confidence fell below the review threshold.",
    suggestedAction: "vision_pass",
  },
  ocr_low_confidence_amount: {
    severity: "high",
    category: "anomaly",
    summary: "An amount token read by OCR fell below the high-confidence threshold.",
    suggestedAction: "human_review",
  },
  ocr_unavailable: {
    severity: "warn",
    category: "unextracted-content",
    summary: "Local OCR was needed for one or more pages but no offline OCR adapter was available.",
    suggestedAction: "vision_pass",
  },
  unmapped_glyphs: {
    severity: "warn",
    category: "unreadable",
    summary: "Extracted text contains replacement, private-use or control characters indicating missing glyph maps.",
    suggestedAction: "vision_pass",
  },
  suspected_garbled_text: {
    severity: "warn",
    category: "anomaly",
    summary: "Extracted text shows statistical patterns of garbled or mis-encoded characters.",
    suggestedAction: "vision_pass",
  },
  invisible_text: {
    severity: "warn",
    category: "hidden-content",
    summary: "Page contains invisible text drawn with PDF rendering mode 3 or 7.",
    suggestedAction: "include_hidden",
  },
  page_rotated: {
    severity: "info",
    category: "structure",
    summary: "Page has a non-zero PDF rotation attribute normalized into display coordinates.",
    suggestedAction: "none",
  },
  page_skewed: {
    severity: "info",
    category: "structure",
    summary: "Scanned page shows skew angle above one degree.",
    suggestedAction: "none",
  },
  vertical_text: {
    severity: "info",
    category: "structure",
    summary: "Page contains vertical top-to-bottom text runs.",
    suggestedAction: "none",
  },
  multi_column_layout: {
    severity: "info",
    category: "structure",
    summary: "Page layout was split into columns so reading order is inferred.",
    suggestedAction: "none",
  },
  table_structure_uncertain: {
    severity: "warn",
    category: "structure",
    summary: "Detected tabular region has unstable column boundaries.",
    suggestedAction: "human_review",
  },
  acroform_present: {
    severity: "info",
    category: "structure",
    summary: "Document contains interactive AcroForm fields.",
    suggestedAction: "none",
  },
  xfa_form: {
    severity: "high",
    category: "unextracted-content",
    summary: "Document contains an XFA form whose XML content is not executed or rendered.",
    suggestedAction: "human_review",
  },
  annotation_text_not_extracted: {
    severity: "info",
    category: "unextracted-content",
    summary: "Page contains text or stamp annotations whose contents are not included in body text.",
    suggestedAction: "none",
  },
  embedded_file: {
    severity: "warn",
    category: "unextracted-content",
    summary: "Document contains embedded file attachments whose contents are not extracted.",
    suggestedAction: "human_review",
  },
  javascript_present: {
    severity: "warn",
    category: "anomaly",
    summary: "Document declares JavaScript actions (disabled and never executed).",
    suggestedAction: "human_review",
  },
  launch_action_present: {
    severity: "warn",
    category: "anomaly",
    summary: "Document contains a Launch action or non-web unsafe URL target (never executed).",
    suggestedAction: "human_review",
  },
  incremental_updates: {
    severity: "info",
    category: "revisions",
    summary: "PDF contains multiple EOF/xref sections indicating incremental updates.",
    suggestedAction: "none",
  },
  digital_signature_present: {
    severity: "info",
    category: "revisions",
    summary: "Document contains digital signature fields (not cryptographically verified).",
    suggestedAction: "none",
  },
  encrypted_permissions_only: {
    severity: "info",
    category: "unreadable",
    summary: "PDF is encrypted with an owner password only and opened with an empty user password.",
    suggestedAction: "none",
  },
  page_limit_reached: {
    severity: "high",
    category: "truncation",
    summary: "Extraction stopped because the document page count exceeded maxPages.",
    suggestedAction: "increase_budget",
  },
  page_skipped: {
    severity: "high",
    category: "unreadable",
    summary: "One or more pages failed to parse or timed out and were skipped.",
    suggestedAction: "human_review",
  },
  budget_exceeded: {
    severity: "high",
    category: "truncation",
    summary: "Extraction exceeded the configured wall-clock time or memory limit.",
    suggestedAction: "increase_budget",
  },
  parser_crashed: {
    severity: "high",
    category: "unreadable",
    summary: "The isolated PDF parser child process terminated unexpectedly.",
    suggestedAction: "human_review",
  },
  render_downscaled: {
    severity: "info",
    category: "structure",
    summary: "Page render DPI was lowered to stay within the maximum pixel cap.",
    suggestedAction: "none",
  },
};

