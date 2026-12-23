# sovereign-pdf-extract-ocr-tesseract

Optional strictly offline Tier 2 OCR adapter and PDF page rasterizer for [`sovereign-pdf-extract`](../../README.md).

- Runs `tesseract.js` 7.0.0 in WebAssembly (`OEM.LSTM_ONLY`, `cacheMethod: "none"`).
- Bundles English `tessdata/eng.traineddata.gz` verified against SHA-256 `45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91`.
- Never falls back to downloading language data from a CDN.
- Rasterizes flagged PDF pages or crops using `@napi-rs/canvas` with `maxRenderPixels` downscaling protection.

## License

MIT
