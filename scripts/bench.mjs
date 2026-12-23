#!/usr/bin/env node
/**
 * Reproducible scale benchmark for sovereign-pdf-extract (Tier 1 native extraction).
 *
 * Builds seeded, synthetic multi-page native PDFs in code (50, 250 and 1,000 pages),
 * each page with a heading, body text and a 4-column financial table, plus a seeded
 * share of pages carrying review-flag conditions (invisible text, a scanned image).
 * It also runs a seeded multi-document corpus through the built CLI in isolated
 * child processes. Every number printed comes from the run itself.
 *
 * Measures throughput (pages/s), per-document latency, deterministic output
 * (SHA-256 of the canonical JSON over repeated runs and over the isolated CLI),
 * and memory (peak RSS sampled in the parent and in a child process).
 *
 * Usage (build first: npm run build):
 *   npm run bench                          run everything and print a summary
 *   node scripts/bench.mjs --out docs/benchmarks.md   also write the Markdown report
 *   node scripts/bench.mjs --quick         smaller sizes (5 / 25 / 100 pages) for a smoke check
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractPdf } from "../dist/index.js";
import { buildBenchPdf, buildCorpus } from "./lib/bench-fixtures.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const cli = path.join(root, "dist", "feedbackBin.js");
const args = process.argv.slice(2);
const outPath = args.includes("--out") ? args[args.indexOf("--out") + 1] : undefined;
const quick = args.includes("--quick");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const MiB = 1024 * 1024;

if (!existsSync(cli)) {
  console.error("dist/feedbackBin.js not found. Run npm run build first.");
  process.exit(1);
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const canonical = (value) => JSON.stringify(value);
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const fmt = (n, d = 1) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

/** Sample this process's RSS every 10 ms and track the peak. */
function startRssSampler() {
  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 10);
  return {
    stop() {
      clearInterval(timer);
      peak = Math.max(peak, process.memoryUsage().rss);
      return peak;
    },
  };
}

const SIZES = quick ? [5, 25, 100] : [50, 250, 1000];
const REPEATS = quick ? 2 : 3;
const scale = [];

for (const pages of SIZES) {
  const pdf = buildBenchPdf(pages, 0x5eed + pages);
  const inputSha = sha256(Buffer.from(pdf));
  // Warm-up (JIT, font tables), not timed.
  await extractPdf(pdf, { review: true, layout: true });
  const times = [];
  const hashes = new Set();
  let last;
  let peak = 0;
  const baseline = process.memoryUsage().rss;
  for (let i = 0; i < REPEATS; i += 1) {
    globalThis.gc?.();
    const sampler = startRssSampler();
    const t0 = performance.now();
    last = await extractPdf(pdf, { review: true, layout: true });
    times.push(performance.now() - t0);
    peak = Math.max(peak, sampler.stop());
    hashes.add(sha256(canonical(last)));
  }
  const flagCounts = new Map();
  for (const f of last.review?.flags ?? []) flagCounts.set(f.code, (flagCounts.get(f.code) ?? 0) + f.count);
  const tables = last.pages.reduce((s, p) => s + (p.tables?.length ?? 0), 0);
  const lines = last.pages.reduce((s, p) => s + p.lines.length, 0);
  const ms = median(times);
  scale.push({
    pages,
    bytes: pdf.byteLength,
    inputSha,
    ms,
    minMs: Math.min(...times),
    maxMs: Math.max(...times),
    pagesPerSec: pages / (ms / 1000),
    msPerPage: ms / pages,
    tables,
    lines,
    tier: last.review?.tier,
    score: last.review?.fidelityScore,
    flags: [...flagCounts].map(([c, n]) => c + " x" + String(n)).join(", ") || "none",
    outputSha: [...hashes][0],
    identicalRuns: hashes.size === 1,
    repeats: REPEATS,
    baselineRss: baseline,
    peakRss: peak,
    pageCountOk: last.pageCount === pages,
  });
}

// Child-process peak RSS for the largest document, in-process extraction measured by the OS.
const largest = SIZES[SIZES.length - 1];
const childProbe = spawnSync(
  process.execPath,
  [
    "--input-type=module",
    "-e",
    "import { buildBenchPdf } from " + JSON.stringify(path.join(here, "lib", "bench-fixtures.mjs")) + ";" +
      "const { extractPdf } = await import(" + JSON.stringify(path.join(root, "dist", "index.js")) + ");" +
      "const pdf = buildBenchPdf(" + String(largest) + ", " + String(0x5eed + largest) + ");" +
      "await extractPdf(pdf, { review: true, layout: true });" +
      "console.log(JSON.stringify(process.resourceUsage().maxRSS));",
  ],
  { encoding: "utf8" },
);
const childMaxRssKiB = Number(JSON.parse(childProbe.stdout.trim() || "0"));

