import path from "node:path";
import { fileURLToPath } from "node:url";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The triage's own folder: never the snapshots' (retention), never `cfraser/` (uploaded nightly).
 * `NW_CONDITION_TRIAGE_DIR` moves it (tests: one per file, since forks run in parallel).
 */
export function conditionTriageDir(): string {
  return process.env.NW_CONDITION_TRIAGE_DIR ?? path.join(serverDir, "data", "condition-triage");
}
