/** Markdown report writer for scripts/launch-benchmark.mjs. Each section is rendered by its own function. */

const fmt = (n, d = 1) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const cell = (s) => String(s).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\t/g, "\\t").replace(/\n/g, " ");
const pct = (a, b) => (b === 0 ? "n/a" : fmt((100 * a) / b, 1) + "%");
const code = (f) => "`" + f + "`";
const flags = (list) => (list.length ? list.map(code).join(", ") : "none");

function header(r) {
  return [
    "# " + r.package + " " + r.version + " launch benchmark and stress report",
    "",
    "Reproduce from a clean checkout:",
    "",
    "    npm ci && npm run bench:launch",
    "",
    "`npm run bench:launch` builds the package and rewrites this report and `results.json` in this folder. Every input is a synthetic PDF built in code from a fixed seed (or a committed test fixture), so the inputs and their SHA-256 values are the same on every machine. Timings and memory depend on the machine. No real documents are used.",
    "",
    "The before and after comparison for rotated pages (section 2) needs a second build of the code before the fix: `node scripts/launch-benchmark.mjs --out-dir <folder> --baseline <path to that build's dist/index.js>`. Without `--baseline`, section 2 is left out and the rest of the report is unchanged.",
    "",
    "The earlier scale benchmark ([docs/benchmarks.md](../../benchmarks.md)) and the hostile flate-bomb and OCR stress run ([docs/benchmark-report.md](../../benchmark-report.md)) are still in the repo and reproducible with `npm run bench` and `npm run benchmark`.",
    "",
    "## Environment",
    "",
    "- OS: " + r.environment.os,
    "- CPU: " + r.environment.cpu,
    "- RAM: " + String(r.environment.ramGiB) + " GiB",
    "- Node: " + r.environment.node,
    "- Hostile, mutation and determinism cases run the built CLI (`extract --json --layout --review`), which parses in an isolated child process by default. Accuracy and scale use the library in process with `review: true, layout: true`.",
  ];
}

function summary(r) {
  const totalExp = r.accuracy.reduce((s, a) => s + a.expectedLines, 0);
  const totalOrder = r.accuracy.reduce((s, a) => s + a.inOrderExact, 0);
  const fullMatch = r.accuracy.filter((a) => a.inOrderExact === a.expectedLines && a.actualLines === a.expectedLines).length;
  const L = ["", "## Summary", ""];
  L.push("- Accuracy: " + String(fullMatch) + " of " + String(r.accuracy.length) + " synthetic documents matched the lines they were drawn with, line for line and in order (" + String(totalOrder) + " of " + String(totalExp) + " lines in the right position). The miss is the three-column page, described below.");
  if (r.rotationCompare) {
    const b = r.rotationCompare.reduce((s, x) => s + x.before.inOrderExact, 0);
    const a = r.rotationCompare.reduce((s, x) => s + x.after.inOrderExact, 0);
    const e = r.rotationCompare.reduce((s, x) => s + x.after.expectedLines, 0);
    L.push("- Rotated pages: the baseline build (main before this change) placed " + String(b) + " of " + String(e) + " lines correctly on the rotated and sideways fixtures; this build placed " + String(a) + " of " + String(e) + ".");
  }
  const big = r.scale[r.scale.length - 1];
  L.push("- Scale: " + String(big.pages) + " pages in " + fmt(big.medianMs, 0) + " ms (" + fmt(big.pagesPerSec, 0) + " pages/s), peak RSS " + fmt(big.childMaxRssMiB, 0) + " MiB in a fresh child process.");
  const bad = r.hostile.filter((h) => h.timedOut || !h.jsonOk).length;
  L.push("- Hostile and malformed inputs: " + String(r.hostile.length) + " cases, " + String(bad) + " hangs or crashes (runs with no JSON result).");
  L.push("- Mutation fuzz: " + String(r.fuzz.mutations) + " seeded mutations of valid PDFs, " + String(r.fuzz.threw) + " stack traces on stderr, " + String(r.fuzz.timedOut) + " timeouts, " + String(r.fuzz.nonJson) + " runs without JSON output.");
  L.push("- Determinism: " + String(r.determinism.filter((d) => d.identical).length) + " of " + String(r.determinism.length) + " accuracy fixtures gave byte-identical CLI JSON on a second run.");
  return L;
}