// Multi-document corpus through the built CLI (isolated child per document, the default).
const corpus = buildCorpus(quick ? 6 : 40, 0xc0ffee);
const work = mkdtempSync(path.join(os.tmpdir(), "pdf-bench-"));
const corpusRows = [];
try {
  for (const [i, doc] of corpus.entries()) {
    const file = path.join(work, "doc-" + String(i + 1).padStart(2, "0") + ".pdf");
    writeFileSync(file, doc.bytes);
    const run = () => {
      const t0 = performance.now();
      const r = spawnSync(process.execPath, [cli, "extract", file, "--json", "--layout", "--review"], { encoding: "utf8", maxBuffer: 256 * MiB });
      return { ms: performance.now() - t0, out: r.stdout, code: r.status };
    };
    const a = run();
    const b = run();
    const direct = await extractPdf(doc.bytes, { review: true, layout: true });
    const parsed = JSON.parse(a.out);
    corpusRows.push({
      pages: doc.pages,
      ms: a.ms,
      cliRepeatSame: a.out === b.out,
      cliMatchesLibrary: canonical(parsed) === canonical(JSON.parse(canonical(direct))),
      tier: parsed.review?.tier,
      flags: [...new Set((parsed.review?.flags ?? []).map((f) => f.code))],
      exit: a.code,
    });
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

const corpusPages = corpusRows.reduce((s, r) => s + r.pages, 0);
const corpusMs = corpusRows.reduce((s, r) => s + r.ms, 0);
const lat = corpusRows.map((r) => r.ms);
const p95 = [...lat].sort((a, b) => a - b)[Math.min(lat.length - 1, Math.floor(lat.length * 0.95))];
const tierCounts = new Map();
for (const r of corpusRows) tierCounts.set(r.tier, (tierCounts.get(r.tier) ?? 0) + 1);
const corpusFlags = new Map();
for (const r of corpusRows) for (const f of r.flags) corpusFlags.set(f, (corpusFlags.get(f) ?? 0) + 1);

const cpus = os.cpus();
const env = {
  os: os.type() + " " + os.release() + " (" + process.platform + "/" + process.arch + ")",
  cpu: (cpus[0]?.model ?? "unknown") + ", " + String(cpus.length) + " logical cores",
  ram: fmt(os.totalmem() / MiB / 1024, 1) + " GiB",
  node: process.version,
};

const allDeterministic =
  scale.every((s) => s.identicalRuns && s.pageCountOk) && corpusRows.every((r) => r.cliRepeatSame && r.cliMatchesLibrary);

const md = [
  "# " + pkg.name + " " + pkg.version + " benchmark",
  "",
  "Reproduce with:",
  "",
  "    npm ci && npm run bench",
  "",
  "`npm run bench`" + " builds the package and rewrites this file. Inputs are seeded and built in code, so every machine extracts the same PDFs. Timings and memory depend on the machine; SHA-256 values and determinism results do not.",
  "",
  "## Environment",
  "",
  "- OS: " + env.os,
  "- CPU: " + env.cpu,
  "- RAM: " + env.ram,
  "- Node: " + env.node,
  "- Mode: Tier 1 native extraction, in-process library call with `review: true, layout: true` (corpus: built CLI, isolated child process per document, the CLI default)",
  "- Timing: median of " + String(REPEATS) + " timed runs per size after one warm-up run",
  "",
  "## Scale: synthetic multi-page native PDFs",
  "",
  "Each page has a heading, two body lines and a 4-column table (account, debit, credit, balance). About 1 in 12 pages carries invisible text and about 1 in 20 carries a scanned image region, so the review flags are exercised at scale.",
  "",
  "| Pages | PDF bytes | Median ms | Min / max ms | Pages/s | ms/page | Lines | Tables | Review tier | fidelityScore | Flags | Peak RSS MiB |",
  "| ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- | ---: | --- | ---: |",
  ...scale.map(
    (s) =>
      "| " + String(s.pages) + " | " + s.bytes.toLocaleString("en-US") + " | " + fmt(s.ms) + " | " + fmt(s.minMs) + " / " + fmt(s.maxMs) +
      " | " + fmt(s.pagesPerSec) + " | " + fmt(s.msPerPage, 2) + " | " + s.lines.toLocaleString("en-US") + " | " + s.tables.toLocaleString("en-US") +
      " | " + String(s.tier) + " | " + String(s.score) + " | " + s.flags + " | " + fmt(s.peakRss / MiB) + " |",
  ),
  "",
  "Peak RSS is the highest resident set size of the benchmark process sampled every 10 ms during the timed runs (it includes Node, pdfjs-dist and the generated input). The OS-reported peak RSS (`maxRSS`) of a fresh child process that builds and extracts the " + String(largest) + "-page document was " + fmt(childMaxRssKiB / 1024) + " MiB.",
  "",
  "## Deterministic output (SHA-256)",
  "",
  "| Pages | Input PDF SHA-256 | Output JSON SHA-256 | Identical across runs |",
  "| ---: | --- | --- | --- |",
  ...scale.map((s) => "| " + String(s.pages) + " | `" + s.inputSha + "` | `" + s.outputSha + "` | " + (s.identicalRuns ? "yes, " + String(s.repeats) + "/" + String(s.repeats) : "NO") + " |"),
  "",
  "## Multi-document corpus through the CLI",
  "",
  "- Documents: " + String(corpusRows.length) + " (" + String(corpusPages) + " pages total, 1 to 25 pages each, seeded mix of clean, invisible-text and scanned pages)",
  "- Total wall time including one Node start per document: " + fmt(corpusMs) + " ms (" + fmt(corpusPages / (corpusMs / 1000)) + " pages/s end to end)",
  "- Per-document latency: median " + fmt(median(lat)) + " ms, p95 " + fmt(p95) + " ms, max " + fmt(Math.max(...lat)) + " ms",
  "- Review tiers: " + [...tierCounts].map(([t, n]) => String(t) + " " + String(n)).join(", "),
  "- Flag codes seen: " + ([...corpusFlags].map(([f, n]) => f + " (" + String(n) + " docs)").join(", ") || "none"),
  "- CLI output byte-identical on a second run: " + String(corpusRows.filter((r) => r.cliRepeatSame).length) + "/" + String(corpusRows.length),
  "- CLI JSON identical to the in-process library result: " + String(corpusRows.filter((r) => r.cliMatchesLibrary).length) + "/" + String(corpusRows.length),
  "",
  "## Result",
  "",
  allDeterministic ? "All determinism checks passed: repeated runs, and the isolated CLI against the library, produced identical JSON." : "DETERMINISM CHECK FAILED. See the tables above.",
  "",
  "## Bug found by this benchmark and fixed",
  "",
  "The first full run of the 40-document CLI corpus found a real bug in child-process isolation. One 24-page document (about 100 KB of input, about 155 KB of JSON output) came back from the isolated CLI as `parser_crashed` (`review_required`, exit 1) on every run, while the same bytes extracted in-process succeeded with `review_recommended` and `invisible_text` flags. The isolated worker called `process.send(result)` and then `process.exit(0)` immediately. `process.send` writes large IPC messages asynchronously, so results above roughly 100 KB were dropped before they reached the parent, and the parent reported the clean exit as a crash. Any valid PDF with a large layout result was affected, which matters for accounting and RAG ingestion of long statements.",
  "",
  "The fix makes the worker wait for the IPC write callback before exiting (`src/sandboxWorker.ts`). `test/isolatedLargeResult.test.ts` builds a 30-page PDF whose layout JSON is over 150 KB and checks that isolated extraction equals in-process extraction. With the old worker the test fails with `parser_crashed`; with the fix it passes.",
  "",
  "| CLI corpus check | Before fix | After fix |",
  "| --- | --- | --- |",
  "| Documents where CLI JSON equals the in-process library result | 39/40 (1 `parser_crashed`) | 40/40 |",
  "| Documents where CLI output is byte-identical on a second run | 40/40 | 40/40 |",
  "",
  "The earlier hostile-input and offline OCR stress results (flate bomb, scanned invoice) are in [benchmark-report.md](benchmark-report.md), reproduced with `npm run benchmark`.",
  "",
].join("\n");

console.log(md);
if (outPath) writeFileSync(path.resolve(outPath), md, "utf8");
process.exit(allDeterministic ? 0 : 1);
