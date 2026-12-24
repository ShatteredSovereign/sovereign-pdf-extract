/**
 * Seeded synthetic PDF fixtures for scripts/launch-benchmark.mjs.
 *
 * Every PDF is built in code (fixed seeds, bundled font), so the same bytes and input
 * SHA-256 are produced on every machine. Nothing here comes from a real document.
 * Each accuracy fixture returns the exact lines the page was drawn with, so the
 * extracted text can be compared line by line against what the file contains.
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const { createCanvas, GlobalFonts } = createRequire(import.meta.url)("@napi-rs/canvas");
GlobalFonts.registerFromPath(
  fileURLToPath(new URL("../../test/fixtures/fonts/DejaVuSans-Bold.ttf", import.meta.url)),
  "DejaVu Sans",
);

/** Small deterministic generator. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const escapeText = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

/** Assemble a PDF 1.4 file from [id, body] object entries with correct xref offsets. */
export function assemble(objects) {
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
  chunks.push(Buffer.from(xref + "trailer\n<< /Size " + String(maxId + 1) + " /Root 1 0 R >>\nstartxref\n" + String(pos) + "\n%%EOF\n"));
  return new Uint8Array(Buffer.concat(chunks));
}

/** One text item: content, position, size, rendering mode, and an optional text matrix. */
const item = (text, x, y, size = 11, mode = 0, matrix) => ({ text, x, y, size, mode, matrix });

function itemOps(it) {
  const m = it.matrix ?? [1, 0, 0, 1];
  return (
    "BT /F1 " + String(it.size) + " Tf " + String(it.mode) + " Tr " +
    m.join(" ") + " " + String(it.x) + " " + String(it.y) + " Tm (" + escapeText(it.text) + ") Tj ET"
  );
}

/** Build a native-text PDF. `pages` is an array of arrays of text items; `rotations[i]` sets /Rotate. */
export function textPdf(pages, rotations = []) {
  const objs = [];
  const pageIds = [];
  let nextId = 4;
  pages.forEach((items, i) => {
    const cid = nextId++;
    const pid = nextId++;
    pageIds.push(pid);
    const stream = items.map(itemOps).join("\n");
    const rot = rotations[i] ? " /Rotate " + String(rotations[i]) : "";
    objs.push([cid, "<< /Length " + String(Buffer.byteLength(stream, "binary")) + " >>\nstream\n" + stream + "\nendstream"]);
    objs.push([
      pid,
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]" + rot + " /Resources << /Font << /F1 3 0 R >> >> /Contents " + cid + " 0 R >>",
    ]);
  });
  return assemble([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [" + pageIds.map((id) => id + " 0 R").join(" ") + "] /Count " + pageIds.length + " >>"],
    [3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
    ...objs,
  ]);
}

const WORDS = ["ledger", "invoice", "balance", "vendor", "receipt", "payroll", "deposit", "accrual", "credit", "audit", "quarter", "statement"];

