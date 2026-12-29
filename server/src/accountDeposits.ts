import { minorAmountSql } from "./moneySql.js";
import { foreignCashToClpAt, isForeignCashAccount } from "./foreignCashAccounts.js";
import { movementCountsAsPersonalDeposit, movementIsStateContribution } from "./depositFlowKind.js";
import { accountIsMonthPrecisionDated } from "./accountBucket.js";
import { accountUsesEquityMtm } from "./brokerageEquityMtm.js";
import { isCreditCardAccountId } from "./ccAccountKind.js";
import type { DepositInflowEvent } from "./depositInflowEvent.js";

export type { DepositInflowEvent };
import { chileCalendarTodayYmd } from "./chileDate.js";
import {
  loadEquityBrokerageCapitalSortFlows,
  loadOptionContractCapitalSortFlows,
  loadForeignCashCapitalSortFlows,
} from "./equityBrokerageCapitalFlows.js";
import { db } from "./db.js";
import { historyTierMemo } from "./cacheRegistry.js";
import { signedClpDeltaForAccountMovement, type MovementTransferRow } from "./movementTransfer.js";
import {
  MOVEMENT_AMOUNT_COLUMNS_SQL,
  MOVEMENT_CLP_LEG_SQL,
  movementClpLegOrZero,
  type MovementAmountFields,
} from "./movementAmounts.js";
import { OPTION_UNITS_FLOW_KINDS } from "./optionFlowKinds.js";
import { isHomeCurrency } from "./displayUnits.js";
import { nativeFlowLeg } from "./rates.js";
import { returnViewOfDepositEvents } from "./valuationIncomplete.js";
import { compareEventKeys } from "./sameDayOrder.js";

/**
 * External capital: the signed CLP leg on `movements`. Charts (“aportes acum.”), the dashboard
 * deposits, rentabilidad and the summary “Depositado” all read the PERSONAL-capital timeline
 * ({@link loadMergedDisplayDepositInflowEvents} — every flow but the APV-A state bonus, one
 * predicate: `movementCountsAsPersonalDeposit`); the full timeline including the bonus
 * ({@link loadMergedDepositInflowEvents}) is informational (“Historial de aportes”, fx scans).
 *
 * Equity MTM stock accounts (post USD-cash migration): **`stock_buy` / `stock_sell`** transfer USD legs
 * converted to CLP at payment date. Legacy SPY/VEA rows still use **`deposit`** / **`withdrawal`**
 * on `account_id` when present.
 *
 * Dividends: `dividend_payout` counts as a negative capital flow on the stock; a
 * reinvestment is a separate `stock_buy` transfer that nets it out.
 */

type SortFlow = {
  occurred_on: string;
  amt: number;
  tie: string;
  /** Transfer legs only: the transfer's other endpoint. */
  counter_account_id?: number;
  /** A dollar row's own dollars (signed like `amt`). */
  amt_usd?: number | null;
  /** A row in another foreign currency: its own amount (signed like `amt`) and that currency. */
  amt_native?: number | null;
  native_currency?: string | null;
};

/** "Today" for bank-dated timelines: no stored date ever exceeds it, so nothing is re-dated. */
const DISPLAY_DATING_OFF = "9999-12-31";

type MergedSortFlow = SortFlow & {
  amt_usd?: number | null;
  amt_native?: number | null;
  native_currency?: string | null;
  capital_kind?: DepositInflowEvent["capital_kind"];
};


const BROKERAGE_NON_CASH_FLOW_KINDS = new Set([
  "fx_purchase",
  "fx_exchange",
  "stock_buy",
  "stock_sell",
  "dividend_payout",
  // A split moves shares, never money (`equitySplits.ts`).
  "stock_split",
  // Units of one pension manager for another's (`pensionAccountStays.ts`): never money.
  "pension_manager_change",
  // Shares held before the first document: their stated cost, if any, is read by the equity loaders (`equityBrokerageCapitalFlows.ts`).
  "opening_units",
  // An option's premium settles in USD cash; both legs come from the capital-flow loaders
  // (`loadOptionContractCapitalSortFlows` / `loadForeignCashCapitalSortFlows`). An expiry or an
  // assignment moves contracts, never money.
  ...OPTION_UNITS_FLOW_KINDS,
]);

