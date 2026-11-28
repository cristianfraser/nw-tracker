/**
 * Migration 386's hook: Isapre Colmena's checking charge «PAGO PROVEEDOR COLMENA GOL» and 248's
 * «COLMENA» prefix both read «Isapre Colmena» (`vendorCatalogChange.ts` carries the category rules).
 */
import type { Database as DatabaseType } from "better-sqlite3";
import { applyVendorCatalogChange, describeVendorCatalogChange } from "../vendorCatalogChange.js";
import { foldVendorName } from "../vendorCatalogMatch.js";

export function runVendorCatalog386(dbi: DatabaseType): void {
  const report = applyVendorCatalogChange(dbi, {
    remove: [],
    upsert: [
      { kind: "prefix", pattern: foldVendorName("COLMENA"), display: "Isapre Colmena", source: "seed" },
      { kind: "prefix", pattern: foldVendorName("PAGO PROVEEDOR COLMENA"), display: "Isapre Colmena", source: "seed" },
    ],
  });
  const lines = describeVendorCatalogChange(report);
  if (lines.length > 0 && !process.env.VITEST) console.log(["[migration 386] vendor catalog:", ...lines].join("\n"));
}
