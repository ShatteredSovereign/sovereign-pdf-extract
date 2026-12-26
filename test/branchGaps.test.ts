/**
 * Branch-level tests for defensive paths that the main suites leave untested:
 * hostile adapter output, OCR/escalation failures, CLI exit codes, geometry
 * edge cases and review-flag bookkeeping. Each test asserts observable output.
 */
import { createCanvas } from "@napi-rs/canvas";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createCanvasRasterizer,
  createTesseractAdapter,
  verifyLocalTraineddata,
} from "../packages/ocr-tesseract/src/index.js";
import { cliMain } from "../src/cliMain.js";
import { sanitizeTerminalText } from "../src/extractCli.js";
import {
  buildEscalationItems,
  exportEscalationsToDir,
  renderEscalationCrops,
  runEscalationCallback,
} from "../src/escalation.js";
import { extractPdf } from "../src/index.js";
import type { EscalationItem, OcrAdapter, OcrLineResult, OcrRecognitionResult, RasterizedRegion, VisionCallback } from "../src/index.js";
import {
  bboxArea,
  bboxesOverlap,
  clampBBox,
  isAmountToken,
  parsePageSpec,
  rectToDisplayBBox,
  round2,
  unionBBoxes,
} from "../src/geometry.js";
import { buildPageLayout } from "../src/layout.js";
import type { Matrix6 } from "../src/geometry.js";
import { convertOcrLines, runPageOcr, runStandaloneImageOcr } from "../src/ocrMerge.js";
import { analyzeTextQuality, classifyPage } from "../src/pageClassifier.js";
import { classifyLoadError, inspectPageAnnotations } from "../src/pdfLoader.js";
import { readPngDimensions, runPreflight } from "../src/preflight.js";
import {
  computeFidelityScore,
  computeReviewTier,
  resolveReviewLimits,
  ReviewCollector,
} from "../src/reviewCatalog.js";
import { buildSandboxFailure } from "../src/sandbox.js";
import type { PdfLine } from "../src/types.js";
import type { FeedbackProcess } from "../src/feedbackSystem.js";
import {
  buildFinancialTablePdf,
  buildHostileActionsAndFormsPdf,
  buildNativeTextPdf,
  buildScannedPdf,
} from "./pdfFixtureBuilder.js";
import { TEST_FONT_FAMILY } from "./fixtures/fonts/registerTestFont.js";

let recognizeCalls = 0;
const renderCalls: { password?: string }[] = [];

const FLIP_Y: Matrix6 = [1, 0, 0, -1, 0, 792];

function renderTextPng(lines: readonly string[], width = 900, height = 450): { png: Uint8Array; rgb: Uint8Array } {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#000000";
  ctx.font = "36px " + TEST_FONT_FAMILY;
  lines.forEach((line, idx) => {
    ctx.fillText(line, 40, 80 + idx * 70);
  });
  const imgData = ctx.getImageData(0, 0, width, height).data;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < imgData.length; i += 4, j += 3) {
    rgb[j] = imgData[i]!;
    rgb[j + 1] = imgData[i + 1]!;
    rgb[j + 2] = imgData[i + 2]!;
  }
  return { png: new Uint8Array(canvas.toBuffer("image/png")), rgb };
}

function mockAdapter(
  lines: readonly OcrLineResult[],
  extra: { skewDegrees?: number; downscaled?: boolean; renderFails?: boolean } = {},
): OcrAdapter {
  return {
    id: "mock-ocr",
    version: "0.0.1",
    offline: true,
    rasterizer: {
      renderPage: (input): Promise<RasterizedRegion> => {
        renderCalls.push(input);
        if (extra.renderFails) return Promise.reject(new Error("render failed"));
        return Promise.resolve({
          png: new Uint8Array([1, 2, 3]),
          dpi: 200,
          downscaled: extra.downscaled ?? false,
          widthPx: 100,
          heightPx: 100,
        });
      },
    },
    recognize: (): Promise<OcrRecognitionResult> => {
      recognizeCalls += 1;
      return Promise.resolve({
        lines: [...lines],
        ...(extra.skewDegrees !== undefined ? { skewDegrees: extra.skewDegrees } : {}),
      });
    },
  };
}

function makeIo(): { out: (t: string) => void; err: (t: string) => void; stdout: () => string; stderr: () => string } {
  let o = "";
  let e = "";
  return {
    out: (t: string): void => {
      o += t;
    },
    err: (t: string): void => {
      e += t;
    },
    stdout: (): string => o,
    stderr: (): string => e,
  };
}

const fakeProc = {
  stdin: new PassThrough(),
  stdout: { isTTY: false, write: (): boolean => true },
  stderr: { isTTY: false, write: (): boolean => true },
  env: {},
  platform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  home: "/tmp",
  cwd: "/tmp",
  spawn: (): never => {
    throw new Error("not used");
  },
} as unknown as FeedbackProcess;

const pkg = { name: "sovereign-pdf-extract", version: "0.1.0" };

function nativeLine(line: number, text: string, bbox: [number, number, number, number]): PdfLine {
  return { line, text, bbox, source: "native", tier: 1 };
}

describe("geometry and page-spec edges", () => {
  it("maps non-finite coordinates to 0 and clamps boxes that extend past the page", () => {
    expect(round2(Number.NaN)).toBe(0);
    expect(round2(Number.POSITIVE_INFINITY)).toBe(0);
    expect(round2(12.3456)).toBe(12.35);
    expect(clampBBox([-10, -5, 700, 900], 612, 792)).toEqual([0, 0, 612, 792]);
    // Reversed corners are normalized instead of producing a negative-area box.
    expect(clampBBox([100, 100, 50, 40], 612, 792)).toEqual([50, 40, 100, 100]);
    expect(bboxArea([100, 100, 50, 40])).toBe(0);
  });

  it("treats zero-area boxes as non-overlapping and unions rotated rectangles", () => {
    expect(bboxesOverlap([0, 0, 0, 10], [0, 0, 10, 10])).toBe(false);
    expect(bboxesOverlap([0, 0, 10, 10], [20, 20, 30, 30])).toBe(false);
    expect(bboxesOverlap([0, 0, 10, 10], [5, 5, 15, 15])).toBe(true);
    expect(unionBBoxes([[5, 5, 10, 10], [0, 8, 7, 20]])).toEqual([0, 5, 10, 20]);
    const rotated = rectToDisplayBBox([0, 1, -1, 0, 792, 0], [10, 20, 30, 40], { width: 792, height: 612 });
    expect(rotated[0]).toBeLessThan(rotated[2]);
    expect(rotated[1]).toBeLessThan(rotated[3]);
  });

  it("rejects empty amount tokens and out-of-range page numbers", () => {
    expect(isAmountToken("   ")).toBe(false);
    expect(isAmountToken("1,234.50-")).toBe(true);
    expect(() => parsePageSpec("0")).toThrow(/Invalid page number/);
    expect(() => parsePageSpec("1000001")).toThrow(/Invalid page number/);
    expect(() => parsePageSpec("0-3")).toThrow(/Invalid page range/);
    expect(() => parsePageSpec("1-1000001")).toThrow(/Invalid page range/);
    expect(() => parsePageSpec(",,")).toThrow(/Empty page specification/);
    expect(parsePageSpec(" 2 , 1-2 ")).toEqual([1, 2]);
  });
});

