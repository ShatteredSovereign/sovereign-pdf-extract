# sovereign-pdf-extract

[![CI](https://github.com/ShatteredSovereign/sovereign-pdf-extract/actions/workflows/ci.yml/badge.svg)](https://github.com/ShatteredSovereign/sovereign-pdf-extract/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 22.12](https://img.shields.io/badge/node-%3E%3D22.12-brightgreen.svg)](https://nodejs.org)

Local-first three-tier PDF and offline OCR text extractor with deterministic review flags, display-space bounding-box citations, and hostile-PDF child-process sandboxing.

![Terminal demo: Tier 1 native ledger extraction (clean, fidelityScore 100, 0 OCR calls), Tier 2 offline OCR of a scanned invoice with sockets, DNS and fetch blocked (0 network attempts), and hostile PDFs: an invisible-text shadow attack (invisible_text) and a 180 MiB flate bomb stopped by the memory cap (budget_exceeded, review_required), a committed conformance fixture extracted as plain text, the manual check-update command, and the conformance suite passing 8/8 cases](https://raw.githubusercontent.com/ShatteredSovereign/sovereign-pdf-extract/main/docs/demo.gif)

Sibling of [`sovereign-ooxml-text-extract`](https://github.com/ShatteredSovereign/sovereign-ooxml-text-extract) v0.3.0, sharing the exact same `review` contract (`review.flags`, `review.fidelityScore`, `review.tier`).

## Architecture

1. **Tier 1 (Deterministic native PDF, zero LLM tokens)**: Uses `pdfjs-dist` (Apache-2.0, pinned `6.5.438`) with `isEvalSupported: false`, `enableScripting: false`, `enableXfa: false`, local asset paths only, and optional child-process isolation (`isolate: true`, default in the CLI) with wall-clock and RSS memory watchdogs. Extracts display-space line bounding boxes, conservative financial tables, image inventory, rotation, forms, JS/Launch actions, attachments, and invisible-text shadow attacks (rendering mode 3 or 7).
2. **Tier 2 (Optional offline local OCR)**: Pluggable `OcrAdapter` interface. The companion package `sovereign-pdf-extract-ocr-tesseract` bundles `tesseract.js` v7 + `@napi-rs/canvas` + SHA-256-verified local `eng.traineddata.gz` with zero network calls. Tier 2 runs **only** on pages or uncovered image regions flagged by Tier 1; clean native pages are never OCR'd.
3. **Tier 3 (Selective crop escalation)**: Exports only flagged PNG crops + `manifest.json` (`--export-escalations <dir>`) or passes them to a caller-supplied `VisionCallback`. Callback results are attached under `escalations[i].resolution` labeled `kind: "agent_read"` and never mutate extracted `text`, `lines`, or `review.tier`. The library makes zero network or model calls.

## Install

```bash
npm install sovereign-pdf-extract
# Optional offline Tier 2 OCR companion:
npm install sovereign-pdf-extract-ocr-tesseract
```

Requires Node.js >= 22.12.0.

## CLI

```bash
npx sovereign-pdf-extract extract statement.pdf --json --layout --review
npx sovereign-pdf-extract extract scan.pdf --ocr tesseract --review --fail-on-review=review_required
npx sovereign-pdf-extract extract scan.pdf --ocr tesseract --export-escalations ./review-crops
npx sovereign-pdf-extract feedback
```

Exit codes: `0` done, `1` unreadable or budget exceeded, `2` usage error, `3` `--fail-on-review` threshold met.

When a person runs `--help` or `feedback --help` in a terminal, the help ends with a link to star the project on GitHub and a link to the issue tracker, and an interactive `feedback` draft ends with one line pointing to the repository. These lines are left out when output is piped or redirected, when standard input or output is not a terminal, when a CI variable (`CI`, `CONTINUOUS_INTEGRATION`, `GITHUB_ACTIONS`, `BUILD_NUMBER` or `TF_BUILD`) is set, and when `--json` or `--format json` or `--format sarif` is given. Running the command with no arguments shows the same help. `extract --help` is not changed. Importing the library prints nothing, and there is no install script.

## Check for a newer version (`check-update`)

```sh
npx sovereign-pdf-extract check-update          # human-readable
npx sovereign-pdf-extract check-update --json   # machine-readable
```

This is the only time the tool looks for updates, and it happens only when you run this command. It makes one read-only HTTPS request to `https://registry.npmjs.org/sovereign-pdf-extract/latest`, gives up after 5 seconds, and installs nothing. No command checks for updates on startup or in the background, every other command stays offline, and nothing is sent beyond the package name in the URL. This package is not on npm yet, so the command currently reports that no published version was found.

| Result | Output | Exit code |
| --- | --- | --- |
| Up to date | `sovereign-pdf-extract <version> is up to date.` (or a note when your copy is newer than npm's `latest`) | 0 |
| Update available | Current version, latest version, `npm install -g sovereign-pdf-extract@latest` and `npx sovereign-pdf-extract@latest` | 0 |
| Not published on npm | Says no published version was found | 0 |
| Offline, timeout, or an unusable registry response | `Could not check for updates: ...` on standard error, no stack trace | 2 |

`--json` prints `{ package, currentVersion, latestVersion, updateAvailable, status, upgradeCommand?, error? }` on standard output, with `status` one of `up-to-date`, `update-available`, `unpublished` or `error`, and `latestVersion` `null` when unknown. Wrong arguments exit 2.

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

## Limits and known gaps (v0.1.0)

- **Runtime dependency**: Unlike `sovereign-ooxml-text-extract` (zero runtime deps), Tier 1 depends on `pdfjs-dist` (pinned `6.5.438`, Apache-2.0) because a hand-written PDF parser is a large security surface.
- **Table heuristics**: v0.1 table detection is conservative (requires >= 3 consecutive lines with >= 2 aligned amount tokens). Complex merged-header tables may emit `table_structure_uncertain`.
- **OCR accuracy**: Tesseract.js is reliable on clean scans but weaker on skewed phone photos of crumpled receipts; a RapidOCR/ONNX adapter is planned for a later companion package.
- **Signatures & XFA**: Digital signatures and XFA forms are detected and flagged (`digital_signature_present`, `xfa_form`) but not cryptographically verified or rendered.
- **HEIC images**: Not supported in v0.1 (PNG, JPEG, TIFF are supported).
- **OS network isolation**: Code-level offline guarantees (bytes-only input, local asset paths, SHA-256-pinned local tessdata, network-deny tests) apply on all OSes; the memory cap is enforced on every OS by a watchdog inside the isolated child that reads its own resident memory (plus the parent's `/proc/<pid>/statm` poll on Linux and V8 `--max-old-space-size`).

## Conformance

Versioned cross-language JSON conformance vectors live in [`conformance/`](conformance/README.md) and are verified in CI via `test/conformance.test.ts`.

## License

MIT. Copyright (c) 2026 Infinite Systems LLC. See [LICENSE](LICENSE). Uses `pdfjs-dist` (Apache-2.0); optional OCR companion uses `tesseract.js` (Apache-2.0) and `@napi-rs/canvas` (MIT).
