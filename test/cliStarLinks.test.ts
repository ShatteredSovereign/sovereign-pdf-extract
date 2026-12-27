/**
 * Star/Feedback links on the command line: shown for a person at a terminal,
 * and silent everywhere else (CI, pipes, JSON/SARIF, programmatic callers).
 * Process-level tests build the package first and run the real command line.
 */
import { beforeAll as before, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ISSUES_URL,
  processTerminalFacts,
  REPOSITORY_URL,
  showStarLinks,
  STAR_LINKS_FEEDBACK,
  STAR_LINKS_HELP,
  type TerminalFacts,
} from "../src/cliStarLinks.js";
import { feedbackUsage, FEEDBACK_OK, FEEDBACK_USAGE_ERROR, runFeedback } from "../src/feedbackCli.js";
import type { FeedbackIo, FeedbackRuntime } from "../src/feedbackCli.js";
import { cliMain, mainUsage } from "../src/cliMain.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CI_NAMES = ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "BUILD_NUMBER", "TF_BUILD"];
const LINK_MARKS = ["Star it on GitHub", "a star helps others find it"];
const DRAFT = ["feedback", "--bug", "--title", "T", "--message", "M", "--no-open"];

const person: TerminalFacts = { stdoutIsTty: true, stdinIsTty: true, env: {}, argv: ["--help"] };

describe("showStarLinks", () => {
  it("is true only for a person at a terminal outside CI", () => {
    expect(showStarLinks(person)).toBe(true);
  });

  it("is false when stdout is piped or stdin is not a terminal", () => {
    expect(showStarLinks({ ...person, stdoutIsTty: false })).toBe(false);
    expect(showStarLinks({ ...person, stdinIsTty: false })).toBe(false);
  });

  it("is false when any CI variable is set", () => {
    for (const name of CI_NAMES) {
      expect(showStarLinks({ ...person, env: { [name]: "true" } })).toBe(false);
      expect(showStarLinks({ ...person, env: { [name]: "1" } })).toBe(false);
    }
  });

  it("ignores a CI value that is empty, false or 0", () => {
    for (const value of ["", "false", "FALSE", "0"]) {
      expect(showStarLinks({ ...person, env: { CI: value } })).toBe(true);
    }
  });

  it("is false for machine-readable output", () => {
    const machine = [["--json"], ["--json=true"], ["--format", "json"], ["--format=json"], ["--format", "sarif"], ["--format=sarif"], ["scan", "--json"]];
    for (const argv of machine) expect(showStarLinks({ ...person, argv })).toBe(false);
  });

  it("allows --format text and a trailing --format with no value", () => {
    expect(showStarLinks({ ...person, argv: ["--help", "--format", "text"] })).toBe(true);
    expect(showStarLinks({ ...person, argv: ["--help", "--format"] })).toBe(true);
    expect(showStarLinks({ ...person, argv: ["--help", "--format=text"] })).toBe(true);
  });

  it("reads the running process without throwing", () => {
    const facts = processTerminalFacts(["--help"]);
    expect(typeof facts.stdoutIsTty).toBe("boolean");
    expect([true, false]).toContain(showStarLinks(facts));
  });

  it("reports a terminal only when the stream says isTTY is true", () => {
    const out = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const inp = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    try {
      for (const [value, expected] of [[true, true], [undefined, false]] as const) {
        Object.defineProperty(process.stdout, "isTTY", { value, configurable: true });
        Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
        const facts = processTerminalFacts([]);
        expect(facts.stdoutIsTty).toBe(expected);
        expect(facts.stdinIsTty).toBe(expected);
      }
    } finally {
      if (out !== undefined) Object.defineProperty(process.stdout, "isTTY", out);
      if (inp !== undefined) Object.defineProperty(process.stdin, "isTTY", inp);
    }
  });

  it("names the repository and the issues page", () => {
    expect(REPOSITORY_URL).toBe("https://github.com/ShatteredSovereign/sovereign-pdf-extract");
    expect(ISSUES_URL).toBe(REPOSITORY_URL + "/issues");
    expect(STAR_LINKS_HELP).toContain(REPOSITORY_URL);
    expect(STAR_LINKS_HELP).toContain(ISSUES_URL);
    expect(STAR_LINKS_HELP).toContain("Star it on GitHub: ");
    expect(STAR_LINKS_HELP).toContain("Send feedback:");
    expect(STAR_LINKS_FEEDBACK).toContain(REPOSITORY_URL);
  });
});

describe("library import", () => {
  before(() => {
    if (buildIsCurrent()) return;
    buildPackages();
  }, 120_000);

  it("prints nothing when the library is imported", () => {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", "await import(" + JSON.stringify(pathToFileURL(path.join(root, "dist", "index.js")).href) + ")"], { encoding: "utf8", cwd: root });
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toBe("");
  });
});


function cleanEnv(env: Record<string, string>): Record<string, string | undefined> {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !CI_NAMES.includes(name)));
  return { ...clean, ...env };
}

