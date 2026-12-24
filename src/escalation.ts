/**
 * Tier 3 selective escalation: deterministic crop IDs, safe disk export and immutable callback invocation.
 *
 * The library never makes network or LLM calls. Caller-supplied callbacks return an extra reading
 * labeled `agent_read` that never mutates `text`, `lines`, or `review.tier`.
 *
 * @packageDocumentation
 */

import { createHash } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FLAG_CATALOG } from "./reviewCatalog.js";
import type { BBox, PdfReviewFlagCode } from "./reviewTypes.js";
import type { EscalationItem, PdfPageRasterizer, VisionCallback } from "./types.js";
import type { OcrEscalationSeed } from "./ocrMerge.js";

const HEX_16_RE = /^[0-9a-f]{16}$/;

/** Compute deterministic 16-hex-char escalation ID from sourceHash, page, bbox and code. */
export function computeEscalationId(
  sourceHash: string,
  page: number,
  bbox: BBox,
  code: PdfReviewFlagCode,
): string {
  const payload = `${sourceHash}|${String(page)}|${bbox.join(",")}|${code}`;
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/** Convert escalation seeds into deduplicated `EscalationItem[]`. */
export function buildEscalationItems(
  sourceHash: string,
  seeds: readonly OcrEscalationSeed[],
  dpi: number,
): EscalationItem[] {
  const seen = new Set<string>();
  const items: EscalationItem[] = [];
  for (const seed of seeds) {
    const id = computeEscalationId(sourceHash, seed.page, seed.bbox, seed.code);
    if (seen.has(id)) continue;
    seen.add(id);
    const meta = FLAG_CATALOG[seed.code];
    const item: EscalationItem = {
      id,
      page: seed.page,
      bbox: seed.bbox,
      code: seed.code,
      tier: seed.tier,
      text: seed.text,
      suggestedAction: meta.suggestedAction,
      crop: { dpi },
    };
    if (seed.ocrConfidence !== undefined) {
      item.ocrConfidence = seed.ocrConfidence;
    }
    items.push(item);
  }
  return items;
}

async function rasterizeCropItem(
  item: EscalationItem,
  cfg: { readonly pdfBytes: Uint8Array; readonly rasterizer: PdfPageRasterizer; readonly dpi: number; readonly maxRenderPixels: number; readonly password?: string },
): Promise<void> {
  try {
    const renderArgs: Parameters<typeof cfg.rasterizer.renderPage>[0] = {
      pdfBytes: cfg.pdfBytes, page: item.page, dpi: cfg.dpi, maxRenderPixels: cfg.maxRenderPixels, crop: item.bbox,
      ...(cfg.password !== undefined ? { password: cfg.password } : {}),
    };
    const rendered = await cfg.rasterizer.renderPage(renderArgs);
    item.crop = { png: rendered.png, dpi: rendered.dpi };
  } catch {
    // Keep item without PNG bytes if rasterization fails.
  }
}

/** Render PNG crops for escalation items when a rasterizer is available. */
export async function renderEscalationCrops(input: {
  readonly items: readonly EscalationItem[];
  readonly pdfBytes: Uint8Array;
  readonly isStandaloneImage: boolean;
  readonly rasterizer?: PdfPageRasterizer;
  readonly dpi: number;
  readonly maxRenderPixels: number;
  readonly password?: string;
}): Promise<void> {
  const { items, pdfBytes, isStandaloneImage, rasterizer, dpi, maxRenderPixels, password } = input;
  if (isStandaloneImage) {
    for (const item of items) item.crop = { png: pdfBytes, dpi };
    return;
  }
  if (rasterizer === undefined) return;
  for (const item of items) {
    await rasterizeCropItem(item, { pdfBytes, rasterizer, dpi, maxRenderPixels, ...(password !== undefined ? { password } : {}) });
  }
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Escalation callback timed out."));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Invoke a caller-supplied Tier 3 callback sequentially on each escalation item.
 *
 * Results are attached under `item.resolution` labeled `agent_read` and never mutate
 * extracted text, lines or review tier.
 */
export async function runEscalationCallback(
  items: readonly EscalationItem[],
  callback: VisionCallback,
  timeoutMs: number,
): Promise<void> {
  for (const item of items) {
    const png = item.crop?.png ?? new Uint8Array(0);
    // Pass a shallow defensive clone so the callback cannot mutate core item fields.
    const snapshot: EscalationItem = {
      ...item,
      bbox: [item.bbox[0], item.bbox[1], item.bbox[2], item.bbox[3]],
    };
    try {
      const res = await runWithTimeout(callback(snapshot, png), timeoutMs);
      const resolution: NonNullable<EscalationItem["resolution"]> = {
        kind: "agent_read",
        text: res.text,
        reader: res.reader,
      };
      if (res.confidence !== undefined && Number.isFinite(res.confidence)) {
        resolution.confidence = res.confidence;
      }
      item.resolution = resolution;
    } catch {
      // Callback failure leaves item unresolved without corrupting extraction.
    }
  }
}

function isEnoent(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

async function assertNotSymlink(targetPath: string): Promise<void> {
  const st = await lstat(targetPath).catch((err: unknown) => {
    if (isEnoent(err)) return null;
    throw err;
  });
  if (st?.isSymbolicLink() === true) {
    throw new Error(`Refusing to write escalation artifact through symlink: ${targetPath}`);
  }
}

/**
 * Export escalation crops and `manifest.json` into `outputDir`.
 *
 * Writes only `manifest.json` and `<16-hex-id>.png` files; refuses to follow symlinks.
 */
async function writeCropFile(outputDir: string, item: EscalationItem): Promise<string | undefined> {
  if (item.crop?.png === undefined || item.crop.png.byteLength === 0) return undefined;
  const filename = `${item.id}.png`;
  const fullPath = join(outputDir, filename);
  await assertNotSymlink(fullPath);
  await writeFile(fullPath, item.crop.png);
  item.crop = { path: filename, dpi: item.crop.dpi };
  return filename;
}

async function exportSingleEscalation(outputDir: string, item: EscalationItem): Promise<Record<string, unknown>> {
  if (!HEX_16_RE.test(item.id)) throw new Error(`Invalid escalation ID: ${item.id}`);
  const cropPath = await writeCropFile(outputDir, item);
  const entry: Record<string, unknown> = {
    id: item.id, page: item.page, bbox: item.bbox, code: item.code,
    tier: item.tier, text: item.text, suggestedAction: item.suggestedAction,
  };
  if (item.ocrConfidence !== undefined) entry["ocrConfidence"] = item.ocrConfidence;
  const DEFAULT_CROP_DPI = 300;
  if (cropPath !== undefined) entry["crop"] = { path: cropPath, dpi: item.crop?.dpi ?? DEFAULT_CROP_DPI };
  if (item.resolution !== undefined) entry["resolution"] = item.resolution;
  return entry;
}

/** Export Tier 3 escalation artifacts and manifest.json into a target directory. */
export async function exportEscalationsToDir(
  outputDir: string,
  items: readonly EscalationItem[],
): Promise<string> {
  await assertNotSymlink(outputDir);
  await mkdir(outputDir, { recursive: true });
  await assertNotSymlink(outputDir);

  const manifestItems: Array<Record<string, unknown>> = [];
  for (const item of items) {
    manifestItems.push(await exportSingleEscalation(outputDir, item));
  }

  const manifestPath = join(outputDir, "manifest.json");
  await assertNotSymlink(manifestPath);
  await writeFile(
    manifestPath,
    JSON.stringify({ version: 1, count: manifestItems.length, items: manifestItems }, null, 2) + "\n",
    "utf8",
  );
  return manifestPath;
}
