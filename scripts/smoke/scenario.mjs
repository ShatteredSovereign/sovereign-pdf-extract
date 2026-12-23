import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { extractPdf, extractPdfText } from "sovereign-pdf-extract";

function makeTinyPdf(text) {
  const stream = "BT /F1 12 Tf 1 0 0 1 50 720 Tm (" + text + ") Tj ET";
  const objs = [
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>"],
    [3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
    [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>"],
    [5, "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream"],
  ];
  const chunks = [Buffer.from("%PDF-1.4\n")];
  let pos = chunks[0].length;
  const offs = new Map();
  for (const [id, body] of objs) {
    offs.set(id, pos);
    const h = Buffer.from(id + " 0 obj\n");
    const b = Buffer.from(body);
    const f = Buffer.from("\nendobj\n");
    chunks.push(h, b, f);
    pos += h.length + b.length + f.length;
  }
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  for (let i = 1; i <= 5; i += 1) {
    xref += String(offs.get(i)).padStart(10, "0") + " 00000 n \n";
  }
  chunks.push(Buffer.from(xref + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + pos + "\n%%EOF\n"));
  return new Uint8Array(Buffer.concat(chunks));
}

const pdf = makeTinyPdf("Smoke Test Financial Ledger Total $1,250.00 Verified 2026");

// 1. Library API (in-process and isolated)
const text = await extractPdfText(pdf);
assert.ok(text.includes("Smoke Test Financial Ledger"), "extractPdfText should return text");

const res = await extractPdf(pdf, { review: true, isolate: true });
assert.equal(res.review?.tier, "clean");
assert.equal(res.review?.fidelityScore, 100);
assert.equal(res.pages.length, 1);

// 2. Installed CLI executable
const tmp = mkdtempSync(join(tmpdir(), "pdf-smoke-cli-"));
try {
  const filePath = join(tmp, "smoke.pdf");
  writeFileSync(filePath, pdf);
  const bin = resolve("node_modules/.bin/sovereign-pdf-extract" + (process.platform === "win32" ? ".cmd" : ""));
  const run = spawnSync(bin, ["extract", filePath, "--json", "--review"], {
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  assert.equal(run.status, 0, "CLI extract should exit 0: " + run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.review.tier, "clean");
  assert.ok(parsed.text.includes("$1,250.00"));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log("smoke scenario: API + isolated sandbox + CLI passed.");
