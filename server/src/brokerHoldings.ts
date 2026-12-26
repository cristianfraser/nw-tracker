/**
 * The shares a broker states (`broker.holdings`) against the app's units of each stock at that
 * broker: the shares twin of the cash check (`brokerBalances.ts`). A missed buy, sale or split leaves
 * a position off the broker's own count by shares × price, which no cash figure shows when the cash
 * nets out (a dividend and its reinvestment) or never moves (a split).
 *
 * Fintual's shares are read from `stocksPositionsV2`, Racional's from the positions answer its home
 * loads (`ingest/src/racional/holdingsRead.ts`). Only dollar cash is judged: Racional's Bolsa ETFs,
 * traded against its pesos, are not known to appear in that answer (a bare Bolsa symbol there would
 * read as a symbol no account holds at the broker).
 *
 * One account holds a ticker across every broker, so the app's figure is the account's units traded
 * against the broker's dollar cash account (`equityBrokerHoldings`: share units grouped by the cash
 * account on the other leg, splits applied to every group). The rows judged are every symbol the
 * broker lists, every stock account with units at the broker, and every symbol whose latest read
 * differed (so a difference that went away on both sides resolves).
 *
 * Each read is recorded with its verdict (`broker_holding_reads`) at the read's Chile day, within
 * {@link HOLDING_SHARES_EPS}; a difference notifies once it stood for two reads in a row unchanged
 * (key {@link brokerHoldingConditionKey}, per symbol: the row may have no account, and one account is
 * shared by brokers), and an agreeing read resolves it. A whole ratio between the two figures is
 * named as a possible split, never booked.
 *
 * The broker's movement list explains a difference: each verdict says whether a list was compared
 * since the difference appeared (`list_compared`), stamped by {@link stampBrokerListCompared} and
 * carried while that compare still answers for it (`brokerListCompareStands`).
 */
