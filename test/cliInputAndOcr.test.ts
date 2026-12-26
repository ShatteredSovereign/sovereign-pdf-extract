import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_CLI_INPUT_BYTES, readCliInputFile } from "../src/cliInput.js";
import { loadOcrAdapter, prepareCliOcr, probeOcrModule, resolveOcrSpecifier } from "../src/cliOcr.js";
import { runExtract } from "../src/extractCli.js";

describe("CLI input reader and OCR module loading", () => {
  it("reads a regular file and reports missing paths", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-input-"));
    try {
      const path = join(tmp, "ok.pdf");
      writeFileSync(path, "%PDF-1.4\n");
      const ok = await readCliInputFile(path);
      expect(ok.ok).toBe(true);
      if (ok.ok) expect(ok.bytes.byteLength).toBeGreaterThan(0);

      const missing = await readCliInputFile(join(tmp, "nope.pdf"));
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.error.length).toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects files larger than the CLI input cap", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-oversize-"));
    try {
      const path = join(tmp, "huge.pdf");
      writeFileSync(path, "x");
      truncateSync(path, MAX_CLI_INPUT_BYTES + 1);
      const res = await readCliInputFile(path);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.oversized).toBe(true);
        expect(res.error).toContain("256 MiB");
      }
      const errs: string[] = [];
      const code = await runExtract([path], { out: () => undefined, err: (s: string) => errs.push(s) }, "0.2.0", "sovereign-pdf-extract");
      expect(code).toBe(1);
      expect(errs.join("")).toContain("256 MiB");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("maps tesseract to the companion package and rejects modules without a factory", async () => {
    expect(resolveOcrSpecifier("tesseract")).toBe("sovereign-pdf-extract-ocr-tesseract");
    expect(resolveOcrSpecifier("./custom.mjs")).toBe("./custom.mjs");
    const tmp = mkdtempSync(join(tmpdir(), "pdf-cli-ocr-probe-"));
    try {
      const mod = join(tmp, "nofactory.mjs");
      writeFileSync(mod, "export const nothing = 1;\n");
      await expect(probeOcrModule(mod)).rejects.toThrow(/adapter factory/);
      await expect(loadOcrAdapter(mod)).rejects.toThrow(/adapter factory/);
      const missing = await prepareCliOcr({ ocr: join(tmp, "missing.mjs"), isolate: true });
      expect(missing.ok).toBe(false);
      const skipped = await prepareCliOcr({ isolate: true });
      expect(skipped.ok).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
