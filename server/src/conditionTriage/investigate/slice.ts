/**
 * The slice of one condition (docs/condition-triage-plan.md §2.3): the rows its check depends on,
 * read from the database `db.ts` opened — the real work copy, or a synthetic reproduction. It never
 * leaves the machine: the model sees the bundle built from a reproduction's slice (`bundle.ts`).
 *
 * Every figure the check and the hypotheses read is in the slice, the family's judge included, so
 * the hypotheses (`explain.ts`) and the verdict signature (`signature.ts`) are pure functions of it.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { triageFamilyOf } from "nw-tracker-contracts/requests/conditionFindings";
import { accountsWithEquityTickerAtBroker, equityTickerForAccount } from "../../accountEquityTicker.js";
import { brokerAdapter } from "../../brokerAdapter.js";
import { HOLDING_SHARES_EPS, splitRatioHint } from "../../brokerHoldings.js";
import { chileWallClockAt } from "../../chileDate.js";
import { db } from "../../db.js";
import { currencyMinorDigits } from "../../displayUnits.js";
import { equityBrokerHoldings } from "../../equityBrokerHoldings.js";
import { minorAmountSql } from "../../moneySql.js";
import { signedNativeDeltaForAccountMovement, unitsDeltaForAccountMovement } from "../../movementTransfer.js";
import { BROKERAGE_SHARE_UNITS_FLOW_KINDS } from "../../shareUnitsFlowKinds.js";
import { latestBrokerListCompares, type BrokerListProblem } from "../brokerListCompares.js";
import { judgeCondition } from "../judges.js";

export type Broker = "fintual" | "racional";

/** What an account is to the condition: the broker's cash, the stock judged, another cash account a trade of the stock settled on. */
export type SliceAccountRole = "broker_cash" | "stock" | "other_cash";

export type SliceAccount = { id: number; role: SliceAccountRole; name: string; ticker: string | null; group_slug: string };

export type SliceMovement = {
  id: number;
  occurred_on: string;
  flow_kind: string | null;
  /** The judged account's own figure: shares for a holding (signed for the stock), its cash for a balance (signed for the cash). */
  effect: number;
  amount: number;
  currency: string;
  counter_amount: number | null;
  counter_currency: string | null;
  units_delta: number | null;
  /** The row's legs, by role (null: no leg there). */
  from_role: SliceAccountRole | null;
  to_role: SliceAccountRole | null;
  account_role: SliceAccountRole | null;
  note: string | null;
  /** A split: the shares held across every broker the day before (its ratio = (held + effect) ÷ held). */
  held_before: number | null;
};

export type SliceRead = {
  id: number;
  read_at: string;
  /** The read's Chile day. */
  day: string;
  /** What the broker stated: shares, or cash. */
  stated: number;
  /** The app's figure the check stored beside it. */
  app: number;
  diff: number;
  status: "ok" | "mismatch";
  streak: number;
  list_compared_at: string | null;
};

export type SliceListProblem = { compare_id: number; read_at: string; problem: BrokerListProblem };

type SliceCommon = {
  key: string;
  broker: Broker;
  /** How many days before the last agreeing read the movements start (30, or 90 when widened). */
  window_days: number;
  since: string;
  accounts: SliceAccount[];
  movements: SliceMovement[];
  /** Oldest first; the newest is the read the condition stands on. */
  reads: SliceRead[];
  last_ok_read_at: string | null;
  list_problems: SliceListProblem[];
  /** The family's judge on the ledger as it stands: app − broker, and whether that is within the check's tolerance. */
  diff: number;
  within_tolerance: boolean;
  /** Two figures closer than this are equal (the check's own tolerance). */
  tolerance: number;
};

export type HoldingSlice = SliceCommon & {
  family: "broker-holding:";
  symbol: string;
  /** The stock account (null: no account holds the symbol at the broker). */
  holder: number | null;
  /** The holder's shares at this broker the day before `since`. */
  opening_units: number;
  /** broker ÷ app as a whole ratio when the newest read is one (a split not recorded?), else null. */
  split_ratio: number | null;
};