function accuracySection(r) {
  const L = ["", "## 1. Extraction accuracy", ""];
  L.push("Each fixture records the lines it was drawn with. \"In order\" counts expected lines whose text appears at the same position in the output. \"Found\" counts expected lines that appear anywhere in the output.", "");
  L.push("| Fixture | Input bytes | Expected lines | Output lines | In order | Found | Review flags |", "| --- | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const a of r.accuracy) {
    L.push("| " + cell(a.name) + " | " + String(a.bytes) + " | " + String(a.expectedLines) + " | " + String(a.actualLines) + " | " + String(a.inOrderExact) + " (" + pct(a.inOrderExact, a.expectedLines) + ") | " + String(a.presentAnywhere) + " | " + flags(a.flags) + " |");
  }
  const three = r.accuracy.find((a) => a.name.startsWith("three"));
  if (three) {
    L.push("", "Three-column page: the output has " + String(three.actualLines) + " lines for " + String(three.expectedLines) + " drawn lines, and " + String(three.presentAnywhere) + " drawn lines appear unchanged. Column detection looks for one vertical gutter in the middle 35% to 65% of the page width, so it separates the left column but reads the middle and right columns as one line each, joined by a tab (`B1 ...` TAB `C1 ...`). The page is flagged `multi_column_layout`, but a consumer that trusts line order will still mix those two columns. This is a known limit of v" + r.version + ".");
  }
  return L;
}

function rotationSection(r) {
  if (!r.rotationCompare) return [];
  const L = ["", "## 2. Rotated pages: bug found and fixed", ""];
  L.push("The accuracy run showed that pages turned by `/Rotate` came back in the wrong reading order. On `/Rotate 90` and `/Rotate 270`, every line of the page was merged into a single line. On `/Rotate 180`, lines came back bottom to top, and the runs on each line were reversed. Sideways text drawn with a rotated text matrix was glued into one line. None of this raised an error; `/Rotate` pages were only flagged `page_rotated`.", "");
  L.push("The cause was line grouping in `src/layout.ts`. It grouped text runs by their vertical center on the displayed page and sorted runs left to right. When the page is turned, a line of text runs vertically on the display (or right to left for 180), so separate lines shared a vertical center and were joined.", "");
  L.push("", "The fix classifies each run by the direction its baseline advances on the displayed page and groups and orders lines along that direction. Unrotated horizontal text takes the same path as before. `test/rotatedTextOrder.test.ts` covers `/Rotate` 0, 90, 180 and 270, runs on one line, turned tables and sideways text.", "");
  L.push("| Fixture | Lines | Baseline build: in order | This build: in order | Baseline output lines | This build output lines |", "| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const x of r.rotationCompare) {
    L.push("| " + cell(x.name) + " | " + String(x.after.expectedLines) + " | " + String(x.before.inOrderExact) + " | " + String(x.after.inOrderExact) + " | " + String(x.before.actualLines) + " | " + String(x.after.actualLines) + " |");
  }
  const ex = r.rotationCompare.find((x) => x.name.includes("90"));
  if (ex) {
    L.push("", "Example, `/Rotate 90`, baseline build output:", "", "    " + cell(ex.beforeLines.join(" / ")), "", "This build:", "");
    for (const l of ex.afterLines.slice(0, 4)) L.push("    " + l);
    if (ex.afterLines.length > 4) L.push("    ...");
  }
  L.push("", "Still wrong after the fix: two-column pages and tables on rotated pages. Column detection works in displayed coordinates, so on a turned page it does not see the columns. On `/Rotate 90` and `/Rotate 270`, a two-column page is read row by row across both columns. On `/Rotate 180`, the columns are split but the right column comes first. These pages are flagged `page_rotated`. This is listed under limits.");
  return L;
}

