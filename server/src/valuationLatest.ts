import { storedValuationInUnit, valuationsAreAppraisals } from "./valuationValue.js";
import { kindIsDebt } from "./accountProfile.js";
import { planCount } from "./cards/purchases.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { isHomeCurrency } from "./displayUnits.js";
import { deptoLedgerForAccount } from "./deptoLedgerFromMovements.js";
import { cardOwedUnknownOn, cardOwesNothingOn } from "./cards/cardDebtKnown.js";
import { creditCardBillingBalanceTotalClpAsOf } from "./ccCreditCardValuations.js";
import { ccHasNativeOwedAnchors } from "./ccOwedOnFile.js";
import { ccOwedClpAtYmd, ccOwedWalkClpAtYmd } from "./ccOwedWalk.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import {
  deptoMortgageCloseClpBySnapshotDates,
  firstDeptoPropertyOwnershipYmd,
} from "./deptoDividendosLedger.js";
import { accountBucketKindSlug } from "./accountBucket.js";
import { db } from "./db.js";
import { storedPairRatesOnOrBefore } from "./rates.js";

export type LatestValuationRow = { value_clp: number; as_of_date: string };

const stmtOnOrBefore = db.prepare(
  `SELECT value AS value_clp, currency, as_of_date FROM valuations
   WHERE account_id = ? AND as_of_date <= ?
   ORDER BY as_of_date DESC LIMIT 1`
);

const stmtCategorySlug = db.prepare(
  `SELECT g.slug AS bucket_slug FROM accounts a
   JOIN asset_groups g ON g.id = a.asset_group_id
   WHERE a.id = ?`
);

/**
 * A stored row as the account's value in pesos, converted once at the account's side. A
 * property's rows are its appraisals, not its value: none.
 */
function storedValueClp(
  accountId: number,
  row: { value_clp: number; currency: string; as_of_date: string } | undefined,
  ctx: string
): LatestValuationRow | undefined {
  if (!row) return undefined;
  const cat = stmtCategorySlug.get(accountId) as { bucket_slug: string } | undefined;
  const kind = cat ? accountBucketKindSlug(cat.bucket_slug) : "";
  if (valuationsAreAppraisals(kind)) return undefined;
  if (kind === "mortgage") {
    throw new Error(
      `${ctx}: mortgage account ${accountId} has a stored valuation on ${row.as_of_date}; a loan is valued by its depto ledger only (migration 261 removed its valuations)`
    );
  }
  const value_clp = storedValuationInUnit(
    { value: row.value_clp, currency: row.currency, as_of_date: row.as_of_date },
    "clp",
    kindIsDebt(kind) ? "debt" : "asset",
    ctx
  );
  return { value_clp, as_of_date: row.as_of_date };
}

/** Latest valuation on or before `asOfYmd`. Returns `undefined` when the account has no history yet. */
export function latestValuationRowOnOrBefore(
  accountId: number,
  asOfYmd: string
): LatestValuationRow | undefined {
  if (!Number.isFinite(accountId) || accountId <= 0) return undefined;
  return storedValueClp(
    accountId,
    stmtOnOrBefore.get(accountId, asOfYmd) as (LatestValuationRow & { currency: string }) | undefined,
    "valuationLatest onOrBefore"
  );
}

/**
 * Latest valuation on or before Chile today; `undefined` when the account has none yet (a row
 * dated after today is never read: callers show no stored value).
 */
export function latestValuationRowOnOrBeforeChileToday(accountId: number): LatestValuationRow | undefined {
  if (!Number.isFinite(accountId) || accountId <= 0) return undefined;
  const today = chileCalendarTodayYmd();
  return storedValueClp(
    accountId,
    stmtOnOrBefore.get(accountId, today) as (LatestValuationRow & { currency: string }) | undefined,
    "valuationLatest today"
  );
}

/**
 * Credit-card owed for display. Today (and beyond), a card with a plan ledger or per-currency owed
 * anchors is walked (`ccOwedWalkClpAtYmd`: each sub-balance at the day's rate), never a peso row
 * plus frame figures; otherwise (and before today) the stored valuations, which are the card's
 * value in pesos.
 */
