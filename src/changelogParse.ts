/**
 * Keep-a-Changelog parser for Features, Bug fixes, and Tax-law updates.
 * Fail-safe: malformed or empty input yields an empty list and never throws.
 *
 * @packageDocumentation
 */

/** Grouped changelog buckets used by the What's New aggregator. */
export type ChangelogGroup = "features" | "bugFixes" | "taxLawUpdates";

/** One parsed release, with notes already mapped into the three standard groups. */
export interface ChangelogRelease {
  /** Version string, or `Unreleased`. */
  readonly version: string;
  /** Feature notes. */
  readonly features: readonly string[];
  /** Bug-fix notes. */
  readonly bugFixes: readonly string[];
  /** Tax-law or statutory notes. */
  readonly taxLawUpdates: readonly string[];
}

interface MutableRelease {
  version: string;
  features: string[];
  bugFixes: string[];
  taxLawUpdates: string[];
}

interface ParseState {
  readonly releases: MutableRelease[];
  current: MutableRelease | null;
  group: ChangelogGroup | null;
}

const VERSION_HEADER = /^##\s+\[?v?([^\]]+?)\]?(?:\s+-\s+\d{4}-\d{2}-\d{2})?\s*$/;
const SECTION_HEADER = /^###\s+(.+?)\s*$/;
const BULLET = /^\s*[-*+]\s+(.+?)\s*$/;
const MAX_CHANGELOG_CHARS = 1_048_576;

const SECTION_GROUPS: Readonly<Record<string, ChangelogGroup>> = {
  features: "features",
  added: "features",
  "new features": "features",
  "bug fixes": "bugFixes",
  "bug fix": "bugFixes",
  fixed: "bugFixes",
  "tax-law updates": "taxLawUpdates",
  "tax law updates": "taxLawUpdates",
  "statutory updates": "taxLawUpdates",
};

/**
 * Parse Keep a Changelog markdown into release records.
 * Unreleased sections are kept with version `Unreleased`. Never throws.
 *
 * @param markdown - Changelog text, or any other value.
 */
export function parseChangelogMarkdown(markdown: unknown): ChangelogRelease[] {
  if (typeof markdown !== "string" || markdown.trim() === "") return [];
  const text = markdown.length > MAX_CHANGELOG_CHARS ? markdown.slice(0, MAX_CHANGELOG_CHARS) : markdown;
  const state: ParseState = { releases: [], current: null, group: null };
  for (const rawLine of text.split(/\r?\n/)) consumeChangelogLine(state, rawLine);
  if (state.current !== null) state.releases.push(state.current);
  return state.releases.map(freezeRelease);
}

function consumeChangelogLine(state: ParseState, rawLine: string): void {
  const line = rawLine.replace(/\s+$/, "");
  if (startReleaseIfHeader(state, line)) return;
  if (state.current === null) return;
  if (applySectionHeader(state, line)) return;
  appendBullet(state, line);
}

function startReleaseIfHeader(state: ParseState, line: string): boolean {
  const match = VERSION_HEADER.exec(line);
  if (match === null || match[1] === undefined) return false;
  if (state.current !== null) state.releases.push(state.current);
  state.current = emptyMutable(normalizeHeadingVersion(match[1]));
  state.group = null;
  return true;
}

function normalizeHeadingVersion(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.toLowerCase() === "unreleased" ? "Unreleased" : trimmed.replace(/^v/i, "");
}

function applySectionHeader(state: ParseState, line: string): boolean {
  const match = SECTION_HEADER.exec(line);
  if (match === null || match[1] === undefined) return false;
  state.group = SECTION_GROUPS[normalizeSectionTitle(match[1])] ?? null;
  return true;
}

function normalizeSectionTitle(title: string): string {
  return title.trim().toLowerCase().replace(/[:#]+$/g, "").trim();
}

function appendBullet(state: ParseState, line: string): void {
  const match = BULLET.exec(line);
  if (match === null || match[1] === undefined || state.current === null || state.group === null) return;
  const item = match[1].trim();
  if (item !== "") state.current[state.group].push(item);
}

function emptyMutable(version: string): MutableRelease {
  return { version, features: [], bugFixes: [], taxLawUpdates: [] };
}

function freezeRelease(entry: MutableRelease): ChangelogRelease {
  return {
    version: entry.version,
    features: entry.features,
    bugFixes: entry.bugFixes,
    taxLawUpdates: entry.taxLawUpdates,
  };
}
