/**
 * CLI OCR adapter loading. A requested `--ocr` module must load; missing adapters fail closed.
 *
 * @packageDocumentation
 */

import type { OcrAdapter } from "./types.js";

/** Map the CLI `--ocr tesseract` alias to the companion package name. */
export function resolveOcrSpecifier(ocrFlag: string): string {
  return ocrFlag === "tesseract" ? "sovereign-pdf-extract-ocr-tesseract" : ocrFlag;
}

function ocrFactoryOf(mod: Record<string, unknown>): unknown {
  return mod["createTesseractAdapter"] ?? mod["createOcrAdapter"] ?? mod["default"];
}

async function importOcrModule(specifier: string): Promise<Record<string, unknown>> {
  return (await import(specifier)) as Record<string, unknown>;
}

type OcrFactory = () => Promise<OcrAdapter> | OcrAdapter;

function requireOcrFactory(mod: Record<string, unknown>, specifier: string): OcrFactory {
  const factory = ocrFactoryOf(mod);
  if (typeof factory !== "function") {
    throw new Error(`OCR module does not export an adapter factory: ${specifier}`);
  }
  return factory as OcrFactory;
}

/** Confirm an OCR module can be imported and exports a factory, without instantiating it. */
export async function probeOcrModule(specifier: string): Promise<void> {
  requireOcrFactory(await importOcrModule(specifier), specifier);
}

/** Import and instantiate an OCR adapter from a module specifier. */
export async function loadOcrAdapter(specifier: string): Promise<OcrAdapter> {
  const factory = requireOcrFactory(await importOcrModule(specifier), specifier);
  return await factory();
}

/** Inputs that decide whether the parent process instantiates the OCR adapter. */
export interface CliOcrRequest {
  /** `--ocr` value, if the caller requested OCR. */
  readonly ocr?: string;
  /** Isolated child process is the CLI default. */
  readonly isolate: boolean;
  /** Escalation export forces in-process parsing, so the parent loads OCR. */
  readonly exportEscalations?: string;
}

/** Result of preparing OCR for one extract invocation. */
export type CliOcrPrep =
  | { readonly ok: true; readonly adapter?: OcrAdapter }
  | { readonly ok: false; readonly error: string };

function parentLoadsOcr(req: CliOcrRequest): boolean {
  return req.ocr !== undefined && !(req.isolate && req.exportEscalations === undefined);
}

/**
 * Load or probe the requested OCR adapter.
 *
 * Isolated runs only probe the module so the child can instantiate it. Any load
 * failure is returned as an error so the CLI can fail closed.
 */
export async function prepareCliOcr(req: CliOcrRequest): Promise<CliOcrPrep> {
  if (req.ocr === undefined) return { ok: true };
  const specifier = resolveOcrSpecifier(req.ocr);
  try {
    if (!parentLoadsOcr(req)) {
      await probeOcrModule(specifier);
      return { ok: true };
    }
    return { ok: true, adapter: await loadOcrAdapter(specifier) };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
