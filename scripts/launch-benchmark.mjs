#!/usr/bin/env node
/**
 * Launch benchmark and stress suite for sovereign-pdf-extract.
 *
 * Sections:
 *   1. Extraction accuracy: line-by-line comparison against the lines each synthetic PDF was drawn with.
 *   2. Rotated-page reading order, before (a baseline build) and after (this build), when --baseline is given.
 *   3. Scale: throughput, latency and peak memory for 50, 250 and 1,000 page documents.
 *   4. Hostile, malformed and encrypted inputs, run through the isolated CLI with a timeout.
 *   5. Seeded mutation fuzz of valid PDFs: uncaught exceptions, hangs and non-JSON output.
 *   6. Offline OCR accuracy on clean, skewed and low-resolution scans, with network blocked.
 *   7. Determinism: SHA-256 of the JSON output across repeated runs.
 *
 * Usage (build first: npm run build):
 *   node scripts/launch-benchmark.mjs [--out-dir docs/benchmarks/<name>] [--baseline <path to another checkout's dist/index.js>] [--quick]
 *
 * Every number in the report comes from the run itself.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractPdf } from "../dist/index.js";
import { buildBenchPdf } from "./lib/bench-fixtures.mjs";
import { renderReport } from "./lib/launch-report.mjs";
import {
  accuracyFixtures,
  brokenXref,
  flateBomb,
  incrementalUpdate,
  junkPrefix,
  manyEmptyPages,
  mulberry32,
  nestedContentsArray,
  pageTreeLoop,
  SCAN_LINES,
  scannedFixtures,
  textPdf,
} from "./lib/launch-fixtures.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const cli = path.join(root, "dist", "feedbackBin.js");
const nonet = path.join(root, "test", "nonet.cjs");
const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const outDir = opt("--out-dir");
const baselinePath = opt("--baseline");
const quick = argv.includes("--quick");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const MiB = 1024 * 1024;

if (!existsSync(cli)) {
  console.error("dist/feedbackBin.js not found. Run npm run build first.");
  process.exit(1);
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** Lines of a result, page by page, as arrays of strings. */
const resultLines = (r) => r.pages.map((p) => p.lines.map((l) => l.text));

function compareLines(expected, actual) {
  const exp = expected.flat();
  const act = actual.flat();
  let exact = 0;
  for (let i = 0; i < exp.length; i += 1) if (act[i] === exp[i]) exact += 1;
  const expSet = new Map();
  for (const l of exp) expSet.set(l, (expSet.get(l) ?? 0) + 1);
  let present = 0;
  for (const l of act) {
    const n = expSet.get(l) ?? 0;
    if (n > 0) {
      present += 1;
      expSet.set(l, n - 1);
    }
  }
  return { expectedLines: exp.length, actualLines: act.length, inOrderExact: exact, presentAnywhere: present };
}

// ---------------------------------------------------------------- 1. accuracy
const fixtures = accuracyFixtures();
const accuracy = [];
for (const f of fixtures) {
  const r = await extractPdf(f.bytes, { review: true, layout: true });
  const cmp = compareLines(f.expected, resultLines(r));
  accuracy.push({
    name: f.name,
    inputSha256: sha256(Buffer.from(f.bytes)),
    bytes: f.bytes.byteLength,
    ...cmp,
    flags: [...new Set((r.review?.flags ?? []).map((x) => x.code))],
    tier: r.review?.tier,
    expectedFlag: f.expectFlag,
    expectedFlagSeen: f.expectFlag ? (r.review?.flags ?? []).some((x) => x.code === f.expectFlag) : undefined,
    actualPreview: resultLines(r).flat().slice(0, 3),
  });
}

// ------------------------------------------ 2. rotated pages before and after
let rotationCompare;
if (baselinePath) {
  const base = await import(pathToFileURL(path.resolve(baselinePath)).href);
  rotationCompare = [];
  for (const f of fixtures.filter((x) => /Rotate|sideways/.test(x.name))) {
    const before = await base.extractPdf(f.bytes, { review: true, layout: true });
    const after = await extractPdf(f.bytes, { review: true, layout: true });
    rotationCompare.push({
      name: f.name,
      before: compareLines(f.expected, resultLines(before)),
      after: compareLines(f.expected, resultLines(after)),
      beforeLines: resultLines(before).flat(),
      afterLines: resultLines(after).flat(),
    });
  }
}

