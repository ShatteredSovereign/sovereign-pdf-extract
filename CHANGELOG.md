# Changelog

All notable changes to `sovereign-pdf-extract` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Features

- Structured Keep-a-Changelog sections (`Features`, `Bug fixes`, `Tax-law updates`) and a current-version entry for `0.2.0`.
- User-initiated offline `check-update` that compares the installed version with local `CHANGELOG.md` or a `--changelog` / `--manifest` file and prints a multi-version delta grouped by Features, Bug fixes, and Tax-law updates. Zero background phone-home, telemetry, or auto-fetch on startup.
- Dismissible first-launch `whats-new --state <file> [--dismiss]` that stores last-seen state only in a user-chosen path and refuses symlinks, vault/secret directories, and file-as-parent paths on POSIX and Windows.
- Cross-platform CLI tests that invoke the built binary through `process.execPath` and require unknown flags, missing option values, and invalid subcommands to exit 2.
- CLI tests that every entry point (`extract`, `feedback`, `check-update`, `whats-new`, `update`, `--help`, `--version`) rejects unknown flags such as `--bogus`, `-Z` and `--unknown=1` with a stderr error and a non-zero exit code.
- Adversarial tests for missing `%%EOF`, ZIP+PDF polyglots, nested and cyclic `/Contents`, undecodable content streams, dangling trailer `/Encrypt`, truncated bodies and non-PDF bytes.
- Top-level unknown commands now print `Unknown command: …` on standard error before the usage text.
- Empty-looking pages whose `/Contents` cannot be resolved are skipped and reported as unreadable instead of returning `emptyReason` `no-text` with a clean review tier.

### Bug fixes

- CLI `--help`, `-h`, `--version` and `-v` reject extra arguments instead of ignoring them.
- `check-update --help` and `update --help` reject unknown flags instead of printing help and exiting 0.
- PDF preflight rejects ZIP, HTML, PostScript and executable polyglots that only contain `%PDF-` after a foreign header.
- A PDF without `%%EOF` is reported as `invalid-pdf`.
- A trailer `/Encrypt` entry that pdfjs-dist opens with no password and no permission bits is reported as `encrypted`.
- In-process document load is bounded by `timeoutMs` and load failures become `invalid-pdf` rather than an unhandled exception.
- CLI input: `extract` refuses symbolic links and non-regular files (directories, FIFOs, devices) before `open`, using `lstat` plus `O_NOFOLLOW` where the platform provides it, so a named pipe cannot hang the process and a symlink cannot redirect the read.
- CLI `--ocr`: a missing module or a module with no adapter factory now exits 1 with `Could not load OCR adapter` instead of silently extracting without OCR (`--no-isolate`) or reporting a valid PDF as `invalid-pdf` (isolated child).
- CLI `--export-escalations`: write failures, including an unwritable directory or a symlink target, print `Could not export escalations` and exit 1 with no stack trace.
- Preflight, `scanIncomplete` propagation, page selection, operator-stack cap and CLI file open were hardened so truncated, looping and oversized inputs stay within structured failures.
- Unknown flags, missing option values, and invalid subcommands fail closed with a stderr usage error and exit code 2.
- What's New and changelog path checks allow macOS OS root symlink ancestors (`/var`, `/tmp`, `/etc`) so normal temp and state paths work, while still refusing symlink leaves and user-created symlink directories.

### Tax-law updates

- None. This package extracts PDF text and does not ship tax-law tables.

## [0.2.0] - 2026-12-24

### Features

- Zero-telemetry update UX:
  - Offline build-age hint (`TOOL_RELEASE_DATE = "2026-12-24"`): emits one neutral stderr line pointing to `check-update` on interactive TTYs once a build is more than 90 days old; silent in CI, non-TTY pipes, `--json`, `--format=json`, `--quiet`, or with `NO_UPDATE_NOTIFIER`, with zero network calls, background watchers, or state files.
  - Explicit opt-in `update` command (with `--dry-run` and `--json`): detects global npm/pnpm/yarn/bun installs and upgrades via direct argument list (no shell), while leaving local `node_modules`, `npx` caches, and source checkouts untouched and printing the exact upgrade command instead.

### Bug fixes

- None in this release.

### Tax-law updates

- None. This package extracts PDF text and does not ship tax-law tables.

## [0.1.1] - 2026-12-23

### Features

