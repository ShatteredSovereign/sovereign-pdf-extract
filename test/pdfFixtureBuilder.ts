/**
 * Deterministic synthetic PDF and raster fixture builders for unit, integration and hostile tests.
 */

import { deflateSync } from "node:zlib";

function escapePdfString(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

interface PdfObjectEntry {
  readonly id: number;
  readonly body: string | Buffer;
}

/** Assemble a valid PDF 1.4 document with exact xref byte offsets. */
export function assemblePdf(objects: readonly PdfObjectEntry[], rootId: number, extraTrailer = ""): Uint8Array {
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "binary")];
  const offsets = new Map<number, number>();
  let pos = chunks[0]!.length;

  for (const obj of objects) {
    offsets.set(obj.id, pos);
    const header = Buffer.from(`${String(obj.id)} 0 obj\n`, "binary");
    const body = typeof obj.body === "string" ? Buffer.from(obj.body, "binary") : obj.body;
    const footer = Buffer.from("\nendobj\n", "binary");
    chunks.push(header, body, footer);
    pos += header.length + body.length + footer.length;
  }

  const maxId = Math.max(...objects.map((o) => o.id));
  const xrefOffset = pos;
  let xref = `xref\n0 ${String(maxId + 1)}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) {
    const off = offsets.get(id);
    xref += off !== undefined ? `${String(off).padStart(10, "0")} 00000 n \n` : "0000000000 65535 f \n";
  }
  const trailer = `trailer\n<< /Size ${String(maxId + 1)} /Root ${String(rootId)} 0 R ${extraTrailer}>>\nstartxref\n${String(xrefOffset)}\n%%EOF\n`;
  chunks.push(Buffer.from(xref + trailer, "binary"));
  return new Uint8Array(Buffer.concat(chunks));
}

/** Build a simple multi-page native text PDF. */
export function buildNativeTextPdf(
  pagesText: readonly (readonly { text: string; x: number; y: number; size?: number; mode?: number }[])[],
  options: { rotate?: 0 | 90 | 180 | 270; extraCatalog?: string; extraPageDict?: string; incrementalUpdate?: boolean } = {},
): Uint8Array {
  const objects: PdfObjectEntry[] = [];
  const pageIds: number[] = [];
  const fontId = 3;
  let nextId = 4;

  for (const items of pagesText) {
    const contentId = nextId++;
    const pageId = nextId++;
    pageIds.push(pageId);
    const cmds = items.map((it) => {
      const modeCmd = it.mode !== undefined ? `${String(it.mode)} Tr ` : "0 Tr ";
      return `BT /F1 ${String(it.size ?? 12)} Tf ${modeCmd}1 0 0 1 ${String(it.x)} ${String(it.y)} Tm (${escapePdfString(it.text)}) Tj ET`;
    });
    const stream = cmds.join("\n");
    objects.push({
      id: contentId,
      body: `<< /Length ${String(Buffer.byteLength(stream, "binary"))} >>\nstream\n${stream}\nendstream`,
    });
    const rot = options.rotate !== undefined && options.rotate !== 0 ? ` /Rotate ${String(options.rotate)}` : "";
    const extraPage = options.extraPageDict ? ` ${options.extraPageDict}` : "";
    objects.push({
      id: pageId,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]${rot} /Resources << /Font << /F1 ${String(fontId)} 0 R >> >> /Contents ${String(contentId)} 0 R${extraPage} >>`,
    });
  }

  const allObjects: PdfObjectEntry[] = [
    { id: 1, body: `<< /Type /Catalog /Pages 2 0 R ${options.extraCatalog ?? ""}>>` },
    { id: 2, body: `<< /Type /Pages /Kids [${pageIds.map((id) => `${String(id)} 0 R`).join(" ")}] /Count ${String(pageIds.length)} >>` },
    { id: fontId, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
    ...objects,
  ];
  const base = assemblePdf(allObjects, 1);
  if (options.incrementalUpdate) {
    const extra = Buffer.from("\n% incremental update\nstartxref\n0\n%%EOF\n", "binary");
    return new Uint8Array(Buffer.concat([Buffer.from(base), extra]));
  }
  return base;
}

/** Build a financial-table PDF with aligned numeric columns. */
export function buildFinancialTablePdf(): Uint8Array {
  return buildNativeTextPdf([
    [
      { text: "Infinite Systems LLC - Income Statement (Q4 2026)", x: 50, y: 740, size: 14 },
      { text: "Account", x: 50, y: 700 },
      { text: "Q3 2026", x: 320, y: 700 },
      { text: "Q4 2026", x: 450, y: 700 },
      { text: "Consulting Revenue", x: 50, y: 675 },
      { text: "$42,500.00", x: 320, y: 675 },
      { text: "$58,750.00", x: 450, y: 675 },
      { text: "Cloud Infrastructure", x: 50, y: 655 },
      { text: "$1,200.00", x: 320, y: 655 },
      { text: "$1,450.00", x: 450, y: 655 },
      { text: "Hardware & Lab", x: 50, y: 635 },
      { text: "$3,800.00", x: 320, y: 635 },
      { text: "$4,100.00", x: 450, y: 635 },
      { text: "Net Income", x: 50, y: 615 },
      { text: "$37,500.00", x: 320, y: 615 },
      { text: "$53,200.00", x: 450, y: 615 },
    ],
  ]);
}

