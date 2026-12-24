# sovereign-pdf-extract 0.1.0 benchmark

Reproduce with:

    npm ci && npm run bench

`npm run bench` builds the package and rewrites this file. Inputs are seeded and built in code, so every machine extracts the same PDFs. Timings and memory depend on the machine; SHA-256 values and determinism results do not.

## Environment

- OS: Linux 6.12.115+ (linux/x64)
- CPU: Intel(R) Xeon(R) Processor, 8 logical cores
- RAM: 15.6 GiB
- Node: v24.24.0
- Mode: Tier 1 native extraction, in-process library call with `review: true, layout: true` (corpus: built CLI, isolated child process per document, the CLI default)
- Timing: median of 3 timed runs per size after one warm-up run

## Scale: synthetic multi-page native PDFs

Each page has a heading, two body lines and a 4-column table (account, debit, credit, balance). About 1 in 12 pages carries invisible text and about 1 in 20 carries a scanned image region, so the review flags are exercised at scale.

| Pages | PDF bytes | Median ms | Min / max ms | Pages/s | ms/page | Lines | Tables | Review tier | fidelityScore | Flags | Peak RSS MiB |
| ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- | ---: | --- | ---: |
| 50 | 206,502 | 119.2 | 106.7 / 126.6 | 419.3 | 2.38 | 956 | 50 | review_required | 56 | image_region_text_possible x6, invisible_text x6 | 279.9 |
| 250 | 1,009,208 | 505.9 | 467.5 / 517.9 | 494.1 | 2.02 | 4,768 | 250 | review_required | 52 | image_region_text_possible x16, invisible_text x18 | 411.6 |
| 1000 | 4,026,240 | 1,957.7 | 1,934.0 / 2,005.2 | 510.8 | 1.96 | 19,103 | 1,000 | review_required | 52 | image_region_text_possible x56, invisible_text x44 | 521.4 |

Peak RSS is the highest resident set size of the benchmark process sampled every 10 ms during the timed runs (it includes Node, pdfjs-dist and the generated input). The OS-reported peak RSS (`maxRSS`) of a fresh child process that builds and extracts the 1000-page document was 422.6 MiB.

## Deterministic output (SHA-256)

| Pages | Input PDF SHA-256 | Output JSON SHA-256 | Identical across runs |
| ---: | --- | --- | --- |
| 50 | `3ff87d218708c0e3b98a0e64e2892b8ff1c8f7e0fa6bb80e9125f6eb8ffad1ff` | `02f1d342a4aac64bd3b78484d9e178c76b8d94620a99a7894a3b0ebbdfa25821` | yes, 3/3 |
| 250 | `3c80394971c9d68848f3675a9d69d5fa690880a8605d7509a024bf3697858eed` | `c0793352f08de78c90a8346ef787471eab0f84bff8ebc89ee48ee9ea4730cfbc` | yes, 3/3 |
| 1000 | `4b5e4fca4cdc1315aea2fe8f81d66277b713581b23b7381a6cd76248c2ec8ec5` | `4c6f7527fb5b72d8248ba78886d3d545fbfae31d30d38b5c662114dbdca40446` | yes, 3/3 |

## Multi-document corpus through the CLI

- Documents: 40 (474 pages total, 1 to 25 pages each, seeded mix of clean, invisible-text and scanned pages)
- Total wall time including one Node start per document: 37,609.8 ms (12.6 pages/s end to end)
- Per-document latency: median 933.1 ms, p95 1,081.4 ms, max 1,095.0 ms
- Review tiers: clean 10, review_recommended 30
- Flag codes seen: invisible_text (27 docs), image_region_text_possible (15 docs)
- CLI output byte-identical on a second run: 40/40
- CLI JSON identical to the in-process library result: 40/40

## Result

All determinism checks passed: repeated runs, and the isolated CLI against the library, produced identical JSON.

## Bug found by this benchmark and fixed

The first full run of the 40-document CLI corpus found a real bug in child-process isolation. One 24-page document (about 100 KB of input, about 155 KB of JSON output) came back from the isolated CLI as `parser_crashed` (`review_required`, exit 1) on every run, while the same bytes extracted in-process succeeded with `review_recommended` and `invisible_text` flags. The isolated worker called `process.send(result)` and then `process.exit(0)` immediately. `process.send` writes large IPC messages asynchronously, so results above roughly 100 KB were dropped before they reached the parent, and the parent reported the clean exit as a crash. Any valid PDF with a large layout result was affected, which matters for accounting and RAG ingestion of long statements.

The fix makes the worker wait for the IPC write callback before exiting (`src/sandboxWorker.ts`). `test/isolatedLargeResult.test.ts` builds a 30-page PDF whose layout JSON is over 150 KB and checks that isolated extraction equals in-process extraction. With the old worker the test fails with `parser_crashed`; with the fix it passes.

| CLI corpus check | Before fix | After fix |
| --- | --- | --- |
| Documents where CLI JSON equals the in-process library result | 39/40 (1 `parser_crashed`) | 40/40 |
| Documents where CLI output is byte-identical on a second run | 40/40 | 40/40 |

The earlier hostile-input and offline OCR stress results (flate bomb, scanned invoice) are in [benchmark-report.md](benchmark-report.md), reproduced with `npm run benchmark`.
