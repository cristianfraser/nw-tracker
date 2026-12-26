import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ccCardRegistrySchema, type CcCardRegistry } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { liveEnvText } from "./config.js";

export type { CcCardRegistry };

/**
 * Personal per-card configuration (real card last4s: consolidation redirects, superseded
 * masters, statement-classification tokens) lives OUTSIDE git in `cfraser/cc-cards.json` —
 * the repo must stay free of real card numbers. A missing file is a valid empty registry
 * (no personal cards configured: demo mode, CI, fresh clones). A present file must satisfy the
 * shared schema (`ccCardRegistrySchema` in contracts, which the parser's `cc_cards.py` validates
 * against too); a malformed one throws. Read once, at first use — never at module load. Tests
 * inject synthetic cards via `NW_TRACKER_CC_CARDS` (path to a JSON file; set in
 * `vitest.setup.ts` before src modules load).
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function registryFilePath(): string {
  const override = liveEnvText("NW_TRACKER_CC_CARDS");
  if (override) return path.resolve(override);
  // The importers' rule (`resolveCfraserDir`, ingest): both sides must read one registry.
  const dataDir = liveEnvText("CFRASER_CSV_DIR");
  return path.join(dataDir ? path.resolve(dataDir) : path.join(__dirname, "..", "..", "cfraser"), "cc-cards.json");
}

let cached: CcCardRegistry | null = null;

export function ccCardRegistry(): CcCardRegistry {
  if (cached) return cached;
  const file = registryFilePath();
  cached = parseJsonWith(ccCardRegistrySchema, fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "{}", file);
  return cached;
}
