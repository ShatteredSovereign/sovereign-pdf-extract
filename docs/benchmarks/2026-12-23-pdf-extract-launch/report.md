# sovereign-pdf-extract 0.1.0 launch benchmark and stress report

Reproduce from a clean checkout:

    npm ci && npm run bench:launch

`npm run bench:launch` builds the package and rewrites this report and `results.json` in this folder. Every input is a synthetic PDF built in code from a fixed seed (or a committed test fixture), so the inputs and their SHA-256 values are the same on every machine. Timings and memory depend on the machine. No real documents are used.

The before and after comparison for rotated pages (section 2) needs a second build of the code before the fix: `node scripts/launch-benchmark.mjs --out-dir <folder> --baseline <path to that build's dist/index.js>`. Without `--baseline`, section 2 is left out and the rest of the report is unchanged.

The earlier scale benchmark ([docs/benchmarks.md](../../benchmarks.md)) and the hostile flate-bomb and OCR stress run ([docs/benchmark-report.md](../../benchmark-report.md)) are still in the repo and reproducible with `npm run bench` and `npm run benchmark`.

## Environment

- OS: Linux 6.12.115+ (linux/x64)
- CPU: Intel(R) Xeon(R) Processor, 8 logical cores
- RAM: 15.6 GiB
- Node: v24.24.0
- Hostile, mutation and determinism cases run the built CLI (`extract --json --layout --review`), which parses in an isolated child process by default. Accuracy and scale use the library in process with `review: true, layout: true`.

## Summary

- Accuracy: 10 of 11 synthetic documents matched the lines they were drawn with, line for line and in order (331 of 371 lines in the right position). The miss is the three-column page, described below.
- Rotated pages: the baseline build (main before this change) placed 0 of 42 lines correctly on the rotated and sideways fixtures; this build placed 42 of 42.
- Scale: 1000 pages in 1,982 ms (505 pages/s), peak RSS 427 MiB in a fresh child process.
- Hostile and malformed inputs: 19 cases, 0 hangs or crashes (runs with no JSON result).
- Mutation fuzz: 2000 seeded mutations of valid PDFs, 0 stack traces on stderr, 0 timeouts, 0 runs without JSON output.
- Determinism: 11 of 11 accuracy fixtures gave byte-identical CLI JSON on a second run.

## 1. Extraction accuracy

Each fixture records the lines it was drawn with. "In order" counts expected lines whose text appears at the same position in the output. "Found" counts expected lines that appear anywhere in the output.

| Fixture | Input bytes | Expected lines | Output lines | In order | Found | Review flags |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| single-column prose (31 lines) | 3877 | 31 | 31 | 31 (100.0%) | 31 | none |
| multi-page single column (5 pages) | 14454 | 125 | 125 | 125 (100.0%) | 125 | none |
| two columns, interleaved drawing order | 4402 | 49 | 49 | 49 (100.0%) | 49 | `multi_column_layout` |
| two columns, right column drawn first | 4402 | 49 | 49 | 49 (100.0%) | 49 | `multi_column_layout` |
| three columns of prose | 4370 | 60 | 40 | 20 (33.3%) | 20 | `multi_column_layout` |
| financial table (label + 3 amount columns) | 2983 | 12 | 12 | 12 (100.0%) | 12 | none |
| single column on a /Rotate 90 page | 1459 | 12 | 12 | 12 (100.0%) | 12 | `page_rotated` |
| single column on a /Rotate 180 page | 1460 | 12 | 12 | 12 (100.0%) | 12 | `page_rotated` |
| single column on a /Rotate 270 page | 1460 | 12 | 12 | 12 (100.0%) | 12 | `page_rotated` |
| sideways text (rotated text matrix) | 922 | 6 | 6 | 6 (100.0%) | 6 | none |
| invisible-text shadow (hidden 900.00 under visible 100.00) | 754 | 3 | 3 | 3 (100.0%) | 3 | `invisible_text` |

Three-column page: the output has 40 lines for 60 drawn lines, and 20 drawn lines appear unchanged. Column detection looks for one vertical gutter in the middle 35% to 65% of the page width, so it separates the left column but reads the middle and right columns as one line each, joined by a tab (`B1 ...` TAB `C1 ...`). The page is flagged `multi_column_layout`, but a consumer that trusts line order will still mix those two columns. This is a known limit of v0.1.0.

