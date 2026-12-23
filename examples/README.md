# Examples

These examples import the built package from `../dist/index.js`, so they run from a checkout without installing anything else. They are not part of the npm package.

```sh
npm ci
npm run build
node examples/extract-pdf.mjs
```

- [`extract-pdf.mjs`](extract-pdf.mjs) extracts text, layout and review flags from the committed conformance PDFs, or from PDF files you pass on the command line, using native Tier 1 extraction only (no OCR, no network).
