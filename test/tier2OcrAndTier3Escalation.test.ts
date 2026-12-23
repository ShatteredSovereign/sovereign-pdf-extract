import { createCanvas } from "@napi-rs/canvas";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BUNDLED_ENG_SHA256,
  createTesseractAdapter,
  verifyLocalTraineddata,
} from "../packages/ocr-tesseract/src/index.js";
import { exportEscalationsToDir, extractPdf } from "../src/index.js";
import type { OcrAdapter, VisionCallback } from "../src/index.js";
import { buildScannedPdf } from "./pdfFixtureBuilder.js";
import { TEST_FONT_FAMILY } from "./fixtures/fonts/registerTestFont.js";

function renderSyntheticReceiptCanvas(lines: readonly string[]): {
  png: Uint8Array;
  rgb: Uint8Array;
  width: number;
  height: number;
} {
  const width = 900;
  const height = 450;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#000000";
  ctx.font = "36px " + TEST_FONT_FAMILY;
  lines.forEach((line, idx) => {
    ctx.fillText(line, 40, 80 + idx * 70);
  });
  const png = new Uint8Array(canvas.toBuffer("image/png"));
  const imgData = ctx.getImageData(0, 0, width, height).data;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < imgData.length; i += 4, j += 3) {
    rgb[j] = imgData[i]!;
    rgb[j + 1] = imgData[i + 1]!;
    rgb[j + 2] = imgData[i + 2]!;
  }
  return { png, rgb, width, height };
}

