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

import { arch, homedir, platform, release } from "node:os";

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

/** Options for {@link redactText}. */
export interface RedactOptions {
  /** Environment whose secret-looking values are removed wherever they appear (default: process.env). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Home directory to replace with ~ (default: the current user's). */
  readonly homeDir?: string;
}

const MARK = "[REDACTED]";
const MAX_INPUT_CHARS = 200_000;
const MAX_TITLE_CHARS = 120;
const DEFAULT_OWNER = "ShatteredSovereign";
const DEFAULT_MAX_URL = 6000;
const TRUNCATION_NOTE = "\n[shortened to fit the link]";

const TEMPLATES: Readonly<Record<FeedbackKind, string>> = {
  bug: "bug_report.yml",
  feature: "feature_request.yml",
};

type Replacer = (match: string, ...groups: string[]) => string;

interface Rule {
  readonly pattern: RegExp;
  readonly replace: string | Replacer;
}

const KNOWN_TOKEN = new RegExp(
  "(?<![A-Za-z0-9])(?:" +
    [
      "sk-[A-Za-z0-9_-]{12,}",
      "(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}",
      "github_pat_[A-Za-z0-9_]{16,}",
      "AIza[0-9A-Za-z_-]{20,}",
      "xai-[A-Za-z0-9_-]{12,}",
      "gsk_[A-Za-z0-9]{20,}",
      "pplx-[A-Za-z0-9]{20,}",
      "hf_[A-Za-z0-9]{20,}",
      "(?:AKIA|ASIA)[0-9A-Z]{12,}",
      "xox[abprs]-[A-Za-z0-9-]{10,}",
      "npm_[A-Za-z0-9]{20,}",
      "glpat-[A-Za-z0-9_-]{16,}",
      "(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}",
      "eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*",
    ].join("|") +
    ")",
  "g",
);

const SECRET_NAME =
  "(?:api[_-]?key|access[_-]?key|secret|token|passw(?:or)?d|passphrase|pwd|credential|private[_-]?key|ssh[_-]?key|authorization|session[_-]?id|signature|cookie)";

const ASSIGNMENT = new RegExp(
  "(" + SECRET_NAME + "[A-Za-z0-9_.-]{0,40}[\"']?\\s*(?:[:=](?![=>])|={2,3}|=>)\\s*)(\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|\x60(?:\\\\.|[^\x60\\\\])*\x60|(?:[^\\r\\n,;&\"'\x60]|[,;&\"'\x60](?=[^\\s,;&\"'\x60]))+)",
  "gi",
);

const SAFE_ENV_NAMES = new Set(["NODE_ENV", "CI", "TERM", "LANG", "TZ", "NO_COLOR", "FORCE_COLOR"]);
const ENV_NAME_SECRET = /key|token|secret|passw|credential|auth|cookie|session|private|signature|dsn|conn/i;

/** True for values that carry no information worth hiding: numbers and booleans. */
function isPlainValue(value: string): boolean {
  return /^["']?(?:\d+|true|false)["']?$/i.test(value);
}

/** Keep a replacement that has already happened, so redacting twice changes nothing. */
function alreadyRedacted(value: string): boolean {
  // Only a value that is nothing but an earlier marker counts, so "[REDACTED]!rest" is still hidden.
  return /^\[REDACTED(?::[a-z-]+)?\]$/.test(value.trim());
}

/** Shannon entropy of a string, in bits per character. */
function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/** A long run of base64-like characters that looks random rather than like a word or a path. */
function looksRandom(token: string): boolean {
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(token)).length;
  return classes >= 2 && entropy(token) >= 4.2;
}

