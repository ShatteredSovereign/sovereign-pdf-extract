import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { parseExtractArgs } from "../src/cliArgs.js";
import { cliMain } from "../src/cliMain.js";
import { formatReviewSummaryLine, sanitizeTerminalText } from "../src/extractCli.js";
import { extractAmountTokens, isAmountToken, parsePageSpec } from "../src/geometry.js";
import type { FeedbackProcess } from "../src/feedbackSystem.js";
import { buildFinancialTablePdf, buildHostileActionsAndFormsPdf } from "./pdfFixtureBuilder.js";
import { TEST_FONT_FAMILY } from "./fixtures/fonts/registerTestFont.js";

function makeIo(): {
  out: (t: string) => void;
  err: (t: string) => void;
  stdout: () => string;
  stderr: () => string;
} {
  let o = "";
  let e = "";
  return {
    out: (t: string): void => { o += t; },
    err: (t: string): void => { e += t; },
    stdout: (): string => o,
    stderr: (): string => e,
  };
}

function makeFakeProc(): FeedbackProcess {
  return {
    stdin: new PassThrough(),
    stdout: { isTTY: false, write: (): boolean => true },
    stderr: { isTTY: false, write: (): boolean => true },
    env: {},
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    home: "/tmp",
    cwd: "/tmp",
    spawn: (): never => { throw new Error("not used"); },
  } as unknown as FeedbackProcess;
}