/** Bank-paid yield (Abonos / Intereses) on cuenta_ahorro_vivienda — P/L, not personal capital. */
export const SAVINGS_EARNINGS_FLOW_KIND = "savings_earnings";
/** Commission charged to a cash balance (Racional portafolio comisión) — P/L cost, not capital. */
export const CASH_FEE_FLOW_KIND = "cash_fee";

/** Equity MTM accounts — ignore legacy Table 1-3 `dep_stocks` rows without `flow_kind`. */
function equityMtmAccountIdsSet(accountIds: number[]): Set<number> {
  return new Set(accountIds.filter((id) => id > 0 && accountUsesEquityMtm(id)));
}

function loadMovementSignedFlowEvents(
  accountIds: number[],
  personalOnly: boolean
): Map<number, SortFlow[]> {
  const uniq = [...new Set(accountIds.filter((id) => id > 0))];
  if (uniq.length === 0) return new Map();
  const ph = uniq.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT account_id, occurred_on, ${MOVEMENT_AMOUNT_COLUMNS_SQL}, id, note, flow_kind, units_delta,
              EXISTS (SELECT 1 FROM loan_payments p WHERE p.movement_id = movements.id) AS loan_payment
       FROM movements
       WHERE account_id IN (${ph})
       ORDER BY account_id, occurred_on, id`
    )
    .all(...uniq) as (MovementAmountFields & {
    account_id: number;
    occurred_on: string;
    id: number;
    note: string | null;
    flow_kind: string | null;
    units_delta: number | null;
    loan_payment: number;
  })[];
  const equityMtmIds = equityMtmAccountIdsSet(uniq);
  const foreignCashIds = new Set(uniq.filter((id) => isForeignCashAccount(id)));
  const map = new Map<number, SortFlow[]>();
  for (const r of rows) {
    // USD-cash rows are emitted by loadForeignCashCapitalSortFlows (native USD legs) — skip here
    // so each row is counted exactly once.
    if (foreignCashIds.has(r.account_id)) continue;
    if (equityMtmIds.has(r.account_id) && r.flow_kind == null) continue;
    if (r.flow_kind != null && BROKERAGE_NON_CASH_FLOW_KINDS.has(r.flow_kind)) continue;
    if (r.flow_kind === SAVINGS_EARNINGS_FLOW_KIND || r.flow_kind === CASH_FEE_FLOW_KIND) continue;
    if (personalOnly && !movementCountsAsPersonalDeposit(r.flow_kind)) continue;
    // A purchase of fund units in another currency than pesos on an account that is not cash in
    // it (a payroll contribution to a 401(k) or an HSA in dollars, a fund bought in euros): its
    // own amount, signed by the row, in pesos at the day's rate, with its native leg. A loan
    // payment charged in another currency (`loan_payments`) is capital the same way. Any other
    // single-leg foreign row keeps reading no peso leg (it moves no capital here).
    if (!isHomeCurrency(r.currency) && (r.units_delta != null || r.loan_payment === 1)) {
      if (!Number.isFinite(r.amount) || r.amount === 0) continue;
      const native = r.amount;
      const amt = Math.sign(native) * foreignCashToClpAt(Math.abs(native), r.currency, r.occurred_on, `foreignFundDeposit:${r.id}`);
      if (!map.has(r.account_id)) map.set(r.account_id, []);
      map.get(r.account_id)!.push({ occurred_on: r.occurred_on, amt, ...nativeFlowLeg(native, r.currency), tie: `m:${r.id}` });
      continue;
    }
    const amt = movementClpLegOrZero(r);
    if (amt === 0 || !Number.isFinite(amt)) continue;
    if (!map.has(r.account_id)) map.set(r.account_id, []);
    map.get(r.account_id)!.push({ occurred_on: r.occurred_on, amt, tie: `m:${r.id}` });
  }
  return map;
}

/**
 * Manual aporte/retiro transfer legs (Fintual/crypto/AFP/book-ledger cash) touching `accountIds`.
 * These change the account's valuation (cuotas/coin/balance) via `signedClpDeltaForAccountMovement`,
 * so they must also land on the aportes line — otherwise the flow reads as phantom P/L. Equity
 * buy/sell and USD-cash staging legs are excluded (the equity capital-flow path counts those).
 */
function loadTransferLegSignedFlowEvents(
  accountIds: number[],
  personalOnly: boolean
): Map<number, SortFlow[]> {
  const uniq = [...new Set(accountIds.filter((id) => id > 0))];
  if (uniq.length === 0) return new Map();
  const ph = uniq.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT m.id, m.account_id, m.from_account_id, m.to_account_id, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency,
              ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} AS counter_amount, m.counter_currency, m.occurred_on, m.note, m.flow_kind, m.units_delta,
              mm.out_occurred_on AS merge_out_occurred_on, mm.in_occurred_on AS merge_in_occurred_on
       FROM movements m
       LEFT JOIN movement_mirror_merges mm ON mm.transfer_movement_id = m.id
       WHERE m.account_id IS NULL
         AND (m.from_account_id IN (${ph}) OR m.to_account_id IN (${ph}))
       ORDER BY m.occurred_on, m.id`
    )
    .all(...uniq, ...uniq) as (MovementTransferRow & {
    id: number;
    note: string | null;
    merge_out_occurred_on: string | null;
    merge_in_occurred_on: string | null;
  })[];
  const equityMtmIds = equityMtmAccountIdsSet(uniq);
  const foreignCashIds = new Set(uniq.filter((id) => isForeignCashAccount(id)));
  const monthPrecisionIds = new Set(uniq.filter((id) => accountIsMonthPrecisionDated(id)));
  const requested = new Set(uniq);
  const map = new Map<number, SortFlow[]>();
  for (const r of rows) {
    // An AFP fund switch (`afp_fund_switch`) is NOT in the skip set on purpose: its legs are
    // ordinary transfer legs — a withdrawal from the sending fund and a deposit into the
    // receiving one on the switch day, which cancel inside the AFP group — and both endpoints
    // are cuota accounts (neither equity MTM, USD cash nor a card), so nothing below drops them.
    // fx_exchange transfer legs are real CLP↔USD conversions between two cash accounts:
    // the CLP `from` leg must reduce that account's aportes so its balance and deposited line move
    // together (the USD `to` leg is emitted by loadForeignCashCapitalSortFlows — dropped below via
    // foreignCashIds). stock_buy/stock_sell also pass the row-level skip: the equity and USD-cash
    // endpoints are dropped below (equityMtmIds / foreignCashIds — the equity and USD-cash capital-flow
    // paths count those), so only a CLP-cash funding leg contributes its ±CLP leg here
    // (CLP-quoted stocks; USD trades have no CLP leg → 0). A dividend paid into peso cash
    // (`dividend_payout`, stock → cash) is the same shape: its pesos are a deposit on the cash
    // account — the mirror of the capital the stock-side loader takes off the stock — so the
    // dividend is the stock's return once and never the cash account's own.
    if (
      r.flow_kind != null &&
      r.flow_kind !== "fx_exchange" &&
      r.flow_kind !== "stock_buy" &&
      r.flow_kind !== "stock_sell" &&
      r.flow_kind !== "dividend_payout" &&
      BROKERAGE_NON_CASH_FLOW_KINDS.has(r.flow_kind)
    ) {
      continue;
    }
    for (const endpoint of [r.from_account_id, r.to_account_id]) {
      if (endpoint == null || !requested.has(endpoint)) continue;
      if (equityMtmIds.has(endpoint) || foreignCashIds.has(endpoint)) continue;
      // A transfer touching a card (a payment to it, a load paid with it): only the CASH side emits.
      // The card leg is inert here forever — CC flows come from statement evidence
      // (`ccOwedFlowEvents.ts`), so counting the transfer too would double the movement.
      if (isCreditCardAccountId(endpoint)) continue;
      if (personalOnly && !movementCountsAsPersonalDeposit(r.flow_kind)) continue;
      const amt = signedClpDeltaForAccountMovement(r, endpoint);
      if (amt === 0 || !Number.isFinite(amt)) continue;
      // Mirror-converted transfers carry a single date. Bucket each side's aportes event on the
      // day THAT side's valuation evidence actually moves, or flow and value are measured in
      // different frames and the difference lands in P/L:
      //   - month-precision accounts (cuenta ahorro): marks sit in the original leg's month, so
      //     the pre-conversion date keeps a cross-month conversion P/L-neutral per account;
      //   - everything else: balances and `transferLegUnitsThroughDate` both key off the
      //     movement, so the transfer date is where the value moves. Dating those legs at the
      //     original day instead produced a phantom ±X P/L couplet across the settlement gap
      //     (checking → Fintual on 2026-04-21/23: +18M then −18M, cancelling within the month).
      const occurredOn = monthPrecisionIds.has(endpoint)
        ? ((endpoint === r.from_account_id ? r.merge_out_occurred_on : r.merge_in_occurred_on) ??
          r.occurred_on)
        : r.occurred_on;
      if (!map.has(endpoint)) map.set(endpoint, []);
      const counter = endpoint === r.from_account_id ? r.to_account_id : r.from_account_id;
      map.get(endpoint)!.push({
        occurred_on: occurredOn,
        amt,
        tie: `t:${r.id}:${endpoint}`,
        ...(counter != null ? { counter_account_id: counter } : {}),
      });
    }
  }
  return map;
}