export type BalanceSlice = SliceCommon & {
  family: "broker-balance:";
  account: number;
  currency: string;
  /** The account's cash the day before `since`. */
  opening_cash: number;
  /** Withdrawals the broker took whose wire is not booked yet (gross, in the account's currency). */
  open_withdrawals: number[];
};

export type ConditionSlice = HoldingSlice | BalanceSlice;

type Row = {
  id: number;
  occurred_on: string;
  account_id: number | null;
  from_account_id: number | null;
  to_account_id: number | null;
  amount: number;
  currency: string;
  counter_amount: number | null;
  counter_currency: string | null;
  units_delta: number | null;
  counter_units_delta: number | null;
  flow_kind: string | null;
  note: string | null;
};

const ROW_SQL = `SELECT id, occurred_on, account_id, from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency,
       ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, units_delta, counter_units_delta, flow_kind, note
  FROM movements`;

function sliceAccount(id: number, role: SliceAccountRole): SliceAccount {
  const r = db
    .prepare(`SELECT a.name, a.equity_ticker AS ticker, g.slug FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE a.id = ?`)
    .get(id) as { name: string; ticker: string | null; slug: string } | undefined;
  if (!r) throw new Error(`slice: account ${id} does not exist`);
  return { id, role, name: r.name, ticker: r.ticker, group_slug: r.slug };
}

function chileDay(iso: string): string {
  return chileWallClockAt(new Date(iso)).ymd;
}

/** The listed problems of the broker's compares since the last agreeing read (all kept compares when none agreed). */
function listProblemsSince(broker: Broker, lastOkReadAt: string | null, keep: (p: BrokerListProblem) => boolean): SliceListProblem[] {
  const after = lastOkReadAt == null ? Number.NEGATIVE_INFINITY : Date.parse(lastOkReadAt);
  return latestBrokerListCompares(broker, 50)
    .filter((c) => Date.parse(c.read_at) >= after)
    .reverse()
    .flatMap((c) => c.problems.filter(keep).map((problem) => ({ compare_id: c.id, read_at: c.read_at, problem })));
}

function roleOf(id: number | null, roles: Map<number, SliceAccountRole>): SliceAccountRole | null {
  if (id == null) return null;
  const role = roles.get(id);
  if (role == null) throw new Error(`slice: account ${id} has no role in the slice`);
  return role;
}

