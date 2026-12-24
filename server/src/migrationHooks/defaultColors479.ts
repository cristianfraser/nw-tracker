import type { Database as DatabaseType } from "better-sqlite3";
import { applyDefaultColorsToUncolouredInstall } from "../defaultColors.js";

/**
 * Migration 479: an install nobody has coloured takes the default colours. It reads the palette as
 * it stands, not a copy of it, on purpose: a database that migrates later gets what a new install
 * is created with on that day. `defaultColors.ts` imports no module that opens the database.
 */
export function runDefaultColors479(dbi: DatabaseType): void {
  applyDefaultColorsToUncolouredInstall(dbi);
}
