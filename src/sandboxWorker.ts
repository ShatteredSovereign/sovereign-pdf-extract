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
  throw new Error(`OCR module does not export an adapter factory: ${specifier}`);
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
      // abort() raises SIGABRT on every OS; the parent maps SIGABRT/134 to budget_exceeded.
      // process.kill(pid, "SIGKILL") is not reported as SIGKILL on Windows.
      process.abort();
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

async function runWorkerExtraction(
  req: SandboxRequest,
  adapter: OcrAdapter | undefined,
): Promise<SandboxResponse> {
  try {
    const bytes = new Uint8Array(Buffer.from(req.bytesBase64, "base64"));
    const opts: PdfExtractOptions = { ...req.options, isolate: false, ...(adapter !== undefined ? { ocr: adapter } : {}) };
    const result = await extractPdfInProcess(bytes, opts);
    return { ok: true, result: serializeExtraction(result) };
  } catch (err: unknown) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function cleanupWorker(adapter: OcrAdapter | undefined): Promise<void> {
  if (adapter?.dispose !== undefined) await adapter.dispose().catch(() => undefined);
  process.exitCode = 0;
  if (typeof process.disconnect === "function") process.disconnect();
}

async function handleRequest(req: SandboxRequest): Promise<void> {
  startSelfMemoryWatchdog(req.options.limits?.memoryMb);
  let adapter: OcrAdapter | undefined;
  try {
    const spec = req.options.ocrModuleSpecifier;
    adapter = spec !== undefined ? await loadOptionalOcrAdapter(spec) : undefined;
    await sendResponse(await runWorkerExtraction(req, adapter));
  } catch (err: unknown) {
    await sendResponse({ ok: false, message: err instanceof Error ? err.message : String(err) });
  } finally {
    await cleanupWorker(adapter);
  }
}

process.on("message", (msg: unknown) => {
  if (typeof msg === "object" && msg !== null && "bytesBase64" in msg) {
    void handleRequest(msg as SandboxRequest);
  }
});
