#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { cliMain } from "./cliMain.js";
import { realProcess } from "./feedbackSystem.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name: string; version: string };
const io = {
  out: (text: string): void => void process.stdout.write(text),
  err: (text: string): void => void process.stderr.write(text),
};
process.exitCode = await cliMain(process.argv.slice(2), pkg, io, realProcess());
