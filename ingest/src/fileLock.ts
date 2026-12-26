import crypto from "node:crypto";
import fs from "node:fs";
import { log } from "./log.js";

/**
 * An exclusive lock between processes around a short synchronous read-modify-write of a state file
 * (`.scraper-documents.json`, `.scraper-run-state.json`). Since the polls run steps in parallel
 * lanes (docs/ingest-polls-plan.md, «Parallel lanes»), two commands may update one file at the same
 * moment; without the lock the second write drops the first's change (a document fetched again, a
 * bank attempt forgotten — the 35-minute gap bypassed).
 *
 * The lock is `<file>.lock`, created with O_EXCL and holding `<pid> <token>`. A lock is stale when
 * its holder process is gone, or when it is older than {@link LOCK_STALE_MS} — a critical section
 * lasts milliseconds, so an old lock whose pid is alive belongs to a dead holder whose pid was
 * reused (a holder suspended that long would lose its update: the takeover is logged). Breaking a
 * stale lock is itself exclusive (`<file>.lock.break`, O_EXCL): the breaker removes the lock only
 * if it still holds what was judged stale, so two waiters that judged the same dead lock never
 * remove each other's fresh one. Waiting is a blocking sleep (`Atomics.wait`): callers are
 * synchronous. Not waiting forever: after `timeoutMs` (longer than the stale age, so a waiter
 * outlasts a leftover lock) the call throws naming the lock file — a person removes it.
 */

export const LOCK_STALE_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 45_000;
const POLL_MS = 20;

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM: it exists, owned by someone else.
    if (code === "EPERM") return true;
    if (code === "ESRCH") return false;
    throw err;
  }
}

/** The file's text and mtime, or null when it is gone. */
function readHeld(file: string): { text: string; mtimeMs: number } | null {
  try {
    return { text: fs.readFileSync(file, "utf8"), mtimeMs: fs.statSync(file).mtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Why the holder of `held` (a `<pid> …` file) is gone, or null while it may still be working. */
function staleReason(held: { text: string; mtimeMs: number }, now: number, staleMs: number): string | null {
  const pid = Number(held.text.split(" ")[0]);
  if (Number.isInteger(pid) && pid > 0 && !processAlive(pid)) return `holder pid ${pid} is gone`;
  if (now - held.mtimeMs > staleMs) return `older than ${Math.round(staleMs / 1000)} s`;
  return null;
}

function createExclusive(file: string, text: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/**
 * Remove the lock at `lockFile` if it still holds `judged` (the text found stale), under the break
 * file. Returns without removing anything when another process is breaking it or it changed hands:
 * the caller tries again. Exported for tests.
 */
export function breakStaleLock(lockFile: string, judged: string, reason: string, staleMs: number = LOCK_STALE_MS): void {
  const breakFile = `${lockFile}.break`;
  if (!createExclusive(breakFile, `${process.pid}`)) {
    // Another waiter is breaking it (microseconds) — or died doing so: its break file is stale too.
    const held = readHeld(breakFile);
    const why = held && staleReason(held, Date.now(), staleMs);
    if (held && why) {
      log(`file lock: removing ${breakFile} (${why})`);
      fs.rmSync(breakFile, { force: true });
    }
    return;
  }
  try {
    const now = readHeld(lockFile);
    if (now?.text !== judged) return; // released, or broken and taken by another waiter
    log(`file lock: taking over ${lockFile} (${reason}; it held «${judged}»)`);
    fs.rmSync(lockFile, { force: true });
  } finally {
    fs.rmSync(breakFile, { force: true });
  }
}

export function withFileLockSync<T>(file: string, fn: () => T, opts: { timeoutMs?: number; staleMs?: number } = {}): T {
  const lockFile = `${file}.lock`;
  const token = `${process.pid} ${crypto.randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const staleMs = opts.staleMs ?? LOCK_STALE_MS;
  for (;;) {
    if (createExclusive(lockFile, token)) break;
    const held = readHeld(lockFile);
    if (held == null) continue; // released meanwhile
    const why = staleReason(held, Date.now(), staleMs);
    if (why) {
      breakStaleLock(lockFile, held.text, why, staleMs);
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`could not lock ${file}: ${lockFile} is held («${held.text}»); remove it if no ingest command is running`);
    }
    sleepSync(POLL_MS);
  }
  try {
    return fn();
  } finally {
    // Release only our own lock (a takeover after LOCK_STALE_MS may have replaced it).
    if (readHeld(lockFile)?.text === token) fs.rmSync(lockFile, { force: true });
  }
}