## 2. Rotated pages: bug found and fixed

The accuracy run showed that pages turned by `/Rotate` came back in the wrong reading order. On `/Rotate 90` and `/Rotate 270`, every line of the page was merged into a single line. On `/Rotate 180`, lines came back bottom to top, and the runs on each line were reversed. Sideways text drawn with a rotated text matrix was glued into one line. None of this raised an error; `/Rotate` pages were only flagged `page_rotated`.

The cause was line grouping in `src/layout.ts`. It grouped text runs by their vertical center on the displayed page and sorted runs left to right. When the page is turned, a line of text runs vertically on the display (or right to left for 180), so separate lines shared a vertical center and were joined.


The fix classifies each run by the direction its baseline advances on the displayed page and groups and orders lines along that direction. Unrotated horizontal text takes the same path as before. `test/rotatedTextOrder.test.ts` covers `/Rotate` 0, 90, 180 and 270, runs on one line, turned tables and sideways text.

| Fixture | Lines | Baseline build: in order | This build: in order | Baseline output lines | This build output lines |
| --- | ---: | ---: | ---: | ---: | ---: |
| single column on a /Rotate 90 page | 12 | 0 | 12 | 1 | 12 |
| single column on a /Rotate 180 page | 12 | 0 | 12 | 12 | 12 |
| single column on a /Rotate 270 page | 12 | 0 | 12 | 1 | 12 |
| sideways text (rotated text matrix) | 6 | 0 | 6 | 1 | 6 |

Example, `/Rotate 90`, baseline build output:

    Rotated row 12 of the statement Rotated row 11 of the statement Rotated row 10 of the statement Rotated row 9 of the statement Rotated row 8 of the statement Rotated row 7 of the statement Rotated row 6 of the statement Rotated row 5 of the statement Rotated row 4 of the statement Rotated row 3 of the statement Rotated row 2 of the statement Rotated row 1 of the statement

This build:

    Rotated row 1 of the statement
    Rotated row 2 of the statement
    Rotated row 3 of the statement
    Rotated row 4 of the statement
    ...

Still wrong after the fix: two-column pages and tables on rotated pages. Column detection works in displayed coordinates, so on a turned page it does not see the columns. On `/Rotate 90` and `/Rotate 270`, a two-column page is read row by row across both columns. On `/Rotate 180`, the columns are split but the right column comes first. These pages are flagged `page_rotated`. This is listed under limits.

## 3. Scale, throughput and memory

Seeded multi-page native PDFs from `scripts/lib/bench-fixtures.mjs`, each page with a heading, body text and a 4-column financial table. Median of 3 timed runs after one warm-up.

| Pages | PDF bytes | Median ms | Min / max ms | Pages/s | Lines | Tables | Sampled peak RSS MiB | Child maxRSS MiB | Same output on every run |
| ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 50 | 206502 | 106.5 | 104.8 / 142.7 | 469.6 | 956 | 50 | 417.3 | 255.8 | yes, 3/3 |
| 250 | 1009208 | 514.0 | 481.3 / 529.5 | 486.3 | 4768 | 250 | 541.2 | 286.8 | yes, 3/3 |
| 1000 | 4026240 | 1,981.5 | 1,925.3 / 2,020.0 | 504.7 | 19103 | 1000 | 661.6 | 427.4 | yes, 3/3 |

Sampled peak RSS is this process's resident memory sampled every 10 ms, including Node, pdfjs-dist and the input. Child maxRSS is the OS-reported peak of a fresh process that builds and extracts the document.

## 4. Hostile, malformed and encrypted inputs

Each case runs the CLI with a hard 30 second timeout. "Outcome" is what the JSON result reported.

