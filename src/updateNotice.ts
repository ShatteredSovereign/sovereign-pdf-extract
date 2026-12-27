/**
 * Offline build-age hint for zero-telemetry update awareness.
 *
 * The release date is baked into the build. When a build is more than
 * {@link BUILD_AGE_HINT_DAYS} days old, interactive terminals get one neutral
 * stderr line suggesting the manual `check-update` command. The hint makes
 * zero network calls, starts no background watcher, and writes no state file.
 * It is strictly suppressed when stderr is not a TTY, in CI, with `--json`,
 * with `--quiet`, or when `NO_UPDATE_NOTIFIER` is set.
 *
 * @packageDocumentation
 */

/** ISO date (`YYYY-MM-DD`) this build was released. Updated on every release. */
export const TOOL_RELEASE_DATE = "2026-12-24";

/** Age in whole days after which the offline hint is shown. */
export const BUILD_AGE_HINT_DAYS = 90;

const MS_PER_DAY = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Inputs for {@link buildAgeHintLine}; all injected so the decision is deterministic. */
export interface BuildAgeHintInput {
  readonly toolName: string;
  readonly version: string;
  readonly releaseDate: string;
  readonly now: Date;
  readonly isStderrTty: boolean;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}

/**
 * Parse a strict `YYYY-MM-DD` calendar date as UTC midnight.
 * Returns `null` for malformed or impossible dates (for example `2026-02-30`).
 */
export function parseIsoDateUtc(value: string): number | null {
  const match = ISO_DATE.exec(value);
  if (match === null) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const ms = Date.UTC(year, month - 1, day);
  const back = new Date(ms);
  const roundTrips = back.getUTCFullYear() === year && back.getUTCMonth() === month - 1 && back.getUTCDate() === day;
  return roundTrips ? ms : null;
}

/** Whole days elapsed from `releaseDate` to `now` (UTC), or `null` if either is invalid. */
export function buildAgeDays(releaseDate: string, now: Date): number | null {
  const released = parseIsoDateUtc(releaseDate);
  const nowMs = now.getTime();
  if (released === null || !Number.isFinite(nowMs)) return null;
  return Math.floor((nowMs - released) / MS_PER_DAY);
}

function isTruthyEnv(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}

function hasJsonOrQuietFlag(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json" || arg === "--quiet" || arg?.startsWith("--format=json")) return true;
    if (arg === "--format" && argv[i + 1] === "json") return true;
  }
  return false;
}

/** Return true when output conditions forbid the hint (non-TTY, CI, JSON, quiet, or opt-out env). */
export function isAgeHintSuppressed(input: Pick<BuildAgeHintInput, "isStderrTty" | "argv" | "env">): boolean {
  if (!input.isStderrTty) return true;
  if (isTruthyEnv(input.env.CI) || isTruthyEnv(input.env.NO_UPDATE_NOTIFIER)) return true;
  return hasJsonOrQuietFlag(input.argv);
}

/**
 * Build the single-line offline age hint, or `null` when it must stay silent.
 * Pure: depends only on its arguments.
 */
export function buildAgeHintLine(input: BuildAgeHintInput): string | null {
  if (isAgeHintSuppressed(input)) return null;
  const age = buildAgeDays(input.releaseDate, input.now);
  if (age === null || age <= BUILD_AGE_HINT_DAYS) return null;
  return (
    `Note: ${input.toolName} ${input.version} is over ${String(BUILD_AGE_HINT_DAYS)} days old. ` +
    `Run "${input.toolName} check-update" to read the local changelog.`
  );
}
