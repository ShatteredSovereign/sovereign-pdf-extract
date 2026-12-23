import { describe, expect, it } from "vitest";
import { feedbackUsage, FEEDBACK_OK, FEEDBACK_USAGE_ERROR, runFeedback } from "../src/feedbackCli.js";
import type { FeedbackIo, FeedbackRuntime, RunResult } from "../src/feedbackCli.js";

interface Harness {
  readonly io: FeedbackIo;
  readonly runtime: FeedbackRuntime;
  readonly out: string[];
  readonly err: string[];
  readonly asked: string[];
  readonly opened: string[];
  readonly gh: { args: readonly string[]; input: string | undefined }[];
  readonly written: Record<string, string>;
}

function harness(options: {
  answers?: string[];
  interactive?: boolean;
  files?: Record<string, string>;
  openResult?: boolean;
  ghResults?: RunResult[];
  failWrite?: boolean;
  editor?: string;
} = {}): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const opened: string[] = [];
  const gh: { args: readonly string[]; input: string | undefined }[] = [];
  const written: Record<string, string> = {};
  const answers = [...(options.answers ?? [])];
  const ghResults = [...(options.ghResults ?? [])];
  const io: FeedbackIo = {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    interactive: options.interactive ?? false,
    ask: (question) => {
      asked.push(question);
      return Promise.resolve(answers.shift() ?? "");
    },
  };
  const runtime: FeedbackRuntime = {
    pkg: { name: "sovereign-example", version: "1.2.3" },
    ...(options.editor === undefined ? {} : { editor: options.editor }),
    readFile: (path) => {
      const text = options.files?.[path];
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    writeFile: (path, text) => {
      if (options.failWrite === true) throw new Error("EACCES");
      written[path] = text;
    },
    openUrl: (url) => {
      opened.push(url);
      return Promise.resolve(options.openResult ?? true);
    },
    runGh: (args, input) => {
      gh.push({ args, input });
      return Promise.resolve(ghResults.shift() ?? { code: 0, stdout: "", stderr: "" });
    },
  };
  return { io, runtime, out, err, asked, opened, gh, written };
}

const ok: RunResult = { code: 0, stdout: "", stderr: "" };
const bugArgs = ["--bug", "--title", "It breaks", "--message", "It broke when I ran it."];
const run = (h: Harness, argv: string[]): Promise<number> => runFeedback(argv, h.io, h.runtime);

