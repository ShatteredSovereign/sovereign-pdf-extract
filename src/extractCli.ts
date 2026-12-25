/**
 * Implementation of `sovereign-pdf-extract extract <file>`.
 *
 * @packageDocumentation
 */

import { open } from "node:fs/promises";
import { parseExtractArgs } from "./cliArgs.js";
import type { FailOnReviewThreshold, ParsedExtractArgs } from "./cliArgs.js";
import { exportEscalationsToDir } from "./escalation.js";
import { extractPdf } from "./extract.js";
import { officeHintLine } from "./crossHint.js";
import type { PdfReviewReport } from "./reviewTypes.js";
import type { OcrAdapter, PdfExtraction, PdfExtractOptions, PdfLimits } from "./types.js";

/** Maximum input file size accepted by the CLI (256 MiB, matching OOXML). */
export const MAX_CLI_INPUT_BYTES = 256 * 1024 * 1024;

/** Output streams for the CLI. */
export interface ExtractIo {
  /** Write to standard output. */
  readonly out: (text: string) => void;
  /** Write to standard error. */
  readonly err: (text: string) => void;
  /** Optional stdin reader for `--password-stdin`. */
  readonly readStdin?: () => Promise<string>;
}

/** Escape control and bidi characters so untrusted filenames or values cannot inject terminal sequences. */
function isUnsafeTerminalCodePoint(cp: number): boolean {
  const isControl = (cp >= 0 && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f);
  const isBidi = (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069);
  return isControl || isBidi;
}

function escapeTerminalChar(ch: string): string {
  const cp = ch.codePointAt(0) ?? 0;
  return isUnsafeTerminalCodePoint(cp) ? `\\u${cp.toString(16).padStart(4, "0")}` : ch;
}

/** Escape control and bidi characters so untrusted filenames or values cannot inject terminal sequences. */
export function sanitizeTerminalText(input: string): string {
  return Array.from(input, escapeTerminalChar).join("");
}

/** Usage text for `extract --help`. */
export function extractUsage(run: string): string {
  return (
    `Usage: ${run} extract <file> [options]\n\n` +
    "Options:\n" +
    "  --json                              Emit single-line JSON (omits pages unless --layout is set)\n" +
    "  --layout                            Include page layout and line bounding boxes in JSON output\n" +
    "  --review                            Include deterministic review flags, fidelityScore and tier\n" +
    "  --fail-on-review[=LEVEL]            Exit 3 when tier reaches review_required (default) or review_recommended\n" +
    "  --ocr tesseract|<module>            Enable offline Tier 2 OCR for scanned pages and uncovered image regions\n" +
    "  --ocr-dpi <N>                       Render DPI for OCR and escalation crops (default: 300)\n" +
    "  --export-escalations <dir>          Export flagged PNG crops and manifest.json to <dir>\n" +
    "  --pages <spec>                      Extract only selected 1-based pages (e.g. 1-5,9)\n" +
    "  --password-stdin                    Read PDF password from standard input\n" +
    "  --max-pages <N>                     Maximum pages to extract (default: 5000)\n" +
    "  --timeout-ms <N>                    Overall wall-clock timeout in ms (default: 120000)\n" +
    "  --memory-mb <N>                     Child-process memory limit in MiB (default: 1536)\n" +
    "  --no-isolate                        Run parser in-process instead of an isolated child process\n" +
    "  -h, --help                          Show this help\n"
  );
}

/** Format the one-line sanitized stderr review summary. */
export function formatReviewSummaryLine(review: PdfReviewReport): string {
  const counts = new Map<string, number>();
  for (const flag of review.flags) {
    counts.set(flag.code, (counts.get(flag.code) ?? 0) + flag.count);
  }
  const flagParts = [...counts.entries()].map(([code, n]) => `${code} x${String(n)}`);
  const detail = flagParts.length > 0 ? ` (${flagParts.join(", ")})` : "";
  return sanitizeTerminalText(
    `review: score ${String(review.fidelityScore)}, ${review.tier}, ${String(review.flags.length)} flags${detail}`,
  );
}

