# sovereign-pdf-extract

[![CI](https://github.com/ShatteredSovereign/sovereign-pdf-extract/actions/workflows/ci.yml/badge.svg)](https://github.com/ShatteredSovereign/sovereign-pdf-extract/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 22.12](https://img.shields.io/badge/node-%3E%3D22.12-brightgreen.svg)](https://nodejs.org)

Extract text from PDFs in Node.js, with optional offline OCR for scanned pages, page and bounding-box citations, deterministic review flags, and child-process sandboxing for hostile PDFs. Built with Grok Build. BYOK-only: the library makes no model calls.

![Terminal demo: Tier 1 native ledger extraction (clean, fidelityScore 100, 0 OCR calls), Tier 2 offline OCR of a scanned invoice with sockets, DNS and fetch blocked (0 network attempts), and hostile PDFs: an invisible-text shadow attack (invisible_text) and a 180 MiB flate bomb stopped by the memory cap (budget_exceeded, review_required), a committed conformance fixture extracted as plain text, a /Rotate 90 page read in drawn order, a summary of the launch benchmark report, the manual local check-update changelog command, and the conformance suite passing 8/8 cases](https://raw.githubusercontent.com/ShatteredSovereign/sovereign-pdf-extract/main/docs/demo.gif)

Sibling of [`sovereign-ooxml-text-extract`](https://github.com/ShatteredSovereign/sovereign-ooxml-text-extract) v0.3.0, sharing the exact same `review` contract (`review.flags`, `review.fidelityScore`, `review.tier`).

## Architecture

1. **Tier 1 (Deterministic native PDF, zero LLM tokens)**: Uses `pdfjs-dist` (Apache-2.0, pinned `6.5.438`) with `isEvalSupported: false`, `enableScripting: false`, `enableXfa: false`, local asset paths only, and optional child-process isolation (`isolate: true`, default in the CLI) with wall-clock and RSS memory watchdogs. Extracts display-space line bounding boxes, conservative financial tables, image inventory, rotation, forms, JS/Launch actions, attachments, and invisible-text shadow attacks (rendering mode 3 or 7).
2. **Tier 2 (Optional offline local OCR)**: Pluggable `OcrAdapter` interface. The companion package `sovereign-pdf-extract-ocr-tesseract` bundles `tesseract.js` v7 + `@napi-rs/canvas` + SHA-256-verified local `eng.traineddata.gz` with zero network calls. Tier 2 runs **only** on pages or uncovered image regions flagged by Tier 1; clean native pages are never OCR'd.
3. **Tier 3 (Selective crop escalation)**: Exports only flagged PNG crops + `manifest.json` (`--export-escalations <dir>`) or passes them to a caller-supplied `VisionCallback`. Callback results are attached under `escalations[i].resolution` labeled `kind: "agent_read"` and never mutate extracted `text`, `lines`, or `review.tier`. The library makes zero network or model calls. Any vision or language model is BYOK-only and stays in the caller's process.

## Install

`sovereign-pdf-extract` is on npm (0.2.0). The optional offline OCR companion `sovereign-pdf-extract-ocr-tesseract` is not on npm; install it from the tarball attached to the [v0.1.0 GitHub Release](https://github.com/ShatteredSovereign/sovereign-pdf-extract/releases/tag/v0.1.0).

```bash
npm install sovereign-pdf-extract
npx sovereign-pdf-extract extract statement.pdf --json --layout --review
```

To build from source instead:

```bash
git clone https://github.com/ShatteredSovereign/sovereign-pdf-extract.git
cd sovereign-pdf-extract
npm ci          # also builds dist/ for both packages
npm run verify  # optional: typecheck, lint, tests with coverage, build
```

To install the OCR companion, or the library from a checkout, pack it and install the tarball:

```bash
npm pack                                          # sovereign-pdf-extract-0.2.0.tgz
npm pack -w packages/ocr-tesseract                # optional offline Tier 2 OCR companion
# in your project:
npm install /path/to/sovereign-pdf-extract-0.2.0.tgz
```

Inside a checkout, run the command line as `node dist/feedbackBin.js <command>`.

Requires Node.js >= 22.12.0. ESM only: the package ships no CommonJS build. On Node 22.12 and newer, CommonJS code can still load it with `require()`, because those Node versions can `require()` an ES module that has no top-level `await`.

## CLI

```bash
npx sovereign-pdf-extract extract statement.pdf --json --layout --review
npx sovereign-pdf-extract extract scan.pdf --ocr tesseract --review --fail-on-review=review_required
npx sovereign-pdf-extract extract scan.pdf --ocr tesseract --export-escalations ./review-crops
npx sovereign-pdf-extract feedback
npx sovereign-pdf-extract check-update
npx sovereign-pdf-extract whats-new --state ./whats-new.json
```

Exit codes: `0` done, `1` unreadable or budget exceeded, `2` usage error, `3` `--fail-on-review` threshold met. Unknown flags on every command, including extra arguments after `--help` or `--version`, print a short error on standard error and exit 2.

`extract` reads only a regular file: symbolic links, directories, named pipes and devices are refused. `--ocr` fails closed if the adapter module cannot be loaded. `--export-escalations` exits 1 with a short error if the directory cannot be written.

When a person runs `--help` or `feedback --help` in a terminal, the help ends with a link to star the project on GitHub and a link to the issue tracker, and an interactive `feedback` draft ends with one line pointing to the repository. These lines are left out when output is piped or redirected, when standard input or output is not a terminal, when a CI variable (`CI`, `CONTINUOUS_INTEGRATION`, `GITHUB_ACTIONS`, `BUILD_NUMBER` or `TF_BUILD`) is set, and when `--json` or `--format json` or `--format sarif` is given. Running the command with no arguments shows the same help. `extract --help` is not changed. Importing the library prints nothing, and there is no install script.

## Check the local changelog (`check-update`)

```sh
npx sovereign-pdf-extract check-update
npx sovereign-pdf-extract check-update --changelog CHANGELOG.md --json
npx sovereign-pdf-extract check-update --manifest releases.json
npx sovereign-pdf-extract whats-new --state ./whats-new.json
npx sovereign-pdf-extract whats-new --state ./whats-new.json --dismiss
```

`check-update` is strictly user-initiated. It compares the installed version with the package `CHANGELOG.md`, or with a file you name, and prints a multi-version delta grouped by Features, Bug fixes, and Tax-law updates. It makes no network request. Nothing checks for updates on startup or in the background, and there is no telemetry.

`whats-new` shows first-launch notes until you pass `--dismiss`. The last-seen version is stored only in the `--state` file you choose. Symlinked paths, paths under `.vault`, `vault`, or other secret directories, and file-as-parent paths are refused with a clear error and a non-zero exit.

Wrong arguments, unknown flags, and missing option values exit 2.

## Library API

```ts
import { readFile } from "node:fs/promises";
import { extractPdf } from "sovereign-pdf-extract";
import { createTesseractAdapter } from "sovereign-pdf-extract-ocr-tesseract";

const bytes = new Uint8Array(await readFile("statement.pdf"));
const ocr = createTesseractAdapter();
try {
  const result = await extractPdf(bytes, {
    review: true,
    layout: true,
    ocr,
    isolate: false, // set true to run parsing in an isolated child process
  });
  console.log(result.review?.tier, result.review?.fidelityScore);
} finally {
  await ocr.dispose();
}
```

## Shared review contract (v0.3.0 parity)

`result.review` mirrors `sovereign-ooxml-text-extract@0.3.0`:
- `version: 1`
- `fidelityScore`: integer `0..100` (`high`: 40 first, +5 extra, cap 60; `warn`: 12/+2/cap 24; `info`: 2/+1/cap 6)
- `tier`: `"clean" | "review_recommended" | "review_required"`
- `flags`: deterministic sort (`high`, `warn`, `info`; then `code`; then location), capped at `maxFlags` (100) with overflow in `omitted`
- `location`: PDF variant `{ format: "pdf", page?, line?, bbox?, tier?, ocrConfidence?, source? }`

## Benchmarks

Launch benchmark and stress suite: [`docs/benchmarks/2026-12-23-pdf-extract-launch/report.md`](./docs/benchmarks/2026-12-23-pdf-extract-launch/report.md), reproduced with `npm run bench:launch`. It checks extracted lines against the lines each synthetic PDF was drawn with, covers rotated pages, hostile, malformed and encrypted inputs, 2,000 seeded mutations, offline OCR on clean, skewed and low-resolution scans, throughput, memory and determinism. It found that pages turned by `/Rotate` 90, 180 or 270 came back in the wrong reading order; that is fixed, with before and after numbers in the report.

Scale benchmark, reproduce with `npm run bench` (builds the package, then rewrites [`docs/benchmarks.md`](./docs/benchmarks.md)). It builds seeded synthetic native PDFs in code, each page with a heading, body text and a 4-column financial table, plus a seeded share of pages with invisible text or a scanned image region. Recorded on Linux x64, Node v24.24.0, 8 logical cores:

- **50 pages**: 119 ms, 419 pages/s.
- **250 pages**: 506 ms, 494 pages/s.
- **1,000 pages**: 1,958 ms, 511 pages/s (about 2.0 ms/page), peak RSS 521 MiB for the benchmark process.
- **Deterministic output**: the SHA-256 of the canonical JSON was identical on 3/3 runs at every size.
- **40-document CLI corpus** (474 pages, isolated child per document): median 933 ms per document including Node startup, 40/40 byte-identical on rerun, 40/40 identical to the in-process library result.

That corpus run found a real bug: the isolated worker could exit before a large result was flushed over IPC, so valid PDFs with layout output above roughly 100 KB came back as `parser_crashed`. It is fixed, with a regression test; before/after numbers are in the report.

Hostile-input and offline OCR stress results, reproduce with `npm run benchmark` ([`docs/benchmark-report.md`](./docs/benchmark-report.md)):

- **Native 20-page financial ledger (Tier 1)**: 182 ms (110.1 pages/s), `clean` (score 100), 20 tables detected, 0 OCR calls.
- **Scanned 1-page invoice (Tier 2 offline tesseract.js, 200 DPI)**: 1,196 ms (1.20 s/page), verified `eng.traineddata.gz` SHA-256, zero network attempts.
- **Hostile 180 MB flate bomb (184 KB PDF, isolated child, 128 MiB cap)**: killed cleanly in 480 ms with `budget_exceeded` and `review_required`.

The demo above runs the built CLI live on synthetic inputs and the committed conformance fixtures (`npm run demo`; regenerate the GIF with `node scripts/demo.mjs | python3 scripts/render-demo-gif.py docs/demo.gif`, which needs Pillow).

## Limits and known gaps (v0.2.0)

- **Rotated pages with columns or tables**: single-column pages turned by `/Rotate` 90, 180 or 270 are read in order (fixed after the launch benchmark). Column detection works in displayed coordinates, so on a turned page a two-column layout is read row by row across both columns (`/Rotate` 90 and 270), or with the right column first (`/Rotate` 180). These pages are flagged `page_rotated`.
- **Three or more columns**: column detection finds one gutter near the middle of the page, so on a three-column page the middle and right columns are read as one line each, joined by a tab. The page is flagged `multi_column_layout`.
- **Damaged files**: a PDF with a wrong `startxref` pointer, or with junk bytes before the `%PDF` header, is reported as unreadable rather than repaired. A PDF missing `%%EOF`, a ZIP/HTML/executable polyglot that only later contains `%PDF-`, nested or cyclic `/Contents`, and a trailer `/Encrypt` entry that does not actually open as an encrypted document all fail closed with a typed `emptyReason`.

- **Runtime dependency**: Unlike `sovereign-ooxml-text-extract` (zero runtime deps), Tier 1 depends on `pdfjs-dist` (pinned `6.5.438`, Apache-2.0) because a hand-written PDF parser is a large security surface.
- **Table heuristics**: v0.1 table detection is conservative (requires >= 3 consecutive lines with >= 2 aligned amount tokens). Complex merged-header tables may emit `table_structure_uncertain`.
- **OCR accuracy**: Tesseract.js is reliable on clean scans but weaker on skewed phone photos of crumpled receipts; a RapidOCR/ONNX adapter is planned for a later companion package.
- **Signatures & XFA**: Digital signatures and XFA forms are detected and flagged (`digital_signature_present`, `xfa_form`) but not cryptographically verified or rendered.
- **HEIC images**: Not supported in v0.1 (PNG, JPEG, TIFF are supported).
- **OS network isolation**: Code-level offline guarantees (bytes-only input, local asset paths, SHA-256-pinned local tessdata, network-deny tests) apply on all OSes; the memory cap is enforced on every OS by a watchdog inside the isolated child that reads its own resident memory (plus the parent's `/proc/<pid>/statm` poll on Linux and V8 `--max-old-space-size`).

## Report a bug or request a feature

```sh
npx sovereign-pdf-extract feedback    # inside a source checkout: node dist/feedbackBin.js feedback
```

It asks what went wrong (or what you would like), drafts the issue with your package, Node.js and operating system versions, and opens a pre-filled GitHub issue. You read it, edit it and submit it from your own GitHub account. The tool sends nothing itself: no telemetry, no server and no token.

Before the draft is shown, home-directory paths, API keys and tokens, e-mail addresses and environment-variable values are removed. That is pattern matching, so it can miss an unusual secret: read the draft before you submit it.

Useful options: `--bug` or `--feature`, `--title`, `--message`, `--error-file <path>` (attach a log), `--out <path>` (save the full text), `--no-open` (print the link only) and `--help`.

## Star and feedback links on the command line

In a terminal, `--help`, `-h`, running with no command and `feedback --help` end with the repository and feedback links, and a `feedback` draft ends with one line pointing to the repository. These lines appear only when a person is reading in a terminal: they are left out when output is piped, when standard input or output is not a terminal, when a CI variable such as `CI` or `GITHUB_ACTIONS` is set, and when `--json` is used. `extract --help` is not changed, there is no install script, and nothing is contacted. Importing the library prints nothing.

## Comparison

Checked on 2026-12-23 against each project's README and npm metadata. Versions: pdf-parse 2.4.5 and unpdf 3.1.0 (npm). Both are built on Mozilla's PDF.js, as this package is. The table is about extracting text from PDFs locally in Node.js and knowing when that text should not be trusted.

| | sovereign-pdf-extract | [pdf-parse](https://github.com/mehmet-kozan/pdf-parse) | [unpdf](https://github.com/unjs/unpdf) |
| --- | --- | --- | --- |
| Runtime | Node.js 22.12+ | Node.js and browser | Node.js, Bun, browsers, serverless (README says Node.js 24+) |
| Runtime dependencies | 1 (`pdfjs-dist`, pinned) | `pdfjs-dist`, `@napi-rs/canvas` | Bundles a serverless build of PDF.js |
| Output | Text, lines with display-space bounding boxes, tables, layout, JSON | Text, images, tables | Text per page, text items with coordinates, images, rendered pages |
| Command line | `extract <file> [--json] [--layout] [--review]` | Not the focus of its README | Not the focus of its README |
| Flags unreliable text | Deterministic review flags and fidelity score: invisible text, scanned pages, uncertain tables and more | Not stated in its README | Can spot scanned pages before OCR |
| OCR | Optional offline companion, only on pages Tier 1 flags, no network | Not stated in its README | Not included; its README describes spotting scanned pages before they are sent to OCR |
| Hostile PDF limits | Isolated child process with time and memory limits (default in the CLI) | Not stated in its README | Not stated in its README |
| On npm | Yes (0.2.0) | Yes | Yes |

Use pdf-parse or unpdf when you need browser or edge runtimes, image extraction or page rendering. Use this package when you want local extraction with review flags, bounding-box citations and limits on hostile files.

## Conformance

Versioned cross-language JSON conformance vectors live in [`conformance/`](conformance/README.md) and are verified in CI via `test/conformance.test.ts`.

## License

MIT. Copyright (c) 2026 Infinite Systems LLC. See [LICENSE](LICENSE). Uses `pdfjs-dist` (Apache-2.0); optional OCR companion uses `tesseract.js` (Apache-2.0) and `@napi-rs/canvas` (MIT).

### Updating (zero telemetry)

- **Manual changelog check**: `check-update [--changelog <file>] [--manifest <file>] [--json]` reads local notes when you run it. Nothing checks in the background or at startup, and this command makes no network request.
- **What's New**: `whats-new --state <file> [--dismiss]` shows first-launch notes and records dismissal only in the path you choose.
- **Explicit opt-in upgrade**: `update [--dry-run] [--json]` queries npm once, then detects global npm/pnpm/yarn/bun installs and upgrades via direct argument list (no shell). Local `node_modules`, `npx` caches, and source checkouts are never modified; the exact upgrade command is printed instead.
- **Offline build-age hint**: when a build is more than 90 days past its release date, interactive terminals receive one neutral stderr line suggesting `check-update`. Zero network calls, and strictly suppressed in CI, non-TTY pipes, `--json`, `--format=json`, `--quiet`, or when `NO_UPDATE_NOTIFIER=1` is set.

## More from Tyler

Other open-source projects by [Tyler Tolbert](https://github.com/ShatteredSovereign):

- [sovereign-llm-stream-parsers](https://github.com/ShatteredSovereign/sovereign-llm-stream-parsers): SSE stream parsers for OpenAI-compatible and Anthropic APIs, with tool-call accumulation and a partial-JSON reader.
- [sovereign-ooxml-text-extract](https://github.com/ShatteredSovereign/sovereign-ooxml-text-extract): plain text from .docx, .xlsx and .pptx files, with no runtime dependencies and limits on hostile archives.
- [sovereign-repo-guardrails](https://github.com/ShatteredSovereign/sovereign-repo-guardrails): secret scan, dead exports, dependency audit and code-smell ratchets for a repository.
- [sovereign-accounting](https://github.com/ShatteredSovereign/sovereign-accounting): local-first double-entry bookkeeping CLI where agents propose, code checks, and only people sign.
- [sovereign-mcp-auditor](https://github.com/ShatteredSovereign/sovereign-mcp-auditor): MCP traffic logging, latency and error reporting per server, and pattern scanning of local MCP server source.