// ------------------------------------------------------------------- 3. scale
const SIZES = quick ? [5, 25, 100] : [50, 250, 1000];
const REPEATS = quick ? 2 : 3;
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
const scale = [];
for (const pages of SIZES) {
  const pdf = buildBenchPdf(pages, 0x5eed + pages);
  await extractPdf(pdf, { review: true, layout: true });
  const times = [];
  const hashes = new Set();
  let peak = 0;
  let last;
  for (let i = 0; i < REPEATS; i += 1) {
    globalThis.gc?.();
    const sampler = startRssSampler();
    const t0 = performance.now();
    last = await extractPdf(pdf, { review: true, layout: true });
    times.push(performance.now() - t0);
    peak = Math.max(peak, sampler.stop());
    hashes.add(sha256(JSON.stringify(last)));
  }
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "import { buildBenchPdf } from " + JSON.stringify(pathToFileURL(path.join(here, "lib", "bench-fixtures.mjs")).href) + ";" +
        "const { extractPdf } = await import(" + JSON.stringify(pathToFileURL(path.join(root, "dist", "index.js")).href) + ");" +
        "const pdf = buildBenchPdf(" + String(pages) + ", " + String(0x5eed + pages) + ");" +
        "await extractPdf(pdf, { review: true, layout: true });" +
        "console.log(JSON.stringify(process.resourceUsage().maxRSS));",
    ],
    { encoding: "utf8" },
  );
  const ms = median(times);
  scale.push({
    pages,
    bytes: pdf.byteLength,
    inputSha256: sha256(Buffer.from(pdf)),
    medianMs: ms,
    minMs: Math.min(...times),
    maxMs: Math.max(...times),
    pagesPerSec: pages / (ms / 1000),
    lines: last.pages.reduce((s, p) => s + p.lines.length, 0),
    tables: last.pages.reduce((s, p) => s + (p.tables?.length ?? 0), 0),
    sampledPeakRssMiB: peak / MiB,
    childMaxRssMiB: Number(JSON.parse(child.stdout.trim() || "0")) / 1024,
    outputSha256: [...hashes][0],
    identicalRuns: hashes.size === 1,
    repeats: REPEATS,
  });
}

// ---------------------------------------------------- 4. hostile and malformed
const work = mkdtempSync(path.join(os.tmpdir(), "pdf-launch-bench-"));
const CLI_TIMEOUT_MS = 30000;

/** Run the built CLI isolated (its default) on bytes written to a file, with a hard timeout. */
function cliExtract(name, bytes, extraArgs = []) {
  const file = path.join(work, name);
  writeFileSync(file, bytes);
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [cli, "extract", file, "--json", "--layout", "--review", ...extraArgs], {
    encoding: "utf8",
    timeout: CLI_TIMEOUT_MS,
    maxBuffer: 256 * MiB,
  });
  const ms = performance.now() - t0;
  let json;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    json = undefined;
  }
  return {
    ms,
    exit: r.status,
    signal: r.signal,
    timedOut: r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM",
    jsonOk: json !== undefined,
    json,
    stderr: r.stderr,
    stdout: r.stdout,
  };
}

const summarize = (run) => {
  if (run.timedOut) return "timed out after " + String(CLI_TIMEOUT_MS) + " ms";
  if (!run.jsonOk) return "no JSON output" + (run.signal ? " (signal " + run.signal + ")" : "");
  const j = run.json;
  const flags = [...new Set((j.review?.flags ?? []).map((f) => f.code))];
  return (
    (j.emptyReason ? "emptyReason " + j.emptyReason + "; " : "") +
    "tier " + String(j.review?.tier) + (flags.length ? "; flags " + flags.join(", ") : "") +
    "; " + String(j.pages?.length ?? 0) + " pages returned"
  );
};

