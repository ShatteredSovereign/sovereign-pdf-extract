import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "json-summary", "html"],
      include: ["src/**/*.ts", "packages/ocr-tesseract/src/**/*.ts"],
      exclude: ["src/index.ts", "src/feedbackBin.ts", "src/sandboxWorker.ts"],
      thresholds: { lines: 95, functions: 95, branches: 88, statements: 95 },
    },
  },
});
