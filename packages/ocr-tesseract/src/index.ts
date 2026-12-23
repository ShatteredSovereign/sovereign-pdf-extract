/**
 * Strictly offline Tesseract.js Tier 2 OCR adapter and `@napi-rs/canvas` PDF page rasterizer.
 *
 * Bundles English `eng.traineddata.gz` verified by SHA-256 and never downloads language data.
 *
 * @packageDocumentation
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import type { Canvas } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { createWorker, OEM } from "tesseract.js";
import type { Worker } from "tesseract.js";

/** Expected SHA-256 digest of the bundled English `eng.traineddata.gz` model. */
export const BUNDLED_ENG_SHA256 =
  "45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91";

/** Bounding box in display space (PDF points, top-left origin). */
export type BBox = readonly [number, number, number, number];

/** Rasterized PNG output matching `sovereign-pdf-extract`'s `RasterizedRegion`. */
export interface RasterizedRegion {
  /** PNG image bytes. */
  png: Uint8Array;
  /** Effective DPI used. */
  dpi: number;
  /** True when DPI was lowered to fit `maxRenderPixels`. */
  downscaled: boolean;
  /** Pixel width. */
  widthPx: number;
  /** Pixel height. */
  heightPx: number;
}

/** PDF page rasterizer compatible with `sovereign-pdf-extract`. */
export interface PdfPageRasterizer {
  /** Render a full page or display-space crop to PNG. */
  renderPage(input: {
    pdfBytes: Uint8Array;
    page: number;
    dpi: number;
    maxRenderPixels: number;
    crop?: BBox;
    password?: string;
  }): Promise<RasterizedRegion>;
}

/** Word recognition output in pixel coordinates. */
export interface OcrWordResult {
  /** Word text. */
  text: string;
  /** Pixel bounding box. */
  bboxPx: readonly [number, number, number, number];
  /** Confidence normalized to 0-1. */
  confidence: number;
}

/** Line recognition output in pixel coordinates. */
export interface OcrLineResult {
  /** Line text. */
  text: string;
  /** Pixel bounding box. */
  bboxPx: readonly [number, number, number, number];
  /** Confidence normalized to 0-1. */
  confidence: number;
  /** Word-level boxes when available. */
  words?: OcrWordResult[];
}

/** Offline Tesseract.js adapter compatible with `sovereign-pdf-extract`'s `OcrAdapter`. */
export interface TesseractOcrAdapter {
  /** Adapter identifier. */
  readonly id: "tesseract.js";
  /** Adapter version. */
  readonly version: string;
  /** Strictly offline guarantee. */
  readonly offline: true;
  /** Verified SHA-256 of the local `eng.traineddata.gz`. */
  readonly modelSha256: string;
  /** Local PDF page rasterizer backed by `@napi-rs/canvas`. */
  readonly rasterizer: PdfPageRasterizer;
  /** Recognize text and line/word bounding boxes from a PNG image. */
  recognize(input: {
    image: Uint8Array;
    dpi: number;
    region: { page: number; bbox: BBox };
    languages: readonly string[];
    signal?: AbortSignal;
  }): Promise<{ lines: OcrLineResult[] }>;
  /** Terminate the underlying Tesseract worker cleanly. */
  dispose(): Promise<void>;
}

/** Options for {@link createTesseractAdapter}. */
export interface TesseractAdapterOptions {
  /** Override local directory containing `<lang>.traineddata.gz` files. */
  readonly langPath?: string;
  /** Expected SHA-256 for `eng.traineddata.gz` (defaults to {@link BUNDLED_ENG_SHA256}). */
  readonly expectedEngSha256?: string;
}

function resolveDefaultTessdataDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidate = join(here, "..", "tessdata");
  if (existsSync(candidate)) return candidate;
  return join(here, "..", "..", "tessdata");
}

