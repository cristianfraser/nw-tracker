import { valuationCurrency } from "./valuationValue.js";
import { hasCuotaLedgerUnitsEvents } from "./accountPosition.js";
import { equityShareUnitsThroughYmd } from "./brokerageEquityMtm.js";
import { checkingMovementBalanceClpAtCached } from "./checkingCartolaBalances.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { deptoAccountMarkClpAtYmd } from "./deptoLedgerFromMovements.js";
import { cryptoCoinCumulativeThroughDate } from "./cryptoValuation.js";
import { fintualGoalUnitsFromMovementsThroughDate } from "./fintualGoalUnits.js";
import { afpCuotasCumulativeThroughDate as afpCuotas } from "./afpUnoValuation.js";
import { postCloseLiveBalanceAdjustmentFrame } from "./ccBillingBalances.js";
import { assertCardFrameIsHome } from "./cards/cardCurrencies.js";
import { storedMarkValueWithFlowCarry } from "./storedMarkFlowCarry.js";
import { foreignCashBalanceAt } from "./foreignCashAccounts.js";
import { clpCashBalanceClpAt } from "./clpCashAccounts.js";
import { accountTodayValue } from "./accountTodayValue.js";
import { db } from "./db.js";
import { historyTierMemo, historyTrimByDay } from "./cacheRegistry.js";
import { equityQuoteCurrency } from "./equityQuote.js";
import { holdingPriceAt, instrumentNativeValue, type InstrumentHolding } from "./holdingPrices.js";
import { accountProfileOptional, type AccountProfile, type Holding } from "./accountProfile.js";
import { cardNativeValueInUnit } from "./cardValueInUnit.js";
import { optionContractsThroughDate } from "./optionPosition.js";
import type { CurrencyCode } from "./rates.js";
import { convertValue, type ValueSide } from "./valueConvert.js";
import {
  latestCreditCardValuationRowAsOf,

} from "./valuationLatest.js";

export type AccountMarkAtYmd = { value_clp: number; as_of_date: string };

/**
 * What an account held on a day, as the valuation stack reads it (`docs/holdings-currency-plan.md`):
 * a quantity of a currency (cash and checking ledgers, stored marks, and — until their own
 * phases — the card's owed walk and the depto ledger's pesos), or of an instrument priced by
 * `holdingPriceAt` (shares, coins, cuotas). An instrument is the asset only on a day its price
 * is on file: without one the stack falls through to the next way the account records a value,
 * as it always has (an AFP month before the price series reads its stored mark).
 */
export type QtyMark = {
  qty: number;
  asset: Exclude<Holding, { kind: "card" }>;
  as_of_date: string;
};

/** The side a value of this account converts at: a liability's balance is a debt. */
export function accountValueSide(accountId: number): ValueSide {
  return accountProfileOptional(accountId)?.side ?? "asset";
}

const currency = (code: CurrencyCode, qty: number, as_of_date: string): QtyMark => ({
  qty,
  asset: { kind: "currency", code },
  as_of_date,
});

/** The fund an account holds, priced in its series' currency (the profile's holding). */
function fundAsset(profile: AccountProfile, seriesKey: string): InstrumentHolding {
  const h = profile.holding;
  if (h.kind !== "fund" || h.seriesKey !== seriesKey) {
    throw new Error(`account ${profile.id}: holding is not the fund ${seriesKey}`);
  }
  return h;
}

function fundMark(asset: InstrumentHolding, ymd: string, cuotas: number | null): QtyMark | "zero_needs_events" | null {
  if (cuotas == null || !(cuotas > 1e-9) || !Number.isFinite(cuotas)) return "zero_needs_events";
  const px = holdingPriceAt(asset, ymd);
  if (!px) return null;
  return { qty: cuotas, asset, as_of_date: px.as_of };
}

/**
 * What the account held on `asOfYmd`, by its profile's quantity source. A source that has no
 * figure that day (an instrument before its price series, a ledger with no balance) falls back to
 * the account's stored marks ({@link bookMark}), as it always has.
 */