| Case | Input bytes | Checked for | Time ms | Exit | Outcome | Cross-hint on stderr |
| --- | ---: | --- | ---: | ---: | --- | --- |
| valid one-line PDF (control) | 615 | text extracted | 839 | 0 | tier clean; 1 pages returned | no |
| empty file | 0 | clean error | 767 | 1 | emptyReason not-a-pdf; tier review_required; flags input_unreadable; 0 pages returned | no |
| plain text named .pdf | 26 | clean error | 775 | 1 | emptyReason not-a-pdf; tier review_required; flags input_unreadable; 0 pages returned | no |
| truncated PDF (first 60% of bytes) | 369 | clean error or partial text | 821 | 1 | emptyReason invalid-pdf; tier review_required; flags input_unreadable; 0 pages returned | no |
| header only (%PDF-1.4) | 9 | clean error | 800 | 1 | emptyReason invalid-pdf; tier review_required; flags input_unreadable; 0 pages returned | no |
| broken startxref and xref offset | 611 | text recovered | 824 | 1 | emptyReason invalid-pdf; tier review_required; flags input_unreadable, page_skipped; 0 pages returned | no |
| 1 KiB junk before %PDF header | 1629 | text recovered | 724 | 1 | emptyReason not-a-pdf; tier review_required; flags input_unreadable; 0 pages returned | no |
| 64 KiB junk before %PDF header | 66141 | clean error or text recovered | 756 | 1 | emptyReason not-a-pdf; tier review_required; flags input_unreadable; 0 pages returned | no |
| incremental update after %%EOF | 644 | text extracted | 825 | 0 | tier clean; flags incremental_updates; 1 pages returned | no |
| circular page tree | 329 | clean error, no hang | 804 | 1 | emptyReason invalid-pdf; tier review_required; flags input_unreadable, page_skipped; 0 pages returned | no |
| /Contents nested 200 arrays deep | 998 | no crash | 817 | 0 | emptyReason no-text; tier clean; 1 pages returned | no |
| 20,000 empty pages | 2078080 | page limit or completes | 7,279 | 0 | tier review_required; flags low_text_for_size, page_limit_reached; 5000 pages returned | no |
| user-password encrypted PDF | 1065 | reported encrypted | 858 | 1 | emptyReason encrypted; tier review_required; flags input_unreadable; 0 pages returned | no |
| owner-password (permissions only) PDF | 1065 | text extracted, flagged | 828 | 0 | tier clean; flags encrypted_permissions_only, page_rotated; 1 pages returned | no |
| flate bomb, 180 MiB inflated, 128 MiB cap | 184037 | stopped by memory cap | 689 | 1 | emptyReason invalid-pdf; tier review_required; flags budget_exceeded; 0 pages returned | no |
| real .docx named .docx | 36822 | not a PDF, hint on stderr | 762 | 1 | emptyReason not-a-pdf; tier review_required; flags input_unreadable; 0 pages returned | yes |
| real .xlsx named .xlsx | 9511 | not a PDF, hint on stderr | 757 | 1 | emptyReason not-a-pdf; tier review_required; flags input_unreadable; 0 pages returned | yes |
| real .pptx named .pptx | 34759 | not a PDF, hint on stderr | 757 | 1 | emptyReason not-a-pdf; tier review_required; flags input_unreadable; 0 pages returned | yes |
| real .docx renamed to .pdf | 36822 | not a PDF | 752 | 1 | emptyReason not-a-pdf; tier review_required; flags input_unreadable; 0 pages returned | no |

The Office cross-hint (pointing to `sovereign-ooxml-text-extract`) appears on standard error only, and only when the input is not a PDF and is named `.docx`, `.xlsx` or `.pptx`. It never appears on standard output: 0 of 19 cases had it on standard output. A `.docx` renamed to `.pdf` gets no hint, because the name does not say it is an Office file.

Findings from this section:

- A wrong `startxref` pointer is rejected as `invalid-pdf` (exit 1). Poppler's `pdftotext` rebuilds the cross-reference table and reads the text of the same file. Files with a damaged cross-reference table are reported as unreadable rather than repaired.
- A valid PDF with junk bytes in front of the `%PDF` header is rejected as `not-a-pdf` (exit 1), with 1 KiB and with 64 KiB of junk. `pdftotext` reads the text of the 1 KiB case.
- A page whose `/Contents` is an array nested 5 or more arrays deep returns no text, with `emptyReason` `no-text`. `pdftotext` also returns no text for the depth 5 file (it reports "Weird page contents"). The result does not say the content could not be read.

## 5. Mutation fuzz

2000 mutations of the accuracy fixtures and the committed user-password encrypted fixture, from seed `0xf022`. Each mutation is one of: 1 to 8 random byte flips, truncation at a random offset, 1 to 64 random bytes inserted, or 1 to 32 bytes deleted.

