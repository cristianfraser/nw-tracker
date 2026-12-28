/**
 * Equity MTM stock accounts: capital flows from cash→stock `stock_buy` transfers. A trade, a
 * dividend and an option premium settle in the currency of the cash account they move against
 * (the row's own `currency`): pesos count at face (`clp_wire`); any other currency carries the
 * amount that moved (`nativeFlowLeg`) and its reference pesos at the day's mid (`usd_reference`,
 * the kind's stored name whatever the currency), which feed the chart aportes and P/L.
 *
 * A same-day peso wire into the cash account (a conversion into its currency) that funds one buy
 * larger than it, or several buys together (wire + money already sitting in the cash account,
 * e.g. a received dividend swept into the next purchase), is shared pro rata: each buy's share
 * of the wire pesos counts at face (`clp_wire`) and only the amount the wire did not cover uses
 * the reference rate (`usd_reference`). Guarded to one wire on the cash account that day.
 *
 * Dividends reduce cost basis: `dividend_payout` is a negative capital flow on the stock;
 * a reinvestment is a separate `stock_buy` (+X) that nets it out.
 *
 * Shares held before the first document (`opening_units`) are capital only when the person stated
 * what they cost; with no cost on file they move none, and a return leaves their value and what
 * they pay out of its legs (`valuationIncomplete.ts`), so they never read as pure gain.
 */

import { minorAmountSql } from "./moneySql.js";
import { foreignCashCurrencyOf, foreignCashToClpAt } from "./foreignCashAccounts.js";
import type { DepositInflowEvent } from "./depositInflowEvent.js";
import { accountUsesEquityMtm } from "./brokerageEquityMtm.js";
import { db } from "./db.js";
import { signedNativeDeltaForAccountMovement, type MovementTransferRow } from "./movementTransfer.js";
import { nativeFlowLeg, referenceAmountAtMid } from "./rates.js";
import { HOME_CURRENCY, isHomeCurrency } from "./displayUnits.js";
import { isOptionContractAccount } from "./optionContracts.js";
import {
  OPTION_PREMIUM_PAID_FLOW_KINDS,
  OPTION_PREMIUM_RECEIVED_FLOW_KINDS,
  OPTION_TRANSFER_FLOW_KINDS,
} from "./optionFlowKinds.js";
import {
  MOVEMENT_AMOUNT_COLUMNS_SQL,
  MOVEMENT_CLP_LEG_SQL,
  movementClpLegOrZero,
  movementLeg,
  type MovementAmountFields,
} from "./movementAmounts.js";
import { compareEventKeys } from "./sameDayOrder.js";

/** A buy and the conversion that funded it agree within this much of the settlement currency. */
const FX_WIRE_TOLERANCE = 0.02;

/** A row that moved money: its own amount or a conversion's counter leg. */
const ROW_MOVES_MONEY_SQL = "(m.amount_minor != 0 OR COALESCE(m.counter_amount_minor, 0) != 0)";

/**
 * The foreign-currency leg a row settled in — its own amount, or a conversion's counter leg —
 * or null when the row moved pesos only.
 */
function foreignSettlementLeg(row: MovementAmountFields): { currency: string; amount: number } | null {
  if (!isHomeCurrency(row.currency)) return row.amount !== 0 ? { currency: row.currency, amount: row.amount } : null;
  if (row.counter_currency != null && !isHomeCurrency(row.counter_currency) && row.counter_amount != null && row.counter_amount !== 0) {
    return { currency: row.counter_currency, amount: row.counter_amount };
  }
  return null;
}

export type EquityCapitalKind = "clp_wire" | "usd_reference";

export type EquityCapitalSortFlow = {
  occurred_on: string;
  amt: number;
  amt_usd: number | null;
  /** A foreign cash event in a currency other than the dollar: its own amount (signed like `amt`). */
  amt_native?: number | null;
  native_currency?: string | null;
  capital_kind: EquityCapitalKind;
  tie: string;
};

type TransferCapitalRow = MovementAmountFields & {
  id: number;
  account_id: number;
  from_account_id: number | null;
  occurred_on: string;
  flow_kind: string;
};

