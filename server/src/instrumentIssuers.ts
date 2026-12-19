/**
 * The issuer's domicilio and ciudad of an instrument (`instrument_issuers`, migration 454): what
 * the DJ 1929's dividend rows (operación 10, docs/dj1929-plan.md) print. Set by hand per ticker
 * (`npm run instrument:set-issuer`); a ticker with no row has none (the declaration refuses it).
 */
import { db } from "./db.js";
import { requireMarketSymbol } from "./marketSymbols.js";

export interface InstrumentIssuer {
  ticker: string;
  domicile: string;
  city: string;
}

const stmtOne = db.prepare(`SELECT ticker, domicile, city FROM instrument_issuers WHERE ticker = ?`);
const stmtUpsert = db.prepare(
  `INSERT INTO instrument_issuers (ticker, domicile, city, recorded_at) VALUES (?, ?, ?, ?)
   ON CONFLICT(ticker) DO UPDATE SET domicile = excluded.domicile, city = excluded.city, recorded_at = excluded.recorded_at`
);

/** The issuer on file for `ticker` (any spelling), or null. */
export function instrumentIssuer(ticker: string): InstrumentIssuer | null {
  return (stmtOne.get(ticker.trim().toUpperCase()) as InstrumentIssuer | undefined) ?? null;
}

/** The issuers on file for `tickers`, keyed by upper-cased ticker; a ticker with none is absent. */
export function instrumentIssuers(tickers: readonly string[]): Map<string, InstrumentIssuer> {
  const out = new Map<string, InstrumentIssuer>();
  for (const t of tickers) {
    const row = instrumentIssuer(t);
    if (row) out.set(row.ticker, row);
  }
  return out;
}

/** Printable ASCII only, no `;` (the 1929 file is ASCII and `;`-separated); trimmed. */
function issuerText(value: string, field: string): string {
  const v = value.trim();
  if (v === "") throw new Error(`setInstrumentIssuer: ${field} is empty`);
  if (!/^[\x20-\x7E]+$/.test(v)) throw new Error(`setInstrumentIssuer: ${field} «${value}» must be printable ASCII`);
  if (v.includes(";")) throw new Error(`setInstrumentIssuer: ${field} «${value}» must not contain «;»`);
  return v;
}

/**
 * Sets the issuer address of a registered instrument. Throws on an unregistered ticker or text the
 * 1929 file cannot carry. Returns the row as it was (null when none) and as it is.
 */
export function setInstrumentIssuer(
  ticker: string,
  domicile: string,
  city: string
): { before: InstrumentIssuer | null; after: InstrumentIssuer } {
  const symbol = requireMarketSymbol(ticker);
  const d = issuerText(domicile, "domicile");
  const c = issuerText(city, "city");
  const before = instrumentIssuer(symbol.ticker);
  stmtUpsert.run(symbol.ticker, d, c, new Date().toISOString());
  return { before, after: { ticker: symbol.ticker, domicile: d, city: c } };
}

/** Removes the issuer address of `ticker` (a triage fix's Undo, when none was on file before it). */
export function deleteInstrumentIssuer(ticker: string): void {
  db.prepare(`DELETE FROM instrument_issuers WHERE ticker = ?`).run(ticker.trim().toUpperCase());
}
