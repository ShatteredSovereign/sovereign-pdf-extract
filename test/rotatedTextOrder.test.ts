/**
 * Regression tests for reading order on pages turned by /Rotate and on sideways text.
 *
 * Before the fix, a /Rotate 90 or 270 page merged every line into one line in reverse or
 * scrambled order, and a /Rotate 180 page returned its lines bottom to top with the runs
 * on each line reversed.
 */
import { describe, expect, it } from "vitest";
import { extractPdf } from "../src/index.js";
import { assemblePdf, buildNativeTextPdf } from "./pdfFixtureBuilder.js";

const ROTATIONS = [0, 90, 180, 270] as const;

describe("reading order on rotated pages", () => {
  const lines = [1, 2, 3, 4].map((n) => ({ text: "rot line " + String(n), x: 50, y: 700 - (n - 1) * 16 }));

  it.each(ROTATIONS)("returns single-column lines top to bottom on a /Rotate %i page", async (rotate) => {
    const res = await extractPdf(buildNativeTextPdf([lines], { rotate }), { review: true });
    expect(res.pages[0]!.lines.map((l) => l.text)).toEqual(["rot line 1", "rot line 2", "rot line 3", "rot line 4"]);
    expect(res.review?.flags.some((f) => f.code === "page_rotated")).toBe(rotate !== 0);
  });

  const words = [
    { text: "Invoice", x: 50, y: 700 },
    { text: "Total", x: 100, y: 700 },
    { text: "Due", x: 132, y: 700 },
    { text: "second line here", x: 50, y: 680 },
  ];

  it.each(ROTATIONS)("keeps runs on one line in reading order with spaces on a /Rotate %i page", async (rotate) => {
    const res = await extractPdf(buildNativeTextPdf([words], { rotate }), { review: true });
    expect(res.pages[0]!.lines.map((l) => l.text)).toEqual(["Invoice Total Due", "second line here"]);
  });

  it.each([90, 270] as const)("reads a turned table row by row on a /Rotate %i page", async (rotate) => {
    const table = [
      { text: "Account", x: 50, y: 700 },
      { text: "Debit", x: 320, y: 700 },
      { text: "Credit", x: 450, y: 700 },
    ];
    for (let i = 0; i < 4; i += 1) {
      const y = 680 - i * 16;
      table.push({ text: "Acct " + String(i), x: 50, y });
      table.push({ text: "$" + String(100 + i) + ".00", x: 320, y });
      table.push({ text: "$" + String(50 + i) + ".00", x: 450, y });
    }
    const res = await extractPdf(buildNativeTextPdf([table], { rotate }), { review: true });
    expect(res.pages[0]!.lines.map((l) => l.text)).toEqual([
      "Account\tDebit\tCredit",
      "Acct 0\t$100.00\t$50.00",
      "Acct 1\t$101.00\t$51.00",
      "Acct 2\t$102.00\t$52.00",
      "Acct 3\t$103.00\t$53.00",
    ]);
  });

  it("keeps sideways text (rotated text matrix) as separate lines instead of gluing them", async () => {
    const stream = [0, 1, 2]
      .map((i) => "BT /F1 12 Tf 0 1 -1 0 " + String(100 + i * 20) + " 300 Tm (side line " + String(i + 1) + ") Tj ET")
      .join("\n");
    const pdf = assemblePdf(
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
    const res = await extractPdf(pdf, { review: true });
    expect(res.pages[0]!.lines.map((l) => l.text)).toEqual(["side line 1", "side line 2", "side line 3"]);
  });

  it("gives the same text for a rotated page in the isolated child as in process", async () => {
    const pdf = buildNativeTextPdf([words], { rotate: 90 });
    const direct = await extractPdf(pdf, { review: true, layout: true });
    const isolated = await extractPdf(pdf, { review: true, layout: true, isolate: true });
    expect(isolated.text).toBe(direct.text);
    expect(direct.text).toBe("Invoice Total Due\nsecond line here");
  });
});
