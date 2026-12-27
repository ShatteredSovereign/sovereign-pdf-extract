import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseChangelogCliArgs } from "../src/changelogCliArgs.js";
import { CHECK_UPDATE_FLAGS, runChangelogUpdate } from "../src/changelogUpdateCli.js";
import {
  changelogDeltaHasNotes,
  computeChangelogDelta,
  computeManifestDelta,
  formatChangelogDelta,
} from "../src/changelogDelta.js";
import { readDefaultChangelog, readSafeLocalFile } from "../src/changelogLoad.js";
import { parseChangelogMarkdown } from "../src/changelogParse.js";
import { assertSafeUserPath, isAllowedMacOsRootSymlink, posixPathLooksUnsafe, windowsDrivesEqual } from "../src/safeStatePath.js";
import { markVersionSeen, readLastSeenVersion, shouldShowWhatsNew } from "../src/whatsNewState.js";
import { runWhatsNew, WHATS_NEW_FLAGS } from "../src/whatsNewCli.js";
import { cliMain } from "../src/cliMain.js";
import { realProcess } from "../src/feedbackSystem.js";

const SAMPLE = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "### Features",
  "- Unreleased feature",
  "",
  "## [0.3.0] - 2026-12-26",
  "### Features",
  "- Added grouped notes",
  "### Bug fixes",
  "- Fixed a crash",
  "### Tax-law updates",
  "- None",
  "",
  "## [0.2.0] - 2026-12-24",
  "### Added",
  "- Older feature",
  "### Fixed",
  "- Older fix",
  "",
  "## [0.1.0] - 2026-12-22",
  "### Features",
  "- First release",
].join("\n");

const pkg = { name: "sovereign-pdf-extract", version: "0.2.0" };
const temps: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "changelog-whats-new-"));
  temps.push(dir);
  return dir;
}

function capture(): { io: { out: (t: string) => void; err: (t: string) => void }; stdout: () => string; stderr: () => string } {
  let out = "";
  let err = "";
  return {
    io: {
      out: (t: string): void => {
        out += t;
      },
      err: (t: string): void => {
        err += t;
      },
    },
    stdout: (): string => out,
    stderr: (): string => err,
  };
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseChangelogMarkdown", () => {
  it("returns an empty list for empty or non-string input", () => {
    expect(parseChangelogMarkdown("")).toEqual([]);
    expect(parseChangelogMarkdown(null)).toEqual([]);
    expect(parseChangelogMarkdown(12)).toEqual([]);
  });

  it("maps Features, Added, Fixed, and Tax-law updates into the three groups", () => {
    const releases = parseChangelogMarkdown(SAMPLE);
    expect(releases.map((row) => row.version)).toEqual(["Unreleased", "0.3.0", "0.2.0", "0.1.0"]);
    expect(releases[1]?.features).toEqual(["Added grouped notes"]);
    expect(releases[1]?.bugFixes).toEqual(["Fixed a crash"]);
    expect(releases[1]?.taxLawUpdates).toEqual(["None"]);
    expect(releases[2]?.features).toEqual(["Older feature"]);
    expect(releases[2]?.bugFixes).toEqual(["Older fix"]);
  });

  it("ignores unknown sections and truncates oversized input without throwing", () => {
    const md = "## [1.0.0]\n### Notes\n- skip me\n### Features\n- keep me\n";
    expect(parseChangelogMarkdown(md)[0]?.features).toEqual(["keep me"]);
    expect(parseChangelogMarkdown("x".repeat(1_048_577))).toEqual([]);
  });
});

