/**
 * TOCTOU-safe CLI input reader: refuse symlinks and non-regular files before open.
 *
 * @packageDocumentation
 */

import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";

/** Maximum input file size accepted by the CLI (256 MiB, matching OOXML). */
export const MAX_CLI_INPUT_BYTES = 256 * 1024 * 1024;

/** Outcome of attempting to read a CLI input path. */
export type CliInputRead =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly error: string; readonly oversized?: boolean };

function openFlags(): number {
  // O_NOFOLLOW is missing on Windows; lstat still rejects symlinks there.
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  return fsConstants.O_RDONLY | noFollow;
}

async function assertReadableRegularFile(filePath: string): Promise<void> {
  const lst = await lstat(filePath);
  if (lst.isSymbolicLink()) throw new Error(`refusing to read symbolic link: ${filePath}`);
  if (!lst.isFile()) throw new Error(`not a regular file: ${filePath}`);
}

async function readOpenedFile(filePath: string): Promise<CliInputRead> {
  const fh = await open(filePath, openFlags());
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`not a regular file: ${filePath}`);
    if (st.size > MAX_CLI_INPUT_BYTES) {
      return { ok: false, error: `File exceeds 256 MiB limit: ${filePath}`, oversized: true };
    }
    return { ok: true, bytes: new Uint8Array(await fh.readFile()) };
  } finally {
    await fh.close();
  }
}

/**
 * Read a CLI input path without following symlinks or blocking on FIFOs.
 *
 * `lstat` rejects links and non-regular files before `open`. POSIX also sets
 * `O_NOFOLLOW` so a swap between check and open fails closed.
 */
export async function readCliInputFile(filePath: string): Promise<CliInputRead> {
  try {
    await assertReadableRegularFile(filePath);
    return await readOpenedFile(filePath);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}