/** A conversion from pesos: the pesos spent and the amount bought in the cash account's currency. */
type ClpWireLeg = { clp: number; bought: number };

function equityMtmAccountIds(accountIds: number[]): number[] {
  return [...new Set(accountIds.filter((id) => id > 0 && accountUsesEquityMtm(id)))];
}

function loadStockBuyCapitalRows(accountIds: number[]): TransferCapitalRow[] {
  if (accountIds.length === 0) return [];
  const ph = accountIds.map(() => "?").join(",");
  return db
    .prepare(
      `SELECT m.id AS id, m.to_account_id AS account_id, m.from_account_id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} AS counter_amount, m.counter_currency, m.flow_kind
       FROM movements m
       WHERE m.account_id IS NULL
         AND m.to_account_id IN (${ph})
         AND m.flow_kind = 'stock_buy'
         AND ${ROW_MOVES_MONEY_SQL}
       UNION ALL
       SELECT m.id AS id, m.account_id AS account_id, m.from_account_id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} AS counter_amount, m.counter_currency, m.flow_kind
       FROM movements m
       WHERE m.account_id IN (${ph})
         AND m.flow_kind IN ('stock_buy', 'opening_units')
         AND ${ROW_MOVES_MONEY_SQL}
       ORDER BY occurred_on, id`
    )
    .all(...accountIds, ...accountIds) as TransferCapitalRow[];
}

function loadStockSellCapitalRows(accountIds: number[]): TransferCapitalRow[] {
  if (accountIds.length === 0) return [];
  const ph = accountIds.map(() => "?").join(",");
  return db
    .prepare(
      `SELECT m.id AS id, m.from_account_id AS account_id, m.from_account_id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} AS counter_amount, m.counter_currency, m.flow_kind
       FROM movements m
       WHERE m.account_id IS NULL
         AND m.from_account_id IN (${ph})
         AND m.flow_kind = 'stock_sell'
         AND ${ROW_MOVES_MONEY_SQL}
       UNION ALL
       SELECT m.id AS id, m.account_id AS account_id, m.from_account_id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} AS counter_amount, m.counter_currency, m.flow_kind
       FROM movements m
       WHERE m.account_id IN (${ph})
         AND m.flow_kind = 'stock_sell'
         AND ${ROW_MOVES_MONEY_SQL}
       ORDER BY occurred_on, id`
    )
    .all(...accountIds, ...accountIds) as TransferCapitalRow[];
}

/**
 * Cash dividends paid out to a cash account (`dividend_payout` transfer, stock = `from_account_id`).
 * A negative deposit: steps the stock's aportes / cost-basis line down (units unchanged).
 * If the cash is later re-invested, the `stock_buy` counts +X → −dividend +buy = net zero.
 */
function loadDividendPayoutRows(accountIds: number[]): TransferCapitalRow[] {
  if (accountIds.length === 0) return [];
  const ph = accountIds.map(() => "?").join(",");
  return db
    .prepare(
      `SELECT m.id AS id, m.from_account_id AS account_id, m.from_account_id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} AS counter_amount, m.counter_currency, m.flow_kind
       FROM movements m
       WHERE m.account_id IS NULL
         AND m.from_account_id IN (${ph})
         AND m.flow_kind = 'dividend_payout'
         AND ${ROW_MOVES_MONEY_SQL}
       ORDER BY m.occurred_on, m.id`
    )
    .all(...accountIds) as TransferCapitalRow[];
}

/**
 * Conversions from pesos into `currency` on `accountId` dated `occurredOn`: single-leg
 * `fx_purchase*` rows plus conversion transfer legs ARRIVING at the account (the
 * post-mirror-conversion shape — e.g. checking → foreign cash or CLP wallet → foreign cash).
 */
function sameDayWireLegs(accountId: number, occurredOn: string, currency: string): ClpWireLeg[] {
  const rows = db
    .prepare(
      `SELECT ${MOVEMENT_AMOUNT_COLUMNS_SQL} FROM movements
       WHERE (account_id = ? OR (account_id IS NULL AND to_account_id = ?))
         AND occurred_on = ?
         AND flow_kind IN ('fx_exchange', 'fx_purchase')
         AND ${MOVEMENT_CLP_LEG_SQL} > 0
         AND (currency = ? OR counter_currency = ?)
         AND ABS(COALESCE(units_delta, 0)) < 1e-12`
    )
    .all(accountId, accountId, occurredOn, currency, currency) as MovementAmountFields[];
  return rows.map((r) => ({
    clp: Math.abs(movementClpLegOrZero(r)),
    bought: Math.abs(movementLeg(r, currency) ?? 0),
  }));
}

