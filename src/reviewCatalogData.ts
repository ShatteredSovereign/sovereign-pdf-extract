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
const FLAG_ROWS: readonly string[] = [
  "input_unreadable|high|unreadable|human_review|Input could not be read as a valid PDF document.",
  "unmapped_glyphs|warn|unreadable|vision_pass|Extracted text contains replacement, private-use or control characters indicating missing glyph maps.",
  "encrypted_permissions_only|info|unreadable|none|PDF is encrypted with an owner password only and opened with an empty user password.",
  "page_skipped|high|unreadable|human_review|One or more pages failed to parse or timed out and were skipped.",
  "parser_crashed|high|unreadable|human_review|The isolated PDF parser child process terminated unexpectedly.",
  "output_truncated|high|truncation|increase_budget|Extracted text was cut short by maxOutputChars.",
  "review_scan_incomplete|warn|truncation|human_review|Review scan did not complete for all pages.",
  "page_limit_reached|high|truncation|increase_budget|Extraction stopped because the document page count exceeded maxPages.",
  "budget_exceeded|high|truncation|increase_budget|Extraction exceeded the configured wall-clock time or memory limit.",
  "embedded_image|warn|unextracted-content|vision_pass|Page contains embedded image media whose visual content is not extracted as text.",
  "embedded_object|high|unextracted-content|human_review|Document contains embedded files or objects whose contents are not extracted.",
  "low_text_for_size|high|unextracted-content|vision_pass|Document produced very little text relative to its size or image content.",
  "scanned_page|high|unextracted-content|vision_pass|Page appears to be scanned with little or no native text and OCR was not run.",
  "image_region_text_possible|warn|unextracted-content|vision_pass|Native page contains an uncovered image region large enough to hold text.",
  "vector_text_page|high|unextracted-content|vision_pass|Page has many vector paths with minimal text and may contain outlined text.",
  "ocr_unavailable|warn|unextracted-content|vision_pass|Local OCR was needed for one or more pages but no offline OCR adapter was available.",
  "xfa_form|high|unextracted-content|human_review|Document contains an XFA form whose XML content is not executed or rendered.",
  "annotation_text_not_extracted|info|unextracted-content|none|Page contains text or stamp annotations whose contents are not included in body text.",
  "embedded_file|warn|unextracted-content|human_review|Document contains embedded file attachments whose contents are not extracted.",
  "scanned_page_ocrd|warn|anomaly|human_review|Scanned page was read via local OCR rather than native PDF text.",
  "ocr_text_layer_unverified|warn|anomaly|vision_pass|Page contains a hidden OCR text layer that was not independently verified.",
  "ocr_text_layer_mismatch|high|anomaly|human_review|Hidden PDF OCR layer disagrees with local OCR on an amount token.",
  "ocr_low_confidence|warn|anomaly|vision_pass|Local OCR line confidence fell below the review threshold.",
  "ocr_low_confidence_amount|high|anomaly|human_review|An amount token read by OCR fell below the high-confidence threshold.",
  "suspected_garbled_text|warn|anomaly|vision_pass|Extracted text shows statistical patterns of garbled or mis-encoded characters.",
  "javascript_present|warn|anomaly|human_review|Document declares JavaScript actions (disabled and never executed).",
  "launch_action_present|warn|anomaly|human_review|Document contains a Launch action or non-web unsafe URL target (never executed).",
  "invisible_text|warn|hidden-content|include_hidden|Page contains invisible text drawn with PDF rendering mode 3 or 7.",
  "page_rotated|info|structure|none|Page has a non-zero PDF rotation attribute normalized into display coordinates.",
  "page_skewed|info|structure|none|Scanned page shows skew angle above one degree.",
  "vertical_text|info|structure|none|Page contains vertical top-to-bottom text runs.",
  "multi_column_layout|info|structure|none|Page layout was split into columns so reading order is inferred.",
  "table_structure_uncertain|warn|structure|human_review|Detected tabular region has unstable column boundaries.",
  "acroform_present|info|structure|none|Document contains interactive AcroForm fields.",
  "render_downscaled|info|structure|none|Page render DPI was lowered to stay within the maximum pixel cap.",
  "incremental_updates|info|revisions|none|PDF contains multiple EOF/xref sections indicating incremental updates.",
  "digital_signature_present|info|revisions|none|Document contains digital signature fields (not cryptographically verified).",
];

function buildFlagCatalog(): Readonly<Record<PdfReviewFlagCode, CatalogEntry>> {
  const out: Record<string, CatalogEntry> = {};
  for (const row of FLAG_ROWS) {
    const [code = "", severity = "warn", category = "anomaly", suggestedAction = "human_review", summary = ""] = row.split("|");
    out[code] = {
      severity: severity as CatalogEntry["severity"],
      category: category as CatalogEntry["category"],
      suggestedAction: suggestedAction as CatalogEntry["suggestedAction"],
      summary,
    };
  }
  return out as Readonly<Record<PdfReviewFlagCode, CatalogEntry>>;
}

/** Constant metadata per flag code. Summaries are fixed English constants, never document text. */
export const FLAG_CATALOG: Readonly<Record<PdfReviewFlagCode, CatalogEntry>> = buildFlagCatalog();
