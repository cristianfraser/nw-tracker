/**
 * The dividends of a window that a broker's document prints and the ledger lacks (`broker_dividend_gaps`):
 * in no figure of a return, so the page names them. A row whose payout was booked since its document was
 * last read is in the figures already and is left out.
 */
import { accountsWithEquityTicker } from "../accountEquityTicker.js";
import { accountOrNull, fintualUsdAccountId } from "../brokerAdapter.js";
import { planFintualDividendDetails } from "../brokerDividendStatementApply.js";
import type { DateWindow } from "../dateWindow.js";
import { db } from "../db.js";
import { minorAmountSql } from "../moneySql.js";

export type MissingDividend = { date: string; ticker: string; net: number; currency: string };

export function missingDividends(window: DateWindow): MissingDividend[] {
  const rows = db
    .prepare(
      `SELECT broker, paid_on, symbol, ${minorAmountSql("net_amount_minor", "currency")} AS net, currency FROM broker_dividend_gaps
        WHERE paid_on BETWEEN ? AND ? ORDER BY paid_on, symbol, net_amount_minor`
    )
    .all(window.fromYmd, window.throughYmd) as { broker: string; paid_on: string; symbol: string; net: number; currency: string }[];
  if (rows.length === 0) return [];
  const other = rows.find((r) => r.broker !== "fintual");
  if (other) throw new Error(`broker_dividend_gaps: nothing pairs a dividend of ${other.broker}`);
  const plans = planFintualDividendDetails(
    rows.map((r) => ({ date: r.paid_on, symbol: r.symbol, gross: r.net, withholding: 0, net: r.net })),
    "fintual_cartola",
    "",
    { holderFor: accountsWithEquityTicker, fintualUsd: accountOrNull(() => fintualUsdAccountId()) }
  );
  return rows.filter((_, i) => plans[i]?.movement_id == null).map((r) => ({ date: r.paid_on, ticker: r.symbol, net: r.net, currency: r.currency }));
}
