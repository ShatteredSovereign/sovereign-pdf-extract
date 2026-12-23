#!/usr/bin/env node
/**
 * Fresh-install smoke test.
 *
 * Installs this package the way a new user would: into an empty temporary
 * project, with an empty npm cache. It then
 *
 * 1. runs `scripts/smoke/scenario.mjs` inside that project, so every import
 *    resolves to the installed copy (built `dist/`, `exports` map, `files`
 *    list), not to this checkout's sources; and
 * 2. type-checks `scripts/smoke/consumer.ts` against the installed type
 *    declarations, with the strict settings a consumer would likely use.
 *
 * Where the package comes from is chosen with `SMOKE_SOURCE`:
 *
 * - `pack` (default): `npm pack` of this checkout. Tests the current commit.
 * - `github`: `npm install github:<repository>` (append `#<ref>` with
 *   `SMOKE_REF`). Tests exactly what a stranger gets from GitHub.
 *
 * Usage: `npm run smoke` or `SMOKE_SOURCE=github npm run smoke`.
 * Set `SMOKE_KEEP=1` to keep the temporary project for inspection.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const smokeDir = join(repoRoot, "scripts", "smoke");
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const source = process.env.SMOKE_SOURCE ?? "pack";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

/** Run a command, echoing it, and throw if it fails. */
function run(cmd, args, cwd, env = process.env) {
  console.log(`$ ${[cmd, ...args].join(" ")}`);
  const result = spawnSync(cmd, args, { cwd, env, stdio: "inherit", shell: process.platform === "win32" });
  if (result.status !== 0) throw new Error(`\`${cmd} ${args.join(" ")}\` failed (exit ${String(result.status)})`);
}

/** The install spec for the package under test, preparing a tarball when needed. */
function installSpec(workDir) {
  if (source === "github") {
    const repo = /github\.com[/:]([^/]+\/[^/.]+)/.exec(pkg.repository?.url ?? "")?.[1];
    if (!repo) throw new Error("package.json repository.url does not name a GitHub repository");
    return `github:${repo}${process.env.SMOKE_REF ? `#${process.env.SMOKE_REF}` : ""}`;
  }
  if (source !== "pack") throw new Error(`SMOKE_SOURCE must be "pack" or "github", not "${source}"`);
  run(npm, ["pack", "--silent", "--pack-destination", workDir], repoRoot);
  const tarball = readdirSync(workDir).find((name) => name.endsWith(".tgz"));
  if (!tarball) throw new Error("npm pack produced no tarball");
  return join(workDir, tarball);
}

const workDir = mkdtempSync(join(tmpdir(), `${pkg.name}-smoke-`));
const project = join(workDir, "project");
// An empty cache and no user config: nothing from this machine leaks into the install.
const env = {
  ...process.env,
  npm_config_cache: join(workDir, "npm-cache"),
  npm_config_userconfig: join(workDir, "npmrc"),
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_update_notifier: "false",
  // Lets a scenario read fixtures from this checkout (never the package itself).
  SMOKE_REPO_ROOT: repoRoot,
};

try {
  const spec = installSpec(workDir);
  mkdirSync(project);
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "smoke-consumer", private: true, type: "module" }, null, 2),
  );
  // @types/node because a Node consumer has it; the package's own types must not need more.
  // A scenario can list further packages a real user would add in consumer-deps.json.
  const extraDeps = existsSync(join(smokeDir, "consumer-deps.json"))
    ? JSON.parse(readFileSync(join(smokeDir, "consumer-deps.json"), "utf8"))
    : [];
  run(npm, ["install", spec, "@types/node@22", ...extraDeps], project, env);

  copyFileSync(join(smokeDir, "scenario.mjs"), join(project, "scenario.mjs"));
  run(process.execPath, ["scenario.mjs"], project, env);

  copyFileSync(join(smokeDir, "consumer.ts"), join(project, "consumer.ts"));
  writeFileSync(
    join(project, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          lib: ["ES2022", "DOM"],
          types: ["node"],
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
        },
        files: ["consumer.ts"],
      },
      null,
      2,
    ),
  );
  const tsc = createRequire(join(repoRoot, "package.json")).resolve("typescript/bin/tsc");
  run(process.execPath, [tsc, "-p", "tsconfig.json"], project, env);

  console.log(`\nsmoke: ${pkg.name} passed (source: ${source})`);
} catch (err) {
  console.error(`smoke: ${pkg.name} FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  if (process.env.SMOKE_KEEP) console.log(`smoke: kept ${workDir}`);
  else rmSync(workDir, { recursive: true, force: true });
}
