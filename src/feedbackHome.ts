/**
 * Home-directory and environment-value redaction helpers for feedback reports.
 *
 * @packageDocumentation
 */

const MARK = "[REDACTED]";
const ENV_NAME_SECRET = /key|token|secret|passw|credential|auth|cookie|session|private|jwt|bearer|api|pat|oauth|dsn|webhook/i;

/** Redact a matched home directory path. */
export function redactHome(match: string, extra: string | undefined, ...rest: unknown[]): string {
  if (extra === undefined || /^ [A-Z]/.test(extra)) return "~";
  const offset = rest[0] as number;
  const whole = rest[1] as string;
  // A word that ends the line is taken as part of the name too: hiding a bit too much is safer than leaking a surname.
  const after = whole.charAt(offset + match.length);
  return after === "" || after === "\n" || after === "\r" ? "~" : "~" + extra;
}

/** Same as {@link redactHome}, for URL-encoded paths where a space is written %20. */
/** Redact a URL-encoded home directory path. */
export function redactEncodedHome(_match: string, extra: string | undefined): string {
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
/** Replace all variants of the local home directory with ~. */
export function replaceHome(text: string, homeDir: string): string {
  if (homeDir.length < 3 || /^[\\/]+$/.test(homeDir)) return text;
  const trimmed = trimTrailingSeparators(homeDir);
  const alternatives = pathVariants(trimmed).map(escapeRegExp).join("|");
  return text.replace(new RegExp("(?:" + alternatives + ")(?![A-Za-z0-9_-])", "gi"), "~");
}

/** Replace every occurrence of the value of each secret-looking environment variable. */
/** Redact secret-looking environment variable values from text. */
export function replaceEnvValues(text: string, env: Readonly<Record<string, string | undefined>>): string {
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
/** Redact multi-line secret environment variable values from text. */
export function replaceMultilineEnvValues(text: string, env: Readonly<Record<string, string | undefined>>): string {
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
/** Join quoted multi-line env assignments before single-line redaction. */
export function joinMultilineEnvValues(text: string): string {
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
const MAX_MULTILINE_ENV_LINES = 200;

function closingLine(lines: readonly string[], start: number): number {
  const line = lines[start] as string;
  const open = /^[ \t]*(?:export[ \t]+|set[ \t]+)?[A-Za-z_][A-Za-z0-9_]*=[ \t]*(["'\x60])/.exec(line);
  const quote = open?.[1];
  if (open === null || quote === undefined || hasClosingQuote(line.slice(open[0].length), quote)) return start;
  for (let j = start + 1; j < lines.length && j - start <= MAX_MULTILINE_ENV_LINES; j++) {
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

/** Internal sentinel marking secret block headers. */
export const BLOCK_MARK = "\u0000";

/** A "- item" line. A "- key: value" entry counts only under a plain secret key, not when the key itself is a list entry. */
function isListItem(trimmed: string, allowMapping: boolean): boolean {
  return /^-[ \t]+\S/.test(trimmed) && (allowMapping || !/^-[ \t]+[^:\s]+:(\s|$)/.test(trimmed));
}

/** Whether a line continues a YAML list whose items sit at the same indentation as the secret key. */
interface BlockLineCheck {
  readonly trimmed: string;
  readonly indent: number;
  readonly headerIndent: number | undefined;
  readonly next: string;
  readonly dashHeader: boolean;
}

function isSameIndentListItem(ctx: BlockLineCheck): boolean {
  if (ctx.indent !== ctx.headerIndent) return false;
  if (isListItem(ctx.trimmed, !ctx.dashHeader)) return true;
  return ctx.trimmed === MARK && isListItem(ctx.next.trim(), !ctx.dashHeader);
}

function stripBlockMark(
  line: string,
  index: number,
  markedLines: Set<number>,
  dashLines: Set<number>,
): string {
  const at = line.search(/\S/);
  const dash = /^(?:-[ \t]+)/.exec(line.slice(Math.max(at, 0)));
  const spot = Math.max(at, 0) + (dash === null ? 0 : dash[0].length);
  if (at < 0 || !line.startsWith(BLOCK_MARK, spot)) return line;
  markedLines.add(index);
  if (dash !== null) dashLines.add(index);
  return line.slice(0, spot) + line.slice(spot + BLOCK_MARK.length);
}

interface RedactBlockState {
  hideDeeperThan: number | undefined;
  dashHeader: boolean;
}

function redactSingleBlockLine(
  clean: string,
  nextLine: string,
  state: RedactBlockState,
): string {
  const indent = clean.length - clean.trimStart().length;
  const trimmed = clean.trim();
  const sameIndent = isSameIndentListItem({
    trimmed,
    indent,
    headerIndent: state.hideDeeperThan,
    next: nextLine,
    dashHeader: state.dashHeader,
  });
  if (state.hideDeeperThan !== undefined && trimmed !== "" && indent <= state.hideDeeperThan && !sameIndent) {
    state.hideDeeperThan = undefined;
  }
  if (state.hideDeeperThan === undefined || trimmed === "" || trimmed === MARK) return clean;
  return clean.slice(0, indent) + MARK;
}

/** Hide the lines indented under each marked YAML block header, then drop the markers. */
/** Redact indented secret blocks marked during rule matching. */
export function redactBlocks(text: string): string {
  if (!text.includes(BLOCK_MARK)) return text;
  const markedLines = new Set<number>();
  const dashLines = new Set<number>();
  const lines = text.split("\n").map((line, index) => stripBlockMark(line, index, markedLines, dashLines));
  const state: RedactBlockState = { hideDeeperThan: undefined, dashHeader: false };
  return lines
    .map((clean, index) => {
      const result = redactSingleBlockLine(clean, lines[index + 1] ?? "", state);
      if (markedLines.has(index)) {
        state.hideDeeperThan = clean.length - clean.trimStart().length;
        state.dashHeader = dashLines.has(index);
      }
      return result;
    })
    .join("\n");
}

/**
 * Replace a home directory with ~. A following word is part of the user name only when it starts
 * with a capital letter ("C:\Users\Jane Smith"); otherwise it is ordinary text and stays.
 */