const valid = textPdf([[{ text: "Hostile suite base document", x: 50, y: 700, size: 11, mode: 0 }]]);
const trunc = valid.slice(0, Math.floor(valid.byteLength * 0.6));
const office = (ext) => readFileSync(path.join(root, "test", "fixtures", "office", "sample." + ext));
const hostileInputs = [
  ["valid one-line PDF (control)", "control.pdf", valid, "text extracted"],
  ["empty file", "empty.pdf", new Uint8Array(0), "clean error"],
  ["plain text named .pdf", "text.pdf", Buffer.from("This is not a PDF at all.\n"), "clean error"],
  ["truncated PDF (first 60% of bytes)", "truncated.pdf", trunc, "clean error or partial text"],
  ["header only (%PDF-1.4)", "header.pdf", Buffer.from("%PDF-1.4\n"), "clean error"],
  ["broken startxref pointer", "brokenxref.pdf", brokenXref(), "text recovered"],
  ["1 KiB junk before %PDF header", "junk1k.pdf", junkPrefix(1024), "text recovered"],
  ["64 KiB junk before %PDF header", "junk64k.pdf", junkPrefix(65536), "clean error or text recovered"],
  ["incremental update after %%EOF", "incremental.pdf", incrementalUpdate(), "text extracted"],
  ["circular page tree", "loop.pdf", pageTreeLoop(), "clean error, no hang"],
  ["/Contents nested 200 arrays deep", "nested.pdf", nestedContentsArray(200), "no crash"],
  ["20,000 empty pages", "manypages.pdf", manyEmptyPages(20000), "page limit or completes"],
  ["user-password encrypted PDF", "enc-user.pdf", readFileSync(path.join(root, "test", "fixtures", "encrypted", "enc-user.pdf")), "reported encrypted"],
  ["owner-password (permissions only) PDF", "enc-owner.pdf", readFileSync(path.join(root, "test", "fixtures", "encrypted", "enc-owner-only.pdf")), "text extracted, flagged"],
  ["flate bomb, 180 MiB inflated, 128 MiB cap", "bomb.pdf", flateBomb(180 * MiB), "stopped by memory cap", ["--memory-mb", "128"]],
  ["real .docx named .docx", "sample.docx", office("docx"), "not a PDF, hint on stderr"],
  ["real .xlsx named .xlsx", "sample.xlsx", office("xlsx"), "not a PDF, hint on stderr"],
  ["real .pptx named .pptx", "sample.pptx", office("pptx"), "not a PDF, hint on stderr"],
  ["real .docx renamed to .pdf", "renamed.pdf", office("docx"), "not a PDF"],
];
const hostile = [];
for (const [name, file, bytes, expected, extra] of hostileInputs) {
  const run = cliExtract(file, bytes, extra ?? []);
  hostile.push({
    name,
    bytes: bytes.byteLength,
    expected,
    ms: run.ms,
    exit: run.exit,
    timedOut: run.timedOut,
    jsonOk: run.jsonOk,
    outcome: summarize(run),
    textChars: run.json?.text?.length ?? 0,
    stderrHint: /sovereign-ooxml-text-extract/.test(run.stderr),
    stdoutHasHint: /sovereign-ooxml-text-extract/.test(run.stdout),
    tier: run.json?.review?.tier,
  });
}

// ------------------------------------------------------------- 5. mutation fuzz
const MUTATIONS = quick ? 200 : 2000;
const seeds = accuracyFixtures().map((f) => Buffer.from(f.bytes));
seeds.push(Buffer.from(readFileSync(path.join(root, "test", "fixtures", "encrypted", "enc-user.pdf"))));
const rand = mulberry32(0xf022);
const fuzz = { mutations: MUTATIONS, threw: 0, timedOut: 0, nonJson: 0, exitCodes: {}, outcomes: {}, crashedFlags: 0, maxMs: 0 };
for (let i = 0; i < MUTATIONS; i += 1) {
  const src = seeds[Math.floor(rand() * seeds.length)];
  let buf = Buffer.from(src);
  const kind = Math.floor(rand() * 4);
  if (kind === 0) {
    const flips = 1 + Math.floor(rand() * 8);
    for (let k = 0; k < flips; k += 1) buf[Math.floor(rand() * buf.length)] = Math.floor(rand() * 256);
  } else if (kind === 1) {
    buf = buf.subarray(0, Math.floor(rand() * buf.length));
  } else if (kind === 2) {
    const at = Math.floor(rand() * buf.length);
    const junk = Buffer.alloc(1 + Math.floor(rand() * 64));
    for (let k = 0; k < junk.length; k += 1) junk[k] = Math.floor(rand() * 256);
    buf = Buffer.concat([buf.subarray(0, at), junk, buf.subarray(at)]);
  } else {
    const at = Math.floor(rand() * buf.length);
    buf = Buffer.concat([buf.subarray(0, at), buf.subarray(at + 1 + Math.floor(rand() * 32))]);
  }
  const run = cliExtract("mut-" + String(i) + ".pdf", buf);
  fuzz.maxMs = Math.max(fuzz.maxMs, run.ms);
  if (run.timedOut) fuzz.timedOut += 1;
  else if (!run.jsonOk) fuzz.nonJson += 1;
  if (/\n\s+at .*\(.*:\d+:\d+\)/.test(run.stderr)) fuzz.threw += 1;
  const code = run.exit === null ? "signal " + String(run.signal) : String(run.exit);
  fuzz.exitCodes[code] = (fuzz.exitCodes[code] ?? 0) + 1;
  const key = run.json ? (run.json.emptyReason ?? ((run.json.review?.flags ?? []).some((f) => f.code === "parser_crashed") ? "parser_crashed" : "extracted")) : "none";
  if (run.json && (run.json.review?.flags ?? []).some((f) => f.code === "parser_crashed")) fuzz.crashedFlags += 1;
  fuzz.outcomes[key] = (fuzz.outcomes[key] ?? 0) + 1;
}

