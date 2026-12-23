/**
 * Parent-side child-process isolation with wall-clock timeout and RSS memory watchdog.
 *
 * @packageDocumentation
 */

import { fork } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PDF_LIMITS } from "./extractCore.js";
import { resolveReviewLimits, ReviewCollector } from "./reviewCatalog.js";
import type { PdfReviewFlagCode } from "./reviewTypes.js";
import type { SandboxRequest, SandboxResponse } from "./sandboxWorker.js";
import type { PdfExtraction, PdfExtractOptions } from "./types.js";

const PAGE_SIZE_BYTES = 4096;
const RSS_POLL_MS = 50;

function readChildRssBytes(pid: number): number | null {
  if (process.platform !== "linux") return null;
  try {
    const statm = readFileSync(`/proc/${String(pid)}/statm`, "utf8").trim().split(/\s+/);
    const residentPages = Number(statm[1] ?? "0");
    if (!Number.isFinite(residentPages) || residentPages <= 0) return null;
    return residentPages * PAGE_SIZE_BYTES;
  } catch {
    return null;
  }
}

function resolveWorkerPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const siblingJs = join(here, "sandboxWorker.js");
  if (existsSync(siblingJs)) return siblingJs;
  const distJs = join(here, "..", "dist", "sandboxWorker.js");
  if (existsSync(distJs)) return distJs;
  return siblingJs;
}

/** Build a structured failure extraction when the child hits a resource limit or crashes. */
export function buildSandboxFailure(
  inputBytes: number,
  code: Extract<PdfReviewFlagCode, "budget_exceeded" | "parser_crashed">,
  options: PdfExtractOptions,
): PdfExtraction {
  const result: PdfExtraction = {
    text: "",
    truncated: code === "budget_exceeded",
    pageLimitReached: false,
    skippedPages: [],
    emptyReason: "invalid-pdf",
    pageCount: 0,
    pages: [],
  };
  if (options.review === true) {
    const collector = new ReviewCollector(resolveReviewLimits(options.reviewLimits));
    collector.add(code, "doc", { format: "package" });
    result.review = collector.build(
      {
        inputBytes,
        textChars: 0,
        partsRead: 0,
        mediaBytes: 0,
        pagesTotal: 0,
        pagesRead: 0,
        pagesOcrd: 0,
        imagesFound: 0,
      },
      true,
    );
  }
  return result;
}

function buildSerializableOptions(
  options: PdfExtractOptions,
): Omit<PdfExtractOptions, "ocr" | "escalate" | "isolate"> {
  const out: Omit<PdfExtractOptions, "ocr" | "escalate" | "isolate"> = {};
  if (options.review !== undefined) out.review = options.review;
  if (options.reviewLimits !== undefined) out.reviewLimits = options.reviewLimits;
  if (options.layout !== undefined) out.layout = options.layout;
  if (options.ocrDpi !== undefined) out.ocrDpi = options.ocrDpi;
  if (options.ocrLanguages !== undefined) out.ocrLanguages = options.ocrLanguages;
  if (options.pages !== undefined) out.pages = options.pages;
  if (options.password !== undefined) out.password = options.password;
  if (options.limits !== undefined) out.limits = options.limits;
  if (options.ocrModuleSpecifier !== undefined) out.ocrModuleSpecifier = options.ocrModuleSpecifier;
  return out;
}

/**
 * Run PDF extraction inside an isolated child process with wall-clock and RSS memory caps.
 *
 * If the child exceeds `timeoutMs` or `memoryMb`, it is terminated and a structured
 * `budget_exceeded` result is returned. If the child dies unexpectedly, `parser_crashed`
 * is returned.
 */
export async function extractPdfIsolated(
  bytes: Uint8Array,
  options: PdfExtractOptions = {},
): Promise<PdfExtraction> {
  const timeoutMs = options.limits?.timeoutMs ?? DEFAULT_PDF_LIMITS.timeoutMs;
  const memoryMb = options.limits?.memoryMb ?? DEFAULT_PDF_LIMITS.memoryMb;
  const maxRssBytes = Math.max(32, memoryMb) * 1024 * 1024;
  const workerPath = resolveWorkerPath();

  return new Promise<PdfExtraction>((resolve) => {
    let settled = false;
    let failureReason: "budget_exceeded" | "parser_crashed" | null = null;

    const child = fork(workerPath, [], {
      execArgv: [`--max-old-space-size=${String(Math.max(32, memoryMb))}`],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });

    const finish = (extraction: PdfExtraction): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(rssTimer);
      resolve(extraction);
    };

    const killForBudget = (): void => {
      if (settled) return;
      failureReason = "budget_exceeded";
      child.kill("SIGKILL");
      finish(buildSandboxFailure(bytes.byteLength, "budget_exceeded", options));
    };

    const timer = setTimeout(killForBudget, timeoutMs);
    const rssTimer = setInterval(() => {
      const rss = child.pid !== undefined ? readChildRssBytes(child.pid) : null;
      if (rss !== null && rss > maxRssBytes) killForBudget();
    }, RSS_POLL_MS);

    child.on("message", (msg: unknown) => {
      if (typeof msg !== "object" || msg === null || !("ok" in msg)) return;
      const res = msg as SandboxResponse;
      if (res.ok) {
        finish(res.result);
      } else {
        finish(buildSandboxFailure(bytes.byteLength, "parser_crashed", options));
      }
    });

    child.on("error", () => {
      finish(buildSandboxFailure(bytes.byteLength, failureReason ?? "parser_crashed", options));
    });

    child.on("exit", (code, signal) => {
      if (settled) return;
      const isOomSignal = signal === "SIGABRT" || signal === "SIGKILL" || code === 134 || code === 137;
      const reason = failureReason ?? (isOomSignal ? "budget_exceeded" : "parser_crashed");
      finish(buildSandboxFailure(bytes.byteLength, reason, options));
    });

    const request: SandboxRequest = {
      bytesBase64: Buffer.from(bytes).toString("base64"),
      options: buildSerializableOptions(options),
    };
    child.send(request);
  });
}
