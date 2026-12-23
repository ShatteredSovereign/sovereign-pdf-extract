# sovereign-pdf-extract v0.1.0 Benchmark & Stress-Test Report

Reproduce with: `npm run benchmark`

- Node: v24.24.0 (linux/x64)
- Parent process RSS at completion: 471.3 MiB

| Scenario | Input bytes | Time (ms) | Throughput | Review tier | Score | Notes |
| --- | ---: | ---: | --- | --- | ---: | --- |
| Native 20-page financial ledger (Tier 1) | 61853 | 182 | 110.1 pages/s | clean | 100 | 20 pages, 20 tables detected, 0 OCR calls |
| Scanned 1-page invoice (Tier 2 offline tesseract.js, 200 DPI) | 17633 | 1196 | 1.20 s/page | review_required | 31 | lines=3, sha256=45b4cb346724 |
| Hostile 180 MB flate bomb (isolated child, 128 MiB cap) | 184037 | 480 | killed cleanly | review_required | 60 | flags=budget_exceeded |