describe("feedback command: flags", () => {
  it("prints the draft and the link, and opens the browser", async () => {
    const h = harness();
    expect(await run(h, bugArgs)).toBe(FEEDBACK_OK);
    const text = h.out.join("");
    expect(text).toContain("Draft bug report for ShatteredSovereign/sovereign-example (nothing has been sent):");
    expect(text).toContain("Title: It breaks");
    expect(text).toContain("### What happened?\n\nIt broke when I ran it.");
    expect(text).toContain("https://github.com/ShatteredSovereign/sovereign-example/issues/new?template=bug_report.yml&title=It%20breaks");
    expect(text).toContain("Opened in your browser.");
    expect(h.opened).toHaveLength(1);
    expect(h.err).toEqual([]);
    expect(h.asked).toEqual([]);
  });

  it("does not open a browser with --no-open", async () => {
    const h = harness();
    await run(h, [...bugArgs, "--no-open"]);
    expect(h.opened).toEqual([]);
    expect(h.out.join("")).not.toContain("Opened");
  });

  it("says so when no browser could be opened", async () => {
    const h = harness({ openResult: false });
    expect(await run(h, bugArgs)).toBe(FEEDBACK_OK);
    expect(h.out.join("")).toContain("Could not open a browser; use the link above.");
  });

  it("builds a feature request", async () => {
    const h = harness();
    await run(h, ["--feature", "--title", "Add X", "--message", "I need X", "--proposal", "do X", "--alternatives", "Y", "--no-open"]);
    const text = h.out.join("");
    expect(text).toContain("Draft feature request");
    expect(text).toContain("template=feature_request.yml");
    expect(text).toContain("### What would you like to see?\n\ndo X");
  });

  it("attaches --error and --error-file text with secrets and home paths removed", async () => {
    const key = ["sk", "-", "FAKEFAKEFAKEFAKEFAKE1234"].join("");
    const h = harness({ files: { "log.txt": "at /home/someone/a.js\nkey " + key } });
    await run(h, [...bugArgs, "--error", "boom", "--error-file", "log.txt", "--no-open", "--steps", "s", "--expected", "e", "--actual", "a"]);
    const text = h.out.join("");
    expect(text).toContain("boom\n\nat ~/a.js\nkey [REDACTED]");
    expect(text).not.toContain(key);
    expect(text).toContain("What I saw: a");
  });

  it("lists the editor when the tool runs inside one", async () => {
    const h = harness({ editor: "Editor 9.9" });
    await run(h, [...bugArgs, "--no-open"]);
    expect(h.out.join("")).toContain("### Editor and version\n\nEditor 9.9");
  });

  it("saves the full text with --out and reports a failure to do so", async () => {
    const h = harness();
    await run(h, [...bugArgs, "--no-open", "--out", "report.md"]);
    expect(h.written["report.md"]).toContain("### What happened?");
    expect(h.out.join("")).toContain("Full text saved to report.md");
    const bad = harness({ failWrite: true });
    expect(await run(bad, [...bugArgs, "--out", "report.md"])).toBe(FEEDBACK_USAGE_ERROR);
    expect(bad.err.join("")).toContain("Could not write report.md");
    expect(bad.opened).toEqual([]);
  });

  it("tells the user when the link had to be shortened, and still prints everything", async () => {
    const h = harness({ files: { "big.log": "Z".repeat(30_000) } });
    await run(h, [...bugArgs, "--error-file", "big.log", "--no-open"]);
    const text = h.out.join("");
    expect(text).toContain("The link is too long for GitHub");
    expect(text).toContain("Z".repeat(30_000));
  });

  it("shows help", async () => {
    const h = harness();
    expect(await run(h, ["--help"])).toBe(FEEDBACK_OK);
    expect(h.out.join("")).toBe(feedbackUsage("sovereign-example"));
    expect(feedbackUsage("npx x")).toContain("Usage: npx x feedback [options]");
  });

  it("uses a custom command name in its help", async () => {
    const h = harness();
    await runFeedback(["-h"], h.io, h.runtime, "npx custom");
    expect(h.out.join("")).toContain("npx custom feedback");
  });
});

describe("feedback command: mistakes", () => {
  it.each([
    [["--bogus"], "Unknown option"],
    [["stray"], "Unexpected argument"],
    [["--title"], "argument missing"],
    [["--bug", "--feature", "--title", "t", "--message", "m"], "either --bug or --feature"],
    [["--title", "t", "--message", "m"], "--bug or --feature"],
    [["--bug", "--title", "t"], "--title and --message"],
    [["--bug", "--message", "m"], "--title and --message"],
    [["--bug", "--title", "t", "--message", "m", "--error-file", "missing.txt"], "Could not read the file given to --error-file: missing.txt"],
  ])("rejects %j", async (argv, message) => {
    const h = harness();
    expect(await run(h, argv)).toBe(FEEDBACK_USAGE_ERROR);
    expect(h.err.join("")).toContain(message);
    expect(h.opened).toEqual([]);
    expect(h.out.join("")).not.toContain("nothing has been sent");
  });

  it("shows the usage after a bad option", async () => {
    const h = harness();
    await run(h, ["--bogus"]);
    expect(h.err.join("")).toContain("Usage: sovereign-example feedback");
  });
});

