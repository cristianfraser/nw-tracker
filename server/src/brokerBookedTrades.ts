/**
 * Which row on file a broker's trade mail already is, whatever ticker its company name resolves to today.
 * The importers find a trade by its two accounts, so a name that comes to mean another ticker would find
 * nothing and book the same mail beside its first row. Two keys do not depend on the name:
 *
 *  - **the mail** ({@link BookedTrade}): an applied import keeps the Message-ID of each mail with the
 *    movement it stands for (`movement_event_times`). That mail is never booked again;
 *  - **the figures** ({@link tradesOfSameFigures}): rows no mail is known for (a certificado's, a
 *    person's) that move the mail's dollars and shares, in its direction, within the settlement window.
 */
import type { BrokerCatalogBroker, BrokerNotification } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts";
import { accountOrNull, BROKER_SETTLEMENT_WINDOW_DAYS, brokerAdapter } from "./brokerAdapter.js";
import { brokerInstrumentNameKey, symbolKey } from "./brokerInstruments.js";
import { notificationChileYmd } from "./brokerNotifications.js";
import { db } from "./db.js";
import { roundToMinorIn } from "./displayUnits.js";
import { minorAmountSql } from "./moneySql.js";

/** `symbol`: null when the row is no trade of a position against the broker's dollars any more (a person changed it). */
export type BookedTrade = { movement_id: number; symbol: string | null; from_account_id: number | null; to_account_id: number | null };

type TradeKind = "buy" | "sell";
export type NamedTrade = BrokerNotification & { kind: TradeKind; fund_name: string };

/** Whether a mail is a trade that prints a name and no ticker. */
export function isNamedTrade(n: BrokerNotification): n is NamedTrade {
  return (n.kind === "buy" || n.kind === "sell") && n.ticker == null && n.fund_name != null;
}

const dollarWallet = (broker: BrokerCatalogBroker): number | null => accountOrNull(() => brokerAdapter(broker).cashAccountId("usd"));

/** The row each trade mail of a batch was booked as, or matched to, by Message-ID. */
export function bookedTradesOfMails(broker: BrokerCatalogBroker, batch: readonly BrokerNotification[]): Map<string, BookedTrade> {
  const booked = new Map<string, BookedTrade>();
  const wallet = dollarWallet(broker);
  const byMail = db.prepare(
    `SELECT m.id AS movement_id, m.from_account_id, m.to_account_id,
            (SELECT a.equity_ticker FROM accounts a WHERE a.id = CASE ? WHEN m.from_account_id THEN m.to_account_id WHEN m.to_account_id THEN m.from_account_id END) AS symbol
     FROM movement_event_times e JOIN movements m ON m.id = e.movement_id
     WHERE e.message_id = ? AND e.source = 'broker_mail' ORDER BY m.id LIMIT 1`
  );
  for (const n of batch) {
    if (n.kind !== "buy" && n.kind !== "sell") continue;
    const row = byMail.get(wallet, n.message_id) as BookedTrade | undefined;
    if (row != null) booked.set(n.message_id, row);
  }
  return booked;
}

type FiguresRow = { movement_id: number; symbol: string };

/** The most a mail's rounding to 4 decimals moves a share count. */
const MAIL_ROUNDING = 0.000051;

/** A 4-decimal share count is a mail's rounding of the fill (`fintualWalletListApply.ts`); any other is exact. */
function unitsTolerance(units: string): number {
  return (units.split(".")[1]?.length ?? 0) === 4 ? MAIL_ROUNDING : 0.000001;
}

/**
 * Rows on file of a trade's dollars and shares on any position, that no mail is known for. `exact`: only of
 * its own day and to the share count's eighth decimal, which two trades do not share by chance.
 */