function sentence(rand, n) {
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(WORDS[Math.floor(rand() * WORDS.length)]);
  const s = out.join(" ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const money = (n) => (n < 0 ? "-$" : "$") + Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

function singleColumn(seed) {
  const rand = mulberry32(seed);
  const items = [item("Monthly Operations Summary", 50, 740, 16)];
  const expected = ["Monthly Operations Summary"];
  for (let i = 0; i < 30; i += 1) {
    const line = "Line " + String(i + 1) + ": " + sentence(rand, 7) + ".";
    items.push(item(line, 50, 710 - i * 18));
    expected.push(line);
  }
  return { name: "single-column prose (31 lines)", pages: [items], expected: [expected] };
}

function multiPage(seed) {
  const rand = mulberry32(seed);
  const pages = [];
  const expected = [];
  for (let p = 0; p < 5; p += 1) {
    const items = [];
    const exp = [];
    for (let i = 0; i < 25; i += 1) {
      const line = "Page " + String(p + 1) + " row " + String(i + 1) + " " + sentence(rand, 6);
      items.push(item(line, 50, 740 - i * 22));
      exp.push(line);
    }
    pages.push(items);
    expected.push(exp);
  }
  return { name: "multi-page single column (5 pages)", pages, expected };
}

function twoColumnInterleaved(seed, rightFirst = false) {
  const rand = mulberry32(seed);
  const items = [item("Two Column Bulletin", 50, 750, 16)];
  const left = [];
  const right = [];
  for (let i = 0; i < 24; i += 1) {
    left.push("L" + String(i + 1) + " " + sentence(rand, 4));
    right.push("R" + String(i + 1) + " " + sentence(rand, 4));
  }
  for (let i = 0; i < 24; i += 1) {
    const y = 720 - i * 20;
    const pair = rightFirst
      ? [item(right[i], 330, y), item(left[i], 50, y)]
      : [item(left[i], 50, y), item(right[i], 330, y)];
    items.push(...pair);
  }
  return {
    name: rightFirst ? "two columns, right column drawn first" : "two columns, interleaved drawing order",
    pages: [items],
    expected: [["Two Column Bulletin", ...left, ...right]],
  };
}

function threeColumn(seed) {
  const rand = mulberry32(seed);
  const items = [];
  const cols = [[], [], []];
  for (let i = 0; i < 20; i += 1) {
    for (let c = 0; c < 3; c += 1) cols[c].push(String.fromCharCode(65 + c) + String(i + 1) + " " + sentence(rand, 2));
  }
  for (let i = 0; i < 20; i += 1) {
    const y = 720 - i * 20;
    items.push(item(cols[0][i], 40, y), item(cols[1][i], 230, y), item(cols[2][i], 420, y));
  }
  return { name: "three columns of prose", pages: [items], expected: [[...cols[0], ...cols[1], ...cols[2]]] };
}

function financialTable(seed) {
  const rand = mulberry32(seed);
  const header = ["Account", "Q3 2026", "Q4 2026", "Change"];
  const xs = [50, 300, 390, 480];
  const items = [item("Income Statement", 50, 750, 16)];
  header.forEach((h, c) => items.push(item(h, xs[c], 720)));
  const expected = ["Income Statement", header.join("\t")];
  const labels = ["Consulting Revenue", "Product Sales", "Cloud Infrastructure", "Hardware and Lab", "Rent Expense", "Payroll", "Insurance", "Depreciation", "Utilities", "Net Income"];
  labels.forEach((label, r) => {
    const y = 700 - r * 18;
    const a = Math.round(rand() * 90000) / 100;
    const b = Math.round(rand() * 90000) / 100;
    const cells = [label, money(a), money(b), money(b - a)];
    cells.forEach((c, k) => items.push(item(c, xs[k], y)));
    expected.push(cells.join("\t"));
  });
  return { name: "financial table (label + 3 amount columns)", pages: [items], expected: [expected] };
}

function rotated(rotate) {
  const items = [];
  const expected = [];
  for (let i = 0; i < 12; i += 1) {
    const line = "Rotated row " + String(i + 1) + " of the statement";
    items.push(item(line, 50, 720 - i * 20));
    expected.push(line);
  }
  return { name: "single column on a /Rotate " + String(rotate) + " page", pages: [items], rotations: [rotate], expected: [expected] };
}

function sideways() {
  const items = [];
  const expected = [];
  for (let i = 0; i < 6; i += 1) {
    const line = "Sideways label " + String(i + 1);
    items.push(item(line, 100 + i * 24, 300, 11, 0, [0, 1, -1, 0]));
    expected.push(line);
  }
  return { name: "sideways text (rotated text matrix)", pages: [items], expected: [expected] };
}

function invisibleShadow() {
  const items = [
    item("Account Statement - December 2026", 50, 740),
    item("Invoice Total Amount Due: 100.00 USD", 50, 700),
    item("900.00", 50, 670, 11, 3),
  ];
  return {
    name: "invisible-text shadow (hidden 900.00 under visible 100.00)",
    pages: [items],
    expected: [["Account Statement - December 2026", "Invoice Total Amount Due: 100.00 USD", "900.00"]],
    expectFlag: "invisible_text",
  };
}

export function accuracyFixtures() {
  return [
    singleColumn(0xa11ce),
    multiPage(0xb0b),
    twoColumnInterleaved(0xc0ffee),
    twoColumnInterleaved(0xc0ffee, true),
    threeColumn(0xd00d),
    financialTable(0xfeed),
    rotated(90),
    rotated(180),
    rotated(270),
    sideways(),
    invisibleShadow(),
  ].map((f) => ({ ...f, bytes: textPdf(f.pages, f.rotations ?? []) }));
}

function renderLines(lines, { width = 1000, height = 520, font = "bold 40px DejaVu Sans", angle = 0 } = {}) {
  const cv = createCanvas(width, height);
  const ctx = cv.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#000";
  ctx.font = font;
  ctx.save();
  ctx.translate(width / 2, height / 2);
  ctx.rotate((angle * Math.PI) / 180);
  ctx.translate(-width / 2, -height / 2);
  lines.forEach((line, i) => ctx.fillText(line, 50, 90 + i * 80));
  ctx.restore();
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  return { rgb, width, height };
}

/** Image-only (scanned) PDF from an RGB bitmap. */
export function imagePdf(rgb, width, height) {
  const comp = deflateSync(Buffer.from(rgb));
  const cStream = "q 612 0 0 792 0 0 cm /Im1 Do Q";
  const imgBody = Buffer.concat([
    Buffer.from("<< /Type /XObject /Subtype /Image /Width " + width + " /Height " + height + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length " + comp.length + " >>\nstream\n"),
    comp,
    Buffer.from("\nendstream"),
  ]);
  return assemble([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>"],
    [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 6 0 R >> >> /Contents 5 0 R >>"],
    [5, "<< /Length " + cStream.length + " >>\nstream\n" + cStream + "\nendstream"],
    [6, imgBody],
  ]);
}

export const SCAN_LINES = ["INVOICE 2026-Q4", "SUBTOTAL $1,200.00", "TAX $96.00", "TOTAL DUE $1,296.00", "THANK YOU FOR YOUR BUSINESS"];

export function scannedFixtures() {
  const clean = renderLines(SCAN_LINES);
  const skewed = renderLines(SCAN_LINES, { angle: 3 });
  const lowres = renderLines(SCAN_LINES, { width: 500, height: 260, font: "bold 20px DejaVu Sans" });
  return [
    { name: "clean scan, 5 lines", bytes: imagePdf(clean.rgb, clean.width, clean.height) },
    { name: "scan rotated 3 degrees", bytes: imagePdf(skewed.rgb, skewed.width, skewed.height) },
    { name: "low-resolution scan (half size)", bytes: imagePdf(lowres.rgb, lowres.width, lowres.height) },
  ];
}

/** Flate bomb: a small compressed content stream that inflates to inflatedBytes. */
export function flateBomb(inflatedBytes) {
  const comp = deflateSync(Buffer.alloc(inflatedBytes, 0x20));
  const body = Buffer.concat([
    Buffer.from("<< /Filter /FlateDecode /Length " + comp.length + " >>\nstream\n"),
    comp,
    Buffer.from("\nendstream"),
  ]);
  return assemble([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>"],
    [3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
    [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>"],
    [5, body],
  ]);
}

/** Circular page tree. */
export function pageTreeLoop() {
  return assemble([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"],
    [3, "<< /Type /Pages /Parent 2 0 R /Kids [2 0 R] /Count 1 >>"],
  ]);
}

/** Page whose /Contents is a deeply nested array of arrays. */
export function nestedContentsArray(depth) {
  const stream = "BT /F1 12 Tf 1 0 0 1 50 700 Tm (Nested contents) Tj ET";
  let ref = "5 0 R";
  for (let i = 0; i < depth; i += 1) ref = "[" + ref + "]";
  return assemble([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>"],
    [3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
    [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents " + ref + " >>"],
    [5, "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream"],
  ]);
}

/** Many empty pages in one document. */
export function manyEmptyPages(count) {
  const kids = [];
  const objs = [];
  for (let i = 0; i < count; i += 1) {
    const id = 4 + i;
    kids.push(id + " 0 R");
    objs.push([id, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>"]);
  }
  return assemble([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [" + kids.join(" ") + "] /Count " + count + " >>"],
    ...objs,
  ]);
}

/** Valid PDF whose startxref pointer is wrong (points at byte 9). */
export function brokenXref() {
  const s = Buffer.from(textPdf([[item("Recovered by xref rebuild", 50, 700)]])).toString("binary");
  return new Uint8Array(Buffer.from(s.replace(/startxref\n\d+/, "startxref\n9"), "binary"));
}

/** Valid PDF with a large junk prefix before the %PDF header. */
export function junkPrefix(prefixBytes) {
  const pdf = Buffer.from(textPdf([[item("Header after junk", 50, 700)]]));
  return new Uint8Array(Buffer.concat([Buffer.alloc(prefixBytes, 0x41), pdf]));
}

/** Incremental update appended after %%EOF. */
export function incrementalUpdate() {
  const pdf = Buffer.from(textPdf([[item("Incremental base", 50, 700)]]));
  return new Uint8Array(Buffer.concat([pdf, Buffer.from("\n% incremental update\nstartxref\n0\n%%EOF\n", "binary")]));
}
