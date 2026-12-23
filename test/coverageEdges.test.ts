/**
 * Edge-case tests for CLI argument validation and PDF operator scanning.
 *
 * These cover branches that the main suites leave untested, so the branch
 * coverage gate keeps a margin above its threshold on every CI runner.
 */
import { describe, expect, it } from "vitest";
import { parseExtractArgs } from "../src/cliArgs.js";
import { extractPdf } from "../src/index.js";
import { assemblePdf } from "./pdfFixtureBuilder.js";

function errorOf(argv: readonly string[]): string {
  const result = parseExtractArgs(argv);
  expect(result.ok).toBe(false);
  return result.ok ? "" : result.error;
}

describe("extract argument validation edges", () => {
  it("rejects integers that are not safe positive integers", () => {
    expect(errorOf(["a.pdf", "--max-pages", "99999999999999999999"])).toBe("--max-pages requires a positive integer.");
    expect(errorOf(["a.pdf", "--timeout-ms", "0"])).toBe("--timeout-ms requires a positive integer.");
  });

  it("treats a bare --fail-on-review as the review_required threshold", () => {
    const result = parseExtractArgs(["a.pdf", "--fail-on-review"]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.args.failOnReview).toBe("review_required");
      expect(result.args.review).toBe(true);
    }
    const explicit = parseExtractArgs(["a.pdf", "--fail-on-review=review_required"]);
    expect(explicit.ok && explicit.args.failOnReview).toBe("review_required");
  });

  it("rejects value flags with a missing value or another flag as the value", () => {
    expect(errorOf(["a.pdf", "--ocr"])).toBe("--ocr requires a value.");
    expect(errorOf(["a.pdf", "--ocr", "--json"])).toBe("--ocr requires a value.");
    expect(errorOf(["a.pdf", "--export-escalations"])).toBe("--export-escalations requires a directory.");
    expect(errorOf(["a.pdf", "--pages"])).toBe("--pages requires a page list such as 1-5,9.");
  });

  it("rejects a second positional file argument", () => {
    expect(errorOf(["a.pdf", "b.pdf"])).toBe("Unexpected extra positional argument: b.pdf");
  });
});

/** One-page PDF with the given content stream and a Helvetica font resource. */
function contentPdf(stream: string): Uint8Array {
  return assemblePdf(
    [
      { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { id: 2, body: "<< /Type /Pages /Kids [4 0 R] /Count 1 >>" },
      { id: 3, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
      {
        id: 4,
        body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
      },
      { id: 5, body: "<< /Length " + String(stream.length) + " >>\nstream\n" + stream + "\nendstream" },
    ],
    1,
  );
}

describe("operator scanning edges", () => {
  it("tracks relative text moves (Td, TD, T*), font size and saved graphics state", async () => {
    const pdf = contentPdf(
      [
        "q 1 0 0 1 10 10 cm",
        "BT /F1 12 Tf 50 700 Td (First moved line of native text) Tj",
        "0 -20 TD (Second moved line of native text) Tj",
        "T* (Third moved line of native text) Tj ET",
        "Q",
        "BT /F1 0 Tf 3 Tr 50 600 Td (hidden moved text) Tj ET",
      ].join("\n"),
    );
    const res = await extractPdf(pdf, { review: true, layout: true });
    expect(res.text).toContain("First moved line of native text");
    expect(res.text).toContain("Third moved line of native text");
    expect(res.pages[0]?.lines.some((line) => line.invisible === true)).toBe(true);
    expect(res.review?.flags.some((flag) => flag.code === "invisible_text")).toBe(true);
  });

  it("scans pages drawn only with vector strokes without text", async () => {
    const draws: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      draws.push(String(20 + i) + " " + String(700 - i * 10) + " m " + String(500 - i) + " " + String(700 - i * 10) + " l S");
    }
    const pdf = contentPdf(draws.join("\n"));
    const res = await extractPdf(pdf, { review: true, layout: true });
    expect(res.pageCount).toBe(1);
    expect(res.pages[0]?.lines.length).toBe(0);
  });
});
