import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  BUILD_AGE_HINT_DAYS,
  buildAgeDays,
  buildAgeHintLine,
  parseIsoDateUtc,
  TOOL_RELEASE_DATE,
} from "../src/updateNotice.js";
import {
  applyUpdate,
  classifyInstallPath,
  defaultCommandRunner,
  detectInstallMode,
  detectLocalPackageManager,
  isGlobalInstall,
  spawnTarget,
  upgradeCommandFor,
} from "../src/selfUpdate.js";
import type { CommandRunner } from "../src/selfUpdate.js";
import { handleUpdateCommand } from "../src/updateCommand.js";

const DAY = 86_400_000;

function hintInput(overrides: Partial<Parameters<typeof buildAgeHintLine>[0]> = {}): Parameters<typeof buildAgeHintLine>[0] {
  return {
    toolName: "sovereign-pdf-extract",
    version: "0.2.0",
    releaseDate: "2026-01-01",
    now: new Date("2026-06-01T00:00:00Z"),
    isStderrTty: true,
    argv: ["--help"],
    env: {},
    ...overrides,
  };
}

function fakeFetch(status: number, body: string): typeof fetch {
  return (() => Promise.resolve({
    status,
    text: () => Promise.resolve(body),
  })) as unknown as typeof fetch;
}

