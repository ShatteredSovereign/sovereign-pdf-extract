/**
 * Seeded synthetic native PDF fixtures for scripts/bench.mjs.
 *
 * Every PDF is built in code from a fixed seed, so the same bytes (and the same
 * input SHA-256) are produced on every machine. Nothing here comes from a real document.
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
function mulberry32(seed) {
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
function assemble(objects) {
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

const text = (value, x, y, size = 10, mode = 0) =>
  "BT /F1 " + String(size) + " Tf " + String(mode) + " Tr 1 0 0 1 " + String(x) + " " + String(y) + " Tm (" + escapeText(value) + ") Tj ET";

const ACCOUNTS = ["Cash", "Accounts Receivable", "Inventory", "Prepaid Insurance", "Equipment", "Accounts Payable", "Accrued Payroll", "Sales Revenue", "Cost of Goods Sold", "Rent Expense", "Utilities", "Depreciation"];
const money = (n) => "$" + n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** Render one small scanned-looking image (grayscale-free RGB) as a Flate image XObject body. */
function scanImage() {
  const w = 420;
  const h = 150;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#000";
  ctx.font = "bold 28px DejaVu Sans";
  ctx.fillText("RECEIPT 4471", 20, 50);
  ctx.fillText("TOTAL $318.40", 20, 110);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  const comp = deflateSync(rgb);
  return Buffer.concat([
    Buffer.from("<< /Type /XObject /Subtype /Image /Width " + String(w) + " /Height " + String(h) + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length " + String(comp.length) + " >>\nstream\n"),
    comp,
    Buffer.from("\nendstream"),
  ]);
}

/**
 * Build a native multi-page PDF. Pages: heading, two body lines, a 4-column table of 14 rows.
 * With probability about 1/12 a page also carries invisible text; about 1/20 carries a scanned image.
 */
export function buildBenchPdf(pageCount, seed) {
  const rng = mulberry32(seed);
  const objects = [];
  const pageIds = [];
  let nextId = 5;
  const imageId = 4;
  objects.push([imageId, scanImage()]);
  for (let p = 0; p < pageCount; p += 1) {
    const contentId = nextId++;
    const pageId = nextId++;
    pageIds.push(pageId);
    const lines = [
      text("General Ledger - Section " + String(p + 1), 50, 750, 16),
      text("Synthetic benchmark page " + String(p + 1) + " of " + String(pageCount) + ". All figures are generated.", 50, 726),
      text("Balances below are carried forward from the prior period and tie to the trial balance.", 50, 712),
      text("Account", 50, 688, 11),
      text("Debit", 290, 688, 11),
      text("Credit", 380, 688, 11),
      text("Balance", 470, 688, 11),
    ];
    let balance = Math.round(rng() * 50000);
    for (let r = 0; r < 14; r += 1) {
      const y = 668 - r * 22;
      const debit = Math.round(rng() * 900000) / 100;
      const credit = rng() < 0.5 ? Math.round(rng() * 400000) / 100 : 0;
      balance += debit - credit;
      lines.push(
        text(ACCOUNTS[Math.floor(rng() * ACCOUNTS.length)] + " " + String(1000 + Math.floor(rng() * 8999)), 50, y),
        text(money(debit), 290, y),
        text(credit ? money(credit) : "-", 380, y),
        text(money(balance), 470, y),
      );
    }
    lines.push(text("Prepared from synthetic source records. Page " + String(p + 1), 50, 330));
    const invisible = rng() < 1 / 12;
    const scanned = rng() < 1 / 20;
    if (invisible) lines.push(text("ADJUSTED TOTAL " + money(Math.round(rng() * 900000) / 100), 50, 300, 10, 3));
    if (scanned) lines.push("q 300 0 0 107 50 150 cm /Im1 Do Q");
    const stream = lines.join("\n");
    objects.push([contentId, "<< /Length " + String(stream.length) + " >>\nstream\n" + stream + "\nendstream"]);
    objects.push([
      pageId,
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> /Contents " + String(contentId) + " 0 R >>",
    ]);
  }
  return assemble([
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [" + pageIds.map((id) => String(id) + " 0 R").join(" ") + "] /Count " + String(pageIds.length) + " >>"],
    [3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
    ...objects,
  ]);
}

/** Build a seeded corpus of documents with 1 to 25 pages each. */
export function buildCorpus(count, seed) {
  const rng = mulberry32(seed);
  const docs = [];
  for (let i = 0; i < count; i += 1) {
    const pages = 1 + Math.floor(rng() * 25);
    docs.push({ pages, bytes: buildBenchPdf(pages, seed + i * 7919) });
  }
  return docs;
}
