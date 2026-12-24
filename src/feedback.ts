/**
 * Build a bug report or feature request that the user reviews and submits
 * themselves. Nothing here sends anything: the result is text plus a
 * pre-filled GitHub "new issue" link.
 *
 * Everything that goes into a report is run through {@link redactText} first, which
 * removes home-directory paths, API keys and tokens, e-mail addresses and
 * environment-variable values. Redaction is pattern based and best effort,
 * so the user always reviews the text before submitting it.
 *
 * @packageDocumentation
 */

import { arch, platform, release } from "node:os";
import { cutAtCodePoint, redactText } from "./feedbackRedact.js";
import type { RedactOptions } from "./feedbackRedact.js";

export { redactText };
export type { RedactOptions };

/** What the report is about. */
export type FeedbackKind = "bug" | "feature";

/** What the user wants to say. Every text field is redacted before it is used. */
export interface FeedbackInput {
  /** A bug report or a feature request. */
  readonly kind: FeedbackKind;
  /** One-line summary; becomes the issue title. */
  readonly title: string;
  /** For a bug, what happened. For a feature, the problem to solve. */
  readonly description: string;
  /** Bug: how to reproduce it. */
  readonly steps?: string;
  /** Bug: what was expected instead. */
  readonly expected?: string;
  /** Bug: what actually happened, if different from or more specific than the description. */
  readonly actual?: string;
  /** Feature: what the user would like to see. */
  readonly proposal?: string;
  /** Feature: what the user tried or considered instead. */
  readonly alternatives?: string;
  /** An error message, or an Error whose message and stack are attached (bugs). */
  readonly error?: string | Error;
}

/** Facts about the package and machine; anything left out is read from the running process. */
export interface FeedbackContext {
  /** Package name, which is also the GitHub repository name. */
  readonly packageName: string;
  /** Package version. */
  readonly packageVersion: string;
  /** GitHub account that owns the repository (default ShatteredSovereign). */
  readonly owner?: string;
  /** Node.js version, such as v22.12.0. */
  readonly nodeVersion?: string;
  /** Operating system family, such as linux, darwin or win32. */
  readonly platform?: string;
  /** CPU architecture, such as x64 or arm64. */
  readonly arch?: string;
  /** Operating system release string. */
  readonly osRelease?: string;
  /** The editor and its version, for tools that run inside one, such as VS Code 1.99. */
  readonly editor?: string;
  /** Environment variables whose values must never appear (default: process.env). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Home directory to replace with ~ (default: the current user's). */
  readonly homeDir?: string;
}

/** One filled-in section of the report. Its id matches a field in the GitHub issue form. */
export interface FeedbackField {
  /** The issue-form field id, used as the URL parameter name. */
  readonly id: string;
  /** The heading shown on the form and in the text version. */
  readonly label: string;
  /** Redacted text. */
  readonly value: string;
  /** True when the value is shown as a code block in the text version. */
  readonly code: boolean;
}

/** A redacted, ready-to-review report. */
export interface FeedbackReport {
  /** A bug report or a feature request. */
  readonly kind: FeedbackKind;
  /** GitHub account that owns the repository. */
  readonly owner: string;
  /** Repository name. */
  readonly repo: string;
  /** Redacted one-line title. */
  readonly title: string;
  /** File name of the issue form this report fills in. */
  readonly template: string;
  /** Non-empty sections, in form order. */
  readonly fields: readonly FeedbackField[];
}

/** A pre-filled link plus the full text it was built from. */
export interface FeedbackLink {
  /** The GitHub new-issue link. */
  readonly url: string;
  /** True when sections were shortened to fit the link; the body is still complete. */
  readonly truncated: boolean;
  /** The complete report as Markdown, for copying or saving. */
  readonly body: string;
}

/** Options for {@link feedbackUrl}. */
export interface FeedbackUrlOptions {
  /** Longest link to produce, in characters (default 6000; GitHub answered 500 for links over about 6,400 characters when measured in December 2026, and 414 over about 8,100). */
  readonly maxLength?: number;
}

const MAX_TITLE_CHARS = 120;
const DEFAULT_OWNER = "ShatteredSovereign";
const DEFAULT_MAX_URL = 6000;
const TRUNCATION_NOTE = "\n[shortened to fit the link]";
const TEMPLATES: Readonly<Record<FeedbackKind, string>> = {
  bug: "bug_report.yml",
  feature: "feature_request.yml",
};

/** Message and stack of an Error, or the text as given. */
function errorText(error: string | Error | undefined): string {
  if (error === undefined) return "";
  if (typeof error === "string") return error;
  return error.stack ?? error.name + ": " + error.message;
}

/** The operating system line. */
function osLine(context: FeedbackContext): string {
  return (context.platform ?? platform()) + " " + (context.osRelease ?? release()) + " (" + (context.arch ?? arch()) + ")";
}

type Section = readonly [id: string, label: string, code: boolean, text: string];

/** Each section of a report of the given kind, in the order the issue form asks for them. */
function bugSections(input: FeedbackInput, context: FeedbackContext, version: string): readonly Section[] {
  const actual = input.actual !== undefined && input.actual !== "" ? "What I saw: " + input.actual : "";
  const what = [input.description, actual].filter((part) => part !== "").join("\n\n");
  return [
    ["what-happened", "What happened?", false, what],
    ["expected", "What did you expect instead?", false, input.expected ?? ""],
    ["reproduce", "Steps or a minimal example to reproduce", false, input.steps ?? ""],
    ["version", "Package version or commit", false, version],
    ["node", "Node.js version", false, context.nodeVersion ?? process.version],
    ["editor", "Editor and version", false, context.editor ?? ""],
    ["os", "Operating system", false, osLine(context)],
    ["logs", "Output or error messages", true, errorText(input.error)],
  ];
}