/**
 * How events dated after Chile today are dated in the timeline.
 * - `display`: dated today with the bank date kept as `posted_on` — the rule every aggregate
 *   (daily/monthly P/L, strip cells, aportes lines, deposit totals) shares with the ledger
 *   balances (`displayLedgerCutoffYmd`), so value and flow legs never disagree.
 * - `bank`: the bank date as stored — for reconciliation, where an event is paired with a
 *   bank document or another movement by its real date (deposit-match candidates).
 */
type EventDating = "display" | "bank";

/**
 * A merged deposit event plus its identity within the account's timeline (`event_key`: `m:<id>` for
 * a movement row on the account, `t:<id>:<endpoint>` for a transfer leg, the capital-flow keys for
 * equity / USD-cash events) and, for a transfer leg, the transfer's other endpoint.
 */
export type DepositInflowEventWithCounter = DepositInflowEvent & {
  event_key?: string;
  transfer_counter_account_id?: number;
};

/**
 * The merged deposit timeline reads movements only (no quote), so it is kept in the history
 * tier (`cacheRegistry.ts`) across live-quote ticks; callers get their own arrays and events.
 */
function buildMergedDepositMap(
  accountIds: number[],
  personalOnly: boolean,
  dating: EventDating = "display",
  withTransferCounter = false,
  everyDeposit = false
): Map<number, DepositInflowEventWithCounter[]> {
  const memo = historyTierMemo<string, Map<number, DepositInflowEventWithCounter[]>>("merged_deposit_maps");
  const key = `${personalOnly}|${dating}|${withTransferCounter}|${everyDeposit}|${accountIds.join(",")}`;
  let built = memo.get(key);
  if (!built) {
    built = buildMergedDepositMapUncached(accountIds, personalOnly, dating, withTransferCounter, everyDeposit);
    memo.set(key, built);
  }
  const out = new Map<number, DepositInflowEventWithCounter[]>();
  for (const [id, events] of built) out.set(id, events.map((e) => ({ ...e })));
  return out;
}