function redactAssignment(match: string, head: string, value: string): string {
  if (alreadyRedacted(value)) return match;
  if (/^["']?\d+["']?$/.test(value) && /tokens[\W_]*$/i.test(head)) return match;
  return head + MARK;
}

function redactEnvAssignment(match: string, head: string, value: string): string {
  const name = head.slice(0, -1);
  return SAFE_ENV_NAMES.has(name) || alreadyRedacted(value) || isPlainValue(value) ? match : head + MARK;
}

function redactEnvLine(match: string, lead: string, name: string, value: string): string {
  return SAFE_ENV_NAMES.has(name) || alreadyRedacted(value) || isPlainValue(value.trim()) ? match : lead + name + "=" + MARK;
}

function redactBearer(match: string, word: string, token: string): string {
  return /[0-9._~+/=-]/.test(token) ? word + " " + MARK : match;
}

function redactLongRun(match: string): string {
  return looksRandom(match.replace(/=+$/, "")) ? "[REDACTED:secret]" : match;
}

function redactFlag(match: string, head: string, value: string): string {
  return alreadyRedacted(value) ? match : head + MARK;
}

/**
 * Hide everything after a credential header name, to the end of the line. A value cut off by the
 * length limit has lost its line end, so then the value itself decides whether it was already hidden.
 */
function redactHeader(match: string, name: string, sep: string, lineEnd: string): string {
  const hidden = lineEnd === "" ? alreadyRedacted(match.slice(name.length + sep.length).replace(/^["']?/, "")) : lineEnd === MARK;
  return hidden ? match : name + sep + MARK + lineEnd;
}

const RULES: readonly Rule[] = [
  // Terminal colour codes only add noise to a pasted error.
  // eslint-disable-next-line no-control-regex
  { pattern: /\u001b\[[0-9;?]*[A-Za-z]/g, replace: "" },
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replace: "[REDACTED:private-key]",
  },
  { pattern: /:\/\/[^\s/@]+@/g, replace: "://" + MARK + "@" },
  {
    pattern: /\b(authorization|proxy-authorization|x-api-key|api-key|x-auth-token|set-cookie|cookie)(["']?\s*[:=]\s*)["']?[^\r\n]*(\r?\n|$)/gi,
    replace: redactHeader,
  },
  { pattern: /\b(bearer)[ \t]+([A-Za-z0-9._~+/=-]{8,})/gi, replace: redactBearer },
  // A YAML block value ("password: |") continues on the indented lines below it.
  {
    pattern: new RegExp("^([ \\t]*(?:-[ \\t]+)?)([\"']?" + SECRET_NAME + "[A-Za-z0-9_.-]*[\"']?[ \\t]*:[ \\t]*[|>][-+0-9]{0,2}[ \\t]*)\\r?$", "gim"),
    replace: markBlockHeader,
  },
  // A secret key followed by a YAML list of values.
  {
    pattern: new RegExp("^([ \\t]*(?:-[ \\t]+)?)([\"']?" + SECRET_NAME + "[A-Za-z0-9_.-]*[\"']?[ \\t]*:)([ \\t]*)(\\r?)$", "gim"),
    replace: markListHeader,
  },
  // A secret key with a value on the same line: lines indented under it may continue that value.
  {
    pattern: new RegExp("^([ \\t]*(?:-[ \\t]+)?)([\"']?" + SECRET_NAME + "[A-Za-z0-9_.-]*[\"']?[ \\t]*[:=][ \\t]*)(?=[^\\s\\u0000])", "gim"),
    replace: markBlockHeader,
  },
  // A quoted secret whose closing quote is missing: hide the rest rather than guess where it ends.
  {
    pattern: new RegExp("(" + SECRET_NAME + "[A-Za-z0-9_.-]{0,40}[\"']?\\s*(?:[:=](?![=>])|={2,3}|=>)\\s*)(\"[^\"]*|'[^']*|\x60[^\x60]*)$", "gi"),
    replace: redactAssignment,
  },
  { pattern: ASSIGNMENT, replace: redactAssignment },
  { pattern: /(--?(?:api[_-]?key|access[_-]?key|token|secret|passw(?:or)?d|pwd)[A-Za-z0-9_-]{0,20}[ \t]+)(?!-)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:\\[^\n]|[^\s\\])+)/gi, replace: redactFlag },
  // curl-style "-u user:password".
  { pattern: /((?<![A-Za-z0-9_-])--?(?:u|user|proxy-user)[ \t]+)(?!-)([^\s:'"]+:(?:\\[^\n]|[^\s\\])+)/g, replace: redactFlag },
  { pattern: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, replace: "[REDACTED:email]" },
  // Home directories: Windows (also escaped or URL-encoded), macOS, Linux.
  { pattern: /(?:[A-Za-z]:)?[\\/]+(?:Users|home)[\\/]+[^\\/\s"'<>:*?|,;()[\]{}]+(?: [^\\/\s"'<>:*?|,;()[\]{}]+(?=(?: [^\\/\s"'<>:*?|,;()[\]{}]+)*[\\/]))*( [^\s\\/"'<>:*?|,;()[\]{}]+)?/gi, replace: redactHome },
  { pattern: /(?:[A-Za-z]%3A)?(?:%5C|%2F)+(?:Users|home)(?:%5C|%2F)+[^%\s"'&]+(?:%20[^%\s"'&]+(?=(?:%20[^%\s"'&]+)*(?:%5C|%2F)))*(%20[^%\s"'&]+)?/gi, replace: redactEncodedHome },
  { pattern: /(?<![A-Za-z0-9_.-])\/root(?![A-Za-z0-9_.-])/g, replace: "~" },
  // Known token shapes are hidden after the assignment rules, so a token followed by more secret text on the same value is hidden whole.
  { pattern: KNOWN_TOKEN, replace: MARK },
  { pattern: /(?<![A-Za-z0-9])[0-9a-fA-F]{32,}(?![A-Za-z0-9])/g, replace: "[REDACTED:hex]" },
  { pattern: /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{40,}={0,2}/g, replace: redactLongRun },
  { pattern: /^([ \t]*(?:export[ \t]+|set[ \t]+)?)([A-Z][A-Z0-9_]{2,})=(.*)$/gm, replace: redactEnvLine },
  { pattern: /(?<![A-Za-z0-9_])([A-Z][A-Z0-9_]{2,}=)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:\\[^\n]|[^\s\\])*)/g, replace: redactEnvAssignment },
];

/**
 * Mark the header of a YAML block value that names a secret. The indented lines under it are hidden
 * by {@link redactBlocks}; the marker is removed again at the end of {@link redactText}.
 */
function markBlockHeader(_match: string, indent: string, head: string): string {
  return indent + BLOCK_MARK + head;
}

/** Mark a secret key with no value on its line whose value follows on deeper lines: a list or a nested mapping. */
function markListHeader(match: string, indent: string, head: string, lead: string, dash: string, ...rest: unknown[]): string {
  const offset = rest[0] as number;
  const whole = rest[1] as string;
  const next = whole.indexOf("\n", offset + match.length);
  if (next === -1) return match;
  const following = whole.slice(next + 1).split(String.fromCharCode(10)).find((line) => line.trim() !== "") ?? "";
  const shape = /^([ \t]*)(-[ \t]+)?\S/.exec(following);
  if (shape === null) return match;
  const depth = (shape[1] as string).length;
  // A list may sit at the key's own indentation; any other content must be indented deeper.
  if (shape[2] === undefined ? depth <= indent.length : depth < indent.length) return match;
  return indent + BLOCK_MARK + head + lead + dash;
}

/** Temporary marker on a block header whose indented lines must be hidden. */
const BLOCK_MARK = "\u0000";

/** A "- item" line. A "- key: value" entry counts only under a plain secret key, not when the key itself is a list entry. */
function isListItem(trimmed: string, allowMapping: boolean): boolean {
  return /^-[ \t]+\S/.test(trimmed) && (allowMapping || !/^-[ \t]+[^:\s]+:(\s|$)/.test(trimmed));
}

/** Whether a line continues a YAML list whose items sit at the same indentation as the secret key. */
function isSameIndentListItem(trimmed: string, indent: number, headerIndent: number | undefined, next: string, dashHeader: boolean): boolean {
  if (indent !== headerIndent) return false;
  if (isListItem(trimmed, !dashHeader)) return true;
  return trimmed === MARK && isListItem(next.trim(), !dashHeader);
}

/** Hide the lines indented under each marked YAML block header, then drop the markers. */
function redactBlocks(text: string): string {
  if (!text.includes(BLOCK_MARK)) return text;
  const markedLines = new Set<number>();
  const dashLines = new Set<number>();
  const lines = text.split("\n").map((line, index) => {
    const at = line.search(/\S/);
    const dash = /^(?:-[ \t]+)/.exec(line.slice(Math.max(at, 0)));
    const spot = Math.max(at, 0) + (dash === null ? 0 : dash[0].length);
    if (at >= 0 && line.startsWith(BLOCK_MARK, spot)) {
      markedLines.add(index);
      if (dash !== null) dashLines.add(index);
      return line.slice(0, spot) + line.slice(spot + BLOCK_MARK.length);
    }
    return line;
  });
  const out: string[] = [];
  let hideDeeperThan: number | undefined;
  let dashHeader = false;
  lines.forEach((clean, index) => {
    const marked = markedLines.has(index);
    const indent = clean.length - clean.trimStart().length;
    // A YAML list item may sit at the same indentation as its key. An earlier rule may already have
    // replaced the first item, dash included, so a line that is only the marker counts as well.
    const trimmed = clean.trim();
    const sameIndentItem = isSameIndentListItem(trimmed, indent, hideDeeperThan, lines[index + 1] ?? "", dashHeader);
    if (hideDeeperThan !== undefined && trimmed !== "" && indent <= hideDeeperThan && !sameIndentItem) hideDeeperThan = undefined;
    if (hideDeeperThan !== undefined) {
      if (clean.trim() !== "" && clean.trim() !== MARK) out.push(clean.slice(0, indent) + MARK);
      else out.push(clean);
    } else {
      out.push(clean);
    }
    if (marked) {
      hideDeeperThan = indent;
      dashHeader = dashLines.has(index);
    }
  });
  return out.join("\n");
}

/**
 * Replace a home directory with ~. A following word is part of the user name only when it starts
 * with a capital letter ("C:\Users\Jane Smith"); otherwise it is ordinary text and stays.
 */
function redactHome(match: string, extra: string | undefined, ...rest: unknown[]): string {
  if (extra === undefined || /^ [A-Z]/.test(extra)) return "~";
  const offset = rest[0] as number;
  const whole = rest[1] as string;
  // A word that ends the line is taken as part of the name too: hiding a bit too much is safer than leaking a surname.
  const after = whole.charAt(offset + match.length);
  return after === "" || after === "\n" || after === "\r" ? "~" : "~" + extra;
}

/** Same as {@link redactHome}, for URL-encoded paths where a space is written %20. */
function redactEncodedHome(_match: string, extra: string | undefined): string {
  return extra === undefined || /^%20[A-Z]/.test(extra) ? "~" : "~" + extra;
}

/** Escape text for use inside a regular expression. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** The ways one directory name can appear in text: as given, with either slash, and JSON-escaped. */
function pathVariants(dir: string): string[] {
  const forward = dir.replace(/\\/g, "/");
  const back = dir.replace(/[\\/]/g, "\\");
  return [...new Set([dir, forward, back, back.replace(/\\/g, "\\\\")])];
}

/**
 * `value` without its trailing `/` and `\` characters. A plain scan from the end, so the time is
 * linear in the length even when the input is a long run of separators (a `/[\\/]+$/` replace is not).
 */
function trimTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code !== 0x2f && code !== 0x5c) break;
    end -= 1;
  }
  return value.slice(0, end);
}

/** Replace the user's own home directory, however its slashes are written, with ~. */
function replaceHome(text: string, homeDir: string): string {
  if (homeDir.length < 3 || /^[\\/]+$/.test(homeDir)) return text;
  const trimmed = trimTrailingSeparators(homeDir);
  const alternatives = pathVariants(trimmed).map(escapeRegExp).join("|");
  return text.replace(new RegExp("(?:" + alternatives + ")(?![A-Za-z0-9_-])", "gi"), "~");
}

/** Replace every occurrence of the value of each secret-looking environment variable. */
function replaceEnvValues(text: string, env: Readonly<Record<string, string | undefined>>): string {
  let result = text;
  // Longest first, so a secret that contains another secret is hidden whole.
  const secrets = Object.entries(env)
    .filter(([name, value]) => value !== undefined && ENV_NAME_SECRET.test(name) && name !== "PWD")
    .map(([, value]) => (value as string).replace(/\r\n?/g, "\n"))
    .filter((value) => value.trim().length >= 6)
    .filter((value) => !/^\d+$/.test(value) && !/^(?:true|false)$/i.test(value))
    .sort((a, b) => b.length - a.length);
  for (const value of secrets) result = result.split(value).join(MARK);
  return result;
}

/** Hide known environment values that span lines, before those lines are joined with spaces. */
function replaceMultilineEnvValues(text: string, env: Readonly<Record<string, string | undefined>>): string {
  let result = text;
  const secrets = Object.entries(env)
    .filter(([name, value]) => value !== undefined && ENV_NAME_SECRET.test(name) && name !== "PWD")
    .map(([, value]) => (value as string).replace(/\r\n?/g, "\n"))
    .filter((value) => value.includes("\n") && value.trim().length >= 6)
    .sort((a, b) => b.length - a.length);
  for (const value of secrets) result = result.split(value).join(MARK);
  return result;
}

/**
 * Join the lines of a multi-line quoted value on an environment-style line into one line, so the
 * line rules, which stop at a line end, see the whole value. A value that never closes is left alone.
 */
function joinMultilineEnvValues(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const end = closingLine(lines, i);
    out.push(end === i ? line : lines.slice(i, end + 1).join(" "));
    i = end;
  }
  return out.join("\n");
}

/** The last line after start that is not blank, within the limit. */
function lastLineBeforeBlank(lines: readonly string[], start: number): number {
  let j = start;
  while (j + 1 < lines.length && (lines[j + 1] as string).trim() !== "") j++;
  return j;
}

/** Whether text holds a closing quote that is not escaped by a backslash. */
function hasClosingQuote(text: string, quote: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== quote) continue;
    let backslashes = 0;
    for (let k = i - 1; k >= 0 && text[k] === "\\"; k--) backslashes++;
    if (backslashes % 2 === 0) return true;
  }
  return false;
}

