/**
 * Local first-launch What's New state. Reads and writes a caller-supplied
 * state file only. Never phones home and refuses unsafe paths.
 *
 * @packageDocumentation
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { compareSemVer, parseSemVer } from "./checkUpdate.js";
import { assertSafeUserPath } from "./safeStatePath.js";

/** Result of a state read or write. */
export type WhatsNewStateResult =
  | { readonly ok: true; readonly lastSeenVersion: string | null }
  | { readonly ok: false; readonly error: string };

const STATE_FILE_MODE = 0o600;
const MAX_STATE_BYTES = 4096;

/**
 * Read the last seen version from a local state file.
 * Missing files return `null`. Unsafe paths fail closed.
 *
 * @param statePath - User-chosen state file path.
 */
export function readLastSeenVersion(statePath: string): WhatsNewStateResult {
  const safe = assertSafeUserPath(statePath);
  if (!safe.ok) return safe;
  if (!fs.existsSync(safe.resolved)) return { ok: true, lastSeenVersion: null };
  return parseStateFile(safe.resolved);
}

/**
 * Persist `version` as seen. Fails closed on unsafe paths.
 *
 * @param statePath - User-chosen state file path.
 * @param version - Package version to record.
 */
export function markVersionSeen(statePath: string, version: string): WhatsNewStateResult {
  const safe = assertSafeUserPath(statePath);
  if (!safe.ok) return safe;
  const normalized = normalizeSeenVersion(version);
  if (normalized === null) return { ok: false, error: "version is not a semantic version" };
  return writeStateFile(safe.resolved, normalized);
}

/**
 * Return true when a dismissible What's New report should be shown.
 *
 * @param lastSeenVersion - Previously dismissed version, or null.
 * @param currentVersion - Running package version.
 */
export function shouldShowWhatsNew(lastSeenVersion: string | null, currentVersion: string): boolean {
  const current = parseSemVer(currentVersion);
  if (current === undefined) return false;
  if (lastSeenVersion === null) return true;
  const last = parseSemVer(lastSeenVersion);
  if (last === undefined) return true;
  return compareSemVer(current, last) > 0;
}

function parseStateFile(resolved: string): WhatsNewStateResult {
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) return { ok: false, error: "refusing symbolic link: " + resolved };
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES) return { ok: true, lastSeenVersion: null };
    return parseLastSeenVersion(fs.readFileSync(resolved, "utf8"));
  } catch {
    return { ok: false, error: "Could not read What's New state: " + resolved };
  }
}

function parseLastSeenVersion(raw: string): WhatsNewStateResult {
  try {
    const parsed = JSON.parse(raw) as { lastSeenVersion?: unknown };
    const version = typeof parsed.lastSeenVersion === "string" ? normalizeSeenVersion(parsed.lastSeenVersion) : null;
    return { ok: true, lastSeenVersion: version };
  } catch {
    return { ok: false, error: "Could not parse What's New state" };
  }
}

function writeStateFile(resolved: string, version: string): WhatsNewStateResult {
  const payload = JSON.stringify({ lastSeenVersion: version }, null, 2) + "\n";
  const tmp = resolved + ".tmp";
  try {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const parent = assertSafeUserPath(path.dirname(resolved));
    if (!parent.ok) return parent;
    fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: STATE_FILE_MODE });
    fs.renameSync(tmp, resolved);
    return { ok: true, lastSeenVersion: version };
  } catch {
    return { ok: false, error: "Could not write What's New state: " + resolved };
  }
}

function normalizeSeenVersion(version: string): string | null {
  const parsed = parseSemVer(version.replace(/^v/i, ""));
  if (parsed === undefined) return null;
  return parsed.major + "." + parsed.minor + "." + parsed.patch + (parsed.pre.length > 0 ? "-" + parsed.pre.join(".") : "");
}
