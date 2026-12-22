/**
 * Who pays the interest a DJ 1929 interest row (operación 11, docs/dj1929-plan.md question 3)
 * declares: «el nombre de la entidad pagadora de la renta», its tax id «que tuviera» and its
 * country (the SII's instructions for the 1929; no address is asked for this operation). A fact
 * per payer (`dj1929_interest_payers`, migration 456), never derived: a broker's swept dollars are
 * paid by a custodian the broker names only in its own 1929 file, so the fact is set by hand
 * (`npm run dj1929:set-interest-payer -w nw-tracker-server`) or by the triage's fix, which offers
 * what that file states and waits for approval (`conditionTriage/factActions.ts`).
 *
 * A payer is keyed by who stands behind the account (`taxFacts/payers.ts`): `broker:<broker>`
 * for a broker's cash, `bank:<issuer>` for a bank account.
 */
import { db } from "./db.js";
import type { AccountPayer } from "./taxFacts/payers.js";

export interface Dj1929InterestPayer {
  payerKey: string;
  name: string;
  taxId: string | null;
  country: string;
}

/** The key of the payer behind an account. */
export function interestPayerKey(p: AccountPayer): string {
  return p.kind === "broker" ? `broker:${p.broker}` : `bank:${p.issuer}`;
}

/** The broker a payer key names; null for a bank. */
export function brokerOfInterestPayerKey(key: string): string | null {
  return key.startsWith("broker:") ? key.slice("broker:".length) : null;
}

const stmtOne = db.prepare(`SELECT payer_key, name, tax_id, country FROM dj1929_interest_payers WHERE payer_key = ?`);
const stmtUpsert = db.prepare(
  `INSERT INTO dj1929_interest_payers (payer_key, name, tax_id, country, recorded_at) VALUES (?, ?, ?, ?, ?)
   ON CONFLICT(payer_key) DO UPDATE SET name = excluded.name, tax_id = excluded.tax_id, country = excluded.country, recorded_at = excluded.recorded_at`
);

type Row = { payer_key: string; name: string; tax_id: string | null; country: string };
const fromRow = (r: Row): Dj1929InterestPayer => ({ payerKey: r.payer_key, name: r.name, taxId: r.tax_id, country: r.country });

/** The payer on file for `key`, or null. */
export function dj1929InterestPayer(key: string): Dj1929InterestPayer | null {
  const r = stmtOne.get(key) as Row | undefined;
  return r ? fromRow(r) : null;
}

/** The payers on file for `keys`; a key with none is absent. */
export function dj1929InterestPayers(keys: Iterable<string>): Map<string, Dj1929InterestPayer> {
  const out = new Map<string, Dj1929InterestPayer>();
  for (const k of keys) {
    const p = dj1929InterestPayer(k);
    if (p) out.set(k, p);
  }
  return out;
}

/** Printable ASCII only, no `;` (the 1929 file is ASCII and `;`-separated); trimmed. */
function fileText(value: string, field: string): string {
  const v = value.trim();
  if (v === "") throw new Error(`setDj1929InterestPayer: ${field} is empty`);
  if (!/^[\x20-\x7E]+$/.test(v)) throw new Error(`setDj1929InterestPayer: ${field} «${value}» must be printable ASCII`);
  if (v.includes(";")) throw new Error(`setDj1929InterestPayer: ${field} «${value}» must not contain «;»`);
  return v;
}

/**
 * Sets the payer of `key`. Throws on a malformed key, text the 1929 file cannot carry or a country
 * that is not ISO alpha-2. Returns the payer as it was (null when none) and as it is.
 */
export function setDj1929InterestPayer(
  key: string,
  fact: { name: string; taxId: string | null; country: string }
): { before: Dj1929InterestPayer | null; after: Dj1929InterestPayer } {
  if (!/^(broker|bank):[a-z0-9_]+$/.test(key)) throw new Error(`setDj1929InterestPayer: payer key «${key}» is not broker:<slug> or bank:<issuer>`);
  const name = fileText(fact.name, "name");
  const taxId = fact.taxId == null || fact.taxId.trim() === "" ? null : fileText(fact.taxId, "tax id");
  const country = fact.country.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new Error(`setDj1929InterestPayer: country «${fact.country}» is not ISO alpha-2`);
  const before = dj1929InterestPayer(key);
  stmtUpsert.run(key, name, taxId, country, new Date().toISOString());
  return { before, after: { payerKey: key, name, taxId, country } };
}

/** Removes the payer of `key` (a triage fix's Undo, when none was on file before it). */
export function deleteDj1929InterestPayer(key: string): void {
  db.prepare(`DELETE FROM dj1929_interest_payers WHERE payer_key = ?`).run(key);
}
