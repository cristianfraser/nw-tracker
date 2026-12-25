import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnvFlag } from "nw-tracker-contracts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Repo root (parent of `server/`). */
export function repoRootFromSrc(): string {
  return path.resolve(__dirname, "..", "..");
}

/**
 * When the values this process holds from the repo-root `.env` were last written there: the file's
 * modification time, or null when it was edited after the process started (a variable already set
 * keeps its old value until a restart), is not there or is not read.
 */
export function rootDotenvValuesChangedAt(file = path.join(repoRootFromSrc(), ".env"), processStartedMs = performance.timeOrigin): Date | null {
  if (parseEnvFlag("NW_TRACKER_ROOT_DOTENV", process.env.NW_TRACKER_ROOT_DOTENV) === false || !fs.existsSync(file)) return null;
  const { mtime } = fs.statSync(file);
  return mtime.getTime() < processStartedMs ? mtime : null;
}

let loadedFromStamp: string | null = null;
let checkedAtMs = -Infinity;

/** How long a load stands before the file is looked at again. */
const RECHECK_MS = 1000;

/**
 * Load repo-root `.env` when keys are not already in `process.env`. Hot readers call this per
 * lookup (the live-quote config, once per quote read), so the file is looked at no more than
 * once a second and re-read only when it changed on disk.
 *
 * `NW_TRACKER_ROOT_DOTENV=0` leaves the file unread: a server that must not depend on the
 * checkout's credentials and flags (`scripts/payload-diff.sh`, whose base worktree has no `.env`,
 * so the checkout's copy would enable sync sources on one side only).
 */
export function loadRootDotenv(): void {
  if (parseEnvFlag("NW_TRACKER_ROOT_DOTENV", process.env.NW_TRACKER_ROOT_DOTENV) === false) return;
  const nowMs = Date.now();
  if (nowMs - checkedAtMs < RECHECK_MS && nowMs >= checkedAtMs) return;
  checkedAtMs = nowMs;
  const p = path.join(repoRootFromSrc(), ".env");
  // No `.env` is a valid setup; one that is there and cannot be read throws.
  if (!fs.existsSync(p)) return;
  const stat = fs.statSync(p);
  const stamp = `${stat.ino}|${stat.mtimeMs}|${stat.size}`;
  if (stamp === loadedFromStamp) return;
  loadedFromStamp = stamp;
  const text = fs.readFileSync(p, "utf8");
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim();
    let val = t.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
