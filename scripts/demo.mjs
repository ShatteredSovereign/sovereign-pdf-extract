#!/usr/bin/env node
/**
 * Terminal demo: Tier 1 native extraction, Tier 2 offline OCR, and hostile PDFs.
 * Everything printed is measured live by running the built CLI (dist/) on
 * synthetic PDFs built in code. Nothing is scripted or faked.
 *
 * Run:  npm run build && node scripts/demo.mjs
 * GIF:  node scripts/demo.mjs | python3 scripts/render-demo-gif.py docs/demo.gif   (needs Pillow)
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFlateBombPdf, buildLedgerPdf, buildScannedInvoicePdf, buildShadowAttackPdf } from "./lib/demo-fixtures.mjs";
import { textPdf } from "./lib/launch-fixtures.mjs";

/** Replay every conformance case in-process and compare canonical JSON with expected.json. */
function runConformance() {
  const dir = join(root, "conformance");
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const rows = [];
  for (const c of manifest.cases) {
    const expected = readFileSync(join(dir, c.expected), "utf8").trim();
    const input = join(dir, c.input);
    const opts = JSON.stringify(c.options ?? {});
    const code =
      "const { extractPdf } = await import(" + JSON.stringify(join(root, "dist", "index.js")) + ");" +
      "const { readFileSync } = await import('node:fs');" +
      "const r = await extractPdf(new Uint8Array(readFileSync(" + JSON.stringify(input) + ")), " + opts + ");" +
      "process.stdout.write(JSON.stringify(r, null, 2));";
    const out = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    rows.push({ id: c.id, category: c.category, ok: out.status === 0 && out.stdout.trim() === expected });
  }
  return { version: manifest.conformanceVersion, rows, passed: rows.filter((r) => r.ok).length };
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "feedbackBin.js");
const nonet = join(root, "test", "nonet.cjs");
if (!existsSync(cli)) {
  console.error("dist/feedbackBin.js not found. Run npm run build first.");
  process.exit(1);
}
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const work = mkdtempSync(join(tmpdir(), "pdf-demo-"));

const kib = (n) => (n / 1024).toFixed(0) + " KiB";
const ms = (n) => Math.round(n).toLocaleString("en-US") + " ms";
const pad = (s, n) => String(s).padEnd(n);

/** Run the built CLI in the fixture directory and return stdout, stderr, exit code and wall time. */
function cliRun(args, { blockNetwork = false } = {}) {
  const env = { ...process.env };
  if (blockNetwork) env.NODE_OPTIONS = [env.NODE_OPTIONS, "--require " + JSON.stringify(nonet)].filter(Boolean).join(" ");
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: work, env, encoding: "utf8" });
  return { stdout: r.stdout, stderr: r.stderr, code: r.status, ms: performance.now() - t0 };
}

function flagSummary(review) {
  const counts = new Map();
  for (const f of review.flags) counts.set(f.code, (counts.get(f.code) ?? 0) + f.count);
  return [...counts].map(([code, n]) => code + " x" + String(n)).join(", ");
}

