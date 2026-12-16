/**
 * Each triaged family's judge (docs/condition-triage-plan.md §3.3): the check's own reading of the
 * newest broker read against the ledger as it stands now. A fix is proven when, applied, the judge
 * says the two agree. The same code the check runs (`brokerCashLedgerBalance`, `stockUnitsAtBroker`),
 * so a proof means the next read agrees.
 */
import { triageFamilyOf } from "nw-tracker-contracts/requests/conditionFindings";
import { accountsWithEquityTickerAtBroker } from "../accountEquityTicker.js";
import { brokerAdapter } from "../brokerAdapter.js";
import { brokerCashLedgerBalance } from "../brokerBalances.js";
import { HOLDING_SHARES_EPS, stockUnitsAtBroker } from "../brokerHoldings.js";
import { chileWallClockAt } from "../chileDate.js";
import { db } from "../db.js";
import { roundToCurrency } from "../displayUnits.js";

export type JudgeReading = {
  /** App − broker, in the check's unit (the currency, or shares). */
  diff: number;
  within_tolerance: boolean;
  /** The broker read judged (its row id), so the apply can tell a newer read arrived. */
  read_id: number;
};

type BalanceRead = { id: number; read_at: string; broker_cash: number };
type HoldingRead = { id: number; read_at: string; broker: "fintual" | "racional"; symbol: string; account_id: number | null; broker_shares: number };

function judgeBrokerBalance(key: string): JudgeReading {
  const [, account, currency] = key.split(":");
  const accountId = Number(account);
  if (!Number.isInteger(accountId) || !currency) throw new Error(`judge: ${key} is not a broker-balance key`);
  const read = db
    .prepare(`SELECT id, read_at, broker_cash FROM broker_balance_reads WHERE account_id = ? AND currency = ? ORDER BY id DESC LIMIT 1`)
    .get(accountId, currency) as BalanceRead | undefined;
  if (!read) throw new Error(`judge: no broker balance read for ${key}`);
  const ymd = chileWallClockAt(new Date(read.read_at)).ymd;
  const diff = roundToCurrency(brokerCashLedgerBalance(accountId, currency, ymd) - read.broker_cash, currency);
  return { diff, within_tolerance: diff === 0, read_id: read.id };
}

function judgeBrokerHolding(key: string): JudgeReading {
  const [, broker, symbol] = key.split(":");
  if ((broker !== "fintual" && broker !== "racional") || !symbol) throw new Error(`judge: ${key} is not a broker-holding key`);
  const read = db
    .prepare(
      `SELECT id, read_at, broker, symbol, account_id, broker_shares FROM broker_holding_reads WHERE broker = ? AND symbol = ? ORDER BY id DESC LIMIT 1`
    )
    .get(broker, symbol) as HoldingRead | undefined;
  if (!read) throw new Error(`judge: no broker holding read for ${key}`);
  const cash = brokerAdapter(broker).cashAccountId("usd");
  const ymd = chileWallClockAt(new Date(read.read_at)).ymd;
  // A fix may have written the first trade of a symbol no account held at the read.
  const holders = read.account_id != null ? [read.account_id] : accountsWithEquityTickerAtBroker(symbol, cash);
  if (holders.length > 1) throw new Error(`judge: ${holders.length} accounts hold ${symbol} at ${broker}`);
  const units = holders[0] == null ? 0 : stockUnitsAtBroker(holders[0], cash, ymd);
  const diff = Math.round((units - read.broker_shares) * 1e9) / 1e9;
  return { diff, within_tolerance: Math.abs(diff) <= HOLDING_SHARES_EPS, read_id: read.id };
}

/** The family's judge on the ledger as it stands. Throws for a key no judge reads. */
export function judgeCondition(key: string): JudgeReading {
  switch (triageFamilyOf(key)) {
    case "broker-balance:":
      return judgeBrokerBalance(key);
    case "broker-holding:":
      return judgeBrokerHolding(key);
    default:
      throw new Error(`judge: no judge for ${key}`);
  }
}
