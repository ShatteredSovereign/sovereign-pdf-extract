import { describe, expect, it } from "vitest";
import {
  computeFidelityScore,
  computeReviewTier,
  FLAG_CATALOG,
  REVIEW_PENALTIES,
  ReviewCollector,
  resolveReviewLimits,
} from "../src/reviewCatalog.js";

describe("OOXML v0.3.0 review contract parity", () => {
  it("uses identical penalty weights and caps", () => {
    expect(REVIEW_PENALTIES).toEqual({
      high: { first: 40, extra: 5, cap: 60 },
      warn: { first: 12, extra: 2, cap: 24 },
      info: { first: 2, extra: 1, cap: 6 },
    });
  });

  it("scores occurrences across scopes by code with integer math and caps", () => {
    const collector = new ReviewCollector(resolveReviewLimits(undefined));
    // 1 warn flag -> 12 penalty -> score 88, tier review_recommended (matches OOXML sample.xlsx)
    collector.add("javascript_present", "doc", { format: "pdf", tier: 1 });
    const report = collector.build(
      {
        inputBytes: 9511,
        textChars: 128,
        partsRead: 1,
        mediaBytes: 0,
        pagesTotal: 1,
        pagesRead: 1,
        pagesOcrd: 0,
        imagesFound: 0,
      },
      false,
    );
    expect(report.version).toBe(1);
    expect(report.fidelityScore).toBe(88);
    expect(report.tier).toBe("review_recommended");
    expect(report.omitted).toEqual({});
    expect(report.scanIncomplete).toBe(false);
  });

  it("caps per-code penalties and floors score at 0", () => {
    const collector = new ReviewCollector(resolveReviewLimits(undefined));
    collector.add("scanned_page", "p1", { format: "pdf", page: 1 }, { count: 10 }); // cap 60
    collector.add("xfa_form", "doc", { format: "pdf" }, { count: 5 }); // cap 60
    const report = collector.build(
      { inputBytes: 100, textChars: 0, partsRead: 1, mediaBytes: 0, pagesTotal: 1, pagesRead: 1, pagesOcrd: 0, imagesFound: 1 },
      false,
    );
    expect(report.fidelityScore).toBe(0);
    expect(report.tier).toBe("review_required");
  });

  it("sorts deterministically (high, warn, info; then code; then location) and caps maxFlags", () => {
    const collector = new ReviewCollector(resolveReviewLimits({ maxFlags: 2, maxSamplesPerFlag: 2 }));
    collector.add("page_rotated", "p2", { format: "pdf", page: 2 });
    collector.add("page_rotated", "p1", { format: "pdf", page: 1 });
    collector.add("javascript_present", "doc", { format: "pdf" });
    collector.add("scanned_page", "p1", { format: "pdf", page: 1 });
    collector.add("scanned_page", "p1", { format: "pdf", page: 1, line: 2 });
    collector.add("scanned_page", "p1", { format: "pdf", page: 1, line: 3 });

    const report = collector.build(
      { inputBytes: 500, textChars: 50, partsRead: 2, mediaBytes: 0, pagesTotal: 2, pagesRead: 2, pagesOcrd: 0, imagesFound: 1 },
      false,
    );
    expect(report.flags.map((f) => f.code)).toEqual(["scanned_page", "javascript_present"]);
    expect(report.flags[0]!.samples).toHaveLength(2);
    expect(report.flags[0]!.count).toBe(3);
    expect(report.omitted).toEqual({ page_rotated: 2 });
    // Scoring includes omitted flags: scanned_page (40+5*2=50) + javascript_present (12) + page_rotated (2+1=3) = 65 -> 35
    expect(report.fidelityScore).toBe(35);
    expect(report.tier).toBe("review_required");
  });

  it("computes review_required when scanIncomplete is true even with 0 flags", () => {
    expect(computeFidelityScore([])).toBe(100);
    expect(computeReviewTier([], 100, false)).toBe("clean");
    expect(computeReviewTier([], 100, true)).toBe("review_required");
    expect(computeReviewTier([], 89, false)).toBe("review_recommended");
    expect(computeReviewTier([], 59, false)).toBe("review_required");
  });

  it("defines fixed English summaries for every catalog code", () => {
    for (const [code, entry] of Object.entries(FLAG_CATALOG)) {
      expect(entry.summary.length, code).toBeGreaterThan(10);
      expect(["high", "warn", "info"]).toContain(entry.severity);
    }
  });
});