function findClpWireForStockBuy(
  stockAccountId: number,
  fromAccountId: number | null,
  occurredOn: string,
  buy: { currency: string; amount: number }
): ClpWireLeg | null {
  const mag = Math.abs(buy.amount);
  const searchAccounts = new Set<number>();
  if (fromAccountId != null && fromAccountId > 0) searchAccounts.add(fromAccountId);
  searchAccounts.add(stockAccountId);

  for (const accId of searchAccounts) {
    for (const wire of sameDayWireLegs(accId, occurredOn, buy.currency)) {
      if (Math.abs(wire.bought - mag) <= FX_WIRE_TOLERANCE) return wire;
    }
  }
  return null;
}

type SameDayBuyLeg = { id: number; amount: number };

/** Same-day `stock_buy` transfers out of cash account `fromId` settled in `currency`, in id order. */
function sameDayBuysFromCash(fromId: number, occurredOn: string, currency: string): SameDayBuyLeg[] {
  const rows = db
    .prepare(
      `SELECT id, ${MOVEMENT_AMOUNT_COLUMNS_SQL} FROM movements
       WHERE account_id IS NULL
         AND from_account_id = ?
         AND occurred_on = ?
         AND flow_kind = 'stock_buy'
         AND (currency = ? OR counter_currency = ?)
       ORDER BY id`
    )
    .all(fromId, occurredOn, currency, currency) as (MovementAmountFields & { id: number })[];
  return rows
    .map((r) => ({ id: r.id, amount: Math.abs(movementLeg(r, currency) ?? 0) }))
    .filter((b) => b.amount !== 0);
}

/**
 * A same-day wire shared pro rata by the buys it funded. Fires when the buy is a transfer
 * whose cash account has exactly ONE same-day wire, no same-day buy from that account
 * equals the wire (that buy owns it whole — {@link findClpWireForStockBuy}), and the
 * same-day buys need at least the wire's dollars (the rest came from USD already held,
 * e.g. a dividend swept into the purchase). Each buy then carries `wire.clp × buy / Σbuys`
 * at face (`clp_wire`) plus the dollars the wire did not cover, `buy × (1 − wire.usd /
 * Σbuys)`, at the reference rate (`usd_reference`); the last buy (by id) takes what is
 * left of the wire's pesos and dollars, so the pieces add up to the wire exactly. Buys
 * matching the wire within the tolerance carry no residual. A single buy SMALLER than
 * the wire is not covered (the wire also funded something else, or some of it stayed)
 * and keeps the reference rate.
 *
 * With one buy this is the wire + residual composite: the whole wire at face and
 * `buy − wire.usd` at the reference rate. The stock side and the cash account's mirrored
 * leg both read it, so the pesos net to zero inside the bucket and the conversion's spread
 * lands in the stocks' cost instead of reading as a loss on the cash account.
 */
