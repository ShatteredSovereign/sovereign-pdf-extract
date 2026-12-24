/**
 * Empty extraction builders and standalone raster image Tier 2 extraction.
 *
 * @packageDocumentation
 */

import { attachReviewAndEscalations, DEFAULT_PDF_LIMITS } from "./extractFlags.js";
import { DEFAULT_OCR_THRESHOLDS, runStandaloneImageOcr, type OcrEscalationSeed } from "./ocrMerge.js";
import { readPngDimensions, type PreflightInfo } from "./preflight.js";
import { resolveReviewLimits, ReviewCollector, UNREADABLE_SUMMARY } from "./reviewCatalog.js";
import type { BBox } from "./reviewTypes.js";
import type { OcrRunSummary, PdfEmptyReason, PdfExtraction, PdfExtractOptions, PdfPage } from "./types.js";

/** Build an empty extraction result when input cannot be parsed as a PDF. */
export function buildEmptyExtraction(
  bytes: Uint8Array,
  reason: PdfEmptyReason,
  options: PdfExtractOptions,
): PdfExtraction {
  const result: PdfExtraction = {
    text: "",
    truncated: false,
    pageLimitReached: false,
    skippedPages: [],
    emptyReason: reason,
    pageCount: 0,
    pages: [],
  };
  if (options.review === true) {
    const collector = new ReviewCollector(resolveReviewLimits(options.reviewLimits));
    collector.add("input_unreadable", "doc", { format: "package" }, {
      summary: UNREADABLE_SUMMARY[reason],
    });
    result.review = collector.build(
      {
        inputBytes: bytes.byteLength,
        textChars: 0,
        partsRead: 0,
        mediaBytes: 0,
        pagesTotal: 0,
        pagesRead: 0,
        pagesOcrd: 0,
        imagesFound: 0,
      },
      false,
    );
  }
  return result;
}

/** Build the Tier 2 OCR summary metadata attached to an extraction. */
export function makeOcrSummary(adapter: NonNullable<PdfExtractOptions["ocr"]>, dpi: number, pagesOcrd: number, regionsOcrd: number): OcrRunSummary {
  const summary: OcrRunSummary = {
    adapterId: adapter.id,
    adapterVersion: adapter.version,
    dpi,
    pagesOcrd,
    regionsOcrd,
    thresholds: DEFAULT_OCR_THRESHOLDS,
  };
  if (adapter.modelSha256 !== undefined) summary.modelSha256 = adapter.modelSha256;
  return summary;
}

function resolveImagePageSize(bytes: Uint8Array, preflight: PreflightInfo, dpi: number): { widthPts: number; heightPts: number } {
  const dims = preflight.imageFormat === "png" ? readPngDimensions(bytes) : null;
  const PDF_POINTS_PER_INCH = 72;
  const LETTER_WIDTH_PTS = 612;
  const LETTER_HEIGHT_PTS = 792;
  return {
    widthPts: dims !== null ? Math.round((dims.width * PDF_POINTS_PER_INCH) / dpi) : LETTER_WIDTH_PTS,
    heightPts: dims !== null ? Math.round((dims.height * PDF_POINTS_PER_INCH) / dpi) : LETTER_HEIGHT_PTS,
  };
}

async function runOrFlagStandaloneOcr(ctx: {
  readonly bytes: Uint8Array;
  readonly page: PdfPage;
  readonly fullBox: BBox;
  readonly widthPts: number;
  readonly heightPts: number;
  readonly dpi: number;
  readonly options: PdfExtractOptions;
  readonly collector: ReviewCollector;
  readonly seeds: OcrEscalationSeed[];
}): Promise<number> {
  const { bytes, page, fullBox, widthPts, heightPts, dpi, options, collector, seeds } = ctx;
  if (options.ocr === undefined) {
    collector.add("scanned_page", "p1", { format: "pdf", page: 1, bbox: fullBox, tier: 1 });
    seeds.push({ page: 1, bbox: fullBox, code: "scanned_page", tier: 1, text: "" });
    return 0;
  }
  const res = await runStandaloneImageOcr({
    imageBytes: bytes, widthPts, heightPts, dpi, languages: options.ocrLanguages ?? ["eng"],
    adapter: options.ocr, collector, thresholds: DEFAULT_OCR_THRESHOLDS,
  });
  page.lines = res.lines;
  seeds.push(...res.seeds);
  return res.ran ? 1 : 0;
}

/** Extract text and review metadata from a standalone raster image. */
export async function extractStandaloneImage(
  bytes: Uint8Array,
  preflight: PreflightInfo,
  options: PdfExtractOptions,
): Promise<PdfExtraction> {
  const dpi = options.ocrDpi ?? 300;
  const { widthPts, heightPts } = resolveImagePageSize(bytes, preflight, dpi);
  const fullBox: BBox = [0, 0, widthPts, heightPts];
  const collector = new ReviewCollector(resolveReviewLimits(options.reviewLimits));
  const page: PdfPage = { page: 1, width: widthPts, height: heightPts, rotate: 0, kind: "scanned", lines: [], images: [{ bbox: fullBox, areaRatio: 1 }] };
  const seeds: OcrEscalationSeed[] = [];
  const pagesOcrd = await runOrFlagStandaloneOcr({ bytes, page, fullBox, widthPts, heightPts, dpi, options, collector, seeds });

  const text = page.lines.map((l) => l.text).join("\n");
  const result: PdfExtraction = { text, truncated: false, pageLimitReached: false, skippedPages: [], pageCount: 1, pages: [page] };
  if (text.length === 0) result.emptyReason = "no-text";
  if (options.ocr !== undefined && pagesOcrd > 0) result.ocr = makeOcrSummary(options.ocr, dpi, 1, 1);

  await attachReviewAndEscalations({
    result, bytes, sourceHash: preflight.sourceHash, isStandaloneImage: true, options, collector, seeds, dpi,
    maxRenderPixels: options.limits?.maxRenderPixels ?? DEFAULT_PDF_LIMITS.maxRenderPixels,
    stats: { inputBytes: bytes.byteLength, textChars: text.length, partsRead: 1, mediaBytes: bytes.byteLength, pagesTotal: 1, pagesRead: 1, pagesOcrd, imagesFound: 1 },
  });
  return result;
}


