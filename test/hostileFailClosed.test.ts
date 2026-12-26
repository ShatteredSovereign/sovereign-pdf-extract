import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractPdf } from "../src/index.js";
import { emptyPageHasUnreadableContents } from "../src/contentsInspect.js";
import { runPreflight } from "../src/preflight.js";
import { assemblePdf, buildNativeTextPdf } from "./pdfFixtureBuilder.js";

function nestContents(depth: number): Uint8Array {
  let contents = "5 0 R";
  for (let i = 0; i < depth; i += 1) contents = `[${contents}]`;
  return assemblePdf(
    [
      { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
      { id: 2, body: "<< /Type /Pages /Kids [4 0 R] /Count 1 >>" },
      { id: 3, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
      {
        id: 4,
        body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contents} >>`,
      },
      { id: 5, body: "<< /Length 55 >>\nstream\nBT /F1 12 Tf 1 0 0 1 50 720 Tm (NestedText) Tj ET\nendstream" },
    ],
    1,
  );
}

describe("hostile, corrupt, encrypted and polyglot inputs fail closed", () => {
  it("rejects a PDF that is missing the %%EOF marker", async () => {
    const native = buildNativeTextPdf([[{ text: "Complete Body", x: 50, y: 720 }]]);
    const cut = native.subarray(0, Buffer.from(native).lastIndexOf("%%EOF"));
    const res = await extractPdf(cut, { review: true });
    expect(res.emptyReason).toBe("invalid-pdf");
    expect(res.review?.tier).toBe("review_required");
    expect(res.text).toBe("");
  });

  it("rejects a ZIP+PDF polyglot instead of extracting the embedded PDF", async () => {
    const native = buildNativeTextPdf([[{ text: "Polyglot Text", x: 50, y: 720 }]]);
    const polyglot = new Uint8Array(Buffer.concat([Buffer.from("PK\u0003\u0004xxxx"), Buffer.from(native)]));
    expect(runPreflight(polyglot).kind).toBe("unknown");
    const res = await extractPdf(polyglot, { review: true });
    expect(res.emptyReason).toBe("not-a-pdf");
    expect(res.review?.tier).toBe("review_required");
  });

  it("fails closed on nested, cyclic and undecodable page Contents", async () => {
    const nested = await extractPdf(nestContents(5), { review: true });
    expect(nested.emptyReason).toBe("invalid-pdf");
    expect(nested.review?.tier).toBe("review_required");
    expect(nested.review?.flags.some((f) => f.code === "page_skipped" || f.code === "input_unreadable")).toBe(true);
    expect(emptyPageHasUnreadableContents(nestContents(5), 1)).toBe(true);
    expect(emptyPageHasUnreadableContents(nestContents(1), 1)).toBe(true);
    expect(emptyPageHasUnreadableContents(nestContents(5), 9)).toBe(false);
    expect(emptyPageHasUnreadableContents(new TextEncoder().encode("%PDF-1.4\n"), 1)).toBe(false);
    const blank = assemblePdf(
      [
        { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { id: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
        { id: 3, body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>" },
      ],
      1,
    );
    expect(emptyPageHasUnreadableContents(blank, 1)).toBe(false);
    const emptyStream = assemblePdf(
      [
        { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { id: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
        { id: 3, body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>" },
        { id: 4, body: "<< /Length 1 >>\nstream\n \nendstream" },
      ],
      1,
    );
    expect(emptyPageHasUnreadableContents(emptyStream, 1)).toBe(false);

    const cycle = assemblePdf(
      [
        { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { id: 2, body: "<< /Type /Pages /Kids [4 0 R] /Count 1 >>" },
        { id: 3, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
        {
          id: 4,
          body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
        },
        { id: 5, body: "6 0 R" },
        { id: 6, body: "5 0 R" },
      ],
      1,
    );
    const cycleRes = await extractPdf(cycle, { review: true });
    expect(cycleRes.review?.tier).toBe("review_required");
    expect(cycleRes.text).toBe("");

    const hugeLen = assemblePdf(
      [
        { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { id: 2, body: "<< /Type /Pages /Kids [4 0 R] /Count 1 >>" },
        { id: 3, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
        {
          id: 4,
          body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
        },
        { id: 5, body: "<< /Filter /FlateDecode /Length 999999999 >>\nstream\nxxxx\nendstream" },
      ],
      1,
    );
    const hugeRes = await extractPdf(hugeLen, { review: true });
    expect(hugeRes.review?.tier).toBe("review_required");
    expect(hugeRes.text).toBe("");
  });

  it("still extracts a one-level Contents array and a genuinely blank page", async () => {
    const arrayContents = await extractPdf(nestContents(1), { review: true });
    expect(arrayContents.text).toContain("NestedText");
    expect(arrayContents.review?.tier).toBe("clean");

    const blank = assemblePdf(
      [
        { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { id: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
        { id: 3, body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>" },
      ],
      1,
    );
    const blankRes = await extractPdf(blank, { review: true });
    expect(blankRes.emptyReason).toBe("no-text");
    expect(blankRes.pageCount).toBe(1);
    expect(blankRes.review?.flags.some((f) => f.code === "page_skipped")).toBe(false);
  });

  it("treats a dangling trailer /Encrypt as encrypted", async () => {
    const fakeEnc = assemblePdf(
      [
        { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { id: 2, body: "<< /Type /Pages /Kids [4 0 R] /Count 1 >>" },
        { id: 3, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
        {
          id: 4,
          body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
        },
        { id: 5, body: "<< /Length 52 >>\nstream\nBT /F1 12 Tf 1 0 0 1 50 720 Tm (FakeEnc) Tj ET\nendstream" },
      ],
      1,
      "/Encrypt 6 0 R ",
    );
    const res = await extractPdf(fakeEnc, { review: true });
    expect(res.emptyReason).toBe("encrypted");
    expect(res.review?.tier).toBe("review_required");
  });

  it("still opens owner-password PDFs and rejects user-password PDFs", async () => {
    const userEnc = new Uint8Array(readFileSync(new URL("./fixtures/encrypted/enc-user.pdf", import.meta.url)));
    const userRes = await extractPdf(userEnc, { review: true });
    expect(userRes.emptyReason).toBe("encrypted");

    const ownerEnc = new Uint8Array(readFileSync(new URL("./fixtures/encrypted/enc-owner-only.pdf", import.meta.url)));
    const ownerRes = await extractPdf(ownerEnc, { review: true });
    expect(ownerRes.emptyReason).toBeUndefined();
    expect(ownerRes.review?.flags.some((f) => f.code === "encrypted_permissions_only")).toBe(true);
  });

  it("rejects truncated and non-PDF inputs without throwing", async () => {
    const native = buildNativeTextPdf([[{ text: "Hello", x: 50, y: 720 }]]);
    const truncated = await extractPdf(native.subarray(0, Math.floor(native.length * 0.6)), { review: true });
    expect(truncated.emptyReason).toBe("invalid-pdf");
    const junk = await extractPdf(new TextEncoder().encode("%PDF-1.4\nnot a trailer"), { review: true });
    expect(junk.emptyReason).toBe("invalid-pdf");
    const empty = await extractPdf(new Uint8Array(), { review: true });
    expect(empty.emptyReason).toBe("not-a-pdf");
  });
});
