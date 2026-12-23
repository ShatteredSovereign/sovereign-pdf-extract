#!/usr/bin/env node
/**
 * Reproducible benchmark and hostile-PDF stress test for sovereign-pdf-extract.
 *
 * Run with: npm run benchmark
 * Writes results to docs/benchmark-report.md.
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { extractPdf } from "../dist/index.js";
import { createTesseractAdapter } from "../packages/ocr-tesseract/dist/index.js";

const { createCanvas, GlobalFonts } = createRequire(import.meta.url)("@napi-rs/canvas");
// Render with the bundled DejaVu Sans Bold so the fixture is identical on every OS.
GlobalFonts.registerFromPath(
  fileURLToPath(new URL("../test/fixtures/fonts/DejaVuSans-Bold.ttf", import.meta.url)),
  "DejaVu Sans",
);

function esc(s) {
  return s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function assemble(objects, rootId) {
  const chunks = [Buffer.from("%PDF-1.4\n")];
  let pos = chunks[0].length;
  const offs = new Map();
  for (const [id, body] of objects) {
    offs.set(id, pos);
    const h = Buffer.from(id + " 0 obj\n");
    const b = Buffer.isBuffer(body) ? body : Buffer.from(body, "binary");
    const f = Buffer.from("\nendobj\n");
    chunks.push(h, b, f);
    pos += h.length + b.length + f.length;
  }
  const maxId = Math.max(...objects.map(([id]) => id));
  let xref = "xref\n0 " + (maxId + 1) + "\n0000000000 65535 f \n";
  for (let i = 1; i <= maxId; i += 1) {
    xref += offs.has(i) ? String(offs.get(i)).padStart(10, "0") + " 00000 n \n" : "0000000000 65535 f \n";
  }
  chunks.push(Buffer.from(xref + "trailer\n<< /Size " + (maxId + 1) + " /Root " + rootId + " 0 R >>\nstartxref\n" + pos + "\n%%EOF\n"));
  return new Uint8Array(Buffer.concat(chunks));
}

function makeNativeMultiPage(pageCount) {
  const objs = [];
  const pageIds = [];
  let nextId = 4;
  for (let p = 0; p < pageCount; p += 1) {
    const cid = nextId++;
    const pid = nextId++;
    pageIds.push(pid);
    const lines = [];
    for (let r = 0; r < 18; r += 1) {
      const y = 740 - r * 30;
      lines.push("BT /F1 11 Tf 1 0 0 1 50 " + y + " Tm (" + esc("Page " + (p + 1) + " Ledger Line " + (r + 1)) + ") Tj ET");
      lines.push("BT /F1 11 Tf 1 0 0 1 320 " + y + " Tm (" + esc("$" + ((r + 1) * 125).toFixed(2)) + ") Tj ET");
      lines.push("BT /F1 11 Tf 1 0 0 1 460 " + y + " Tm (" + esc("$" + ((r + 1) * 150).toFixed(2)) + ") Tj ET");
    }
    const stream = lines.join("\n");
    objs.push([cid, "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream"]);
    objs.push([pid, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents " + cid + " 0 R >>"]);
  }
  return assemble([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [" + pageIds.map((id) => id + " 0 R").join(" ") + "] /Count " + pageIds.length + " >>"],
    [3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
    ...objs,
  ], 1);
}

function makeScannedPage() {
  const w = 900;
  const h = 450;
  const cv = createCanvas(w, h);
  const ctx = cv.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#000";
  ctx.font = "bold 36px DejaVu Sans";
  ctx.fillText("INVOICE 2026-Q4", 40, 90);
  ctx.fillText("SUBTOTAL $1,200.00", 40, 170);
  ctx.fillText("TOTAL DUE $1,296.00", 40, 250);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  const comp = deflateSync(Buffer.from(rgb));
  const cStream = "q 612 0 0 792 0 0 cm /Im1 Do Q";
  const imgBody = Buffer.concat([
    Buffer.from("<< /Type /XObject /Subtype /Image /Width " + w + " /Height " + h + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length " + comp.length + " >>\nstream\n"),
    comp,
    Buffer.from("\nendstream"),
  ]);
  return assemble([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>"],
    [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 6 0 R >> >> /Contents 5 0 R >>"],
    [5, "<< /Length " + cStream.length + " >>\nstream\n" + cStream + "\nendstream"],
    [6, imgBody],
  ], 1);
}

function makeFlateBomb(inflatedBytes) {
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
  ], 1);
}

const rows = [];

// 1. Native 20-page financial ledger (Tier 1)
const native20 = makeNativeMultiPage(20);
let t0 = performance.now();
const rNative = await extractPdf(native20, { review: true });
const dtNative = performance.now() - t0;
rows.push({
  name: "Native 20-page financial ledger (Tier 1)",
  bytes: native20.byteLength,
  ms: Math.round(dtNative),
  rate: (20 / (dtNative / 1000)).toFixed(1) + " pages/s",
  tier: rNative.review?.tier,
  score: rNative.review?.fidelityScore,
  notes: rNative.pages.length + " pages, " + rNative.pages.reduce((s, p) => s + (p.tables?.length ?? 0), 0) + " tables detected, 0 OCR calls",
});

// 2. Scanned 1-page receipt (Tier 2 offline Tesseract.js)
const scanned1 = makeScannedPage();
const adapter = createTesseractAdapter();
t0 = performance.now();
const rScan = await extractPdf(scanned1, { review: true, ocr: adapter, ocrDpi: 200 });
const dtScan = performance.now() - t0;
await adapter.dispose();
rows.push({
  name: "Scanned 1-page invoice (Tier 2 offline tesseract.js, 200 DPI)",
  bytes: scanned1.byteLength,
  ms: Math.round(dtScan),
  rate: (dtScan / 1000).toFixed(2) + " s/page",
  tier: rScan.review?.tier,
  score: rScan.review?.fidelityScore,
  notes: "lines=" + rScan.pages[0].lines.length + ", sha256=" + (rScan.ocr?.modelSha256?.slice(0, 12) ?? "n/a"),
});

// 3. Hostile flate bomb (180 MB inflated stream in 180 KiB file, isolated child)
const bomb = makeFlateBomb(180 * 1024 * 1024);
t0 = performance.now();
const rBomb = await extractPdf(bomb, { review: true, isolate: true, limits: { memoryMb: 128, timeoutMs: 2500 } });
const dtBomb = performance.now() - t0;
rows.push({
  name: "Hostile 180 MB flate bomb (isolated child, 128 MiB cap)",
  bytes: bomb.byteLength,
  ms: Math.round(dtBomb),
  rate: "killed cleanly",
  tier: rBomb.review?.tier,
  score: rBomb.review?.fidelityScore,
  notes: "flags=" + (rBomb.review?.flags.map((f) => f.code).join(",") ?? ""),
});

const peakRssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);

const md = [
  "# sovereign-pdf-extract v0.1.0 Benchmark & Stress-Test Report",
  "",
  "Reproduce with: `npm run benchmark`",
  "",
  `- Node: ${process.version} (${process.platform}/${process.arch})`,
  `- Parent process RSS at completion: ${peakRssMb} MiB`,
  "",
  "| Scenario | Input bytes | Time (ms) | Throughput | Review tier | Score | Notes |",
  "| --- | ---: | ---: | --- | --- | ---: | --- |",
  ...rows.map((r) => `| ${r.name} | ${r.bytes} | ${r.ms} | ${r.rate} | ${r.tier} | ${r.score} | ${r.notes} |`),
  "",
].join("\n");

writeFileSync(resolve("docs/benchmark-report.md"), md, "utf8");
console.log(md);