function wireProRataFlows(row: TransferCapitalRow): EquityCapitalSortFlow[] | null {
  const fromId = row.from_account_id;
  if (fromId == null || fromId <= 0) return null;
  const leg = foreignSettlementLeg(row);
  if (leg == null) return null;
  const currency = leg.currency;

  const wires = sameDayWireLegs(fromId, row.occurred_on, currency);
  if (wires.length !== 1) return null;
  const wire = wires[0]!;

  const buys = sameDayBuysFromCash(fromId, row.occurred_on, currency);
  const idx = buys.findIndex((b) => b.id === row.id);
  if (idx < 0) return null;
  if (buys.some((b) => Math.abs(b.amount - wire.bought) <= FX_WIRE_TOLERANCE)) return null;
  const total = buys.reduce((s, b) => s + b.amount, 0);
  if (buys.length === 1) {
    if (!(wire.bought < total - FX_WIRE_TOLERANCE)) return null;
  } else if (total < wire.bought - FX_WIRE_TOLERANCE) {
    return null;
  }
  const fullyCovered = Math.abs(total - wire.bought) <= FX_WIRE_TOLERANCE;

  let clpBefore = 0;
  let boughtBefore = 0;
  for (let i = 0; i < idx; i += 1) {
    clpBefore += Math.round((wire.clp * buys[i]!.amount) / total);
    boughtBefore += (wire.bought * buys[i]!.amount) / total;
  }
  const last = idx === buys.length - 1;
  const buyAmount = buys[idx]!.amount;
  const wireClp = last ? wire.clp - clpBefore : Math.round((wire.clp * buyAmount) / total);
  const wireBought = last ? wire.bought - boughtBefore : (wire.bought * buyAmount) / total;

  const wireFlow: EquityCapitalSortFlow = {
    occurred_on: row.occurred_on,
    amt: wireClp,
    amt_usd: null,
    ...nativeFlowLeg(wireBought, currency),
    capital_kind: "clp_wire",
    tie: `t:${row.id}:wire`,
  };
  if (fullyCovered) return [wireFlow];

  const resid = buyAmount - wireBought;
  const residClp = referenceAmountAtMid(resid, currency, HOME_CURRENCY, row.occurred_on);
  if (residClp == null || !Number.isFinite(residClp) || residClp === 0) return null;

  return [
    wireFlow,
    {
      occurred_on: row.occurred_on,
      amt: residClp,
      amt_usd: null,
      ...nativeFlowLeg(resid, currency),
      capital_kind: "usd_reference",
      tie: `t:${row.id}:resid`,
    },
  ];
}

/** A trade settled in pesos: capital = the pesos that actually moved (no fx reference). */
function clpDirectFlow(row: TransferCapitalRow, sign: 1 | -1): EquityCapitalSortFlow | null {
  const clpMag = Math.abs(movementClpLegOrZero(row));
  if (clpMag === 0 || !Number.isFinite(clpMag)) return null;
  return {
    occurred_on: row.occurred_on,
    amt: sign * clpMag,
    amt_usd: null,
    capital_kind: "clp_wire",
    tie: `t:${row.id}`,
  };
}

/**
 * A trade settled in a foreign currency: the amount that moved, in its own currency, and its
 * reference pesos at the day's mid (the money never crossed into pesos).
 */
function foreignReferenceFlow(
  row: TransferCapitalRow,
  sign: 1 | -1
): EquityCapitalSortFlow | null {
  const leg = foreignSettlementLeg(row);
  if (leg == null) return null;
  const mag = Math.abs(leg.amount);
  const refClp = referenceAmountAtMid(mag, leg.currency, HOME_CURRENCY, row.occurred_on);
  if (refClp == null || !Number.isFinite(refClp) || refClp === 0) return null;
  return {
    occurred_on: row.occurred_on,
    amt: sign * refClp,
    amt_usd: null,
    ...nativeFlowLeg(sign * mag, leg.currency),
    capital_kind: "usd_reference",
    tie: `t:${row.id}`,
  };
}

/** A sale's, a dividend's or a premium's capital flow in the currency it settled in. */
function settledFlow(row: TransferCapitalRow, sign: 1 | -1): EquityCapitalSortFlow | null {
  return foreignSettlementLeg(row) != null ? foreignReferenceFlow(row, sign) : clpDirectFlow(row, sign);
}

function stockBuyCapitalFlows(row: TransferCapitalRow): EquityCapitalSortFlow[] {
  // Shares held before the first document, with the cost the person stated (`positionOpeningHoldings.ts`): capital
  // that arrived as shares, at its day's rate. No cash account paid it here, so no wire is looked for.
  if (row.flow_kind === "opening_units") {
    const flow = settledFlow(row, 1);
    return flow ? [flow] : [];
  }
  const leg = foreignSettlementLeg(row);
  if (leg == null) {
    const flow = clpDirectFlow(row, 1);
    return flow ? [flow] : [];
  }
  const wire = findClpWireForStockBuy(row.account_id, row.from_account_id, row.occurred_on, leg);
  if (wire) {
    return [
      {
        occurred_on: row.occurred_on,
        amt: wire.clp,
        amt_usd: null,
        ...nativeFlowLeg(wire.bought, leg.currency),
        capital_kind: "clp_wire",
        tie: `t:${row.id}`,
      },
    ];
  }
  const proRata = wireProRataFlows(row);
  if (proRata) return proRata;
  const flow = foreignReferenceFlow(row, 1);
  return flow ? [flow] : [];
}