function holdingSlice(key: string, windowDays: number): HoldingSlice {
  const [, broker, symbol] = key.split(":");
  if ((broker !== "fintual" && broker !== "racional") || !symbol) throw new Error(`slice: ${key} is not a broker-holding key`);
  const cash = brokerAdapter(broker).cashAccountId("usd"); // convention-ok: a broker's shares are judged against its dollar cash
  const reads = (
    db
      .prepare(
        `SELECT id, read_at, account_id, broker_shares AS stated, app_units AS app, diff, status, streak, list_compared_at
         FROM broker_holding_reads WHERE broker = ? AND symbol = ? ORDER BY id DESC LIMIT 20`
      )
      .all(broker, symbol) as (Omit<SliceRead, "day"> & { account_id: number | null })[]
  ).reverse();
  const newest = reads.at(-1);
  if (!newest) throw new Error(`slice: no broker holding read for ${key}`);
  const lastOk = db
    .prepare(`SELECT read_at FROM broker_holding_reads WHERE broker = ? AND symbol = ? AND status = 'ok' ORDER BY id DESC LIMIT 1`)
    .get(broker, symbol) as { read_at: string } | undefined;
  const readDay = chileDay(newest.read_at);
  const firstRead = reads[0] ?? newest;
  const since = addDaysIso(chileDay(lastOk?.read_at ?? firstRead.read_at), -windowDays);
  const atBroker = accountsWithEquityTickerAtBroker(symbol, cash);
  const holders = newest.account_id != null ? [newest.account_id] : atBroker;
  if (holders.length > 1) throw new Error(`slice: ${holders.length} accounts hold ${symbol} at ${broker}`);
  const holder = holders[0] ?? null;

  const roles = new Map<number, SliceAccountRole>([[cash, "broker_cash"]]);
  if (holder != null) roles.set(holder, "stock");
  const movements: SliceMovement[] = [];
  if (holder != null) {
    const kinds = BROKERAGE_SHARE_UNITS_FLOW_KINDS.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `${ROW_SQL} WHERE (account_id = ? OR from_account_id = ? OR to_account_id = ?) AND flow_kind IN (${kinds})
           AND occurred_on >= ? AND occurred_on <= ? ORDER BY occurred_on, id`
      )
      .all(holder, holder, holder, ...BROKERAGE_SHARE_UNITS_FLOW_KINDS, since, readDay) as Row[];
    for (const r of rows) {
      for (const end of [r.from_account_id, r.to_account_id]) {
        if (end != null && !roles.has(end)) roles.set(end, "other_cash");
      }
      const effect = unitsDeltaForAccountMovement(r, holder);
      const heldBefore =
        r.flow_kind === "stock_split" ? equityBrokerHoldings(holder, addDaysIso(r.occurred_on, -1), null).reduce((s, g) => s + g.units, 0) : null;
      movements.push({
        id: r.id,
        occurred_on: r.occurred_on,
        flow_kind: r.flow_kind,
        effect,
        amount: r.amount,
        currency: r.currency,
        counter_amount: r.counter_amount,
        counter_currency: r.counter_currency,
        units_delta: r.units_delta,
        from_role: roleOf(r.from_account_id, roles),
        to_role: roleOf(r.to_account_id, roles),
        account_role: roleOf(r.account_id, roles),
        note: r.note,
        held_before: heldBefore,
      });
    }
  }
  const opening =
    holder == null ? 0 : (equityBrokerHoldings(holder, addDaysIso(since, -1), null).find((g) => g.cash_account_id === cash)?.units ?? 0);
  const lastOkAt = lastOk?.read_at ?? null;
  const movementIds = new Set(movements.map((m) => m.id));
  const judge = judgeCondition(key);
  return {
    family: "broker-holding:",
    key,
    broker,
    symbol,
    window_days: windowDays,
    since,
    accounts: [...roles].map(([id, role]) => sliceAccount(id, role)),
    holder,
    opening_units: opening,
    movements,
    reads: reads.map(({ account_id: _account, ...r }) => ({ ...r, day: chileDay(r.read_at) })),
    last_ok_read_at: lastOkAt,
    list_problems: listProblemsSince(
      broker,
      lastOkAt,
      (p) => p.listed?.ticker === symbol || (p.movement_id != null && movementIds.has(p.movement_id))
    ),
    split_ratio: splitRatioHint(newest.stated, newest.app),
    diff: judge.diff,
    within_tolerance: judge.within_tolerance,
    tolerance: HOLDING_SHARES_EPS,
  };
}

/** The broker whose cash account in `currency` is `accountId`. */
function brokerOfCashAccount(accountId: number, currency: string): Broker {
  const rows = db
    .prepare(`SELECT param FROM account_roles WHERE role = 'broker_cash' AND account_id = ? AND param IN (?, ?)`)
    .all(accountId, `fintual|${currency}`, `racional|${currency}`) as { param: string }[];
  const only = rows.length === 1 ? rows[0] : undefined;
  if (!only) throw new Error(`slice: account ${accountId} is the ${currency} cash of ${rows.length} brokers`);
  const broker = only.param.split("|")[0];
  if (broker !== "fintual" && broker !== "racional") throw new Error(`slice: unknown broker ${only.param}`);
  return broker;
}