- `npm run bench:launch` (`scripts/launch-benchmark.mjs`): launch benchmark and stress suite covering line-by-line extraction accuracy on 11 synthetic documents, rotated pages, scale and memory, 19 hostile, malformed and encrypted inputs, 2,000 seeded mutations, offline OCR on clean, skewed and low-resolution scans, and determinism. The report is `docs/benchmarks/2026-12-23-pdf-extract-launch/report.md`.
- `docs/demo.gif` regenerated from a live run of `scripts/demo.mjs`. It adds a `/Rotate 90` page read in drawn order and a summary of the launch benchmark report, and the `check-update` step shows the live npm result instead of the old "no published version" message.
- Command line: when a file that is not a PDF is named `.docx`, `.xlsx`, `.pptx`, `.docm`, `.xlsm` or `.pptm` (any letter case), standard error gets `extract: <file>: not a PDF file. For Office files (.docx, .xlsx, .pptx), see sovereign-ooxml-text-extract (https://github.com/ShatteredSovereign/sovereign-ooxml-text-extract).` Before, this case printed nothing on standard error. Standard output, JSON results and exit codes are unchanged, and other non-PDF inputs get no hint.
- Repository: `.github/FUNDING.yml`, `.github/dependabot.yml` (weekly npm and GitHub Actions updates) and `.editorconfig`, matching the sibling repositories.
- README: Feedback, Comparison and Star/feedback-link sections, and a note that the package is ESM only (CommonJS can still `require()` it on Node 22.12 and newer).
- Repository: GitHub Actions in `.github/workflows` are pinned to full commit SHAs, with the version in a comment so Dependabot can update them.
- Repository: `.github/workflows/release.yml` publishes a `v*` tag to npm with provenance (`npm publish --provenance`) after checking that the tag matches `package.json` and running `verify` and `smoke`, then attaches the packed tarball to the GitHub Release. It uses npm trusted publishing (OIDC), which must be configured on npmjs.com before the first tagged release.
- Repository: `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1), `.github/PULL_REQUEST_TEMPLATE.md` and `llms.txt`.
- Repository: `CHANGELOG.md` is included in the npm package.
- `examples/`: a runnable Node.js example that uses the built package from a checkout.
- README: a "More from Tyler" section linking the GitHub profile and the other public repositories.
- CONTRIBUTING: documents the CI platform policy (Ubuntu and Windows required, macOS optional).
- Interactive command line: `--help` and `feedback --help` end with `Star it on GitHub` and `Send feedback` links, and an interactive `feedback` draft ends with one line pointing to the repository. The lines appear only for a person at a terminal. They are not printed when output is piped or redirected, when a CI variable is set, or with `--json` or `--format json|sarif`. Running the command with no arguments shows the same help. `extract --help` is not changed. Library imports print nothing, and no install script was added.
- `npm run bench` (`scripts/bench.mjs`): seeded scale benchmark over 50, 250 and 1,000 page native PDFs plus a 40-document CLI corpus, reporting throughput, latency, SHA-256 output repeatability and memory. Recorded results are in `docs/benchmarks.md`.
- Demo GIF now also shows a committed conformance fixture, the manual `check-update` command and the conformance suite result.
- `check-update [--json]`: asks the npm registry once whether a newer version is published, and prints the upgrade command when one is. It is manual only: nothing checks for updates on startup or in the background, and every other command stays offline. A package that is not on npm is reported as not published (exit 0); offline, a timeout (5 seconds) or an unusable response exits 2 with a short message and no stack trace.

### Features

- README, `llms.txt` and `SECURITY.md`: `sovereign-pdf-extract` is on npm, so the install instructions use `npm install sovereign-pdf-extract` again. The optional OCR companion is still not on npm and is installed from the GitHub Release tarball. The README limits now list rotated pages with columns or tables, three-column pages, and damaged cross-reference tables or junk before the header.
- Package description leads with `Extract text from PDFs in Node.js` and presents offline OCR as optional. Keywords drop `accounting` (one use case, not a capability) and add `pdf-extraction`, `nodejs`, `typescript`, `cli`, `bounding-box` and `citations`.
- README: the opening sentence replaces the internal terms with the task wording.
- `llms.txt`: adds When to use, When not to use (including a pointer to sovereign-ooxml-text-extract for .docx, .xlsx and .pptx), install from source with a minimal example, CLI flags and exit codes, and sibling packages.
- README: the Install section no longer shows `npm install sovereign-pdf-extract` and `npm install sovereign-pdf-extract-ocr-tesseract`, which fail because neither package is on npm yet. It gives clone, build and pack instructions instead.
- Tests: the coverage thresholds are raised from 85% for everything to 95% statements, 95% lines, 95% functions and 88% branches, close to the measured 96.8%, 98.0%, 97.0% and 91.6%.
- `docs/demo.gif` regenerated from a live run after 0.1.1 reached npm, so the `check-update` step shows `sovereign-pdf-extract 0.1.1 is up to date.`. The README alt text describes the new `/Rotate 90` and benchmark sections.

### Bug fixes

- Reading order on rotated pages: on a page turned by `/Rotate 90` or `/Rotate 270`, every line was merged into one line, and on `/Rotate 180` lines came back bottom to top with the runs on each line reversed. Sideways text drawn with a rotated text matrix was glued into one line. Lines are now grouped and ordered along the direction the baseline advances on the displayed page, so these pages read top to bottom in the original order. Unrotated horizontal text is unchanged. Found by the launch benchmark; covered by `test/rotatedTextOrder.test.ts`. Two-column pages and tables on rotated pages are still not read in column order (see the README limits).
- Feedback redaction: the home directory's trailing `/` and `\` characters are now trimmed by a linear scan instead of a `/[\\/]+$/` replace, which CodeQL flagged as polynomial (`js/polynomial-redos`). Results are unchanged.
- Amount token extraction: leading and trailing `,`, `;` and `:` are trimmed by a linear scan instead of a replace CodeQL flagged as polynomial (`js/polynomial-redos`). Results are unchanged.
- Isolated child process: the worker exited right after `process.send(result)`, which could drop IPC results above roughly 100 KB, so valid PDFs with large layout output came back as `parser_crashed` from the isolated CLI (the default). The worker now waits for the IPC write to finish before exiting. Found by the new scale benchmark; covered by `test/isolatedLargeResult.test.ts`.
- Tests: `test/cliStarLinks.test.ts` reuses the existing build when it is newer than the sources, and its build hook has a 120 second timeout instead of the default 10 seconds.

### Tax-law updates

- None. This package extracts PDF text and does not ship tax-law tables.

## [0.1.0] - 2026-12-22

### Features

- **Tier 1 native PDF extractor** backed by `pdfjs-dist` `6.5.438` with `isEvalSupported: false`, `enableScripting: false`, `enableXfa: false`, local asset paths, display-space line bounding boxes, multi-column detection, conservative financial table detection, image inventory, rotation normalization, AcroForm/XFA/annotation/JS/Launch/attachment/incremental-update detection, and invisible-text shadow-attack detection (rendering modes 3 and 7).
- **Child-process isolation** (`isolate: true`, default in CLI) with `--max-old-space-size`, a cross-OS memory watchdog inside the child (plus a Linux RSS poll in the parent), wall-clock timeout, and structured `budget_exceeded` / `parser_crashed` failures.
- **Exact `sovereign-ooxml-text-extract@0.3.0` review contract parity**: `review.flags`, `review.fidelityScore`, `review.tier`, identical penalty weights/caps/sort order, PDF location variant, and 37 deterministic PDF/OCR + shared flag codes.
- **Optional offline Tier 2 OCR companion (`sovereign-pdf-extract-ocr-tesseract`)**: `tesseract.js` 7.0.0 + `@napi-rs/canvas` + bundled SHA-256-verified `eng.traineddata.gz`, running only on Tier 1 flagged pages/regions or standalone PNG/JPEG/TIFF images with zero network calls.
- **Tier 3 selective escalation**: `--export-escalations <dir>` (safe `manifest.json` + `<16-hex>.png` with symlink refusal) and caller-supplied `VisionCallback` returning `agent_read` resolutions that never mutate `text`, `lines`, or `review.tier`.
- **CLI & feedback command**: `extract` (`--json`, `--layout`, `--review`, `--fail-on-review`, `--ocr`, `--ocr-dpi`, `--export-escalations`, `--pages`, `--password-stdin`, `--max-pages`, `--timeout-ms`, `--memory-mb`, `--no-isolate`) and redacted `feedback` command.
- **Verification suite**: 168 unit, integration, offline OCR, network-deny, and hostile-PDF red-team tests, reproducible benchmark report (`docs/benchmark-report.md`), fresh-install `npm pack` smoke test, and cross-OS GitHub Actions CI matrix (Ubuntu/macOS/Windows, Node 22/24).

### Bug fixes

- None in the initial public release.

### Tax-law updates

- None. This package extracts PDF text and does not ship tax-law tables.
