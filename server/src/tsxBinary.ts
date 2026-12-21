import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serverDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The `tsx` binary this checkout runs scripts with, hoisted to the root or in the server; throws when `npm ci` has not run. */
export function tsxBinary(): string {
  const candidates = [path.join(serverDir, "..", "node_modules", ".bin", "tsx"), path.join(serverDir, "node_modules", ".bin", "tsx")];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error(`tsx not found (looked in ${candidates.join(", ")})`);
  return found;
}
