/**
 * Fail-closed path guard for What's New state and local changelog files.
 * Refuses symlink leaves, user-created symlink directories, vault/secret
 * directories, and file-as-parent paths on POSIX and Windows. macOS OS root
 * symlink ancestors (`/var`, `/tmp`, `/etc`) are allowed. Never follows a link.
 *
 * @packageDocumentation
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** Outcome of a path safety check. */
export type SafePathResult = { readonly ok: true; readonly resolved: string } | { readonly ok: false; readonly error: string };

const FORBIDDEN_SEGMENTS = new Set([
  ".vault",
  "vault",
  "vaults",
  "sovereign-vault",
  ".sovereign-vault",
  "secrets",
  ".secrets",
  "secret",
  "credentials",
  ".ssh",
  ".env",
]);

const MAX_ANCESTOR_WALK = 64;
/** macOS ships these root paths as symlinks into `/private`. */
const MACOS_OS_ROOT_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);

/**
 * Resolve and validate a user-chosen state or notes path.
 * Native separators are preserved. Drive letters compare case-insensitively.
 *
 * @param filePath - Caller-supplied path.
 * @param platform - Optional platform override for tests.
 */
export function assertSafeUserPath(filePath: unknown, platform: NodeJS.Platform = process.platform): SafePathResult {
  if (typeof filePath !== "string" || filePath.trim() === "") return fail("path must not be empty");
  if (filePath.includes("\0")) return fail("path must not contain NUL");
  const paths = pathsFor(filePath, platform);
  const resolved = paths.resolve(filePath);
  const forbidden = forbiddenReason(resolved, paths);
  if (forbidden !== undefined) return fail(forbidden);
  return inspectExistingAncestors(resolved, paths);
}

/**
 * POSIX-only synthetic path check used by tests. Does not touch the filesystem.
 *
 * @param filePath - POSIX path string.
 */
export function posixPathLooksUnsafe(filePath: string): boolean {
  const normalized = path.posix.normalize(filePath.replaceAll("\\", "/")).toLowerCase();
  return normalized.split("/").some((segment) => isForbiddenSegment(segment));
}

/**
 * True when two Windows paths name the same drive, ignoring letter case.
 *
 * @param left - First Windows path.
 * @param right - Second Windows path.
 */
export function windowsDrivesEqual(left: string, right: string): boolean {
  return driveLetter(left) === driveLetter(right);
}

/**
 * True for macOS OS root symlink ancestors such as `/var` -> `/private/var`.
 * User-created symlink directories are not included.
 *
 * @param ancestor - Absolute ancestor path from the walk.
 * @param platform - Optional platform override for tests.
 */
export function isAllowedMacOsRootSymlink(ancestor: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" && MACOS_OS_ROOT_SYMLINKS.has(ancestor);
}

function pathsFor(filePath: string, platform: NodeJS.Platform): path.PlatformPath {
  if (filePath.includes("\\") || /^[a-zA-Z]:/.test(filePath)) return path.win32;
  return platform === "win32" ? path.win32 : path.posix;
}

function driveLetter(value: string): string {
  const match = /^([a-zA-Z]):/.exec(value);
  return match?.[1]?.toLowerCase() ?? "";
}

function forbiddenReason(resolved: string, paths: path.PlatformPath): string | undefined {
  const segments = splitSegments(resolved, paths);
  if (segments.some((segment) => isForbiddenSegment(segment))) {
    return "refusing vault or secret path: " + resolved;
  }
  return undefined;
}

function splitSegments(resolved: string, paths: path.PlatformPath): string[] {
  return resolved.split(paths.sep === "\\" ? /[\\/]/ : "/").filter((part) => part.length > 0);
}

function isForbiddenSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return FORBIDDEN_SEGMENTS.has(lower) || lower.startsWith(".env");
}

function inspectExistingAncestors(resolved: string, paths: path.PlatformPath): SafePathResult {
  const self = lstatOrMissing(resolved);
  if (self === "error") return fail("could not inspect path: " + resolved);
  if (self !== "missing" && self.isSymbolicLink()) return fail("refusing symbolic link: " + resolved);
  let current = paths.dirname(resolved);
  for (let i = 0; i < MAX_ANCESTOR_WALK; i += 1) {
    const step = inspectAncestor(current);
    if (step !== undefined) return step;
    const parent = paths.dirname(current);
    if (samePath(parent, current, paths)) return { ok: true, resolved };
    current = parent;
  }
  return fail("path ancestor walk exceeded the safety limit");
}

function inspectAncestor(current: string): SafePathResult | undefined {
  const stat = lstatOrMissing(current);
  if (stat === "missing") return undefined;
  if (stat === "error") return fail("could not inspect path: " + current);
  if (stat.isSymbolicLink()) return symlinkAncestorResult(current);
  if (!stat.isDirectory()) return fail("refusing file-as-parent path: " + current);
  return undefined;
}

function symlinkAncestorResult(current: string): SafePathResult | undefined {
  // lstat of a macOS root symlink is not a directory; allow only those OS roots.
  if (isAllowedMacOsRootSymlink(current)) return undefined;
  return fail("refusing symbolic link: " + current);
}

function lstatOrMissing(target: string): fs.Stats | "missing" | "error" {
  try {
    return fs.lstatSync(target);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    // Windows reports ENOENT (not ENOTDIR) for file-as-parent; ancestors are checked separately.
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return "error";
  }
}

function samePath(left: string, right: string, paths: path.PlatformPath): boolean {
  if (paths === path.win32) return left.toLowerCase() === right.toLowerCase();
  return left === right;
}

function fail(error: string): SafePathResult {
  return { ok: false, error };
}
