# Contributing

## Setup

```sh
npm ci
npm run verify
```

Working on this repository needs Node.js 22.22.2 or newer on the 22 line, or 24.15 or newer on the 24 line, because `eslint-plugin-jsdoc` 65 requires it (`^22.22.2 || >=24.15.0`; ESLint 10 alone needs 22.13). Node 23 and 24.0 to 24.14 are not supported for development. The published packages depend on neither tool, so they still support Node 22.12 (`engines.node`).

`verify` runs typecheck (both packages), lint (zero warnings allowed), tests with coverage thresholds, and the build. All of them must pass before a change is merged. CI runs the same steps, plus `npm run smoke` (a fresh install of the packed tarball) and `npm audit`, on Ubuntu, macOS and Windows with Node 22 and 24. A test that depends on the operating system must say so and skip itself elsewhere, never be deleted.

## CI platforms

Ubuntu and Windows are the required CI platforms: a pull request can merge only when `verify` passes on both, with Node 22 and 24. The macOS jobs run in the same matrix but are optional. GitHub's macOS runners often sit in a queue for a long time, so a pending or slow macOS job does not block a merge. A macOS failure is still looked at and fixed; it is not ignored. If macOS runs keep queueing, they can move to a scheduled run instead of every pull request.

Useful individual commands:

