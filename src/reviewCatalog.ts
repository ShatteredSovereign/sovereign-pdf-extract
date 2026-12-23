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

const SEVERITY_RANK: Readonly<Record<ReviewSeverity, number>> = {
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

function clampLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/** Resolve caller-supplied review limits with safe defaults. */
export function resolveReviewLimits(limits: ReviewLimits | undefined): ResolvedReviewLimits {
  return {
    maxSamplesPerFlag: clampLimit(limits?.maxSamplesPerFlag, DEFAULT_MAX_SAMPLES_PER_FLAG),
    maxFlags: clampLimit(limits?.maxFlags, DEFAULT_MAX_FLAGS),
  };
}

function locationKey(loc: ReviewLocation): string {
  if (loc.format === "package") return "pkg:" + (loc.part ?? "");
  const p = loc.page !== undefined ? String(loc.page).padStart(6, "0") : "000000";
  const l = loc.line !== undefined ? String(loc.line).padStart(6, "0") : "000000";
  return `pdf:${p}:${l}`;
}

function compareFlags(a: ReviewFlag, b: ReviewFlag): number {
  return (
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    a.code.localeCompare(b.code) ||
    locationKey(a.location).localeCompare(locationKey(b.location))
  );
}

/** Compute deterministic integer fidelity score from all detected flags. */
export function computeFidelityScore(flags: readonly ReviewFlag[]): number {
  const byCode = new Map<PdfReviewFlagCode, { severity: ReviewSeverity; count: number }>();
  for (const flag of flags) {
    const existing = byCode.get(flag.code);
    if (existing === undefined) {
      byCode.set(flag.code, { severity: flag.severity, count: flag.count });
    } else {
      existing.count += flag.count;
      if (SEVERITY_RANK[flag.severity] < SEVERITY_RANK[existing.severity]) {
        existing.severity = flag.severity;
      }
    }
  }
  let totalPenalty = 0;
  for (const { severity, count } of byCode.values()) {
    const rule = REVIEW_PENALTIES[severity];
    totalPenalty += Math.min(rule.cap, rule.first + rule.extra * Math.max(0, count - 1));
  }
  return Math.max(0, 100 - totalPenalty);
}

/** Compute triage tier from all detected flags, score and scan completeness. */
export function computeReviewTier(
  flags: readonly ReviewFlag[],
  score: number,
  scanIncomplete: boolean,
): ReviewTier {
  if (scanIncomplete || score < 60 || flags.some((flag) => flag.severity === "high")) {
    return "review_required";
  }
  if (score < 90 || flags.some((flag) => flag.severity === "warn")) {
    return "review_recommended";
  }
  return "clean";
}

/** Options for recording a flag occurrence into {@link ReviewCollector}. */
export interface AddFlagOptions {
  /** Number of occurrences to add (default 1). */
  readonly count?: number;
  /** Override default severity for this flag. */
  readonly severity?: ReviewSeverity;
  /** Override default fixed English summary. */
  readonly summary?: string;
  /** Override default suggested action. */
  readonly suggestedAction?: SuggestedAction;
  /** Explicit sample locations to append. */
  readonly samples?: readonly ReviewLocation[];
}

/** Collects, deduplicates, scores and caps review flags for one extraction. */
export class ReviewCollector {
  private readonly byKey = new Map<string, ReviewFlag>();
  private readonly limits: ResolvedReviewLimits;

  public constructor(limits: ResolvedReviewLimits) {
    this.limits = limits;
  }

  /** Record one or more occurrences of `code` in `scope`. */
  public add(
    code: PdfReviewFlagCode,
    scope: string,
    location: ReviewLocation,
    options: AddFlagOptions = {},
  ): void {
    const meta = FLAG_CATALOG[code];
    const severity = options.severity ?? meta.severity;
    const count = options.count ?? 1;
    const incomingSamples = options.samples ?? [location];
    const key = code + "\0" + scope;
    const existing = this.byKey.get(key);
    if (existing !== undefined) {
      existing.count += count;
      if (SEVERITY_RANK[severity] < SEVERITY_RANK[existing.severity]) {
        existing.severity = severity;
      }
      this.appendSamples(existing.samples, incomingSamples);
      return;
    }
    const samples: ReviewLocation[] = [];
    this.appendSamples(samples, incomingSamples);
    this.byKey.set(key, {
      code,
      severity,
      category: meta.category,
      location,
      samples,
      count,
      summary: options.summary ?? meta.summary,
      suggestedAction: options.suggestedAction ?? meta.suggestedAction,
    });
  }

  /** Raise the severity of all recorded flags with `code` to at least `severity`. */
  public promoteSeverity(code: PdfReviewFlagCode, severity: ReviewSeverity): void {
    for (const flag of this.byKey.values()) {
      if (flag.code === code && SEVERITY_RANK[severity] < SEVERITY_RANK[flag.severity]) {
        flag.severity = severity;
      }
    }
  }

  /** Return all currently collected flags (unsorted). */
  public getAllFlags(): readonly ReviewFlag[] {
    return [...this.byKey.values()];
  }

  /** Build the final sorted, capped and scored {@link PdfReviewReport}. */
  public build(stats: PdfReviewStats, scanIncomplete: boolean): PdfReviewReport {
    const all = [...this.byKey.values()].sort(compareFlags);
    const fidelityScore = computeFidelityScore(all);
    const tier = computeReviewTier(all, fidelityScore, scanIncomplete);
    const flags = all.slice(0, this.limits.maxFlags);
    const omitted: Partial<Record<PdfReviewFlagCode, number>> = {};
    for (const dropped of all.slice(this.limits.maxFlags)) {
      omitted[dropped.code] = (omitted[dropped.code] ?? 0) + 1;
    }
    return { version: 1, fidelityScore, tier, flags, omitted, scanIncomplete, stats };
  }

  private appendSamples(target: ReviewLocation[], incoming: readonly ReviewLocation[]): void {
    for (const sample of incoming) {
      if (target.length >= this.limits.maxSamplesPerFlag) break;
      target.push(sample);
    }
  }
}
