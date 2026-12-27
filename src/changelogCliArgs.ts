/**
 * Shared argument parsing for `check-update` and `whats-new`.
 * Unknown flags, missing option values, and extra positionals fail closed.
 *
 * @packageDocumentation
 */

/** Parsed flags for changelog and What's New commands. */
export interface ChangelogCliFlags {
  /** Show help. */
  readonly help: boolean;
  /** Print JSON. */
  readonly json: boolean;
  /** Dismiss What's New for the current version. */
  readonly dismiss: boolean;
  /** Optional changelog path. */
  readonly changelog?: string;
  /** Optional manifest path. */
  readonly manifest?: string;
  /** Optional state path. */
  readonly state?: string;
  /** Optional from-version override. */
  readonly from?: string;
  /** Optional to-version override. */
  readonly to?: string;
}

/** Parse result. */
export type ChangelogCliParse =
  | { readonly ok: true; readonly flags: ChangelogCliFlags }
  | { readonly ok: false; readonly error: string };

const VALUE_FLAGS = new Set(["--changelog", "--manifest", "--state", "--from", "--to"]);
const BOOL_FLAGS = new Set(["--json", "--dismiss", "--help", "-h"]);

interface MutableFlags {
  help: boolean;
  json: boolean;
  dismiss: boolean;
  changelog?: string;
  manifest?: string;
  state?: string;
  from?: string;
  to?: string;
}

interface ParseCtx {
  readonly command: string;
  readonly argv: readonly string[];
  readonly flags: MutableFlags;
  readonly allowed: ReadonlySet<string>;
}

/**
 * Parse arguments for a changelog command.
 *
 * @param command - Command name for error text.
 * @param argv - Arguments after the command word.
 * @param allowed - Extra flags this command accepts.
 */
export function parseChangelogCliArgs(command: string, argv: readonly string[], allowed: ReadonlySet<string>): ChangelogCliParse {
  const flags: MutableFlags = { help: false, json: false, dismiss: false };
  const ctx: ParseCtx = { command, argv, flags, allowed };
  for (let i = 0; i < argv.length; i += 1) {
    const step = consumeArg(ctx, i);
    if (!step.ok) return step;
    i = step.nextIndex;
  }
  return { ok: true, flags };
}

function consumeArg(ctx: ParseCtx, index: number): { ok: true; nextIndex: number } | { ok: false; error: string } {
  const arg = ctx.argv[index];
  if (arg === undefined) return { ok: true, nextIndex: index };
  if (!ctx.allowed.has(arg) && !isAssignedFlag(arg, ctx.allowed)) {
    return { ok: false, error: "Unknown option for " + ctx.command + ": " + arg };
  }
  if (BOOL_FLAGS.has(arg)) return applyBool(arg, ctx.flags, index);
  return applyValue(ctx, arg, index);
}

function isAssignedFlag(arg: string, allowed: ReadonlySet<string>): boolean {
  const eq = arg.indexOf("=");
  return eq > 0 && allowed.has(arg.slice(0, eq));
}

function applyBool(arg: string, flags: MutableFlags, index: number): { ok: true; nextIndex: number } {
  if (arg === "--help" || arg === "-h") flags.help = true;
  if (arg === "--json") flags.json = true;
  if (arg === "--dismiss") flags.dismiss = true;
  return { ok: true, nextIndex: index };
}

function applyValue(ctx: ParseCtx, arg: string, index: number): { ok: true; nextIndex: number } | { ok: false; error: string } {
  const split = splitFlag(arg, ctx.argv[index + 1]);
  if (split === null) return { ok: false, error: (arg.split("=")[0] ?? arg) + " requires a value" };
  if (!VALUE_FLAGS.has(split.flag)) return { ok: false, error: "Unknown option for " + ctx.command + ": " + arg };
  assignValue(ctx.flags, split.flag, split.value);
  return { ok: true, nextIndex: split.consumedNext ? index + 1 : index };
}

function splitFlag(arg: string, next: string | undefined): { flag: string; value: string; consumedNext: boolean } | null {
  const eq = arg.indexOf("=");
  if (eq > 0) {
    const value = arg.slice(eq + 1);
    return value === "" ? null : { flag: arg.slice(0, eq), value, consumedNext: false };
  }
  if (next === undefined || next.startsWith("-")) return null;
  return { flag: arg, value: next, consumedNext: true };
}

function assignValue(flags: MutableFlags, flag: string, value: string): void {
  if (flag === "--changelog") flags.changelog = value;
  if (flag === "--manifest") flags.manifest = value;
  if (flag === "--state") flags.state = value;
  if (flag === "--from") flags.from = value;
  if (flag === "--to") flags.to = value;
}
