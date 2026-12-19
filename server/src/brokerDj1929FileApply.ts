/**
 * `broker.dj1929_file` → `broker_dj1929_files` / `broker_dj1929_rows` and the issuer registry
 * (docs/dj1929-plan.md phase 4). A broker's DJ 1929 importer file is the broker's own reading for
 * its share of the owner's Sección B: stored per (broker, año tributario), replaced when other
 * bytes arrive, never writing a movement. Each dividend row (operación 10) also tells where its
 * foreign issuer sits: an instrument whose US ISIN carries the row's CUSIP and that has no issuer
 * on file gets that domicile and city; an address on file that differs is reported and left
 * (the registry is the owner's, a file never overwrites it). Each interest row (operación 11)
 * names who paid this broker's swept dollars: with no payer on file for `broker:<broker>`
 * (`dj1929_interest_payers`) the first such row sets it; one on file is compared, never
 * overwritten. Runs inside the receiver's
 * transaction (a dry run rolls it back).
 */
import { dj1929TaxIdOfIsin } from "nw-tracker-contracts/formats/cusip";
import type { BrokerDj1929FileApplyDetails, BrokerDj1929FilePayload } from "nw-tracker-contracts";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { instrumentIssuer, setInstrumentIssuer } from "./instrumentIssuers.js";
import { dj1929InterestPayer, setDj1929InterestPayer } from "./dj1929InterestPayers.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { judgeDj1929Brokers, settleDj1929Verdict } from "./dj1929/brokerCheck.js";

/** The DJ 1929 is filed in pesos. */
const FILE_CURRENCY = "clp";

