# Changelog

All notable changes to `sovereign-pdf-extract` are documented here.

## [Unreleased]

### Added

- Interactive command line: `--help` and `feedback --help` end with `Star it on GitHub` and `Send feedback` links, and an interactive `feedback` draft ends with one line pointing to the repository. The lines appear only for a person at a terminal. They are not printed when output is piped or redirected, when a CI variable is set, or with `--json` or `--format json|sarif`. Running the command with no arguments shows the same help. `extract --help` is not changed. Library imports print nothing, and no install script was added.

### Fixed

- Isolated child process: the worker exited right after `process.send(result)`, which could drop IPC results above roughly 100 KB, so valid PDFs with large layout output came back as `parser_crashed` from the isolated CLI (the default). The worker now waits for the IPC write to finish before exiting. Found by the new scale benchmark; covered by `test/isolatedLargeResult.test.ts`.

### Added

- `npm run bench` (`scripts/bench.mjs`): seeded scale benchmark over 50, 250 and 1,000 page native PDFs plus a 40-document CLI corpus, reporting throughput, latency, SHA-256 output repeatability and memory. Recorded results are in `docs/benchmarks.md`.
- Demo GIF now also shows a committed conformance fixture, the manual `check-update` command and the conformance suite result.

### Added

- `check-update [--json]`: asks the npm registry once whether a newer version is published, and prints the upgrade command when one is. It is manual only: nothing checks for updates on startup or in the background, and every other command stays offline. A package that is not on npm is reported as not published (exit 0); offline, a timeout (5 seconds) or an unusable response exits 2 with a short message and no stack trace.

## [0.1.0] - 2026-12-22

### Added
- **Tier 1 native PDF extractor** backed by `pdfjs-dist` `6.5.438` with `isEvalSupported: false`, `enableScripting: false`, `enableXfa: false`, local asset paths, display-space line bounding boxes, multi-column detection, conservative financial table detection, image inventory, rotation normalization, AcroForm/XFA/annotation/JS/Launch/attachment/incremental-update detection, and invisible-text shadow-attack detection (rendering modes 3 and 7).
- **Child-process isolation** (`isolate: true`, default in CLI) with `--max-old-space-size`, a cross-OS memory watchdog inside the child (plus a Linux RSS poll in the parent), wall-clock timeout, and structured `budget_exceeded` / `parser_crashed` failures.
- **Exact `sovereign-ooxml-text-extract@0.3.0` review contract parity**: `review.flags`, `review.fidelityScore`, `review.tier`, identical penalty weights/caps/sort order, PDF location variant, and 37 deterministic PDF/OCR + shared flag codes.
- **Optional offline Tier 2 OCR companion (`sovereign-pdf-extract-ocr-tesseract`)**: `tesseract.js` 7.0.0 + `@napi-rs/canvas` + bundled SHA-256-verified `eng.traineddata.gz`, running only on Tier 1 flagged pages/regions or standalone PNG/JPEG/TIFF images with zero network calls.
- **Tier 3 selective escalation**: `--export-escalations <dir>` (safe `manifest.json` + `<16-hex>.png` with symlink refusal) and caller-supplied `VisionCallback` returning `agent_read` resolutions that never mutate `text`, `lines`, or `review.tier`.
- **CLI & feedback command**: `extract` (`--json`, `--layout`, `--review`, `--fail-on-review`, `--ocr`, `--ocr-dpi`, `--export-escalations`, `--pages`, `--password-stdin`, `--max-pages`, `--timeout-ms`, `--memory-mb`, `--no-isolate`) and redacted `feedback` command.
- **Verification suite**: 168 unit, integration, offline OCR, network-deny, and hostile-PDF red-team tests, reproducible benchmark report (`docs/benchmark-report.md`), fresh-install `npm pack` smoke test, and cross-OS GitHub Actions CI matrix (Ubuntu/macOS/Windows, Node 22/24).