/**
 * Capital in/out from stock_buy / stock_sell transfers plus dividend_payout returns of capital.
 * Peso wire buys use the conversion's actual pesos; a rotation inside a foreign currency uses reference pesos at mid.
 */
export function loadEquityBrokerageCapitalSortFlows(
  accountIds: number[]
): Map<number, EquityCapitalSortFlow[]> {
  const mtmIds = equityMtmAccountIds(accountIds);
  const out = new Map<number, EquityCapitalSortFlow[]>();
  if (mtmIds.length === 0) return out;

  const buys = loadStockBuyCapitalRows(mtmIds);
  const sells = loadStockSellCapitalRows(mtmIds);

  for (const row of buys) {
    for (const flow of stockBuyCapitalFlows(row)) {
      if (flow.amt === 0 || !Number.isFinite(flow.amt)) continue;
      if (!out.has(row.account_id)) out.set(row.account_id, []);
      out.get(row.account_id)!.push(flow);
    }
  }

  for (const row of sells) {
    const flow = settledFlow(row, -1);
    if (!flow) continue;
    if (!out.has(row.account_id)) out.set(row.account_id, []);
    out.get(row.account_id)!.push(flow);
  }

  // Cash dividends: negative deposit → reduce deposited / cost basis (reference rate for a foreign currency).
  for (const row of loadDividendPayoutRows(mtmIds)) {
    const flow = settledFlow(row, -1);
    if (!flow) continue;
    if (!out.has(row.account_id)) out.set(row.account_id, []);
    out.get(row.account_id)!.push(flow);
  }

  return out;
}

type OptionPremiumRow = TransferCapitalRow & { to_account_id: number | null };

function loadOptionPremiumRows(contractIds: number[]): OptionPremiumRow[] {
  if (contractIds.length === 0) return [];
  const ph = contractIds.map(() => "?").join(",");
  const kinds = OPTION_TRANSFER_FLOW_KINDS.map(() => "?").join(",");
  return db
    .prepare(
      `SELECT m.id AS id,
              CASE WHEN m.from_account_id IN (${ph}) THEN m.from_account_id ELSE m.to_account_id END AS account_id,
              m.from_account_id, m.to_account_id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} AS counter_amount,
              m.counter_currency, m.flow_kind
       FROM movements m
       WHERE m.account_id IS NULL
         AND (m.from_account_id IN (${ph}) OR m.to_account_id IN (${ph}))
         AND m.flow_kind IN (${kinds})
       ORDER BY m.occurred_on, m.id`
    )
    .all(...contractIds, ...contractIds, ...contractIds, ...OPTION_TRANSFER_FLOW_KINDS) as OptionPremiumRow[];
}

/**
 * The sign of a premium on the CONTRACT account: received (`option_sell_open`, `option_sell_close`:
 * contract → cash) is capital OUT of the contract — the `dividend_payout` mirror — and paid
 * (`option_buy_open`, `option_buy_close`: cash → contract) is capital INTO it — the `stock_buy`
 * mirror. A contract's value against its aportes is then the position's P/L: a short call sold
 * for a premium holds −premium of aportes and −intrinsic of value, so P/L = premium − intrinsic
 * day by day, and its expiry (worthless) turns the premium into P/L with no further event.
 */
function optionPremiumSign(flowKind: string): 1 | -1 {
  if ((OPTION_PREMIUM_RECEIVED_FLOW_KINDS as readonly string[]).includes(flowKind)) return -1;
  if ((OPTION_PREMIUM_PAID_FLOW_KINDS as readonly string[]).includes(flowKind)) return 1;
  throw new Error(`optionPremiumSign: ${flowKind} moves no premium`);
}