describe("terminal sanitizing", () => {
  it("escapes every C0/C1 control and every bidi override or isolate, keeping normal text", () => {
    const input = "a\u0000b\u001fc\u007fd\u009fe\u202af\u202eg\u2066h\u2069i\tj";
    const out = sanitizeTerminalText(input);
    for (const seq of ["\\u0000", "\\u001f", "\\u007f", "\\u009f", "\\u202a", "\\u202e", "\\u2066", "\\u2069"]) {
      expect(out).toContain(seq);
    }
    expect(out.startsWith("a")).toBe(true);
    expect(out.endsWith("i\\u0009j")).toBe(true);
    expect(sanitizeTerminalText("plain name.pdf")).toBe("plain name.pdf");
  });
});

describe("layout construction from synthetic text items", () => {
  it("returns an empty layout for pages with no usable text items", () => {
    const layout = buildPageLayout([{ type: "beginMarkedContent" }, null, { str: "   ", transform: [1, 0, 0, 1, 0, 0] }], FLIP_Y, { width: 612, height: 792 }, []);
    expect(layout.lines).toEqual([]);
    expect(layout.tables).toEqual([]);
    expect(layout.isMultiColumn).toBe(false);
  });

  it("falls back to transform scale when item width/height are zero and marks vertical runs", () => {
    const items = [
      { str: "Scaled", dir: "ltr", transform: [10, 0, 0, 10, 50, 700], width: 0, height: 0 },
      { str: "Vertical", dir: "ttb", transform: [0, 10, -10, 0, 500, 600], width: 10, height: 60 },
      { str: "", dir: "ltr", transform: [], width: 0, height: 0 },
    ];
    const layout = buildPageLayout(items, FLIP_Y, { width: 612, height: 792 }, []);
    expect(layout.hasVerticalText).toBe(true);
    expect(layout.lines.map((l) => l.text).sort()).toEqual(["Scaled", "Vertical"]);
    const scaled = layout.lines.find((l) => l.text === "Scaled")!;
    expect(scaled.bbox[2] - scaled.bbox[0]).toBeGreaterThan(0);
    expect(scaled.bbox[3] - scaled.bbox[1]).toBeGreaterThan(0);
  });

  it("joins nearby runs with a space, keeps existing spaces, and separates wide gaps with tabs", () => {
    const items = [
      { str: "Hello", dir: "ltr", transform: [12, 0, 0, 12, 50, 700], width: 30, height: 12 },
      { str: "World", dir: "ltr", transform: [12, 0, 0, 12, 84, 700], width: 32, height: 12 },
      { str: " there", dir: "ltr", transform: [12, 0, 0, 12, 120, 700], width: 30, height: 12 },
      { str: "Far", dir: "ltr", transform: [12, 0, 0, 12, 300, 700], width: 20, height: 12 },
      { str: "Tight", dir: "ltr", transform: [12, 0, 0, 12, 50, 680], width: 30, height: 12 },
      { str: "Next", dir: "ltr", transform: [12, 0, 0, 12, 80.5, 680], width: 25, height: 12 },
    ];
    const layout = buildPageLayout(items, FLIP_Y, { width: 612, height: 792 }, []);
    expect(layout.lines[0]!.text).toBe("Hello World there\tFar");
    expect(layout.lines[1]!.text).toBe("TightNext");
  });

  it("marks lines invisible when they overlap an invisible-text region and counts invisible characters", () => {
    const items = [
      { str: "Visible line", dir: "ltr", transform: [12, 0, 0, 12, 50, 700], width: 60, height: 12 },
      { str: "Shadow attack text", dir: "ltr", transform: [12, 0, 0, 12, 50, 650], width: 100, height: 12 },
    ];
    // Display y for baseline 650 is 792-650 = 142; cover that band.
    const layout = buildPageLayout(items, FLIP_Y, { width: 612, height: 792 }, [[40, 125, 200, 150]]);
    const shadow = layout.lines.find((l) => l.text === "Shadow attack text")!;
    expect(shadow.invisible).toBe(true);
    expect(layout.lines.find((l) => l.text === "Visible line")!.invisible).toBeUndefined();
    expect(layout.invisibleChars).toBe("Shadowattacktext".length);
  });

  it("flags table structure as uncertain when consecutive amount rows have very different column counts", () => {
    const row = (y: number, cells: readonly (readonly [string, number])[]): { str: string; dir: string; transform: number[]; width: number; height: number }[] =>
      cells.map(([text, x]) => ({ str: text, dir: "ltr", transform: [12, 0, 0, 12, x, y], width: text.length * 6, height: 12 }));
    const items = [
      ...row(700, [["A", 50], ["1.00", 300], ["2.00", 450]]),
      ...row(680, [["B", 50], ["3.00", 200], ["4.00", 300], ["5.00", 380], ["6.00", 450]]),
      ...row(660, [["C", 50], ["7.00", 300], ["8.00", 450]]),
      ...row(640, [["D", 50], ["9.00", 150], ["9.50", 230], ["9.75", 310], ["9.90", 380], ["9.99", 450]]),
    ];
    const layout = buildPageLayout(items, FLIP_Y, { width: 612, height: 792 }, []);
    expect(layout.tables.length).toBe(1);
    expect(layout.tableStructureUncertain).toBe(true);
  });
});