/** Verify that `eng.traineddata.gz` exists locally and matches the expected SHA-256. */
export function verifyLocalTraineddata(
  langPath: string,
  expectedSha256: string = BUNDLED_ENG_SHA256,
): string {
  const filePath = join(langPath, "eng.traineddata.gz");
  if (!existsSync(filePath)) {
    throw new Error(`Local traineddata not found at ${filePath}; refusing network download.`);
  }
  const actual = createHash("sha256").update(readFileSync(filePath)).digest("hex");
  if (actual !== expectedSha256) {
    throw new Error(
      `SHA-256 mismatch for ${filePath}: expected ${expectedSha256}, got ${actual}.`,
    );
  }
  return actual;
}

function dirToFileUrl(dirPath: string): string {
  const url = pathToFileURL(dirPath).href;
  return url.endsWith("/") ? url : url + "/";
}

function resolvePdfJsAssets(): {
  cMapUrl: string;
  standardFontDataUrl: string;
  wasmUrl: string;
  iccUrl: string;
} {
  const req = createRequire(import.meta.url);
  const root = dirname(req.resolve("pdfjs-dist/package.json"));
  return {
    cMapUrl: dirToFileUrl(join(root, "cmaps")),
    standardFontDataUrl: dirToFileUrl(join(root, "standard_fonts")),
    wasmUrl: dirToFileUrl(join(root, "wasm")),
    iccUrl: dirToFileUrl(join(root, "iccs")),
  };
}

function computeEffectiveDpi(widthPts: number, heightPts: number, targetDpi: number, maxPixels: number): {
  dpi: number;
  downscaled: boolean;
} {
  const rawW = (widthPts * targetDpi) / 72;
  const rawH = (heightPts * targetDpi) / 72;
  if (rawW * rawH <= maxPixels) return { dpi: targetDpi, downscaled: false };
  const factor = Math.sqrt(maxPixels / (rawW * rawH));
  return { dpi: Math.max(36, Math.floor(targetDpi * factor)), downscaled: true };
}

function cropCanvasToPng(
  sourceCanvas: Canvas,
  fullW: number,
  fullH: number,
  crop: BBox,
  scale: number,
): { png: Uint8Array; widthPx: number; heightPx: number } {
  const sx = Math.max(0, Math.floor(crop[0] * scale));
  const sy = Math.max(0, Math.floor(crop[1] * scale));
  const ex = Math.min(fullW, Math.ceil(crop[2] * scale));
  const ey = Math.min(fullH, Math.ceil(crop[3] * scale));
  const cw = Math.max(1, ex - sx);
  const ch = Math.max(1, ey - sy);
  const cropCanvas = createCanvas(cw, ch);
  const cropCtx = cropCanvas.getContext("2d");
  cropCtx.fillStyle = "#ffffff";
  cropCtx.fillRect(0, 0, cw, ch);
  cropCtx.drawImage(sourceCanvas, sx, sy, cw, ch, 0, 0, cw, ch);
  return { png: new Uint8Array(cropCanvas.toBuffer("image/png")), widthPx: cw, heightPx: ch };
}

async function renderLoadedPage(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof getDocument>["promise"]>["getPage"]>>,
  dpi: number,
  maxRenderPixels: number,
  crop: BBox | undefined,
): Promise<RasterizedRegion> {
  const baseVp = page.getViewport({ scale: 1 });
  const { dpi: effectiveDpi, downscaled } = computeEffectiveDpi(baseVp.width, baseVp.height, dpi, maxRenderPixels);
  const scale = effectiveDpi / 72;
  const vp = page.getViewport({ scale });
  const fullW = Math.max(1, Math.ceil(vp.width));
  const fullH = Math.max(1, Math.ceil(vp.height));
  const canvas = createCanvas(fullW, fullH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, fullW, fullH);
  const renderParams = { canvasContext: ctx, viewport: vp, canvas } as unknown as Parameters<typeof page.render>[0];
  await page.render(renderParams).promise;
  if (crop !== undefined) {
    const cropped = cropCanvasToPng(canvas, fullW, fullH, crop, scale);
    return { ...cropped, dpi: effectiveDpi, downscaled };
  }
  return { png: new Uint8Array(canvas.toBuffer("image/png")), dpi: effectiveDpi, downscaled, widthPx: fullW, heightPx: fullH };
}

