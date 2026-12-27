import { isHomeCurrency, roundToCurrency } from "./displayUnits.js";
import type { OffHoursSession } from "./offHoursPrices.js";
import { afpCuotasCumulativeThroughDate } from "./afpUnoValuation.js";
import { holdingPriceAt, instrumentNativeValue } from "./holdingPrices.js";
import {
  getAccountPositionMeta,
  hasCuotaLedgerUnitsEvents,
  liveCuotaLedgerDisplayValueClp,
  liveFintualCertDisplayValueClp,
  positionMarkFromMeta,
  type AccountPositionMeta,
} from "./accountPosition.js";
import { accountProfileOptional, type AccountProfile } from "./accountProfile.js";
import { equityChartZeroClpAtYmd, equityTodayNativeValue } from "./brokerageEquityMtm.js";
import { liveDayConversionYmd } from "./liveDayAnchor.js";
import { cardOwedUnknownOn } from "./cards/cardReplacements.js";
import { checkingMovementBalanceLive } from "./checkingCartolaBalances.js";
import { chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";
import { cardNativeValueInUnit } from "./cardValueInUnit.js";
import type { CurrencyCode } from "./rates.js";
import { convertValue, type ValueSide } from "./valueConvert.js";
import { storedMarkValueWithFlowCarry } from "./storedMarkFlowCarry.js";
import { deptoAccountMarkClpAtYmd } from "./deptoLedgerFromMovements.js";
import { cryptoTodayNativeValue } from "./cryptoValuation.js";
import { foreignCashBalanceAt } from "./foreignCashAccounts.js";
import { clpCashBalanceLive } from "./clpCashAccounts.js";
import { optionContractsThroughDate } from "./optionPosition.js";
import { latestCreditCardBillingBalanceTotalFrameAndAsOfDate } from "./ccCreditCardValuations.js";
import { liveTierCached } from "./cacheRegistry.js";
import {
  latestCreditCardDisplayedBalance,
  latestDisplayedBalanceForAccount,

  latestValuationRowOnOrBeforeChileToday,
} from "./valuationLatest.js";

/**
 * An account's value today.
 * - `value_clp`: the value in pesos (the native value converted at today's rate).
 * - `native_value` / `native_currency`: the value in what it is priced in — dollars for a
 *   dollar ledger, a dollar stock or a coin; pesos for everything else (`docs/holdings-currency-plan.md`).
 *   A reader that wants another unit converts THIS once (`todayValueInUnit`), never the pesos.
 * - `side`: the side of the spread the value converts at (a liability's balance is a debt).
 * - `as_of_date`: the day the figure is dated (the bar / valor cuota day of a market mark, the
 *   stored row's day of a book mark, Chile today for a ledger balance).
 * - `priced_on`: the day its price was observed (`as_of_date` of a market mark, Chile today for
 *   everything else). Information only: no conversion reads it.
 * - `price_session` / `price_traded_at`: a NYSE stock priced at today's off-hours trade, or a
 *   Risky Norris / APV fund overlaid by its basket's off-hours trades (the setting,
 *   docs/off-hours-prices-plan.md, docs/history/off-hours-proxy-plan.md): the latest trade's session and
 *   time; null otherwise.
 */
export type AccountTodayValue = {
  value_clp: number;
  as_of_date: string;
  priced_on: string;
  native_value: number;
  native_currency: CurrencyCode;
  side: ValueSide;
  price_session: OffHoursSession | null;
  price_traded_at: string | null;
};

type RawTodayValue = {
  value: number;
  currency: CurrencyCode;
  as_of_date: string;
  market: boolean;
  price_session?: OffHoursSession;
  price_traded_at?: string;
};

const clpRaw = (v: { value_clp: number; as_of_date: string }, market: boolean): RawTodayValue => ({
  value: v.value_clp,
  currency: "clp",
  as_of_date: v.as_of_date,
  market,
});

/**
 * The stored marks on or before today (the generic tail of every ladder that has no figure of its
 * own today): the latest displayed balance when positive, then — for an AFP cuota ledger — the
 * ledger's position, then the latest valuation row. Book-value carry for manual-marked accounts:
 * stale mark + net personal flows since its date, so a deposit entered today moves today's value
 * (daily/monthly pl 0, not −flow). A liability's balance is never carried.
 */
function storedTodayTail(p: AccountProfile, today: string): RawTodayValue | null {
  const carried = (value_clp: number, as_of_date: string) =>
    p.flowCarry ? storedMarkValueWithFlowCarry(p, value_clp, as_of_date, today) : value_clp;
  const stored = latestDisplayedBalanceForAccount(p.id);
  if (stored?.value_clp != null && stored.value_clp > 0 && stored.as_of_date) {
    return clpRaw({ value_clp: carried(stored.value_clp, stored.as_of_date), as_of_date: stored.as_of_date }, false);
  }
  if (p.quantity.kind === "cuota_ledger" && p.kind === "afp") {
    const live = liveCuotaLedgerDisplayValueClp(p.id, today);
    if (live) return clpRaw(live, true);
  }
  const vrow = latestValuationRowOnOrBeforeChileToday(p.id);
  if (vrow?.value_clp != null && vrow.as_of_date) {
    return clpRaw({ value_clp: carried(vrow.value_clp, vrow.as_of_date), as_of_date: vrow.as_of_date }, false);
  }
  return null;
}

/**
 * Today's value by the profile's quantity source. A source with no figure today falls back to the stored marks
 * ({@link storedTodayTail}).
 */
function rawTodayValue(p: AccountProfile, today: string, now: Date | undefined): RawTodayValue | null {
  const accountId = p.id;
  switch (p.quantity.kind) {
    case "depto_property": {
      // A property's valuations are its appraisals, not its value: the depto ledger or nothing.
      const depto = deptoAccountMarkClpAtYmd(accountId, today);
      return depto ? clpRaw(depto, false) : null;
    }
    case "depto_loan": {
      // The depto ledger is a loan's only value source (no stored valuations: migration 261).
      const depto = deptoAccountMarkClpAtYmd(accountId, today);
      return depto ? clpRaw(depto, false) : null;
    }
    case "fintual_goal": {
      const live = liveFintualCertDisplayValueClp(accountId, today, now);
      return live
        ? { ...clpRaw(live, true), price_session: live.price_session, price_traded_at: live.price_traded_at }
        : storedTodayTail(p, today);
    }
    case "checking_ledger":
      return clpRaw(checkingMovementBalanceLive(accountId), false);
    case "foreign_ledger":
      // Its own currency: converted into a display unit once, at today's rate (live while the fx
      // day is open), so its day P/L in pesos moves with the peso.
      return { value: foreignCashBalanceAt(accountId, today), currency: p.quantity.currency, as_of_date: today, market: false };
    case "clp_ledger":
      return clpRaw(clpCashBalanceLive(accountId), false);
    case "stock": {
      const eq = equityTodayNativeValue(accountId, now);
      if (eq != null) {
        return {
          value: eq.value,
          currency: eq.currency,
          as_of_date: eq.as_of_date,
          market: true,
          price_session: eq.price_session,
          price_traded_at: eq.price_traded_at,
        };
      }
      // Sold out after holding shares: 0, as every historical mark of the account reads.
      if (equityChartZeroClpAtYmd(accountId, today)) {
        return { value: 0, currency: "clp", as_of_date: today, market: true };
      }
      return storedTodayTail(p, today);
    }
    case "option_contracts": {
      // Signed contracts × today's intrinsic value × the multiplier, in the underlying's dollars
      // (`holdingPrices.ts` throws without an underlying price) — never a book mark. No contracts
      // (closed, expired, assigned, not opened yet): 0 today, as every past day reads.
      if (p.holding.kind !== "option") throw new Error(`account ${accountId}: option contract account holds no option`);
      const contracts = optionContractsThroughDate(accountId, today);
      if (!Number.isFinite(contracts) || contracts === 0) {
        return { value: 0, currency: p.holding.quote, as_of_date: today, market: true };
      }
      const px = holdingPriceAt(p.holding, today, now ? { now } : undefined);
      if (!px) throw new Error(`option ${p.holding.occSymbol}: no price today`);
      return { value: instrumentNativeValue(p.holding, contracts, px.price), currency: px.currency, as_of_date: px.as_of, market: true };
    }
    case "coin": {
      // The coins × today's dollar price (the figure the position card prints, converted): units ×
      // close is crypto's only value source — no stored-row fallback.

      const crypto = cryptoTodayNativeValue(accountId, now);
      if (crypto == null) {
        throw new Error(
          `crypto account ${accountId}: no coin close to mark today; crypto is valued from units × close × fx only — backfill equity_daily`
        );
      }
      return { value: crypto.value, currency: crypto.currency, as_of_date: crypto.as_of_date, market: true };
    }
    case "cuota_ledger": {
      // AFC values from its cuota ledger first — the stored monthly rows are the pre-ledger
      // benchmark, not a mark (AFP keeps its stored-first order in the tail: its sync stamps a
      // today row from the same cuotas × px, so the two agree).
      if (p.kind === "afc") {
        const live = liveCuotaLedgerDisplayValueClp(accountId, today);
        if (live) return clpRaw(live, true);
      }
      return storedTodayTail(p, today);
    }
    case "card": {
      // Owed on the day: the evidence walk (`ccOwedWalkClpAtYmd`), signed — negative when the
      // card is in credit — the same frame as every past day. The billing formula is a different
      // framing of the same debt and stays the fallback for a card with no walk.
      const owed = latestCreditCardDisplayedBalance(accountId, today);
      if (owed) {
        if (!Number.isFinite(owed.value_clp)) throw new Error(`card ${accountId} owes a non-finite amount today`);
        return clpRaw(owed, false);
      }
      if (cardOwedUnknownOn(accountId, today)) return null;
      // No walk and no stored row (that read ends in the card's stored valuations): the billing total,
      // native in the card's billing frame.
      const billing = latestCreditCardBillingBalanceTotalFrameAndAsOfDate(accountId);
      if (billing != null && billing.as_of_date) {
        return { value: billing.value, currency: billing.currency, as_of_date: billing.as_of_date, market: false };
      }
      return null;
    }
    case "book_mark":
      return storedTodayTail(p, today);
  }
}

/**
 * The value an account shows today — THE figure behind the dashboard row, the account page
 * header, the today mark (`accountMarkClpAtYmd` at Chile today, so the daily series and the
 * prior-day deltas), the current month's performance row and every chart's live last point.
 *
 * Units-priced accounts — cuota ledgers (AFP / AFC), Fintual cert funds, crypto — are valued by
 * their position (units through today × price): `positionMeta` when the caller already asked for
 * it, at Chile today, else asked here. Everything else takes the raw today stack. `now` reaches
 * the quote-driven pieces (equity, crypto, the position); the calendar day is Chile today.
 */
export function accountTodayValue(
  accountId: number,
  opts?: { positionMeta?: AccountPositionMeta | null; now?: Date }
): AccountTodayValue | null {
  const now = opts?.now;
  // Asked by every reader of today (rows, perf rows, daily points, bucket totals): computed once
  // per live tier (`cacheRegistry.ts`) on the real clock, unless the caller hands its own
  // position (then the figure is built from it).
  if (now === undefined && opts?.positionMeta === undefined) {
    const value = liveTierCached("account_today_values", String(accountId), () =>
      accountTodayValueFor(accountId, undefined, undefined)
    );
    return value ? { ...value } : null;
  }
  return accountTodayValueFor(accountId, opts?.positionMeta, now);
}

function accountTodayValueFor(
  accountId: number,
  positionMeta: AccountPositionMeta | null | undefined,
  now: Date | undefined
): AccountTodayValue | null {
  const p = accountProfileOptional(accountId);
  if (!p) return null;
  const today = chileCalendarTodayYmd();
  const side: ValueSide = p.side;
  // A market account converts at its live day's session rate until its market opens.
  const rateYmd = liveDayConversionYmd(accountId, now);
  const done = (raw: RawTodayValue): AccountTodayValue | null => {
    const value_clp = convertValue(raw.value, raw.currency, "clp", rateYmd, side, now);
    if (value_clp == null) return null;
    return {
      value_clp,
      as_of_date: raw.as_of_date,
      priced_on: raw.market ? raw.as_of_date : today,
      native_value: raw.value,
      native_currency: raw.currency,
      side,
      price_session: raw.price_session ?? null,
      price_traded_at: raw.price_traded_at ?? null,
    };
  };

  if (p.quantity.kind === "cuota_ledger" && p.holding.kind === "fund" && p.holding.quote !== "clp") {
    // A fund on a series in another currency (a 401(k)'s dollar fund): its cuotas × today's valor
    // cuota in that currency, converted once (`done`), never through pesos.
    const cuotas = afpCuotasCumulativeThroughDate(accountId, today);
    if (cuotas < 0) {
      throw new Error(`Account ${accountId}: its cuotas sum to ${cuotas} on ${today} — the ledger holds more out than in`);
    }
    if (cuotas === 0) {
      return hasCuotaLedgerUnitsEvents(accountId)
        ? done({ value: 0, currency: p.holding.quote, as_of_date: today, market: true })
        : null;
    }
    const px = holdingPriceAt(p.holding, today, now ? { now } : undefined);
    if (!px) return null;
    return done({ value: roundToCurrency(cuotas * px.price, px.currency), currency: px.currency, as_of_date: px.as_of, market: true });
  }
  if (p.quantity.kind === "cuota_ledger" || p.quantity.kind === "fintual_goal") {
    // The position as of TODAY, never as of the mark's date: an AFC whose valor cuota lags
    // counted its cuotas through the price day, and a fund account right after a switch read
    // the position before the cuotas arrived. Cuotas are priced in pesos.
    const meta =
      positionMeta !== undefined ? positionMeta : getAccountPositionMeta(accountId, { asOfYmd: today, now });
    const mark = positionMarkFromMeta(accountId, meta);
    if (mark) {
      return done({
        value: mark.value_clp,
        currency: "clp",
        as_of_date: mark.as_of_date ?? today,
        market: true,
        // A Risky Norris / APV cuota moved by the basket's off-hours trades (`rnProxyOffHours.ts`).
        price_session: meta?.price_session,
        price_traded_at: meta?.price_traded_at,
      });
    }
  }

  const raw = rawTodayValue(p, today, now);
  return raw == null ? null : done(raw);
}

/** Today's value in `unit`: the native value converted once at today's rate and its side. */
export function todayValueInUnit(
  accountId: number,
  v: AccountTodayValue,
  unit: CurrencyCode,
  now?: Date
): number | null {
  if (isHomeCurrency(unit)) return v.value_clp;
  const today = now ? chileWallClockAt(now).ymd : chileCalendarTodayYmd();
  if (accountProfileOptional(accountId)?.quantity.kind === "card") {
    return cardNativeValueInUnit(accountId, { value: v.native_value, currency: v.native_currency }, today, unit, now);
  }
  // The same rate day as its pesos (`accountTodayValue`): the session's until the market opens.
  return convertValue(v.native_value, v.native_currency, unit, liveDayConversionYmd(accountId, now), v.side, now);
}
