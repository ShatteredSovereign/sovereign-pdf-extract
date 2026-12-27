import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  CHECK_UPDATE_FAILED,
  checkForUpdate,
  compareSemVer,
  formatCheckUpdate,
  parseSemVer,
  registryLatestUrl,
  runCheckUpdate,
} from "../src/checkUpdate.js";
import { cliMain } from "../src/cliMain.js";
import { realProcess } from "../src/feedbackSystem.js";
import type { CheckUpdateIo, RegistryFetcher, RegistryRequest } from "../src/checkUpdate.js";

const pkg = { name: "sovereign-pdf-extract", version: "1.2.3" };

interface Call {
  url: string;
  init: RegistryRequest;
}

/** A fetcher that answers with one canned response and records every call. */
function answering(status: number, body: string): { fetcher: RegistryFetcher; calls: Call[] } {
  const calls: Call[] = [];
  const fetcher: RegistryFetcher = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve({ status, text: () => Promise.resolve(body) });
  };
  return { fetcher, calls };
}

function manifest(version: unknown): string {
  return JSON.stringify({ name: pkg.name, version });
}

function capture(): { io: CheckUpdateIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (t) => out.push(t), err: (t) => err.push(t) }, out, err };
}

function order(a: string, b: string): number {
  const left = parseSemVer(a);
  const right = parseSemVer(b);
  if (left === undefined || right === undefined) throw new Error("bad test version");
  return Math.sign(compareSemVer(left, right));
}

describe("parseSemVer", () => {
  it.each(["0.0.0", "1.2.3", "1.2.3-alpha", "1.2.3-alpha.1", "1.2.3-0.3.7", "1.2.3-x.7.z.92", "1.2.3+build.5", "1.2.3-rc.1+build"])("accepts %s", (v) => {
    expect(parseSemVer(v)?.major).toMatch(/^[0-9]+$/);
  });

  it.each([
    "", "1", "1.2", "1.2.3.4", "v1.2.3", "01.2.3", "1.02.3", "1.2.03", "1.2.3-", "1.2.3+", "1.2.3-alpha..1",
    "1.2.3-01", "1.2.3-a_b", "1.2.3+bad_build", "1.2.3 ", " 1.2.3", "1.2.x", "-1.2.3", "1.2.3-" + "a".repeat(300),
  ])("rejects %j", (v) => {
    expect(parseSemVer(v)).toBeUndefined();
  });
});

describe("compareSemVer", () => {
  // The precedence examples from semver.org, section 11.
  const chain = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
  it("orders the semver.org precedence chain", () => {
    for (let i = 0; i < chain.length - 1; i += 1) {
      expect(order(chain[i]!, chain[i + 1]!)).toBe(-1);
      expect(order(chain[i + 1]!, chain[i]!)).toBe(1);
    }
  });

  it.each([
    ["1.0.0", "1.0.0", 0],
    ["1.0.0+a", "1.0.0+b", 0],
    ["2.0.0", "1.9.9", 1],
    ["1.2.0", "1.1.9", 1],
    ["1.0.2", "1.0.1", 1],
    ["1.0.0-beta.2", "1.0.0-beta.11", -1],
    ["1.0.0-1", "1.0.0-a", -1],
    ["1.0.0-alpha.1", "1.0.0-alpha", 1],
    ["9007199254740993.0.0", "9007199254740992.0.0", 1],
    ["1.0.0-9007199254740993", "1.0.0-9007199254740992", 1],
    ["1.0.0-99", "1.0.0-100", -1],
    ["1.0.0-alpha", "1.0.0-alpha", 0],
  ])("compares %s and %s as %i", (a, b, expected) => {
    expect(order(a, b)).toBe(expected);
  });
});

describe("registryLatestUrl", () => {
  it("uses the public registry over HTTPS", () => {
    expect(registryLatestUrl("sovereign-pdf-extract")).toBe("https://registry.npmjs.org/sovereign-pdf-extract/latest");
    expect(registryLatestUrl("@scope/name")).toBe("https://registry.npmjs.org/@scope%2Fname/latest");
  });
});

