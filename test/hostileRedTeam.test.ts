import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractPdf } from "../src/index.js";
import { runExtract } from "../src/extractCli.js";
import { runPreflight } from "../src/preflight.js";
import {
  buildFlateBombPdf,
  buildNativeTextPdf,
  buildPageTreeLoopPdf,
} from "./pdfFixtureBuilder.js";

describe("Hostile-PDF red-team and sandbox isolation", () => {
  it("rejects non-PDF bytes and corrupt/truncated PDFs cleanly", async () => {
    const notPdf = await extractPdf(new TextEncoder().encode("not a pdf at all"), { review: true });
    expect(notPdf.emptyReason).toBe("not-a-pdf");
    expect(notPdf.review?.tier).toBe("review_required");
    expect(notPdf.review?.flags[0]!.code).toBe("input_unreadable");

    const corrupt = await extractPdf(new TextEncoder().encode("%PDF-1.4\n%%broken-garbage"), { review: true });
    expect(corrupt.emptyReason).toBe("invalid-pdf");
    expect(corrupt.review?.tier).toBe("review_required");
  });

  it("rejects circular page-tree loops cleanly without hanging", async () => {
    const loopPdf = buildPageTreeLoopPdf();
    const res = await extractPdf(loopPdf, { review: true });
    expect(res.emptyReason).toBe("invalid-pdf");
    expect(res.review?.tier).toBe("review_required");
    expect(res.review?.flags.some((f) => f.code === "input_unreadable")).toBe(true);
  });

  it("kills a flate-bomb PDF inside the isolated child process and returns budget_exceeded", async () => {
    const bomb = buildFlateBombPdf(180 * 1024 * 1024);
    expect(bomb.byteLength).toBeLessThan(512 * 1024); // small compressed file (~180 KiB)

    const res = await extractPdf(bomb, {
      review: true,
      isolate: true,
      limits: { memoryMb: 128, timeoutMs: 2_500 },
    });
    expect(res.text).toBe("");
    expect(res.review?.tier).toBe("review_required");
    expect(res.review?.scanIncomplete).toBe(true);
    expect(res.review?.flags.some((f) => f.code === "budget_exceeded")).toBe(true);
  });

  it("runs clean PDF in isolated child process successfully", async () => {
    const pdf = buildNativeTextPdf([
      [{ text: "Isolated Child Process Native Extraction Verification Line 2026", x: 50, y: 720 }],
    ]);
    const res = await extractPdf(pdf, { review: true, isolate: true });
    expect(res.text).toContain("Isolated Child Process");
    expect(res.review?.tier).toBe("clean");
  });

  it("handles user-password and owner-password encrypted PDFs", async () => {
    const userEnc = new Uint8Array(
      readFileSync(fileURLToPath(new URL("./fixtures/encrypted/enc-user.pdf", import.meta.url))),
    );
    const userRes = await extractPdf(userEnc, { review: true });
    expect(userRes.emptyReason).toBe("encrypted");
    expect(userRes.review?.tier).toBe("review_required");

    const ownerEnc = new Uint8Array(
      readFileSync(fileURLToPath(new URL("./fixtures/encrypted/enc-owner-only.pdf", import.meta.url))),
    );
    const ownerRes = await extractPdf(ownerEnc, { review: true });
    expect(ownerRes.emptyReason).toBeUndefined();
    expect(ownerRes.review?.flags.some((f) => f.code === "encrypted_permissions_only")).toBe(true);
  });

  it("makes zero network calls when running built CLI under network-deny preload", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-nonet-"));
    try {
      const pdfPath = join(tmp, "sample.pdf");
      writeFileSync(
        pdfPath,
        buildNativeTextPdf([[{ text: "Zero Network Egress Verification Document 2026", x: 50, y: 700 }]]),
      );
      const binPath = resolve("dist/feedbackBin.js");
      const nonetPath = resolve("test/nonet.cjs");
      const run = spawnSync(
        process.execPath,
        ["--require", nonetPath, binPath, "extract", pdfPath, "--json", "--review", "--no-isolate"],
        { encoding: "utf8" },
      );
      expect(run.status).toBe(0);
      expect(run.stderr).not.toContain("NETWORK_ATTEMPT_BLOCKED");
      expect(run.stderr).not.toContain("FETCH_ATTEMPT_BLOCKED");
      const parsed = JSON.parse(run.stdout) as { text: string; review: { tier: string } };
      expect(parsed.text).toContain("Zero Network Egress");
      expect(parsed.review.tier).toBe("clean");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  it("prioritizes PNG magic over embedded %PDF- polyglot markers in image headers", () => {
    const pngWithPdfComment = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ...new TextEncoder().encode("tEXtComment\0%PDF-1.4\n"),
    ]);
    const info = runPreflight(pngWithPdfComment);
    expect(info.kind).toBe("image");
    expect(info.imageFormat).toBe("png");
  });

  it("deduplicates and ignores non-integer page selectors without bogus skipped pages", async () => {
    const pdf = buildNativeTextPdf([
      [{ text: "Page One Content", x: 50, y: 720 }],
      [{ text: "Page Two Content", x: 50, y: 720 }],
    ]);
    const res = await extractPdf(pdf, { pages: [1, 1.5, Number.NaN, 1, 2, 2], review: true });
    expect(res.pages).toHaveLength(2);
    expect(res.skippedPages).toHaveLength(0);
    expect(res.review?.scanIncomplete).toBe(false);
  });

  it("marks review.scanIncomplete true when output is truncated or maxPages is hit", async () => {
    const pdf = buildNativeTextPdf([
      [{ text: "First Page Text 2026", x: 50, y: 720 }],
      [{ text: "Second Page Text 2026", x: 50, y: 720 }],
    ]);
    const capped = await extractPdf(pdf, { review: true, limits: { maxPages: 1 } });
    expect(capped.pageLimitReached).toBe(true);
    expect(capped.review?.scanIncomplete).toBe(true);
    expect(capped.review?.tier).toBe("review_required");

    const truncated = await extractPdf(pdf, { review: true, limits: { maxOutputChars: 8 } });
    expect(truncated.truncated).toBe(true);
    expect(truncated.review?.scanIncomplete).toBe(true);
    expect(truncated.review?.tier).toBe("review_required");
  });

  it("rejects directory paths cleanly in CLI without hanging", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-dir-input-"));
    try {
      const errs: string[] = [];
      const code = await runExtract([tmp], { out: () => undefined, err: (s: string) => errs.push(s) }, "0.2.0", "sovereign-pdf-extract");
      expect(code).toBe(1);
      expect(errs.join("")).toContain("not a regular file");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses CLI input symlinks instead of following them", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-symlink-input-"));
    try {
      const pdfPath = join(tmp, "real.pdf");
      const linkPath = join(tmp, "link.pdf");
      writeFileSync(pdfPath, buildNativeTextPdf([[{ text: "Symlink Target Text", x: 50, y: 720 }]]));
      symlinkSync(pdfPath, linkPath);
      const errs: string[] = [];
      const outs: string[] = [];
      const code = await runExtract(
        [linkPath, "--json"],
        { out: (s: string) => outs.push(s), err: (s: string) => errs.push(s) },
        "0.2.0",
        "sovereign-pdf-extract",
      );
      expect(code).toBe(1);
      expect(outs.join("")).toBe("");
      expect(errs.join("")).toMatch(/symbolic link/i);
      expect(errs.join("")).not.toMatch(/\n\s+at\s/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("rejects FIFO input without blocking on open", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-fifo-input-"));
    try {
      const fifoPath = join(tmp, "pipe.pdf");
      execFileSync("mkfifo", [fifoPath]);
      const errs: string[] = [];
      const started = Date.now();
      const code = await runExtract(
        [fifoPath],
        { out: () => undefined, err: (s: string) => errs.push(s) },
        "0.2.0",
        "sovereign-pdf-extract",
      );
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(code).toBe(1);
      expect(errs.join("")).toContain("not a regular file");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when --ocr names a missing module, in-process and isolated", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-ocr-missing-"));
    try {
      const pdfPath = join(tmp, "native.pdf");
      writeFileSync(pdfPath, buildNativeTextPdf([[{ text: "Native Text", x: 50, y: 720 }]]));
      for (const extra of [[], ["--no-isolate"]] as const) {
        const errs: string[] = [];
        const outs: string[] = [];
        const code = await runExtract(
          [pdfPath, "--ocr", join(tmp, "missing-ocr.mjs"), "--json", ...extra],
          { out: (s: string) => outs.push(s), err: (s: string) => errs.push(s) },
          "0.2.0",
          "sovereign-pdf-extract",
        );
        expect(code).toBe(1);
        expect(outs.join("")).toBe("");
        expect(errs.join("")).toContain("Could not load OCR adapter");
        expect(errs.join("")).not.toContain("invalid-pdf");
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports escalation export failures without leaking a stack trace", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-export-fail-"));
    try {
      const pngPath = join(tmp, "scan.png");
      writeFileSync(
        pngPath,
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
      );
      // A regular file at the export path fails mkdir on Windows and POSIX.
      // chmod 0555 is a no-op for directory writes on Windows.
      const outPath = join(tmp, "not-a-dir");
      writeFileSync(outPath, "x");
      const errs: string[] = [];
      const code = await runExtract(
        [pngPath, "--review", "--export-escalations", outPath, "--no-isolate"],
        { out: () => undefined, err: (s: string) => errs.push(s) },
        "0.2.0",
        "sovereign-pdf-extract",
      );
      expect(code).toBe(1);
      expect(errs.join("")).toContain("Could not export escalations");
      expect(errs.join("")).not.toMatch(/\n\s+at\s/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
