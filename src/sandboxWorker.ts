/**
 * Isolated child-process worker for hostile-PDF extraction.
 *
 * Spawned via `child_process.fork` by `sandbox.ts`. Receives base64-encoded PDF bytes and
 * serializable options over IPC, runs `extractPdfInProcess`, and returns the result.
 *
 * @packageDocumentation
 */

import { extractPdfInProcess } from "./extractCore.js";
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

async function handleRequest(req: SandboxRequest): Promise<void> {
  let adapter: OcrAdapter | undefined;
  try {
    const bytes = new Uint8Array(Buffer.from(req.bytesBase64, "base64"));
    const opts: PdfExtractOptions = { ...req.options, isolate: false };
    if (req.options.ocrModuleSpecifier !== undefined) {
      adapter = await loadOptionalOcrAdapter(req.options.ocrModuleSpecifier);
      if (adapter !== undefined) opts.ocr = adapter;
    }
    const result = await extractPdfInProcess(bytes, opts);
    const response: SandboxResponse = { ok: true, result: serializeExtraction(result) };
    process.send?.(response);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const response: SandboxResponse = { ok: false, message };
    process.send?.(response);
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
