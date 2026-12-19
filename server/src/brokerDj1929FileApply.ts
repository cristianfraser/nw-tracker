/**
 * `broker.dj1929_file` → `broker_dj1929_files` / `broker_dj1929_rows` and the issuer registry
 * (docs/dj1929-plan.md phase 4). A broker's DJ 1929 importer file is the broker's own reading for
 * its share of the owner's Sección B: stored per (broker, año tributario), replaced when other
 * bytes arrive, never writing a movement. Each dividend row (operación 10) also tells where its
 * foreign issuer sits: an instrument whose US ISIN carries the row's CUSIP and that has no issuer
 * on file gets that domicile and city; an address on file that differs is reported and left
 * (the registry is the owner's, a file never overwrites it). Runs inside the receiver's
 * transaction (a dry run rolls it back).
 */
import { cusipOfIsin } from "nw-tracker-contracts/formats/cusip";
import type { BrokerDj1929FileApplyDetails, BrokerDj1929FilePayload } from "nw-tracker-contracts";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { instrumentIssuer, setInstrumentIssuer } from "./instrumentIssuers.js";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { judgeDj1929Brokers } from "./dj1929/brokerCheck.js";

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
      value_dec31_minor, gains_minor, losses_minor, dividends_minor, tax_paid_minor)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
);
const stmtUsIsins = db.prepare(`SELECT ticker, isin FROM market_symbols WHERE isin LIKE 'US%'`);

/** The registry tickers whose US ISIN carries `cusip`, by CUSIP. */
function tickersByCusip(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const row of stmtUsIsins.all() as { ticker: string; isin: string }[]) {
    const cusip = cusipOfIsin(row.isin);
    out.set(cusip, [...(out.get(cusip) ?? []), row.ticker]);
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
        toMinorIn(row.valueDec31Clp, FILE_CURRENCY), toMinorIn(row.gainsClp, FILE_CURRENCY), toMinorIn(row.lossesClp, FILE_CURRENCY), null, null
      );
    } else {
      stmtInsertRow.run(
        ...common, row.domicile, row.city, FILE_CURRENCY,
        null, null, null, toMinorIn(row.dividendsClp, FILE_CURRENCY), toMinorIn(row.taxPaidClp, FILE_CURRENCY)
      );
    }
  });
  return stored ? "replaced" : "inserted";
}

export function applyBrokerDj1929File(payload: BrokerDj1929FilePayload): BrokerDj1929FileApplyDetails {
  const outcome = storeFile(payload);
  const byCusip = tickersByCusip();
  const issuers: BrokerDj1929FileApplyDetails["issuers"] = [];
  for (const row of payload.rows) {
    if (row.operation !== 10) continue;
    const base = { tax_id: row.taxId, name: row.name, domicile: row.domicile, city: row.city };
    const tickers = byCusip.get(row.taxId) ?? [];
    if (tickers.length > 1) {
      throw new Error(`broker.dj1929_file: CUSIP ${row.taxId} («${row.name}») is the ISIN of several tickers (${tickers.join(", ")})`);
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
  return { outcome, rows: payload.rows.length, issuers, comparison: settleBrokerComparison(payload.broker, payload.tax_year) };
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
  if (verdict.status === "differs") raiseConditionOnce(verdict.key, verdict.title, verdict.body);
  else if (verdict.status === "agrees") resolveAppMessages(verdict.key);
  return verdict.status;
}
