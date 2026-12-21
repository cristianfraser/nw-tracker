import { createRequire } from "node:module";
import type * as XlsxModule from "xlsx";

const require = createRequire(import.meta.url);
let loaded: typeof XlsxModule | null = null;

/**
 * SheetJS, loaded at its first use instead of at boot: it costs ~37 MB of resident memory
 * (12,5 MB of heap; measured 2026-12-20), and a spreadsheet is read or written only by a few rare
 * routes (an XLSX export, a DJ summary, an import-sync preview), so the demo's 512 MB instance
 * carries it only after someone exports. Synchronous, so its callers stay so.
 */
export function xlsx(): typeof XlsxModule {
  loaded ??= require("xlsx") as typeof XlsxModule;
  return loaded;
}
