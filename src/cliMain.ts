/**
 * Command dispatch for the package's executable: "extract" and "feedback", plus check-update, help and version.
 *
 * @packageDocumentation
 */

import { processTerminalFacts, showStarLinks, STAR_LINKS_HELP, type TerminalFacts } from "./cliStarLinks.js";
import { handleUpdateCommand } from "./updateCommand.js";
import type { UpdateCommandOptions } from "./updateCommand.js";
import { runExtract } from "./extractCli.js";
import type { ExtractIo } from "./extractCli.js";
import { feedbackMain } from "./feedbackSystem.js";
import type { FeedbackProcess } from "./feedbackSystem.js";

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
    "  " + run + " check-update [--apply] [--dry-run] [--json]  Check npm once (manual only).\n" +
    "  " + run + " update [--dry-run] [--json]  Upgrade a global install (or print the exact command).\n" +
    "  " + run + " --version                  Show the version.\n" +
    "In code, see the README.\n"
  );
}

/**
 * Print the top-level help (exit 0) or, for an unknown command, the same text on standard error (exit 2).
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
  const links = help && showStarLinks(terminal(argv));
  (help ? io.out : io.err)(links ? mainUsage(pkg) + STAR_LINKS_HELP + "\n" : mainUsage(pkg));
  return help ? 0 : 2;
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

/** Run the command line entrypoint. */
export async function cliMain(
  argv: readonly string[],
  pkg: CliPackage,
  io: ExtractIo,
  procOrEnv: FeedbackProcess | CliMainEnv,
): Promise<number> {
  const { proc, update, terminal } = resolveCliEnv(procOrEnv);
  const [command, ...rest] = argv;
  const run = "npx " + pkg.name;
  if (command === "feedback") return feedbackMain(rest, pkg, run, proc);
  if (command === "check-update" || command === "update") return handleUpdateCommand(command, rest, { pkg, io, options: { ...update, command: run } });
  if (command === "extract") return runExtract(rest, io, pkg.version, run);
  if (command === "--version" || command === "-v") {
    io.out(pkg.version + "\n");
    return 0;
  }
  return showHelpOrUnknown(argv, pkg, io, terminal);
}