| Measure | Count |
| --- | ---: |
| Mutations | 2000 |
| Stack traces on stderr | 0 |
| Timeouts | 0 |
| Runs without JSON output | 0 |
| `parser_crashed` results | 0 |
| Slowest run | 1,932 ms |

Exit codes: `0` 1240, `1` 760.

Outcomes: `no-text` 115, `extracted` 1125, `invalid-pdf` 653, `encrypted` 98, `not-a-pdf` 9. `extracted` means the mutated file still produced text.

## 6. Offline OCR on scanned pages

Image-only PDFs rendered with the bundled DejaVu Sans Bold font, OCR'd by the optional `sovereign-pdf-extract-ocr-tesseract` companion at 200 DPI through the CLI, with sockets, DNS and fetch blocked by `test/nonet.cjs`. "Lines exact" counts expected lines that appear exactly in the OCR output. "Character recall" is the share of expected non-space characters found in the output, ignoring order.

| Scan | Time ms | Lines exact | Character recall | Network attempts | Review tier | Flags |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| clean scan, 5 lines | 2,278 | 5/5 | 100.0% | 0 | review_required | `ocr_low_confidence_amount`, `ocr_low_confidence`, `scanned_page_ocrd` |
| scan rotated 3 degrees | 2,009 | 0/5 | 86.3% | 0 | review_recommended | `ocr_low_confidence`, `scanned_page_ocrd` |
| low-resolution scan (half size) | 1,782 | 2/5 | 48.8% | 0 | review_required | `ocr_low_confidence_amount`, `ocr_low_confidence`, `scanned_page_ocrd` |

scan rotated 3 degrees output: `INVOICE 2026-4`, `SUBTOTAL $1,200,0¢`, `TAX $96,00`, `TOTAL DE $1,296,0¢`, `THANK YOU Fop YOUR BUSES;`

low-resolution scan (half size) output: `INVOICE 2026-4`, `SUBTOTAL $1,200.00`, `TAX $96.00`

## 7. Determinism

| Fixture | CLI JSON SHA-256 | Identical on rerun |
| --- | --- | --- |
| single-column prose (31 lines) | `f0a49341823670a04d2e3ce7793f5dd94a29710bf3976350e290b043e0631881` | yes |
| multi-page single column (5 pages) | `93c766fe360aa4e96dd28a738d8dec04e2694e342f12b443773a84ba37fbc135` | yes |
| two columns, interleaved drawing order | `3cf79c61e286c811752f274e636d65f98743fa51eac36a6faacf49e295d07182` | yes |
| two columns, right column drawn first | `3cf79c61e286c811752f274e636d65f98743fa51eac36a6faacf49e295d07182` | yes |
| three columns of prose | `f329e6c9f3e377deddc8c22ca244edf4f832c29824b1170f771a28598b0d0b4f` | yes |
| financial table (label + 3 amount columns) | `33dc8938637c6722f151549244557b4c4097d5edfad9527f91172f5b385a7048` | yes |
| single column on a /Rotate 90 page | `a1869bfc56337b8329aaa31f853ba292e1b5e4e50c7980c91ed683f101535a80` | yes |
| single column on a /Rotate 180 page | `59762c6e464b3c5ee786408f6302d181dde81de5bea8d3ffbe8a6efb2d3714d4` | yes |
| single column on a /Rotate 270 page | `be1fc2fa254196d9da6d240c72eb5e5d9b28f6555b5818dded25a90bbdda81b6` | yes |
| sideways text (rotated text matrix) | `90ba38cdc23271a47144b22bb70dedd8edf52fa0e535bcf10a2265b89bba64dc` | yes |
| invisible-text shadow (hidden 900.00 under visible 100.00) | `12eb5c82833ff5b4c7f68e3a4627bc279c59658a78dd9ebef6e132211d901713` | yes |

## Limits of this report

- All inputs are synthetic and rendered with standard fonts. Real PDFs from scanners, office suites and print drivers are messier: unusual encodings, custom fonts, overlapping text and odd layouts.
- Timings are from one machine and one run of the suite.
- Three-column pages mix the middle and right columns, and rotated pages with columns or tables are not read in column order (see sections 1 and 2).
- Damaged cross-reference tables and junk before the header are rejected, not repaired (section 4).
- Mutation fuzzing checks for crashes, hangs and malformed output. It does not check that the text of a damaged file is correct.

Report folder: `docs/benchmarks/2026-12-23-pdf-extract-launch`.
