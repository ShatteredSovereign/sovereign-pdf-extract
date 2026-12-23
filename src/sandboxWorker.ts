/**
 * Isolated child-process worker for hostile-PDF extraction.
 *
 * Spawned via `child_process.fork` by `sandbox.ts`. Receives base64-encoded PDF bytes and
 * serializable options over IPC, runs `extractPdfInProcess`, and returns the result.
 *
 * @packageDocumentation
 */

import { DEFAULT_PDF_LIMITS, extractPdfInProcess } from "./extractCore.js";
import type { OcrAdapter, PdfExtraction, PdfExtractOptions } from "./types.js";

/** Serializable request sent from parent to sandbox worker. */
export interface SandboxRequest {
  /** Base64-encoded input bytes. */
  readonly bytesBase64: string;
  /** Serializable subset of `PdfExtractOptions`. */
  readonly options: Omit<PdfExtractOptions, "ocr" | "escalate" | "isolate">;
}

/** Serializable response sent from sandbox worker to parent. */
export type SandboxResponse =
  | { readonly ok: true; readonly result: PdfExtraction }
  | { readonly ok: false; readonly message: string };

async function loadOptionalOcrAdapter(specifier: string): Promise<OcrAdapter | undefined> {
  const mod = (await import(specifier)) as Record<string, unknown>;
  const factory = mod["createTesseractAdapter"] ?? mod["createOcrAdapter"] ?? mod["default"];
  if (typeof factory === "function") {
    return await (factory as () => Promise<OcrAdapter> | OcrAdapter)();
  }
  return undefined;
}

function serializeExtraction(result: PdfExtraction): PdfExtraction {
  // Strip raw Uint8Array PNG buffers before JSON IPC if present; re-encode as base64 in caller if needed.
  if (result.escalations === undefined) return result;
  for (const item of result.escalations) {
    if (item.crop?.png !== undefined) {
      item.crop = { dpi: item.crop.dpi };
    }
  }
  return result;
}

/** Exit code used when the worker stops itself for exceeding its memory budget (same as 128 + SIGKILL). */
const BUDGET_EXIT_CODE = 137;
/** How often the worker checks its own resident memory, in ms. */
const SELF_RSS_POLL_MS = 50;

/**
 * Enforce the memory budget from inside the child on every OS.
 *
 * The parent polls `/proc/<pid>/statm` on Linux only, and V8's `--max-old-space-size`
 * does not bound ArrayBuffer memory outside the V8 heap, where decoded PDF streams
 * live. On Windows a 180 MiB flate bomb under a 128 MiB cap therefore finished and
 * returned `clean`. The worker can read its own `process.memoryUsage().rss`
 * everywhere, so it exits with {@link BUDGET_EXIT_CODE} when that exceeds the cap,
 * and the parent maps that exit to `budget_exceeded`.
 */
function startSelfMemoryWatchdog(memoryMb: number | undefined): void {
  const maxRssBytes = Math.max(32, memoryMb ?? DEFAULT_PDF_LIMITS.memoryMb) * 1024 * 1024;
  const timer = setInterval(() => {
    if (process.memoryUsage().rss > maxRssBytes) {
      process.exit(BUDGET_EXIT_CODE);
    }
  }, SELF_RSS_POLL_MS);
  timer.unref();
}

/**
 * Send the response to the parent and wait until it has been written to the IPC channel.
 *
 * `process.send` queues large messages asynchronously. Exiting right after the call
 * dropped results above roughly 100 KB, so valid PDFs came back as `parser_crashed`
 * from the isolated CLI even though in-process extraction succeeded.
 */
async function sendResponse(response: SandboxResponse): Promise<void> {
  const send = process.send?.bind(process);
  if (send === undefined || !process.connected) return;
  await new Promise<void>((resolve) => {
    try {
      send(response, () => {
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

async function handleRequest(req: SandboxRequest): Promise<void> {
  let adapter: OcrAdapter | undefined;
  startSelfMemoryWatchdog(req.options.limits?.memoryMb);
  try {
    const bytes = new Uint8Array(Buffer.from(req.bytesBase64, "base64"));
    const opts: PdfExtractOptions = { ...req.options, isolate: false };
    if (req.options.ocrModuleSpecifier !== undefined) {
      adapter = await loadOptionalOcrAdapter(req.options.ocrModuleSpecifier);
      if (adapter !== undefined) opts.ocr = adapter;
    }
    const result = await extractPdfInProcess(bytes, opts);
    const response: SandboxResponse = { ok: true, result: serializeExtraction(result) };
    await sendResponse(response);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const response: SandboxResponse = { ok: false, message };
    await sendResponse(response);
  } finally {
    if (adapter?.dispose !== undefined) {
      await adapter.dispose().catch(() => undefined);
    }
    process.exit(0);
  }
}

process.on("message", (msg: unknown) => {
  if (typeof msg === "object" && msg !== null && "bytesBase64" in msg) {
    void handleRequest(msg as SandboxRequest);
  }
});