describe("computeChangelogDelta", () => {
  it("aggregates every numbered release newer than from through to", () => {
    const delta = computeChangelogDelta(SAMPLE, "0.1.0", "0.3.0");
    expect(delta.versions.map((row) => row.version)).toEqual(["0.3.0", "0.2.0"]);
    expect(delta.features).toEqual(["Added grouped notes", "Older feature"]);
    expect(delta.bugFixes).toEqual(["Fixed a crash", "Older fix"]);
    expect(delta.taxLawUpdates).toEqual(["None"]);
    expect(changelogDeltaHasNotes(delta)).toBe(true);
    expect(formatChangelogDelta(delta)).toContain("What's New (0.1.0 -> 0.3.0)");
    expect(formatChangelogDelta(delta)).toContain("Tax-law updates:");
  });

  it("defaults the target to the newest numbered version and skips Unreleased", () => {
    const delta = computeChangelogDelta(SAMPLE, "0.2.0");
    expect(delta.targetVersion).toBe("0.3.0");
    expect(delta.features).toEqual(["Added grouped notes"]);
    expect(delta.features).not.toContain("Unreleased feature");
  });

  it("includes Unreleased only when the target is Unreleased", () => {
    const delta = computeChangelogDelta(SAMPLE, "0.3.0", "Unreleased");
    expect(delta.features).toContain("Unreleased feature");
  });

  it("prints (none) for empty groups and treats invalid input as empty", () => {
    const empty = computeChangelogDelta("not a changelog", "0.2.0");
    expect(changelogDeltaHasNotes(empty)).toBe(false);
    expect(formatChangelogDelta(empty)).toContain("(none)");
    expect(computeChangelogDelta(SAMPLE, 1).currentVersion).toBe("");
  });

  it("reads a JSON manifest with either camelCase or snake_case keys", () => {
    const camel = computeManifestDelta({ versions: [{ version: "0.3.0", features: ["A"], bugFixes: ["B"], taxLawUpdates: ["C"] }] }, "0.2.0");
    expect(camel.features).toEqual(["A"]);
    const snake = computeManifestDelta({ version: "0.3.0", features: ["A"], bug_fixes: ["B"], tax_law_updates: ["C"] }, "0.2.0");
    expect(snake.bugFixes).toEqual(["B"]);
    expect(computeManifestDelta("nope", "0.2.0").versions).toEqual([]);
  });
});

describe("safe user paths", () => {
  it("refuses empty, NUL, vault, and secret paths", () => {
    expect(assertSafeUserPath("").ok).toBe(false);
    expect(assertSafeUserPath("ok\0bad").ok).toBe(false);
    const dir = tempDir();
    expect(assertSafeUserPath(path.join(dir, "vault", "state.json")).ok).toBe(false);
    expect(assertSafeUserPath(path.join(dir, ".vault", "state.json")).ok).toBe(false);
    expect(assertSafeUserPath(path.join(dir, "secrets", "state.json")).ok).toBe(false);
    expect(assertSafeUserPath(path.join(dir, ".ssh", "state.json")).ok).toBe(false);
  });

  it("refuses a symlink leaf, a user symlink directory, and a file-as-parent path", () => {
    const dir = tempDir();
    const real = path.join(dir, "real.json");
    writeFileSync(real, "{}\n");
    const link = path.join(dir, "link.json");
    symlinkSync(real, link);
    expect(assertSafeUserPath(link)).toMatchObject({ ok: false });
    const realDir = path.join(dir, "real-dir");
    mkdirSync(realDir);
    const linkDir = path.join(dir, "link-dir");
    symlinkSync(realDir, linkDir);
    expect(assertSafeUserPath(path.join(linkDir, "state.json")).ok).toBe(false);
    const parentFile = path.join(dir, "not-a-dir");
    writeFileSync(parentFile, "x");
    const nested = path.join(parentFile, "child.json");
    const result = assertSafeUserPath(nested);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/file-as-parent|Could not|refusing/);
  });

  it("allows macOS OS root symlink ancestors and still accepts tmpdir state paths", () => {
    expect(isAllowedMacOsRootSymlink("/var", "darwin")).toBe(true);
    expect(isAllowedMacOsRootSymlink("/tmp", "darwin")).toBe(true);
    expect(isAllowedMacOsRootSymlink("/etc", "darwin")).toBe(true);
    expect(isAllowedMacOsRootSymlink("/var/folders", "darwin")).toBe(false);
    expect(isAllowedMacOsRootSymlink("/var", "linux")).toBe(false);
    const dir = tempDir();
    expect(assertSafeUserPath(path.join(dir, "state.json")).ok).toBe(true);
  });

  it("accepts a regular file under a normal directory", () => {
    const dir = tempDir();
    const file = path.join(dir, "state.json");
    expect(assertSafeUserPath(file).ok).toBe(true);
  });

  it("checks POSIX vault segments with path.posix and Windows drives case-insensitively", () => {
    expect(posixPathLooksUnsafe("/home/me/.vault/state.json")).toBe(true);
    expect(posixPathLooksUnsafe("/home/me/notes/state.json")).toBe(false);
    expect(windowsDrivesEqual("C:\\Users\\me\\state.json", "c:\\tmp\\x")).toBe(true);
    expect(windowsDrivesEqual("C:\\a", "D:\\a")).toBe(false);
    expect(assertSafeUserPath("C:\\vault\\state.json").ok).toBe(false);
  });
});