function makeIo(): {
  io: { out: (t: string) => void; err: (t: string) => void };
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      out: (t: string): void => { out += t; },
      err: (t: string): void => { err += t; },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

describe("offline build-age hint", () => {
  it("bakes the release date and 90-day threshold", () => {
    expect(TOOL_RELEASE_DATE).toBe("2026-12-24");
    expect(BUILD_AGE_HINT_DAYS).toBe(90);
  });

  it("stays silent when the build is at most 90 days old", () => {
    expect(buildAgeHintLine(hintInput({ now: new Date("2026-04-01T00:00:00Z") }))).toBeNull();
    expect(buildAgeHintLine(hintInput({ now: new Date("2026-01-01T00:00:00Z") }))).toBeNull();
    expect(buildAgeHintLine(hintInput({ now: new Date("2025-01-01T00:00:00Z") }))).toBeNull();
  });

  it("prints one neutral stderr line on an interactive terminal after 90 days", () => {
    const line = buildAgeHintLine(hintInput({ now: new Date(Date.UTC(2026, 0, 1) + 91 * DAY) }));
    expect(line).toBe(
      'Note: sovereign-pdf-extract 0.2.0 is over 90 days old. Run "sovereign-pdf-extract check-update" to check npm.',
    );
    expect(line?.includes("\n")).toBe(false);
  });

  it.each([
    ["non-TTY stderr", { isStderrTty: false }],
    ["CI=true", { env: { CI: "true" } }],
    ["CI=1", { env: { CI: "1" } }],
    ["NO_UPDATE_NOTIFIER=1", { env: { NO_UPDATE_NOTIFIER: "1" } }],
    ["--json", { argv: ["scan", "--json"] }],
    ["--quiet", { argv: ["scan", "--quiet"] }],
    ["--format=json", { argv: ["scan", "--format=json"] }],
    ["--format json", { argv: ["scan", "--format", "json"] }],
  ])("is suppressed for %s even when the build is old", (_label, overrides) => {
    expect(buildAgeHintLine(hintInput(overrides))).toBeNull();
  });

  it("does not suppress for CI=false, CI=0, or empty NO_UPDATE_NOTIFIER", () => {
    expect(buildAgeHintLine(hintInput({ env: { CI: "false", NO_UPDATE_NOTIFIER: "" } }))).not.toBeNull();
    expect(buildAgeHintLine(hintInput({ env: { CI: "0" } }))).not.toBeNull();
  });

  it.each(["", "yesterday", "2026-1-1", "2026-02-30", "2026-13-01", "2026-00-10", "2026-01-01T00:00:00Z", "\u0662\u0660\u0662\u0666-01-01"])(
    "falls back to silence for malformed release date %j",
    (releaseDate) => {
      expect(buildAgeHintLine(hintInput({ releaseDate }))).toBeNull();
      expect(buildAgeDays(releaseDate, new Date())).toBeNull();
    },
  );

  it("falls back to silence for an invalid now date", () => {
    expect(buildAgeHintLine(hintInput({ now: new Date("not a date") }))).toBeNull();
  });

  it("parses strict ISO dates as UTC", () => {
    expect(parseIsoDateUtc("2026-12-24")).toBe(Date.UTC(2026, 11, 24));
    expect(parseIsoDateUtc("2024-02-29")).toBe(Date.UTC(2024, 1, 29));
    expect(parseIsoDateUtc("2026-02-29")).toBeNull();
  });
});

describe("install-mode detection", () => {
  const noFiles = (): boolean => false;
  const identity = (p: string): string => p;

  it.each([
    ["/home/u/.npm/_npx/1a2b/node_modules/sovereign-pdf-extract/dist/bin.js", "npx"],
    ["C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\sovereign-pdf-extract\\dist\\bin.js", "npx"],
    ["/home/u/.local/share/pnpm/global/5/.pnpm/sovereign-pdf-extract@0.2.0/node_modules/sovereign-pdf-extract/dist/bin.js", "global-pnpm"],
    ["/home/u/.pnpm-global/5/node_modules/sovereign-pdf-extract/dist/bin.js", "global-pnpm"],
    ["/home/u/.config/yarn/global/node_modules/sovereign-pdf-extract/dist/bin.js", "global-yarn"],
    ["C:\\Users\\u\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\sovereign-pdf-extract\\dist\\bin.js", "global-yarn"],
    ["/home/u/.bun/install/global/node_modules/sovereign-pdf-extract/dist/bin.js", "global-bun"],
    ["/usr/local/lib/node_modules/sovereign-pdf-extract/dist/bin.js", "global-npm"],
    ["/opt/node/node_modules/sovereign-pdf-extract/dist/bin.js", "global-npm"],
  ])("classifies %s as %s", (scriptPath, expected) => {
    expect(detectInstallMode({ scriptPath, env: {}, exists: noFiles, realpath: identity })).toBe(expected);
  });

  it("classifies paths directly via classifyInstallPath", () => {
    expect(classifyInstallPath("/tmp/_npx/pkg/bin.js")).toBe("npx");
    expect(classifyInstallPath("/tmp/regular/bin.js")).toBeNull();
  });

  it("respects npm_config_prefix, PNPM_HOME, and BUN_INSTALL env prefixes", () => {
    expect(detectInstallMode({
      scriptPath: "/custom/prefix/lib/node_modules/sovereign-pdf-extract/dist/bin.js",
      env: { npm_config_prefix: "/custom/prefix/" },
      exists: noFiles,
      realpath: identity,
    })).toBe("global-npm");
    expect(detectInstallMode({
      scriptPath: "/my/pnpm/node_modules/sovereign-pdf-extract/dist/bin.js",
      env: { PNPM_HOME: "/my/pnpm" },
      exists: noFiles,
      realpath: identity,
    })).toBe("global-pnpm");
    expect(detectInstallMode({
      scriptPath: "/my/bun/node_modules/sovereign-pdf-extract/dist/bin.js",
      env: { BUN_INSTALL: "/my/bun" },
      exists: noFiles,
      realpath: identity,
    })).toBe("global-bun");
    expect(detectInstallMode({
      scriptPath: "/other/place/bin.js",
      env: { npm_config_prefix: "/custom/prefix", PNPM_HOME: "" },
      exists: noFiles,
      realpath: identity,
    })).toBe("unknown");
  });

  it("classifies project-local node_modules and source checkouts as local", () => {
    expect(detectInstallMode({
      scriptPath: "/work/app/node_modules/sovereign-pdf-extract/dist/bin.js",
      env: {},
      exists: (p) => p === "/work/app/package.json",
      realpath: identity,
    })).toBe("local");
    expect(detectInstallMode({
      scriptPath: "/work/app/dist/bin.js",
      env: {},
      exists: (p) => p === "/work/app/package.json",
      realpath: identity,
    })).toBe("local");
  });

  it("returns unknown for missing scriptPath, root node_modules, deep unrooted paths, and falls back when realpath throws", () => {
    expect(detectInstallMode({ scriptPath: undefined, env: {} })).toBe("unknown");
    expect(detectInstallMode({ scriptPath: "/node_modules/pkg/bin.js", env: {}, exists: noFiles, realpath: identity })).toBe("global-npm");
    expect(detectInstallMode({ scriptPath: "node_modules/sovereign-pdf-extract/dist/bin.js", env: {}, exists: noFiles, realpath: identity })).toBe("unknown");
    expect(detectInstallMode({
      scriptPath: "/usr/local/lib/node_modules/sovereign-pdf-extract/dist/bin.js",
      env: {},
      exists: noFiles,
      realpath: () => { throw new Error("ENOENT"); },
    })).toBe("global-npm");
    const deep = "/" + Array.from({ length: 70 }, (_, i) => "d" + String(i)).join("/") + "/bin.js";
    expect(detectInstallMode({ scriptPath: deep, env: {}, exists: noFiles, realpath: identity })).toBe("unknown");
  });

  it("works with default filesystem hooks on a real temporary project", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sov-update-ux-"));
    try {
      fs.writeFileSync(path.join(tmp, "package.json"), "{}");
      const bin = path.join(tmp, "bin.js");
      fs.writeFileSync(bin, "");
      expect(detectInstallMode({ scriptPath: bin, env: {} })).toBe("local");
      expect(detectLocalPackageManager(bin)).toBe("npm");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("local package manager and spawnTarget", () => {
  it.each([
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
  ] as const)("detects %s as %s", (lockfile, expected) => {
    expect(detectLocalPackageManager(
      "/work/app/node_modules/sovereign-pdf-extract/dist/bin.js",
      (p) => p === "/work/app/package.json" || p === `/work/app/${lockfile}`,
    )).toBe(expected);
  });

  it("defaults to npm when no lockfile or no scriptPath, and respects explicit platform", () => {
    expect(detectLocalPackageManager(undefined)).toBe("npm");
    expect(detectLocalPackageManager("/work/app/dist/bin.js", () => false, "linux")).toBe("npm");
    expect(detectLocalPackageManager("C:\\work\\app\\node_modules\\pkg\\bin.js", (p) => p.endsWith("yarn.lock"), "win32")).toBe("yarn");
    expect(detectLocalPackageManager("/node_modules/pkg/bin.js", () => false, "linux")).toBe("npm");
  });

  it("builds direct argv spawn targets without a shell on POSIX and via cmd.exe on win32", () => {
    expect(spawnTarget("npm", ["install", "-g", "sovereign-pdf-extract@latest"], "linux")).toEqual({
      file: "npm",
      args: ["install", "-g", "sovereign-pdf-extract@latest"],
    });
    expect(spawnTarget("pnpm", ["add", "-g", "sovereign-pdf-extract@latest"], "win32")).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", "pnpm.cmd", "add", "-g", "sovereign-pdf-extract@latest"],
    });
    expect(spawnTarget("npm", ["--version"]).args.at(-1)).toBe("--version");
  });

  it("phrases upgrade commands for every install mode", () => {
    expect(isGlobalInstall("global-npm")).toBe(true);
    expect(isGlobalInstall("local")).toBe(false);
    expect(upgradeCommandFor("global-npm", "sovereign-pdf-extract", "npm").command).toBe("npm install -g sovereign-pdf-extract@latest");
    expect(upgradeCommandFor("global-pnpm", "sovereign-pdf-extract", "npm").command).toBe("pnpm add -g sovereign-pdf-extract@latest");
    expect(upgradeCommandFor("global-yarn", "sovereign-pdf-extract", "npm").command).toBe("yarn global add sovereign-pdf-extract@latest");
    expect(upgradeCommandFor("global-bun", "sovereign-pdf-extract", "npm").command).toBe("bun add -g sovereign-pdf-extract@latest");
    expect(upgradeCommandFor("npx", "sovereign-pdf-extract", "npm").command).toBe("npx sovereign-pdf-extract@latest");
    expect(upgradeCommandFor("local", "sovereign-pdf-extract", "pnpm").command).toBe("pnpm add -D sovereign-pdf-extract@latest");
    expect(upgradeCommandFor("local", "sovereign-pdf-extract", "yarn").command).toBe("yarn add -D sovereign-pdf-extract@latest");
    expect(upgradeCommandFor("local", "sovereign-pdf-extract", "bun").command).toBe("bun add -d sovereign-pdf-extract@latest");
    expect(upgradeCommandFor("unknown", "sovereign-pdf-extract", "npm").command).toBe("npm install -D sovereign-pdf-extract@latest");
  });

  it("defaultCommandRunner captures success, non-zero exit, and missing binary errors", () => {
    const ok = defaultCommandRunner(process.execPath, ["-e", "process.stdout.write('hi')"]);
    expect(ok).toEqual({ status: 0, stdout: "hi", stderr: "" });
    const fail = defaultCommandRunner(process.execPath, ["-e", "process.stderr.write('oops'); process.exit(3)"]);
    expect(fail.status).toBe(3);
    expect(fail.stderr).toContain("oops");
    const missing = defaultCommandRunner("definitely-not-a-real-binary-xyz-999", []);
    expect(missing.status).toBe(1);
    expect(missing.stderr.length).toBeGreaterThan(0);
  });
});

describe("applyUpdate and handleUpdateCommand", () => {
  const pkg = { name: "sovereign-pdf-extract", version: "0.1.0" };
  const newerFetch = fakeFetch(200, JSON.stringify({ version: "9.9.9" }));
  const sameFetch = fakeFetch(200, JSON.stringify({ version: "0.1.0" }));
  const errFetch = fakeFetch(500, "down");

  it("never invokes runner for local, npx, unknown, or dry-run installs", () => {
    const runner = vi.fn<CommandRunner>(() => ({ status: 0, stdout: "", stderr: "" }));
    expect(applyUpdate({ packageName: pkg.name, installMode: "global-npm", localManager: "npm", dryRun: true }).applied).toBe(false);
    expect(applyUpdate({ packageName: pkg.name, installMode: "global-npm", localManager: "npm", dryRun: true, runner }).applied).toBe(false);
    expect(applyUpdate({ packageName: pkg.name, installMode: "local", localManager: "pnpm", dryRun: false, runner }).applied).toBe(false);
    expect(applyUpdate({ packageName: pkg.name, installMode: "npx", localManager: "npm", dryRun: false, runner }).applied).toBe(false);
    expect(applyUpdate({ packageName: pkg.name, installMode: "unknown", localManager: "npm", dryRun: false, runner }).applied).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  it("upgrades global installs when not dry-run and surfaces failures cleanly", () => {
    const okRunner = vi.fn<CommandRunner>(() => ({ status: 0, stdout: "", stderr: "" }));
    const ok = applyUpdate({ packageName: pkg.name, installMode: "global-npm", localManager: "npm", dryRun: false, runner: okRunner, platform: "linux" });
    expect(ok.applied).toBe(true);
    expect(okRunner).toHaveBeenCalledWith("npm", ["install", "-g", "sovereign-pdf-extract@latest"]);

    const failWithStderr = applyUpdate({
      packageName: pkg.name,
      installMode: "global-npm",
      localManager: "npm",
      dryRun: false,
      runner: () => ({ status: 1, stdout: "", stderr: "EACCES" }),
      platform: "linux",
    });
    expect(failWithStderr.applied).toBe(false);
    expect(failWithStderr.error).toContain("EACCES");

    const failNoStderr = applyUpdate({
      packageName: pkg.name,
      installMode: "global-npm",
      localManager: "npm",
      dryRun: false,
      runner: () => ({ status: 2, stdout: "", stderr: "" }),
      platform: "linux",
    });
    expect(failNoStderr.error).toContain("exit code 2");
  });

  it("handles --help, unknown flags, and --dry-run without --apply", async () => {
    const h = makeIo();
    expect(await handleUpdateCommand("check-update", ["--help"], { pkg, io: h.io })).toBe(0);
    expect(h.stdout()).toContain("--apply");

    const u = makeIo();
    expect(await handleUpdateCommand("update", ["--bogus"], { pkg, io: u.io })).toBe(2);
    expect(u.stderr()).toContain("Unknown option");

    const d = makeIo();
    expect(await handleUpdateCommand("check-update", ["--dry-run"], { pkg, io: d.io })).toBe(2);
    expect(d.stderr()).toContain("--dry-run requires --apply");
  });

  it("runs plain check-update and JSON check-update without applying", async () => {
    const plain = makeIo();
    expect(await handleUpdateCommand("check-update", [], { pkg, io: plain.io, options: { fetcher: sameFetch } })).toBe(0);
    expect(plain.stdout()).toContain("up to date");

    const err = makeIo();
    expect(await handleUpdateCommand("check-update", [], { pkg, io: err.io, options: { fetcher: errFetch } })).toBe(2);
    expect(err.stderr().length).toBeGreaterThan(0);

    const json = makeIo();
    expect(await handleUpdateCommand("check-update", ["--json"], { pkg, io: json.io, options: { fetcher: errFetch } })).toBe(2);
    expect((JSON.parse(json.stdout()) as { status?: string }).status).toBe("error");
  });

  it("handles update and check-update --apply for global, dry-run, local, and error paths", async () => {
    const runner = vi.fn<CommandRunner>(() => ({ status: 0, stdout: "", stderr: "" }));
    const globalPath = "/usr/local/lib/node_modules/sovereign-pdf-extract/dist/bin.js";

    const dryDefault = makeIo();
    expect(await handleUpdateCommand("update", ["--dry-run"], { pkg, io: dryDefault.io, options: { fetcher: newerFetch } })).toBe(0);
    expect(dryDefault.stdout()).toContain("Dry run: would run:");

    const dry = makeIo();
    expect(await handleUpdateCommand("update", ["--dry-run"], { pkg, io: dry.io, options: { fetcher: newerFetch, scriptPath: globalPath, commandRunner: runner } })).toBe(0);
    expect(dry.stdout()).toContain("Dry run: would run: npm install -g sovereign-pdf-extract@latest");
    expect(runner).not.toHaveBeenCalled();

    const applied = makeIo();
    expect(await handleUpdateCommand("check-update", ["--apply"], { pkg, io: applied.io, options: { fetcher: newerFetch, scriptPath: globalPath, commandRunner: runner } })).toBe(0);
    expect(applied.stdout()).toContain("Updated with: npm install -g sovereign-pdf-extract@latest");
    expect(runner).toHaveBeenCalledTimes(1);

    const appliedJson = makeIo();
    expect(await handleUpdateCommand("update", ["--json"], { pkg, io: appliedJson.io, options: { fetcher: newerFetch, scriptPath: globalPath, commandRunner: runner } })).toBe(0);
    expect((JSON.parse(appliedJson.stdout()) as { update?: { applied?: boolean } }).update?.applied).toBe(true);

    const local = makeIo();
    expect(await handleUpdateCommand("update", [], { pkg, io: local.io, options: { fetcher: newerFetch, scriptPath: "/home/u/.npm/_npx/1/node_modules/sovereign-pdf-extract/dist/bin.js", commandRunner: runner } })).toBe(0);
    expect(local.stdout()).toContain("This install is not modified automatically");

    const failRunner: CommandRunner = () => ({ status: 1, stdout: "", stderr: "permission denied" });
    const failPlain = makeIo();
    expect(await handleUpdateCommand("update", [], { pkg, io: failPlain.io, options: { fetcher: newerFetch, scriptPath: globalPath, commandRunner: failRunner } })).toBe(1);
    expect(failPlain.stderr()).toContain("Update failed:");

    const failJson = makeIo();
    expect(await handleUpdateCommand("update", ["--json"], { pkg, io: failJson.io, options: { fetcher: newerFetch, scriptPath: globalPath, commandRunner: failRunner } })).toBe(1);
    expect((JSON.parse(failJson.stdout()) as { update?: { error?: string } }).update?.error).toContain("permission denied");
  });
});
