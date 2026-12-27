/**
 * Multi-version changelog delta aggregator for local CHANGELOG.md text and
 * JSON release manifests. Fail-safe: invalid input yields an empty delta.
 *
 * @packageDocumentation
 */

import { compareSemVer, parseSemVer } from "./checkUpdate.js";
import { parseChangelogMarkdown } from "./changelogParse.js";
import type { ChangelogGroup, ChangelogRelease } from "./changelogParse.js";

/** Aggregated notes between two versions, plus per-release metadata. */
export interface ChangelogDelta {
  /** Installed or requested starting version. */
  readonly currentVersion: string;
  /** Newest version included in the delta. */
  readonly targetVersion: string;
  /** Releases strictly newer than `currentVersion` through `targetVersion`. */
  readonly versions: readonly ChangelogRelease[];
  /** Aggregated feature notes. */
  readonly features: readonly string[];
  /** Aggregated bug-fix notes. */
  readonly bugFixes: readonly string[];
  /** Aggregated tax-law notes. */
  readonly taxLawUpdates: readonly string[];
}

/**
 * Aggregate every release strictly greater than `fromVersion` and less than or
 * equal to `toVersion`. Never throws.
 *
 * @param source - Keep a Changelog markdown.
 * @param fromVersion - Installed version.
 * @param toVersion - Optional target; defaults to the newest documented version.
 */
export function computeChangelogDelta(source: unknown, fromVersion: unknown, toVersion?: unknown): ChangelogDelta {
  const from = typeof fromVersion === "string" ? fromVersion : "";
  const releases = typeof source === "string" ? parseChangelogMarkdown(source) : [];
  const target = typeof toVersion === "string" && toVersion.trim() !== "" ? toVersion : latestTarget(releases, from);
  return buildDelta(from, target, selectDeltaReleases(releases, from, target));
}

/**
 * Compute a delta from a JSON release manifest (`versions` array or one object).
 *
 * @param manifest - Parsed JSON value.
 * @param fromVersion - Installed version.
 * @param toVersion - Optional target version.
 */
export function computeManifestDelta(manifest: unknown, fromVersion: unknown, toVersion?: unknown): ChangelogDelta {
  return computeChangelogDelta(manifestMarkdown(manifestBlocks(manifest)), fromVersion, toVersion);
}

/** Return true when a delta contains at least one grouped note. */
export function changelogDeltaHasNotes(delta: ChangelogDelta): boolean {
  return delta.features.length + delta.bugFixes.length + delta.taxLawUpdates.length > 0;
}

/**
 * Format a changelog delta as grouped Features, Bug fixes, and Tax-law updates.
 *
 * @param delta - Aggregated notes.
 */
export function formatChangelogDelta(delta: ChangelogDelta): string {
  const lines = [
    "What's New (" + delta.currentVersion + " -> " + delta.targetVersion + ")",
    "",
    "Features:",
    ...bulletLines(delta.features),
    "Bug fixes:",
    ...bulletLines(delta.bugFixes),
    "Tax-law updates:",
    ...bulletLines(delta.taxLawUpdates),
  ];
  return lines.join("\n") + "\n";
}

function bulletLines(items: readonly string[]): string[] {
  return items.length === 0 ? ["  (none)"] : items.map((item) => "  - " + item);
}

function latestTarget(releases: readonly ChangelogRelease[], current: string): string {
  const numbered = releases.filter((release) => isNumberedNewer(release.version, current));
  if (numbered.length === 0) return current;
  const first = numbered[0]?.version ?? current;
  return numbered.reduce((best, release) => (compareVersions(release.version, best) > 0 ? release.version : best), first);
}

function selectDeltaReleases(releases: readonly ChangelogRelease[], from: string, to: string): ChangelogRelease[] {
  const selected = releases.filter((release) => isReleaseInDelta(release, from, to));
  selected.sort((a, b) => compareVersions(b.version, a.version));
  return selected;
}

function isReleaseInDelta(release: ChangelogRelease, from: string, to: string): boolean {
  if (!isNewerThan(release.version, from)) return false;
  if (to.toLowerCase() === "unreleased") return true;
  if (release.version.toLowerCase() === "unreleased") return to.toLowerCase() === "unreleased";
  return compareVersions(release.version, to) <= 0;
}

function isNumberedNewer(version: string, current: string): boolean {
  if (version.toLowerCase() === "unreleased") return false;
  return compareVersions(version, current) > 0;
}

function isNewerThan(version: string, current: string): boolean {
  if (version.toLowerCase() === "unreleased") return current.toLowerCase() !== "unreleased";
  return compareVersions(version, current) > 0;
}

function compareVersions(a: string, b: string): number {
  const left = parseSemVer(stripV(a));
  const right = parseSemVer(stripV(b));
  if (left === undefined || right === undefined) return a.localeCompare(b);
  return compareSemVer(left, right);
}

function stripV(value: string): string {
  return value.replace(/^v/i, "");
}

function buildDelta(from: string, to: string, releases: readonly ChangelogRelease[]): ChangelogDelta {
  return {
    currentVersion: from,
    targetVersion: to,
    versions: releases,
    features: flattenGroup(releases, "features"),
    bugFixes: flattenGroup(releases, "bugFixes"),
    taxLawUpdates: flattenGroup(releases, "taxLawUpdates"),
  };
}

function flattenGroup(releases: readonly ChangelogRelease[], group: ChangelogGroup): string[] {
  const items: string[] = [];
  for (const release of releases) items.push(...release[group]);
  return items;
}

function manifestBlocks(manifest: unknown): ChangelogRelease[] {
  const rec = asRecord(manifest);
  const rows = rec !== null && Array.isArray(rec["versions"]) ? rec["versions"] : [manifest];
  return rows.map(manifestBlock).filter((row): row is ChangelogRelease => row !== null);
}

function manifestBlock(raw: unknown): ChangelogRelease | null {
  const rec = asRecord(raw);
  if (rec === null || typeof rec["version"] !== "string") return null;
  return {
    version: rec["version"],
    features: stringList(rec["features"] ?? rec["Features"]),
    bugFixes: stringList(rec["bugFixes"] ?? rec["bug_fixes"]),
    taxLawUpdates: stringList(rec["taxLawUpdates"] ?? rec["tax_law_updates"]),
  };
}

function manifestMarkdown(blocks: readonly ChangelogRelease[]): string {
  return blocks.map(blockMarkdown).join("\n");
}

function blockMarkdown(block: ChangelogRelease): string {
  return [
    "## [" + block.version + "]",
    "### Features",
    ...block.features.map((item) => "- " + item),
    "### Bug fixes",
    ...block.bugFixes.map((item) => "- " + item),
    "### Tax-law updates",
    ...block.taxLawUpdates.map((item) => "- " + item),
  ].join("\n");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