function buildMergedDepositMapUncached(
  accountIds: number[],
  personalOnly: boolean,
  dating: EventDating,
  withTransferCounter: boolean,
  everyDeposit: boolean
): Map<number, DepositInflowEventWithCounter[]> {
  const requested = new Set(accountIds.filter((id) => id > 0));
  const returnView = personalOnly && dating === "display" && !withTransferCounter && !everyDeposit;
  const mov = loadMovementSignedFlowEvents(accountIds, personalOnly);
  const transfers = loadTransferLegSignedFlowEvents(accountIds, personalOnly);
  const equityCap = loadEquityBrokerageCapitalSortFlows(accountIds);
  // An option contract's premiums: capital out of the contract when received, into it when paid
  // (the cash leg's mirror comes from the USD-cash loader).
  const optionCap = loadOptionContractCapitalSortFlows(accountIds);
  // USD-cash accounts (event-based since 2026-08-04): all their legs come from this one
  // loader — the generic movement/transfer paths above skip usd-cash endpoints, so each
  // (row, endpoint) is counted exactly once.
  const foreignCashCap = loadForeignCashCapitalSortFlows(accountIds);
  const ids = new Set<number>([
    ...mov.keys(),
    ...transfers.keys(),
    ...equityCap.keys(),
    ...optionCap.keys(),
    ...foreignCashCap.keys(),
    ...requested,
  ]);
  // Forward-posted rows (bank date after today) are display-dated today — see
  // `displayLedgerCutoffYmd`. They already sort last, so re-dating keeps the order.
  const today = dating === "display" ? chileCalendarTodayYmd() : DISPLAY_DATING_OFF;
  const out = new Map<number, DepositInflowEventWithCounter[]>();
  for (const id of ids) {
    const movFlows: MergedSortFlow[] = [...(mov.get(id) ?? []), ...(transfers.get(id) ?? [])].map(
      (f) => ({ ...f })
    );
    const eqFlows: MergedSortFlow[] = [
      ...(equityCap.get(id) ?? []),
      ...(optionCap.get(id) ?? []),
      ...(foreignCashCap.get(id) ?? []),
    ].map((f) => ({
      occurred_on: f.occurred_on,
      amt: f.amt,
      tie: f.tie,
      amt_usd: f.amt_usd,
      amt_native: f.amt_native,
      native_currency: f.native_currency,
      capital_kind: f.capital_kind,
    }));
    const all = [...movFlows, ...eqFlows].filter((e) => e.amt !== 0 && Number.isFinite(e.amt));
    // The aggregates' view (the display events): an account whose valuation is incomplete moves no capital for
    // the part a return leaves out (`valuationIncomplete.ts`). The reconciliation and audit views keep every event.
    const merged = returnView ? returnViewOfDepositEvents(id, all) : all;
    merged.sort((x, y) => x.occurred_on.localeCompare(y.occurred_on) || compareEventKeys(x.tie, y.tie));
    out.set(
      id,
      merged.map((f) => {
        const forward = f.occurred_on > today;
        return {
          occurred_on: forward ? today : f.occurred_on,
          amt: f.amt,
          ...(forward ? { posted_on: f.occurred_on } : {}),
          ...(f.amt_usd != null && Number.isFinite(f.amt_usd) ? { amt_usd: f.amt_usd } : {}),
          ...(f.amt_native != null && Number.isFinite(f.amt_native) && f.native_currency != null
            ? { amt_native: f.amt_native, native_currency: f.native_currency }
            : {}),
          ...(f.capital_kind ? { capital_kind: f.capital_kind } : {}),
          ...(withTransferCounter ? { event_key: f.tie } : {}),
          ...(withTransferCounter && f.counter_account_id != null
            ? { transfer_counter_account_id: f.counter_account_id }
            : {}),
        };
      })
    );
  }
  return out;
}