function scaleSection(r) {
  const L = ["", "## 3. Scale, throughput and memory", ""];
  L.push("Seeded multi-page native PDFs from `scripts/lib/bench-fixtures.mjs`, each page with a heading, body text and a 4-column financial table. Median of " + String(r.scale[0].repeats) + " timed runs after one warm-up.", "");
  L.push("| Pages | PDF bytes | Median ms | Min / max ms | Pages/s | Lines | Tables | Sampled peak RSS MiB | Child maxRSS MiB | Same output on every run |", "| ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const s of r.scale) {
    L.push("| " + String(s.pages) + " | " + String(s.bytes) + " | " + fmt(s.medianMs) + " | " + fmt(s.minMs) + " / " + fmt(s.maxMs) + " | " + fmt(s.pagesPerSec) + " | " + String(s.lines) + " | " + String(s.tables) + " | " + fmt(s.sampledPeakRssMiB) + " | " + fmt(s.childMaxRssMiB) + " | " + (s.identicalRuns ? "yes, " + String(s.repeats) + "/" + String(s.repeats) : "no") + " |");
  }
  L.push("", "Sampled peak RSS is this process's resident memory sampled every 10 ms, including Node, pdfjs-dist and the input. Child maxRSS is the OS-reported peak of a fresh process that builds and extracts the document.");
  return L;
}

function hostileFindings(r) {
  const L = [];
  const find = (n) => r.hostile.find((h) => h.name === n);
  const bx = find("broken startxref and xref offset");
  const jk = find("1 KiB junk before %PDF header");
  const nd = find("/Contents nested 200 arrays deep");
  L.push("", "Findings from this section:", "");
  if (bx) L.push("- A wrong `startxref` pointer is rejected as `invalid-pdf` (exit " + String(bx.exit) + "). Poppler's `pdftotext` rebuilds the cross-reference table and reads the text of the same file. Files with a damaged cross-reference table are reported as unreadable rather than repaired.");
  if (jk) L.push("- A valid PDF with junk bytes in front of the `%PDF` header is rejected as `not-a-pdf` (exit " + String(jk.exit) + "), with 1 KiB and with 64 KiB of junk. `pdftotext` reads the text of the 1 KiB case.");
  if (nd) L.push("- A page whose `/Contents` is an array nested 5 or more arrays deep returns no text, with `emptyReason` `no-text`" + (nd.tier === "clean" ? " and review tier `clean`" : "") + ". `pdftotext` also returns no text for the depth 5 file (it reports \"Weird page contents\"). The result does not say the content could not be read.");
  return L;
}

function hostileSection(r) {
  const L = ["", "## 4. Hostile, malformed and encrypted inputs", ""];
  L.push("Each case runs the CLI with a hard " + String(r.cliTimeoutMs / 1000) + " second timeout. \"Outcome\" is what the JSON result reported.", "");
  L.push("| Case | Input bytes | Checked for | Time ms | Exit | Outcome | Cross-hint on stderr |", "| --- | ---: | --- | ---: | ---: | --- | --- |");
  for (const h of r.hostile) {
    L.push("| " + cell(h.name) + " | " + String(h.bytes) + " | " + cell(h.expected) + " | " + fmt(h.ms, 0) + " | " + String(h.exit) + " | " + cell(h.outcome) + " | " + (h.stderrHint ? "yes" : "no") + " |");
  }
  L.push("", "The Office cross-hint (pointing to `sovereign-ooxml-text-extract`) appears on standard error only, and only when the input is not a PDF and is named `.docx`, `.xlsx` or `.pptx`. It never appears on standard output: " + String(r.hostile.filter((h) => h.stdoutHasHint).length) + " of " + String(r.hostile.length) + " cases had it on standard output. A `.docx` renamed to `.pdf` gets no hint, because the name does not say it is an Office file.");
  return [...L, ...hostileFindings(r)];
}

