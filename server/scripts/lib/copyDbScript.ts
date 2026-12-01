/**
 * The guards and bootstrap of a report script that opens a COPY of a database
 * (`capture-card-payloads.ts`, `replay-cc-statement-reconcile.ts`, `report-cc-stream-census.ts`).
 *
 * Importing `db.ts` applies pending migrations to the file it opens, so such a script takes the
 * copy's path (`--db=`), refuses the real and test databases, sets the environment and only then
 * loads `db.ts` and the modules that read it, with dynamic imports:
 *
 *   const { dbFile } = prepareCopyDbEnvironment({ dbArg: arg("db"), label: "my-script" });
 *   const { db } = await import("../src/db.js");
 *
 * Its output holds personal data and the repository is public: `requireOutDirOutsideRepo` refuses
 * a directory inside the working tree. This module imports nothing from `src/` (loading any of it
 * before the environment is set would open the default database).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.resolve(scriptsDir, "../data");
const repoRoot = path.resolve(scriptsDir, "../..");

/** `--name=value` from `argv`, or undefined. */
export function cliArg(argv: readonly string[], name: string): string | undefined {
  return argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

/**
 * The real path of `dbArg`, which must exist and must not be `server/data/nw-tracker.db`,
 * `nw-tracker.test.db` (by real path or inode) or any `nw-tracker.db` / `nw-tracker.test*.db` name.
 */
export function requireCopyDb(dbArg: string | undefined): string {
  if (!dbArg) throw new Error("--db=<absolute path to a COPY of a database> is required");
  if (!fs.existsSync(dbArg)) throw new Error(`no database at ${path.resolve(dbArg)}`);
  const dbFile = fs.realpathSync(dbArg);
  const protectedDbs = ["nw-tracker.db", "nw-tracker.test.db"].map((n) => path.join(dataDir, n)).filter((f) => fs.existsSync(f));
  const dbStat = fs.statSync(dbFile);
  const dbBase = path.basename(dbFile);
  if (
    protectedDbs.some((f) => fs.realpathSync(f) === dbFile || (fs.statSync(f).dev === dbStat.dev && fs.statSync(f).ino === dbStat.ino)) ||
    dbBase === "nw-tracker.db" ||
    /^nw-tracker\.test.*\.db$/.test(dbBase)
  ) {
    throw new Error(`${dbFile} is a real or test database: run on a copy`);
  }
  return dbFile;
}

/**
 * `outArg` resolved, refused when it lies inside the repository working tree (symlinks resolved)
 * or, with `requireEmpty`, when it exists and is not empty.
 */
export function requireOutDirOutsideRepo(outArg: string | undefined, opts: { requireEmpty: boolean }): string {
  if (!outArg) throw new Error("--out=<dir> is required");
  const outDir = path.resolve(outArg);
  let probe = outDir;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const realOut = path.join(fs.realpathSync(probe), path.relative(probe, outDir));
  const rel = path.relative(fs.realpathSync(repoRoot), realOut);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    throw new Error(`${outDir} is inside the repository working tree: write the output elsewhere`);
  }
  if (opts.requireEmpty && fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) throw new Error(`${outDir} is not empty`);
  return outDir;
}

/**
 * Every `new Date()` and `Date.now()` answers `instant` from here on (what Vitest's
 * `vi.setSystemTime` does in tests); dates built from arguments, `Date.UTC` and `Date.parse` are
 * the real ones. Timers keep real time.
 */
export function freezeClock(instant: number): void {
  const RealDate = Date;
  class FrozenDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(instant);
      else super(...(args as [string | number | Date]));
    }
    static override now(): number {
      return instant;
    }
    static [Symbol.hasInstance](v: unknown): boolean {
      return v instanceof RealDate;
    }
  }
  globalThis.Date = FrozenDate as DateConstructor;
}

/**
 * Guards `dbArg` ({@link requireCopyDb}) and sets the environment `db.ts` reads before anything
 * loads it: the copy as the database, background work off, the network off (`fetch` throws,
 * naming `label`) and, with `now` (an ISO instant), the clock frozen there. Call it before the
 * first dynamic import of a `src/` module.
 */
export function prepareCopyDbEnvironment(opts: { dbArg: string | undefined; label: string; now?: string | undefined }): { dbFile: string } {
  const dbFile = requireCopyDb(opts.dbArg);
  process.env.NW_TRACKER_TEST_DB = dbFile;
  process.env.BACKGROUND_JOBS_ENABLED = "0";
  if (opts.now != null) {
    const instant = Date.parse(opts.now);
    if (!Number.isFinite(instant)) throw new Error(`--now=${opts.now}: not an ISO instant`);
    freezeClock(instant);
  }
  globalThis.fetch = (async (input: unknown) => {
    throw new Error(`network disabled in ${opts.label} (${String(input)})`);
  }) as typeof fetch;
  return { dbFile };
}