describe("Tier 2 offline OCR and Tier 3 selective escalation", () => {
  it("verifies bundled eng.traineddata.gz SHA-256 and rejects tampered hash", () => {
    const adapter = createTesseractAdapter();
    expect(adapter.offline).toBe(true);
    expect(adapter.modelSha256).toBe(BUNDLED_ENG_SHA256);
    expect(() =>
      verifyLocalTraineddata(join(process.cwd(), "packages", "ocr-tesseract", "tessdata"), "0".repeat(64)),
    ).toThrow(/SHA-256 mismatch/);
  });

  it("flags scanned page without OCR and runs real offline tesseract.js when adapter is provided", async () => {
    const receipt = renderSyntheticReceiptCanvas([
      "INVOICE 2026",
      "TOTAL DUE 145.00",
    ]);
    const scannedPdf = buildScannedPdf(receipt.rgb, receipt.width, receipt.height);

    // Without OCR: Tier 1 flags scanned_page (high -> review_required) and emits escalation item
    const tier1Only = await extractPdf(scannedPdf, { review: true });
    expect(tier1Only.pages[0]!.kind).toBe("scanned");
    expect(tier1Only.review?.tier).toBe("review_required");
    expect(tier1Only.review?.flags.some((f) => f.code === "scanned_page")).toBe(true);
    expect(tier1Only.escalations?.length).toBe(1);

    // With real offline Tesseract adapter: extracts text, permille confidence, bboxes
    const adapter = createTesseractAdapter();
    try {
      const res = await extractPdf(scannedPdf, { review: true, ocr: adapter, ocrDpi: 200 });
      expect(res.pages[0]!.kind).toBe("scanned");
      expect(res.ocr?.adapterId).toBe("tesseract.js");
      expect(res.ocr?.modelSha256).toBe(BUNDLED_ENG_SHA256);
      expect(res.ocr?.pagesOcrd).toBe(1);
      expect(res.text.toUpperCase()).toContain("INVOICE");
      expect(res.text).toContain("145");
      expect(res.review?.flags.some((f) => f.code === "scanned_page_ocrd")).toBe(true);
      for (const line of res.pages[0]!.lines) {
        expect(line.tier).toBe(2);
        expect(line.source).toBe("ocr");
        expect(line.ocrConfidence).toBeGreaterThanOrEqual(0);
        expect(line.ocrConfidence).toBeLessThanOrEqual(1000);
      }

      // Also test standalone PNG image routed straight to Tier 2
      const imgRes = await extractPdf(receipt.png, { review: true, ocr: adapter, ocrDpi: 200 });
      expect(imgRes.pageCount).toBe(1);
      expect(imgRes.ocr?.pagesOcrd).toBe(1);
      expect(imgRes.text.toUpperCase()).toContain("INVOICE");
    } finally {
      await adapter.dispose();
    }
  });

  it("flags ocr_low_confidence, ocr_low_confidence_amount, page_skewed, render_downscaled and ocr_text_layer_mismatch", async () => {
    const receipt = renderSyntheticReceiptCanvas(["TOTAL $900.00"]);
    // Hidden OCR layer claims $100.00 while image OCR reads $900.00 -> mismatch!
    const ocrLayerPdf = buildScannedPdf(receipt.rgb, receipt.width, receipt.height, [
      { text: "TOTAL $100.00", x: 40, y: 700, size: 18 },
    ]);

    const mockAdapter: OcrAdapter = {
      id: "mock-ocr",
      version: "0.1.0",
      offline: true,
      rasterizer: {
        renderPage: vi.fn().mockResolvedValue({
          png: receipt.png,
          dpi: 150,
          downscaled: true,
          widthPx: receipt.width,
          heightPx: receipt.height,
        }),
      },
      recognize: vi.fn().mockResolvedValue({
        skewDegrees: 2.5,
        lines: [
          {
            text: "TOTAL $900.00",
            bboxPx: [40, 140, 400, 210] as const,
            confidence: 0.72,
            words: [
              { text: "TOTAL", bboxPx: [40, 140, 180, 210] as const, confidence: 0.95 },
              { text: "$900.00", bboxPx: [200, 140, 400, 210] as const, confidence: 0.82 },
            ],
          },
        ],
      }),
    };

    const res = await extractPdf(ocrLayerPdf, { review: true, ocr: mockAdapter });
    expect(res.pages[0]!.kind).toBe("ocr_layer");
    const codes = new Set(res.review?.flags.map((f) => f.code));
    expect(codes.has("render_downscaled")).toBe(true);
    expect(codes.has("page_skewed")).toBe(true);
    expect(codes.has("ocr_low_confidence")).toBe(true);
    expect(codes.has("ocr_low_confidence_amount")).toBe(true);
    expect(codes.has("ocr_text_layer_mismatch")).toBe(true);
    expect(res.review?.tier).toBe("review_required");
  });

  it("exports Tier 3 crops + manifest.json, refuses symlinks, and keeps callback output immutable", async () => {
    const receipt = renderSyntheticReceiptCanvas(["AMOUNT $42.50"]);
    const scannedPdf = buildScannedPdf(receipt.rgb, receipt.width, receipt.height);

    const mockAdapter: OcrAdapter = {
      id: "mock-ocr",
      version: "0.1.0",
      offline: true,
      rasterizer: {
        renderPage: vi.fn().mockResolvedValue({
          png: receipt.png,
          dpi: 200,
          downscaled: false,
          widthPx: receipt.width,
          heightPx: receipt.height,
        }),
      },
      recognize: vi.fn().mockResolvedValue({
        lines: [
          {
            text: "AMOUNT $42.50",
            bboxPx: [40, 60, 400, 120] as const,
            confidence: 0.65,
            words: [
              { text: "AMOUNT", bboxPx: [40, 60, 200, 120] as const, confidence: 0.9 },
              { text: "$42.50", bboxPx: [210, 60, 400, 120] as const, confidence: 0.7 },
            ],
          },
        ],
      }),
    };

    const callback = vi.fn<VisionCallback>((item, cropPng) => {
      expect(cropPng.byteLength).toBeGreaterThan(0);
      // Attempt to mutate snapshot (should not affect extracted text or tier)
      item.text = "MUTATED_BY_CALLBACK";
      return Promise.resolve({ text: "AMOUNT $42.50 (verified)", confidence: 0.99, reader: "test-vlm-local" });
    });

    const res = await extractPdf(scannedPdf, {
      review: true,
      ocr: mockAdapter,
      escalate: callback,
    });

    expect(callback).toHaveBeenCalled();
    expect(res.text).toBe("AMOUNT $42.50");
    expect(res.text).not.toContain("MUTATED");
    expect(res.review?.tier).toBe("review_required");
    expect(res.escalations?.length).toBeGreaterThan(0);
    expect(res.escalations![0]!.resolution).toEqual({
      kind: "agent_read",
      text: "AMOUNT $42.50 (verified)",
      confidence: 0.99,
      reader: "test-vlm-local",
    });

    const tmp = mkdtempSync(join(tmpdir(), "pdf-esc-"));
    try {
      const outDir = join(tmp, "crops");
      const manifestPath = await exportEscalationsToDir(outDir, res.escalations!);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        version: number;
        count: number;
        items: Array<{ id: string; crop?: { path?: string } }>;
      };
      expect(manifest.version).toBe(1);
      expect(manifest.count).toBe(res.escalations!.length);
      expect(manifest.items[0]!.crop?.path).toMatch(/^[0-9a-f]{16}.png$/);

      // Symlink refusal check
      const linkDir = join(tmp, "symlink-target");
      symlinkSync(outDir, linkDir);
      await expect(exportEscalationsToDir(linkDir, res.escalations!)).rejects.toThrow(/symlink/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles ocr_unavailable when adapter lacks rasterizer or throws, and merges uncovered image regions", async () => {
    const receipt = renderSyntheticReceiptCanvas(["RECEIPT $19.99"]);
    const scannedPdf = buildScannedPdf(receipt.rgb, receipt.width, receipt.height);

    // Adapter without rasterizer -> ocr_unavailable
    const noRast: OcrAdapter = {
      id: "no-rast",
      version: "0.1.0",
      offline: true,
      recognize: vi.fn(),
    };
    const noRastRes = await extractPdf(scannedPdf, { review: true, ocr: noRast });
    expect(noRastRes.review?.flags.some((f) => f.code === "ocr_unavailable")).toBe(true);

    // Adapter whose recognize throws -> ocr_unavailable on standalone PNG too
    const failingAdapter: OcrAdapter = {
      id: "failing",
      version: "0.1.0",
      offline: true,
      recognize: vi.fn().mockRejectedValue(new Error("boom")),
    };
    const failImg = await extractPdf(receipt.png, { review: true, ocr: failingAdapter });
    expect(failImg.review?.flags.some((f) => f.code === "ocr_unavailable")).toBe(true);
  });

  it("runs Tier 2 OCR only on uncovered image regions of native_with_images pages and drops overlaps", async () => {
    const receipt = renderSyntheticReceiptCanvas(["STAMP $75.00"]);
    // Native text at top (chars >= 40) + uncovered image region in bottom half of page
    const { deflateSync } = await import("node:zlib");
    const { assemblePdf } = await import("./pdfFixtureBuilder.js");
    const comp = deflateSync(Buffer.from(receipt.rgb));
    const imgHeader = Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width ${String(receipt.width)} /Height ${String(receipt.height)} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${String(comp.length)} >>\nstream\n`,
      "binary",
    );
    const imgBody = Buffer.concat([imgHeader, comp, Buffer.from("\nendstream", "binary")]);
    const content = [
      "BT /F1 12 Tf 1 0 0 1 50 740 Tm (Native digital invoice header with plenty of characters for native classification.) Tj ET",
      "q 300 0 0 150 50 100 cm /Im1 Do Q",
    ].join("\n");
    const pdf = assemblePdf(
      [
        { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { id: 2, body: "<< /Type /Pages /Kids [4 0 R] /Count 1 >>" },
        { id: 3, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
        {
          id: 4,
          body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 6 0 R >> >> /Contents 5 0 R >>",
        },
        { id: 5, body: `<< /Length ${String(Buffer.byteLength(content, "binary"))} >>\nstream\n${content}\nendstream` },
        { id: 6, body: imgBody },
      ],
      1,
    );

    // Without OCR: flags image_region_text_possible
    const noOcr = await extractPdf(pdf, { review: true });
    expect(noOcr.pages[0]!.kind).toBe("native_with_images");
    expect(noOcr.review?.flags.some((f) => f.code === "image_region_text_possible")).toBe(true);

    // With mock OCR: recognizes uncovered image region and merges line
    const mockAdapter: OcrAdapter = {
      id: "mock-region",
      version: "0.1.0",
      offline: true,
      rasterizer: {
        renderPage: vi.fn().mockResolvedValue({
          png: receipt.png,
          dpi: 200,
          downscaled: false,
          widthPx: receipt.width,
          heightPx: receipt.height,
        }),
      },
      recognize: vi.fn().mockResolvedValue({
        lines: [{ text: "STAMP $75.00", bboxPx: [20, 20, 200, 60] as const, confidence: 0.94 }],
      }),
    };
    const withOcr = await extractPdf(pdf, { review: true, ocr: mockAdapter });
    expect(withOcr.text).toContain("Native digital invoice header");
    expect(withOcr.text).toContain("STAMP $75.00");
    expect(withOcr.ocr?.regionsOcrd).toBe(1);
  });
});