/** Build both packages with the local TypeScript compiler through process.execPath. */
function buildPackages(): void {
  const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: root, stdio: "ignore" });
  execFileSync(process.execPath, [tsc, "-p", path.join("packages", "ocr-tesseract", "tsconfig.build.json")], { cwd: root, stdio: "ignore" });
}

/** True when dist/ exists and is at least as new as every file under src/ and packages/. */
function buildIsCurrent(): boolean {
  const built = path.join(root, "dist", "feedbackBin.js");
  const companion = path.join(root, "packages", "ocr-tesseract", "dist", "index.js");
  if (!existsSync(built) || !existsSync(companion)) return false;
  const builtAt = Math.min(statSync(built).mtimeMs, statSync(companion).mtimeMs);
  const newestSource = (dir: string): number =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => statSync(path.join(entry.parentPath, entry.name)).mtimeMs)
      .reduce((a, b) => Math.max(a, b), 0);
  return builtAt >= Math.max(newestSource(path.join(root, "src")), newestSource(path.join(root, "packages", "ocr-tesseract", "src")));
}

describe("command-line process output", () => {
  const cli = path.join(root, "dist/feedbackBin.js");

  // `npm ci` and `npm run verify` build dist/ before the tests run, so the build is
  // reused when it is newer than every source file. Rebuilding both packages inside
  // the default 10 s hook timeout could fail on a slow or busy machine (Windows CI).
  before(() => {
    if (buildIsCurrent()) return;
    buildPackages();
  }, 120_000);

  // spawnSync pipes stdout and stdin, so these are the non-TTY cases.
  function run(args: string[], env: Record<string, string> = {}): { stdout: string; stderr: string; status: number | null } {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: cleanEnv(env), input: "", cwd: root });
    return { stdout: result.stdout, stderr: result.stderr, status: result.status };
  }

  const piped: string[][] = [["--help"], ["-h"], [], ["feedback","--help"], DRAFT, ["--version"], ["bogus"], ["extract","--help"]];
  for (const args of piped) {
    it("piped " + JSON.stringify(args) + " prints no Star/Feedback links", () => {
      const r = run(args);
      for (const mark of LINK_MARKS) expect(r.stdout + r.stderr).not.toContain(mark);
    });
  }

  it("CI=true piped output prints no links", () => {
    for (const args of [["--help"], ["-h"], [], ["feedback", "--help"], DRAFT]) {
      const r = run(args, { CI: "true" });
      for (const mark of LINK_MARKS) expect(r.stdout + r.stderr).not.toContain(mark);
    }
  });

  describe.skipIf(process.platform === "win32")("in a pseudo-terminal (Linux and macOS)", () => {
    /**
     * Run the command line with a pseudo-terminal on its stdin and stdout.
     * util-linux script (Linux) takes the command with -c; BSD script (macOS)
     * takes it as trailing arguments. Output goes to a file rather than through a
     * pipe, so script sees a terminal on its own stdout too.
     */
    function tty(args: string[], env: Record<string, string> = {}): string {
      const dir = mkdtempSync(path.join(tmpdir(), "cli-tty-"));
      const typescript = path.join(dir, "typescript.txt");
      try {
        const quote = (s: string): string => "'" + s.replace(/'/g, "'\\''") + "'";
        const command = [process.execPath, cli, ...args].map(quote).join(" ");
        const scriptArgs =
          process.platform === "darwin" ? ["-q", typescript, "/bin/sh", "-c", command] : ["-qec", command, typescript];
        const result = spawnSync("script", scriptArgs, { encoding: "utf8", env: cleanEnv(env), stdio: ["ignore", "pipe", "pipe"], cwd: root });
        expect(result.error).toBeUndefined();
        return readFileSync(typescript, "utf8").replace(/\r/g, "");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    for (const args of [["--help"],["-h"],[]]) {
      it("shows the links in " + JSON.stringify(args) + " for a person at a terminal", () => {
        const out = tty(args);
        expect(out).toContain("extracts text, layout and review flags");
        expect(out).toContain("Star it on GitHub: " + REPOSITORY_URL);
        expect(out).toContain("Send feedback:");
      });
    }

    it("shows the links in feedback --help for a person at a terminal", () => {
      expect(tty(["feedback", "--help"])).toContain("Star it on GitHub: " + REPOSITORY_URL);
    });

    it("shows the star line after an interactive feedback draft", () => {
      const out = tty(DRAFT);
      expect(out).toContain("nothing has been sent");
      expect(out).toContain("a star helps others find it: " + REPOSITORY_URL);
    });

    it("stays silent in a terminal for CI variables, JSON output, usage errors and normal commands", () => {
      const silent: [string[], Record<string, string>][] = [
        [["--help"], { CI: "true" }],
        [["feedback", "--help"], { GITHUB_ACTIONS: "true" }],
        [DRAFT, { TF_BUILD: "True" }],
        [["--help", "--json"], {}],
        [["feedback", "--help", "--format", "json"], {}],
        [["bogus"], {}],
        [["--version"], {}],
        [["extract", "--help"], {}],
      ];
      for (const [args, env] of silent) {
        const out = tty(args, env);
        for (const mark of LINK_MARKS) expect(out).not.toContain(mark);
      }
    });
  });
});

const pkg = { name: "sovereign-pdf-extract", version: "0.0.0-test" };
const fakeProc = {
  stdin: Object.assign(new (await import("node:stream")).PassThrough(), { isTTY: false }),
  stdout: new (await import("node:stream")).PassThrough(),
  stderr: new (await import("node:stream")).PassThrough(),
  platform: "linux",
  spawn: (() => { throw new Error("no spawn"); }) as never,
};

async function topLevel(argv: string[], facts: TerminalFacts): Promise<{ out: string[]; err: string[]; code: number }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await cliMain(argv, pkg, { out: (t) => out.push(t), err: (t) => err.push(t) }, { proc: fakeProc, terminal: () => facts });
  return { out, err, code };
}