describe("page classification heuristics", () => {
  it("counts replacement, private-use and control characters but not tab/newline", () => {
    const lines = [
      nativeLine(1, "ok\ttext\n", [0, 0, 10, 10]),
      nativeLine(2, "\uFFFD\uE000\u{F0001}\u0001\u0085", [0, 20, 10, 30]),
    ];
    const q = analyzeTextQuality(lines, 20);
    expect(q.unmappedCount).toBe(5);
    expect(q.unmappedLines).toHaveLength(1);
    expect(q.unmappedHigh).toBe(true);
  });

  it("reports no unmapped ratio for an empty page and detects symbol-only garbled text", () => {
    expect(analyzeTextQuality([], 0).unmappedRatio).toBe(0);
    const garbled = [
      nativeLine(1, "@@## $$$$ %%%% ^^^^ &&&& ****", [0, 0, 100, 10]),
      nativeLine(2, "!!!! ???? ~~~~ ++++ ==== <<<<", [0, 20, 100, 30]),
    ];
    expect(analyzeTextQuality(garbled, 48).suspectedGarbled).toBe(true);
    expect(analyzeTextQuality([nativeLine(1, "@@## $$$$", [0, 0, 10, 10])], 9).suspectedGarbled).toBe(false);
  });

  it("classifies vector-text pages and ignores tiny or text-covered images", () => {
    const vector = classifyPage({ lines: [], images: [], imageAreaRatio: 0, vectorCount: 250, invisibleChars: 0 });
    expect(vector.kind).toBe("vector_text");
    expect(vector.needsOcr).toBe(true);

    const empty = classifyPage({ lines: [], images: [], imageAreaRatio: 0, vectorCount: 0, invisibleChars: 0 });
    expect(empty.kind).toBe("empty");
    expect(empty.needsOcr).toBe(false);

    const native = [nativeLine(1, "A sufficiently long native text line for classification purposes here.", [50, 50, 500, 62])];
    const tiny = classifyPage({
      lines: native,
      images: [
        { bbox: [50, 400, 80, 410], areaRatio: 0.001 },
        { bbox: [50, 50, 500, 62], areaRatio: 0.1 },
      ],
      imageAreaRatio: 0.1,
      vectorCount: 0,
      invisibleChars: 0,
    });
    expect(tiny.kind).toBe("native");
    expect(tiny.uncoveredImages).toHaveLength(0);
  });
});

describe("preflight and loader error mapping", () => {
  it("detects JPEG and both TIFF byte orders, and ignores truncated signatures", () => {
    expect(runPreflight(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])).imageFormat).toBe("jpeg");
    expect(runPreflight(new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08])).imageFormat).toBe("tiff");
    expect(runPreflight(new Uint8Array([0x4d, 0x4d, 0x00, 0x2a, 0x00])).imageFormat).toBe("tiff");
    expect(runPreflight(new Uint8Array([0x89, 0x50])).kind).toBe("unknown");
    expect(runPreflight(new Uint8Array(0)).kind).toBe("unknown");
  });

  it("rejects PNG headers that are truncated or declare a zero dimension", () => {
    const png = renderTextPng(["x"], 100, 50).png;
    expect(readPngDimensions(png)).toEqual({ width: 100, height: 50 });
    expect(readPngDimensions(png.subarray(0, 20))).toBeNull();
    const zeroWidth = new Uint8Array(png.subarray(0, 24));
    zeroWidth.set([0, 0, 0, 0], 16);
    expect(readPngDimensions(zeroWidth)).toBeNull();
    const zeroHeight = new Uint8Array(png.subarray(0, 24));
    zeroHeight.set([0, 0, 0, 0], 20);
    expect(readPngDimensions(zeroHeight)).toBeNull();
  });

  it("maps password errors to encrypted and everything else to invalid-pdf", () => {
    expect(classifyLoadError(Object.assign(new Error("No password given"), { name: "PasswordException" }))).toBe("encrypted");
    expect(classifyLoadError({ message: "Incorrect Password" })).toBe("encrypted");
    expect(classifyLoadError({ name: "InvalidPDFException" })).toBe("invalid-pdf");
    expect(classifyLoadError({ name: 5, message: 7 })).toBe("invalid-pdf");
    expect(classifyLoadError(null)).toBe("invalid-pdf");
    expect(classifyLoadError("string error")).toBe("invalid-pdf");
  });

  it("ignores non-object annotation entries returned by pdfjs", async () => {
    const page = { getAnnotations: (): Promise<unknown[]> => Promise.resolve([null, "junk", 42, { subtype: "Text", contents: "note" }]) };
    const findings = await inspectPageAnnotations(page as never);
    expect(findings.textAnnotationCount).toBe(1);
    expect(findings.fileAttachmentCount).toBe(0);
  });
});

