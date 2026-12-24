/**
 * Command-line argument parser for `sovereign-pdf-extract extract`.
 *
 * @packageDocumentation
 */

import { parsePageSpec } from "./geometry.js";
import type { ReviewTier } from "./reviewTypes.js";

/** Review threshold accepted by `--fail-on-review`. */
export type FailOnReviewThreshold = Exclude<ReviewTier, "clean">;

/** Parsed options for the `extract` subcommand. */
export interface ParsedExtractArgs {
  /** Show help text and exit 0. */
  readonly help: boolean;
  /** Input file path. */
  readonly filePath?: string;
  /** Emit single-line JSON instead of plain text. */
  readonly json: boolean;
  /** Include `pages` array in JSON output. */
  readonly layout: boolean;
  /** Compute review flags and score. */
  readonly review: boolean;
  /** Exit with code 3 when review tier meets or exceeds this threshold. */
  readonly failOnReview?: FailOnReviewThreshold;
  /** OCR adapter selector (`"tesseract"` or module specifier). */
  readonly ocr?: string;
  /** OCR render DPI (default 300). */
  readonly ocrDpi: number;
  /** Directory to export Tier 3 escalation crops and `manifest.json`. */
  readonly exportEscalations?: string;
  /** Explicit 1-based page list. */
  readonly pages?: number[];
  /** Read PDF password from stdin (first line). */
  readonly passwordStdin: boolean;
  /** Maximum pages to extract. */
  readonly maxPages?: number;
  /** Overall timeout in ms. */
  readonly timeoutMs?: number;
  /** Isolated child memory cap in MiB. */
  readonly memoryMb?: number;
  /** Run in isolated child process (default true in CLI). */
  readonly isolate: boolean;
}

/** Result of parsing CLI arguments. */
export type ParseArgsResult =
  | { readonly ok: true; readonly args: ParsedExtractArgs }
  | { readonly ok: false; readonly error: string };

function parsePositiveInt(raw: string | undefined, flag: string): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`${flag} requires a positive integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${flag} requires a positive integer.`);
  }
  return value;
}

function parseFailOnReview(value: string | undefined): FailOnReviewThreshold {
  if (value === undefined || value === "review_required") return "review_required";
  if (value === "review_recommended") return "review_recommended";
  throw new Error(`Invalid --fail-on-review threshold: "${value}".`);
}

interface MutableArgs {
  help: boolean;
  filePath?: string;
  json: boolean;
  layout: boolean;
  review: boolean;
  failOnReview?: FailOnReviewThreshold;
  ocr?: string;
  ocrDpi: number;
  exportEscalations?: string;
  pages?: number[];
  passwordStdin: boolean;
  maxPages?: number;
  timeoutMs?: number;
  memoryMb?: number;
  isolate: boolean;
}

const VALUE_HANDLERS: Readonly<Record<string, (next: string | undefined, state: MutableArgs) => void>> = {
  "--ocr": (next, state) => {
    if (next === undefined || next.startsWith("-")) throw new Error("--ocr requires a value.");
    state.ocr = next;
  },
  "--ocr-dpi": (next, state) => {
    state.ocrDpi = parsePositiveInt(next, "--ocr-dpi");
  },
  "--export-escalations": (next, state) => {
    if (next === undefined || next.startsWith("-")) throw new Error("--export-escalations requires a directory.");
    state.exportEscalations = next;
  },
  "--pages": (next, state) => {
    if (next === undefined) throw new Error("--pages requires a page list such as 1-5,9.");
    state.pages = parsePageSpec(next);
  },
  "--max-pages": (next, state) => {
    state.maxPages = parsePositiveInt(next, "--max-pages");
  },
  "--timeout-ms": (next, state) => {
    state.timeoutMs = parsePositiveInt(next, "--timeout-ms");
  },
  "--memory-mb": (next, state) => {
    state.memoryMb = parsePositiveInt(next, "--memory-mb");
  },
};

function consumeValueFlag(
  flag: string,
  next: string | undefined,
  state: MutableArgs,
): boolean {
  const handler = VALUE_HANDLERS[flag];
  if (handler === undefined) return false;
  handler(next, state);
  return true;
}

const BOOL_FLAG_HANDLERS: Readonly<Record<string, (state: MutableArgs) => void>> = {
  "--help": (s) => { s.help = true; },
  "-h": (s) => { s.help = true; },
  "--json": (s) => { s.json = true; },
  "--layout": (s) => { s.layout = true; },
  "--review": (s) => { s.review = true; },
  "--password-stdin": (s) => { s.passwordStdin = true; },
  "--no-isolate": (s) => { s.isolate = false; },
  "--fail-on-review": (s) => { s.failOnReview = "review_required"; s.review = true; },
};

function consumeBoolFlag(arg: string, state: MutableArgs): boolean {
  const fn = BOOL_FLAG_HANDLERS[arg];
  if (fn !== undefined) {
    fn(state);
    return true;
  }
  if (arg.startsWith("--fail-on-review=")) {
    state.failOnReview = parseFailOnReview(arg.slice("--fail-on-review=".length));
    state.review = true;
    return true;
  }
  return false;
}

function applyExtractArg(
  argv: readonly string[],
  index: number,
  state: MutableArgs,
): { nextIndex: number; error?: string } {
  const arg = argv[index];
  if (arg === undefined || consumeBoolFlag(arg, state)) return { nextIndex: index };
  if (consumeValueFlag(arg, argv[index + 1], state)) return { nextIndex: index + 1 };
  if (arg.startsWith("-")) return { nextIndex: index, error: `Unknown option: ${arg}` };
  if (state.filePath !== undefined) return { nextIndex: index, error: `Unexpected extra positional argument: ${arg}` };
  state.filePath = arg;
  return { nextIndex: index };
}

function parseExtractArgsInner(argv: readonly string[]): ParseArgsResult {
  const state: MutableArgs = {
    help: false,
    json: false,
    layout: false,
    review: false,
    ocrDpi: 300,
    passwordStdin: false,
    isolate: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const step = applyExtractArg(argv, i, state);
    if (step.error !== undefined) return { ok: false, error: step.error };
    i = step.nextIndex;
  }
  if (!state.help && state.filePath === undefined) {
    return { ok: false, error: "Missing required <file> argument." };
  }
  return { ok: true, args: state };
}

/** Parse arguments after `extract`. */
export function parseExtractArgs(argv: readonly string[]): ParseArgsResult {
  try {
    return parseExtractArgsInner(argv);
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