function fuzzSection(r) {
  const f = r.fuzz;
  return [
    "", "## 5. Mutation fuzz", "",
    String(f.mutations) + " mutations of the accuracy fixtures and the committed user-password encrypted fixture, from seed `0xf022`. Each mutation is one of: 1 to 8 random byte flips, truncation at a random offset, 1 to 64 random bytes inserted, or 1 to 32 bytes deleted.",
    "",
    "| Measure | Count |", "| --- | ---: |",
    "| Mutations | " + String(f.mutations) + " |",
    "| Stack traces on stderr | " + String(f.threw) + " |",
    "| Timeouts | " + String(f.timedOut) + " |",
    "| Runs without JSON output | " + String(f.nonJson) + " |",
    "| `parser_crashed` results | " + String(f.crashedFlags) + " |",
    "| Slowest run | " + fmt(f.maxMs, 0) + " ms |",
    "",
    "Exit codes: " + Object.entries(f.exitCodes).map(([k, v]) => code(k) + " " + String(v)).join(", ") + ".",
    "",
    "Outcomes: " + Object.entries(f.outcomes).map(([k, v]) => code(k) + " " + String(v)).join(", ") + ". `extracted` means the mutated file still produced text.",
  ];
}

function ocrSection(r) {
  const L = ["", "## 6. Offline OCR on scanned pages", ""];
  L.push("Image-only PDFs rendered with the bundled DejaVu Sans Bold font, OCR'd by the optional `sovereign-pdf-extract-ocr-tesseract` companion at 200 DPI through the CLI, with sockets, DNS and fetch blocked by `test/nonet.cjs`. \"Lines exact\" counts expected lines that appear exactly in the OCR output. \"Character recall\" is the share of expected non-space characters found in the output, ignoring order.", "");
  L.push("| Scan | Time ms | Lines exact | Character recall | Network attempts | Review tier | Flags |", "| --- | ---: | ---: | ---: | ---: | --- | --- |");
  for (const o of r.ocr) {
    L.push("| " + cell(o.name) + " | " + fmt(o.ms, 0) + " | " + String(o.linesExact) + "/" + String(o.linesExpected) + " | " + pct(o.charRecall * 100, 100) + " | " + String(o.networkAttemptsBlocked) + " | " + String(o.tier) + " | " + flags(o.flags) + " |");
  }
  for (const o of r.ocr.filter((x) => x.linesExact < x.linesExpected)) {
    L.push("", cell(o.name) + " output: " + o.outputLines.map((l) => code(cell(l))).join(", "));
  }
  return L;
}

function determinismSection(r) {
  const L = ["", "## 7. Determinism", "", "| Fixture | CLI JSON SHA-256 | Identical on rerun |", "| --- | --- | --- |"];
  for (const d of r.determinism) L.push("| " + cell(d.name) + " | " + code(d.sha256) + " | " + (d.identical ? "yes" : "no") + " |");
  return L;
}

function limits(reportDir) {
  return [
    "", "## Limits of this report", "",
    "- All inputs are synthetic and rendered with standard fonts. Real PDFs from scanners, office suites and print drivers are messier: unusual encodings, custom fonts, overlapping text and odd layouts.",
    "- Timings are from one machine and one run of the suite.",
    "- Three-column pages mix the middle and right columns, and rotated pages with columns or tables are not read in column order (see sections 1 and 2).",
    "- Damaged cross-reference tables and junk before the header are rejected, not repaired (section 4).",
    "- Mutation fuzzing checks for crashes, hangs and malformed output. It does not check that the text of a damaged file is correct.",
    "",
    "Report folder: `" + reportDir + "`.",
    "",
  ];
}

export function renderReport(r, reportDir) {
  return [
    ...header(r),
    ...summary(r),
    ...accuracySection(r),
    ...rotationSection(r),
    ...scaleSection(r),
    ...hostileSection(r),
    ...fuzzSection(r),
    ...ocrSection(r),
    ...determinismSection(r),
    ...limits(reportDir),
  ].join("\n");
}