const stmtFile = db.prepare(`SELECT id, file_sha256 FROM broker_dj1929_files WHERE broker = ? AND tax_year = ?`);
const stmtDeleteFile = db.prepare(`DELETE FROM broker_dj1929_files WHERE id = ?`);
const stmtInsertFile = db.prepare(
  `INSERT INTO broker_dj1929_files (broker, tax_year, file_name, file_sha256, received_at) VALUES (?, ?, ?, ?, ?)`
);
const stmtInsertRow = db.prepare(
  `INSERT INTO broker_dj1929_rows
     (file_id, ordinal, operation, name, tax_id, country, domicile, city, currency,
      value_dec31_minor, gains_minor, losses_minor, dividends_minor, tax_paid_minor, interest_minor)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
);
const stmtIsins = db.prepare(`SELECT ticker, isin FROM market_symbols WHERE isin IS NOT NULL`);

/** The registry tickers by the DJ 1929 tax id their ISIN prints as (a US ISIN's CUSIP, else the ISIN). */
export function tickersByTaxId(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const row of stmtIsins.all() as { ticker: string; isin: string }[]) {
    const { taxId } = dj1929TaxIdOfIsin(row.isin);
    out.set(taxId, [...(out.get(taxId) ?? []), row.ticker]);
  }
  return out;
}

function storeFile(payload: BrokerDj1929FilePayload): "inserted" | "replaced" | "unchanged" {
  const stored = stmtFile.get(payload.broker, payload.tax_year) as { id: number; file_sha256: string } | undefined;
  if (stored?.file_sha256 === payload.file.sha256) return "unchanged";
  if (stored) stmtDeleteFile.run(stored.id);
  const fileId = Number(
    stmtInsertFile.run(payload.broker, payload.tax_year, payload.file.name, payload.file.sha256, new Date().toISOString()).lastInsertRowid
  );
  payload.rows.forEach((row, ordinal) => {
    const common = [fileId, ordinal, row.operation, row.name, row.taxId, row.country] as const;
    if (row.operation === 13) {
      stmtInsertRow.run(
        ...common, null, null, FILE_CURRENCY,
        toMinorIn(row.valueDec31Clp, FILE_CURRENCY), toMinorIn(row.gainsClp, FILE_CURRENCY), toMinorIn(row.lossesClp, FILE_CURRENCY), null, null, null
      );
    } else if (row.operation === 10) {
      stmtInsertRow.run(
        ...common, row.domicile, row.city, FILE_CURRENCY,
        null, null, null, toMinorIn(row.dividendsClp, FILE_CURRENCY), toMinorIn(row.taxPaidClp, FILE_CURRENCY), null
      );
    } else {
      stmtInsertRow.run(
        ...common, row.domicile, row.city, FILE_CURRENCY,
        null, null, null, null, row.taxPaidClp == null ? null : toMinorIn(row.taxPaidClp, FILE_CURRENCY), toMinorIn(row.interestClp, FILE_CURRENCY)
      );
    }
  });
  return stored ? "replaced" : "inserted";
}

export function applyBrokerDj1929File(payload: BrokerDj1929FilePayload): BrokerDj1929FileApplyDetails {
  const outcome = storeFile(payload);
  const byTaxId = tickersByTaxId();
  const issuers: BrokerDj1929FileApplyDetails["issuers"] = [];
  for (const row of payload.rows) {
    if (row.operation !== 10) continue;
    const base = { tax_id: row.taxId, name: row.name, domicile: row.domicile, city: row.city };
    const tickers = byTaxId.get(row.taxId) ?? [];
    if (tickers.length > 1) {
      throw new Error(`broker.dj1929_file: tax id ${row.taxId} («${row.name}») is printed for several tickers (${tickers.join(", ")})`);
    }
    const ticker = tickers[0];
    if (ticker === undefined) {
      issuers.push({ ...base, ticker: null, outcome: "unmatched", on_file: null });
      continue;
    }
    const onFile = instrumentIssuer(ticker);
    if (onFile === null) {
      setInstrumentIssuer(ticker, row.domicile, row.city);
      issuers.push({ ...base, ticker, outcome: "set", on_file: null });
    } else if (onFile.domicile === row.domicile && onFile.city === row.city) {
      issuers.push({ ...base, ticker, outcome: "same", on_file: null });
    } else {
      issuers.push({ ...base, ticker, outcome: "differs", on_file: { domicile: onFile.domicile, city: onFile.city } });
    }
  }
  const interestPayers = settleInterestPayers(payload);
  return {
    outcome,
    rows: payload.rows.length,
    issuers,
    ...(interestPayers.length > 0 ? { interest_payers: interestPayers } : {}),
    comparison: settleBrokerComparison(payload.broker, payload.tax_year),
  };
}

/** This broker's interest payer from the file's interest rows: set when none is on file, else compared. */
function settleInterestPayers(payload: BrokerDj1929FilePayload): NonNullable<BrokerDj1929FileApplyDetails["interest_payers"]> {
  const key = `broker:${payload.broker}`;
  const out: NonNullable<BrokerDj1929FileApplyDetails["interest_payers"]> = [];
  for (const row of payload.rows) {
    if (row.operation !== 11) continue;
    const base = { name: row.name, tax_id: row.taxId, country: row.country };
    const onFile = dj1929InterestPayer(key);
    if (onFile === null) {
      setDj1929InterestPayer(key, { name: row.name, taxId: row.taxId, country: row.country });
      out.push({ ...base, outcome: "set", on_file: null });
    } else if (onFile.name === row.name && onFile.taxId === row.taxId && onFile.country === row.country) {
      out.push({ ...base, outcome: "same", on_file: null });
    } else {
      out.push({ ...base, outcome: "differs", on_file: { name: onFile.name, tax_id: onFile.taxId, country: onFile.country } });
    }
  }
  return out;
}

/**
 * The stored file held to the app's DJ 1929 at once (`dj1929/brokerCheck.ts`): a difference raises
 * `dj1929-broker:<broker>:<year>` once while open, an agreement resolves it, a year the app does not
 * build leaves it. Runs inside the receiver's transaction, so a dry run raises nothing.
 */
function settleBrokerComparison(broker: string, taxYear: number): "agrees" | "differs" | "not_compared" {
  const verdict = judgeDj1929Brokers(taxYear, chileCalendarTodayYmd()).find((v) => v.broker === broker);
  // A year the app builds no 1929 for (non-resident, departure) lists no broker file.
  if (!verdict) return "not_compared";
  settleDj1929Verdict(verdict);
  return verdict.status;
}