function meetsFailThreshold(review: PdfReviewReport, threshold: FailOnReviewThreshold): boolean {
  return review.tier === "review_required" || (threshold !== "review_required" && review.tier === "review_recommended");
}

function resolveOcrSpecifier(ocrFlag: string): string {
  return ocrFlag === "tesseract" ? "sovereign-pdf-extract-ocr-tesseract" : ocrFlag;
}

async function tryLoadOcrAdapter(specifier: string): Promise<OcrAdapter | undefined> {
  try {
    const mod = (await import(specifier)) as Record<string, unknown>;
    const factory = mod["createTesseractAdapter"] ?? mod["createOcrAdapter"] ?? mod["default"];
    if (typeof factory === "function") {
      return await (factory as () => Promise<OcrAdapter> | OcrAdapter)();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function defaultReadStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function buildLimits(parsed: ParsedExtractArgs): PdfLimits {
  const limits: PdfLimits = {};
  if (parsed.maxPages !== undefined) limits.maxPages = parsed.maxPages;
  if (parsed.timeoutMs !== undefined) limits.timeoutMs = parsed.timeoutMs;
  if (parsed.memoryMb !== undefined) limits.memoryMb = parsed.memoryMb;
  return limits;
}

function attachOptionalExtractOptions(
  options: PdfExtractOptions,
  parsed: ParsedExtractArgs,
  password: string | undefined,
  adapter: OcrAdapter | undefined,
): PdfExtractOptions {
  if (parsed.pages !== undefined) options.pages = parsed.pages;
  if (password !== undefined) options.password = password;
  if (adapter !== undefined && options.isolate !== true) options.ocr = adapter;
  if (parsed.ocr !== undefined && options.isolate === true) options.ocrModuleSpecifier = resolveOcrSpecifier(parsed.ocr);
  return options;
}

function buildOptions(
  parsed: ParsedExtractArgs,
  password: string | undefined,
  adapter: OcrAdapter | undefined,
): PdfExtractOptions {
  const needCrops = parsed.exportEscalations !== undefined;
  const isolate = parsed.isolate && !needCrops;
  const options: PdfExtractOptions = {
    review: parsed.review || needCrops,
    layout: parsed.layout,
    ocrDpi: parsed.ocrDpi,
    isolate,
    limits: buildLimits(parsed),
  };
  return attachOptionalExtractOptions(options, parsed, password, adapter);
}

function stripCropPng(item: NonNullable<PdfExtraction["escalations"]>[number]): NonNullable<PdfExtraction["escalations"]>[number] {
  if (item.crop?.png === undefined) return item;
  const crop: { dpi: number; path?: string } = { dpi: item.crop.dpi };
  if (item.crop.path !== undefined) crop.path = item.crop.path;
  return { ...item, crop };
}

function formatJsonOutput(result: PdfExtraction, includeLayout: boolean): string {
  const copy: Record<string, unknown> = {
    text: result.text,
    truncated: result.truncated,
    pageLimitReached: result.pageLimitReached,
    skippedPages: result.skippedPages,
    pageCount: result.pageCount,
  };
  if (result.emptyReason !== undefined) copy["emptyReason"] = result.emptyReason;
  if (includeLayout) copy["pages"] = result.pages;
  if (result.review !== undefined) copy["review"] = result.review;
  if (result.ocr !== undefined) copy["ocr"] = result.ocr;
  if (result.escalations !== undefined) copy["escalations"] = result.escalations.map(stripCropPng);
  return JSON.stringify(copy) + "\n";
}

const FATAL_EMPTY_REASONS = new Set(["not-a-pdf", "invalid-pdf", "encrypted"]);

function hasFatalExtractionError(result: PdfExtraction): boolean {
  const crashed = result.review?.flags.some((f) => f.code === "budget_exceeded" || f.code === "parser_crashed") ?? false;
  return crashed || (result.emptyReason !== undefined && FATAL_EMPTY_REASONS.has(result.emptyReason));
}

function computeExitCode(result: PdfExtraction, parsed: ParsedExtractArgs): number {
  if (hasFatalExtractionError(result)) return 1;
  if (parsed.failOnReview !== undefined && result.review !== undefined && meetsFailThreshold(result.review, parsed.failOnReview)) return 3;
  return 0;
}

async function readRegularFileBytes(filePath: string, io: ExtractIo): Promise<Uint8Array | null> {
  const fh = await open(filePath, "r");
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`not a regular file: ${filePath}`);
    if (st.size > MAX_CLI_INPUT_BYTES) {
      io.err(`File exceeds 256 MiB limit: ${sanitizeTerminalText(filePath)}\n`);
      return null;
    }
    return new Uint8Array(await fh.readFile());
  } finally {
    await fh.close();
  }
}

async function readCliInput(filePath: string, io: ExtractIo): Promise<Uint8Array | null> {
  try {
    return await readRegularFileBytes(filePath, io);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    io.err(`Could not read input file: ${sanitizeTerminalText(msg)}\n`);
    return null;
  }
}

function emitCliOutput(result: PdfExtraction, parsed: ParsedExtractArgs, io: ExtractIo): void {
  if (parsed.json) {
    io.out(formatJsonOutput(result, parsed.layout));
    return;
  }
  if (result.text.length > 0) io.out(result.text + "\n");
  if (parsed.review && result.review !== undefined) {
    io.err(formatReviewSummaryLine(result.review) + "\n");
  }
}

async function maybeLoadAdapter(parsed: ParsedExtractArgs): Promise<OcrAdapter | undefined> {
  if (parsed.ocr === undefined) return undefined;
  if (parsed.isolate && parsed.exportEscalations === undefined) return undefined;
  return tryLoadOcrAdapter(resolveOcrSpecifier(parsed.ocr));
}

async function readOptionalPassword(parsed: ParsedExtractArgs, io: ExtractIo): Promise<string | undefined> {
  if (!parsed.passwordStdin) return undefined;
  return (await (io.readStdin ?? defaultReadStdin)()).replace(/[\r\n]+$/, "");
}

async function finalizeCliResult(
  result: PdfExtraction,
  filePath: string,
  parsed: ParsedExtractArgs,
  io: ExtractIo,
): Promise<number> {
  if (parsed.exportEscalations !== undefined && result.escalations !== undefined) {
    await exportEscalationsToDir(parsed.exportEscalations, result.escalations);
  }
  emitCliOutput(result, parsed, io);
  const hint = officeHintLine(sanitizeTerminalText(filePath), result.emptyReason);
  if (hint !== undefined) io.err(hint);
  return computeExitCode(result, parsed);
}

async function executeCliExtraction(
  bytes: Uint8Array,
  filePath: string,
  parsed: ParsedExtractArgs,
  io: ExtractIo,
): Promise<number> {
  const password = await readOptionalPassword(parsed, io);
  const adapter = await maybeLoadAdapter(parsed);
  try {
    const result = await extractPdf(bytes, buildOptions(parsed, password, adapter));
    return await finalizeCliResult(result, filePath, parsed, io);
  } finally {
    if (adapter?.dispose !== undefined) await adapter.dispose().catch(() => undefined);
  }
}

/** Run the `extract` CLI subcommand and return the process exit code. */
export async function runExtract(
  argv: readonly string[],
  io: ExtractIo,
  _version: string,
  run: string,
): Promise<number> {
  const parsedRes = parseExtractArgs(argv);
  if (!parsedRes.ok) {
    io.err(sanitizeTerminalText(parsedRes.error) + "\n" + extractUsage(run));
    return 2;
  }
  const parsed = parsedRes.args;
  if (parsed.help || parsed.filePath === undefined) {
    io.out(extractUsage(run));
    return 0;
  }
  const bytes = await readCliInput(parsed.filePath, io);
  if (bytes === null) return 1;
  return executeCliExtraction(bytes, parsed.filePath, parsed, io);
}
