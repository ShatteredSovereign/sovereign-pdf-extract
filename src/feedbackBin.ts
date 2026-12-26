#!/usr/bin/env node
/**
 * Standalone CLI entrypoint for sovereign-pdf-extract.
 *
 * @packageDocumentation
 */
import { readFileSync } from "node:fs";
import { cliMain } from "./cliMain.js";
import { realProcess } from "./feedbackSystem.js";
import { buildAgeHintLine, TOOL_RELEASE_DATE } from "./updateNotice.js";

interface PackageMeta {
  readonly name: string;
  readonly version: string;
}

function readPackageMeta(): PackageMeta {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  return JSON.parse(raw) as PackageMeta;
}

function createProcessIo(): { out: (text: string) => void; err: (text: string) => void } {
  return {
    out: (text: string): void => {
      process.stdout.write(text);
    },
    err: (text: string): void => {
      process.stderr.write(text);
    },
  };
}

const argv = process.argv.slice(2);
const pkg = readPackageMeta();
try {
  process.exitCode = await cliMain(argv, pkg, createProcessIo(), {
    proc: realProcess(),
    update: {
      ...(process.argv[1] !== undefined ? { scriptPath: process.argv[1] } : {}),
      env: process.env,
    },
  });
} catch (err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`sovereign-pdf-extract: ${msg}\n`);
  process.exitCode = 1;
}

// Offline build-age hint: stderr only, interactive terminals only, zero network calls.
const ageHint = buildAgeHintLine({
  toolName: pkg.name,
  version: pkg.version,
  releaseDate: TOOL_RELEASE_DATE,
  now: new Date(),
  isStderrTty: process.stderr.isTTY,
  argv,
  env: process.env,
});
if (ageHint !== null) process.stderr.write(ageHint + "\n");