describe("local changelog files and What's New state", () => {
  it("reads a safe changelog and refuses a missing file", () => {
    const dir = tempDir();
    const file = path.join(dir, "CHANGELOG.md");
    writeFileSync(file, SAMPLE);
    expect(readSafeLocalFile(file).ok).toBe(true);
    expect(readSafeLocalFile(path.join(dir, "missing.md")).ok).toBe(false);
    expect(readDefaultChangelog(undefined, dir).ok).toBe(true);
  });

  it("records and reads last-seen state, and refuses unsafe writes", () => {
    const dir = tempDir();
    const state = path.join(dir, "seen.json");
    expect(readLastSeenVersion(state)).toEqual({ ok: true, lastSeenVersion: null });
    expect(shouldShowWhatsNew(null, "0.2.0")).toBe(true);
    expect(markVersionSeen(state, "0.2.0").ok).toBe(true);
    expect(readLastSeenVersion(state)).toEqual({ ok: true, lastSeenVersion: "0.2.0" });
    expect(shouldShowWhatsNew("0.2.0", "0.2.0")).toBe(false);
    expect(shouldShowWhatsNew("0.1.0", "0.2.0")).toBe(true);
    expect(markVersionSeen(path.join(dir, "vault", "seen.json"), "0.2.0").ok).toBe(false);
    expect(markVersionSeen(state, "not-a-version").ok).toBe(false);
  });

  it("fails closed on a corrupt state file", () => {
    const dir = tempDir();
    const state = path.join(dir, "seen.json");
    writeFileSync(state, "not-json");
    expect(readLastSeenVersion(state).ok).toBe(false);
  });
});