describe("CLI, argument parsing, geometry helpers and feedback command", () => {
  it("parses page specs and amount tokens accurately", () => {
    expect(parsePageSpec("1-3,7,2")).toEqual([1, 2, 3, 7]);
    expect(() => parsePageSpec("")).toThrow();
    expect(() => parsePageSpec("5-2")).toThrow();
    expect(() => parsePageSpec("abc")).toThrow();

    expect(isAmountToken("$1,234.56")).toBe(true);
    expect(isAmountToken("(450.00)")).toBe(true);
    expect(isAmountToken("120.00 CR")).toBe(true);
    expect(isAmountToken("Account")).toBe(false);
    expect(extractAmountTokens("Total $1,250.00 vs ($300.50)")).toEqual(["$1,250.00", "($300.50)"]);
  });

  it("strips leading and trailing punctuation from amount tokens, including long runs", () => {
    expect(extractAmountTokens(",,$1,250.00;; ::(300.50): ;,, ./;: 42.00, x,,")).toEqual(["$1,250.00", "(300.50)", "42.00"]);
    const run = ",".repeat(200_000);
    const started = performance.now();
    expect(extractAmountTokens(run + " " + run + "12.50" + run + " x" + run)).toEqual(["12.50"]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("parses extract CLI options and rejects bad flags", () => {
    const ok = parseExtractArgs([
      "doc.pdf",
      "--json",
      "--layout",
      "--review",
      "--fail-on-review=review_recommended",
      "--ocr",
      "tesseract",
      "--ocr-dpi",
      "200",
      "--pages",
      "1-2",
      "--max-pages",
      "10",
      "--timeout-ms",
      "5000",
      "--memory-mb",
      "512",
      "--no-isolate",
    ]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.args.ocr).toBe("tesseract");
      expect(ok.args.ocrDpi).toBe(200);
      expect(ok.args.pages).toEqual([1, 2]);
      expect(ok.args.failOnReview).toBe("review_recommended");
    }

    expect(parseExtractArgs([]).ok).toBe(false);
    expect(parseExtractArgs(["--bogus"]).ok).toBe(false);
    expect(parseExtractArgs(["a.pdf", "--ocr-dpi", "zero"]).ok).toBe(false);
    expect(parseExtractArgs(["a.pdf", "--fail-on-review=clean"]).ok).toBe(false);
  });

  it("sanitizes terminal control and bidi characters", () => {
    const dirty = "ok\x1b[31m\u202eevil";
    const clean = sanitizeTerminalText(dirty);
    expect(clean).not.toContain("\x1b");
    expect(clean).toContain("\\u001b");
    expect(clean).toContain("\\u202e");
  });

  it("runs cliMain extract end-to-end with exit codes 0, 1, 2 and 3", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-"));
    const pkg = { name: "sovereign-pdf-extract", version: "0.1.0" };
    try {
      const cleanPath = join(tmp, "clean.pdf");
      const hostilePath = join(tmp, "hostile.pdf");
      writeFileSync(cleanPath, buildFinancialTablePdf());
      writeFileSync(hostilePath, buildHostileActionsAndFormsPdf());

      // --version -> 0
      const ioVer = makeIo();
      expect(await cliMain(["--version"], pkg, ioVer, makeFakeProc())).toBe(0);
      expect(ioVer.stdout().trim()).toBe("0.1.0");

      // unknown command -> 2
      const ioBad = makeIo();
      expect(await cliMain(["nope"], pkg, ioBad, makeFakeProc())).toBe(2);

      // missing file -> 1
      const ioMiss = makeIo();
      expect(await cliMain(["extract", join(tmp, "missing.pdf")], pkg, ioMiss, makeFakeProc())).toBe(1);

      // clean PDF with --json --layout --review -> 0
      const ioClean = makeIo();
      expect(
        await cliMain(["extract", cleanPath, "--json", "--layout", "--review", "--no-isolate"], pkg, ioClean, makeFakeProc()),
      ).toBe(0);
      const cleanJson = JSON.parse(ioClean.stdout()) as { pages: unknown[]; review: { tier: string } };
      expect(cleanJson.pages).toHaveLength(1);
      expect(cleanJson.review.tier).toBe("clean");

      // hostile PDF with --fail-on-review=review_recommended -> exit 3
      const ioFail = makeIo();
      expect(
        await cliMain(
          ["extract", hostilePath, "--review", "--fail-on-review=review_recommended", "--no-isolate"],
          pkg,
          ioFail,
          makeFakeProc(),
        ),
      ).toBe(3);
      expect(ioFail.stderr()).toContain("review: score");

      // formatReviewSummaryLine coverage
      const line = formatReviewSummaryLine({
        version: 1,
        fidelityScore: 88,
        tier: "review_recommended",
        flags: [],
        omitted: {},
        scanIncomplete: false,
        stats: { inputBytes: 1, textChars: 1, partsRead: 1, mediaBytes: 0, pagesTotal: 1, pagesRead: 1, pagesOcrd: 0, imagesFound: 0 },
      });
      expect(line).toBe("review: score 88, review_recommended, 0 flags");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports --help, --password-stdin, --export-escalations and feedback command via cliMain", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-extra-"));
    const pkg = { name: "sovereign-pdf-extract", version: "0.1.0" };
    try {
      const ioHelp = makeIo();
      expect(await cliMain(["--help"], pkg, ioHelp, makeFakeProc())).toBe(0);
      expect(ioHelp.stdout()).toContain("sovereign-pdf-extract");

      const ioExHelp = makeIo();
      expect(await cliMain(["extract", "--help"], pkg, ioExHelp, makeFakeProc())).toBe(0);
      expect(ioExHelp.stdout()).toContain("--export-escalations");

      const cleanPath = join(tmp, "clean.pdf");
      writeFileSync(cleanPath, buildFinancialTablePdf());
      const ioPwd = makeIo();
      expect(
        await cliMain(
          ["extract", cleanPath, "--password-stdin", "--no-isolate"],
          pkg,
          { ...ioPwd, readStdin: (): Promise<string> => Promise.resolve("ignored-pwd\n") },
          makeFakeProc(),
        ),
      ).toBe(0);
      expect(ioPwd.stdout()).toContain("Infinite Systems LLC");

      // Feedback command via cliMain
      const fbProc = makeFakeProc();
      const fbExit = await cliMain(["feedback", "--help"], pkg, makeIo(), fbProc);
      expect(fbExit).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exports escalations via --export-escalations and handles scanned image CLI input", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-esc-"));
    const pkg = { name: "sovereign-pdf-extract", version: "0.1.0" };
    try {
      const { createCanvas } = await import("@napi-rs/canvas");
      const cv = createCanvas(300, 100);
      const ctx = cv.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, 300, 100);
      ctx.fillStyle = "#000";
      ctx.font = "28px " + TEST_FONT_FAMILY;
      ctx.fillText("TOTAL 88.00", 20, 60);
      const pngPath = join(tmp, "receipt.png");
      writeFileSync(pngPath, cv.toBuffer("image/png"));
      const escDir = join(tmp, "escalations");

      const io = makeIo();
      const code = await cliMain(
        ["extract", pngPath, "--json", "--review", "--export-escalations", escDir, "--no-isolate"],
        pkg,
        io,
        makeFakeProc(),
      );
      expect(code).toBe(0);
      const parsed = JSON.parse(io.stdout()) as { escalations: Array<{ id: string }> };
      expect(parsed.escalations.length).toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
