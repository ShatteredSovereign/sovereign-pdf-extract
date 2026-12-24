/**
 * Review limit resolution, fidelity scoring, and flag collection.
 *
 * @packageDocumentation
 */

import {
  DEFAULT_MAX_FLAGS,
  DEFAULT_MAX_SAMPLES_PER_FLAG,
  FLAG_CATALOG,
  REVIEW_PENALTIES,
  SEVERITY_RANK,
  UNREADABLE_SUMMARY,
  type ResolvedReviewLimits,
} from "./reviewCatalogData.js";
import type {
  PdfReviewFlagCode,
  PdfReviewReport,
  PdfReviewStats,
  ReviewFlag,
  ReviewLimits,
  ReviewLocation,
  ReviewSeverity,
  ReviewTier,
  SuggestedAction,
} from "./reviewTypes.js";

export {
  DEFAULT_MAX_FLAGS,
  DEFAULT_MAX_SAMPLES_PER_FLAG,
  FLAG_CATALOG,
  REVIEW_PENALTIES,
  UNREADABLE_SUMMARY,
  type ResolvedReviewLimits,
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
  const REVIEW_REQUIRED_SCORE = 60;
  const REVIEW_RECOMMENDED_SCORE = 90;
  if (scanIncomplete || score < REVIEW_REQUIRED_SCORE || flags.some((flag) => flag.severity === "high")) {
    return "review_required";
  }
  if (score < REVIEW_RECOMMENDED_SCORE || flags.some((flag) => flag.severity === "warn")) {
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

