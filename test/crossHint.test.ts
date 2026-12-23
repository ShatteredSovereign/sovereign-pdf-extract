/** Diagnostic cross-hint to sovereign-ooxml-text-extract on Office inputs: only on the not-a-PDF error path, only on standard error. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extensionOf, hasOfficeExtension, OFFICE_HINT, officeHintLine } from "../src/crossHint.js";
import { runExtract } from "../src/extractCli.js";
import type { ExtractIo } from "../src/extractCli.js";

const fixture = (name: string): string => fileURLToPath(new URL("./fixtures/office/" + name, import.meta.url));
const PDF = fileURLToPath(new URL("../conformance/cases/pdf-native-single-page/input.pdf", import.meta.url));

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "pdf-cross-hint-"));
  for (const name of ["sample.docx", "sample.xlsx", "sample.pptx"]) writeFileSync(join(dir, name), readFileSync(fixture(name)));
  writeFileSync(join(dir, "UPPER.DOCX"), readFileSync(fixture("sample.docx")));
  writeFileSync(join(dir, "photo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
  writeFileSync(join(dir, "notes.txt"), "just some text, not a pdf");
  writeFileSync(join(dir, "renamed.bin"), readFileSync(fixture("sample.docx")));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: ExtractIo = { out: (t) => out.push(t), err: (t) => err.push(t) };
  const code = await runExtract(argv, io, "9.9.9", "tool");
  return { code, out: out.join(""), err: err.join("") };
}

describe("cross-hint helpers", () => {
  it("recognises Office extensions case-insensitively, with either path separator", () => {
    for (const name of ["a.docx", "a.XLSX", "dir/b.Pptx", "C:\\docs\\c.docm", "d.xlsm", "e.pptm"]) {
      expect(hasOfficeExtension(name), name).toBe(true);
    }
    for (const name of ["a.png", "a.pdf", "a.docx.txt", ".docx", "noext", "a.doc", "a.xls"]) {
      expect(hasOfficeExtension(name), name).toBe(false);
    }
    expect(extensionOf("x/y.DocX")).toBe("docx");
  });

  it("builds the hint line only for not-a-pdf results on Office names, with no em dash", () => {
    expect(officeHintLine("a.docx", "not-a-pdf")).toBe("extract: a.docx: not a PDF file. " + OFFICE_HINT + "\n");
    expect(officeHintLine("a.docx", "encrypted")).toBeUndefined();
    expect(officeHintLine("a.docx", undefined)).toBeUndefined();
    expect(officeHintLine("a.png", "not-a-pdf")).toBeUndefined();
    expect(OFFICE_HINT).toBe(
      "For Office files (.docx, .xlsx, .pptx), see sovereign-ooxml-text-extract (https://github.com/ShatteredSovereign/sovereign-ooxml-text-extract).",
    );
    expect(OFFICE_HINT).not.toContain("\u2014");
  });
});

describe("extract command: Office cross-hint", () => {
  it.each([["sample.docx"], ["sample.xlsx"], ["sample.pptx"], ["UPPER.DOCX"]])("points %s to sovereign-ooxml-text-extract on stderr", async (name) => {
    const r = await run([join(dir, name), "--no-isolate"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toBe("extract: " + join(dir, name) + ": not a PDF file. " + OFFICE_HINT + "\n");
  });

  it("keeps JSON on stdout unchanged and puts the hint only on stderr", async () => {
    const r = await run([join(dir, "sample.docx"), "--json", "--no-isolate"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ text: "", emptyReason: "not-a-pdf" });
    expect(r.out).not.toContain("sovereign-ooxml-text-extract");
    expect(r.err).toContain(OFFICE_HINT);
  });

  it.each([["notes.txt"], ["renamed.bin"]])("does not add the hint for other non-PDF input %s", async (name) => {
    const r = await run([join(dir, name), "--no-isolate"]);
    expect(r.code).toBe(1);
    expect(r.err).toBe("");
  });

  it("does not add the hint for a PNG image", async () => {
    const r = await run([join(dir, "photo.png"), "--no-isolate"]);
    expect(r.out + r.err).not.toContain("sovereign-ooxml-text-extract");
  });

  it("does not hint when a .docx-named file cannot be read", async () => {
    const r = await run([join(dir, "missing.docx"), "--no-isolate"]);
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("sovereign-ooxml-text-extract");
  });

  it("never prints the hint on successful runs", async () => {
    for (const args of [[PDF, "--no-isolate"], [PDF, "--json", "--no-isolate"], ["--help"]]) {
      const r = await run(args);
      expect(r.code).toBe(0);
      expect(r.out + r.err).not.toContain("sovereign-ooxml-text-extract");
    }
  });
});

describe("installed command line: Office cross-hint", () => {
  const bin = fileURLToPath(new URL("../dist/feedbackBin.js", import.meta.url));

  it("writes the hint to stderr only, for Office files only", () => {
    const a = spawnSync(process.execPath, [bin, "extract", join(dir, "sample.xlsx"), "--json"], { encoding: "utf8" });
    expect(a.status).toBe(1);
    expect(JSON.parse(a.stdout)).toMatchObject({ emptyReason: "not-a-pdf" });
    expect(a.stdout).not.toContain("sovereign-ooxml-text-extract");
    expect(a.stderr).toContain(OFFICE_HINT);
    const b = spawnSync(process.execPath, [bin, "extract", join(dir, "notes.txt")], { encoding: "utf8" });
    expect(b.stdout + b.stderr).not.toContain("sovereign-ooxml-text-extract");
  });
});
