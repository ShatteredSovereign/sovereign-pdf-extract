/**
 * Load a local CHANGELOG.md or JSON manifest. Zero network calls.
 * Symlinks and vault/secret paths are refused.
 *
 * @packageDocumentation
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeUserPath } from "./safeStatePath.js";

const MAX_FILE_BYTES = 1_048_576;
const MAX_ROOT_WALK = 6;

/** Result of reading a local notes file. */
export type LocalFileRead = { readonly ok: true; readonly text: string; readonly path: string } | { readonly ok: false; readonly error: string };

/**
 * Read a user-specified changelog or manifest after the path safety check.
 *
 * @param filePath - Path to a regular file.
 */
export function readSafeLocalFile(filePath: string): LocalFileRead {
  const safe = assertSafeUserPath(filePath);
  if (!safe.ok) return safe;
  return readRegularFile(safe.resolved);
}

/**
 * Find the package CHANGELOG.md next to the running CLI, then the working directory.
 *
 * @param scriptPath - Resolved path of the running CLI script.
 * @param cwd - Working directory.
 */
export function readDefaultChangelog(scriptPath: string | undefined, cwd: string): LocalFileRead {
  for (const candidate of defaultChangelogCandidates(scriptPath, cwd)) {
    const read = readSafeLocalFile(candidate);
    if (read.ok) return read;
  }
  return { ok: false, error: "Could not read local CHANGELOG.md" };
}

function defaultChangelogCandidates(scriptPath: string | undefined, cwd: string): string[] {
  const roots: string[] = [];
  const packageRoot = findPackageRoot(scriptPath);
  if (packageRoot !== null) roots.push(packageRoot);
  if (cwd.trim() !== "") roots.push(path.resolve(cwd));
  return roots.map((root) => path.join(root, "CHANGELOG.md"));
}

function findPackageRoot(scriptPath: string | undefined): string | null {
  const start = scriptPath !== undefined && scriptPath.trim() !== "" ? path.dirname(path.resolve(scriptPath)) : moduleDir();
  if (start === null) return null;
  return walkForPackageRoot(start);
}

function moduleDir(): string | null {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return null;
  }
}

function walkForPackageRoot(start: string): string | null {
  let dir = start;
  for (let i = 0; i < MAX_ROOT_WALK; i += 1) {
    if (fs.existsSync(path.join(dir, "package.json")) && fs.existsSync(path.join(dir, "CHANGELOG.md"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function readRegularFile(resolved: string): LocalFileRead {
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) return { ok: false, error: "refusing symbolic link: " + resolved };
    if (!stat.isFile()) return { ok: false, error: "not a regular file: " + resolved };
    if (stat.size > MAX_FILE_BYTES) return { ok: false, error: "file is too large: " + resolved };
    return { ok: true, text: fs.readFileSync(resolved, "utf8"), path: resolved };
  } catch {
    return { ok: false, error: "Could not read local file: " + resolved };
  }
}
