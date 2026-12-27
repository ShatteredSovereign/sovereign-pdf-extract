/**
 * Command dispatch for the package's executable: extract, feedback, check-update, whats-new, update, help and version.
 *
 * @packageDocumentation
 */

import { processTerminalFacts, showStarLinks, STAR_LINKS_HELP, type TerminalFacts } from "./cliStarLinks.js";
import { runChangelogUpdate } from "./changelogUpdateCli.js";
import { handleUpdateCommand } from "./updateCommand.js";
import type { UpdateCommandOptions } from "./updateCommand.js";
import { runExtract, sanitizeTerminalText } from "./extractCli.js";
import type { ExtractIo } from "./extractCli.js";
import { feedbackMain } from "./feedbackSystem.js";
import type { FeedbackProcess } from "./feedbackSystem.js";
import { runWhatsNew } from "./whatsNewCli.js";

/** Package name and version, as read from package.json. */
export interface CliPackage {
  /** Package name. */
  readonly name: string;
  /** Package version. */
  readonly version: string;
}

/** Help shown when no command, or --help, is given. */
export function mainUsage(pkg: CliPackage): string {
  const run = "npx " + pkg.name;
  return (
    pkg.name + " " + pkg.version + " extracts text, layout and review flags from PDFs and images locally.\n" +
    "Usage:\n" +
    "  " + run + " extract <file> [--json]    Extract text and review flags (run with --help for options).\n" +
    "  " + run + " feedback                   Report a bug or request a feature (run with --help for options).\n" +
    "  " + run + " check-update [--changelog <file>] [--manifest <file>] [--json]  Local changelog delta (manual only).\n" +
    "  " + run + " whats-new --state <file> [--dismiss]  Dismissible first-launch notes.\n" +
    "  " + run + " update [--dry-run] [--json]  Upgrade a global install (or print the exact command).\n" +
    "  " + run + " --version                  Show the version.\n" +
    "In code, see the README.\n"
  );
}

/** Write `Unknown option` for the first extra argument and return exit 2. */
function rejectExtraArgs(rest: readonly string[], io: ExtractIo): number | undefined {
  const extra = rest[0];
  if (extra === undefined) return undefined;
  io.err("Unknown option: " + sanitizeTerminalText(extra) + "\n");
  return 2;
}

/**
 * Print the top-level help (exit 0) or, for an unknown command, a clear error on standard error (exit 2).
 * Help for a person at a terminal ends with the Star/Feedback links (cliStarLinks.ts); errors never do.
 */
function showHelpOrUnknown(
  argv: readonly string[],
  pkg: CliPackage,
  io: ExtractIo,
  terminal: (argv: readonly string[]) => TerminalFacts,
): number {
  const command = argv[0];
  const help = command === undefined || command === "--help" || command === "-h";
  if (help) {
    const extra = rejectExtraArgs(argv.slice(1), io);
    if (extra !== undefined) return extra;
    const links = showStarLinks(terminal(argv));
    io.out(links ? mainUsage(pkg) + STAR_LINKS_HELP + "\n" : mainUsage(pkg));
    return 0;
  }
  io.err("Unknown command: " + sanitizeTerminalText(command) + "\n\n" + mainUsage(pkg));
  return 2;
}

/**
 * Run the command line.
 *
 * @param argv - Arguments after the program name.
 * @param pkg - Package name and version.
 * @param io - Output for extract, help and version.
 * @param proc - The process the feedback command runs in.
 */
/** Optional runtime overrides for {@link cliMain}. */
export interface CliMainEnv {
  readonly proc: FeedbackProcess;
  readonly update?: UpdateCommandOptions;
  readonly terminal?: (argv: readonly string[]) => TerminalFacts;
}

/** Run the command line entrypoint. */
function resolveCliEnv(procOrEnv: FeedbackProcess | CliMainEnv): Required<CliMainEnv> {
  if (!("proc" in procOrEnv)) {
    return { proc: procOrEnv, update: {}, terminal: processTerminalFacts };
  }
  return {
    proc: procOrEnv.proc,
    update: procOrEnv.update ?? {},
    terminal: procOrEnv.terminal ?? processTerminalFacts,
  };
}

function changelogEnv(run: string, update: UpdateCommandOptions): { command: string; scriptPath?: string; cwd?: string } {
  return {
    command: run,
    ...(update.scriptPath !== undefined ? { scriptPath: update.scriptPath } : {}),
    cwd: process.cwd(),
  };
}

interface DispatchCtx {
  readonly argv: readonly string[];
  readonly command: string | undefined;
  readonly rest: readonly string[];
  readonly pkg: CliPackage;
  readonly io: ExtractIo;
  readonly env: Required<CliMainEnv>;
  readonly run: string;
}

function dispatchNamed(ctx: DispatchCtx): Promise<number> | undefined {
  const { command, rest, pkg, io, env, run } = ctx;
  if (command === "feedback") return feedbackMain(rest, pkg, run, env.proc);
  if (command === "check-update") return Promise.resolve(runChangelogUpdate(rest, pkg, io, changelogEnv(run, env.update)));
  if (command === "whats-new") return Promise.resolve(runWhatsNew(rest, pkg, io, changelogEnv(run, env.update)));
  if (command === "update") return handleUpdateCommand(command, rest, { pkg, io, options: { ...env.update, command: run } });
  if (command === "extract") return runExtract(rest, io, pkg.version, run);
  return undefined;
}

function dispatchVersion(ctx: DispatchCtx): number | undefined {
  if (ctx.command !== "--version" && ctx.command !== "-v") return undefined;
  const extra = rejectExtraArgs(ctx.rest, ctx.io);
  if (extra !== undefined) return extra;
  ctx.io.out(ctx.pkg.version + "\n");
  return 0;
}

/** Run the command line entrypoint. */
export async function cliMain(
  argv: readonly string[],
  pkg: CliPackage,
  io: ExtractIo,
  procOrEnv: FeedbackProcess | CliMainEnv,
): Promise<number> {
  const env = resolveCliEnv(procOrEnv);
  const [command, ...rest] = argv;
  const ctx: DispatchCtx = { argv, command, rest, pkg, io, env, run: "npx " + pkg.name };
  const named = dispatchNamed(ctx);
  if (named !== undefined) return named;
  const version = dispatchVersion(ctx);
  if (version !== undefined) return version;
  return showHelpOrUnknown(argv, pkg, io, env.terminal);
}
