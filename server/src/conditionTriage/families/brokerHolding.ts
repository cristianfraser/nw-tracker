/**
 * `broker-holding:<broker>:<symbol>` (docs/condition-triage-plan.md §2.3): the shares a broker states
 * for a symbol against the ledger's. Tier `synthetic`: the coded rules, then a reproduction
 * planted on the synthetic person (`synthesize.ts`) and the model.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { accountsWithEquityTickerAtBroker } from "../../accountEquityTicker.js";
import { brokerAdapter } from "../../brokerAdapter.js";
import { HOLDING_SHARES_EPS, splitRatioHint, stockUnitsAtBroker } from "../../brokerHoldings.js";
import { chileWallClockAt } from "../../chileDate.js";
import { db } from "../../db.js";
import { equityBrokerHoldings } from "../../equityBrokerHoldings.js";
import { unitsDeltaForAccountMovement } from "../../movementTransfer.js";
import { BROKERAGE_SHARE_UNITS_FLOW_KINDS } from "../../shareUnitsFlowKinds.js";
import { explainSlice, rulesFinding } from "../investigate/explain.js";
import { ROW_SQL, chileDay, listProblemsSince, roleOf, sliceAccount, type HoldingSlice, type Row, type SliceAccountRole, type SliceMovement, type SliceRead } from "../investigate/slice.js";
import { synthesizeHolding } from "../investigate/synthesize.js";
import type { JudgeReading, RulesContext, TriageFamilyModule } from "./types.js";

type HoldingRead = { id: number; read_at: string; broker: "fintual" | "racional"; symbol: string; account_id: number | null; broker_shares: number };

/** The check's reading: the holder's shares at the broker on the newest read's day against what the broker stated. */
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
  const judge = judgeBrokerHolding(key);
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

export const brokerHoldingFamily = {
  cutSlice: holdingSlice,
  explain: (slice: HoldingSlice, ctx: RulesContext) => (ctx.fintual == null ? null : rulesFinding(slice, explainSlice(slice), ctx.fintual, ctx.answers)),
  missingEvidence: "Deciding it needs a reproduction the model can read, or a coded rule for this case.",
  judge: judgeBrokerHolding,
  synthesize: synthesizeHolding,
} satisfies TriageFamilyModule<HoldingSlice>;
