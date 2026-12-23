import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractPdf } from "../src/index.js";
import type { PdfExtractOptions } from "../src/index.js";

interface ManifestCase {
  id: string;
  category: "happy" | "edge" | "hostile";
  description: string;
  options?: PdfExtractOptions;
  input: string;
  expected: string;
}

interface Manifest {
  conformanceVersion: string;
  suite: string;
  cases: ManifestCase[];
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFORMANCE_DIR = path.resolve(__dirname, "..", "conformance");
const manifest = JSON.parse(
  readFileSync(path.join(CONFORMANCE_DIR, "manifest.json"), "utf8"),
) as Manifest;

function canonicalize<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("JSON conformance suite", () => {
  it("loads a valid v1.0 manifest with all categories covered", () => {
    expect(manifest.conformanceVersion).toBe("1.0");
    expect(manifest.suite).toBe("sovereign-pdf-extract");
    const categories = new Set(manifest.cases.map((c) => c.category));
    expect(categories.has("happy")).toBe(true);
    expect(categories.has("edge")).toBe(true);
    expect(categories.has("hostile")).toBe(true);
  });

  for (const entry of manifest.cases) {
    it(`[${entry.category}] ${entry.id}: ${entry.description}`, async () => {
      const bytes = readFileSync(path.join(CONFORMANCE_DIR, entry.input));
      const expected = JSON.parse(
        readFileSync(path.join(CONFORMANCE_DIR, entry.expected), "utf8"),
      ) as unknown;

      const actual = await extractPdf(bytes, entry.options);
      expect(canonicalize(actual)).toEqual(expected);
    });
  }
});