function historicalQtyMarkUncached(profile: AccountProfile, asOfYmd: string): QtyMark | null {
  const accountId = profile.id;
  const q = profile.quantity;
  switch (q.kind) {
    case "cuota_ledger": {
      // Σ cuotas × the series' valor cuota on or before the date. Emptied (or switched out of)
      // after holding cuotas: an explicit 0 dated the day asked.
      const asset = fundAsset(profile, q.seriesKey);
      const m = fundMark(asset, asOfYmd, fintualOrLedgerCuotas(accountId, asOfYmd, "ledger"));
      if (m === "zero_needs_events") {
        if (hasCuotaLedgerUnitsEvents(accountId)) {
          return { qty: 0, asset, as_of_date: asOfYmd };
        }
      } else if (m) {
        return m;
      }
      return bookMark(profile, asOfYmd);
    }
    case "fintual_goal": {
      const asset = fundAsset(profile, q.seriesKey);
      const m = fundMark(asset, asOfYmd, fintualOrLedgerCuotas(accountId, asOfYmd, "fintual"));
      if (m === "zero_needs_events") {
        // Fully withdrawn (or never funded): an explicit 0, dated on the price day.
        const px = holdingPriceAt(asset, asOfYmd);
        return {
          qty: 0,
          asset,
          as_of_date: px?.as_of ?? chileCalendarTodayYmd(),
        };
      }
      return m ?? bookMark(profile, asOfYmd);
    }
    // A cash ledger's balance is the sum of its stored amounts: always a number, never a stored mark.
    case "checking_ledger":
      return currency("clp", finiteLedgerBalance(checkingMovementBalanceClpAtCached(accountId, asOfYmd), accountId, asOfYmd), asOfYmd);
    case "foreign_ledger":
      return currency(q.currency, finiteLedgerBalance(foreignCashBalanceAt(accountId, asOfYmd), accountId, asOfYmd), asOfYmd);
    case "clp_ledger":
      return currency("clp", finiteLedgerBalance(clpCashBalanceClpAt(accountId, asOfYmd), accountId, asOfYmd), asOfYmd);
    case "stock": {
      const asset: InstrumentHolding = { kind: "stock", ticker: q.ticker, quote: equityQuoteCurrency(q.ticker) };
      const units = equityShareUnitsThroughYmd(accountId, asOfYmd);
      if (!(units > 0) || !Number.isFinite(units)) return { qty: 0, asset, as_of_date: asOfYmd };
      if (holdingPriceAt(asset, asOfYmd)) return { qty: units, asset, as_of_date: asOfYmd };
      return bookMark(profile, asOfYmd);
    }
    case "option_contracts": {
      // Signed contracts × the contract's intrinsic value (`holdingPrices.ts`) is a contract's
      // only value source — never a book mark. No contracts (not opened yet, closed, expired,
      // assigned): an explicit 0, no price read.
      const asset = profile.holding;
      if (asset.kind !== "option") throw new Error(`account ${accountId}: option contract account holds no option`);
      const contracts = optionContractsThroughDate(accountId, asOfYmd);
      if (!Number.isFinite(contracts) || contracts === 0) return { qty: 0, asset, as_of_date: asOfYmd };
      // Throws when the underlying has no close on or before the day.
      holdingPriceAt(asset, asOfYmd);
      return { qty: contracts, asset, as_of_date: asOfYmd };
    }
    case "coin": {
      // Units × close × fx is crypto's only value source — no stored-row fallback.
      const asset: InstrumentHolding = {
        kind: "coin",
        coin: q.priceTicker.replace(/-USD$/i, ""),
        priceTicker: q.priceTicker,
        quote: "usd",
      };
      const units = cryptoCoinCumulativeThroughDate(accountId, asOfYmd);
      if (!Number.isFinite(units) || units <= 1e-12) return { qty: 0, asset, as_of_date: asOfYmd };
      if (!holdingPriceAt(asset, asOfYmd)) {
        throw new Error(
          `crypto account ${accountId}: cannot mark ${asOfYmd} (no ${q.priceTicker} close in equity_daily on or before ${asOfYmd}); crypto is valued from units × close × fx only — backfill the missing series`
        );
      }
      return { qty: units, asset, as_of_date: asOfYmd };
    }
    case "depto_property": {
      const depto = deptoAccountMarkClpAtYmd(accountId, asOfYmd);
      // A property's valuations are its appraisals, not its value: nothing to fall back to.
      return depto ? currency("clp", depto.value_clp, depto.as_of_date) : null;
    }
    case "depto_loan": {
      // The depto ledger is a loan's only value source (a loan has no stored valuations since
      // migration 261); none before its first ledger row.
      const depto = deptoAccountMarkClpAtYmd(accountId, asOfYmd);
      return depto ? currency("clp", depto.value_clp, depto.as_of_date) : null;
    }
    case "card": {
      // Owed-on-date convention (Saldo pasivos / chart lines): stored `valuations` for
      // historical dates, live billing balance for today+ — not the billing-month "balance
      // total", which subtracts the next-month payment before it happens. Between anchors,
      // per-day owed carries the anchor plus post-anchor signed line activity (charges +,
      // PAGOs −) — the same evidence stream the month-end writer applies post-cierre.
      // Installments enter at anchors (cupo-based), matching the billing module.
      const cc = latestCreditCardValuationRowAsOf(accountId, asOfYmd);
      // That read ends in the card's stored row on or before the date: nothing else to read.
      if (!cc) return null;
      if (!Number.isFinite(cc.value_clp)) {
        throw new Error(`accountMarkClpAtYmd: card ${accountId} owes a non-finite amount on ${asOfYmd}`);
      }
      if (cc.as_of_date < asOfYmd) {
        // A stored peso row plus the evidence's frame values: pesos only while the frame is pesos.
        assertCardFrameIsHome(accountId, "accountMarkClpAtYmd peso anchor carry");
      }
      const value_clp =
        cc.as_of_date < asOfYmd
          ? Math.round(
              cc.value_clp +
                postCloseLiveBalanceAdjustmentFrame(accountId, cc.as_of_date, asOfYmd, {
                  includeInstallmentPurchases: true,
                })
            )
          : cc.value_clp;
      // The card's VALUE in pesos (each sub-balance at the day's rate; the valuations cache is pesos
      // by design), never a billing-frame figure: `cardValueInUnit` re-reads the sub-balances for any other unit.
      return currency("clp", value_clp, cc.as_of_date); // convention-ok: the card's value cache (valuations, the walk's value) is pesos by design
    }

    case "book_mark":
      return bookMark(profile, asOfYmd);
  }
}

