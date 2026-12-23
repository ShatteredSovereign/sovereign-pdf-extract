/**
 * Deterministic synthetic PDF fixtures for scripts/demo.mjs.
 *
 * Every file is built in code from fixed content, so nothing here comes from a
 * real document. The ledger, scanned invoice and flate bomb match the inputs
 * used by scripts/benchmark.mjs.
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const { createCanvas, GlobalFonts } = createRequire(import.meta.url)("@napi-rs/canvas");
// Render with the bundled DejaVu Sans Bold so the fixture is identical on every OS.
GlobalFonts.registerFromPath(
  fileURLToPath(new URL("../../test/fixtures/fonts/DejaVuSans-Bold.ttf", import.meta.url)),
  "DejaVu Sans",
);

const escapeText = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

/** Assemble a PDF 1.4 file from [id, body] object entries with correct xref offsets. */
function assemble(objects, rootId) {
  const chunks = [Buffer.from("%PDF-1.4\n")];
  let pos = chunks[0].length;
  const offsets = new Map();
  for (const [id, body] of objects) {
    offsets.set(id, pos);
    const header = Buffer.from(String(id) + " 0 obj\n");
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body, "binary");
    const footer = Buffer.from("\nendobj\n");
    chunks.push(header, bytes, footer);
    pos += header.length + bytes.length + footer.length;
  }
  const maxId = Math.max(...objects.map(([id]) => id));
  let xref = "xref\n0 " + String(maxId + 1) + "\n0000000000 65535 f \n";
  for (let i = 1; i <= maxId; i += 1) {
    xref += offsets.has(i) ? String(offsets.get(i)).padStart(10, "0") + " 00000 n \n" : "0000000000 65535 f \n";
  }
  const trailer = "trailer\n<< /Size " + String(maxId + 1) + " /Root " + String(rootId) + " 0 R >>\nstartxref\n" + String(pos) + "\n%%EOF\n";
  chunks.push(Buffer.from(xref + trailer));
  return new Uint8Array(Buffer.concat(chunks));
}

/** Build a text PDF whose pages are arrays of content-stream lines. */
function textPdf(pages) {
  const objects = [];
  const pageIds = [];
  let nextId = 4;
  for (const lines of pages) {
    const contentId = nextId++;
    const pageId = nextId++;
    pageIds.push(pageId);
    const stream = lines.join("\n");
    objects.push([contentId, "<< /Length " + String(stream.length) + " >>\nstream\n" + stream + "\nendstream"]);
    objects.push([
      pageId,
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents " + String(contentId) + " 0 R >>",
    ]);
  }
  return assemble(
    [
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Kids [" + pageIds.map((id) => String(id) + " 0 R").join(" ") + "] /Count " + String(pageIds.length) + " >>"],
      [3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
      ...objects,
    ],
    1,
  );
}

const text = (value, x, y, mode = 0) =>
  "BT /F1 11 Tf " + String(mode) + " Tr 1 0 0 1 " + String(x) + " " + String(y) + " Tm (" + escapeText(value) + ") Tj ET";

/** 20-page native financial ledger with three aligned columns per line. */
export function buildLedgerPdf(pageCount = 20) {
  const pages = [];
  for (let p = 0; p < pageCount; p += 1) {
    const lines = [];
    for (let r = 0; r < 18; r += 1) {
      const y = 740 - r * 30;
      lines.push(
        text("Page " + String(p + 1) + " Ledger Line " + String(r + 1), 50, y),
        text("$" + ((r + 1) * 125).toFixed(2), 320, y),
        text("$" + ((r + 1) * 150).toFixed(2), 460, y),
      );
    }
    pages.push(lines);
  }
  return textPdf(pages);
}

/** 1-page statement whose visible total is 100.00 with an invisible 900.00 drawn under it (rendering mode 3). */
export function buildShadowAttackPdf() {
  return textPdf([
    [
      text("Account Statement - December 2026", 50, 740),
      text("Invoice Total Amount Due: 100.00 USD (payable net 30 days)", 50, 700),
      text("900.00", 50, 670, 3),
    ],
  ]);
}

/** 1-page image-only PDF of a rendered invoice (no text layer). */
export function buildScannedInvoicePdf() {
  const width = 900;
  const height = 450;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#000";
  ctx.font = "bold 36px DejaVu Sans";
  ctx.fillText("INVOICE 2026-Q4", 40, 90);
  ctx.fillText("SUBTOTAL $1,200.00", 40, 170);
  ctx.fillText("TOTAL DUE $1,296.00", 40, 250);
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  const compressed = deflateSync(Buffer.from(rgb));
  const content = "q 612 0 0 792 0 0 cm /Im1 Do Q";
  const image = Buffer.concat([
    Buffer.from(
      "<< /Type /XObject /Subtype /Image /Width " + String(width) + " /Height " + String(height) +
        " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length " + String(compressed.length) + " >>\nstream\n",
    ),
    compressed,
    Buffer.from("\nendstream"),
  ]);
  return assemble(
    [
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>"],
      [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 6 0 R >> >> /Contents 5 0 R >>"],
      [5, "<< /Length " + String(content.length) + " >>\nstream\n" + content + "\nendstream"],
      [6, image],
    ],
    1,
  );
}

/** 1-page PDF whose content stream inflates to inflatedBytes of spaces. */
export function buildFlateBombPdf(inflatedBytes = 180 * 1024 * 1024) {
  const compressed = deflateSync(Buffer.alloc(inflatedBytes, 0x20));
  const body = Buffer.concat([
    Buffer.from("<< /Filter /FlateDecode /Length " + String(compressed.length) + " >>\nstream\n"),
    compressed,
    Buffer.from("\nendstream"),
  ]);
  return assemble(
    [
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>"],
      [3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
      [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>"],
      [5, body],
    ],
    1,
  );
}
