import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { feedbackMain, openCommand, openInBrowser, readFileStart, realProcess, runGhTool, terminalIo } from "../src/feedbackSystem.js";
import type { FeedbackProcess, SpawnedProcess, SpawnFn } from "../src/feedbackSystem.js";

interface Call {
  command: string;
  args: readonly string[];
  stdio: string;
  detached: boolean | undefined;
  stdinData: string | undefined;
}

/** A fake child process that finishes with the given outcome. */
function fakeSpawn(outcome: { code?: number | null; error?: boolean; throws?: boolean; stdout?: string; stderr?: string; stdinFails?: boolean }): { spawn: SpawnFn; calls: Call[] } {
  const calls: Call[] = [];
  const spawn: SpawnFn = (command, args, options) => {
    if (outcome.throws === true) throw new Error("spawn failed");
    const call: Call = { command, args, stdio: options.stdio, detached: options.detached, stdinData: undefined };
    calls.push(call);
    const events = new EventEmitter();
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const stdinEvents = new EventEmitter();
    const child: SpawnedProcess = {
      on: (event, listener) => events.on(event, listener),
      stdin: {
        end: (data) => {
          call.stdinData = data;
          if (outcome.stdinFails === true) stdinEvents.emit("error", new Error("EPIPE"));
        },
        on: (event, listener) => stdinEvents.on(event, listener),
      },
      stdout: { on: (event, listener) => stdout.on(event, listener) },
      stderr: { on: (event, listener) => stderr.on(event, listener) },
      unref: () => undefined,
    };
    queueMicrotask(() => {
      if (outcome.stdout !== undefined) stdout.emit("data", Buffer.from(outcome.stdout));
      if (outcome.stderr !== undefined) stderr.emit("data", outcome.stderr);
      if (outcome.error === true) events.emit("error", new Error("ENOENT"));
      else events.emit("close", outcome.code === undefined ? 0 : outcome.code);
    });
    return child;
  };
  return { spawn, calls };
}

describe("openCommand", () => {
  it("picks the opener for each system, passing the link as one argument", () => {
    const url = "https://github.com/a/b/issues/new?x=1&y=2";
    expect(openCommand("darwin", url)).toEqual({ command: "open", args: [url] });
    expect(openCommand("win32", url)).toEqual({ command: "rundll32", args: ["url.dll,FileProtocolHandler", url] });
    expect(openCommand("linux", url)).toEqual({ command: "xdg-open", args: [url] });
    expect(openCommand("freebsd", url).command).toBe("xdg-open");
  });
});

describe("openInBrowser", () => {
  const url = "https://github.com/ShatteredSovereign/x/issues/new?title=a%26b";

  it("starts the opener without a shell and reports success", async () => {
    const { spawn, calls } = fakeSpawn({ code: 0 });
    expect(await openInBrowser(url, "linux", spawn)).toBe(true);
    expect(calls).toEqual([{ command: "xdg-open", args: [url], stdio: "ignore", detached: true, stdinData: undefined }]);
  });

  it("reports failure when the opener is missing, fails or cannot start", async () => {
    expect(await openInBrowser(url, "linux", fakeSpawn({ error: true }).spawn)).toBe(false);
    expect(await openInBrowser(url, "linux", fakeSpawn({ code: 3 }).spawn)).toBe(false);
    expect(await openInBrowser(url, "linux", fakeSpawn({ throws: true }).spawn)).toBe(false);
  });

  it("treats an opener that is still running after the wait as launched, and waits by default", async () => {
    const lingering: SpawnFn = () => ({ on: () => undefined, stdin: null, stdout: null, stderr: null, unref: () => undefined });
    expect(await openInBrowser(url, "linux", lingering, 5)).toBe(true);
    const quick: SpawnFn = () => {
      const events = new EventEmitter();
      queueMicrotask(() => events.emit("close", 0));
      return { on: (event, listener) => events.on(event, listener), stdin: null, stdout: null, stderr: null, unref: () => undefined };
    };
    expect(await openInBrowser(url, "linux", quick)).toBe(true);
  });

  it("keeps the first answer when the opener reports twice, and lets go of the process", async () => {
    let unrefs = 0;
    const twice: SpawnFn = () => {
      const events = new EventEmitter();
      queueMicrotask(() => {
        events.emit("error", new Error("boom"));
        events.emit("close", 0);
      });
      return { on: (event, listener) => events.on(event, listener), stdin: null, stdout: null, stderr: null, unref: (): void => { unrefs += 1; } };
    };
    expect(await openInBrowser(url, "linux", twice)).toBe(false);
    expect(unrefs).toBe(1);
  });

  it("refuses anything that is not a GitHub link", async () => {
    const { spawn, calls } = fakeSpawn({ code: 0 });
    for (const bad of ["http://github.com/x", "https://evil.example/x", "file:///etc/passwd", "--help", "https://github.com.evil.example/"]) {
      expect(await openInBrowser(bad, "linux", spawn)).toBe(false);
    }
    expect(calls).toEqual([]);
  });
});

