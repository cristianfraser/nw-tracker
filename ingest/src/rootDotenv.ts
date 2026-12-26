import fs from "node:fs";
import path from "node:path";
import { parseEnvFlag } from "nw-tracker-contracts/formats/flags";
import { resolveRepoRoot } from "./paths.js";

/** The repo-root `.env`, or null when there is none or `NW_TRACKER_ROOT_DOTENV=0` leaves it unread (the server's rule). */
export function rootDotenvFile(): string | null {
  if (parseEnvFlag("NW_TRACKER_ROOT_DOTENV", process.env.NW_TRACKER_ROOT_DOTENV) === false) return null;
  const file = path.join(resolveRepoRoot(), ".env");
  return fs.existsSync(file) ? file : null;
}

/**
 * Load the repo-root `.env` into `process.env` for keys not already set (a copy of the server's
 * `rootDotenv.ts`). The inbox pipeline loads it first so every step it spawns sees the same
 * settings — the statement PDF passwords the qpdf step decrypts with among them.
 */
export function loadRootDotenv(): void {
  const p = rootDotenvFile();
  if (p === null) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim();
    let val = t.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