/** Full external capital (includes state APV-A bonus when tagged). */
export function loadMergedDepositInflowEvents(accountIds: number[]): Map<number, DepositInflowEvent[]> {
  return buildMergedDepositMap(accountIds, false);
}

/**
 * Full external capital with every event on its BANK date — forward-posted rows included as
 * stored, never re-dated to today. For reconciliation only: pairing a fund deposit with the
 * checking outflow that funded it, or a candidate with an asserted purchase, is a statement
 * about real dates. Aggregates must not use this (they would disagree with the balances).
 */
export function loadMergedDepositInflowEventsBankDated(
  accountIds: number[]
): Map<number, DepositInflowEvent[]> {
  return buildMergedDepositMap(accountIds, false, "bank");
}

/**
 * {@link loadMergedDepositInflowEventsBankDated} with each transfer leg's other endpoint, so the
 * deposit matcher can leave out the legs a transfer row already pairs with their source.
 */
export function loadMergedDepositInflowEventsBankDatedWithTransferCounter(
  accountIds: number[]
): Map<number, DepositInflowEventWithCounter[]> {
  return buildMergedDepositMap(accountIds, false, "bank", true);
}

/** Personal capital only (`deposit` + `state_bonus_transfer_in`; excludes `state_bonus`). */
export function loadMergedDisplayDepositInflowEvents(
  accountIds: number[]
): Map<number, DepositInflowEvent[]> {
  return buildMergedDepositMap(accountIds, true);
}

