/**
 * Diagnostic cross-hint for the unsupported inputs this package is most often handed by mistake:
 * modern Office files (.docx, .xlsx, .pptx) and legacy Office/ODF files (.doc, .xls, .ppt, .rtf, .odt, .ods, .odp).
 *
 * The hint is only ever written to standard error, on the error path where the input is not a PDF.
 * It never changes standard output, JSON results, exit codes or successful runs.
 *
 * @packageDocumentation
 */

/** Written to standard error when a file that is not a PDF is named like an Office file. */
export const OFFICE_HINT =
  "For Office files (.docx, .xlsx, .pptx), see sovereign-ooxml-text-extract (https://github.com/ShatteredSovereign/sovereign-ooxml-text-extract).";

/** Written to standard error when a file that is not a PDF is named like a legacy Office or ODF file. */
export const LEGACY_OFFICE_HINT =
  "For legacy Office and ODF files (.doc, .xls, .ppt, .rtf, .odt, .ods, .odp), see sovereign-legacy-office-extract (https://github.com/ShatteredSovereign/sovereign-legacy-office-extract).";

const OFFICE_EXTENSIONS: ReadonlySet<string> = new Set(["docx", "xlsx", "pptx", "docm", "xlsm", "pptm"]);
const LEGACY_EXTENSIONS: ReadonlySet<string> = new Set(["doc", "xls", "ppt", "rtf", "odt", "ods", "odp"]);

/** The lower-cased extension of a path's file name, or "" when it has none. */
export function extensionOf(file: string): string {
  const base = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/** True when the path names a modern Office file, whatever the letter case. */
export function hasOfficeExtension(file: string): boolean {
  return OFFICE_EXTENSIONS.has(extensionOf(file));
}

function resolveCrossHint(file: string): string | undefined {
  const ext = extensionOf(file);
  if (OFFICE_EXTENSIONS.has(ext)) return OFFICE_HINT;
  if (LEGACY_EXTENSIONS.has(ext)) return LEGACY_OFFICE_HINT;
  return undefined;
}

/**
 * The standard error line for an input that is not a PDF and is named like a sibling Office format,
 * or undefined when no hint applies.
 *
 * @param file - The input path.
 * @param emptyReason - The extraction's `emptyReason`.
 */
export function officeHintLine(file: string, emptyReason: string | undefined): string | undefined {
  if (emptyReason !== "not-a-pdf") return undefined;
  const hint = resolveCrossHint(file);
  if (hint === undefined) return undefined;
  return "extract: " + file + ": not a PDF file. " + hint + "\n";
}
