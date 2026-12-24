/**
 * The "feedback" command: draft a bug report or feature request, show it,
 * and give the user a pre-filled GitHub link to review and submit. Nothing is
 * sent unless the user explicitly asks for it with the gh option and confirms.
 *
 * @packageDocumentation
 */

import { parseArgs } from "node:util";
import { buildFeedbackReport, detectContext, feedbackUrl } from "./feedback.js";
import type { FeedbackContext, FeedbackInput, FeedbackKind, FeedbackLink, FeedbackReport } from "./feedback.js";
import { STAR_LINKS_FEEDBACK, STAR_LINKS_HELP } from "./cliStarLinks.js";

/** Where the command reads answers from and writes to. */
export interface FeedbackIo {
  /** Write to standard output. */
  readonly out: (text: string) => void;
  /** Write to standard error. */
  readonly err: (text: string) => void;
  /** True when a person can answer questions. */
  readonly interactive: boolean;
  /** Ask one question and return the typed answer. */
  readonly ask: (question: string) => Promise<string>;
  /** True only when a person is reading in a terminal outside CI; adds the Star/Feedback links. Absent means no links. */
  readonly starLinks?: boolean;
}

/** Result of running an external program. */
export interface RunResult {
  /** Exit code, or null if the program could not start. */
  readonly code: number | null;
  /** Standard output. */
  readonly stdout: string;
  /** Standard error. */
  readonly stderr: string;
}

/** The parts of the outside world the command uses, replaceable in tests. */
export interface FeedbackRuntime {
  /** Package name and version. */
  readonly pkg: { readonly name: string; readonly version: string };
  /** The editor and its version, for tools that run inside one. */
  readonly editor?: string;
  /** Read a UTF-8 text file. */
  readonly readFile: (path: string) => string;
  /** Write a UTF-8 text file. */
  readonly writeFile: (path: string, text: string) => void;
  /** Open a link in the default browser; false if that was not possible. */
  readonly openUrl: (url: string) => Promise<boolean>;
  /** Run the GitHub command-line tool with the given arguments and standard input. */
  readonly runGh: (args: readonly string[], input?: string) => Promise<RunResult>;
}

/** Exit code: the command did what was asked. */
export const FEEDBACK_OK = 0;
/** Exit code: the command could not run, for example because of a bad option. */
export const FEEDBACK_USAGE_ERROR = 2;


const OPTIONS = {
  bug: { type: "boolean" },
  feature: { type: "boolean" },
  title: { type: "string" },
  message: { type: "string" },
  steps: { type: "string" },
  expected: { type: "string" },
  actual: { type: "string" },
  proposal: { type: "string" },
  alternatives: { type: "string" },
  error: { type: "string" },
  "error-file": { type: "string" },
  out: { type: "string" },
  "no-open": { type: "boolean" },
  gh: { type: "boolean" },
  yes: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: false }>>["values"];

/**
 * The help text for the feedback command.
 *
 * @param command - How the user runs the tool, for example "npx my-package".
 * @returns Usage text.
 */
export function feedbackUsage(command: string): string {
  return [
    "Usage: " + command + " feedback [options]",
    "",
    "Draft a bug report or feature request and open it as a pre-filled GitHub issue.",
    "Nothing is sent: you review the issue on GitHub and submit it yourself. Home",
    "directories, API keys, tokens, e-mail addresses and environment values are removed first.",
    "",
    "Run it with no options to be asked questions. Or give them directly:",
    "  --bug | --feature      What kind of report this is.",
    "  --title <text>         One-line summary.",
    "  --message <text>       Bug: what happened. Feature: the problem you want solved.",
    "  --steps <text>         Bug: how to reproduce it.",
    "  --expected <text>      Bug: what you expected instead.",
    "  --actual <text>        Bug: what you saw, if more specific than the message.",
    "  --proposal <text>      Feature: what you would like to see.",
    "  --alternatives <text>  Feature: what you tried or considered instead.",
    "  --error <text>         An error message or stack to attach (bug).",
    "  --error-file <path>    Attach the contents of a file, such as a saved log (bug).",
    "  --out <path>           Also save the full report text to a file.",
    "  --no-open              Print the link but do not open a browser.",
    "  --gh                   Offer to create the issue with the gh tool, after you confirm.",
    "  --yes                  With --gh, confirm without asking.",
    "  -h, --help             Show this message.",
    "",
  ].join("\n");
}

