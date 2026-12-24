/**
 * Manual update check against the npm registry.
 *
 * It runs only when the user asks for it with the `check-update` command. Nothing calls it on
 * startup, in the background, or from any other command. The request is one read-only
 * HTTPS GET of the registry's `latest` manifest, with a time limit, and nothing is sent
 * beyond the package name that is already public in the URL.
 *
 * @packageDocumentation
 */

/** Exit code: the check ran (up to date, update available, or not published). */
export const CHECK_UPDATE_OK = 0;
/** Exit code: the registry could not be checked. */
export const CHECK_UPDATE_FAILED = 2;
/** Exit code: the command line was wrong. */
export const CHECK_UPDATE_USAGE = 2;

/** Time limit for the registry request, in milliseconds. */
export const CHECK_UPDATE_TIMEOUT_MS = 5000;

/** Largest registry response read, in bytes. A `latest` manifest is a few kilobytes. */
const MAX_RESPONSE_BYTES = 1024 * 1024;

/** Longest version string accepted, so a hostile response cannot make parsing expensive. */
const MAX_VERSION_LENGTH = 256;

/** Outcome of a check. */
export type CheckUpdateStatus = "up-to-date" | "update-available" | "unpublished" | "error";

/** Machine-readable result, printed by `check-update --json`. */
export interface CheckUpdateResult {
  /** Package name. */
  readonly package: string;
  /** Installed version, from package.json. */
  readonly currentVersion: string;
  /** Version tagged `latest` on the registry, or null when it is unknown. */
  readonly latestVersion: string | null;
  /** True only when the registry's `latest` is newer than the installed version. */
  readonly updateAvailable: boolean;
  /** What the check found. */
  readonly status: CheckUpdateStatus;
  /** How to install the newer version; present only when an update is available. */
  readonly upgradeCommand?: string;
  /** Why the check failed; present only when `status` is `error`. */
  readonly error?: string;
}

/** The part of an HTTP response the check reads. */
export interface RegistryResponse {
  /** HTTP status code. */
  readonly status: number;
  /** Response body as text. */
  readonly text: () => Promise<string>;
}

/** Options for one registry request. */
export interface RegistryRequest {
  /** HTTP method; always GET. */
  readonly method: "GET";
  /** Abort signal that fires at the time limit. */
  readonly signal: AbortSignal;
  /** Request headers. */
  readonly headers: Readonly<Record<string, string>>;
  /** Redirect handling; redirects are refused so the request stays on the registry. */
  readonly redirect: "error";
}

/** Performs one HTTP GET. Replaced in tests so they never touch the network. */
export type RegistryFetcher = (url: string, init: RegistryRequest) => Promise<RegistryResponse>;

