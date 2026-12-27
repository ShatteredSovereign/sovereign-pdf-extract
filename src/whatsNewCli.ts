/**
 * CLI handler for dismissible first-launch `whats-new`.
 * Reads local CHANGELOG.md and a user-chosen state file. Zero network calls.
 *
 * @packageDocumentation
 */

import { computeChangelogDelta, formatChangelogDelta } from "./changelogDelta.js";
import { parseChangelogCliArgs } from "./changelogCliArgs.js";
import { readDefaultChangelog, readSafeLocalFile } from "./changelogLoad.js";
import type { CheckUpdateIo, PackageInfo } from "./checkUpdate.js";
import { markVersionSeen, readLastSeenVersion, shouldShowWhatsNew } from "./whatsNewState.js";

/** Allowed flags for `whats-new`. */
export const WHATS_NEW_FLAGS = new Set(["--json", "--help", "-h", "--dismiss", "--state", "--changelog"]);

/** Runtime paths for What's New. */
export interface WhatsNewCliEnv {
  /** How the tool is run, for help text. */
  readonly command?: string;
  /** Running CLI script path. */
  readonly scriptPath?: string;
  /** Working directory. */
  readonly cwd?: string;
}

/**
 * Help for `whats-new`.
 *
 * @param command - How the tool is run.
 */
export function whatsNewUsage(command: string): string {
  return (
    "Usage: " + command + " whats-new --state <file> [--dismiss] [--changelog <file>] [--json]\n\n" +
    "Shows first-launch release notes from the local CHANGELOG.md until you dismiss them.\n" +
    "State is stored only in the path you choose. Vault, secret, and symlink paths are refused.\n\n" +
    "  --state <file>      Required. Local file that records the last dismissed version.\n" +
    "  --dismiss           Record the current version as seen and print a confirmation.\n" +
    "  --changelog <file>  Read this Keep a Changelog file instead of the package CHANGELOG.md.\n" +
    "  --json              Print machine-readable JSON.\n" +
    "  -h, --help          Show this help.\n"
  );
}

/**
 * Run `whats-new`.
 *
 * @param argv - Arguments after `whats-new`.
 * @param pkg - Package name and installed version.
 * @param io - Output.
 * @param env - Script path and working directory.
 */
export function runWhatsNew(argv: readonly string[], pkg: PackageInfo, io: CheckUpdateIo, env: WhatsNewCliEnv = {}): number {
  const parsed = parseChangelogCliArgs("whats-new", argv, WHATS_NEW_FLAGS);
  const command = env.command ?? pkg.name;
  if (!parsed.ok) return usageError(io, parsed.error, command);
  if (parsed.flags.help) return printHelp(io, command, argv);
  if (parsed.flags.state === undefined) return usageError(io, "whats-new requires --state <file>", command);
  if (parsed.flags.dismiss) return dismissNotes(parsed.flags.state, pkg.version, parsed.flags.json, io);
  return showNotes(parsed.flags, pkg, io, env);
}

function printHelp(io: CheckUpdateIo, command: string, argv: readonly string[]): number {
  const extra = argv.find((arg) => arg !== "--help" && arg !== "-h");
  if (extra !== undefined) return usageError(io, "Unknown option: " + extra, command);
  io.out(whatsNewUsage(command));
  return 0;
}

function dismissNotes(statePath: string, version: string, json: boolean, io: CheckUpdateIo): number {
  const written = markVersionSeen(statePath, version);
  if (!written.ok) {
    io.err(written.error + "\n");
    return 2;
  }
  io.out(json ? JSON.stringify({ dismissed: true, version }, null, 2) + "\n" : "What's New dismissed for " + version + ".\n");
  return 0;
}

function showNotes(
  flags: { readonly state?: string; readonly changelog?: string; readonly json: boolean },
  pkg: PackageInfo,
  io: CheckUpdateIo,
  env: WhatsNewCliEnv,
): number {
  const statePath = flags.state ?? "";
  const seen = readLastSeenVersion(statePath);
  if (!seen.ok) {
    io.err(seen.error + "\n");
    return 2;
  }
  const markdown = loadMarkdown(flags.changelog, env);
  if (!markdown.ok) {
    io.err(markdown.error + "\n");
    return 2;
  }
  return emitShow({ lastSeen: seen.lastSeenVersion, markdown: markdown.text, version: pkg.version, json: flags.json, io });
}

function loadMarkdown(changelog: string | undefined, env: WhatsNewCliEnv): { ok: true; text: string } | { ok: false; error: string } {
  return changelog !== undefined ? readSafeLocalFile(changelog) : readDefaultChangelog(env.scriptPath, env.cwd ?? process.cwd());
}

function emitShow(input: {
  readonly lastSeen: string | null;
  readonly markdown: string;
  readonly version: string;
  readonly json: boolean;
  readonly io: CheckUpdateIo;
}): number {
  const show = shouldShowWhatsNew(input.lastSeen, input.version);
  const delta = computeChangelogDelta(input.markdown, input.lastSeen ?? "0.0.0", input.version);
  if (input.json) {
    input.io.out(JSON.stringify({ show, version: input.version, lastSeenVersion: input.lastSeen, delta }, null, 2) + "\n");
    return 0;
  }
  input.io.out(show ? formatChangelogDelta(delta) : "No unseen release notes.\n");
  return 0;
}

function usageError(io: CheckUpdateIo, message: string, command: string): number {
  io.err(message + "\n\n" + whatsNewUsage(command));
  return 2;
}