/** A line of text, or undefined when it is empty. */
function nonEmpty(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/** Ask a question and trim the answer. */
async function prompt(io: FeedbackIo, question: string): Promise<string> {
  return (await io.ask(question)).trim();
}

/** A result or the reason there is none. */
type Outcome<T> = { readonly value: T } | { readonly problem: string };

/** Work out whether this is a bug or a feature, asking if the flags do not say. */
async function resolveKind(flags: Flags, io: FeedbackIo): Promise<Outcome<FeedbackKind>> {
  if (flags.bug === true && flags.feature === true) return { problem: "Choose either --bug or --feature, not both." };
  if (flags.bug === true) return { value: "bug" };
  if (flags.feature === true) return { value: "feature" };
  if (!io.interactive) return { problem: "Say what this is with --bug or --feature." };
  const answer = (await prompt(io, "Is this a bug or a feature request? [bug/feature] ")).toLowerCase();
  if (answer.startsWith("b")) return { value: "bug" };
  if (answer.startsWith("f")) return { value: "feature" };
  return { problem: "Answer bug or feature." };
}

/** Read the attached error from --error and --error-file. */
function readError(flags: Flags, runtime: FeedbackRuntime): Outcome<string | undefined> {
  const parts: string[] = [];
  if (flags.error !== undefined) parts.push(flags.error);
  if (flags["error-file"] !== undefined) {
    try {
      parts.push(runtime.readFile(flags["error-file"]));
    } catch {
      return { problem: "Could not read the file given to --error-file: " + flags["error-file"] };
    }
  }
  return { value: parts.length === 0 ? undefined : parts.join("\n\n") };
}

/** Optional answers for the guided questions, skipping any already given as flags. */
async function askOptional(io: FeedbackIo, kind: FeedbackKind, flags: Flags): Promise<Record<string, string>> {
  const questions: readonly (readonly [string, string, string | undefined])[] =
    kind === "bug"
      ? [
          ["steps", "How can it be reproduced? (Enter to skip) ", flags.steps],
          ["expected", "What did you expect instead? (Enter to skip) ", flags.expected],
        ]
      : [
          ["proposal", "What would you like to see? (Enter to skip) ", flags.proposal],
          ["alternatives", "What have you tried or considered instead? (Enter to skip) ", flags.alternatives],
        ];
  const answers: Record<string, string> = {};
  for (const [name, question, given] of questions) {
    answers[name] = given ?? (await prompt(io, question));
  }
  return answers;
}

/** The title and description, from flags or questions; a reason when either is missing. */
async function askRequired(flags: Flags, io: FeedbackIo, kind: FeedbackKind): Promise<Outcome<readonly [string, string]>> {
  const title = nonEmpty(flags.title) ?? (await prompt(io, "Title (one line): "));
  const message =
    nonEmpty(flags.message) ?? (await prompt(io, kind === "bug" ? "What happened? " : "What problem are you trying to solve? "));
  return title === "" || message === "" ? { problem: "A title and a message are both required." } : { value: [title, message] };
}

/** Everything the user said, from flags and, when something required is missing, from questions. */
function mergeOptionalFields(
  flags: Flags,
  extra: Partial<Flags>,
  errorTextValue: string | undefined,
): Record<string, string> {
  const pick = (name: "steps" | "expected" | "proposal" | "alternatives"): string | undefined =>
    nonEmpty(flags[name]) ?? nonEmpty(extra[name]);
  const parts: Partial<Record<string, string | undefined>> = {
    steps: pick("steps"), expected: pick("expected"), actual: nonEmpty(flags.actual),
    proposal: pick("proposal"), alternatives: pick("alternatives"), error: errorTextValue,
  };
  return Object.fromEntries(Object.entries(parts).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

async function collect(flags: Flags, io: FeedbackIo, runtime: FeedbackRuntime): Promise<Outcome<FeedbackInput>> {
  const kind = await resolveKind(flags, io);
  if ("problem" in kind) return kind;
  const error = readError(flags, runtime);
  if ("problem" in error) return error;
  const guided = nonEmpty(flags.title) === undefined || nonEmpty(flags.message) === undefined;
  if (guided && !io.interactive) return { problem: "Give --title and --message, or run it in a terminal to be asked." };
  const required = await askRequired(flags, io, kind.value);
  if ("problem" in required) return required;
  const extra = guided ? await askOptional(io, kind.value, flags) : {};
  const optional = mergeOptionalFields(flags, extra, error.value);
  return { value: { kind: kind.value, title: required.value[0], description: required.value[1], ...optional } };
}

/** The text shown to the user: the full redacted report. */
function preview(report: FeedbackReport, link: FeedbackLink): string {
  const label = report.kind === "bug" ? "bug report" : "feature request";
  return "Draft " + label + " for " + report.owner + "/" + report.repo + " (nothing has been sent):\n\n" +
    "Title: " + report.title + "\n\n" + link.body + "\n";
}

/** Offer to create the issue with the gh tool. Returns a message when it did not happen. */
async function createWithGh(draft: { readonly report: FeedbackReport; readonly link: FeedbackLink; readonly flags: Flags }, io: FeedbackIo, runtime: FeedbackRuntime): Promise<string> {
  const { report, link, flags } = draft;
  const auth = await runtime.runGh(["auth", "status"]);
  if (auth.code !== 0) return "gh is not installed or not signed in (gh auth login), so no issue was created.";
  const confirmed =
    flags.yes === true ||
    (io.interactive &&
      /^y/i.test(await prompt(io, "Create this issue on " + report.owner + "/" + report.repo + " now with your gh login? [y/N] ")));
  if (!confirmed) return "Not created. Use the link to submit it yourself.";
  const created = await runtime.runGh(
    ["issue", "create", "--repo", report.owner + "/" + report.repo, "--title", report.title, "--body-file", "-"],
    link.body,
  );
  if (created.code !== 0) return "gh could not create the issue: " + created.stderr.trim();
  return "Created: " + created.stdout.trim();
}

/** Save the full text when --out was given. Returns an error message on failure. */
function saveCopy(flags: Flags, link: FeedbackLink, runtime: FeedbackRuntime, io: FeedbackIo): string | undefined {
  if (flags.out === undefined) return undefined;
  try {
    runtime.writeFile(flags.out, link.body + "\n");
  } catch {
    return "Could not write " + flags.out;
  }
  io.out("Full text saved to " + flags.out + "\n");
  return undefined;
}

/** Print the preview and link, then create the issue or open the browser as asked. */
async function submitOrOpen(
  draft: { readonly report: FeedbackReport; readonly link: FeedbackLink; readonly flags: Flags },
  io: FeedbackIo,
  runtime: FeedbackRuntime,
): Promise<void> {
  if (draft.flags.gh === true) {
    io.out((await createWithGh(draft, io, runtime)) + "\n");
    return;
  }
  if (draft.flags["no-open"] === true) return;
  io.out((await runtime.openUrl(draft.link.url)) ? "Opened in your browser.\n" : "Could not open a browser; use the link above.\n");
}

async function deliver(report: FeedbackReport, flags: Flags, io: FeedbackIo, runtime: FeedbackRuntime): Promise<number> {
  const link = feedbackUrl(report);
  io.out(preview(report, link));
  const saveError = saveCopy(flags, link, runtime, io);
  if (saveError !== undefined) {
    io.err(saveError + "\n");
    return FEEDBACK_USAGE_ERROR;
  }
  if (link.truncated) io.out("The link is too long for GitHub, so it carries shortened sections. The text above is complete; paste it into the issue if needed.\n");
  io.out("Review it and submit it from your own GitHub account:\n" + link.url + "\n");
  await submitOrOpen({ report, link, flags }, io, runtime);
  if (io.starLinks === true) io.out(STAR_LINKS_FEEDBACK);
  return FEEDBACK_OK;
}

/**
 * Run the feedback command.
 *
 * @param argv - Arguments after the word "feedback".
 * @param io - Output and prompts.
 * @param runtime - Package details and the outside world.
 * @param command - How the tool is run, for the help text.
 * @returns Exit code: 0 when done, 2 when it could not run.
 */
export async function runFeedback(argv: readonly string[], io: FeedbackIo, runtime: FeedbackRuntime, command = runtime.pkg.name): Promise<number> {
  let flags: Flags;
  try {
    flags = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: false }).values;
  } catch (error) {
    io.err((error as Error).message + "\n\n" + feedbackUsage(command));
    return FEEDBACK_USAGE_ERROR;
  }
  if (flags.help === true) {
    io.out(io.starLinks === true ? feedbackUsage(command) + STAR_LINKS_HELP + "\n" : feedbackUsage(command));
    return FEEDBACK_OK;
  }
  const input = await collect(flags, io, runtime);
  if ("problem" in input) {
    io.err(input.problem + "\n");
    return FEEDBACK_USAGE_ERROR;
  }
  const context: FeedbackContext = {
    ...detectContext(runtime.pkg.name, runtime.pkg.version),
    ...(runtime.editor === undefined ? {} : { editor: runtime.editor }),
  };
  return deliver(buildFeedbackReport(input.value, context), flags, io, runtime);
}