/**
 * Capital flows of option contract accounts (`option_contracts`): each premium in the currency
 * it settled in (reference pesos of its day for a foreign one), signed by {@link optionPremiumSign}. An expiry or an assignment
 * moves contracts, never money, so it is no flow. The cash loader mirrors every premium
 * on the cash side, negated, so the two legs cancel inside the brokerage bucket.
 */
export function loadOptionContractCapitalSortFlows(accountIds: number[]): Map<number, EquityCapitalSortFlow[]> {
  const ids = [...new Set(accountIds.filter((id) => id > 0 && isOptionContractAccount(id)))];
  const out = new Map<number, EquityCapitalSortFlow[]>();
  if (ids.length === 0) return out;
  for (const row of loadOptionPremiumRows(ids)) {
    if (row.amount === 0) {
      throw new Error(`movement ${row.id} (${row.flow_kind}): an option premium transfer that carries no premium`);
    }
    const flow = settledFlow(row, optionPremiumSign(row.flow_kind));
    if (!flow) continue;
    if (!out.has(row.account_id)) out.set(row.account_id, []);
    out.get(row.account_id)!.push(flow);
  }
  return out;
}

/**
 * The kinds the generic «any other move is capital» branch of
 * {@link loadForeignCashCapitalSortFlows} may price: a kind-less transfer (a wire between own
 * accounts), the cash deposits and withdrawals, the peso conversions, a card payment and a card
 * load from the account. A kind outside this list reached that branch by omission (a new
 * instrument's leg with no rule of its own) and throws — it must never read as a deposit.
 */
const FOREIGN_CASH_GENERIC_CAPITAL_FLOW_KINDS: ReadonlySet<string> = new Set([
  "",
  "deposit",
  "withdrawal",
  "fx_purchase",
  "fx_exchange",
  "other",
  "pago_tarjeta",
  "carga_tarjeta",
  // The balance held before the first document (`cashOpeningBalances.ts`): the capital the account
  // starts with, at its day's reference rate. No gain, and no deposit a document states.
  "opening_balance",
]);

/**
 * Deposit-inflow flows for foreign cash accounts (event-based, native-frame — 2026-08-04).
 *
 * Every balance-affecting non-interest movement is a capital event (the USD sign comes from
 * `signedNativeDeltaForAccountMovement`, the same walk the balance uses, so the native-frame event
 * sum ≡ balance − interest by construction). `savings_earnings` is the account's own P/L and
 * never a deposit. The CLP frame is per-event, never a re-priced aggregate — a window with no
 * events reads 0 deposits in both frames (no fx drift):
 *  - equity-linked legs (`stock_buy` / `stock_sell` / `dividend_payout`) mirror the stock
 *    side's attribution exactly (wire pesos / composite / reference rate), negated — so the
 *    two legs of every internal brokerage move cancel to the peso at bucket level;
 *  - rows carrying a real CLP leg (compra conversions' counter pair) use those actual pesos;
 *  - anything else converts the USD magnitude at the event date's sell rate (same rate family
 *    as the balance valuation).
 */
