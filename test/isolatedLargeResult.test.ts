/**
 * Regression: the isolated child used to exit before a large IPC result was flushed,
 * so valid PDFs whose JSON output was above roughly 100 KB came back as parser_crashed.
 */
import { describe, expect, it } from "vitest";
import { extractPdf } from "../src/index.js";
import { buildNativeTextPdf } from "./pdfFixtureBuilder.js";

function buildLargeLayoutPdf(pageCount: number): Uint8Array {
  const pages = [];
  for (let p = 0; p < pageCount; p += 1) {
    const items = [];
    for (let r = 0; r < 40; r += 1) {
      items.push({ text: "Page " + String(p + 1) + " ledger entry " + String(r + 1) + " reference " + String(100000 + r), x: 50, y: 760 - r * 18 });
      items.push({ text: "$" + ((r + 1) * 12.5).toFixed(2), x: 420, y: 760 - r * 18 });
    }
    pages.push(items);
  }
  return buildNativeTextPdf(pages);
}

describe("isolated child returns large results intact", () => {
  it("matches in-process extraction for a result well above 100 KB", async () => {
    const pdf = buildLargeLayoutPdf(30);
    const inProcess = await extractPdf(pdf, { review: true, layout: true, isolate: false });
    const isolated = await extractPdf(pdf, { review: true, layout: true, isolate: true });
    expect(JSON.stringify(inProcess).length).toBeGreaterThan(150_000);
    expect(isolated.review?.flags.map((f) => f.code)).not.toContain("parser_crashed");
    expect(isolated.pageCount).toBe(30);
    expect(isolated).toEqual(inProcess);
  });
});