describe("feedback command: guided mode", () => {
  it("asks for what is missing, then drafts a bug", async () => {
    const h = harness({ interactive: true, answers: ["bug", "Crash", "It crashed", "run it", "no crash"] });
    expect(await run(h, ["--no-open"])).toBe(FEEDBACK_OK);
    expect(h.asked).toHaveLength(5);
    const text = h.out.join("");
    expect(text).toContain("Title: Crash");
    expect(text).toContain("### Steps or a minimal example to reproduce\n\nrun it");
    expect(text).toContain("### What did you expect instead?\n\nno crash");
  });

  it("asks the feature questions, and skips empty optional answers", async () => {
    const h = harness({ interactive: true, answers: ["Feature please", "Add X", "I need X", "", "tried Y"] });
    await run(h, ["--no-open"]);
    expect(h.asked[0]).toMatch(/bug or a feature/);
    const text = h.out.join("");
    expect(text).not.toContain("### What would you like to see?");
    expect(text).toContain("### What have you tried or considered instead?\n\ntried Y");
  });

  it("does not re-ask what a flag already answered", async () => {
    const h = harness({ interactive: true, answers: ["I broke it", "step", ""] });
    await run(h, ["--bug", "--title", "T", "--expected", "fine", "--no-open"]);
    expect(h.asked).toHaveLength(2);
    expect(h.out.join("")).toContain("### What did you expect instead?\n\nfine");
  });

  it("asks only what a feature flag has not answered", async () => {
    const h = harness({ interactive: true, answers: ["Need X", "alt"] });
    await run(h, ["--feature", "--title", "T", "--proposal", "do X", "--no-open"]);
    expect(h.asked).toHaveLength(2);
    expect(h.out.join("")).toContain("### What would you like to see?\n\ndo X");
  });

  it("rejects an answer that is neither bug nor feature, and an empty title or message", async () => {
    const h = harness({ interactive: true, answers: ["maybe"] });
    expect(await run(h, [])).toBe(FEEDBACK_USAGE_ERROR);
    expect(h.err.join("")).toContain("Answer bug or feature.");
    const empty = harness({ interactive: true, answers: ["", "something"] });
    expect(await run(empty, ["--bug"])).toBe(FEEDBACK_USAGE_ERROR);
    expect(empty.err.join("")).toContain("title and a message are both required");
  });
});

describe("feedback command: gh", () => {
  const args = [...bugArgs, "--gh"];

  it("creates the issue only after the user confirms", async () => {
    const h = harness({ interactive: true, answers: ["y"], ghResults: [ok, { code: 0, stdout: "https://github.com/ShatteredSovereign/sovereign-example/issues/7\n", stderr: "" }] });
    expect(await run(h, args)).toBe(FEEDBACK_OK);
    expect(h.asked[h.asked.length - 1]).toContain("Create this issue on ShatteredSovereign/sovereign-example now");
    expect(h.gh[0]?.args).toEqual(["auth", "status"]);
    expect(h.gh[1]?.args).toEqual(["issue", "create", "--repo", "ShatteredSovereign/sovereign-example", "--title", "It breaks", "--body-file", "-"]);
    expect(h.gh[1]?.input).toContain("### What happened?");
    expect(h.out.join("")).toContain("Created: https://github.com/ShatteredSovereign/sovereign-example/issues/7");
    expect(h.opened).toEqual([]);
  });

  it("creates nothing when the answer is no", async () => {
    const h = harness({ interactive: true, answers: ["n"], ghResults: [ok] });
    await run(h, args);
    expect(h.gh).toHaveLength(1);
    expect(h.out.join("")).toContain("Not created.");
  });

  it("creates nothing without a person to confirm and no --yes", async () => {
    const h = harness({ ghResults: [ok] });
    await run(h, args);
    expect(h.gh).toHaveLength(1);
    expect(h.out.join("")).toContain("Not created.");
  });

  it("--yes is an explicit confirmation", async () => {
    const h = harness({ ghResults: [ok, ok] });
    await run(h, [...args, "--yes"]);
    expect(h.gh).toHaveLength(2);
    expect(h.asked).toEqual([]);
  });

  it("reports a missing or signed-out gh without creating anything", async () => {
    const h = harness({ ghResults: [{ code: null, stdout: "", stderr: "" }] });
    await run(h, [...args, "--yes"]);
    expect(h.gh).toHaveLength(1);
    expect(h.out.join("")).toContain("gh is not installed or not signed in");
  });

  it("reports gh's own failure", async () => {
    const h = harness({ ghResults: [ok, { code: 1, stdout: "", stderr: "no permission\n" }] });
    await run(h, [...args, "--yes"]);
    expect(h.out.join("")).toContain("gh could not create the issue: no permission");
  });
});
