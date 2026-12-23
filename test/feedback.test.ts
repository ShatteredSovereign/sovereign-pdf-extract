import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildFeedbackReport, detectContext, feedbackUrl, redactText } from "../src/feedback.js";
import type { FeedbackContext, FeedbackInput } from "../src/feedback.js";

// Fake credentials are assembled at run time so no real-looking secret sits in the source file.
const glue = (...parts: string[]): string => parts.join("");
const alnum = (length: number, seed = 7): string => {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let state = seed;
  let out = "";
  for (let i = 0; i < length; i += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out += chars.charAt(state % chars.length);
  }
  return out;
};
const FAKE = {
  openai: glue("sk", "-", "proj-", alnum(40)),
  anthropic: glue("sk", "-", "ant-api03-", alnum(48)),
  github: glue("gh", "p_", alnum(36)),
  githubPat: glue("github", "_pat_", alnum(40)),
  google: glue("AI", "za", alnum(35)),
  xai: glue("xa", "i-", alnum(40)),
  aws: glue("AK", "IA", "ABCDEFGHIJKLMNOP"),
  slack: glue("xo", "xb-", "123456789012-", alnum(24)),
  npm: glue("npm", "_", alnum(36)),
  jwt: glue("ey", "J", alnum(20), ".ey", "J", alnum(20), ".", alnum(20)),
  stripe: glue("sk", "_live_", alnum(24)),
};
const ctx: FeedbackContext = {
  packageName: "sovereign-example",
  packageVersion: "1.2.3",
  nodeVersion: "v22.12.0",
  platform: "linux",
  arch: "x64",
  osRelease: "6.8.0",
  env: {},
  homeDir: "/home/fakeuser",
};
const opts = { env: {}, homeDir: "/home/fakeuser" };
const clean = (text: string, o = opts): string => redactText(text, o);