/**
 * The same events with nothing left out: what was deposited, for the pages that list deposits. The
 * return figures read {@link loadMergedDisplayDepositInflowEvents}, which leaves out the flows of an
 * account that cannot be valued or costed (`valuationIncomplete.ts`) and so reads stored prices.
 */
export function loadEveryDisplayDepositInflowEvent(accountIds: number[]): Map<number, DepositInflowEvent[]> {
  return buildMergedDepositMap(accountIds, true, "display", false, true);
}

/** Full external capital (state bonus included); use for audits and “Historial de aportes”. */
export function getMergedDepositInflowEventsForAccount(accountId: number): DepositInflowEvent[] {
  if (!Number.isFinite(accountId) || accountId <= 0) return [];
  return loadMergedDepositInflowEvents([accountId]).get(accountId) ?? [];
}

export function getMergedDisplayDepositInflowEventsForAccount(accountId: number): DepositInflowEvent[] {
  if (!Number.isFinite(accountId) || accountId <= 0) return [];
  return loadMergedDisplayDepositInflowEvents([accountId]).get(accountId) ?? [];
}

function loadStateContributionMovementEvents(accountIds: number[]): Map<number, SortFlow[]> {
  const uniq = [...new Set(accountIds.filter((id) => id > 0))];
  if (uniq.length === 0) return new Map();
  const ph = uniq.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT account_id, occurred_on, ${MOVEMENT_AMOUNT_COLUMNS_SQL}, id, note, flow_kind
       FROM movements
       WHERE account_id IN (${ph})
         AND ${MOVEMENT_CLP_LEG_SQL} > 0
       ORDER BY account_id, occurred_on, id`
    )
    .all(...uniq) as (MovementAmountFields & {
    account_id: number;
    occurred_on: string;
    id: number;
    note: string | null;
    flow_kind: string | null;
  })[];
  const map = new Map<number, SortFlow[]>();
  for (const r of rows) {
    if (!movementIsStateContribution(r.flow_kind)) continue;
    if (!map.has(r.account_id)) map.set(r.account_id, []);
    map.get(r.account_id)!.push({ occurred_on: r.occurred_on, amt: movementClpLegOrZero(r), tie: `m:${r.id}` });
  }
  return map;
}

/** APV-A state bonus rows (informational; included in full deposit totals). */
export function getStateContributionInflowEventsForAccount(accountId: number): DepositInflowEvent[] {
  if (!Number.isFinite(accountId) || accountId <= 0) return [];
  const flows = loadStateContributionMovementEvents([accountId]).get(accountId) ?? [];
  flows.sort((a, b) => a.occurred_on.localeCompare(b.occurred_on) || compareEventKeys(a.tie, b.tie));
  return flows.map(({ occurred_on, amt }) => ({ occurred_on, amt }));
}

/** Σ of a display-dated timeline: as-of-now like the balances — a row the bank posts after
 *  today is already dated today by `buildMergedDepositMap`, so nothing is held back. */
function sumDepositEvents(events: DepositInflowEvent[]): number {
  return events.reduce((s, e) => s + e.amt, 0);
}

/** Net personal capital (the aportes timeline); same sum as the chart's cumulative end-state. */
export function totalDisplayDepositsClpForAccount(accountId: number): number {
  return sumDepositEvents(getMergedDisplayDepositInflowEventsForAccount(accountId));
}