// -------------------------------------------------------------------- 6. OCR
const ocr = [];
for (const s of scannedFixtures()) {
  const file = path.join(work, "scan-" + String(ocr.length) + ".pdf");
  writeFileSync(file, s.bytes);
  const env = { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, "--require " + JSON.stringify(nonet)].filter(Boolean).join(" ") };
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [cli, "extract", file, "--ocr", "tesseract", "--ocr-dpi", "200", "--json", "--layout", "--review"], {
    encoding: "utf8",
    env,
    timeout: 120000,
  });
  const ms = performance.now() - t0;
  let j;
  try {
    j = JSON.parse(r.stdout);
  } catch {
    j = undefined;
  }
  const got = (j?.pages ?? []).flatMap((p) => p.lines.map((l) => l.text.trim()));
  const norm = (x) => x.replace(/\s+/g, " ").trim().toUpperCase();
  const exact = SCAN_LINES.filter((l) => got.some((g) => norm(g) === norm(l))).length;
  const charsExp = SCAN_LINES.join("").replace(/\s/g, "");
  const charsGot = got.join("").replace(/\s/g, "").toUpperCase();
  let hit = 0;
  const pool = charsGot.split("");
  for (const ch of charsExp) {
    const k = pool.indexOf(ch);
    if (k >= 0) {
      hit += 1;
      pool.splice(k, 1);
    }
  }
  ocr.push({
    name: s.name,
    bytes: s.bytes.byteLength,
    ms,
    exit: r.status,
    linesExpected: SCAN_LINES.length,
    linesExact: exact,
    charRecall: charsExp.length ? hit / charsExp.length : 0,
    outputLines: got,
    networkAttemptsBlocked: (r.stderr.match(/NETWORK_ATTEMPT_BLOCKED|FETCH_ATTEMPT_BLOCKED/g) ?? []).length,
    tier: j?.review?.tier,
    flags: [...new Set((j?.review?.flags ?? []).map((f) => f.code))],
  });
}

// -------------------------------------------------------------- 7. determinism
const determinism = [];
for (const f of fixtures) {
  const a = cliExtract("det.pdf", f.bytes);
  const b = cliExtract("det.pdf", f.bytes);
  determinism.push({ name: f.name, identical: a.stdout === b.stdout, sha256: sha256(a.stdout) });
}
rmSync(work, { recursive: true, force: true });

// ------------------------------------------------------------------- report
const cpus = os.cpus();
const totalExpected = accuracy.reduce((s, a) => s + a.expectedLines, 0);
const totalInOrder = accuracy.reduce((s, a) => s + a.inOrderExact, 0);
const results = {
  package: pkg.name,
  version: pkg.version,
  environment: {
    os: os.type() + " " + os.release() + " (" + process.platform + "/" + process.arch + ")",
    cpu: (cpus[0]?.model ?? "unknown") + ", " + String(cpus.length) + " logical cores",
    ramGiB: Number((os.totalmem() / MiB / 1024).toFixed(1)),
    node: process.version,
  },
  accuracy,
  rotationCompare,
  scale,
  hostile,
  fuzz,
  ocr,
  determinism,
  cliTimeoutMs: CLI_TIMEOUT_MS,
  baseline: baselinePath ? { path: baselinePath, sha256: sha256(readFileSync(path.resolve(baselinePath))) } : undefined,
};

if (outDir) {
  mkdirSync(path.resolve(root, outDir), { recursive: true });
  writeFileSync(path.resolve(root, outDir, "results.json"), JSON.stringify(results, null, 2) + "\n");
  writeFileSync(path.resolve(root, outDir, "report.md"), renderReport(results, outDir));
}
console.log(JSON.stringify({ totalExpected, totalInOrder, accuracy: accuracy.map((a) => [a.name, a.inOrderExact + "/" + a.expectedLines, a.actualLines, a.flags.join(",")]), rotationCompare: rotationCompare?.map((r) => [r.name, r.before.inOrderExact, r.after.inOrderExact, r.before.actualLines, r.after.actualLines]), scale: scale.map((s) => [s.pages, Math.round(s.medianMs), Math.round(s.pagesPerSec), s.childMaxRssMiB.toFixed(0), s.identicalRuns]), hostile: hostile.map((h) => [h.name, Math.round(h.ms), h.exit, h.outcome, h.stderrHint, h.stdoutHasHint]), fuzz, ocr: ocr.map((o) => [o.name, Math.round(o.ms), o.linesExact + "/" + o.linesExpected, o.charRecall.toFixed(3), o.networkAttemptsBlocked, o.outputLines]), determinism: determinism.filter((d) => !d.identical).length }, null, 1));