describe("redactText: keys and tokens", () => {
  it.each(Object.entries(FAKE))("removes a %s credential", (_name, secret) => {
    const out = clean("failed with " + secret + " while calling the API");
    expect(out).not.toContain(secret);
    expect(out).not.toContain(secret.slice(0, 14));
    expect(out).toContain("failed with");
    expect(out).toContain("while calling the API");
  });

  it("removes a credential that follows an underscore, quote, equals sign, slash or hyphen", () => {
    for (const lead of ["_", "'", "=", "/", "-", "(", ":"]) {
      expect(clean("x" + lead + FAKE.github)).not.toContain(FAKE.github.slice(4));
    }
  });

  it("does not eat words that merely end in a key prefix", () => {
    expect(clean("the task-manager and disk-usage reports are fine")).toBe("the task-manager and disk-usage reports are fine");
  });

  it("removes Bearer tokens in any letter case", () => {
    const token = alnum(30) + ".part-2";
    for (const word of ["Bearer", "bearer", "BEARER"]) {
      const out = clean("header " + word + " " + token + " end");
      expect(out).not.toContain(token);
      expect(out).toContain("end");
    }
  });

  it("keeps ordinary words after the word bearer", () => {
    expect(clean("a bearer authentication scheme")).toBe("a bearer authentication scheme");
  });

  it("removes the value of authorization, cookie and api-key headers, keeping the header name", () => {
    const out = clean(
      ["Authorization: Basic " + alnum(24), "Cookie: session=" + alnum(30) + "; other=1", '"x-api-key": "' + alnum(30) + '",', "Set-Cookie: a=b"].join("\n"),
    );
    expect(out).toBe(["Authorization: [REDACTED]", "Cookie: [REDACTED]", '"x-api-key": [REDACTED]', "Set-Cookie: [REDACTED]"].join("\n"));
  });

  it("removes secret-named assignments in JSON, YAML, dotenv and code", () => {
    const secret = "hunter2-" + alnum(6);
    const lines = [
      '{"apiKey": "' + secret + '", "n": 1}',
      "password: " + secret,
      "DB_PASSWORD=" + secret,
      "client_secret = '" + secret + "'",
      "const accessKey = " + secret + ";",
      "private_key=" + secret,
    ];
    for (const line of lines) expect(clean(line)).not.toContain(secret);
    expect(clean('{"apiKey": "' + secret + '", "n": 1}')).toContain('"n": 1');
  });

  it("removes command-line flag values but not the next flag", () => {
    const secret = alnum(20);
    expect(clean("run --api-key " + secret + " --verbose")).toBe("run --api-key [REDACTED] --verbose");
    expect(clean("run --token " + secret)).not.toContain(secret);
    expect(clean("run --password --verbose")).toBe("run --password --verbose");
  });

  it("removes a quoted command-line secret that contains spaces or escaped quotes", () => {
    for (const line of ['--password "my secret phrase"', "--password 'my secret phrase'", '--token "a b c"', '--password "my\\"secret"']) {
      const out = clean(line);
      expect(out).toMatch(/\[REDACTED\]$/);
      expect(out).not.toMatch(/secret|phrase|b c/);
      expect(clean(out)).toBe(out);
    }
  });

  it("removes a quoted assignment value that contains an escaped quote", () => {
    for (const line of ['password = "my\\"secret"', "password = 'my\\'secret'", 'TOKEN="a\\"b c"']) {
      const out = clean(line);
      expect(out).not.toContain("secret");
      expect(out).not.toContain("b c");
      expect(clean(out)).toBe(out);
    }
  });

  it("keeps an already redacted credential header that ends the text without a line break", () => {
    expect(clean("Authorization: [REDACTED]")).toBe("Authorization: [REDACTED]");
    expect(clean('Cookie: "[REDACTED]"')).toBe("Cookie: [REDACTED]");
    expect(clean("Authorization: [REDACTED]\nCookie: b=2")).toBe("Authorization: [REDACTED]\nCookie: [REDACTED]");
  });

  it("removes the value of a PHP or Ruby arrow assignment", () => {
    for (const line of ['"password" => "s3cret"', "password => s3cret", "'token' => 's3cret'"]) {
      const out = clean(line);
      expect(out).not.toContain("s3cret");
      expect(out).toContain("=>");
      expect(clean(out)).toBe(out);
    }
  });

  it("removes a quoted secret that spans several lines, and one whose closing quote is missing", () => {
    const closed = clean('PRIVATE_KEY="line1\nline2s3cret\nline3"\nafter: kept');
    expect(closed).not.toContain("s3cret");
    expect(closed).toContain("after: kept");
    expect(clean(closed)).toBe(closed);
    const open = clean('password = "unterminated\nstills3cret');
    expect(open).not.toContain("stills3cret");
    expect(clean(open)).toBe(open);
  });

  it("removes the indented lines of a YAML block value that names a secret, and keeps its neighbours", () => {
    const cases = [
      "password: |\n  mult1s3cret\n  second line\nnext: ok",
      "password: >-\n  folded s3cret\n    more\nother: 1",
      "db:\n  password: |\n    abc\n    def\n  host: kept",
      "- token: |\n    abc\n    def\n- name: kept",
      "password: |\n\n  after blank\nend: kept",
    ];
    for (const text of cases) {
      const out = clean(text);
      expect(out).not.toMatch(/s3cret|abc|def|second line|more|after blank/);
      expect(out).toMatch(/kept|ok|other: 1|- name: kept/);
      expect(clean(out)).toBe(out);
    }
    expect(clean("password: |\n")).toBe("password: [REDACTED]\n");
    expect(clean("password: |\n  [REDACTED]\nx: 1")).toBe("password: [REDACTED]\n  [REDACTED]\nx: 1");
    expect(clean("note: |\n  ordinary\n  text")).toBe("note: |\n  ordinary\n  text");
  });

  it("hides a home directory whose user name has a space and a capitalised second part", () => {
    expect(clean("Error in C:\\Users\\Jane Smith")).toBe("Error in ~");
    expect(clean("/home/alice Smith went")).toBe("~ went");
    expect(clean("see /Users/Bob Jones.")).toBe("see ~");
    expect(clean("C%3A%5CUsers%5CJane%20Smith")).toBe("~");
  });

  it("leaves a NUL that is not its own marker alone, and removes its marker even when it hides nothing", () => {
    expect(clean("a\u0000b plain")).toBe("a\u0000b plain");
    expect(clean("\u0000password: |\n  abc")).toBe("password: [REDACTED]\n  [REDACTED]");
  });

  it("removes a secret compared with === or ==", () => {
    expect(clean('if (password === "mys3cret")')).toBe("if (password === [REDACTED])");
    expect(clean('password == "mys3cret"')).toBe("password == [REDACTED]");
    expect(clean('password !== "mys3cret"')).toBe('password !== "mys3cret"');
  });

  it("removes the continuation lines of a multi-line quoted environment value", () => {
    expect(clean('export DATA="line1\ns3cret_line2"')).toBe("export DATA=[REDACTED]");
    expect(clean('DATA="line1\ns3cret_line2"\nNEXT=1')).toBe("DATA=[REDACTED]\nNEXT=1");
    expect(clean("DATA='line1\ns3cret2'\nafter")).toBe("DATA=[REDACTED]\nafter");
    expect(clean('DATA="closed"\nnext line')).toBe("DATA=[REDACTED]\nnext line");
    // A value that an earlier rule partly hid is still hidden to its end.
    expect(clean('password = sk-' + 'proj-' + 'FAKEFAKEFAKEFAKEFAKEFAKE1234!tail_secret')).toBe('password = [REDACTED]');
    expect(clean('password: |' + String.fromCharCode(10) + '  sk-' + 'proj-' + 'FAKEFAKEFAKEFAKEFAKEFAKE1234 tail secret' + String.fromCharCode(10) + 'next: kept')).toBe('password: [REDACTED]' + String.fromCharCode(10) + '  [REDACTED]' + String.fromCharCode(10) + 'next: kept');
    // An escaped quote does not end a multi-line environment value.
    const bs = String.fromCharCode(92);
    expect(clean('CUSTOM_DATA=' + String.fromCharCode(34) + 'line1' + bs + String.fromCharCode(34) + String.fromCharCode(10) + 'secret_line2' + String.fromCharCode(34))).not.toContain('secret_line2');
    // A known environment value that spans lines is hidden before its lines are joined.
    const multi = redactText('some_var=' + String.fromCharCode(34) + 'A' + String.fromCharCode(10) + 'B_secretpart' + String.fromCharCode(34), { env: { my_secret: 'A' + String.fromCharCode(10) + 'B_secretpart' } });
    expect(multi).not.toContain('B_secretpart');
    const two = redactText('x C' + String.fromCharCode(10) + 'D_secondpart y E' + String.fromCharCode(10) + 'F_thirdpart', { env: { first_secret: 'C' + String.fromCharCode(10) + 'D_secondpart', second_secret: 'E' + String.fromCharCode(10) + 'F_thirdpart' } });
    expect(two).toBe('x [REDACTED] y [REDACTED]');
    // A color code inside a secret or a home path does not let it slip past redaction.
    expect(redactText('su' + String.fromCharCode(27) + '[31mpersecretvalue123', { env: { API_KEY: 'supersecretvalue123' } })).toBe('[REDACTED]');
    expect(clean(String.fromCharCode(27) + '[31m/ho' + String.fromCharCode(27) + '[0mme/jane/x')).toBe('~/x');
    // A YAML list under a secret key is hidden, including later items.
    expect(clean('password:' + String.fromCharCode(10) + '  - listsecret1' + String.fromCharCode(10) + '  - listsecret2' + String.fromCharCode(10) + 'next: ok')).toBe('password:' + String.fromCharCode(10) + '  [REDACTED]' + String.fromCharCode(10) + '  [REDACTED]' + String.fromCharCode(10) + 'next: ok');
    expect(clean('password:' + String.fromCharCode(10) + 'next: ok')).toBe('password:' + String.fromCharCode(10) + '[REDACTED]');
    expect(clean('password:' + String.fromCharCode(10) + '  child: ok')).toBe('password:' + String.fromCharCode(10) + '  [REDACTED]');
    expect(clean('password:')).toBe('password:');
    expect(clean('note:' + String.fromCharCode(10) + '  - ordinary')).toBe('note:' + String.fromCharCode(10) + '  - ordinary');
    expect(clean('- password:' + String.fromCharCode(10) + '  - listsecret3' + String.fromCharCode(10) + '- name: kept')).toBe('- password:' + String.fromCharCode(10) + '  [REDACTED]' + String.fromCharCode(10) + '- name: kept');
    expect(clean('db:' + String.fromCharCode(10) + '    password:' + String.fromCharCode(10) + '  - less_indented')).toBe('db:' + String.fromCharCode(10) + '    password:' + String.fromCharCode(10) + '  [REDACTED]');
    // A home directory user name with several spaced words is hidden whole when a separator follows.
    const bs2 = String.fromCharCode(92);
    expect(clean('C:' + bs2 + 'Users' + bs2 + 'John Doe Smith' + bs2 + 'file')).toBe('~' + bs2 + 'file');
    expect(clean('C%3A%5CUsers%5CJohn%20Doe%20Smith%5Cfile')).toBe('~%5Cfile');
    // An environment secret whose own value has Windows line ends is still hidden.
    const crlf = String.fromCharCode(13) + String.fromCharCode(10);
    expect(redactText('log A' + crlf + 'B_secretpart end', { env: { my_secret: 'A' + crlf + 'B_secretpart' } })).toBe('log [REDACTED] end');
    expect(redactText('log A' + String.fromCharCode(10) + 'B_secretpart end', { env: { my_secret: 'A' + crlf + 'B_secretpart' } })).toBe('log [REDACTED] end');
    // Unquoted secrets may contain } or ), and backtick-quoted secrets may span lines.
    expect(clean('password=abc}def')).toBe('password=[REDACTED]');
    expect(clean('password: abc)def')).toBe('password: [REDACTED]');
    expect(clean('apiKey = ' + String.fromCharCode(96) + 'secretpart' + String.fromCharCode(96))).toBe('apiKey = [REDACTED]');
    expect(clean('const apiKey = ' + String.fromCharCode(96) + 'secret' + String.fromCharCode(10) + 'part2bq' + String.fromCharCode(96) + ';')).not.toContain('part2bq');
    expect(clean('const apiKey = ' + String.fromCharCode(96) + 'secret' + String.fromCharCode(10) + 'part2bq' + String.fromCharCode(96) + ';')).toContain(';');
    // YAML list items at the same indentation as the secret key are hidden too, but a sibling entry is kept.
    expect(clean('passwords:' + String.fromCharCode(10) + '- listsecret1' + String.fromCharCode(10) + '- listsecret2' + String.fromCharCode(10) + '- listsecret3' + String.fromCharCode(10) + 'next: ok')).toBe('passwords:' + String.fromCharCode(10) + '[REDACTED]' + String.fromCharCode(10) + '[REDACTED]' + String.fromCharCode(10) + '[REDACTED]' + String.fromCharCode(10) + 'next: ok');
    expect(clean('- password:' + String.fromCharCode(10) + '  - listsecret4' + String.fromCharCode(10) + '- name: kept')).toContain('- name: kept');
    // When one environment secret contains another, the longer one is hidden whole.
    expect(redactText('value secret_password end', { env: { A_KEY: 'secret', B_KEY: 'secret_password' } })).toBe('value [REDACTED] end');
    // Windows line ends (CRLF) must not leave the continuation of a multi-line value behind.
    expect(clean('MY_AUTH="line1\r\ns3cret_line2"\r\nnext')).toBe("MY_AUTH=[REDACTED]\nnext");
    expect(clean('password="s3cret\r\nmore s3cret"\r\nafter')).not.toContain("s3cret");
    expect(clean('NODE_ENV="a\nb"')).toBe('NODE_ENV="a b"');
    const unclosed = clean('DATA="line1\ns3cret continues\nmore s3cret\n\nafter blank');
    expect(unclosed).not.toContain("s3cret");
    expect(unclosed).toContain("after blank");
    expect(clean(unclosed)).toBe(unclosed);
    const many = 'DATA="open\n' + "s3cret\n".repeat(210);
    expect(clean(many)).not.toContain("s3cret");
  });

  it("removes an unquoted secret value that contains spaces, up to the end of the line or a comma", () => {
    expect(clean("password: correct horse battery staple")).toBe("password: [REDACTED]");
    expect(clean("password=my s3cret")).toBe("password=[REDACTED]");
    expect(clean("password: two words\nnext: kept")).toBe("password: [REDACTED]\nnext: kept");
    expect(clean('{"apiKey": abc def, "n": 1}')).toBe('{"apiKey": [REDACTED], "n": 1}');
    expect(clean("password: [REDACTED]")).toBe("password: [REDACTED]");
  });

  it("keeps token counts, which are numbers about usage and not secrets", () => {
    expect(clean('usage: {"total_tokens": 50, "max_tokens": "4096"}')).toBe('usage: {"total_tokens": 50, "max_tokens": "4096"}');
    expect(clean("token=123456")).toBe("token=[REDACTED]");
  });

  it("removes credentials embedded in URLs", () => {
    const out = clean("git clone https://user:" + alnum(12) + "@example.com/repo.git and https://" + FAKE.github + "@github.com/x/y");
    expect(out).toBe("git clone https://[REDACTED]@example.com/repo.git and https://[REDACTED]@github.com/x/y");
  });

  it("removes private key blocks, even when the end marker is missing", () => {
    const body = alnum(60);
    const begin = "-----BEGIN " + "PRIVATE KEY-----";
    const end = "-----END " + "PRIVATE KEY-----";
    expect(clean("a\n" + begin + "\n" + body + "\n" + end + "\nb")).toBe("a\n[REDACTED:private-key]\nb");
    expect(clean("a\n-----BEGIN " + "RSA PRIVATE KEY-----\n" + body)).toBe("a\n[REDACTED:private-key]");
  });

  it("removes long hex strings and long random-looking base64", () => {
    const hex = "0123456789abcdef".repeat(4);
    expect(clean("digest " + hex + " done")).toBe("digest [REDACTED:hex] done");
    const b64 = alnum(48, 99);
    expect(clean("blob " + b64 + "== done")).toBe("blob [REDACTED:secret] done");
  });

  it("leaves long ordinary words and paths alone", () => {
    const samples = [
      "internationalization-and-localization-helpers-for-everyone",
      "/usr/lib/node_modules/@typescript-eslint/typescript-estree/dist/parseSettings/index.js",
      "node_modules/.pnpm/@types+node@22.20.7/node_modules/@types/node/index.d.ts",
      "src/components/UserProfileSettingsPanelContainerWrapper/index.tsx",
    ];
    for (const sample of samples) expect(clean(sample)).toBe(sample);
  });
});