| Command | What it does |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit` for the main package and the OCR companion. |
| `npm run lint` | ESLint with type-aware rules and `--max-warnings 0`. |
| `npm test` | vitest, without coverage. |
| `npm run test:coverage` | vitest with v8 coverage and the thresholds in `vitest.config.ts`. |
| `npm run build` | Builds `dist/` for both packages. |
| `npm run smoke` | Packs the tarballs and installs them into a throwaway project. |
| `npm run benchmark` | Regenerates `docs/benchmark-report.md`. |
| `npm run bench:launch` | Regenerates the launch benchmark report in `docs/benchmarks/2026-12-23-pdf-extract-launch/`. |
| `npm run demo` | Runs the terminal demo used for `docs/demo.gif`. |

## Module layout

| File | Responsibility |
| --- | --- |
| `src/index.ts` | The only public entry point. Re-exports the public API and types. |
| `src/extract.ts` | `extractPdf` and `extractPdfText`: picks in-process or isolated execution. |
| `src/extractCore.ts` | The in-process pipeline: preflight, document load gates, review report and escalations. |
| `src/extractPages.ts` | Per-page Tier 1 extraction, empty-page Contents checks, Tier 2 OCR and the page loop. |
| `src/preflight.ts` | Byte-level checks: PDF header, PNG/JPEG/TIFF signatures, polyglot prefixes, incremental updates, `%%EOF`, trailer `/Encrypt`, XFA marker, source hash. |
| `src/pdfBytes.ts`, `src/pdfObjects.ts`, `src/contentsInspect.ts`, `src/pdfGates.ts` | Bounded classic-PDF byte scan, `/Contents` walk for empty-looking pages, and fail-closed gates for missing EOF, load timeout and dangling encryption. |
| `src/pdfLoader.ts` | Hardened `pdfjs-dist` loading (no eval, scripting or XFA, local assets only) and document/annotation inspection. |
| `src/operatorScan.ts` | Walks the page operator list for images, vector drawing and invisible text (rendering modes 3 and 7). |
| `src/layout.ts` | Turns text runs into display-space lines, detects columns and conservative tables. |
| `src/geometry.ts` | Matrix and bounding-box math, amount-token matching, `--pages` parsing. |
| `src/pageClassifier.ts` | Classifies each page (native, scanned, OCR layer, vector text, empty) and decides whether Tier 2 is needed. |
| `src/ocrMerge.ts` | Tier 2 OCR execution, pixel-to-display mapping, confidence flags and merge rules. |
| `src/escalation.ts` | Tier 3: deterministic crop ids, PNG crop rendering, symlink-refusing export, caller callback. |
| `src/reviewCatalog.ts` | Flag catalog, penalty weights, fidelity score, tier and the flag collector. |
| `src/reviewTypes.ts`, `src/types.ts` | Public review and extraction types. |
| `src/sandbox.ts`, `src/sandboxWorker.ts` | Isolated child process with timeout and memory watchdog, and the worker entry. The worker is excluded from coverage. |
| `src/cliArgs.ts`, `src/cliInput.ts`, `src/cliOcr.ts`, `src/extractCli.ts`, `src/cliMain.ts` | The `extract` command: argument parsing, symlink-safe file reading, OCR adapter loading, output and exit codes, command dispatch. Offline `check-update` and `whats-new` read local changelog files. `update` is handled by `checkUpdate.ts`, the only module that calls `fetch`. |
| `src/changelogParse.ts`, `src/changelogDelta.ts`, `src/changelogLoad.ts`, `src/changelogCliArgs.ts`, `src/changelogUpdateCli.ts` | Keep-a-Changelog parsing, multi-version Features / Bug fixes / Tax-law updates deltas, and the offline `check-update` command. |
| `src/safeStatePath.ts`, `src/whatsNewState.ts`, `src/whatsNewCli.ts` | Dismissible `whats-new` state. Refuses symlinks, vault/secret directories, and file-as-parent paths on POSIX and Windows. |
| `src/feedback.ts`, `src/feedbackCli.ts`, `src/feedbackSystem.ts`, `src/feedbackBin.ts` | The `feedback` command and the executable entry point. |
| `src/cliStarLinks.ts` | Decides whether interactive `--help`, `feedback --help` and `feedback` drafts show the Star/Feedback links. Silent for pipes, CI and machine-readable output. |
| `packages/ocr-tesseract/` | Optional offline OCR companion: SHA-256-verified bundled `eng.traineddata.gz` and the `@napi-rs/canvas` rasterizer. |

Tests live in `test/`. `test/pdfFixtureBuilder.ts` builds synthetic PDFs in memory, including hostile ones (page-tree loop, flate bomb). `test/fixtures/` holds encrypted PDFs and the bundled test font; raster fixtures render with that font so OCR output is the same on every OS. All fixture content is synthetic.

## Standards

- **Hostile input first.** Every PDF and image is untrusted. Parsing runs with scripting, eval and XFA disabled, inside limits, and failures become structured results (`emptyReason`, `budget_exceeded`, `parser_crashed`) rather than crashes.
- **Offline.** No network calls anywhere, including OCR language data. The companion refuses to download traineddata.
- **Strict types.** TypeScript `strict` plus extra flags (see `tsconfig.json`), no `any`, explicit return types on functions, `import type` for types.
- **Documentation.** Every exported symbol has a TSDoc description (enforced by lint). Comments explain contracts and rationale, not history. No ticket IDs or dates in comments.
- **No silent failures.** Skipped pages are listed in `skippedPages` and flagged. Every `catch` states why it is safe.
- **Review contract.** Flag codes, penalty weights, sort order and tiers match `sovereign-ooxml-text-extract`; `test/reviewParity.test.ts` checks this. Changing the contract is a breaking change.
- **Complexity.** ESLint caps cyclomatic complexity at 12 and function length at 60 lines. Split before raising the cap.
- **Tests.** Every behaviour change comes with a test that fails on the old code. Cover limit, error and hostile-input paths. Coverage thresholds are enforced (see `vitest.config.ts`). Assert on output, not on internal calls.
- **Mechanical changes** (moves, renames, refactors) must not change any test expectation. Keep them separate from behaviour changes.
- **Pull requests.** Describe what changed and why, list the commands you ran, and keep the PR focused on one change. Update `README.md` and `CHANGELOG.md` when behaviour visible to users changes.

## Adding a review flag

1. Add the code, severity, category, summary and suggested action to `FLAG_CATALOG` in `src/reviewCatalog.ts`, and the code to `PdfReviewFlagCode` in `src/reviewTypes.ts`.
2. Record it where the condition is detected, with a location that points at the page, line or bounding box.
3. Add a test that triggers it and one that shows a clean document does not.
4. Document it in the README review section and in `CHANGELOG.md`.

## Dependency updates

Runtime dependencies are pinned exactly (`pdfjs-dist`, and `tesseract.js` and `@napi-rs/canvas` in the OCR companion) so extraction and fixture rendering stay reproducible. Move a pinned dependency by hand, in a pull request of its own, and rerun the benchmark and hostile-PDF tests.