function finiteLedgerBalance(balance: number, accountId: number, asOfYmd: string): number {
  if (!Number.isFinite(balance)) {
    throw new Error(`accountMarkClpAtYmd: cash ledger of account ${accountId} sums to a non-finite balance on ${asOfYmd}`);
  }
  return balance;
}

const stmtStoredMarkOnOrBefore = db.prepare(
  `SELECT as_of_date, value, currency FROM valuations
   WHERE account_id = ? AND as_of_date <= ?
   ORDER BY as_of_date DESC LIMIT 1`
);

/**
 * The account's stored mark on or before the date. Book-value carry (`profile.flowCarry`): a
 * stale mark forward-fills plus net flows since its date, so a deposit day moves the value (daily
 * pl 0) instead of booking −flow until the next mark. The carried flows are pesos: a mark stored
 * in another currency has no carry to add.
 */
function bookMark(profile: AccountProfile, asOfYmd: string): QtyMark | null {
  const stored = stmtStoredMarkOnOrBefore.get(profile.id, asOfYmd) as
    | { as_of_date: string; value: number; currency: string }
    | undefined;
  if (stored?.value == null || !Number.isFinite(stored.value)) return null;
  const code = valuationCurrency(stored.currency, "accountMarkClpAtYmd");
  if (!profile.flowCarry || stored.as_of_date === asOfYmd) {
    return currency(code, stored.value, stored.as_of_date);
  }
  if (code !== "clp") {
    throw new Error(
      `accountMarkClpAtYmd: account ${profile.id} has a ${code} book mark on ${stored.as_of_date}; the flow carry to ${asOfYmd} is in pesos`
    );
  }
  return currency(
    "clp",
    storedMarkValueWithFlowCarry(profile, stored.value, stored.as_of_date, asOfYmd),
    stored.as_of_date
  );
}

function fintualOrLedgerCuotas(accountId: number, ymd: string, which: "ledger" | "fintual"): number | null {
  if (which === "fintual") return fintualGoalUnitsFromMovementsThroughDate(accountId, ymd);
  // Same rounding the position card reads (4 decimals: the certificates print 2, the ledger 4).
  return afpCuotas(accountId, ymd);
}

/**
 * The quantity's value in the currency it is priced in: a currency quantity is itself, an
 * instrument is units × its price on the day (a fund rounded to its quote
 * currency's coin, `instrumentNativeValue`). An empty position is 0 without reading a price.
 */
export function qtyMarkNativeValue(
  mark: QtyMark,
  ymd: string,
  now?: Date,
  settled = false
): { value: number; currency: CurrencyCode } | null {
  const a = mark.asset;
  if (a.kind === "currency") return { value: mark.qty, currency: a.code };
  if (mark.qty === 0) return { value: 0, currency: a.quote };
  const px = holdingPriceAt(a, ymd, now || settled ? { ...(now ? { now } : {}), settled } : undefined);
  if (!px) return null;
  const value = instrumentNativeValue(a, mark.qty, px.price);
  return Number.isFinite(value) ? { value, currency: px.currency } : null;
}

