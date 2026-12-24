/**
 * Secret, credential, and home-path redaction for feedback reports.
 *
 * @packageDocumentation
 */

import { homedir } from "node:os";

import {
  joinMultilineEnvValues,
  BLOCK_MARK,
  redactBlocks,
  redactEncodedHome,
  redactHome,
  replaceEnvValues,
  replaceHome,
  replaceMultilineEnvValues,
} from "./feedbackHome.js";

const ANSI_ESCAPE = new RegExp(String.fromCharCode(0x1b) + "\\[[0-9;?]*[A-Za-z]", "g");

/** Cut at a code point boundary so the text never ends in half a character. */
export function cutAtCodePoint(text: string, length: number): string {
  const end = length > 0 && /[\uD800-\uDBFF]/.test(text.charAt(length - 1)) ? length - 1 : length;
  return text.slice(0, end);
}

/** Options for {@link redactText}. */
export interface RedactOptions {
  /** Environment whose secret-looking values are removed wherever they appear (default: process.env). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Home directory to replace with ~ (default: the current user's). */
  readonly homeDir?: string;
}

const MIN_RANDOM_ENTROPY_BITS = 4.2;
const MARK = "[REDACTED]";
const MAX_INPUT_CHARS = 200_000;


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
  return classes >= 2 && entropy(token) >= MIN_RANDOM_ENTROPY_BITS;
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
  { pattern: ANSI_ESCAPE, replace: "" },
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
function markListHeader(match: string, ...args: unknown[]): string {
  const indent = args[0] as string;
  const head = args[1] as string;
  const lead = args[2] as string;
  const dash = args[3] as string;
  const offset = args[4] as number;
  const whole = args[5] as string;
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
/** Redact secrets, tokens, emails, and home directories from feedback text. */
export function redactText(text: string, options: RedactOptions = {}): string {
  const env = options.env ?? {};
  const homeDir = options.homeDir ?? homedir();
  // Redact first and cut afterwards: a cut made first could split a secret so that no rule matches it.
  // Windows line ends become plain newlines first, so a multi-line value is joined and hidden as one piece.
  // Terminal color codes are removed first: a code inside a secret or home path would hide it from the rules.
  const normalized = text.replace(ANSI_ESCAPE, "").replace(/\r\n?/g, "\n");
  let result = replaceEnvValues(joinMultilineEnvValues(replaceMultilineEnvValues(normalized, env)), env);
  result = replaceHome(result, homeDir);
  for (const rule of RULES) result = result.replace(rule.pattern, rule.replace as Replacer);
  result = redactBlocks(result);
  return result.length > MAX_INPUT_CHARS ? cutAtCodePoint(result, MAX_INPUT_CHARS) : result;
}