describe("runGhTool", () => {
  it("collects output and passes standard input", async () => {
    const { spawn, calls } = fakeSpawn({ code: 0, stdout: "https://github.com/x/y/issues/1\n", stderr: "note" });
    expect(await runGhTool(["issue", "create"], "body text", spawn)).toEqual({ code: 0, stdout: "https://github.com/x/y/issues/1\n", stderr: "note" });
    expect(calls[0]).toMatchObject({ command: "gh", args: ["issue", "create"], stdio: "pipe", stdinData: "body text" });
  });

  it("returns a null code when gh cannot start", async () => {
    expect((await runGhTool([], undefined, fakeSpawn({ error: true }).spawn)).code).toBeNull();
    expect((await runGhTool([], undefined, fakeSpawn({ throws: true }).spawn)).code).toBeNull();
  });

  it("treats a process that was killed (no exit code) as not started", async () => {
    expect((await runGhTool([], undefined, fakeSpawn({ code: null }).spawn)).code).toBeNull();
    expect(await openInBrowser("https://github.com/a/b", "linux", fakeSpawn({ code: null }).spawn)).toBe(false);
  });

  it("survives gh closing its input early", async () => {
    expect((await runGhTool([], "x", fakeSpawn({ code: 1, stdinFails: true }).spawn)).code).toBe(1);
  });

  it("works with a process that has no pipes", async () => {
    const bare: SpawnFn = () => {
      const events = new EventEmitter();
      queueMicrotask(() => events.emit("close", 0));
      return { on: (event, listener) => events.on(event, listener), stdin: null, stdout: null, stderr: null, unref: () => undefined };
    };
    expect(await runGhTool([], undefined, bare)).toEqual({ code: 0, stdout: "", stderr: "" });
  });
});

class Sink extends Writable {
  text = "";
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, done: () => void): void {
    this.text += String(chunk);
    done();
  }
}

describe("terminalIo", () => {
  it("reads one line per question, including lines typed ahead", async () => {
    const stdin = new PassThrough();
    const out = new Sink();
    const io = terminalIo(stdin, out, new Sink(), true);
    stdin.write("first\nsecond\n");
    expect(await io.ask("Q1? ")).toBe("first");
    expect(await io.ask("Q2? ")).toBe("second");
    const third = io.ask("Q3? ");
    stdin.write("third\n");
    expect(await third).toBe("third");
    expect(out.text).toBe("Q1? Q2? Q3? ");
    expect(io.interactive).toBe(true);
    io.close();
  });

  it("answers with an empty string once input has ended", async () => {
    const stdin = new PassThrough();
    const io = terminalIo(stdin, new Sink(), new Sink(), false);
    const pending = io.ask("Q? ");
    stdin.end();
    expect(await pending).toBe("");
    expect(await io.ask("again? ")).toBe("");
    expect(io.interactive).toBe(false);
  });

  it("writes output and errors to their own streams", () => {
    const out = new Sink();
    const err = new Sink();
    const io = terminalIo(new PassThrough(), out, err, false);
    io.out("o");
    io.err("e");
    expect([out.text, err.text]).toEqual(["o", "e"]);
    io.close();
  });
});

