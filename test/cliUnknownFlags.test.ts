import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { cliMain } from "../src/cliMain.js";
import { parseExtractArgs } from "../src/cliArgs.js";
import { handleUpdateCommand } from "../src/updateCommand.js";
import { runChangelogUpdate } from "../src/changelogUpdateCli.js";
import { runWhatsNew } from "../src/whatsNewCli.js";
import type { FeedbackProcess } from "../src/feedbackSystem.js";

const pkg = { name: "sovereign-pdf-extract", version: "0.2.0" };

function makeIo(): {
  out: (t: string) => void;
  err: (t: string) => void;
  stdout: () => string;
  stderr: () => string;
} {
  let o = "";
  let e = "";
  return {
    out: (t: string): void => {
      o += t;
    },
    err: (t: string): void => {
      e += t;
    },
    stdout: (): string => o,
    stderr: (): string => e,
  };
}

function makeFakeProc(): { proc: FeedbackProcess; stderr: () => string } {
  let err = "";
  const proc = {
    stdin: new PassThrough(),
    stdout: { isTTY: false, write: (): boolean => true },
    stderr: {
      isTTY: false,
      write: (chunk: string): boolean => {
        err += chunk;
        return true;
      },
    },
    env: {},
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    home: "/tmp",
    cwd: "/tmp",
    spawn: (): never => {
      throw new Error("not used");
    },
  } as unknown as FeedbackProcess;
  return { proc, stderr: (): string => err };
}

const UNKNOWN_FLAGS = ["--bogus", "-Z", "--unknown=1"] as const;

describe("unknown CLI flags fail closed", () => {
  it.each(UNKNOWN_FLAGS)("rejects extract flag %s with exit 2", (flag) => {
    const parsed = parseExtractArgs(["doc.pdf", flag]);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain("Unknown option");
  });

  it.each(UNKNOWN_FLAGS)("rejects top-level %s with a stderr error and exit 2", async (flag) => {
    const io = makeIo();
    expect(await cliMain([flag], pkg, io, makeFakeProc().proc)).toBe(2);
    expect(io.stderr()).toContain("Unknown command:");
    expect(io.stdout()).toBe("");
  });

  it.each(UNKNOWN_FLAGS)("rejects --help %s instead of ignoring the extra flag", async (flag) => {
    const io = makeIo();
    expect(await cliMain(["--help", flag], pkg, io, makeFakeProc().proc)).toBe(2);
    expect(io.stderr()).toContain("Unknown option:");
    expect(io.stdout()).toBe("");
  });

  it.each(UNKNOWN_FLAGS)("rejects --version %s instead of ignoring the extra flag", async (flag) => {
    const io = makeIo();
    expect(await cliMain(["--version", flag], pkg, io, makeFakeProc().proc)).toBe(2);
    expect(io.stderr()).toContain("Unknown option:");
    expect(io.stdout()).toBe("");
  });

  it.each(UNKNOWN_FLAGS)("rejects extract --help %s", async (flag) => {
    const io = makeIo();
    expect(await cliMain(["extract", "--help", flag], pkg, io, makeFakeProc().proc)).toBe(2);
    expect(io.stderr()).toContain("Unknown option:");
  });

  it.each(UNKNOWN_FLAGS)("rejects feedback %s", async (flag) => {
    const io = makeIo();
    const fake = makeFakeProc();
    expect(await cliMain(["feedback", flag], pkg, io, fake.proc)).toBe(2);
    expect(fake.stderr()).toMatch(/Unknown|unknown/);
  });

  it.each(UNKNOWN_FLAGS)("rejects feedback --help %s", async (flag) => {
    const io = makeIo();
    const fake = makeFakeProc();
    expect(await cliMain(["feedback", "--help", flag], pkg, io, fake.proc)).toBe(2);
    expect(fake.stderr()).toMatch(/Unknown|unknown/);
  });

  it.each(UNKNOWN_FLAGS)("rejects check-update %s and update %s through cliMain", async (flag) => {
    const check = makeIo();
    expect(await cliMain(["check-update", flag], pkg, check, makeFakeProc().proc)).toBe(2);
    expect(check.stderr()).toContain("Unknown option");
    const update = makeIo();
    expect(await cliMain(["update", flag], pkg, update, makeFakeProc().proc)).toBe(2);
    expect(update.stderr()).toContain("Unknown option");
  });

  it.each(UNKNOWN_FLAGS)("rejects check-update %s, whats-new %s and update %s", async (flag) => {
    const check = makeIo();
    expect(runChangelogUpdate([flag], pkg, check)).toBe(2);
    expect(check.stderr()).toContain("Unknown option");
    const news = makeIo();
    expect(runWhatsNew([flag], pkg, news)).toBe(2);
    expect(news.stderr()).toContain("Unknown option");
    const update = makeIo();
    expect(await handleUpdateCommand("update", [flag], { pkg, io: update })).toBe(2);
    expect(update.stderr()).toContain("Unknown option");
  });

  it.each(UNKNOWN_FLAGS)("rejects check-update --help %s and update --help %s", async (flag) => {
    const check = makeIo();
    expect(runChangelogUpdate(["--help", flag], pkg, check)).toBe(2);
    expect(check.stderr()).toContain("Unknown option");
    expect(check.stdout()).toBe("");
    const update = makeIo();
    expect(await handleUpdateCommand("update", ["-h", flag], { pkg, io: update })).toBe(2);
    expect(update.stderr()).toContain("Unknown option");
    expect(update.stdout()).toBe("");
  });

  it("rejects missing option values with exit 2", () => {
    const check = makeIo();
    expect(runChangelogUpdate(["--changelog"], pkg, check)).toBe(2);
    expect(check.stderr()).toContain("requires a value");
    const news = makeIo();
    expect(runWhatsNew(["--state"], pkg, news)).toBe(2);
    expect(news.stderr()).toContain("requires a value");
  });
});