/** Create a local PDF page rasterizer backed by `@napi-rs/canvas`. */
export function createCanvasRasterizer(): PdfPageRasterizer {
  const assets = resolvePdfJsAssets();
  return {
    async renderPage(input): Promise<RasterizedRegion> {
      const params: Record<string, unknown> = {
        data: new Uint8Array(input.pdfBytes),
        verbosity: 0,
        isEvalSupported: false,
        enableScripting: false,
        enableXfa: false,
        useSystemFonts: false,
        disableFontFace: true,
        maxImageSize: input.maxRenderPixels,
        cMapUrl: assets.cMapUrl,
        cMapPacked: true,
        standardFontDataUrl: assets.standardFontDataUrl,
        wasmUrl: assets.wasmUrl,
        iccUrl: assets.iccUrl,
      };
      if (input.password !== undefined) params["password"] = input.password;
      const task = getDocument(params);
      const doc = await task.promise;
      try {
        const page = await doc.getPage(input.page);
        try {
          return await renderLoadedPage(page, input.dpi, input.maxRenderPixels, input.crop);
        } finally {
          page.cleanup();
        }
      } finally {
        await doc.loadingTask.destroy().catch(() => undefined);
      }
    },
  };
}

function mapTesseractBlocks(
  blocks: Awaited<ReturnType<Worker["recognize"]>>["data"]["blocks"],
): OcrLineResult[] {
  const rawLines = (blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines));
  const lines: OcrLineResult[] = [];
  for (const l of rawLines) {
    const text = l.text.trim();
    if (text.length === 0) continue;
    const words: OcrWordResult[] = l.words
      .filter((w) => w.text.trim().length > 0)
      .map((w) => ({
        text: w.text.trim(),
        bboxPx: [w.bbox.x0, w.bbox.y0, w.bbox.x1, w.bbox.y1] as const,
        confidence: Math.max(0, Math.min(1, w.confidence / 100)),
      }));
    const entry: OcrLineResult = {
      text,
      bboxPx: [l.bbox.x0, l.bbox.y0, l.bbox.x1, l.bbox.y1] as const,
      confidence: Math.max(0, Math.min(1, l.confidence / 100)),
    };
    if (words.length > 0) entry.words = words;
    lines.push(entry);
  }
  return lines;
}

/**
 * Create a strictly offline Tesseract.js v7 Tier 2 OCR adapter with bundled English data.
 *
 * Verifies the local traineddata SHA-256 up front and never falls back to a CDN.
 */
export function createTesseractAdapter(
  options: TesseractAdapterOptions = {},
): TesseractOcrAdapter {
  const langPath = options.langPath ?? resolveDefaultTessdataDir();
  const modelSha256 = verifyLocalTraineddata(langPath, options.expectedEngSha256);
  const rasterizer = createCanvasRasterizer();
  let workerPromise: Promise<Worker> | null = null;

  const getWorker = async (langs: readonly string[]): Promise<Worker> => {
    for (const lang of langs) {
      const target = join(langPath, `${lang}.traineddata.gz`);
      if (!existsSync(target)) {
        throw new Error(`Missing local traineddata for language "${lang}" at ${target}.`);
      }
    }
    if (workerPromise === null) {
      workerPromise = createWorker(langs.length > 0 ? langs.join("+") : "eng", OEM.LSTM_ONLY, {
        langPath,
        gzip: true,
        cacheMethod: "none",
      });
    }
    return workerPromise;
  };

  return {
    id: "tesseract.js",
    version: "7.0.0",
    offline: true,
    modelSha256,
    rasterizer,
    async recognize(input): Promise<{ lines: OcrLineResult[] }> {
      const worker = await getWorker(input.languages.length > 0 ? input.languages : ["eng"]);
      const result = await worker.recognize(Buffer.from(input.image), {}, { text: true, blocks: true });
      return { lines: mapTesseractBlocks(result.data.blocks) };
    },
    async dispose(): Promise<void> {
      if (workerPromise !== null) {
        const w = await workerPromise;
        workerPromise = null;
        await w.terminate();
      }
    },
  };
}