export function loadForeignCashCapitalSortFlows(
  accountIds: number[]
): Map<number, EquityCapitalSortFlow[]> {
  const currencyOf = new Map<number, string>();
  for (const id of new Set(accountIds)) {
    const c = id > 0 ? foreignCashCurrencyOf(id) : null;
    if (c != null) currencyOf.set(id, c);
  }
  const ids = [...currencyOf.keys()];
  const out = new Map<number, EquityCapitalSortFlow[]>();
  if (ids.length === 0) return out;
  const ph = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT id, account_id, from_account_id, to_account_id, ${MOVEMENT_AMOUNT_COLUMNS_SQL},
              occurred_on, note, units_delta, flow_kind
       FROM movements
       WHERE account_id IN (${ph}) OR from_account_id IN (${ph}) OR to_account_id IN (${ph})
       ORDER BY occurred_on, id`
    )
    .all(...ids, ...ids, ...ids) as MovementTransferRow[];
  const requested = new Set(ids);
  const push = (id: number, flow: EquityCapitalSortFlow): void => {
    if (flow.amt === 0 || !Number.isFinite(flow.amt)) return;
    if (!out.has(id)) out.set(id, []);
    out.get(id)!.push(flow);
  };
  for (const r of rows) {
    if (r.flow_kind === "savings_earnings" || r.flow_kind === "cash_fee") continue; // interest/fees = P/L, not capital
    // Rows that move no dollars (a split, an option expiring or assigned) are no capital event.
    if (r.flow_kind === "stock_split" || r.flow_kind === "option_expire" || r.flow_kind === "option_assign") continue;
    for (const id of new Set([r.account_id, r.from_account_id, r.to_account_id])) {
      if (id == null || !requested.has(id)) continue;
      const currency = currencyOf.get(id)!;
      const nativeSigned = signedNativeDeltaForAccountMovement(r, id, currency);
      if (nativeSigned === 0 || !Number.isFinite(nativeSigned)) continue;
      const sign = nativeSigned > 0 ? 1 : -1;
      const capitalRow: TransferCapitalRow = {
        id: r.id!,
        account_id: r.to_account_id ?? id,
        from_account_id: r.from_account_id,
        occurred_on: r.occurred_on,
        amount: r.amount,
        currency: r.currency,
        counter_amount: r.counter_amount,
        counter_currency: r.counter_currency,
        flow_kind: r.flow_kind ?? "",
      };
      if (r.flow_kind === "stock_buy") {
        for (const f of stockBuyCapitalFlows(capitalRow)) {
          push(id, {
            ...f,
            amt: -f.amt,
            amt_usd: f.amt_usd != null ? -f.amt_usd : null,
            ...(f.amt_native != null ? { amt_native: -f.amt_native } : {}),
            tie: `${f.tie}:cash:${id}`,
          });
        }
        continue;
      }
      if (r.flow_kind === "stock_sell" || r.flow_kind === "dividend_payout") {
        const f = settledFlow(capitalRow, 1);
        if (f) push(id, { ...f, tie: `${f.tie}:cash:${id}` });
        continue;
      }
      if ((OPTION_TRANSFER_FLOW_KINDS as readonly string[]).includes(r.flow_kind ?? "")) {
        // The contract side's attribution, negated: a premium received is +capital on cash
        // (−capital on the contract), a premium paid −capital on cash (+ on the contract).
        const f = settledFlow(capitalRow, optionPremiumSign(r.flow_kind!) === -1 ? 1 : -1);
        if (f) push(id, { ...f, tie: `${f.tie}:cash:${id}` });
        continue;
      }
      if (!FOREIGN_CASH_GENERIC_CAPITAL_FLOW_KINDS.has(r.flow_kind ?? "")) {
        throw new Error(
          `movement ${r.id}: flow kind ${r.flow_kind} moves ${currency} on cash account ${id} but has no capital rule (equityBrokerageCapitalFlows.ts)`
        );
      }
      const clpLeg = Math.abs(movementClpLegOrZero(r));
      const amt =
        clpLeg !== 0
          ? sign * clpLeg
          : sign *
            foreignCashToClpAt(Math.abs(nativeSigned), currency, r.occurred_on, `usdCashDeposit:${r.id}`);
      push(id, {
        occurred_on: r.occurred_on,
        amt,
        amt_usd: null,
        ...nativeFlowLeg(nativeSigned, currency),
        capital_kind: clpLeg !== 0 ? "clp_wire" : "usd_reference",
        tie: `u:${r.id}:${id}`,
      });
    }
  }
  return out;
}

export function loadEquityBrokerageCapitalInflowEvents(
  accountIds: number[]
): Map<number, DepositInflowEvent[]> {
  const map = loadEquityBrokerageCapitalSortFlows(accountIds);
  const out = new Map<number, DepositInflowEvent[]>();
  for (const [id, flows] of map) {
    const sorted = [...flows].sort(
      (a, b) => a.occurred_on.localeCompare(b.occurred_on) || compareEventKeys(a.tie, b.tie)
    );
    out.set(
      id,
      sorted
        .filter((f) => f.amt !== 0 && Number.isFinite(f.amt))
        .map(({ occurred_on, amt, amt_usd, amt_native, native_currency, capital_kind }) => ({
          occurred_on,
          amt,
          amt_usd,
          ...(native_currency != null ? { amt_native, native_currency } : {}),
          capital_kind,
        }))
    );
  }
  return out;
}
