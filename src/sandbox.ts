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

const SERIALIZABLE_KEYS = [
  "review", "reviewLimits", "layout", "ocrDpi", "ocrLanguages",
  "pages", "password", "limits", "ocrModuleSpecifier",
] as const;

function buildSerializableOptions(options: PdfExtractOptions): SandboxRequest["options"] {
  const out: Record<string, unknown> = {};
  for (const key of SERIALIZABLE_KEYS) {
    if (options[key] !== undefined) out[key] = options[key];
  }
  return out;
}

interface SandboxSession {
  settled: boolean;
  failureReason: "budget_exceeded" | "parser_crashed" | null;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly rssTimer: ReturnType<typeof setInterval>;
  readonly finish: (extraction: PdfExtraction) => void;
}

function pollChildRss(pid: number | undefined, maxRssBytes: number, onExceed: () => void): void {
  if (pid === undefined) return;
  const rss = readChildRssBytes(pid);
  if (rss !== null && rss > maxRssBytes) onExceed();
}

function startSandboxSession(
  child: ReturnType<typeof fork>,
  inputBytes: number,
  options: PdfExtractOptions,
  resolve: (extraction: PdfExtraction) => void,
): SandboxSession {
  const timeoutMs = options.limits?.timeoutMs ?? DEFAULT_PDF_LIMITS.timeoutMs;
  const memoryMb = options.limits?.memoryMb ?? DEFAULT_PDF_LIMITS.memoryMb;
  const maxRssBytes = Math.max(32, memoryMb) * 1024 * 1024;

  const session: SandboxSession = {
    settled: false,
    failureReason: null,
    timer: undefined as unknown as ReturnType<typeof setTimeout>,
    rssTimer: undefined as unknown as ReturnType<typeof setInterval>,
    finish: (extraction: PdfExtraction): void => {
      if (session.settled) return;
      session.settled = true;
      clearTimeout(session.timer);
      clearInterval(session.rssTimer);
      resolve(extraction);
    },
  };

  const killForBudget = (): void => {
    if (session.settled) return;
    session.failureReason = "budget_exceeded";
    child.kill("SIGKILL");
    session.finish(buildSandboxFailure(inputBytes, "budget_exceeded", options));
  };

  (session as { timer: ReturnType<typeof setTimeout> }).timer = setTimeout(killForBudget, timeoutMs);
  (session as { rssTimer: ReturnType<typeof setInterval> }).rssTimer = setInterval(() => {
    pollChildRss(child.pid, maxRssBytes, killForBudget);
  }, RSS_POLL_MS);

  return session;
}

function isOomExit(code: number | null, signal: NodeJS.Signals | null): boolean {
  return signal === "SIGABRT" || signal === "SIGKILL" || code === 134 || code === 137;
}

function isSandboxResponse(msg: unknown): msg is SandboxResponse {
  return typeof msg === "object" && msg !== null && "ok" in msg;
}

function handleSandboxMessage(msg: unknown, session: SandboxSession, fail: (code: "budget_exceeded" | "parser_crashed") => void): void {
  if (!isSandboxResponse(msg)) return;
  if (msg.ok) session.finish(msg.result);
  else fail("parser_crashed");
}

function handleSandboxExit(
  code: number | null,
  signal: NodeJS.Signals | null,
  session: SandboxSession,
  fail: (code: "budget_exceeded" | "parser_crashed") => void,
): void {
  if (session.settled) return;
  fail(session.failureReason ?? (isOomExit(code, signal) ? "budget_exceeded" : "parser_crashed"));
}

function wireSandboxEvents(
  child: ReturnType<typeof fork>,
  session: SandboxSession,
  inputBytes: number,
  options: PdfExtractOptions,
): void {
  const fail = (code: "budget_exceeded" | "parser_crashed"): void => {
    session.finish(buildSandboxFailure(inputBytes, code, options));
  };
  child.on("message", (msg: unknown) => { handleSandboxMessage(msg, session, fail); });
  child.on("error", () => { fail(session.failureReason ?? "parser_crashed"); });
  child.on("exit", (code, signal) => { handleSandboxExit(code, signal, session, fail); });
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
  const memoryMb = options.limits?.memoryMb ?? DEFAULT_PDF_LIMITS.memoryMb;
  const workerPath = resolveWorkerPath();

  return new Promise<PdfExtraction>((resolve) => {
    const child = fork(workerPath, [], {
      execArgv: [`--max-old-space-size=${String(Math.max(32, memoryMb))}`],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    const session = startSandboxSession(child, bytes.byteLength, options, resolve);
    wireSandboxEvents(child, session, bytes.byteLength, options);
    const request: SandboxRequest = {
      bytesBase64: Buffer.from(bytes).toString("base64"),
      options: buildSerializableOptions(options),
    };
    child.send(request);
  });
}
