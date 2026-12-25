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

/** The counterpart a description prints, as `printedCounterpart` read it then. */
function counterpartOf(description: string): { rut: string | null; name: string | null } | null {
  const text = description.replace(/\s+/g, " ").trim();
  const withRut = /^(\d{8,9}[\dk])\s+transf\b\.?\s*(?:(?:a|de)\s+)?(.*)$/i.exec(text);
  const rut = withRut?.[1]?.toUpperCase().replace(/^0+/, "");
  if (rut != null && /^\d{6,9}[\dK]$/.test(rut) && verifierHolds(rut)) return { rut, name: withRut?.[2] || null };
  const name = /^transf\b\.?\s*(?:a|de)\s+(.+)$/i.exec(text)?.[1];
  return name == null ? null : { rut: null, name };
}

/** Migration 500: the counterpart of every bank row on file, from the description its listing stated. */
export function runBankRowCounterparts500(dbi: DatabaseType): void {
  const rows = dbi
    .prepare(
      `SELECT source_row_id AS id, stated_description AS description FROM flow_evidence
       WHERE source_table = 'movements' AND source_kind IN ('cartola', 'daily_listing') AND stated_description IS NOT NULL
         AND EXISTS (SELECT 1 FROM movements m WHERE m.id = source_row_id)`
    )
    .all() as { id: number; description: string }[];
  const insert = dbi.prepare(`INSERT INTO bank_row_counterparts (movement_id, rut, name) VALUES (?, ?, ?)`);
  for (const r of rows) {
    const c = counterpartOf(r.description);
    if (c != null) insert.run(r.id, c.rut, c.name);
  }
}