describe("review flag bookkeeping", () => {
  const stats = { inputBytes: 1, textChars: 1, partsRead: 1, mediaBytes: 0, pagesTotal: 1, pagesRead: 1, pagesOcrd: 0, imagesFound: 0 };

  it("falls back to defaults for non-finite limits and floors negative limits at zero", () => {
    const defaults = resolveReviewLimits(undefined);
    expect(resolveReviewLimits({ maxFlags: Number.NaN, maxSamplesPerFlag: Number.POSITIVE_INFINITY })).toEqual(defaults);
    expect(resolveReviewLimits({ maxFlags: -3, maxSamplesPerFlag: 2.9 })).toEqual({ maxFlags: 0, maxSamplesPerFlag: 2 });
  });

  it("merges repeated flags, keeps the higher severity, caps samples and counts omitted flags", () => {
    const collector = new ReviewCollector({ maxFlags: 1, maxSamplesPerFlag: 1 });
    collector.add("invisible_text", "p1", { format: "pdf", page: 1, tier: 1 });
    collector.add("invisible_text", "p1", { format: "pdf", page: 1, line: 2, tier: 1 }, { severity: "high", count: 2 });
    collector.add("page_rotated", "p2", { format: "pdf", page: 2, tier: 1 });
    collector.promoteSeverity("page_rotated", "warn");
    collector.promoteSeverity("page_rotated", "info");
    const flags = collector.getAllFlags();
    const invisible = flags.find((f) => f.code === "invisible_text")!;
    expect(invisible.count).toBe(3);
    expect(invisible.severity).toBe("high");
    expect(invisible.samples).toHaveLength(1);
    expect(flags.find((f) => f.code === "page_rotated")!.severity).toBe("warn");

    const report = collector.build(stats, false);
    expect(report.flags).toHaveLength(1);
    expect(report.flags[0]!.code).toBe("invisible_text");
    expect(report.omitted).toEqual({ page_rotated: 1 });
    expect(report.tier).toBe("review_required");
  });

  it("scores repeated flags of one code by the worst severity seen", () => {
    const base = { category: "structure" as const, location: { format: "pdf" as const, tier: 1 as const }, samples: [], summary: "", suggestedAction: "none" as const };
    const low = { ...base, code: "page_rotated" as const, severity: "info" as const, count: 1 };
    const high = { ...base, code: "page_rotated" as const, severity: "warn" as const, count: 1 };
    const scoreLowThenHigh = computeFidelityScore([low, high]);
    expect(scoreLowThenHigh).toBe(computeFidelityScore([high, low]));
    expect(scoreLowThenHigh).toBeLessThan(computeFidelityScore([low, low]));
    expect(computeReviewTier([], 100, true)).toBe("review_required");
    expect(computeReviewTier([], 95, false)).toBe("clean");
    expect(computeReviewTier([], 80, false)).toBe("review_recommended");
  });

  it("builds sandbox failure results with and without a review report", () => {
    const plain = buildSandboxFailure(100, "parser_crashed", {});
    expect(plain.review).toBeUndefined();
    expect(plain.truncated).toBe(false);
    expect(plain.emptyReason).toBe("invalid-pdf");
    const reviewed = buildSandboxFailure(100, "budget_exceeded", { review: true });
    expect(reviewed.truncated).toBe(true);
    expect(reviewed.review?.flags[0]!.code).toBe("budget_exceeded");
    expect(reviewed.review?.scanIncomplete).toBe(true);
  });
});

describe("OCR line conversion and merge edge cases", () => {
  const thresholds = { lineConfidencePermille: 800, amountConfidencePermille: 900 };

  it("drops blank OCR lines and blank words, and clamps non-finite or out-of-range confidences", () => {
    const lines = convertOcrLines(
      [
        { text: "   ", bboxPx: [0, 0, 10, 10], confidence: 0.9 },
        {
          text: " Total ",
          bboxPx: [10, 10, 100, 30],
          confidence: Number.NaN,
          words: [
            { text: "  ", bboxPx: [10, 10, 20, 30], confidence: 0.5 },
            { text: "Total", bboxPx: [10, 10, 100, 30], confidence: 1.7 },
          ],
        },
        {
          text: "Blank words only",
          bboxPx: [10, 40, 100, 60],
          confidence: -0.4,
          words: [{ text: " ", bboxPx: [10, 40, 20, 60], confidence: 0.5 }],
        },
      ],
      0,
      [0, 0, 612, 792],
      { width: 612, height: 792, startLineNumber: 1 },
    );
    expect(lines.map((l) => l.text)).toEqual(["Total", "Blank words only"]);
    expect(lines[0]!.line).toBe(1);
    expect(lines[1]!.line).toBe(2);
    expect(lines[0]!.ocrConfidence).toBe(0);
    expect(lines[0]!.words).toHaveLength(1);
    expect(lines[0]!.words![0]!.ocrConfidence).toBe(1000);
    expect(lines[1]!.ocrConfidence).toBe(0);
    expect(lines[1]!.words).toBeUndefined();
  });

  it("skips pages that do not need OCR without calling the adapter", async () => {
    const adapter = mockAdapter([]);
    const callsBefore = recognizeCalls;
    const collector = new ReviewCollector(resolveReviewLimits(undefined));
    const classification = classifyPage({ lines: [nativeLine(1, "x".repeat(60), [0, 0, 100, 10])], images: [], imageAreaRatio: 0, vectorCount: 0, invisibleChars: 0 });
    expect(classification.needsOcr).toBe(false);
    const page = { page: 1, width: 612, height: 792, rotate: 0 as const, kind: classification.kind, lines: [], images: [] };
    const res = await runPageOcr({
      pdfBytes: new Uint8Array(),
      page,
      classification,
      adapter,
      dpi: 300,
      languages: ["eng"],
      maxRenderPixels: 1_000_000,
      collector,
      thresholds,
    });
    expect(res).toEqual({ ran: false, regionsOcrd: 0, escalationSeeds: [] });
    expect(recognizeCalls).toBe(callsBefore);
  });

  it("seeds tier-1 escalations for unmapped-glyph lines when OCR has nothing else to read", async () => {
    const adapter = mockAdapter([]);
    const callsBefore = recognizeCalls;
    const collector = new ReviewCollector(resolveReviewLimits(undefined));
    const bad = nativeLine(1, "Broken " + "\uFFFD".repeat(12) + " glyphs", [50, 100, 400, 112]);
    const classification = classifyPage({ lines: [bad, nativeLine(2, "y".repeat(60), [50, 120, 400, 132])], images: [], imageAreaRatio: 0, vectorCount: 0, invisibleChars: 0 });
    expect(classification.quality.unmappedHigh).toBe(true);
    expect(classification.needsOcr).toBe(true);
    const page = { page: 3, width: 612, height: 792, rotate: 0 as const, kind: classification.kind, lines: [bad], images: [] };
    const res = await runPageOcr({
      pdfBytes: new Uint8Array(),
      page,
      classification,
      adapter,
      dpi: 300,
      languages: ["eng"],
      maxRenderPixels: 1_000_000,
      collector,
      thresholds,
    });
    expect(res.ran).toBe(false);
    expect(res.escalationSeeds).toEqual([{ page: 3, bbox: bad.bbox, code: "unmapped_glyphs", tier: 1, text: bad.text }]);
    expect(recognizeCalls).toBe(callsBefore);
  });

  it("flags skew and low-confidence amounts on standalone images", async () => {
    const collector = new ReviewCollector(resolveReviewLimits(undefined));
    const adapter = mockAdapter(
      [
        {
          text: "TOTAL $12.00",
          bboxPx: [0, 0, 200, 40],
          confidence: 0.95,
          words: [
            { text: "TOTAL", bboxPx: [0, 0, 90, 40], confidence: 0.97 },
            { text: "$12.00", bboxPx: [100, 0, 200, 40], confidence: 0.6 },
          ],
        },
      ],
      { skewDegrees: -3 },
    );
    const res = await runStandaloneImageOcr({
      imageBytes: new Uint8Array([1]),
      widthPts: 612,
      heightPts: 792,
      dpi: 300,
      languages: ["eng"],
      adapter,
      collector,
      thresholds,
    });
    expect(res.ran).toBe(true);
    const codes = collector.getAllFlags().map((f) => f.code);
    expect(codes).toContain("page_skewed");
    expect(codes).toContain("ocr_low_confidence_amount");
    expect(codes).not.toContain("ocr_low_confidence");
    expect(res.seeds.map((s) => s.code)).toEqual(["ocr_low_confidence_amount"]);
  });
});

