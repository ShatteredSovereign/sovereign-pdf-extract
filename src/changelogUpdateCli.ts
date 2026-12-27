/**
 * User-initiated offline `check-update`: compare the installed version with a
 * local CHANGELOG.md or a `--changelog` / `--manifest` file. Zero network calls.
 *
 * @packageDocumentation
 */

import { computeChangelogDelta, computeManifestDelta, formatChangelogDelta } from "./changelogDelta.js";
import type { ChangelogDelta } from "./changelogDelta.js";
import { parseChangelogCliArgs } from "./changelogCliArgs.js";
import { readDefaultChangelog, readSafeLocalFile } from "./changelogLoad.js";
import type { CheckUpdateIo, PackageInfo } from "./checkUpdate.js";

/** Allowed flags for `check-update`. */
export const CHECK_UPDATE_FLAGS = new Set(["--json", "--help", "-h", "--changelog", "--manifest", "--from", "--to"]);

/** Runtime paths for locating the default changelog. */
export interface ChangelogUpdateEnv {
  /** How the tool is run, for help text. */
  readonly command?: string;
  /** Running CLI script path. */
  readonly scriptPath?: string;
  /** Working directory. */
  readonly cwd?: string;
}

/**
 * Help for the offline `check-update` command.
 *
 * @param command - How the tool is run.
 */
export function changelogUpdateUsage(command: string): string {
  return (
    "Usage: " + command + " check-update [--changelog <file>] [--manifest <file>] [--from <ver>] [--to <ver>] [--json]\n\n" +
    "Compares the installed version with the local CHANGELOG.md, or with a file you name.\n" +
    "This is manual only: nothing checks for updates on startup or in the background.\n" +
    "No network request is made. Notes are grouped as Features, Bug fixes, and Tax-law updates.\n\n" +
    "  --changelog <file>  Read this Keep a Changelog file instead of the package CHANGELOG.md.\n" +
    "  --manifest <file>   Read a JSON release manifest instead of CHANGELOG.md.\n" +
    "  --from <ver>        Compare from this version instead of the installed version.\n" +
    "  --to <ver>          Stop at this version instead of the newest documented version.\n" +
    "  --json              Print the aggregated delta as JSON.\n" +
    "  -h, --help          Show this help.\n"
  );
}

/**
 * Run offline `check-update`.
 *
 * @param argv - Arguments after `check-update`.
 * @param pkg - Package name and installed version.
 * @param io - Output.
 * @param env - Script path and working directory.
 */
export function runChangelogUpdate(argv: readonly string[], pkg: PackageInfo, io: CheckUpdateIo, env: ChangelogUpdateEnv = {}): number {
  const parsed = parseChangelogCliArgs("check-update", argv, CHECK_UPDATE_FLAGS);
  const command = env.command ?? pkg.name;
  if (!parsed.ok) return usageError(io, parsed.error, command);
  if (parsed.flags.help) return printHelp(io, command, argv);
  if (parsed.flags.changelog !== undefined && parsed.flags.manifest !== undefined) {
    return usageError(io, "check-update accepts either --changelog or --manifest, not both", command);
  }
  return emitDelta(loadDelta(parsed.flags, pkg, env), parsed.flags.json, io);
}

function printHelp(io: CheckUpdateIo, command: string, argv: readonly string[]): number {
  if (argv.some((arg) => arg !== "--help" && arg !== "-h")) {
    return usageError(io, "Unknown option: " + String(argv.find((arg) => arg !== "--help" && arg !== "-h")), command);
  }
  io.out(changelogUpdateUsage(command));
  return 0;
}

function loadDelta(
  flags: { readonly changelog?: string; readonly manifest?: string; readonly from?: string; readonly to?: string },
  pkg: PackageInfo,
  env: ChangelogUpdateEnv,
): { ok: true; delta: ChangelogDelta } | { ok: false; error: string } {
  const from = flags.from ?? pkg.version;
  if (flags.manifest !== undefined) return deltaFromManifest(flags.manifest, from, flags.to);
  const file = flags.changelog !== undefined ? readSafeLocalFile(flags.changelog) : readDefaultChangelog(env.scriptPath, env.cwd ?? process.cwd());
  if (!file.ok) return file;
  return { ok: true, delta: computeChangelogDelta(file.text, from, flags.to) };
}

function deltaFromManifest(filePath: string, from: string, to: string | undefined): { ok: true; delta: ChangelogDelta } | { ok: false; error: string } {
  const file = readSafeLocalFile(filePath);
  if (!file.ok) return file;
  try {
    return { ok: true, delta: computeManifestDelta(JSON.parse(file.text) as unknown, from, to) };
  } catch {
    return { ok: false, error: "Could not parse JSON manifest: " + filePath };
  }
}

function emitDelta(loaded: { ok: true; delta: ChangelogDelta } | { ok: false; error: string }, json: boolean, io: CheckUpdateIo): number {
  if (!loaded.ok) {
    io.err(loaded.error + "\n");
    return 2;
  }
  io.out(json ? JSON.stringify(loaded.delta, null, 2) + "\n" : formatChangelogDelta(loaded.delta));
  return 0;
}

function usageError(io: CheckUpdateIo, message: string, command: string): number {
  io.err(message + "\n\n" + changelogUpdateUsage(command));
  return 2;
}
