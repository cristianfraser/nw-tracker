import type { Database as DatabaseType } from "better-sqlite3";

/** A RUT's verifier (module 11), as `rutVerifierHolds` read it then. */
function verifierHolds(rut: string): boolean {
  let sum = 0;
  let weight = 2;
  for (let i = rut.length - 2; i >= 0; i--) {
    sum += Number(rut[i]) * weight;
    weight = weight === 7 ? 2 : weight + 1;
  }
  const rest = 11 - (sum % 11);
  return rut.endsWith(rest === 11 ? "0" : rest === 10 ? "K" : String(rest));
}

/** Migration 507: the counterpart of the companies' payments on file, which `printedCounterpart` did not read in migration 500. */
export function runCompanyPaymentCounterparts507(dbi: DatabaseType): void {
  const rows = dbi
    .prepare(
      `SELECT source_row_id AS id, stated_description AS description FROM flow_evidence
       WHERE source_table = 'movements' AND source_kind IN ('cartola', 'daily_listing') AND stated_description LIKE '%PROVEEDOR%'
         AND EXISTS (SELECT 1 FROM movements m WHERE m.id = source_row_id)
         AND NOT EXISTS (SELECT 1 FROM bank_row_counterparts c WHERE c.movement_id = source_row_id)`
    )
    .all() as { id: number; description: string }[];
  const insert = dbi.prepare(`INSERT INTO bank_row_counterparts (movement_id, rut, name) VALUES (?, ?, ?)`);
  for (const r of rows) {
    const read = /^(\d{8,9}[\dk])\s+p(?:ago\s+|\.\s*)proveedor\b\s*(.*)$/i.exec(r.description.replace(/\s+/g, " ").trim());
    const rut = read?.[1]?.toUpperCase().replace(/^0+/, "");
    if (rut == null || !/^\d{6,9}[\dK]$/.test(rut) || !verifierHolds(rut)) continue;
    const name = read?.[2] ?? "";
    insert.run(r.id, rut, name === "" || /^\d{8,9}[\dk]$/i.test(name) ? null : name);
  }
}