describe("redactText: environment values", () => {
  it("removes the value of a secret-looking environment variable wherever it appears", () => {
    const value = "not-a-real-" + alnum(10);
    const out = clean("saw " + value + " twice: " + value, { env: { MY_SERVICE_TOKEN: value, PATH: "/usr/bin" }, homeDir: "/home/fakeuser" });
    expect(out).toBe("saw [REDACTED] twice: [REDACTED]");
  });

  it("ignores short, numeric, boolean, undefined and PWD values", () => {
    const env = { A_TOKEN: "abc", B_TOKEN: "1234567", C_SECRET: "TRUE", D_KEY: undefined, PWD: "/work/dir", NAME: "plain-value" };
    expect(clean("abc 1234567 TRUE /work/dir plain-value", { env, homeDir: "/home/fakeuser" })).toBe("abc 1234567 TRUE /work/dir plain-value");
  });

  it("removes values from an environment dump but keeps harmless settings", () => {
    const dump = ["NODE_ENV=production", "CI=true", "HOME=/home/fakeuser", "EDITOR=vim -f", "export API_URL='https://x.test'", "COUNT=5", "set FOO=bar baz"].join("\n");
    expect(clean(dump)).toBe(
      ["NODE_ENV=production", "CI=true", "HOME=[REDACTED]", "EDITOR=[REDACTED]", "export API_URL=[REDACTED]", "COUNT=5", "set FOO=[REDACTED]"].join("\n"),
    );
  });

  it("removes inline VAR=value assignments in a command line", () => {
    expect(clean("ran FOO_BAR=secretish node app.js and NODE_ENV=test and N=1 and X_Y='a b' c")).toBe(
      "ran FOO_BAR=[REDACTED] node app.js and NODE_ENV=test and N=1 and X_Y=[REDACTED] c",
    );
  });
});

