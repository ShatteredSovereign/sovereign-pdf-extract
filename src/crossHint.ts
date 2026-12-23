/**
 * Diagnostic cross-hint for the unsupported inputs this package is most often handed by mistake:
 * Office files (.docx, .xlsx, .pptx and their macro-enabled variants).
 *
 * The hint is only ever written to standard error, on the error path where the input is not a PDF.
 * It never changes standard output, JSON results, exit codes or successful runs.
 *
 * @packageDocumentation
 */

/** Written to standard error when a file that is not a PDF is named like an Office file. */
export const OFFICE_HINT =
  "For Office files (.docx, .xlsx, .pptx), see sovereign-ooxml-text-extract (https://github.com/ShatteredSovereign/sovereign-ooxml-text-extract).";

const OFFICE_EXTENSIONS: ReadonlySet<string> = new Set(["docx", "xlsx", "pptx", "docm", "xlsm", "pptm"]);

/** The lower-cased extension of a path's file name, or "" when it has none. */
export function extensionOf(file: string): string {
  const base = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/** True when the path names an Office file, whatever the letter case. */
export function hasOfficeExtension(file: string): boolean {
  return OFFICE_EXTENSIONS.has(extensionOf(file));
}

/**
 * The standard error line for an input that is not a PDF and is named like an Office file,
 * or undefined when no hint applies.
 *
 * @param file - The input path.
 * @param emptyReason - The extraction's `emptyReason`.
 */
export function officeHintLine(file: string, emptyReason: string | undefined): string | undefined {
  if (emptyReason !== "not-a-pdf" || !hasOfficeExtension(file)) return undefined;
  return "extract: " + file + ": not a PDF file. " + OFFICE_HINT + "\n";
}
