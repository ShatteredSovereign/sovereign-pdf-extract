#!/usr/bin/env node
/**
 * Standalone feedback CLI entrypoint.
 *
 * @packageDocumentation
 */
import { readFileSync } from "node:fs";
import { cliMain } from "./cliMain.js";
import { realProcess } from "./feedbackSystem.js";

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

process.exitCode = await cliMain(process.argv.slice(2), readPackageMeta(), createProcessIo(), realProcess());