describe("redactText: people and places", () => {
  it("removes e-mail addresses but not package versions", () => {
    expect(clean("write to Jane.Doe+tag@example.co.uk or a@b.io")).toBe("write to [REDACTED:email] or [REDACTED:email]");
    expect(clean("sovereign-example@1.2.3 and pkg@2.0.0-beta.1 and @scope/pkg@3.1.4")).toBe("sovereign-example@1.2.3 and pkg@2.0.0-beta.1 and @scope/pkg@3.1.4");
  });

  it("replaces the home directory in every spelling", () => {
    const home = "C:\\Users\\Fake User";
    const o = { env: {}, homeDir: home };
    expect(clean("C:\\Users\\Fake User\\proj\\a.ts", o)).toBe("~\\proj\\a.ts");
    expect(clean("C:/Users/Fake User/proj/a.ts", o)).toBe("~/proj/a.ts");
    expect(clean("c:\\users\\fake user\\proj", o)).toBe("~\\proj");
    expect(clean('{"p":"C:\\\\Users\\\\Fake User\\\\proj"}', o)).toBe('{"p":"~\\\\proj"}');
    expect(clean("C:\\Users\\Fake User\\", o)).toBe("~\\");
  });

  it("replaces other people's home directories on every system", () => {
    expect(clean("/home/someone/app/x.js")).toBe("~/app/x.js");
    expect(clean("/Users/someone/Library/x")).toBe("~/Library/x");
    expect(clean("D:\\Users\\someone\\a")).toBe("~\\a");
    expect(clean("file:///C:/Users/someone/a.txt")).toBe("file:///~/a.txt");
    expect(clean("at /root/app and /root")).toBe("at ~/app and ~");
    expect(clean("C%3A%5CUsers%5Csomeone%5Cx")).toBe("~%5Cx");
    expect(clean("/rooted/path /usr/root-dir")).toBe("/rooted/path /usr/root-dir");
  });

  it("replaces home directories whose user name contains a space, when the path continues", () => {
    expect(clean("C:\\Users\\John Doe\\z")).toBe("~\\z");
    expect(clean("/home/john doe/z")).toBe("~/z");
    expect(clean("/Users/a b/c d/e")).toBe("~/c d/e");
    expect(clean("/home/john doe is here")).toBe("~ doe is here");
    expect(clean("C:\\Users\\John Doe")).toBe("~");
  });

  it("replaces URL-encoded home directories on Linux and macOS, including names with %20", () => {
    expect(clean("file:%2Fhome%2Falice%2Fx")).toBe("file:~%2Fx");
    expect(clean("%2FUsers%2Fbob%2Fy")).toBe("~%2Fy");
    expect(clean("file:%2Fhome%2Fjohn%20doe%2Fx")).toBe("file:~%2Fx");
    expect(clean("C%3A%5CUsers%5CJohn%20Doe%5Cz")).toBe("~%5Cz");
    expect(clean("a%20b")).toBe("a%20b");
    expect(clean("file:%2Fhome%2Fjane%20smith%20here")).toBe("file:~%20smith%20here");
  });

  it("does not turn a longer name into a home directory match", () => {
    expect(clean("/home/fakeuser2/x /home/fakeuser/x", opts)).toBe("~/x ~/x");
    expect(clean("/home/fakeuser-old/x", opts)).toBe("~/x");
  });

  it("ignores a home directory that would match everything", () => {
    expect(clean("/a/b", { env: {}, homeDir: "/" })).toBe("/a/b");
    expect(clean("/a/b", { env: {}, homeDir: "" })).toBe("/a/b");
    expect(clean("/a/b", { env: {}, homeDir: "///" })).toBe("/a/b");
  });

  it("matches a home directory written with trailing separators", () => {
    for (const home of ["/home/fakeuser/", "/home/fakeuser///", "/home/fakeuser\\", "/home/fakeuser/\\/"]) {
      expect(clean("see /home/fakeuser/notes and /home/fakeuser end", { env: {}, homeDir: home })).toBe("see ~/notes and ~ end");
    }
    expect(clean("C:\\Users\\fake\\a", { env: {}, homeDir: "C:\\Users\\fake\\" })).toBe("~\\a");
  });

  it("trims a long run of trailing separators from the home directory", () => {
    const slashes = "/".repeat(20_000) + "\\".repeat(20_000);
    const home = "/home/fakeuser" + slashes;
    expect(clean("see " + home + "file", { env: {}, homeDir: home })).toBe("see ~" + slashes + "file");
  });

  it("uses the current user's home directory and environment by default", () => {
    expect(redactText("plain text")).toBe("plain text");
  });

  it("strips terminal colour codes", () => {
    expect(clean("\u001b[31mred\u001b[0m text")).toBe("red text");
  });
});