describe("Tier 2 merge through extractPdf with hostile adapter output", () => {
  it("keeps the scanned page flagged and reports ocr_unavailable when whole-page rendering fails", async () => {
    const receipt = renderTextPng(["SCANNED PAGE"]);
    const scanned = buildScannedPdf(receipt.rgb, 900, 450);
    const res = await extractPdf(scanned, { review: true, ocr: mockAdapter([], { renderFails: true }) });
    expect(res.review?.flags.some((f) => f.code === "ocr_unavailable")).toBe(true);
    expect(res.ocr).toBeUndefined();
  });

  it("does not flag a mismatch when the hidden OCR layer and fresh OCR agree on amounts", async () => {
    const receipt = renderTextPng(["TOTAL $900.00"]);
    const layer = buildScannedPdf(receipt.rgb, 900, 450, [{ text: "TOTAL $900.00", x: 40, y: 700, size: 18 }]);
    const adapter = mockAdapter([{ text: "TOTAL $900.00", bboxPx: [40, 140, 400, 210], confidence: 0.97 }]);
    const res = await extractPdf(layer, { review: true, ocr: adapter, password: "unused" });
    expect(res.pages[0]!.kind).toBe("ocr_layer");
    expect(res.pages[0]!.lines.every((l) => l.source === "native_ocr_layer")).toBe(true);
    expect(res.review?.flags.some((f) => f.code === "ocr_text_layer_mismatch")).toBe(false);
  });

  it("flags a mismatch when the OCR layer has a different number of amounts than fresh OCR", async () => {
    const receipt = renderTextPng(["TOTAL $900.00"]);
    const layer = buildScannedPdf(receipt.rgb, 900, 450, [{ text: "TOTAL $900.00 $5.00", x: 40, y: 700, size: 18 }]);
    const adapter = mockAdapter([{ text: "TOTAL $900.00", bboxPx: [0, 0, 3000, 2000], confidence: 0.97 }]);
    const res = await extractPdf(layer, { review: true, ocr: adapter });
    expect(res.review?.flags.some((f) => f.code === "ocr_text_layer_mismatch")).toBe(true);
  });

  it("keeps escalation items without PNG crops when crop rendering fails, and passes passwords to the rasterizer", async () => {
    const receipt = renderTextPng(["SCANNED"]);
    const scanned = buildScannedPdf(receipt.rgb, 900, 450);
    const tier1 = await extractPdf(scanned, { review: true });
    expect(tier1.escalations?.length).toBe(1);

    const failing = mockAdapter([], { renderFails: true });
    const items = tier1.escalations!.map((i) => ({ ...i }));
    await renderEscalationCrops({ items, pdfBytes: scanned, isStandaloneImage: false, rasterizer: failing.rasterizer!, dpi: 200, maxRenderPixels: 1_000_000, password: "pw" });
    expect(items[0]!.crop?.png).toBeUndefined();
    expect(renderCalls.at(-1)?.password).toBe("pw");

    const ok = mockAdapter([]);
    const items2 = tier1.escalations!.map((i) => ({ ...i }));
    await renderEscalationCrops({ items: items2, pdfBytes: scanned, isStandaloneImage: false, rasterizer: ok.rasterizer!, dpi: 200, maxRenderPixels: 1_000_000 });
    expect(items2[0]!.crop?.png).toEqual(new Uint8Array([1, 2, 3]));

    const noRaster = tier1.escalations!.map((i) => ({ ...i }));
    await renderEscalationCrops({ items: noRaster, pdfBytes: scanned, isStandaloneImage: false, dpi: 200, maxRenderPixels: 1_000_000 });
    expect(noRaster[0]!.crop?.png).toBeUndefined();
  });

  it("deduplicates identical escalation seeds and carries OCR confidence", () => {
    const seed = { page: 1, bbox: [0, 0, 10, 10] as const, code: "ocr_low_confidence" as const, tier: 2 as const, text: "x", ocrConfidence: 500 };
    const items = buildEscalationItems("a".repeat(64), [seed, { ...seed }, { page: 2, bbox: seed.bbox, code: seed.code, tier: seed.tier, text: seed.text }], 300);
    expect(items).toHaveLength(2);
    expect(items[0]!.ocrConfidence).toBe(500);
    expect(items[1]!.ocrConfidence).toBeUndefined();
    expect(items[0]!.id).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("Tier 3 callback and export edge cases", () => {
  function item(id: string, extra: Partial<EscalationItem> = {}): EscalationItem {
    return { id, page: 1, bbox: [0, 0, 10, 10], code: "scanned_page", tier: 1, text: "", suggestedAction: "vision_pass", crop: { dpi: 300 }, ...extra };
  }

  it("leaves items unresolved when the callback rejects or times out, and omits non-finite confidence", async () => {
    const rejecting: VisionCallback = () => Promise.reject(new Error("vlm down"));
    const a = [item("0000000000000001")];
    await runEscalationCallback(a, rejecting, 1000);
    expect(a[0]!.resolution).toBeUndefined();

    const hanging: VisionCallback = () => new Promise(() => undefined);
    const b = [item("0000000000000002")];
    await runEscalationCallback(b, hanging, 20);
    expect(b[0]!.resolution).toBeUndefined();

    const nanConfidence: VisionCallback = (_i, png) => {
      expect(png.byteLength).toBe(0);
      return Promise.resolve({ text: "read", reader: "r", confidence: Number.NaN });
    };
    const c = [item("0000000000000003")];
    await runEscalationCallback(c, nanConfidence, 1000);
    expect(c[0]!.resolution).toEqual({ kind: "agent_read", text: "read", reader: "r" });
  });

  it("refuses invalid ids, skips crops without PNG bytes, and refuses symlinked manifest or crop targets", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-esc-edges-"));
    try {
      await expect(exportEscalationsToDir(join(tmp, "bad"), [item("../../evil-path-id")])).rejects.toThrow(/Invalid escalation ID/);

      const noPngDir = join(tmp, "nopng");
      const manifestPath = await exportEscalationsToDir(noPngDir, [
        item("00000000000000aa", { ocrConfidence: 700 }),
        item("00000000000000bb", { crop: { png: new Uint8Array(0), dpi: 300 } }),
      ]);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { count: number; items: Record<string, unknown>[] };
      expect(manifest.count).toBe(2);
      expect(manifest.items[0]!["ocrConfidence"]).toBe(700);
      expect(manifest.items[0]!["crop"]).toBeUndefined();
      expect(existsSync(join(noPngDir, "00000000000000aa.png"))).toBe(false);

      const linkManifestDir = join(tmp, "linkmanifest");
      mkdirSync(linkManifestDir);
      writeFileSync(join(tmp, "elsewhere.json"), "{}");
      symlinkSync(join(tmp, "elsewhere.json"), join(linkManifestDir, "manifest.json"));
      await expect(exportEscalationsToDir(linkManifestDir, [])).rejects.toThrow(/symlink/i);
      expect(readFileSync(join(tmp, "elsewhere.json"), "utf8")).toBe("{}");

      const linkCropDir = join(tmp, "linkcrop");
      mkdirSync(linkCropDir);
      symlinkSync(join(tmp, "elsewhere.json"), join(linkCropDir, "00000000000000cc.png"));
      await expect(
        exportEscalationsToDir(linkCropDir, [item("00000000000000cc", { crop: { png: new Uint8Array([137, 80]), dpi: 300 } })]),
      ).rejects.toThrow(/symlink/i);
      expect(readFileSync(join(tmp, "elsewhere.json"), "utf8")).toBe("{}");

      const fileAsDir = join(tmp, "file-not-dir");
      writeFileSync(fileAsDir, "x");
      await expect(exportEscalationsToDir(fileAsDir, [])).rejects.toThrow();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("extract CLI exit codes and output modes", () => {
  it("returns 2 with usage for bad arguments and prints help for extract -h", async () => {
    const bad = makeIo();
    expect(await cliMain(["extract", "--bogus"], pkg, bad, fakeProc)).toBe(2);
    expect(bad.stderr()).toContain("Unknown option: --bogus");
    expect(bad.stderr()).toContain("Usage:");
    const help = makeIo();
    expect(await cliMain(["extract", "-h"], pkg, help, fakeProc)).toBe(0);
    expect(help.stdout()).toContain("--password-stdin");
  });

  it("escapes control characters in parser error messages", async () => {
    const io = makeIo();
    expect(await cliMain(["extract", "a.pdf", "--\u001b[31m"], pkg, io, fakeProc)).toBe(2);
    expect(io.stderr()).not.toContain("\u001b");
    expect(io.stderr()).toContain("\\u001b");
  });

  it("runs through the isolated child by default and reports plain text output", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-iso-"));
    try {
      const p = join(tmp, "clean.pdf");
      writeFileSync(p, buildFinancialTablePdf());
      const io = makeIo();
      expect(await cliMain(["extract", p], pkg, io, fakeProc)).toBe(0);
      expect(io.stdout()).toContain("Net Income");
      expect(io.stderr()).toBe("");

      const review = makeIo();
      expect(await cliMain(["extract", p, "--review", "--max-pages", "5", "--timeout-ms", "60000", "--memory-mb", "512", "--pages", "1"], pkg, review, fakeProc)).toBe(0);
      expect(review.stderr()).toMatch(/^review: score \d+, clean, 0 flags\n$/);

      const json = makeIo();
      expect(await cliMain(["extract", p, "--json"], pkg, json, fakeProc)).toBe(0);
      const parsed = JSON.parse(json.stdout()) as Record<string, unknown>;
      expect(parsed["pages"]).toBeUndefined();
      expect(parsed["review"]).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns 1 for non-PDF input and encrypted PDFs, and reports unreadable directories", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-bad-"));
    try {
      const txt = join(tmp, "notes.txt");
      writeFileSync(txt, "just some text, not a pdf");
      const io = makeIo();
      expect(await cliMain(["extract", txt, "--json", "--no-isolate"], pkg, io, fakeProc)).toBe(1);
      expect((JSON.parse(io.stdout()) as { emptyReason: string }).emptyReason).toBe("not-a-pdf");

      const enc = join(tmp, "enc.pdf");
      writeFileSync(enc, readFileSync(new URL("./fixtures/encrypted/enc-user.pdf", import.meta.url)));
      const ioEnc = makeIo();
      expect(await cliMain(["extract", enc, "--no-isolate"], pkg, ioEnc, fakeProc)).toBe(1);

      const dir = makeIo();
      expect(await cliMain(["extract", tmp, "--no-isolate"], pkg, dir, fakeProc)).toBe(1);
      expect(dir.stderr()).toContain("Could not read input file");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns 1 when the isolated child exceeds its budget", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-budget-"));
    try {
      const { buildFlateBombPdf } = await import("./pdfFixtureBuilder.js");
      const p = join(tmp, "bomb.pdf");
      writeFileSync(p, buildFlateBombPdf(180 * 1024 * 1024));
      const io = makeIo();
      expect(await cliMain(["extract", p, "--json", "--review", "--memory-mb", "128", "--timeout-ms", "2500"], pkg, io, fakeProc)).toBe(1);
      const parsed = JSON.parse(io.stdout()) as { review: { flags: { code: string }[] } };
      expect(parsed.review.flags.some((f) => f.code === "budget_exceeded")).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("applies --fail-on-review thresholds to hostile documents and passes clean ones", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-fail-"));
    try {
      const hostile = join(tmp, "hostile.pdf");
      writeFileSync(hostile, buildHostileActionsAndFormsPdf());
      const probe = await extractPdf(buildHostileActionsAndFormsPdf(), { review: true });
      const tier = probe.review!.tier;
      expect(tier).not.toBe("clean");

      const rec = makeIo();
      expect(await cliMain(["extract", hostile, "--fail-on-review=review_recommended", "--no-isolate"], pkg, rec, fakeProc)).toBe(3);
      const req = makeIo();
      const reqCode = await cliMain(["extract", hostile, "--fail-on-review", "--no-isolate"], pkg, req, fakeProc);
      expect(reqCode).toBe(tier === "review_required" ? 3 : 0);

      const clean = join(tmp, "clean.pdf");
      writeFileSync(clean, buildFinancialTablePdf());
      const ok = makeIo();
      expect(await cliMain(["extract", clean, "--fail-on-review=review_recommended", "--no-isolate"], pkg, ok, fakeProc)).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("summarizes flag codes with counts on stderr", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-sum-"));
    try {
      const hostile = join(tmp, "hostile.pdf");
      writeFileSync(hostile, buildHostileActionsAndFormsPdf());
      const io = makeIo();
      await cliMain(["extract", hostile, "--review", "--no-isolate"], pkg, io, fakeProc);
      expect(io.stderr()).toMatch(/^review: score \d+, review_\w+, \d+ flags \(.+ x\d+/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("loads a custom OCR module in-process, and fails closed when the module is missing or has no factory", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-ocr-"));
    try {
      const receipt = renderTextPng(["RECEIPT OCR 12.00"]);
      const png = join(tmp, "scan.png");
      writeFileSync(png, receipt.png);

      const good = join(tmp, "good-ocr.mjs");
      writeFileSync(
        good,
        [
          "export function createOcrAdapter() {",
          "  return {",
          "    id: 'custom', version: '1', offline: true,",
          "    recognize: async () => ({ lines: [{ text: 'CUSTOM OCR LINE', bboxPx: [0, 0, 100, 20], confidence: 0.99 }] }),",
          "    dispose: async () => { throw new Error('dispose failed'); },",
          "  };",
          "}",
        ].join("\n"),
      );
      const io = makeIo();
      expect(await cliMain(["extract", png, "--ocr", good, "--no-isolate", "--json"], pkg, io, fakeProc)).toBe(0);
      const parsed = JSON.parse(io.stdout()) as { text: string; ocr?: { adapterId: string } };
      expect(parsed.text).toContain("CUSTOM OCR LINE");
      expect(parsed.ocr?.adapterId).toBe("custom");

      const noFactory = join(tmp, "nofactory.mjs");
      writeFileSync(noFactory, "export const nothing = 1;\n");
      const ioNo = makeIo();
      expect(await cliMain(["extract", png, "--ocr", noFactory, "--no-isolate", "--json", "--review"], pkg, ioNo, fakeProc)).toBe(1);
      expect(ioNo.stdout()).toBe("");
      expect(ioNo.stderr()).toContain("Could not load OCR adapter");
      expect(ioNo.stderr()).toContain("does not export an adapter factory");

      const missing = makeIo();
      expect(await cliMain(["extract", png, "--ocr", join(tmp, "does-not-exist.mjs"), "--no-isolate"], pkg, missing, fakeProc)).toBe(1);
      expect(missing.stdout()).toBe("");
      expect(missing.stderr()).toContain("Could not load OCR adapter");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes --ocr tesseract to the isolated child, which loads the companion itself", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-ocr-iso-"));
    try {
      const receipt = renderTextPng(["INVOICE 2026", "TOTAL DUE 145.00"]);
      const png = join(tmp, "scan.png");
      writeFileSync(png, receipt.png);
      const io = makeIo();
      expect(await cliMain(["extract", png, "--ocr", "tesseract", "--ocr-dpi", "200", "--json", "--review"], pkg, io, fakeProc)).toBe(0);
      const parsed = JSON.parse(io.stdout()) as { text: string; ocr?: { adapterId: string } };
      expect(parsed.ocr?.adapterId).toBe("tesseract.js");
      expect(parsed.text.toUpperCase()).toContain("INVOICE");

      const pdf = join(tmp, "scan.pdf");
      writeFileSync(pdf, buildScannedPdf(receipt.rgb, 900, 450));
      const ioPdf = makeIo();
      expect(await cliMain(["extract", pdf, "--ocr", "tesseract", "--json"], pkg, ioPdf, fakeProc)).toBe(0);
      expect((JSON.parse(ioPdf.stdout()) as { text: string }).text.toUpperCase()).toContain("INVOICE");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("strips PNG bytes from exported escalation crops in JSON output and records crop paths", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-exp-"));
    try {
      const receipt = renderTextPng(["AMOUNT $9.00"]);
      const png = join(tmp, "scan.png");
      writeFileSync(png, receipt.png);
      const out = join(tmp, "esc");
      const io = makeIo();
      expect(await cliMain(["extract", png, "--json", "--export-escalations", out, "--no-isolate"], pkg, io, fakeProc)).toBe(0);
      const parsed = JSON.parse(io.stdout()) as { escalations: { crop?: { png?: unknown; path?: string } }[]; review?: unknown };
      expect(parsed.escalations.length).toBeGreaterThan(0);
      expect(parsed.escalations[0]!.crop?.png).toBeUndefined();
      expect(parsed.escalations[0]!.crop?.path).toMatch(/\.png$/);
      expect(parsed.review).toBeDefined();
      expect(existsSync(join(out, "manifest.json"))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("document-level and page-level limits and flags", () => {
  it("flags rotated pages", async () => {
    const rotated = buildNativeTextPdf([[{ text: "Rotated page with enough native characters to be classified as native text.", x: 50, y: 700 }]], { rotate: 90 });
    const res = await extractPdf(rotated, { review: true, layout: true });
    expect(res.pages[0]!.rotate).toBe(90);
    expect(res.review?.flags.some((f) => f.code === "page_rotated")).toBe(true);
  });

  it("truncates output at maxOutputChars and flags output_truncated", async () => {
    const pdf = buildNativeTextPdf([[{ text: "A long native text line that will be cut by the output character limit.", x: 50, y: 700 }]]);
    const res = await extractPdf(pdf, { review: true, limits: { maxOutputChars: 10 } });
    expect(res.truncated).toBe(true);
    expect(res.text.length).toBe(10);
    expect(res.review?.flags.some((f) => f.code === "output_truncated")).toBe(true);
  });

  it("stops at maxPages and flags page_limit_reached, ignoring requested pages beyond the document", async () => {
    const page = [{ text: "Page text with enough characters for a native classification result.", x: 50, y: 700 }];
    const pdf = buildNativeTextPdf([page, page, page]);
    const limited = await extractPdf(pdf, { review: true, limits: { maxPages: 2 } });
    expect(limited.pages).toHaveLength(2);
    expect(limited.pageLimitReached).toBe(true);
    expect(limited.review?.flags.some((f) => f.code === "page_limit_reached")).toBe(true);

    const picked = await extractPdf(pdf, { pages: [3, 9] });
    expect(picked.pages.map((p) => p.page)).toEqual([3]);
    expect(picked.pageCount).toBe(3);
  });

  it("produces a well-formed result when the per-page timeout is minimal", async () => {
    const pdf = buildFinancialTablePdf();
    const res = await extractPdf(pdf, { review: true, limits: { perPageTimeoutMs: 1 } });
    expect(res.pageCount).toBe(1);
    expect(res.pages.length + res.skippedPages.length).toBe(1);
    if (res.skippedPages.length > 0) {
      expect(res.skippedPages[0]!.reason).toBe("timeout");
      expect(res.review?.flags.some((f) => f.code === "page_skipped")).toBe(true);
    }
  });

  it("uses the letter-size fallback for JPEG images and flags them as scanned without OCR", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
    const res = await extractPdf(jpeg, { review: true, layout: true });
    expect(res.pageCount).toBe(1);
    expect(res.pages[0]!.width).toBe(612);
    expect(res.pages[0]!.height).toBe(792);
    expect(res.emptyReason).toBe("no-text");
    expect(res.review?.flags.some((f) => f.code === "scanned_page")).toBe(true);
    expect(res.escalations?.[0]!.crop?.png).toEqual(jpeg);
  });

  it("returns not-a-pdf and encrypted results without a review report when review is off", async () => {
    const plain = await extractPdf(new TextEncoder().encode("nope"));
    expect(plain.emptyReason).toBe("not-a-pdf");
    expect(plain.review).toBeUndefined();
    const enc = new Uint8Array(readFileSync(new URL("./fixtures/encrypted/enc-user.pdf", import.meta.url)));
    const encRes = await extractPdf(enc);
    expect(encRes.emptyReason).toBe("encrypted");
    expect(encRes.review).toBeUndefined();
  });

  it("records hostile document features: JavaScript, launch actions, annotations and form fields", async () => {
    const res = await extractPdf(buildHostileActionsAndFormsPdf(), { review: true });
    const codes = new Set(res.review?.flags.map((f) => f.code));
    expect(codes.has("javascript_present")).toBe(true);
    expect(codes.has("launch_action_present")).toBe(true);
    expect(codes.has("annotation_text_not_extracted")).toBe(true);
    expect(codes.has("acroform_present")).toBe(true);
  });
});

describe("offline OCR companion edges", () => {
  it("refuses to start when local traineddata is missing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "tess-missing-"));
    try {
      expect(() => verifyLocalTraineddata(tmp)).toThrow(/refusing network download/);
      expect(() => createTesseractAdapter({ langPath: tmp })).toThrow(/refusing network download/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("renders full pages and crops, downscales above the pixel cap, and accepts a password option", async () => {
    const rasterizer = createCanvasRasterizer();
    const pdf = buildFinancialTablePdf();
    const full = await rasterizer.renderPage({ pdfBytes: pdf, page: 1, dpi: 72, maxRenderPixels: 40_000_000 });
    expect(full.downscaled).toBe(false);
    expect(full.widthPx).toBe(612);
    expect(full.heightPx).toBe(792);
    expect(Array.from(full.png.subarray(1, 4))).toEqual([0x50, 0x4e, 0x47]);

    const crop = await rasterizer.renderPage({ pdfBytes: pdf, page: 1, dpi: 72, maxRenderPixels: 40_000_000, crop: [40, 40, 300, 120], password: "x" });
    expect(crop.widthPx).toBe(260);
    expect(crop.heightPx).toBe(80);

    const degenerate = await rasterizer.renderPage({ pdfBytes: pdf, page: 1, dpi: 72, maxRenderPixels: 40_000_000, crop: [700, 900, 650, 850] });
    expect(degenerate.widthPx).toBeGreaterThanOrEqual(1);
    expect(degenerate.heightPx).toBeGreaterThanOrEqual(1);

    const small = await rasterizer.renderPage({ pdfBytes: pdf, page: 1, dpi: 300, maxRenderPixels: 100_000 });
    expect(small.downscaled).toBe(true);
    expect(small.dpi).toBeLessThan(300);
    // The 36 DPI floor can keep the render above the cap; it must still shrink well below the 300 DPI size.
    expect(small.widthPx * small.heightPx).toBeLessThan((612 * 300 / 72) * (792 * 300 / 72) / 2);

    await expect(rasterizer.renderPage({ pdfBytes: pdf, page: 7, dpi: 72, maxRenderPixels: 40_000_000 })).rejects.toThrow();
  });

  it("rejects languages whose traineddata is not bundled instead of downloading, and dispose is safe before first use", async () => {
    const adapter = createTesseractAdapter();
    await adapter.dispose();
    await expect(
      adapter.recognize({ image: new Uint8Array([1]), dpi: 300, region: { page: 1, bbox: [0, 0, 1, 1] }, languages: ["zzz"] }),
    ).rejects.toThrow(/Missing local traineddata for language "zzz"/);
    await adapter.dispose();
  });

  it("recognizes a blank image as no lines with default language selection and reuses the worker", async () => {
    const adapter = createTesseractAdapter();
    try {
      const blank = createCanvas(200, 80);
      const ctx = blank.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, 200, 80);
      const image = new Uint8Array(blank.toBuffer("image/png"));
      const res = await adapter.recognize({ image, dpi: 300, region: { page: 1, bbox: [0, 0, 48, 19] }, languages: [] });
      expect(res.lines).toEqual([]);
      const again = await adapter.recognize({ image, dpi: 300, region: { page: 1, bbox: [0, 0, 48, 19] }, languages: ["eng"] });
      expect(again.lines).toEqual([]);
    } finally {
      await adapter.dispose();
    }
  });
});