describe("feedbackMain", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function proc(stdin: PassThrough, spawn: SpawnFn): { proc: FeedbackProcess; out: Sink; err: Sink } {
    const out = new Sink();
    const err = new Sink();
    return { proc: { stdin: Object.assign(stdin, { isTTY: false }), stdout: out, stderr: err, platform: "linux", spawn }, out, err };
  }

  it("runs end to end with real files and a fake browser", async () => {
    const dir = mkdtempSync(join(tmpdir(), "feedback-main-"));
    dirs.push(dir);
    const logFile = join(dir, "error.log");
    const outFile = join(dir, "report.md");
    writeFileSync(logFile, "trace at /home/someone/app.js");
    const { spawn, calls } = fakeSpawn({ code: 0 });
    const p = proc(new PassThrough(), spawn);
    const code = await feedbackMain(["--bug", "--title", "T", "--message", "M", "--error-file", logFile, "--out", outFile], { name: "pkg-x", version: "9.9.9" }, "npx pkg-x", "Tool 1.0", p.proc);
    expect(code).toBe(0);
    expect(p.out.text).toContain("pkg-x@9.9.9");
    expect(p.out.text).toContain("trace at ~/app.js");
    expect(readFileSync(outFile, "utf8")).toContain("Tool 1.0");
    expect(calls[0]?.command).toBe("xdg-open");
  });

  it("reads only the start of a huge attached log, and reports a path that cannot be read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "feedback-start-"));
    dirs.push(dir);
    const big = join(dir, "huge.log");
    writeFileSync(big, "Z".repeat(900_000) + "TAIL-MARKER");
    const start = readFileStart(big);
    expect(start.length).toBe(800_000);
    expect(start).not.toContain("TAIL-MARKER");
    const small = join(dir, "small.log");
    writeFileSync(small, "short log");
    expect(readFileStart(small)).toBe("short log");
    expect(() => readFileStart(dir)).toThrow();
    expect(() => readFileStart(join(dir, "missing.log"))).toThrow();
    const outFile = join(dir, "report.md");
    const p = proc(new PassThrough(), fakeSpawn({ code: 0 }).spawn);
    const code = await feedbackMain(["--bug", "--title", "T", "--message", "M", "--error-file", big, "--out", outFile, "--no-open"], { name: "pkg-x", version: "1" }, "pkg-x", undefined, p.proc);
    expect(code).toBe(0);
    const report = readFileSync(outFile, "utf8");
    expect(report).toContain("Z".repeat(1000));
    expect(report).not.toContain("TAIL-MARKER");
  });

  it("reads an attached log from a pipe such as /dev/stdin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "feedback-pipe-"));
    dirs.push(dir);
    const content = "piped content here\n".repeat(100);
    if (process.platform === "win32") {
      // Windows has no named pipes as files: a plain file still exercises the read loop.
      const file = join(dir, "log.txt");
      writeFileSync(file, content);
      expect(readFileStart(file)).toBe(content);
      return;
    }
    // A named pipe cannot be seeked, which is also true of /dev/stdin when input is piped in.
    const fifo = join(dir, "fifo");
    execFileSync("mkfifo", [fifo]);
    const child = spawn(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], process.argv[2])", fifo, content], { stdio: "ignore" });
    const done = new Promise<void>((resolve) => {
      child.on("close", () => {
        resolve();
      });
    });
    try {
      expect(readFileStart(fifo)).toBe(content);
    } finally {
      await done;
    }
  });




  it("goes through gh with its own spawn", async () => {
    const { spawn, calls } = fakeSpawn({ code: 0, stdout: "https://github.com/x/pkg-x/issues/2" });
    const p = proc(new PassThrough(), spawn);
    const code = await feedbackMain(["--bug", "--title", "T", "--message", "M", "--gh", "--yes"], { name: "pkg-x", version: "1" }, "pkg-x", undefined, p.proc);
    expect(code).toBe(0);
    expect(calls.map((c) => c.command)).toEqual(["gh", "gh"]);
    expect(p.out.text).toContain("Created: https://github.com/x/pkg-x/issues/2");
  });

  it("returns the usage error code for a bad option", async () => {
    const p = proc(new PassThrough(), fakeSpawn({ code: 0 }).spawn);
    expect(await feedbackMain(["--nope"], { name: "p", version: "1" }, "p", undefined, p.proc)).toBe(2);
    expect(p.err.text).toContain("Unknown option");
  });

  it("describes the real process", () => {
    const real = realProcess();
    expect(real.stdin).toBe(process.stdin);
    expect(real.stdout).toBe(process.stdout);
    expect(real.stderr).toBe(process.stderr);
    expect(real.platform).toBe(process.platform);
    expect(typeof real.spawn).toBe("function");
  });
});