function sections(input: FeedbackInput, context: FeedbackContext): readonly Section[] {
  const version = context.packageName + "@" + context.packageVersion;
  if (input.kind === "feature") {
    return [
      ["problem", "What problem are you trying to solve?", false, input.description],
      ["proposal", "What would you like to see?", false, input.proposal ?? ""],
      ["alternatives", "What have you tried or considered instead?", false, input.alternatives ?? ""],
      ["version", "Package version or commit", false, version],
    ];
  }
  return bugSections(input, context, version);
}

/**
 * Build a redacted report from what the user said and facts about this machine.
 *
 * @param input - What the user wants to report.
 * @param context - Package details; machine details are read from the running process when left out.
 * @returns The report. Empty sections are left out, so the issue form asks the user to fill them in.
 */
export function buildFeedbackReport(input: FeedbackInput, context: FeedbackContext): FeedbackReport {
  const options: RedactOptions = {
    ...(context.env === undefined ? {} : { env: context.env }),
    ...(context.homeDir === undefined ? {} : { homeDir: context.homeDir }),
  };
  const clean = (text: string): string => redactText(text, options).trim();
  const fields = sections(input, context)
    .map(([id, label, code, text]) => ({ id, label, code, value: clean(text) }))
    .filter((field) => field.value !== "");
  const title = cutAtCodePoint(clean(input.title).replace(/\s+/g, " "), MAX_TITLE_CHARS);
  return {
    kind: input.kind,
    owner: context.owner ?? DEFAULT_OWNER,
    repo: context.packageName,
    title,
    template: TEMPLATES[input.kind],
    fields,
  };
}

/** A code fence longer than any run of backticks inside the text. */
function fenceFor(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(longest + 1);
}

/** The report as Markdown, with the same headings as the GitHub issue form. */
function markdownBody(fields: readonly FeedbackField[]): string {
  return fields
    .map((field) => {
      const fence = fenceFor(field.value);
      const text = field.code ? fence + "text\n" + field.value + "\n" + fence : field.value;
      return "### " + field.label + "\n\n" + text;
    })
    .join("\n\n");
}

function buildUrl(report: FeedbackReport, fields: readonly FeedbackField[]): string {
  const params: (readonly [string, string])[] = [["template", report.template], ["title", report.title], ...fields.map((f): readonly [string, string] => [f.id, f.value])];
  const query = params.map(([name, value]) => name + "=" + encodeURIComponent(value)).join("&");
  return "https://github.com/" + report.owner + "/" + report.repo + "/issues/new?" + query;
}

/** Encoded length of a value inside the link. */
function encodedLength(value: string): number {
  return encodeURIComponent(value).length;
}

/**
 * Shorten the section that takes the most room in the link by a fifth, keeping the start.
 * Returns false when nothing can be shortened. A section is never replaced by something
 * that takes more room, so the loop that calls this always ends.
 */
function shortenLongest(fields: FeedbackField[]): boolean {
  let longest = -1;
  let size = 0;
  fields.forEach((field, index) => {
    const base = field.value.endsWith(TRUNCATION_NOTE) ? field.value.slice(0, -TRUNCATION_NOTE.length) : field.value;
    const encoded = encodedLength(field.value);
    if (base.length > 0 && encoded > size && encoded > encodedLength(TRUNCATION_NOTE)) {
      size = encoded;
      longest = index;
    }
  });
  const field = fields[longest];
  if (field === undefined) return false;
  const base = field.value.endsWith(TRUNCATION_NOTE) ? field.value.slice(0, -TRUNCATION_NOTE.length) : field.value;
  const shorter = cutAtCodePoint(base, Math.floor(base.length * 0.8)) + TRUNCATION_NOTE;
  fields[longest] = { ...field, value: encodedLength(shorter) < encodedLength(field.value) ? shorter : TRUNCATION_NOTE };
  return true;
}

/**
 * Turn a report into a pre-filled GitHub new-issue link for the user to open,
 * review and submit under their own account. If the link would be too long,
 * the longest sections are shortened (the start is kept) and the result is
 * marked truncated; the body always has the full text.
 *
 * @param report - A report from {@link buildFeedbackReport}.
 * @param options - Link length limit.
 * @returns The link, whether it was shortened, and the full Markdown text.
 */
export function feedbackUrl(report: FeedbackReport, options: FeedbackUrlOptions = {}): FeedbackLink {
  const maxLength = options.maxLength ?? DEFAULT_MAX_URL;
  const fields = [...report.fields];
  let url = buildUrl(report, fields);
  let truncated = false;
  while (url.length > maxLength && shortenLongest(fields)) {
    truncated = true;
    url = buildUrl(report, fields);
  }
  return { url, truncated, body: markdownBody(report.fields) };
}

/**
 * Facts about the running process for a {@link FeedbackContext}.
 *
 * @param packageName - Package name.
 * @param packageVersion - Package version.
 * @returns A context with Node.js version, platform, architecture and OS release filled in.
 */
export function detectContext(packageName: string, packageVersion: string): FeedbackContext {
  return { packageName, packageVersion, nodeVersion: process.version, platform: platform(), arch: arch(), osRelease: release() };
}
