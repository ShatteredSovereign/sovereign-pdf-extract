# Conformance Suite

Versioned, cross-language JSON conformance vectors for `sovereign-pdf-extract`.

Each case commits a tiny, deterministic, synthetic `.pdf` (or malformed binary) input alongside its canonical `expected.json` output so any implementation in TypeScript, Python, Rust, or Go can validate Tier 1 native extraction, page filtering, review scoring, and hostile-input handling without JS tooling.

## Layout

- `manifest.json`: suite metadata (`conformanceVersion: "1.0"`) and ordered list of cases (`happy`, `edge`, `hostile`) with optional `options`.
- `cases/<id>/input.pdf`: deterministic synthetic PDF (or malformed) binary fixture.
- `cases/<id>/expected.json`: canonical expected `PdfExtraction` JSON output.

## Canonical JSON Rules

- UTF-8 encoded, 2-space indentation, trailing newline.
- No wall-clock timestamps, random IDs, or machine-specific paths.
- Bounding boxes use display-space PDF points (top-left origin) with deterministic rounding.