describe("redactText: robustness", () => {
  it("is idempotent on a pile of secrets", () => {
    const pile = [
      ...Object.values(FAKE),
      "Authorization: Bearer " + alnum(20),
      "DB_URL=postgres://u:" + alnum(8) + "@h/db",
      "api_key: " + alnum(12),
      "/home/someone/x a@b.com " + "ab".repeat(20),
      "export TOKEN=" + alnum(12),
      "--password " + alnum(9),
      "-----BEGIN " + "PRIVATE KEY-----\n" + alnum(30),
    ].join("\n");
    const once = clean(pile);
    expect(clean(once)).toBe(once);
  });

  it("handles hostile input in linear time", () => {
    const big = 190_000;
    const inputs = [
      "a".repeat(big),
      "a.".repeat(big / 2),
      "a@".repeat(big / 2),
      "://".repeat(big / 3),
      "token ".repeat(big / 6),
      "/Users/".repeat(big / 7),
      "-----BEGIN PRIVATE KEY-----".repeat(big / 27),
      "A1".repeat(big / 2),
      "X=".repeat(big / 2),
      "sk-sk-".repeat(big / 6),
      " ".repeat(big) + "token=",
      "token" + " ".repeat(big) + "x",
    ];
    const started = Date.now();
    for (const input of inputs) clean(input);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("redacts a secret that the length limit would otherwise cut in half", () => {
    const value = "Zq9EnvSecretValue123";
    const out = redactText("x".repeat(199_990) + " " + value + " tail", { env: { MY_SECRET: value }, homeDir: "/home/nobody" });
    expect(out.length).toBeLessThanOrEqual(200_000);
    expect(out).not.toContain("Zq9Env");
    const cutToken = clean("y".repeat(199_990) + " sk-" + "Ab3".repeat(10) + " tail");
    expect(cutToken).not.toContain("sk-Ab3");
  });

  it("cuts very long input", () => {
    expect(clean("x".repeat(250_000)).length).toBe(200_000);
  });

  it("removes several different secrets on one line", () => {
    const out = clean([FAKE.openai, FAKE.github, FAKE.google, "me@example.com", "/home/someone/f"].join(" "));
    expect(out).toBe("[REDACTED] [REDACTED] [REDACTED] [REDACTED:email] ~/f");
  });
});

const input: FeedbackInput = { kind: "bug", title: "  Crash on\n start ", description: "It crashed.", steps: "1. run", expected: "no crash", actual: "stack trace", error: "boom" };

describe("buildFeedbackReport", () => {
  it("fills a bug report from the input and the machine", () => {
    const report = buildFeedbackReport(input, ctx);
    expect(report).toMatchObject({ kind: "bug", owner: "ShatteredSovereign", repo: "sovereign-example", title: "Crash on start", template: "bug_report.yml" });
    const byId = Object.fromEntries(report.fields.map((f) => [f.id, f.value]));
    expect(byId).toEqual({
      "what-happened": "It crashed.\n\nWhat I saw: stack trace",
      expected: "no crash",
      reproduce: "1. run",
      version: "sovereign-example@1.2.3",
      node: "v22.12.0",
      os: "linux 6.8.0 (x64)",
      logs: "boom",
    });
  });

  it("fills a feature request and leaves the logs and Node fields out", () => {
    const report = buildFeedbackReport({ kind: "feature", title: "Add X", description: "I need X", proposal: "do X", alternatives: "Y" }, ctx);
    expect(report.template).toBe("feature_request.yml");
    expect(report.fields.map((f) => f.id)).toEqual(["problem", "proposal", "alternatives", "version"]);
  });

  it("fills a feature request that has only a problem", () => {
    const report = buildFeedbackReport({ kind: "feature", title: "t", description: "d" }, ctx);
    expect(report.fields.map((f) => f.id)).toEqual(["problem", "version"]);
  });

  it("leaves empty sections out so the form asks for them", () => {
    const report = buildFeedbackReport({ kind: "bug", title: "t", description: "d", actual: "" }, ctx);
    expect(report.fields.map((f) => f.id)).toEqual(["what-happened", "version", "node", "os"]);
  });

  it("attaches an Error's stack, with the stack's home path and secrets removed", () => {
    const secret = FAKE.openai;
    const error = new Error("auth failed for " + secret);
    error.stack = "Error: auth failed for " + secret + "\n    at run (/home/fakeuser/proj/a.ts:1:1)";
    const logs = buildFeedbackReport({ ...input, error }, ctx).fields.find((f) => f.id === "logs");
    expect(logs?.value).toBe("Error: auth failed for [REDACTED]\n    at run (~/proj/a.ts:1:1)");
    const stackless = new Error("no stack");
    delete stackless.stack;
    expect(buildFeedbackReport({ ...input, error: stackless }, ctx).fields.find((f) => f.id === "logs")?.value).toBe("Error: no stack");
  });

  it("redacts the title and every section, and uses the context's environment", () => {
    const report = buildFeedbackReport(
      { ...input, title: "key " + FAKE.github + " fails", description: "mail me@example.com", steps: "cat /home/fakeuser/.env", expected: "my-very-private-value stays hidden" },
      { ...ctx, env: { SOME_TOKEN: "my-very-private-value" } },
    );
    const text = JSON.stringify(report);
    expect(text).not.toContain(FAKE.github);
    expect(text).not.toContain("me@example.com");
    expect(text).not.toContain("fakeuser");
    expect(text).not.toContain("my-very-private-value");
  });

  it("caps the title and does not cut a character in half", () => {
    const report = buildFeedbackReport({ ...input, title: "w".repeat(119) + "😀😀" }, ctx);
    expect(report.title).toBe("w".repeat(119));
    expect(buildFeedbackReport({ ...input, title: "w".repeat(300) }, ctx).title).toHaveLength(120);
  });

  it("lists the editor when there is one and respects the owner", () => {
    const report = buildFeedbackReport(input, { ...ctx, owner: "someone", editor: "VS Code 1.99.0" });
    expect(report.owner).toBe("someone");
    expect(report.fields.find((f) => f.id === "editor")?.value).toBe("VS Code 1.99.0");
    expect(buildFeedbackReport(input, ctx).fields.some((f) => f.id === "editor")).toBe(false);
  });

  it("reads the machine from the running process when the context leaves it out", () => {
    const report = buildFeedbackReport(input, { packageName: "p", packageVersion: "1" });
    const os = report.fields.find((f) => f.id === "os")?.value ?? "";
    expect(os).toContain(process.platform);
    expect(report.fields.find((f) => f.id === "node")?.value).toBe(process.version);
    const detected = detectContext("p", "1");
    expect(detected).toMatchObject({ packageName: "p", packageVersion: "1", nodeVersion: process.version, platform: process.platform });
  });
});

describe("feedbackUrl", () => {
  const report = buildFeedbackReport(input, ctx);

  it("makes a pre-filled new-issue link whose parameters decode to the report", () => {
    const link = feedbackUrl(report);
    const url = new URL(link.url);
    expect(url.origin + url.pathname).toBe("https://github.com/ShatteredSovereign/sovereign-example/issues/new");
    expect(url.searchParams.get("template")).toBe("bug_report.yml");
    expect(url.searchParams.get("title")).toBe("Crash on start");
    for (const field of report.fields) expect(url.searchParams.get(field.id)).toBe(field.value);
    expect(link.truncated).toBe(false);
    expect(link.url).not.toContain("+");
  });

  it("writes the full text as Markdown, fencing logs safely", () => {
    const tricky = buildFeedbackReport({ ...input, error: "a\n" + "~~~" + "\u0060\u0060\u0060js\nx\n\u0060\u0060\u0060" }, ctx);
    const body = feedbackUrl(tricky).body;
    expect(body).toContain("### What happened?\n\nIt crashed.");
    expect(body).toContain("### Output or error messages\n\n\u0060\u0060\u0060\u0060text\na");
    expect(body.endsWith("\u0060\u0060\u0060\u0060")).toBe(true);
    expect(feedbackUrl(report).body).toContain("\u0060\u0060\u0060text\nboom\n\u0060\u0060\u0060");
  });

  it("shortens the longest sections to fit, keeps the start, and says so", () => {
    const long = buildFeedbackReport({ ...input, error: "Z".repeat(20_000) + "tail", steps: "S".repeat(9_000) }, ctx);
    const link = feedbackUrl(long);
    expect(link.url.length).toBeLessThanOrEqual(6000);
    expect(link.truncated).toBe(true);
    const logs = new URL(link.url).searchParams.get("logs") ?? "";
    expect(logs.startsWith("ZZZZ")).toBe(true);
    expect(logs).toContain("[shortened to fit the link]");
    expect(logs.split("[shortened").length).toBe(2);
    expect(link.body).toContain("Z".repeat(20_000) + "tail");
  });

  it("keeps the link within the limit when sections are CJK or emoji, which grow when encoded", () => {
    for (const ch of ["\u6f22", "\u{1F600}", '"']) {
      const wide = buildFeedbackReport({ ...input, description: ch.repeat(3_000), steps: ch.repeat(3_000), expected: ch.repeat(3_000), error: ch.repeat(3_000) }, ctx);
      const link = feedbackUrl(wide);
      expect(link.truncated).toBe(true);
      expect(link.url.length).toBeLessThanOrEqual(6000);
      expect(feedbackUrl(wide, { maxLength: 3000 }).url.length).toBeLessThanOrEqual(3000);
    }
  });

  it("never splits an emoji when shortening", () => {
    const emoji = buildFeedbackReport({ ...input, error: "😀".repeat(8_000) }, ctx);
    const logs = new URL(feedbackUrl(emoji).url).searchParams.get("logs") ?? "";
    expect(logs).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(logs).not.toContain("\uFFFD");
  });

  it("honours a custom limit and gives up gracefully when nothing more can be cut", () => {
    const wordy = buildFeedbackReport({ ...input, steps: "step ".repeat(200) }, ctx);
    const small = feedbackUrl(wordy, { maxLength: 400 });
    expect(small.truncated).toBe(true);
    expect(small.url.length).toBeLessThan(feedbackUrl(wordy).url.length);
    const tiny = feedbackUrl(wordy, { maxLength: 10 });
    expect(tiny.url.startsWith("https://github.com/")).toBe(true);
    // Even a short report is shortened when the limit is impossibly small, and the link is still returned.
    expect(tiny.truncated).toBe(true);
    expect(feedbackUrl(report, { maxLength: 10 }).url.length).toBeLessThan(feedbackUrl(report).url.length);
  });
});

describe("issue forms", () => {
  const ids = (file: string): string[] =>
    [...readFileSync(join(process.cwd(), ".github", "ISSUE_TEMPLATE", file), "utf8").matchAll(/^\s+id:\s*(\S+)\s*$/gm)].map((m) => m[1] ?? "");

  it("have a field for everything a report fills in", () => {
    const bug = buildFeedbackReport({ ...input, error: "e" }, ctx);
    expect(ids("bug_report.yml")).toEqual(expect.arrayContaining(bug.fields.map((f) => f.id)));
    const feature = buildFeedbackReport({ kind: "feature", title: "t", description: "d", proposal: "p", alternatives: "a" }, ctx);
    expect(ids("feature_request.yml")).toEqual(expect.arrayContaining(feature.fields.map((f) => f.id)));
  });

  it("carry the bug and enhancement labels", () => {
    const read = (file: string): string => readFileSync(join(process.cwd(), ".github", "ISSUE_TEMPLATE", file), "utf8");
    expect(read("bug_report.yml")).toMatch(/^labels: \[bug\]$/m);
    expect(read("feature_request.yml")).toMatch(/^labels: \[enhancement\]$/m);
  });
});

describe("redactText: separators, escaped spaces, block scalars and blank lines", () => {
  it("hides an unquoted value that holds a separator with no space after it", () => {
    expect(clean("password: mySecret&123\n")).toBe("password: [REDACTED]\n");
    expect(clean("password: my;Secret,123 end\n")).toBe("password: [REDACTED]\n");
  });

  it("still stops a value at a separator that is followed by a space or a quote", () => {
    expect(clean('{"apiKey": abc, "n": 1}')).toBe('{"apiKey": [REDACTED], "n": 1}');
    expect(clean("secret=abc; next=1")).toBe("secret=[REDACTED]; next=1");
  });

  it("hides a flag value and an inline environment value that use escaped spaces", () => {
    expect(clean("run --password my\\ secret\\ password done")).toBe("run --password [REDACTED] done");
    expect(clean("x DB_URL=my\\ secret\\ key done")).toBe("x DB_URL=[REDACTED] done");
  });

  it("hides a YAML block scalar with an indentation indicator", () => {
    expect(clean("password: |2\n  secret3\nnext: x")).toBe("password: [REDACTED]\n  [REDACTED]\nnext: x");
    expect(clean("token: >-\n  secret3\nnext: x")).toBe("token: [REDACTED]\n  [REDACTED]\nnext: x");
    expect(clean("token: |+2\n  secret3\nnext: x")).not.toContain("secret3");
  });

  it("hides list items that are mappings under a plain secret key", () => {
    const out = clean("password:\n- value: secret1\n- other: secret2\nafter");
    expect(out).not.toContain("secret1");
    expect(out).not.toContain("secret2");
    expect(out).toContain("after");
  });

  it("keeps sibling entries when the secret key is itself a list entry", () => {
    const out = clean("- password:\n  hunter22\n- name: keep");
    expect(out).not.toContain("hunter22");
    expect(out).toContain("- name: keep");
  });

  it("hides a YAML list that starts after blank lines", () => {
    const out = clean("password:\n\n  - secret4\n  - secret5\nafter");
    expect(out).not.toContain("secret4");
    expect(out).not.toContain("secret5");
    expect(out).toContain("after");
  });

  it("does not treat a secret key followed only by blank lines as a list", () => {
    expect(clean("password:\n\n")).toBe("password:\n\n");
  });

  it("takes a lowercase word that ends the line as part of a spaced user name", () => {
    const own = { env: {}, homeDir: "/home/other" };
    expect(clean("log at /home/john doe", own)).toBe("log at ~");
    expect(clean("log at /home/john doe\nnext", own)).toBe("log at ~\nnext");
    expect(clean("log at /home/john doe\r\nnext", own)).not.toContain("doe");
    expect(clean("log at /home/john doe now", own)).toBe("log at ~ doe now");
  });

  it("ignores an environment value made only of whitespace", () => {
    expect(clean("line1\nline2", { env: { API_KEY: "\n" }, homeDir: "/home/fakeuser" })).toBe("line1\nline2");
    expect(clean("a      b", { env: { API_KEY: "      " }, homeDir: "/home/fakeuser" })).toBe("a      b");
    expect(clean("a\n \n \nb", { env: { API_KEY: "\n \n \n" }, homeDir: "/home/fakeuser" })).toBe("a\n \n \nb");
  });
});

describe("redactText: continuation lines, nested values and credential flags", () => {
  it("hides a quote that sits inside an unquoted value", () => {
    expect(clean('password: abc"def ghi')).toBe("password: [REDACTED]");
  });

  it("hides lines indented under a secret key that has a value on its own line", () => {
    expect(clean("password: abc\n  continued-secret\nnext: 1")).toBe("password: [REDACTED]\n  [REDACTED]\nnext: 1");
    const shell = clean("PASSWORD=abc\\\n  def\nnext");
    expect(shell).not.toContain("def");
    expect(shell).toContain("next");
    expect(clean("- token: abc\n    more\n- name: keep")).toBe("- token: [REDACTED]\n    [REDACTED]\n- name: keep");
  });

  it("does not touch lines at the same indentation after a secret with a value", () => {
    expect(clean("password: abc\nnext: 1\n  deeper: 2")).toBe("password: [REDACTED]\nnext: 1\n  deeper: 2");
  });

  it("hides every line of a nested mapping under an empty secret key", () => {
    const out = clean("password:\n  nested: secret6\n  other: secret7\nnext: 1");
    expect(out).not.toContain("secret6");
    expect(out).not.toContain("secret7");
    expect(out).toContain("next: 1");
    expect(clean("credential:\n  user: u27\n  pw: p27")).not.toMatch(/u27|p27/);
  });

  it("leaves a secret key with nothing under it alone", () => {
        expect(clean("password:\n")).toBe("password:\n");
  });

  it("knows passphrase and ssh key names", () => {
    expect(clean("passphrase: secret18")).toBe("passphrase: [REDACTED]");
    expect(clean("ssh_key: secret25")).toBe("ssh_key: [REDACTED]");
  });

  it("hides the user:password given to -u or --user", () => {
    expect(clean("curl -u admin:hunter2 http://x")).toBe("curl -u [REDACTED] http://x");
    expect(clean("curl --user admin:hunter2")).toBe("curl --user [REDACTED]");
    expect(clean("curl --proxy-user a:b\\ c d")).toBe("curl --proxy-user [REDACTED] d");
  });

  it("leaves -u with a plain name, and text that merely contains -u, alone", () => {
    expect(clean("ls -u name")).toBe("ls -u name");
    expect(clean("run-u a:b")).toBe("run-u a:b");
    expect(clean("curl -u -v a:b")).toBe("curl -u -v a:b");
  });
});