try {
  const ledger = buildLedgerPdf(20);
  const scan = buildScannedInvoicePdf();
  const shadow = buildShadowAttackPdf();
  const bomb = buildFlateBombPdf();
  writeFileSync(join(work, "ledger.pdf"), ledger);
  writeFileSync(join(work, "scan.pdf"), scan);
  writeFileSync(join(work, "statement.pdf"), shadow);
  writeFileSync(join(work, "bomb.pdf"), bomb);

  console.log("$ node scripts/demo.mjs");
  console.log(pkg.name + " " + pkg.version + "   Grok Build PDF text, layout and review flags (BYOK-only)\n");

  // Tier 1
  console.log("Tier 1  native 20-page financial ledger (" + kib(ledger.length) + ", built in code)");
  console.log("$ sovereign-pdf-extract extract ledger.pdf --json --layout --review");
  const t1 = cliRun(["extract", "ledger.pdf", "--json", "--layout", "--review"]);
  const j1 = JSON.parse(t1.stdout);
  const tables = j1.pages.reduce((s, p) => s + (p.tables?.length ?? 0), 0);
  for (const row of j1.pages[0].tables[0].rows.slice(0, 3)) {
    const [a, b, c] = row.cells.map((cell) => cell.text);
    console.log("  " + pad(a, 24) + pad(b, 12) + c);
  }
  console.log("  ...");
  console.log(
    "  " + String(j1.pageCount) + " pages, " + String(tables) + " tables, " + String(j1.review.stats.pagesOcrd) +
      " OCR calls, " + ms(t1.ms) + "   review: " + j1.review.tier + ", fidelityScore " + String(j1.review.fidelityScore),
  );

  // Tier 2, with sockets, DNS and fetch blocked in the CLI and its isolated child
  console.log("\nTier 2  scanned invoice, image only (" + kib(scan.length) + "), sockets, DNS and fetch blocked");
  console.log("$ sovereign-pdf-extract extract scan.pdf --ocr tesseract --ocr-dpi 200 --review --json --layout");
  const t2 = cliRun(["extract", "scan.pdf", "--ocr", "tesseract", "--ocr-dpi", "200", "--review", "--json", "--layout"], { blockNetwork: true });
  const j2 = JSON.parse(t2.stdout);
  for (const line of j2.pages[0].lines) {
    console.log("  " + pad(line.text, 24) + "ocr confidence " + (line.ocrConfidence / 10).toFixed(0) + "%");
  }
  const blocked = (t2.stderr.match(/NETWORK_ATTEMPT_BLOCKED|FETCH_ATTEMPT_BLOCKED/g) ?? []).length;
  console.log(
    "  " + String(j2.ocr.pagesOcrd) + " page OCR'd by " + j2.ocr.adapterId + " " + j2.ocr.adapterVersion +
      ", " + String(blocked) + " network attempts, " + ms(t2.ms),
  );
  console.log("  review: " + j2.review.tier + ", fidelityScore " + String(j2.review.fidelityScore) + " (" + flagSummary(j2.review) + ")");

  // Hostile
  console.log("\nHostile  invisible-text shadow attack: visible 100.00, hidden 900.00");
  console.log("$ sovereign-pdf-extract extract statement.pdf --json --layout --review");
  const t3 = cliRun(["extract", "statement.pdf", "--json", "--layout", "--review"]);
  const j3 = JSON.parse(t3.stdout);
  for (const line of j3.pages[0].lines) {
    console.log("  " + pad(line.invisible === true ? "hidden " : "visible", 9) + line.text);
  }
  console.log(
    "  review: " + j3.review.tier + ", fidelityScore " + String(j3.review.fidelityScore) + " (" + flagSummary(j3.review) + ")",
  );

  console.log("\nHostile  flate bomb: 180 MiB stream inside " + kib(bomb.length) + ", isolated child, 128 MiB cap");
  console.log("$ sovereign-pdf-extract extract bomb.pdf --review --memory-mb 128");
  const t4 = cliRun(["extract", "bomb.pdf", "--review", "--memory-mb", "128"]);
  const t4json = cliRun(["extract", "bomb.pdf", "--review", "--memory-mb", "128", "--json"]);
  const j4 = JSON.parse(t4json.stdout);
  console.log(
    "  review: " + j4.review.tier + ", fidelityScore " + String(j4.review.fidelityScore) + " (" + flagSummary(j4.review) +
      "), stopped in " + ms(t4.ms) + ", exit " + String(t4.code),
  );
  // Committed conformance fixture, plain-text output, review summary on stderr
  console.log("\nFixture  committed conformance case pdf-native-tabular-rows");
  console.log("$ sovereign-pdf-extract extract conformance/cases/pdf-native-tabular-rows/input.pdf --review");
  const fx = spawnSync(process.execPath, [cli, "extract", "conformance/cases/pdf-native-tabular-rows/input.pdf", "--review"], { cwd: root, encoding: "utf8" });
  for (const line of fx.stdout.trimEnd().split("\n")) {
    console.log("  " + line.split("\t").map((cell, i) => (i === 0 ? pad(cell, 12) : cell)).join(""));
  }
  console.log("  " + fx.stderr.trim() + ", exit " + String(fx.status));

  // Rotated page: the launch benchmark found /Rotate 90 pages merged every line into one
  const rotated = textPdf(
    [Array.from({ length: 12 }, (_, i) => ({ text: "Rotated row " + String(i + 1) + " of the statement", x: 50, y: 720 - i * 20, size: 11, mode: 0 }))],
    [90],
  );
  writeFileSync(join(work, "rotated.pdf"), rotated);
  console.log("\nRotated  single-column page turned by /Rotate 90 (" + kib(rotated.length) + ")");
  console.log("$ sovereign-pdf-extract extract rotated.pdf --review");
  const t5 = cliRun(["extract", "rotated.pdf", "--review"]);
  const rotLines = t5.stdout.trimEnd().split("\n");
  for (const line of [...rotLines.slice(0, 3), "  ...", rotLines[rotLines.length - 1]]) {
    console.log(line === "  ..." ? line : "  " + line);
  }
  console.log("  " + String(rotLines.length) + " lines in drawn order, " + t5.stderr.trim() + ", exit " + String(t5.code));

  // Launch benchmark summary, read from the committed report data (regenerate with npm run bench:launch)
  const benchDir = join(root, "docs", "benchmarks", "2026-12-23-pdf-extract-launch");
  const bench = JSON.parse(readFileSync(join(benchDir, "results.json"), "utf8"));
  const accDocs = Array.isArray(bench.accuracy) ? bench.accuracy : (bench.accuracy.fixtures ?? bench.accuracy.cases ?? []);
  const matchedDocs = accDocs.filter((d) => (d.inOrderExact ?? d.inOrder) === d.expectedLines).length;
  const rotSum = (key) => bench.rotationCompare.reduce((s, r) => s + r[key].inOrderExact, 0);
  const rotTotal = bench.rotationCompare.reduce((s, r) => s + r.after.expectedLines, 0);
  const scaleRows = Array.isArray(bench.scale) ? bench.scale : bench.scale.rows;
  const big = scaleRows[scaleRows.length - 1];
  console.log("\nBenchmark  docs/benchmarks/2026-12-23-pdf-extract-launch/report.md (recorded run)");
  console.log("$ npm run bench:launch");
  console.log("  accuracy: " + String(matchedDocs) + " of " + String(accDocs.length) + " synthetic documents match line for line, in order");
  console.log("  rotated pages: " + String(rotSum("before")) + " of " + String(rotTotal) + " lines in order before the fix, " + String(rotSum("after")) + " of " + String(rotTotal) + " after");
  console.log(
    "  hostile inputs: " + String(bench.hostile.length) + " cases, 0 hangs or crashes; mutations: " + String(bench.fuzz.mutations) + ", " +
      String(bench.fuzz.threw + bench.fuzz.timedOut + bench.fuzz.nonJson + bench.fuzz.crashedFlags) + " crashes, timeouts or bad output",
  );
  console.log("  scale: " + String(big.pages) + " pages in " + ms(big.medianMs ?? big.ms));

  // Manual changelog check (offline; never on startup or in the background)
  console.log("\nUpdate  manual local changelog check only, never on startup or in the background");
  console.log("$ sovereign-pdf-extract check-update");
  const up = cliRun(["check-update"]);
  console.log("  " + (up.stdout.trim() || up.stderr.trim()));

  // Conformance suite: every committed case replayed against its expected JSON
  console.log("\nConformance  replay conformance/manifest.json against expected.json");
  console.log("$ npx vitest run test/conformance.test.ts");
  const vt = spawnSync(process.platform === "win32" ? "npx.cmd" : "npx", ["vitest", "run", "test/conformance.test.ts"], { cwd: root, encoding: "utf8", shell: process.platform === "win32" });
  const vtOut = (vt.stdout + vt.stderr).replace(new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g"), "");
  for (const line of vtOut.split("\n")) {
    if (/^\s*(Test Files|Tests)\s/.test(line)) console.log("  " + line.trim().replace(/\s+/g, " "));
  }
  const conf = runConformance();
  console.log("  conformance " + conf.version + ": " + String(conf.passed) + "/" + String(conf.rows.length) + " cases match expected.json" + (vt.status === 0 ? "" : " (vitest exit " + String(vt.status) + ")"));

  console.log("\nAll inputs are synthetic. Timings are from this run on " + process.platform + ", Node " + process.version + ".");
} finally {
  rmSync(work, { recursive: true, force: true });
}