/**
 * A past day's quantity reads evidence on or before the day, with two reaches the rule covers: a
 * card with no anchor yet values its foreign lines at a later pay-by rate (75 days, as a traspaso
 * link reaches), and an empty Fintual goal carries the day it was read on as its `as_of_date`
 * (dropped once that day is over).
 */
const QTY_MARK_BY_DAY = historyTrimByDay<string, QtyMark | null>((key, mark) => {
  const day = key.slice(key.lastIndexOf("|") + 1);
  return mark && mark.as_of_date > day ? mark.as_of_date : day;
}, 75);

/**
 * {@link historicalQtyMarkUncached} for a day other than Chile today. A past day reads no live
 * input, so it is kept in the history tier (`cacheRegistry.ts`). An id with no account row (a
 * synthetic chart line) holds nothing.
 */
export function accountHistoricalQtyMark(accountId: number, asOfYmd: string): QtyMark | null {
  const profile = accountProfileOptional(accountId);
  if (!profile) return null;
  if (asOfYmd >= chileCalendarTodayYmd()) return historicalQtyMarkUncached(profile, asOfYmd);
  const memo = historyTierMemo<string, QtyMark | null>("account_qty_marks", QTY_MARK_BY_DAY);
  const key = `${accountId}|${asOfYmd}`;
  let mark = memo.get(key);
  if (mark === undefined) {
    mark = historicalQtyMarkUncached(profile, asOfYmd);
    memo.set(key, mark);
  }
  return mark;
}

/**
 * The quantity mark for a day before Chile today, never memoized: for the per-account daily
 * quantity series (`accountMarkDailyCache.ts`), which keep their own store.
 */
export function accountHistoricalQtyMarkUncached(accountId: number, asOfYmd: string): QtyMark | null {
  if (asOfYmd >= chileCalendarTodayYmd()) {
    throw new Error(`accountHistoricalQtyMarkUncached: ${asOfYmd} is not before Chile today`);
  }
  const profile = accountProfileOptional(accountId);
  return profile ? historicalQtyMarkUncached(profile, asOfYmd) : null;
}

/** A quantity mark's value in `unit` on `ymd`: priced, then converted once at `side`. */
export function qtyMarkValueIn(
  accountId: number,
  mark: QtyMark,
  ymd: string,
  unit: CurrencyCode,
  side: ValueSide,
  now?: Date,
  settled = false
): number | null {
  const native = qtyMarkNativeValue(mark, ymd, now, settled);
  if (!native) return null;
  if (accountProfileOptional(accountId)?.quantity.kind === "card") return cardNativeValueInUnit(accountId, native, ymd, unit, now);
  const out = convertValue(native.value, native.currency, unit, ymd, side, now);
  if (out == null && mark.asset.kind === "coin") {
    throw new Error(
      `crypto account ${accountId}: cannot mark ${ymd} (no ${native.currency.toUpperCase()}/${unit.toUpperCase()} rate); crypto is valued from units × close × fx only — backfill the missing series`
    );
  }
  return out;
}

/**
 * Account CLP mark at a calendar date: the account's one today value when `asOfYmd` is Chile
 * today, else what it held that day (UF día, cuotas × valor, shares × close, the cartola
 * balance, the depto ledger) valued in pesos — not "latest on file". `settled` reads Chile today
 * as stored too (prices on file, no live quote): a live day anchor dated today (`liveDayAnchor.ts`).
 */
export function accountMarkClpAtYmd(accountId: number, asOfYmd: string, opts?: { settled?: boolean }): AccountMarkAtYmd | null {
  const settled = opts?.settled === true;
  if (asOfYmd === chileCalendarTodayYmd() && !settled) {
    // Today is the account's one today value (`accountTodayValue`): the same figure the
    // dashboard row, the account page and the charts' live last point show.
    const live = accountTodayValue(accountId);
    return live ? { value_clp: live.value_clp, as_of_date: live.as_of_date } : null;
  }
  const mark = accountHistoricalQtyMark(accountId, asOfYmd);
  if (!mark) return null;
  const clp = qtyMarkValueIn(accountId, mark, asOfYmd, "clp", accountValueSide(accountId), undefined, settled);
  return clp != null && Number.isFinite(clp) ? { value_clp: clp, as_of_date: mark.as_of_date } : null;
}