/** Build a scanned image-only PDF embedding an RGB bitmap (optionally with an invisible OCR layer). */
export function buildScannedPdf(
  rgbPixels: Uint8Array,
  imgWidth: number,
  imgHeight: number,
  hiddenTextItems: readonly { text: string; x: number; y: number; size?: number }[] = [],
): Uint8Array {
  const compressed = deflateSync(Buffer.from(rgbPixels));
  const imgHeader = Buffer.from(
    `<< /Type /XObject /Subtype /Image /Width ${String(imgWidth)} /Height ${String(imgHeight)} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${String(compressed.length)} >>\nstream\n`,
    "binary",
  );
  const imgBody = Buffer.concat([imgHeader, compressed, Buffer.from("\nendstream", "binary")]);

  const hiddenCmds = hiddenTextItems.map(
    (it) => `BT /F1 ${String(it.size ?? 14)} Tf 3 Tr 1 0 0 1 ${String(it.x)} ${String(it.y)} Tm (${escapePdfString(it.text)}) Tj ET`,
  );
  const contentStream = [`q 612 0 0 792 0 0 cm /Im1 Do Q`, ...hiddenCmds].join("\n");

  const objects: PdfObjectEntry[] = [
    { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { id: 2, body: "<< /Type /Pages /Kids [4 0 R] /Count 1 >>" },
    { id: 3, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
    {
      id: 4,
      body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 6 0 R >> >> /Contents 5 0 R >>",
    },
    {
      id: 5,
      body: `<< /Length ${String(Buffer.byteLength(contentStream, "binary"))} >>\nstream\n${contentStream}\nendstream`,
    },
    { id: 6, body: imgBody },
  ];
  return assemblePdf(objects, 1);
}

/** Build a hostile PDF with JS OpenAction, Launch action (calc.exe), FreeText annotation and AcroForm field. */
export function buildHostileActionsAndFormsPdf(): Uint8Array {
  const stream = "BT /F1 12 Tf 1 0 0 1 72 720 Tm (Invoice #2026-001 Total $125.00 - please verify carefully.) Tj ET";
  const objects: PdfObjectEntry[] = [
    {
      id: 1,
      body: "<< /Type /Catalog /Pages 2 0 R /OpenAction 7 0 R /AcroForm << /Fields [10 0 R] >> >>",
    },
    { id: 2, body: "<< /Type /Pages /Kids [4 0 R] /Count 1 >>" },
    { id: 3, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
    {
      id: 4,
      body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R /Annots [8 0 R 9 0 R 10 0 R] >>",
    },
    {
      id: 5,
      body: `<< /Length ${String(Buffer.byteLength(stream, "binary"))} >>\nstream\n${stream}\nendstream`,
    },
    { id: 7, body: "<< /S /JavaScript /JS (app.alert('pwn')) >>" },
    {
      id: 8,
      body: "<< /Type /Annot /Subtype /Link /Rect [50 650 200 680] /A << /S /Launch /F (calc.exe) >> >>",
    },
    {
      id: 9,
      body: "<< /Type /Annot /Subtype /FreeText /Rect [50 600 250 630] /Contents (Reviewer note: verify vendor) >>",
    },
    {
      id: 10,
      body: "<< /Type /Annot /Subtype /Widget /FT /Tx /T (AccountNumber) /V (1040) /Rect [50 550 200 570] >>",
    },
  ];
  return assemblePdf(objects, 1);
}

/** Build a hostile PDF with a circular page-tree loop. */
export function buildPageTreeLoopPdf(): Uint8Array {
  const objects: PdfObjectEntry[] = [
    { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { id: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { id: 3, body: "<< /Type /Pages /Parent 2 0 R /Kids [2 0 R] /Count 1 >>" },
  ];
  return assemblePdf(objects, 1);
}

/** Build a flate-bomb PDF whose small compressed content stream expands to `inflatedBytes`. */
export function buildFlateBombPdf(inflatedBytes = 120 * 1024 * 1024): Uint8Array {
  const raw = Buffer.alloc(inflatedBytes, 0x20); // spaces compress ~1000:1
  const compressed = deflateSync(raw);
  const streamHeader = Buffer.from(
    `<< /Filter /FlateDecode /Length ${String(compressed.length)} >>\nstream\n`,
    "binary",
  );
  const streamBody = Buffer.concat([streamHeader, compressed, Buffer.from("\nendstream", "binary")]);
  const objects: PdfObjectEntry[] = [
    { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { id: 2, body: "<< /Type /Pages /Kids [4 0 R] /Count 1 >>" },
    { id: 3, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
    {
      id: 4,
      body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
    },
    { id: 5, body: streamBody },
  ];
  return assemblePdf(objects, 1);
}