describe("check-update and whats-new CLI", () => {
  it("prints a grouped local delta and JSON", () => {
    const dir = tempDir();
    const file = path.join(dir, "CHANGELOG.md");
    writeFileSync(file, SAMPLE);
    const human = capture();
    expect(runChangelogUpdate(["--changelog", file, "--from", "0.1.0", "--to", "0.3.0"], pkg, human.io)).toBe(0);
    expect(human.stdout()).toContain("Features:");
    expect(human.stdout()).toContain("Added grouped notes");
    const json = capture();
    expect(runChangelogUpdate(["--changelog=" + file, "--json", "--from", "0.2.0"], pkg, json.io)).toBe(0);
    expect(JSON.parse(json.stdout())).toMatchObject({ currentVersion: "0.2.0", targetVersion: "0.3.0" });
  });

  it("reads a JSON manifest and rejects mixed changelog flags", () => {
    const dir = tempDir();
    const manifest = path.join(dir, "releases.json");
    writeFileSync(manifest, JSON.stringify({ versions: [{ version: "0.3.0", features: ["From manifest"], bugFixes: [], taxLawUpdates: [] }] }));
    const io = capture();
    expect(runChangelogUpdate(["--manifest", manifest, "--from", "0.2.0"], pkg, io.io)).toBe(0);
    expect(io.stdout()).toContain("From manifest");
    const mixed = capture();
    expect(runChangelogUpdate(["--changelog", manifest, "--manifest", manifest], pkg, mixed.io)).toBe(2);
    const bad = capture();
    writeFileSync(manifest, "{");
    expect(runChangelogUpdate(["--manifest", manifest], pkg, bad.io)).toBe(2);
  });

  it("prints help and rejects unknown flags, missing values, and unsafe paths", () => {
    const help = capture();
    expect(runChangelogUpdate(["--help"], pkg, help.io)).toBe(0);
    expect(help.stdout()).toContain("manual only");
    const unknown = capture();
    expect(runChangelogUpdate(["--bogus"], pkg, unknown.io)).toBe(2);
    const missing = capture();
    expect(runChangelogUpdate(["--changelog"], pkg, missing.io)).toBe(2);
    expect(missing.stderr()).toContain("requires a value");
    const vault = capture();
    expect(runChangelogUpdate(["--changelog", path.join(tempDir(), "vault", "CHANGELOG.md")], pkg, vault.io)).toBe(2);
    expect(parseChangelogCliArgs("check-update", ["-Z"], CHECK_UPDATE_FLAGS).ok).toBe(false);
  });

  it("shows first-launch notes, dismisses them, and stays quiet afterwards", () => {
    const dir = tempDir();
    const changelog = path.join(dir, "CHANGELOG.md");
    const state = path.join(dir, "seen.json");
    writeFileSync(changelog, SAMPLE);
    const first = capture();
    expect(runWhatsNew(["--state", state, "--changelog", changelog], { ...pkg, version: "0.3.0" }, first.io)).toBe(0);
    expect(first.stdout()).toContain("What's New");
    const dismiss = capture();
    expect(runWhatsNew(["--state", state, "--dismiss"], { ...pkg, version: "0.3.0" }, dismiss.io)).toBe(0);
    expect(readFileSync(state, "utf8")).toContain("0.3.0");
    const again = capture();
    expect(runWhatsNew(["--state", state, "--changelog", changelog], { ...pkg, version: "0.3.0" }, again.io)).toBe(0);
    expect(again.stdout()).toContain("No unseen release notes.");
  });

  it("prints JSON notes, rejects help extras, and fails when the changelog is missing", () => {
    const dir = tempDir();
    const changelog = path.join(dir, "CHANGELOG.md");
    writeFileSync(changelog, SAMPLE);
    const json = capture();
    expect(runWhatsNew(["--state", path.join(dir, "seen.json"), "--changelog", changelog, "--json"], { ...pkg, version: "0.3.0" }, json.io)).toBe(0);
    expect(JSON.parse(json.stdout())).toMatchObject({ show: true, version: "0.3.0" });
    const extra = capture();
    expect(runWhatsNew(["--help", "--json"], pkg, extra.io)).toBe(2);
    const missing = capture();
    expect(runWhatsNew(["--state", path.join(dir, "seen.json"), "--changelog", path.join(dir, "nope.md")], pkg, missing.io)).toBe(2);
    const checkHelp = capture();
    expect(runChangelogUpdate(["--help", "--json"], pkg, checkHelp.io)).toBe(2);
    const emptyEq = capture();
    expect(runChangelogUpdate(["--changelog="], pkg, emptyEq.io)).toBe(2);
  });

  it("requires --state, prints JSON, and refuses vault paths", () => {
    const missing = capture();
    expect(runWhatsNew([], pkg, missing.io)).toBe(2);
    expect(missing.stderr()).toContain("--state");
    const dir = tempDir();
    const json = capture();
    expect(runWhatsNew(["--state", path.join(dir, "seen.json"), "--json", "--dismiss"], pkg, json.io)).toBe(0);
    expect(JSON.parse(json.stdout())).toMatchObject({ dismissed: true, version: "0.2.0" });
    const vault = capture();
    expect(runWhatsNew(["--state", path.join(dir, ".vault", "seen.json")], pkg, vault.io)).toBe(2);
    expect(parseChangelogCliArgs("whats-new", ["--help"], WHATS_NEW_FLAGS).ok).toBe(true);
    const help = capture();
    expect(runWhatsNew(["-h"], pkg, help.io)).toBe(0);
    expect(help.stdout()).toContain("--dismiss");
  });

  it("dispatches whats-new through cliMain", async () => {
    const dir = tempDir();
    const state = path.join(dir, "seen.json");
    const io = capture();
    const code = await cliMain(["whats-new", "--state", state, "--dismiss"], pkg, io.io, realProcess());
    expect(code).toBe(0);
    expect(io.stdout()).toContain("dismissed");
  });
});

describe("changelog load edge cases", () => {
  it("refuses a directory and a vault changelog path", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "notes"));
    expect(readSafeLocalFile(path.join(dir, "notes")).ok).toBe(false);
    expect(readDefaultChangelog(path.join(dir, "dist", "feedbackBin.js"), path.join(dir, "empty")).ok).toBe(false);
  });
});