describe("checkForUpdate", () => {
  it("reports up to date when versions match, with one GET to the registry", async () => {
    const { fetcher, calls } = answering(200, manifest("1.2.3"));
    expect(await checkForUpdate(pkg, { fetcher })).toEqual({
      package: pkg.name, currentVersion: "1.2.3", latestVersion: "1.2.3", updateAvailable: false, status: "up-to-date",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://registry.npmjs.org/sovereign-pdf-extract/latest");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.redirect).toBe("error");
  });

  it.each([
    ["1.2.4", "patch"],
    ["1.3.0", "minor"],
    ["2.0.0", "major"],
    ["1.2.4-rc.1", "newer prerelease"],
  ])("reports an update for a newer %s (%s)", async (latest) => {
    const { fetcher } = answering(200, manifest(latest));
    expect(await checkForUpdate(pkg, { fetcher })).toEqual({
      package: pkg.name, currentVersion: "1.2.3", latestVersion: latest, updateAvailable: true, status: "update-available",
      upgradeCommand: "npm install -g sovereign-pdf-extract@latest",
    });
  });

  it("reports an update when the installed version is an older prerelease of the latest", async () => {
    const { fetcher } = answering(200, manifest("2.0.0"));
    const result = await checkForUpdate({ ...pkg, version: "2.0.0-rc.1" }, { fetcher });
    expect(result).toMatchObject({ status: "update-available", updateAvailable: true });
  });

  it.each(["1.2.3-rc.1", "1.0.0", "0.9.0"])("reports up to date when the installed version is newer than latest %s", async (latest) => {
    const { fetcher } = answering(200, manifest(latest));
    expect(await checkForUpdate(pkg, { fetcher })).toMatchObject({ status: "up-to-date", updateAvailable: false, latestVersion: latest });
  });

  it("treats a prerelease latest older than the installed stable as up to date", async () => {
    const { fetcher } = answering(200, manifest("1.2.3-beta.2"));
    expect(await checkForUpdate(pkg, { fetcher })).toMatchObject({ status: "up-to-date" });
  });

  it("reports unpublished on HTTP 404", async () => {
    const { fetcher } = answering(404, "Not Found");
    expect(await checkForUpdate(pkg, { fetcher })).toEqual({
      package: pkg.name, currentVersion: "1.2.3", latestVersion: null, updateAvailable: false, status: "unpublished",
    });
  });

  it.each([429, 500, 503])("reports an error on HTTP %i", async (status) => {
    const { fetcher } = answering(status, "");
    expect(await checkForUpdate(pkg, { fetcher })).toMatchObject({ status: "error", latestVersion: null, error: "the npm registry answered with HTTP " + String(status) });
  });

  it.each(["not json", "", "[]", "null", "42", "{}", '{"version": 3}', '{"version": "latest"}'])("reports an error for an unusable body %j", async (body) => {
    const { fetcher } = answering(200, body);
    expect(await checkForUpdate(pkg, { fetcher })).toMatchObject({ status: "error" });
  });

  it("refuses an oversized response", async () => {
    const { fetcher } = answering(200, '{"version":"1.2.3","pad":"' + "x".repeat(1024 * 1024) + '"}');
    expect(await checkForUpdate(pkg, { fetcher })).toMatchObject({ status: "error", error: "the npm registry response was too large" });
  });

  it("reports a network failure without a stack trace", async () => {
    const fetcher: RegistryFetcher = () => Promise.reject(new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND registry.npmjs.org") }));
    const result = await checkForUpdate(pkg, { fetcher });
    expect(result).toMatchObject({ status: "error", error: "could not reach the npm registry (getaddrinfo ENOTFOUND registry.npmjs.org)" });
  });

  it.each([
    [new Error("plain failure"), "plain failure"],
    [new Error(""), "network error"],
    ["a string", "network error"],
    [new Error("first line\nsecond"), "first line"],
  ])("describes failure %j as %s", async (thrown, expected) => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a fetcher may reject with a non-Error; the check must cope.
    const fetcher: RegistryFetcher = () => new Promise((_resolve, reject) => { reject(thrown); });
    expect(await checkForUpdate(pkg, { fetcher })).toMatchObject({ error: "could not reach the npm registry (" + expected + ")" });
  });

  it("gives up at the time limit", async () => {
    const fetcher: RegistryFetcher = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    const started = Date.now();
    const result = await checkForUpdate(pkg, { fetcher, timeoutMs: 50 });
    expect(result).toMatchObject({ status: "error", error: "the npm registry did not answer within 0.05 seconds" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("does not call the registry when the installed version is not a semantic version", async () => {
    const { fetcher, calls } = answering(200, manifest("1.2.3"));
    expect(await checkForUpdate({ ...pkg, version: "unknown" }, { fetcher })).toMatchObject({ status: "error", error: 'the installed version "unknown" is not a semantic version' });
    expect(calls).toHaveLength(0);
  });

  it.each(["../evil", "Name", "", "a/b", "@scope", "a b"])("does not call the registry for an invalid package name %j", async (name) => {
    const { fetcher, calls } = answering(200, manifest("1.2.3"));
    expect(await checkForUpdate({ ...pkg, name }, { fetcher })).toMatchObject({ status: "error", error: "the package name is not a valid npm package name" });
    expect(calls).toHaveLength(0);
  });

  it("rejects an overlong package name", async () => {
    const { fetcher, calls } = answering(200, manifest("1.2.3"));
    expect(await checkForUpdate({ ...pkg, name: "a".repeat(215) }, { fetcher })).toMatchObject({ status: "error" });
    expect(calls).toHaveLength(0);
  });
});

describe("default fetcher", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the built-in fetch", async () => {
    const spy = vi.fn(() => Promise.resolve(new Response(manifest("1.2.3"), { status: 200 })));
    vi.stubGlobal("fetch", spy);
    expect(await checkForUpdate(pkg)).toMatchObject({ status: "up-to-date" });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("formatCheckUpdate", () => {
  it("says when the installed version is ahead of the registry", () => {
    const text = formatCheckUpdate({ package: "p", currentVersion: "2.0.0", latestVersion: "1.0.0", updateAvailable: false, status: "up-to-date" }).text;
    expect(text).toBe("p 2.0.0 is newer than the npm latest (1.0.0).\n");
  });

  it("handles a missing latest version without throwing", () => {
    expect(formatCheckUpdate({ package: "p", currentVersion: "2.0.0", latestVersion: null, updateAvailable: false, status: "up-to-date" }).text).toContain("up to date");
    expect(formatCheckUpdate({ package: "p", currentVersion: "2.0.0", latestVersion: null, updateAvailable: true, status: "update-available" }).text).toContain("Update available");
    expect(formatCheckUpdate({ package: "p", currentVersion: "2.0.0", latestVersion: null, updateAvailable: false, status: "error" })).toEqual({ text: "Could not check for updates: unknown error.\n", isError: true });
  });
});

describe("runCheckUpdate", () => {
  it("prints a human message and exits 0 when up to date", async () => {
    const { fetcher } = answering(200, manifest("1.2.3"));
    const c = capture();
    expect(await runCheckUpdate([], pkg, c.io, { fetcher })).toBe(0);
    expect(c.out.join("")).toBe("sovereign-pdf-extract 1.2.3 is up to date.\n");
    expect(c.err.join("")).toBe("");
  });

  it("shows current, latest and the upgrade command when an update exists, and exits 0", async () => {
    const { fetcher } = answering(200, manifest("1.3.0"));
    const c = capture();
    expect(await runCheckUpdate([], pkg, c.io, { fetcher })).toBe(0);
    const out = c.out.join("");
    expect(out).toContain("Update available for sovereign-pdf-extract: 1.2.3 -> 1.3.0");
    expect(out).toContain("npm install -g sovereign-pdf-extract@latest");
    expect(out).toContain("Nothing was installed.");
  });

  it("reports unpublished with exit 0", async () => {
    const { fetcher } = answering(404, "Not Found");
    const c = capture();
    expect(await runCheckUpdate([], pkg, c.io, { fetcher })).toBe(0);
    expect(c.out.join("")).toContain("no published version was found on the npm registry");
  });

  it("reports an error on stderr with a non-zero exit and no stack trace", async () => {
    const fetcher: RegistryFetcher = () => Promise.reject(new Error("offline"));
    const c = capture();
    expect(await runCheckUpdate([], pkg, c.io, { fetcher })).toBe(CHECK_UPDATE_FAILED);
    expect(c.err.join("")).toBe("Could not check for updates: could not reach the npm registry (offline).\n");
    expect(c.err.join("")).not.toContain("    at ");
    expect(c.out.join("")).toBe("");
  });

  it.each([
    ["1.2.3", 200],
    ["1.3.0", 200],
    ["", 404],
  ])("--json prints the structured result (latest %j, HTTP %i)", async (latest, status) => {
    const { fetcher } = answering(status, manifest(latest));
    const c = capture();
    expect(await runCheckUpdate(["--json"], pkg, c.io, { fetcher })).toBe(0);
    const parsed = JSON.parse(c.out.join("")) as Record<string, unknown>;
    expect(parsed["package"]).toBe(pkg.name);
    expect(parsed["currentVersion"]).toBe("1.2.3");
    expect(["up-to-date", "update-available", "unpublished"]).toContain(parsed["status"]);
  });

  it("--json prints errors as JSON on stdout with a non-zero exit", async () => {
    const { fetcher } = answering(500, "");
    const c = capture();
    expect(await runCheckUpdate(["--json"], pkg, c.io, { fetcher })).toBe(CHECK_UPDATE_FAILED);
    expect(JSON.parse(c.out.join(""))).toEqual({
      package: pkg.name, currentVersion: "1.2.3", latestVersion: null, updateAvailable: false, status: "error",
      error: "the npm registry answered with HTTP 500",
    });
    expect(c.err.join("")).toBe("");
  });

  it.each([["--help"], ["-h"]])("%s prints help without contacting the registry", async (flag) => {
    const { fetcher, calls } = answering(200, manifest("1.2.3"));
    const c = capture();
    expect(await runCheckUpdate([flag], pkg, c.io, { fetcher })).toBe(0);
    expect(c.out.join("")).toContain("Usage: sovereign-pdf-extract check-update [--json]");
    expect(c.out.join("")).toContain("manual only");
    expect(calls).toHaveLength(0);
  });

  it.each([["--bogus"], ["extra"], ["--json=1"]])("rejects %s with exit 2 and no request", async (arg) => {
    const { fetcher, calls } = answering(200, manifest("1.2.3"));
    const c = capture();
    expect(await runCheckUpdate([arg], pkg, c.io, { fetcher })).toBe(2);
    expect(c.err.join("")).toContain("check-update does not accept");
    expect(c.err.join("")).toContain("Usage:");
    expect(calls).toHaveLength(0);
  });
});

describe("no automatic network use", () => {
  beforeAll(() => {
    // The child-process test runs the built CLI, so build it from the current sources first.
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const tsc = path.join(rootDir, "node_modules", "typescript", "bin", "tsc");
    execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: rootDir, stdio: "ignore" });
  }, 120_000);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("only checkUpdate.ts calls fetch", () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts")) files.push(full);
      }
    };
    walk(path.join(root, "src"));
    const callers = files.filter((f) => /\bfetch\s*\(/.test(readFileSync(f, "utf8"))).map((f) => path.relative(root, f).replaceAll("\\", "/"));
    expect(callers).toEqual(["src/checkUpdate.ts"]);
  });

  it("normal CLI commands never call fetch, and update calls it once", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guardrails-fetch-"));
    try {
      const log = path.join(dir, "calls.txt");
      const preload = path.join(dir, "record-fetch.mjs");
      // Replaces fetch in the child process before the CLI loads, and records every call.
      writeFileSync(preload, [
        'import { appendFileSync } from "node:fs";',
        'globalThis.fetch = (url) => {',
        '  appendFileSync(process.env.FETCH_LOG, String(url) + String.fromCharCode(10));',
        '  return Promise.resolve(new Response(JSON.stringify({ version: "9.9.9" }), { status: 200 }));',
        '};',
        '',
      ].join("\n"));
      const bin = path.join(root, "dist", "feedbackBin.js");
      const runBin = (args: string[]): { status: number | null; stdout: string } => {
        const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, bin, ...args], {
          cwd: root, encoding: "utf8", env: { ...process.env, FETCH_LOG: log },
        });
        return { status: result.status, stdout: result.stdout };
      };
      const calls = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter((l) => l !== "") : []);
      for (const args of [["--help"], [], ["--version"], ["extract", "--help"], ["feedback", "--help"], ["frobnicate"], ["check-update"], ["check-update", "--help"], ["whats-new", "--help"]]) {
        runBin(args);
      }
      expect(calls()).toEqual([]);
      const checked = runBin(["update", "--json", "--dry-run"]);
      expect(checked.status).toBe(0);
      expect(calls()).toEqual(["https://registry.npmjs.org/sovereign-pdf-extract/latest"]);
      expect(JSON.parse(checked.stdout)).toMatchObject({ latestVersion: "9.9.9", status: "update-available" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cliMain dispatch", () => {
  const proc = realProcess();
  async function main(argv: string[], fetcher: RegistryFetcher): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await cliMain(argv, pkg, { out: (t) => out.push(t), err: (t) => err.push(t) }, { proc, update: { fetcher } });
    return { code, out: out.join(""), err: err.join("") };
  }

  it("routes check-update to the local changelog and never fetches", async () => {
    const { fetcher, calls } = answering(200, manifest("1.2.3"));
    const result = await main(["check-update", "--from", "0.1.0", "--to", "0.2.0"], fetcher);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Features:");
    expect(result.out).toContain("Bug fixes:");
    expect(result.out).toContain("Tax-law updates:");
    expect(calls).toHaveLength(0);
  });

  it("routes check-update --json without contacting the registry", async () => {
    const { fetcher, calls } = answering(503, "");
    const result = await main(["check-update", "--json", "--from", "0.2.0"], fetcher);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ currentVersion: "0.2.0" });
    expect(calls).toHaveLength(0);
  });

  it("lists check-update in the top-level help", async () => {
    const { fetcher, calls } = answering(200, manifest("1.2.3"));
    const result = await main(["--help"], fetcher);
    expect(result.out).toContain("check-update [--changelog <file>] [--manifest <file>] [--json]");
    expect(result.out).toContain("whats-new --state <file>");
    expect(calls).toHaveLength(0);
  });

  it("does not contact the registry for extract, feedback, version or unknown commands", async () => {
    const { fetcher, calls } = answering(200, manifest("1.2.3"));
    for (const argv of [[], ["--version"], ["feedback", "--help"], ["extract", "--help"], ["frobnicate"]]) await main(argv, fetcher);
    expect(calls).toHaveLength(0);
  });
});
