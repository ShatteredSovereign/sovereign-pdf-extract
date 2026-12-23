#!/usr/bin/env node
/**
 * Extract text, layout and review flags from the committed conformance PDFs,
 * using only Tier 1 (native text, no OCR, no network).
 *
 * Run from the repository root after `npm run build`:
 *   node examples/extract-pdf.mjs
 * Or pass your own files:
 *   node examples/extract-pdf.mjs path/to/statement.pdf
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { extractPdf } from "../dist/index.js";

const cases = join(import.meta.dirname, "..", "conformance", "cases");
const files = process.argv.length > 2
  ? process.argv.slice(2)
  : ["pdf-native-single-page", "pdf-native-tabular-rows"].map((id) => join(cases, id, "input.pdf"));

for (const file of files) {
  const result = await extractPdf(new Uint8Array(await readFile(file)), { review: true, layout: true });
  console.log(`== ${file}`);
  console.log(result.text.trim());
  const review = result.review;
  console.log(`pages: ${String(result.pages?.length ?? "?")}, review tier: ${review?.tier ?? "n/a"}, score: ${String(review?.fidelityScore ?? "n/a")}`);
  for (const flag of review?.flags ?? []) {
    console.log(`  flag ${flag.severity} ${flag.code}${flag.location?.page === undefined ? "" : " on page " + String(flag.location.page)}`);
  }
  console.log("");
}