/** Options for {@link checkForUpdate}. */
export interface CheckUpdateOptions {
  /** HTTP client; defaults to the built-in `fetch`. */
  readonly fetcher?: RegistryFetcher;
  /** Time limit in milliseconds; defaults to {@link CHECK_UPDATE_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
}

/** A parsed semantic version. Core numbers stay strings so very large numbers compare exactly. */
interface SemVer {
  readonly major: string;
  readonly minor: string;
  readonly patch: string;
  readonly pre: readonly string[];
}

const CORE_NUMBER = /^(?:0|[1-9][0-9]*)$/;
const IDENTIFIER = /^[0-9A-Za-z-]+$/;
/** npm package names: lowercase, optionally scoped, URL-safe. */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/** The three core numbers, or undefined when the core is not three plain numbers. */
function parseCore(core: string): readonly [string, string, string] | undefined {
  const parts = core.split(".");
  const [major, minor, patch] = parts;
  if (parts.length !== 3 || major === undefined || minor === undefined || patch === undefined) return undefined;
  return parts.every((part) => CORE_NUMBER.test(part)) ? [major, minor, patch] : undefined;
}

/** The version without its build metadata, or undefined when that metadata is malformed. */
function stripBuild(text: string): string | undefined {
  const plus = text.indexOf("+");
  if (plus === -1) return text;
  return validIdentifiers(text.slice(plus + 1), false) ? text.slice(0, plus) : undefined;
}

/**
 * Parse a semantic version (semver.org 2.0.0), or return undefined when it is not one.
 *
 * @param text - Version string, for example `1.2.3` or `1.2.3-rc.1+build`.
 */
function parsePrerelease(text: string): { core: string; pre: string[] } | undefined {
  const dash = text.indexOf("-");
  if (dash === -1) return { core: text, pre: [] };
  const preText = text.slice(dash + 1);
  if (!validIdentifiers(preText, true)) return undefined;
  return { core: text.slice(0, dash), pre: preText.split(".") };
}

/** Parse a semantic version string (semver.org 2.0.0), or return undefined when invalid. */
export function parseSemVer(text: string): SemVer | undefined {
  if (text.length === 0 || text.length > MAX_VERSION_LENGTH) return undefined;
  const withoutBuild = stripBuild(text);
  if (withoutBuild === undefined) return undefined;
  const split = parsePrerelease(withoutBuild);
  if (split === undefined) return undefined;
  const parsedCore = parseCore(split.core);
  if (parsedCore === undefined) return undefined;
  return { major: parsedCore[0], minor: parsedCore[1], patch: parsedCore[2], pre: split.pre };
}

/** Dot-separated identifiers; numeric prerelease identifiers may not have leading zeros. */
function validIdentifiers(text: string, prerelease: boolean): boolean {
  return text.split(".").every((id) => {
    if (!IDENTIFIER.test(id)) return false;
    const numeric = /^[0-9]+$/.test(id);
    return !(prerelease && numeric && id.length > 1 && id.startsWith("0"));
  });
}

/** Compare two strings of digits by numeric value. */
function compareDigits(a: string, b: string): number {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function comparePreIdentifier(a: string, b: string): number {
  const aNumeric = /^[0-9]+$/.test(a);
  const bNumeric = /^[0-9]+$/.test(b);
  if (aNumeric && bNumeric) return compareDigits(a, b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function comparePre(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const order = comparePreIdentifier(String(a[i]), String(b[i]));
    if (order !== 0) return order;
  }
  return Math.sign(a.length - b.length);
}

/**
 * Compare two parsed versions by precedence. Build metadata is ignored, as the semver rules require.
 *
 * @returns Negative when `a` is older, 0 when equal, positive when `a` is newer.
 */
export function compareSemVer(a: SemVer, b: SemVer): number {
  const major = compareDigits(a.major, b.major);
  if (major !== 0) return major;
  const minor = compareDigits(a.minor, b.minor);
  if (minor !== 0) return minor;
  const patch = compareDigits(a.patch, b.patch);
  if (patch !== 0) return patch;
  return comparePre(a.pre, b.pre);
}

/** The registry URL for a package's `latest` manifest. */
export function registryLatestUrl(name: string): string {
  const encoded = name.startsWith("@") ? "@" + encodeURIComponent(name.slice(1)) : encodeURIComponent(name);
  return "https://registry.npmjs.org/" + encoded + "/latest";
}

function failure(pkg: PackageInfo, error: string, latestVersion: string | null = null): CheckUpdateResult {
  return { package: pkg.name, currentVersion: pkg.version, latestVersion, updateAvailable: false, status: "error", error };
}

/** Package name and installed version. */
export interface PackageInfo {
  /** Package name. */
  readonly name: string;
  /** Installed version. */
  readonly version: string;
}

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const MAX_NPM_PACKAGE_NAME_LENGTH = 214;

const defaultFetcher: RegistryFetcher = (url, init) => fetch(url, { ...init, signal: init.signal });

/** Read a response body, refusing one larger than the limit. */
async function readBody(response: RegistryResponse): Promise<string | undefined> {
  const text = await response.text();
  return Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES ? undefined : text;
}

/** The `version` field of a registry manifest, or a description of why it is unusable. */
function manifestVersion(body: string): { version: string; parsed: SemVer } | { problem: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { problem: "the npm registry returned invalid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { problem: "the npm registry returned an unexpected response" };
  const version = (parsed as { version?: unknown }).version;
  const semver = typeof version === "string" ? parseSemVer(version) : undefined;
  if (typeof version !== "string" || semver === undefined) return { problem: "the npm registry returned no valid version" };
  return { version, parsed: semver };
}

/** One GET with a time limit. Errors become a description, never a thrown exception. */
async function readRegistryResponse(response: Parameters<typeof readBody>[0] & { readonly status: number }): Promise<{ body: string } | { status: number } | { problem: string }> {
  if (response.status !== HTTP_OK) return { status: response.status };
  const body = await readBody(response);
  return body === undefined ? { problem: "the npm registry response was too large" } : { body };
}

function formatFetchError(error: unknown, aborted: boolean, timeoutMs: number): { problem: string } {
  if (aborted) return { problem: "the npm registry did not answer within " + String(timeoutMs / 1000) + " seconds" };
  return { problem: "could not reach the npm registry (" + describeError(error) + ")" };
}

async function fetchLatest(pkg: PackageInfo, options: CheckUpdateOptions): Promise<{ body: string } | { status: number } | { problem: string }> {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? CHECK_UPDATE_TIMEOUT_MS;
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    const fetcher = options.fetcher ?? defaultFetcher;
    const response = await fetcher(registryLatestUrl(pkg.name), {
      method: "GET",
      signal: controller.signal,
      headers: { accept: "application/json" },
      redirect: "error",
    });
    return await readRegistryResponse(response);
  } catch (error) {
    return formatFetchError(error, controller.signal.aborted, timeoutMs);
  } finally {
    clearTimeout(timer);
  }
}

/** A short, single-line reason from an error, without a stack trace. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return "network error";
  const cause = error.cause;
  const detail = cause instanceof Error && cause.message !== "" ? cause.message : error.message;
  const line = detail.split("\n", 1).join("");
  return line === "" ? "network error" : line.slice(0, 200);
}

/**
 * Ask the npm registry once whether a newer version is published. Never throws.
 *
 * @param pkg - Package name and installed version.
 * @param options - Replaceable HTTP client and time limit.
 */
function compareManifest(pkg: PackageInfo, current: SemVer, body: string): CheckUpdateResult {
  const manifest = manifestVersion(body);
  if ("problem" in manifest) return failure(pkg, manifest.problem);
  if (compareSemVer(manifest.parsed, current) > 0) {
    return {
      package: pkg.name, currentVersion: pkg.version, latestVersion: manifest.version,
      updateAvailable: true, status: "update-available", upgradeCommand: "npm install -g " + pkg.name + "@latest",
    };
  }
  return { package: pkg.name, currentVersion: pkg.version, latestVersion: manifest.version, updateAvailable: false, status: "up-to-date" };
}

/** Check the npm registry for a newer version of the package. */
export async function checkForUpdate(pkg: PackageInfo, options: CheckUpdateOptions = {}): Promise<CheckUpdateResult> {
  const current = parseSemVer(pkg.version);
  if (current === undefined) return failure(pkg, "the installed version " + JSON.stringify(pkg.version) + " is not a semantic version");
  if (pkg.name.length > MAX_NPM_PACKAGE_NAME_LENGTH || !PACKAGE_NAME.test(pkg.name)) return failure(pkg, "the package name is not a valid npm package name");
  const fetched = await fetchLatest(pkg, options);
  if ("problem" in fetched) return failure(pkg, fetched.problem);
  if ("status" in fetched) {
    if (fetched.status === HTTP_NOT_FOUND) {
      return { package: pkg.name, currentVersion: pkg.version, latestVersion: null, updateAvailable: false, status: "unpublished" };
    }
    return failure(pkg, "the npm registry answered with HTTP " + String(fetched.status));
  }
  return compareManifest(pkg, current, fetched.body);
}

/** Human-readable lines for a result. */
export function formatCheckUpdate(result: CheckUpdateResult): { readonly text: string; readonly isError: boolean } {
  switch (result.status) {
    case "up-to-date": return formatUpToDate(result);
    case "update-available": return formatUpdateAvailable(result);
    case "unpublished": return { text: result.package + " " + result.currentVersion + ": no published version was found on the npm registry.\n", isError: false };
    case "error": return { text: "Could not check for updates: " + (result.error ?? "unknown error") + ".\n", isError: true };
  }
}

/** Compare two version strings; 0 when either is not a semantic version. */
function formatUpToDate(result: CheckUpdateResult): { readonly text: string; readonly isError: boolean } {
  const latest = result.latestVersion ?? "";
  const ahead = compareVersions(result.currentVersion, latest) > 0;
  const text = ahead
    ? result.package + " " + result.currentVersion + " is newer than the npm latest (" + latest + ").\n"
    : result.package + " " + result.currentVersion + " is up to date.\n";
  return { text, isError: false };
}

function formatUpdateAvailable(result: CheckUpdateResult): { readonly text: string; readonly isError: boolean } {
  return {
    text:
      "Update available for " + result.package + ": " + result.currentVersion + " -> " + (result.latestVersion ?? "") + "\n" +
      "To upgrade: " + (result.upgradeCommand ?? "") + "\n" +
      "Or run the latest once with: npx " + result.package + "@latest\n" +
      "Nothing was installed.\n",
    isError: false,
  };
}

function compareVersions(a: string, b: string): number {
  const left = parseSemVer(a);
  const right = parseSemVer(b);
  return left === undefined || right === undefined ? 0 : compareSemVer(left, right);
}

/** Where the command writes. Lines end with a newline. */
export interface CheckUpdateIo {
  /** Write to standard output. */
  readonly out: (text: string) => void;
  /** Write to standard error. */
  readonly err: (text: string) => void;
}

/**
 * Help for the `check-update` command.
 *
 * @param command - How the tool is run, for example `npx sovereign-repo-guardrails`.
 */
export function checkUpdateUsage(command: string, name: string): string {
  return (
    "Usage: " + command + " check-update [--json]\n\n" +
    "Asks the npm registry once whether a newer version of " + name + " is published.\n" +
    "This is manual only: the request happens only when you run this command.\n" +
    "Nothing checks for updates on its own, in the background, or at startup. Nothing is installed.\n\n" +
    "  --json        Print JSON: package, currentVersion, latestVersion, updateAvailable, status,\n" +
    "                and upgradeCommand or error when they apply.\n" +
    "  -h, --help    Show this help.\n\n" +
    "Exit codes: 0 checked (up to date, update available, or not published on npm), " +
    String(CHECK_UPDATE_FAILED) + " the registry could not be checked, " + String(CHECK_UPDATE_USAGE) + " wrong usage.\n"
  );
}

/** Parsed `check-update` arguments. */
type Request = { readonly kind: "help" } | { readonly kind: "run"; readonly json: boolean } | { readonly kind: "error"; readonly message: string };

function parseCheckUpdateArgs(argv: readonly string[]): Request {
  let json = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--json") json = true;
    else return { kind: "error", message: "check-update does not accept " + JSON.stringify(arg) };
  }
  return { kind: "run", json };
}

/** Options for {@link runCheckUpdate}. */
export interface RunCheckUpdateOptions extends CheckUpdateOptions {
  /** How the tool is run, for the help text. Defaults to the package name. */
  readonly command?: string;
}

/**
 * Run the `check-update` command.
 *
 * @param argv - Arguments after the word `check-update`.
 * @param pkg - Package name and installed version.
 * @param io - Output.
 * @param options - Replaceable HTTP client, time limit and command name.
 * @returns Exit code.
 */
export async function runCheckUpdate(argv: readonly string[], pkg: PackageInfo, io: CheckUpdateIo, options: RunCheckUpdateOptions = {}): Promise<number> {
  const request = parseCheckUpdateArgs(argv);
  if (request.kind === "help") {
    io.out(checkUpdateUsage(options.command ?? pkg.name, pkg.name));
    return CHECK_UPDATE_OK;
  }
  if (request.kind === "error") {
    io.err(request.message + "\n\n" + checkUpdateUsage(options.command ?? pkg.name, pkg.name));
    return CHECK_UPDATE_USAGE;
  }
  const result = await checkForUpdate(pkg, options);
  if (request.json) {
    io.out(JSON.stringify(result, null, 2) + "\n");
  } else {
    const formatted = formatCheckUpdate(result);
    (formatted.isError ? io.err : io.out)(formatted.text);
  }
  return result.status === "error" ? CHECK_UPDATE_FAILED : CHECK_UPDATE_OK;
}