export function latestCreditCardDisplayedBalance(
  accountId: number,
  asOfYmd: string = chileCalendarTodayYmd()
): LatestValuationRow | undefined {
  if (!Number.isFinite(accountId) || accountId <= 0) return undefined;
  if (cardOwedUnknownOn(accountId, asOfYmd)) return undefined;
  if (cardOwesNothingOn(accountId, asOfYmd)) return { value_clp: 0, as_of_date: asOfYmd };
  const today = chileCalendarTodayYmd();
  // A plan-less card with per-currency anchors (a dollar card with no cuotas) walks like any
  // other: its stored row is a peso value, and only a walk keeps each currency on its own.
  const hasPlans = planCount(accountId) > 0;
  if (asOfYmd >= today && (hasPlans || ccHasNativeOwedAnchors(accountId))) {
    // Today (and beyond) is walked from the last anchor, the same frame every past day uses —
    // `as_of_date` is the walked-through date so callers don't re-apply the window on top.
    // The live billing formula is a DIFFERENT framing of the same debt (facturado + cupo −
    // cuota a pagar next mes); valuing today with it while history was walked dumped the gap
    // between the two into today's delta (·6666 read +1x.xxx — one TGR cuota — on a day with
    // no purchase). Billing surfaces still show the live number; this is the balance series.
    const walked = ccOwedWalkClpAtYmd(accountId, asOfYmd);
    if (walked) return { value_clp: walked.value_clp, as_of_date: asOfYmd };
    // No walk (a peso card whose only anchor is today's: a first close today; a non-peso card walks
    // from its opening): a peso card with plans reads the live billing total, a plan-less one its
    // stored row (the anchor's peso value), what each read before the walk.
    if (hasPlans && isHomeCurrency(cardBillingCurrency(accountId))) {
      const live = creditCardBillingBalanceTotalClpAsOf(accountId, asOfYmd);
      if (live && Number.isFinite(live.value_clp)) {
        return {
          value_clp: live.value_clp,
          as_of_date: live.as_of_date,
        };
      }
    }
  }
  return latestValuationRowOnOrBefore(accountId, asOfYmd);
}

/**
 * Credit-card owed on a date: the per-currency walk (`ccOwedWalk.ts`) valued at that date's rate,
 * `as_of_date` = the date itself — the walk is complete, so a caller adds nothing on top. Today:
 * walked from the anchor strictly before it. Before the card's first anchor: the stored row, as
 * {@link latestCreditCardDisplayedBalance} gives it.
 */
export function latestCreditCardValuationRowAsOf(
  accountId: number,
  asOfYmd: string
): LatestValuationRow | undefined {
  if (asOfYmd >= chileCalendarTodayYmd()) return latestCreditCardDisplayedBalance(accountId, asOfYmd);
  const walked = ccOwedClpAtYmd(accountId, asOfYmd);
  if (walked) return { value_clp: walked.value_clp, as_of_date: asOfYmd };
  return latestCreditCardDisplayedBalance(accountId, asOfYmd);
}

/**
 * Mortgage balance for display: **crédito restante** from the movement ledger (UF × UF día),
 * same as account detail and {@link liabilitiesBreakdownClpAsOf}. The ledger is a loan's only
 * value source: `undefined` before its property's first ledger row.
 */
export function latestMortgageDisplayedBalance(
  accountId: number,
  asOfYmd: string = chileCalendarTodayYmd()
): LatestValuationRow | undefined {
  if (!Number.isFinite(accountId) || accountId <= 0) return undefined;
  const cat = stmtCategorySlug.get(accountId) as { bucket_slug: string } | undefined;
  if (!cat || accountBucketKindSlug(cat.bucket_slug) !== "mortgage") {
    throw new Error(`latestMortgageDisplayedBalance: account ${accountId} is not a mortgage`);
  }
  const ledger = deptoLedgerForAccount(accountId);
  if (ledger.length > 0) {
    const firstOwn = firstDeptoPropertyOwnershipYmd(ledger);
    if (firstOwn != null && asOfYmd >= firstOwn) {
      const ufMap = storedPairRatesOnOrBefore("uf", "clp", [asOfYmd]);
      const close = deptoMortgageCloseClpBySnapshotDates([asOfYmd], ledger, ufMap).get(asOfYmd);
      if (close != null && Number.isFinite(close)) {
        return { value_clp: close, as_of_date: asOfYmd };
      }
    }
  }
  return undefined;
}


/** Pasivos snapshot for dashboard / breakdown (credit card uses live ledger when current). */
export function latestLiabilityValuationRowForSnapshot(
  accountId: number,
  categorySlug: string,
  asOfYmd: string
): LatestValuationRow | undefined {
  if (categorySlug === "credit_card") {
    return latestCreditCardDisplayedBalance(accountId, asOfYmd);
  }
  if (categorySlug === "mortgage") {
    return latestMortgageDisplayedBalance(accountId, asOfYmd);
  }
  return latestValuationRowOnOrBefore(accountId, asOfYmd);
}

/** Latest displayed balance respecting account category (credit card → live ledger, mortgage → sheet). */
export function latestDisplayedBalanceForAccount(accountId: number): LatestValuationRow | undefined {
  if (!Number.isFinite(accountId) || accountId <= 0) return undefined;
  const cat = stmtCategorySlug.get(accountId) as { bucket_slug: string } | undefined;
  const kind = cat ? accountBucketKindSlug(cat.bucket_slug) : "";
  if (kind === "credit_card") {
    return latestCreditCardDisplayedBalance(accountId, chileCalendarTodayYmd());
  }
  if (kind === "mortgage") {
    return latestMortgageDisplayedBalance(accountId, chileCalendarTodayYmd());
  }
  return latestValuationRowOnOrBeforeChileToday(accountId);
}
