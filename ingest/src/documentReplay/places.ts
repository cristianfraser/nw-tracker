/** Where a document replay may read and write: never an installation's own folders. */
import fs from "node:fs";
import path from "node:path";

/** A path with its links resolved, as far as it exists. */
function realPath(p: string): string {
  if (fs.existsSync(p)) return fs.realpathSync(p);
  const parent = path.dirname(p);
  return parent === p ? p : path.join(realPath(parent), path.basename(p));
}

export function isInside(p: string, folder: string): boolean {
  const rel = path.relative(realPath(folder), realPath(p));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The live folder of a checkout (any: a worktree's, the main one's) that `p` is in or is, or null. */
function installationFolderOf(p: string): string | null {
  const real = realPath(p);
  for (let dir = real; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (!fs.existsSync(path.join(dir, "server", "package.json")) || !fs.existsSync(path.join(dir, "ingest", "package.json"))) continue;
    for (const live of ["cfraser", path.join("server", "data")]) if (isInside(real, path.join(dir, live))) return path.join(dir, live);
  }
  return null;
}

/** The folder the summaries go to. */
export function assertOutFolder(out: string, capture?: string): void {
  const live = installationFolderOf(out);
  if (live !== null) throw new Error(`--out is inside ${live}, an installation's own folder`);
  if (capture !== undefined && isInside(out, capture)) throw new Error("--out is inside the capture, which is only read");
  const database = fs.existsSync(out) ? fs.readdirSync(out).find((n) => /\.(db|sqlite3?)(-wal|-shm)?$/i.test(n)) : undefined;
  if (database !== undefined) throw new Error(`--out holds a database (${database}): name a folder of its own`);
}

/** The wall leaves a checkout's `cfraser/` unreadable, so this one says why. */
export function assertCaptureFolder(capture: string): void {
  if (!fs.existsSync(capture) || !fs.statSync(capture).isDirectory()) throw new Error(`--capture is no folder: ${capture}`);
  const live = installationFolderOf(capture);
  if (live !== null) throw new Error(`--capture is ${live}, an installation's own folder: give a copy of it`);
}

/** The summary's file name: a name, never a path. */
export function summaryName(name: string | undefined): string {
  if (name === undefined) return "replay";
  if (!/^[\w-][\w.-]*$/.test(name)) throw new Error(`--name takes letters, digits, «-», «_» and «.», got «${name}»`);
  return name;
}