function balanceSlice(key: string, windowDays: number): BalanceSlice {
  const [, accountText, currency] = key.split(":");
  const account = Number(accountText);
  if (!Number.isInteger(account) || !currency) throw new Error(`slice: ${key} is not a broker-balance key`);
  const broker = brokerOfCashAccount(account, currency);
  const reads = (
    db
      .prepare(
        `SELECT id, read_at, broker_cash AS stated, ledger_cash AS app, diff, status, streak, list_compared_at
         FROM broker_balance_reads WHERE account_id = ? AND currency = ? ORDER BY id DESC LIMIT 20`
      )
      .all(account, currency) as Omit<SliceRead, "day">[]
  ).reverse();
  const newest = reads.at(-1);
  if (!newest) throw new Error(`slice: no broker balance read for ${key}`);
  const lastOk = db
    .prepare(`SELECT read_at FROM broker_balance_reads WHERE account_id = ? AND currency = ? AND status = 'ok' ORDER BY id DESC LIMIT 1`)
    .get(account, currency) as { read_at: string } | undefined;
  const readDay = chileDay(newest.read_at);
  const firstRead = reads[0] ?? newest;
  const since = addDaysIso(chileDay(lastOk?.read_at ?? firstRead.read_at), -windowDays);
  const rows = db
    .prepare(
      `${ROW_SQL} WHERE (account_id = ? OR from_account_id = ? OR to_account_id = ?) AND occurred_on >= ? AND occurred_on <= ? ORDER BY occurred_on, id`
    )
    .all(account, account, account, since, readDay) as Row[];
  const before = db
    .prepare(`${ROW_SQL} WHERE (account_id = ? OR from_account_id = ? OR to_account_id = ?) AND occurred_on < ?`)
    .all(account, account, account, since) as Row[];
  const roles = new Map<number, SliceAccountRole>([[account, "broker_cash"]]);
  for (const r of rows) {
    for (const end of [r.from_account_id, r.to_account_id]) {
      if (end == null || roles.has(end)) continue;
      roles.set(end, equityTickerForAccount(end) != null ? "stock" : "other_cash");
    }
  }
  const coin = 10 ** -currencyMinorDigits(currency);
  const round = (n: number): number => Math.round(n / coin) * coin;
  const lastOkAt = lastOk?.read_at ?? null;
  const openWithdrawals = (
    db
      .prepare(
        `SELECT r.gross_amount FROM broker_withdrawal_requests r
         LEFT JOIN incoming_wire_bookings b ON b.request_message_id = r.message_id
         WHERE r.broker = ? AND r.currency = ? AND b.request_message_id IS NULL ORDER BY r.message_id`
      )
      .all(broker, currency) as { gross_amount: number }[]
  ).map((r) => r.gross_amount);
  const judge = judgeCondition(key);
  return {
    family: "broker-balance:",
    key,
    broker,
    account,
    currency,
    window_days: windowDays,
    since,
    accounts: [...roles].map(([id, role]) => sliceAccount(id, role)),
    opening_cash: round(before.reduce((s, r) => s + signedNativeDeltaForAccountMovement(r, account, currency), 0)),
    movements: rows.map((r) => ({
      id: r.id,
      occurred_on: r.occurred_on,
      flow_kind: r.flow_kind,
      effect: round(signedNativeDeltaForAccountMovement(r, account, currency)),
      amount: r.amount,
      currency: r.currency,
      counter_amount: r.counter_amount,
      counter_currency: r.counter_currency,
      units_delta: r.units_delta,
      from_role: roleOf(r.from_account_id, roles),
      to_role: roleOf(r.to_account_id, roles),
      account_role: roleOf(r.account_id, roles),
      note: r.note,
      held_before: null,
    })),
    reads: reads.map((r) => ({ ...r, day: chileDay(r.read_at) })),
    last_ok_read_at: lastOkAt,
    list_problems: listProblemsSince(broker, lastOkAt, () => true),
    open_withdrawals: openWithdrawals,
    diff: judge.diff,
    within_tolerance: judge.within_tolerance,
    tolerance: coin / 2,
  };
}

/** The condition's slice, its movements from `windowDays` before the last agreeing read. Throws for a family it does not cut. */
export function cutSlice(key: string, windowDays: number): ConditionSlice {
  switch (triageFamilyOf(key)) {
    case "broker-holding:":
      return holdingSlice(key, windowDays);
    case "broker-balance:":
      return balanceSlice(key, windowDays);
    default:
      throw new Error(`slice: no slice for ${key}`);
  }
}