export function tradesOfSameFigures(broker: BrokerCatalogBroker, n: BrokerNotification & { kind: TradeKind }, opts: { exact: boolean }): FiguresRow[] {
  const wallet = dollarWallet(broker);
  if (wallet == null || n.amount == null || n.units == null || n.currency == null) return [];
  const day = notificationChileYmd(n);
  const window = opts.exact ? 0 : BROKER_SETTLEMENT_WINDOW_DAYS;
  const [cash, position] = n.kind === "buy" ? ["from_account_id", "to_account_id"] : ["to_account_id", "from_account_id"];
  return db
    .prepare(
      `SELECT m.id AS movement_id, a.equity_ticker AS symbol
       FROM movements m JOIN accounts a ON a.id = m.${position}
       WHERE m.${cash} = ? AND a.equity_ticker IS NOT NULL AND m.currency = ? AND m.occurred_on BETWEEN ? AND ?
         AND ABS(${minorAmountSql("m.amount_minor", "m.currency")} - ?) < 0.005 AND ABS(ABS(m.units_delta) - ?) <= ?
         AND NOT EXISTS (SELECT 1 FROM movement_event_times e WHERE e.movement_id = m.id)
       ORDER BY m.id`
    )
    .all(wallet, n.currency, addDaysIso(day, -window), addDaysIso(day, window), n.amount, Number(n.units), opts.exact ? 1e-8 : unitsTolerance(n.units)) as FiguresRow[];
}

/** The mails that rows on file of a trade of these figures, on its own ticker and day, were booked as. */
export function mailsOfTradesOnFile(broker: BrokerCatalogBroker, trade: { kind: TradeKind; symbol: string; day: string; amount: number; currency: string; units: string }): string[] {
  const wallet = dollarWallet(broker);
  if (wallet == null) return [];
  const [cash, position] = trade.kind === "buy" ? ["from_account_id", "to_account_id"] : ["to_account_id", "from_account_id"];
  const rows = db
    .prepare(
      `SELECT e.message_id, a.equity_ticker AS symbol FROM movements m JOIN accounts a ON a.id = m.${position}
       JOIN movement_event_times e ON e.movement_id = m.id AND e.source = 'broker_mail'
       WHERE m.${cash} = ? AND a.equity_ticker IS NOT NULL AND m.currency = ? AND m.occurred_on = ? AND m.amount_minor = ? AND ABS(ABS(m.units_delta) - ?) <= ?`
    )
    // A row may hold the shares as its mail rounded them.
    .all(wallet, trade.currency, trade.day, roundToMinorIn(trade.amount, trade.currency), Number(trade.units), MAIL_ROUNDING) as { message_id: string; symbol: string }[];
  return rows.flatMap((r) => (symbolKey(r.symbol) === symbolKey(trade.symbol) ? [r.message_id] : []));
}

/**
 * The tickers the trades of each name in a batch are on file on, by name key: by their mails and, for a
 * row no mail is known for, by exact figures that are one row's and one mail's. A reinvestment booked by its
 * dividend's ticker counts: the row states what the name is, in whichever batch the dividend came.
 */
export function bookedSymbolsByName(
  broker: BrokerCatalogBroker,
  batch: readonly BrokerNotification[]
): Map<string, { name: string; currency: string; symbols: string[] }> {
  const trades = batch.filter(isNamedTrade);
  const byMail = bookedTradesOfMails(broker, trades);
  const byFigures = trades.map((n) => (byMail.has(n.message_id) ? [] : tradesOfSameFigures(broker, n, { exact: true })));
  const claims = new Map<number, number>();
  for (const rows of byFigures) for (const r of rows) claims.set(r.movement_id, (claims.get(r.movement_id) ?? 0) + 1);

  const out = new Map<string, { name: string; currency: string; symbols: string[] }>();
  for (const [i, n] of trades.entries()) {
    const [only, ...others] = byFigures[i] ?? [];
    const symbol = byMail.get(n.message_id)?.symbol ?? (only != null && others.length === 0 && claims.get(only.movement_id) === 1 ? only.symbol : null);
    if (symbol == null || n.currency == null) continue;
    const key = brokerInstrumentNameKey(n.fund_name);
    const entry = out.get(key) ?? { name: n.fund_name, currency: n.currency, symbols: [] };
    if (!entry.symbols.includes(symbol)) entry.symbols.push(symbol);
    out.set(key, entry);
  }
  return out;
}
