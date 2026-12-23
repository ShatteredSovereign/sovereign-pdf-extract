import { describe, expect, it, vi } from "vitest";
import { extractPdf, extractPdfText } from "../src/index.js";
import type { OcrAdapter } from "../src/index.js";
import {
  buildFinancialTablePdf,
  buildHostileActionsAndFormsPdf,
  buildNativeTextPdf,
} from "./pdfFixtureBuilder.js";

describe("Tier 1 native PDF extraction", () => {
  it("extracts clean native financial table PDF with clean review tier and never invokes OCR", async () => {
    const pdf = buildFinancialTablePdf();
    const recognizeSpy = vi.fn();
    const mockOcr: OcrAdapter = {
      id: "spy-ocr",
      version: "1.0.0",
      offline: true,
      recognize: recognizeSpy,
    };

    const res = await extractPdf(pdf, { review: true, layout: true, ocr: mockOcr });
    expect(res.emptyReason).toBeUndefined();
    expect(res.pageCount).toBe(1);
    expect(res.pages).toHaveLength(1);
    expect(res.pages[0]!.kind).toBe("native");
    expect(res.text).toContain("Infinite Systems LLC");
    expect(res.text).toContain("$58,750.00");
    expect(res.text).toContain("$53,200.00");
    expect(res.pages[0]!.tables?.length).toBeGreaterThanOrEqual(1);
    expect(res.review?.tier).toBe("clean");
    expect(res.review?.fidelityScore).toBe(100);
    expect(res.review?.flags).toEqual([]);
    expect(res.ocr).toBeUndefined();
    expect(recognizeSpy).not.toHaveBeenCalled();

    // Citation integrity: every line text occurs in page text and bbox lies within page bounds
    const p = res.pages[0]!;
    for (const line of p.lines) {
      expect(res.text).toContain(line.text);
      expect(line.bbox[0]).toBeGreaterThanOrEqual(0);
      expect(line.bbox[1]).toBeGreaterThanOrEqual(0);
      expect(line.bbox[2]).toBeLessThanOrEqual(p.width);
      expect(line.bbox[3]).toBeLessThanOrEqual(p.height);
      expect(line.source).toBe("native");
      expect(line.tier).toBe(1);
    }
  });

  it("extracts text via extractPdfText convenience helper and supports page selection and maxPages", async () => {
    const pdf = buildNativeTextPdf([
      [{ text: "Page One Accounting Ledger Balance Sheet Summary 2026", x: 50, y: 720 }],
      [{ text: "Page Two Cash Flow Statement Operating Activities 2026", x: 50, y: 720 }],
      [{ text: "Page Three Notes to Financial Statements Disclosures", x: 50, y: 720 }],
    ]);

    const fullText = await extractPdfText(pdf);
    expect(fullText.split("\f")).toHaveLength(3);

    const selected = await extractPdf(pdf, { pages: [2] });
    expect(selected.pages).toHaveLength(1);
    expect(selected.pages[0]!.page).toBe(2);
    expect(selected.text).toContain("Page Two");
    expect(selected.text).not.toContain("Page One");

    const capped = await extractPdf(pdf, { review: true, limits: { maxPages: 2 } });
    expect(capped.pageLimitReached).toBe(true);
    expect(capped.pages).toHaveLength(2);
    expect(capped.review?.flags.some((f) => f.code === "page_limit_reached")).toBe(true);
    expect(capped.review?.tier).toBe("review_required");
  });

  it("truncates output cleanly when maxOutputChars is exceeded", async () => {
    const pdf = buildFinancialTablePdf();
    const res = await extractPdf(pdf, { review: true, limits: { maxOutputChars: 40 } });
    expect(res.truncated).toBe(true);
    expect(res.text.length).toBe(40);
    expect(res.review?.flags.some((f) => f.code === "output_truncated")).toBe(true);
  });

  it("detects invisible text shadow attack (visible 100.00 + invisible 900.00)", async () => {
    const pdf = buildNativeTextPdf([
      [
        { text: "Invoice Total Amount Due: 100.00 USD (payable net 30 days)", x: 50, y: 700, mode: 0 },
        { text: "900.00", x: 50, y: 670, mode: 3 },
      ],
    ]);
    const res = await extractPdf(pdf, { review: true });
    expect(res.text).toContain("100.00");
    expect(res.text).toContain("900.00");
    const invFlag = res.review?.flags.find((f) => f.code === "invisible_text");
    expect(invFlag).toBeDefined();
    expect(res.pages[0]!.lines.some((l) => l.invisible === true)).toBe(true);
  });

  it("normalizes rotated pages (/Rotate 90) and flags page_rotated", async () => {
    const pdf = buildNativeTextPdf(
      [[{ text: "Rotated Statement Page with Native Text Content For Verification", x: 50, y: 700 }]],
      { rotate: 90 },
    );
    const res = await extractPdf(pdf, { review: true });
    expect(res.pages[0]!.rotate).toBe(90);
    expect(res.text).toContain("Rotated Statement Page");
    expect(res.review?.flags.some((f) => f.code === "page_rotated")).toBe(true);
  });

  it("detects multi-column layouts and reads column by column", async () => {
    const left = Array.from({ length: 6 }, (_, i) => ({
      text: `LeftColLine${String(i + 1)} text`,
      x: 40,
      y: 720 - i * 20,
    }));
    const right = Array.from({ length: 6 }, (_, i) => ({
      text: `RightColLine${String(i + 1)} text`,
      x: 380,
      y: 720 - i * 20,
    }));
    const pdf = buildNativeTextPdf([[...left, ...right]]);
    const res = await extractPdf(pdf, { review: true });
    expect(res.review?.flags.some((f) => f.code === "multi_column_layout")).toBe(true);
    expect(res.text.indexOf("LeftColLine6")).toBeLessThan(res.text.indexOf("RightColLine1"));
  });

  it("detects AcroForm, JS actions, Launch actions, FreeText annotations and incremental updates", async () => {
    const hostile = buildHostileActionsAndFormsPdf();
    const res = await extractPdf(hostile, { review: true });
    const codes = new Set(res.review?.flags.map((f) => f.code));
    expect(codes.has("javascript_present")).toBe(true);
    expect(codes.has("launch_action_present")).toBe(true);
    expect(codes.has("acroform_present")).toBe(true);
    expect(codes.has("annotation_text_not_extracted")).toBe(true);

    const incPdf = buildNativeTextPdf(
      [[{ text: "Document with incremental update revision marker in raw bytes", x: 50, y: 700 }]],
      { incrementalUpdate: true },
    );
    const incRes = await extractPdf(incPdf, { review: true });
    expect(incRes.review?.flags.some((f) => f.code === "incremental_updates")).toBe(true);
  });
});
