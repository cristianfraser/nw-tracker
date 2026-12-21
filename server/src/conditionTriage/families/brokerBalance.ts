/**
 * `broker-balance:<account>:<currency>` (docs/condition-triage-plan.md §2.3): a broker's stated cash
 * against the ledger's. Tier `rules`: no synthesizer yet (docs/everything-attention-plan.md §4.4).
 */
import { CASH_CHECKED_BROKERS } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { brokerCashLedgerBalance } from "../../brokerBalances.js";
import { chileWallClockAt } from "../../chileDate.js";
import { db } from "../../db.js";
import { currencyMinorDigits, roundToCurrency } from "../../displayUnits.js";
import { equityTickerForAccount } from "../../accountEquityTicker.js";
import { signedNativeDeltaForAccountMovement } from "../../movementTransfer.js";
import { explainSlice, rulesFinding } from "../investigate/explain.js";
import { ROW_SQL, chileDay, listProblemsSince, roleOf, sliceAccount, type BalanceSlice, type Broker, type Row, type SliceAccountRole, type SliceRead } from "../investigate/slice.js";
import type { JudgeReading, RulesContext, TriageFamilyModule } from "./types.js";

type BalanceRead = { id: number; read_at: string; broker_cash: number };

/** The check's reading: the account's ledger cash on the newest read's day against what the broker stated. */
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

/** The broker whose cash account in `currency` is `accountId`. */
function brokerOfCashAccount(accountId: number, currency: string): Broker {
  const rows = db
    .prepare(`SELECT param FROM account_roles WHERE role = 'broker_cash' AND account_id = ? AND param LIKE ?`)
    .all(accountId, `%|${currency}`) as { param: string }[];
  const only = rows.length === 1 ? rows[0] : undefined;
  if (!only) throw new Error(`slice: account ${accountId} is the ${currency} cash of ${rows.length} brokers`);
  const broker = CASH_CHECKED_BROKERS.find((b) => `${b}|${currency}` === only.param);
  if (broker == null) throw new Error(`slice: unknown broker ${only.param}`);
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
  const judge = judgeBrokerBalance(key);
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

export const brokerBalanceFamily = {
  cutSlice: balanceSlice,
  explain: (slice: BalanceSlice, ctx: RulesContext) => rulesFinding(slice, explainSlice(slice), ctx.listed, ctx.answers),
  missingEvidence: "Deciding it needs a coded rule for this case: the family has no synthesizer yet, so nothing is sent to the model.",
  judge: judgeBrokerBalance,
} satisfies TriageFamilyModule<BalanceSlice>;
