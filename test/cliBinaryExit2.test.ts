import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = path.join(root, "dist", "feedbackBin.js");

function newestSourceMs(dir: string): number {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => statSync(path.join(entry.parentPath, entry.name)).mtimeMs)
    .reduce((a, b) => Math.max(a, b), 0);
}

function buildCliIfStale(): void {
  if (existsSync(bin) && statSync(bin).mtimeMs >= newestSourceMs(path.join(root, "src"))) return;
  const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: root, stdio: "ignore" });
}

function runBin(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, CI: "1" },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("built CLI fails closed with exit 2", () => {
  beforeAll(() => {
    buildCliIfStale();
  }, 120_000);

  it.each(["--bogus", "-Z", "--unknown=1"])("rejects top-level %s", (flag) => {
    const result = runBin([flag]);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Unknown command:/);
    expect(result.stdout).toBe("");
  });

  it.each([
    ["extract", "--bogus"],
    ["feedback", "--bogus"],
    ["check-update", "--bogus"],
    ["whats-new", "--bogus"],
    ["update", "--bogus"],
    ["extract", "-Z"],
    ["check-update", "-Z"],
  ])("rejects %s %s", (command, flag) => {
    const result = runBin([command, flag]);
    expect(result.status).toBe(2);
    expect(result.stderr.toLowerCase()).toMatch(/unknown/);
  });

  it("rejects an invalid subcommand", () => {
    const result = runBin(["frobnicate"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unknown command: frobnicate");
  });

  it.each([
    ["extract", "--ocr"],
    ["extract", "doc.pdf", "--pages"],
    ["check-update", "--changelog"],
    ["check-update", "--manifest"],
    ["whats-new", "--state"],
  ])("rejects missing option value for %s %s", (...args) => {
    const result = runBin(args);
    expect(result.status).toBe(2);
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it("prints a local changelog delta without contacting the network", () => {
    const result = runBin(["check-update", "--from", "0.1.0", "--to", "0.2.0"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Features:");
    expect(result.stdout).toContain("Bug fixes:");
    expect(result.stdout).toContain("Tax-law updates:");
  });

  it("refuses a vault state path and a file-as-parent state path", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cli-exit2-"));
    try {
      const vault = runBin(["whats-new", "--state", path.join(dir, "vault", "seen.json")]);
      expect(vault.status).toBe(2);
      expect(vault.stderr.toLowerCase()).toMatch(/vault|secret/);
      const parent = path.join(dir, "not-a-dir");
      writeFileSync(parent, "x");
      const nested = runBin(["whats-new", "--state", path.join(parent, "seen.json"), "--dismiss"]);
      expect(nested.status).toBe(2);
      expect(nested.stderr.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
