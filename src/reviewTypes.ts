/**
 * Public types for deterministic PDF/OCR extraction review flags and fidelity scoring.
 *
 * Mirrors the shipped `sovereign-ooxml-text-extract` v0.3.0 review contract with
 * a PDF location variant and PDF/OCR flag codes.
 *
 * @packageDocumentation
 */

/** Bounding box in display space (PDF points, top-left origin, rounded to 0.01). */
export type BBox = readonly [x0: number, y0: number, x1: number, y1: number];

/** Bounds on the review scan and the size of the returned report. */
export interface ReviewLimits {
  /** Most sample locations kept per flag. Default: 5. */
  maxSamplesPerFlag?: number;
  /** Most flags returned. Default: 100; overflow is summarised in `review.omitted`. */
  maxFlags?: number;
}

/** Overall triage tier for an extraction. */
export type ReviewTier = "clean" | "review_recommended" | "review_required";

/** Severity of an individual review flag. */
export type ReviewSeverity = "info" | "warn" | "high";

/** High-level category describing why a flag was raised. */
export type ReviewCategory =
  | "unextracted-content"
  | "hidden-content"
  | "formula"
  | "structure"
  | "revisions"
  | "truncation"
  | "unreadable"
  | "anomaly";

/** Recommended downstream action for an agent or human reviewer. */
export type SuggestedAction =
  | "vision_pass"
  | "human_review"
  | "increase_budget"
  | "inspect_formulas"
  | "include_hidden"
  | "none";

/** PDF-specific location for a review flag. */
export interface PdfReviewLocation {
  /** Format discriminator. */
  format: "pdf";
  /** One-based page number, when scoped to a page. */
  page?: number;
  /** One-based line number on the page, when scoped to a line. */
  line?: number;
  /** Bounding box in display space (PDF points, top-left origin, rounded to 0.01). */
  bbox?: BBox;
  /** Extraction tier that produced the evidence. */
  tier?: 1 | 2 | 3;
  /** OCR confidence in permille (0-1000), when evidence came from OCR. */
  ocrConfidence?: number;
  /** Text provenance for the location. */
  source?: "native" | "ocr" | "native_ocr_layer";
}

/** Document-level package location for cross-extractor parity. */
export interface PackageReviewLocation {
  /** Format discriminator. */
  format: "package";
  /** Optional part identifier. */
  part?: string;
}

/** Where a review flag was observed inside the document. */
export type ReviewLocation = PdfReviewLocation | PackageReviewLocation;

/** Machine-readable code for every deterministic PDF/OCR review flag. */
export type PdfReviewFlagCode =
  | "input_unreadable"
  | "output_truncated"
  | "embedded_image"
  | "embedded_object"
  | "low_text_for_size"
  | "review_scan_incomplete"
  | "scanned_page"
  | "scanned_page_ocrd"
  | "image_region_text_possible"
  | "vector_text_page"
  | "ocr_text_layer_unverified"
  | "ocr_text_layer_mismatch"
  | "ocr_low_confidence"
  | "ocr_low_confidence_amount"
  | "ocr_unavailable"
  | "unmapped_glyphs"
  | "suspected_garbled_text"
  | "invisible_text"
  | "page_rotated"
  | "page_skewed"
  | "vertical_text"
  | "multi_column_layout"
  | "table_structure_uncertain"
  | "acroform_present"
  | "xfa_form"
  | "annotation_text_not_extracted"
  | "embedded_file"
  | "javascript_present"
  | "launch_action_present"
  | "incremental_updates"
  | "digital_signature_present"
  | "encrypted_permissions_only"
  | "page_limit_reached"
  | "page_skipped"
  | "budget_exceeded"
  | "parser_crashed"
  | "render_downscaled";

/** One deduplicated review signal within a scope (page or document). */
export interface ReviewFlag {
  /** Machine-readable flag code. */
  code: PdfReviewFlagCode;
  /** Severity of this flag. */
  severity: ReviewSeverity;
  /** Category of this flag. */
  category: ReviewCategory;
  /** Where it was first seen. */
  location: ReviewLocation;
  /** Up to `maxSamplesPerFlag` locations, in document order, including `location`. */
  samples: ReviewLocation[];
  /** How many occurrences were found in this scope. */
  count: number;
  /** Fixed English explanation for this code (never copied from the document). */
  summary: string;
  /** Recommended next step for an agent or reviewer. */
  suggestedAction: SuggestedAction;
}

/** Summary statistics attached to a PDF review report. */
export interface PdfReviewStats {
  /** Input file size in bytes. */
  inputBytes: number;
  /** Length of extracted text in UTF-16 code units. */
  textChars: number;
  /** Shared contract alias equal to `pagesRead`. */
  partsRead: number;
  /** Sum of decoded image bytes when known, 0 otherwise. */
  mediaBytes: number;
  /** Total page count declared by the PDF (or 1 for image input). */
  pagesTotal: number;
  /** Number of pages read during extraction. */
  pagesRead: number;
  /** Number of pages processed by Tier 2 OCR. */
  pagesOcrd: number;
  /** Total image regions found across read pages. */
  imagesFound: number;
}

/** Deterministic fidelity score, triage tier and structural review flags. */
export interface PdfReviewReport {
  /** Schema version of this report. */
  version: 1;
  /** Integer score from 0 to 100. */
  fidelityScore: number;
  /** Overall triage tier. */
  tier: ReviewTier;
  /** Sorted flags (high, warn, info; then code; then location), capped at `maxFlags`. */
  flags: ReviewFlag[];
  /** Flags dropped by `maxFlags`, counted by code. Empty object when nothing was dropped. */
  omitted: Partial<Record<PdfReviewFlagCode, number>>;
  /** True when the review scan itself was incomplete. */
  scanIncomplete: boolean;
  /** Summary statistics for the input and extraction. */
  stats: PdfReviewStats;
}