describe("cliMain top-level help", () => {
  it("adds the links for a person at a terminal", async () => {
    for (const argv of [["--help"], ["-h"], []]) {
      const r = await topLevel(argv, person);
      expect(r.code).toBe(0);
      expect(r.out).toEqual([mainUsage(pkg) + STAR_LINKS_HELP + "\n"]);
    }
  });

  it("prints exactly the old help when the links are not allowed", async () => {
    for (const change of [{ stdoutIsTty: false }, { stdinIsTty: false }, { env: { CI: "true" } }, { argv: ["--help", "--json"] }]) {
      const r = await topLevel(["--help"], { ...person, ...change });
      expect(r.out).toEqual([mainUsage(pkg)]);
    }
  });

  it("never adds links to an unknown command, --version or extract output", async () => {
    const unknown = await topLevel(["bogus"], person);
    expect(unknown.code).toBe(2);
    expect(unknown.err.join("")).toContain("Unknown command: bogus");
    expect(unknown.err.join("")).toContain(mainUsage(pkg));
    expect(unknown.err.join("")).not.toContain("Star it on GitHub");
    const version = await topLevel(["--version"], person);
    expect(version.out.join("")).not.toContain("Star it on GitHub");
    const extractHelp = await topLevel(["extract", "--help"], person);
    expect(extractHelp.out.join("") + extractHelp.err.join("")).not.toContain("Star it on GitHub");
  });
});

function feedbackHarness(starLinks: boolean | undefined): { io: FeedbackIo; runtime: FeedbackRuntime; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: FeedbackIo = {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    interactive: true,
    ask: () => Promise.resolve(""),
    ...(starLinks === undefined ? {} : { starLinks }),
  };
  const runtime: FeedbackRuntime = {
    pkg: { name: "sovereign-example", version: "1.2.3" },
    readFile: () => "",
    writeFile: () => undefined,
    openUrl: () => Promise.resolve(true),
    runGh: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
  };
  return { io, runtime, out, err };
}

describe("feedback command links", () => {
  it("adds the links to feedback --help only when allowed", async () => {
    const on = feedbackHarness(true);
    expect(await runFeedback(["--help"], on.io, on.runtime, "npx example")).toBe(FEEDBACK_OK);
    expect(on.out.join("")).toBe(feedbackUsage("npx example") + STAR_LINKS_HELP + "\n");
    for (const flag of [false, undefined]) {
      const off = feedbackHarness(flag);
      await runFeedback(["--help"], off.io, off.runtime, "npx example");
      expect(off.out.join("")).toBe(feedbackUsage("npx example"));
    }
  });

  it("adds one star line after a draft only when allowed", async () => {
    const on = feedbackHarness(true);
    expect(await runFeedback(DRAFT.slice(1), on.io, on.runtime)).toBe(FEEDBACK_OK);
    expect(on.out.join("").endsWith(STAR_LINKS_FEEDBACK)).toBe(true);

    const off = feedbackHarness(undefined);
    await runFeedback(DRAFT.slice(1), off.io, off.runtime);
    expect(off.out.join("")).not.toContain("a star helps others find it");
    expect(off.out.join("") + STAR_LINKS_FEEDBACK).toBe(on.out.join(""));
  });

  it("adds nothing to feedback usage errors", async () => {
    const bad = feedbackHarness(true);
    expect(await runFeedback(["--bogus"], bad.io, bad.runtime)).toBe(FEEDBACK_USAGE_ERROR);
    expect(bad.err.join("")).not.toContain("Star it on GitHub");
    const missing = feedbackHarness(true);
    expect(await runFeedback([], { ...missing.io, interactive: false }, missing.runtime)).toBe(FEEDBACK_USAGE_ERROR);
    expect(missing.out.join("") + missing.err.join("")).not.toContain("Star it on GitHub");
  });
});
