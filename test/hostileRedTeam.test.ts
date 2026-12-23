import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { extractPdf } from "../src/index.js";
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

  it("handles encrypted PDFs from probe fixtures when present", async () => {
    const userEncPath = "/workspace/pdf-spec-research/probe/hostile/enc-user.pdf";
    const ownerEncPath = "/workspace/pdf-spec-research/probe/hostile/enc-owner-only.pdf";
    if (existsSync(userEncPath)) {
      const userEnc = new Uint8Array(readFileSync(userEncPath));
      const res = await extractPdf(userEnc, { review: true });
      expect(res.emptyReason).toBe("encrypted");
      expect(res.review?.tier).toBe("review_required");
    }
    if (existsSync(ownerEncPath)) {
      const ownerEnc = new Uint8Array(readFileSync(ownerEncPath));
      const res = await extractPdf(ownerEnc, { review: true });
      expect(res.emptyReason).toBeUndefined();
      expect(res.review?.flags.some((f) => f.code === "encrypted_permissions_only")).toBe(true);
    }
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
});