/** The line on which a multi-line quoted environment value that starts on line start closes, or the last line to hide if it never closes (lines up to a blank line), or start if there is nothing to join. */
function closingLine(lines: readonly string[], start: number): number {
  const line = lines[start] as string;
  const open = /^[ \t]*(?:export[ \t]+|set[ \t]+)?[A-Za-z_][A-Za-z0-9_]*=[ \t]*(["'\x60])/.exec(line);
  const quote = open?.[1];
  if (open === null || quote === undefined || hasClosingQuote(line.slice(open[0].length), quote)) return start;
  for (let j = start + 1; j < lines.length && j - start <= 200; j++) {
    if (hasClosingQuote(lines[j] as string, quote)) return j;
  }
  // Never closed: hide the lines that follow until a blank line, the end, or the same limit.
  return lastLineBeforeBlank(lines, start);
}

/**
 * Remove what should not leave the machine: environment-variable values,
 * private keys, API keys and tokens, credentials in URLs and headers,
 * e-mail addresses, home-directory paths and long random-looking strings.
 * Running it twice gives the same result as running it once. It is
 * pattern based, so it can miss an unusual secret; always read the result.
 *
 * @param text - The text to clean.
 * @param options - Environment and home directory to treat as private.
 * @returns The cleaned text, cut to 200,000 characters if it was longer.
 */
export function redactText(text: string, options: RedactOptions = {}): string {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  // Redact first and cut afterwards: a cut made first could split a secret so that no rule matches it.
  // Windows line ends become plain newlines first, so a multi-line value is joined and hidden as one piece.
  // Terminal color codes are removed first: a code inside a secret or home path would hide it from the rules.
  // eslint-disable-next-line no-control-regex
  const normalized = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r\n?/g, "\n");
  let result = replaceEnvValues(joinMultilineEnvValues(replaceMultilineEnvValues(normalized, env)), env);
  result = replaceHome(result, homeDir);
  for (const rule of RULES) result = result.replace(rule.pattern, rule.replace as Replacer);
  result = redactBlocks(result);
  return result.length > MAX_INPUT_CHARS ? cut(result, MAX_INPUT_CHARS) : result;
}

/** Message and stack of an Error, or the text as given. */
function errorText(error: string | Error | undefined): string {
  if (error === undefined) return "";
  if (typeof error === "string") return error;
  return error.stack ?? error.name + ": " + error.message;
}

/** Cut at a code point boundary so the text never ends in half a character. */
function cut(text: string, length: number): string {
  const end = length > 0 && /[\uD800-\uDBFF]/.test(text.charAt(length - 1)) ? length - 1 : length;
  return text.slice(0, end);
}

/** The operating system line. */
function osLine(context: FeedbackContext): string {
  return (context.platform ?? platform()) + " " + (context.osRelease ?? release()) + " (" + (context.arch ?? arch()) + ")";
}

type Section = readonly [id: string, label: string, code: boolean, text: string];

/** Each section of a report of the given kind, in the order the issue form asks for them. */
function sections(input: FeedbackInput, context: FeedbackContext): readonly Section[] {
  const version = context.packageName + "@" + context.packageVersion;
  const node = context.nodeVersion ?? process.version;
  if (input.kind === "feature") {
    return [
      ["problem", "What problem are you trying to solve?", false, input.description],
      ["proposal", "What would you like to see?", false, input.proposal ?? ""],
      ["alternatives", "What have you tried or considered instead?", false, input.alternatives ?? ""],
      ["version", "Package version or commit", false, version],
    ];
  }
  const seen = [input.description, input.actual === undefined || input.actual === "" ? "" : "What I saw: " + input.actual];
  return [
    ["what-happened", "What happened?", false, seen.filter((part) => part !== "").join("\n\n")],
    ["expected", "What did you expect instead?", false, input.expected ?? ""],
    ["reproduce", "Steps or a minimal example to reproduce", false, input.steps ?? ""],
    ["version", "Package version or commit", false, version],
    ["node", "Node.js version", false, node],
    ["editor", "Editor and version", false, context.editor ?? ""],
    ["os", "Operating system", false, osLine(context)],
    ["logs", "Output or error messages", true, errorText(input.error)],
  ];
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
  const title = cut(clean(input.title).replace(/\s+/g, " "), MAX_TITLE_CHARS);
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
  const shorter = cut(base, Math.floor(base.length * 0.8)) + TRUNCATION_NOTE;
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