import { settleFixOutcomes } from "./conditionTriage/ladder.js";
import type { BrokerHoldingsApplyDetails, BrokerHoldingsPayload, BrokerHoldingVerdict, CashCheckedBroker } from "nw-tracker-contracts";
import { accountsWithEquityTickerAtBroker, equityTickerForAccount } from "./accountEquityTicker.js";
import { brokerListCompareStands } from "./conditionTriage/brokerListCompares.js";
import { brokerAdapter, brokerCashAccountIdIn } from "./brokerAdapter.js";
import { DIFFERENCE_NOTIFY_STREAK, nextMismatchStreak, settleDifference } from "./differenceStreak.js";
import { chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { equityBrokerHoldings } from "./equityBrokerHoldings.js";
import { BROKERAGE_SHARE_UNITS_FLOW_KINDS } from "./shareUnitsFlowKinds.js";
import { reportPositionOpenings } from "./positionOpeningCondition.js";
import { positionsWithOpeningAtCash, recordBrokerStatedUnits } from "./positionOpeningHoldings.js";
import { unitsText } from "./unitsText.js";

/** The notification a symbol whose shares stay off the app raises. */
export const BROKER_HOLDING_DIFFERS_TITLE = "Broker shares differ from the app";

/** The condition a broker's shares of one symbol differing from the app reports. */
export function brokerHoldingConditionKey(broker: string, symbol: string): string {
  return `broker-holding:${broker}:${symbol}`;
}

/**
 * Shares within this are equal: under a tenth of a cent for any share under US$1.000, above the
 * float noise of hundreds of 9-decimal rows and a split ratio. The exact difference is stored.
 */
export const HOLDING_SHARES_EPS = 1e-6;

const round9 = (n: number): number => Math.round(n * 1e9) / 1e9;

const formatShares = (n: number): string => unitsText(round9(n), 9);

/** broker ÷ app when it is a whole ratio (2, 3, …) or its inverse (1/2, …), else null: a split not recorded? */
export function splitRatioHint(brokerShares: number, appUnits: number): number | null {
  if (!(brokerShares > HOLDING_SHARES_EPS) || !(appUnits > HOLDING_SHARES_EPS)) return null;
  const whole = (r: number): number | null => {
    const n = Math.round(r);
    return n >= 2 && Math.abs(r - n) <= 1e-6 * n ? n : null;
  };
  const up = whole(brokerShares / appUnits);
  if (up != null) return up;
  const down = whole(appUnits / brokerShares);
  return down != null ? 1 / down : null;
}

function formatRatio(r: number): string {
  return r >= 1 ? `${r}:1` : `1:${Math.round(1 / r)}`;
}

export function formatBrokerHoldingVerdict(broker: string, v: Omit<BrokerHoldingVerdict, "line">): string {
  const who = v.account_name != null ? `${v.symbol} (${v.account_name})` : `${v.symbol} (no account at ${broker})`;
  const head = `${v.status === "ok" ? "ok      " : "MISMATCH"} ${broker} ${who}`;
  const body = `broker ${formatShares(v.broker_shares)} · app ${formatShares(v.app_units)} shares`;
  if (v.status === "ok") return `${head}: ${body}`;
  const sign = v.diff > 0 ? "+" : "";
  const wait = v.notified
    ? " — notified"
    : v.streak < DIFFERENCE_NOTIFY_STREAK
      ? " — waiting for the next read (a mail may still be on its way)"
      : "";
  const split = v.split_ratio != null ? `; a ${formatRatio(v.split_ratio)} split not recorded?` : "";
  return `${head}: ${body} · app − broker ${sign}${formatShares(v.diff)}, ${v.streak} read(s) in a row${wait}${split}`;
}

const SHARE_TRADE_FLOW_KINDS = BROKERAGE_SHARE_UNITS_FLOW_KINDS.filter((k) => k !== "stock_split");
const tradeKindsPh = SHARE_TRADE_FLOW_KINDS.map(() => "?").join(", ");

/** Stock accounts (with their symbol) with a share trade against `cashAccountId` on or before `ymd`. */
function stockAccountsTradedAgainst(cashAccountId: number, ymd: string): { id: number; symbol: string }[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT CASE WHEN from_account_id = @cash THEN to_account_id ELSE from_account_id END AS id
       FROM movements
       WHERE flow_kind IN (${tradeKindsPh}) AND (from_account_id = @cash OR to_account_id = @cash) AND occurred_on <= @ymd`
    )
    .all(...SHARE_TRADE_FLOW_KINDS, { cash: cashAccountId, ymd }) as { id: number }[];
  return rows.flatMap((r) => {
    const symbol = equityTickerForAccount(r.id);
    return symbol == null ? [] : [{ id: r.id, symbol }];
  });
}

/**
 * The account's units traded against `cashAccountId` through `ymd`. A single-leg units row that is
 * not a split leaves the per-broker split undefined, so it throws naming the account.
 */
export function stockUnitsAtBroker(accountId: number, cashAccountId: number, ymd: string): number {
  const groups = equityBrokerHoldings(accountId, ymd, null);
  if (groups.some((g) => g.cash_account_id == null)) {
    throw new Error(
      `broker holdings: account ${accountId} holds units from a row with no cash leg (not a split), so its units at a broker cannot be told apart`
    );
  }
  return groups.find((g) => g.cash_account_id === cashAccountId)?.units ?? 0;
}

type PreviousRead = { status: string; diff: number; streak: number; list_compared_at: string | null };

/**
 * Records one read and judges each symbol. Runs inside the receiver's transaction: a dry run rolls
 * back the rows and the notifications with it.
 */
export function applyBrokerHoldings(payload: BrokerHoldingsPayload, sourceRef: string): BrokerHoldingsApplyDetails {
  const broker = payload.broker;
  const cash = brokerAdapter(broker).cashAccountId("usd");
  const ymd = chileWallClockAt(new Date(payload.read_at)).ymd;

  // symbol → account at this broker (null: none), from the ledger and from the broker's list.
  const accountOf = new Map<string, number | null>();
  // A position known only by a dividend or a sale trades nothing that states shares: its opening row names the broker.
  const openingOnly = positionsWithOpeningAtCash(cash).flatMap((id) => {
    const symbol = equityTickerForAccount(id);
    return symbol == null ? [] : [{ id, symbol }];
  });
  const traded = stockAccountsTradedAgainst(cash, ymd);
  for (const { id, symbol } of [...traded, ...openingOnly.filter((o) => !traded.some((t) => t.id === o.id))]) {
    const other = accountOf.get(symbol);
    if (other != null && other !== id) {
      throw new Error(`broker.holdings: accounts ${other} and ${id} both hold ${symbol} and both traded against ${broker}'s cash — a person decides`);
    }
    accountOf.set(symbol, id);
  }
  const stated = new Map(payload.holdings.map((h) => [h.symbol, Number(h.shares)]));
  for (const symbol of stated.keys()) {
    if (accountOf.has(symbol)) continue;
    const holders = accountsWithEquityTickerAtBroker(symbol, cash);
    if (holders.length > 1) {
      throw new Error(`broker.holdings: ${holders.length} accounts hold ${symbol} and traded against ${broker}'s cash — a person decides`);
    }
    accountOf.set(symbol, holders[0] ?? null);
  }
  const previousOf = db.prepare(
    `SELECT status, diff, streak, list_compared_at FROM broker_holding_reads WHERE broker = ? AND symbol = ? ORDER BY id DESC LIMIT 1`
  );
  // A symbol whose latest read differed is judged again, so a difference gone on both sides resolves.
  const lastMismatched = db
    .prepare(
      `SELECT r.symbol FROM broker_holding_reads r
       WHERE r.broker = ? AND r.id = (SELECT MAX(id) FROM broker_holding_reads WHERE broker = r.broker AND symbol = r.symbol)
         AND r.status = 'mismatch'`
    )
    .all(broker) as { symbol: string }[];
  for (const { symbol } of lastMismatched) if (!accountOf.has(symbol)) accountOf.set(symbol, null);

  const ins = db.prepare(
    `INSERT INTO broker_holding_reads
       (broker, source_ref, read_at, symbol, account_id, broker_shares, app_units, diff, status, streak, list_compared_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const nameOf = db.prepare(`SELECT name FROM accounts WHERE id = ?`);
  const verdicts: BrokerHoldingVerdict[] = [];
  for (const symbol of [...accountOf.keys()].sort()) {
    const accountId = accountOf.get(symbol) ?? null;
    // The broker states the shares of a position whose opening no document states: that sizes it (`positionOpeningHoldings.ts`).
    if (accountId != null && stated.has(symbol)) recordBrokerStatedUnits(accountId, stated.get(symbol)!, ymd, cash);
    const appUnits = accountId == null ? 0 : stockUnitsAtBroker(accountId, cash, ymd);
    const brokerShares = stated.get(symbol) ?? 0;
    const exact = round9(appUnits - brokerShares);
    const status = Math.abs(exact) <= HOLDING_SHARES_EPS ? "ok" : "mismatch";
    const diff = status === "ok" ? 0 : exact;
    const previous = (previousOf.get(broker, symbol) as PreviousRead | undefined) ?? null;
    const streak = nextMismatchStreak(diff, previous);
    const comparedAt = status === "mismatch" && streak > 1 ? (previous?.list_compared_at ?? null) : null;
    const listComparedAt = comparedAt != null && brokerListCompareStands(broker, symbol, comparedAt) ? comparedAt : null;
    ins.run(broker, sourceRef, payload.read_at, symbol, accountId, brokerShares, appUnits, exact, status, streak, listComparedAt);
    const key = brokerHoldingConditionKey(broker, symbol);
    const verdict: Omit<BrokerHoldingVerdict, "line"> = {
      symbol,
      account_id: accountId,
      account_name: accountId == null ? null : (nameOf.get(accountId) as { name: string }).name,
      broker_shares: brokerShares,
      app_units: appUnits,
      diff,
      status,
      streak,
      notified: false,
      resolved: 0,
      list_compared: status === "ok" || listComparedAt != null,
      split_ratio: status === "ok" ? null : splitRatioHint(brokerShares, appUnits),
    };
    Object.assign(
      verdict,
      settleDifference(key, verdict, () => ({
        title: BROKER_HOLDING_DIFFERS_TITLE,
        body:
          `${formatBrokerHoldingVerdict(broker, { ...verdict, notified: true })}\n\n` +
          `Two reads in a row found the same difference: a trade the ledger misses or holds twice, a buy or sale ` +
          `booked with other shares than the fill, a split not recorded, or a trade entered against another cash account.`,
      }))
    );
    verdicts.push({ ...verdict, line: formatBrokerHoldingVerdict(broker, verdict) });
  }
  // An applied condition-triage fix is confirmed or not by this read (docs/condition-triage-plan.md §4.1).
  settleFixOutcomes();
  reportPositionOpenings([broker]);
  return { broker, verdicts };
}

/**
 * The broker's movement list was compared with the ledger at `at`: the latest read of each of its
 * dollar-cash and holdings differences is stamped, and later reads of the same difference carry it.
 * A read made after the list (an old list sent again) is not: that list says nothing about it.
 */
export function stampBrokerListCompared(broker: CashCheckedBroker, at: string): void {
  const cash = brokerCashAccountIdIn(broker, "usd");
  db.prepare(
    `UPDATE broker_balance_reads SET list_compared_at = ?
     WHERE id = (SELECT MAX(id) FROM broker_balance_reads WHERE account_id = ? AND currency = 'usd')
       AND status = 'mismatch' AND list_compared_at IS NULL AND julianday(read_at) <= julianday(?)`
  ).run(at, cash, at);
  db.prepare(
    `UPDATE broker_holding_reads SET list_compared_at = ?
     WHERE broker = ? AND status = 'mismatch' AND list_compared_at IS NULL AND julianday(read_at) <= julianday(?)
       AND id = (SELECT MAX(id) FROM broker_holding_reads b WHERE b.broker = broker_holding_reads.broker AND b.symbol = broker_holding_reads.symbol)`
  ).run(at, broker, at);
}
