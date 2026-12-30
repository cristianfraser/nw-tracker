import { HOME_CURRENCY } from "./displayUnits.js";
import {
  getMergedDepositInflowEventsForAccount,
  getMergedDisplayDepositInflowEventsForAccount,
  getStateContributionInflowEventsForAccount,
} from "./accountDeposits.js";
import { flowEventInUnit, type FlowEvent } from "./rates.js";
import { monthlyPerfForAccountDisplay } from "./detalleDailyChainedPct.js";
import { deptoLedgerForAccount } from "./deptoLedgerFromMovements.js";
import { deptoPropertyIdOfAccount, loanAccountIdOfProperty } from "./accountRoles.js";
import { getCheckingCartolaMonths } from "./checkingCartolaMonthSummary.js";
import { creditCardInstallmentsResponse } from "./creditCardInstallments.js";
import { withPurchaseExpenseLinks } from "./ccPurchaseExpenseLinks.js";
import { buildCcGlanceForAccount } from "./ccGlance.js";
import { buildPositionGlanceForAccount } from "./positionGlance.js";
import { buildCheckingGlanceForAccount } from "./checkingStatement.js";
import { buildDeptoGlanceForAccount } from "./deptoGlance.js";
import {
  isDeptoMortgagePaymentCuota,
} from "./deptoDividendosLedger.js";
import { emptyMortgageLedgerDto, mortgageLedgerDto, type AccountMortgageLedgerResponse } from "./mortgageLedgerDto.js";
import { isApvRegimeA } from "./stateBonuses.js";
import { bookLedgerEditSchemaForAccount } from "./accountBookLedgerEdit.js";
import { mortgagePaymentCreateSchemaForAccount } from "./mortgagePaymentCreate.js";
import { accountRowForId } from "./accountRowForMovement.js";
import { equityBrokerHoldings } from "./equityBrokerHoldings.js";
import { accountUsesEquityMtm } from "./brokerageEquityMtm.js";
import { movementCreateSchemaForAccount } from "./movementUnitsPolicy.js";
import { getAccountPositionMeta } from "./accountPosition.js";
import { positionSnapshotInUnit } from "./accountPositionInUnit.js";
import { accountBucketKindSlug } from "./accountBucket.js";
import { accountProfile } from "./accountProfile.js";
import { accountSummaryProfileFields } from "./accountRowProfileFields.js";
import { optionContractForAccount } from "./optionContracts.js";
import { dashboardBucketSlugForAccountId, isInvestmentPerformanceAccount } from "./portfolioGroupTree.js";
import { accountPeriodReturns } from "./accountPeriodReturns.js";

import { returnExcludedValueShare } from "./valuationIncomplete.js";
import { equityReturnSnapshot } from "./equityReturns.js";
import { attachColorsToValuationPayload } from "./chartColorRgb.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { cacheKeyAccountDetailBundle } from "./cacheFamilies.js";
import { positionOpeningHoldingDto } from "./positionOpeningView.js";
import { cashOpeningBalanceDto } from "./cashOpeningView.js";
import { getAggregationCached } from "./cacheRegistry.js";
import {
  getAccountValuationTimeseries,
  type TsUnit,
} from "./valuationTimeseries.js";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { accountTodayValue, todayValueInUnit } from "./accountTodayValue.js";

const MOVEMENT_CARTOLA_SLUGS = new Set(["cuenta_corriente", "cuenta_vista"]);

/**
 * `GET /api/accounts/:id/detail-bundle`, cached for the page bundle's lifetime
 * (`cacheKeyAccountDetailBundle`); built afresh inside a transaction.
 */
export function cachedAccountDetailBundle(
  accountId: number,
  unit: TsUnit,
  granularity: "monthly" | "daily"
): ReturnType<typeof buildAccountDetailBundle> {
  return getAggregationCached(cacheKeyAccountDetailBundle(accountId, unit, granularity), () =>
    buildAccountDetailBundle(accountId, unit, granularity)
  );
}


export async function buildAccountDetailBundle(
  accountId: number,
  unit: TsUnit,
  granularity: "monthly" | "daily"
) {
  const cat = db
    .prepare(
      `SELECT g.slug AS bucket_slug, g.label AS bucket_label, a.name AS account_name, a.notes AS account_notes, a.import_key AS account_import_key,
        (
          SELECT COUNT(*) FROM accounts a2
          JOIN asset_groups g2 ON g2.id = a2.asset_group_id
          WHERE g2.slug = g.slug
            AND COALESCE(a2.exclude_from_group_totals, 0) = 0
        ) AS group_peer_count
       FROM accounts a
       JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE a.id = ?`
    )
    .get(accountId) as

    | {
        bucket_slug: string;
        bucket_label: string;
        group_peer_count: number;
        account_name: string;
        account_notes: string | null;
        account_import_key: string | null;
      }
    | undefined;

  if (!cat) return null;

  const category_slug = accountBucketKindSlug(cat.bucket_slug);
  const dashSlug = dashboardBucketSlugForAccountId(accountId);
  const group_slug = dashSlug ?? cat.bucket_slug;
  const group_label =
    dashSlug != null
      ? (db.prepare(`SELECT label FROM asset_groups WHERE slug = ?`).get(dashSlug) as { label: string } | undefined)
          ?.label ?? cat.bucket_label
      : cat.bucket_label;

  // Every money figure of the summary and the deposit timelines is in `unit`, each deposit at
  // its own day's rate (`flowEventInUnit`): Σ display events = the summary's «Depositado».
  const events = getMergedDepositInflowEventsForAccount(accountId);
  const displayEvents = getMergedDisplayDepositInflowEventsForAccount(accountId);
  const stateEvents = getStateContributionInflowEventsForAccount(accountId);
  const inUnit = (list: FlowEvent[]) => {
    let cumulative = 0;
    const rows = list.map((e) => {
      const amt = flowEventInUnit(e, unit);
      cumulative += amt;
      return { occurred_on: e.occurred_on, amt, cumulative };
    });
    return { rows, total: cumulative };
  };
  const allInUnit = inUnit(events);
  const displayInUnit = inUnit(displayEvents);
  const stateInUnit = inUnit(stateEvents);
  // Personal capital: the APV-A state bonus is not your money.
  const deposits = displayInUnit.total;
  // The account's one today value and its position asked at Chile today — the same pair the
  // dashboard row reads, so the header and the card cannot disagree.
  const today = chileCalendarTodayYmd();
  const positionMeta = getAccountPositionMeta(accountId, { asOfYmd: today });
  const latest = accountTodayValue(accountId, { positionMeta });
  const position = positionSnapshotInUnit(accountId, positionMeta, latest, deposits, unit);
  // The return of the shares whose cost is on file: the others' value is left out, as in every return (`valuationIncomplete.ts`).
  const returnValue = position?.value == null ? null : position.value * (1 - returnExcludedValueShare(accountId, today));
  const equityReturns = position ? equityReturnSnapshot(accountId, position.deposited, returnValue, unit) : null;
  // Usually one account per ticker whatever the broker: the split by the cash account that paid.
  const positionFull =
    position == null
      ? null
      : {
          ...position,
          ...(equityReturns ?? {}),
          ...(position.units_kind === "shares" && accountUsesEquityMtm(accountId)
            ? { brokers: equityBrokerHoldings(accountId, today, position.value) }
            : {}),
        };
  const latest_valuation = latest ? todayValueInUnit(accountId, latest, unit) : null;
  // What the account holds, in its own currency (a dollar account's dollars whatever the unit).
  const latest_valuation_native = latest ? { value: latest.native_value, currency: latest.native_currency } : null;
  const latest_valuation_date = latest?.as_of_date ?? null;

  const accountRow = accountRowForId(accountId);
  const summary = {
    account_id: accountId,
    category_slug,
    group_slug,
    group_label,
    group_peer_count: cat.group_peer_count,
    unit,
    deposits,
    latest_valuation,
    latest_valuation_native,
    latest_valuation_date,
    position: positionFull,
    movement_create: accountRow ? movementCreateSchemaForAccount(accountRow) : null,
    book_ledger_edit: bookLedgerEditSchemaForAccount(accountId),
    ...(isApvRegimeA(accountId) ? { apv_regime_a: true as const } : {}),
    mortgage_payment_create: mortgagePaymentCreateSchemaForAccount(accountId),
    // What the account holds and is, from its profile: the client picks these (F12).
    ...accountSummaryProfileFields(accountProfile(accountId)),
    option_contract: optionContractDto(accountId),
  };

  const tsRaw = getAccountValuationTimeseries(accountId, unit, { granularity });
  const ts = tsRaw ? attachColorsToValuationPayload(tsRaw) : null;

  const depositInflows = {
    account_id: accountId,
    unit,
    total: allInUnit.total,
    display_total: displayInUnit.total,
    events: allInUnit.rows,
    display_events: displayInUnit.rows,
    state_contribution_total: stateInUnit.total,
    state_contribution_events: stateInUnit.rows,
  };

  let mortgageLedger: AccountMortgageLedgerResponse = emptyMortgageLedgerDto(accountId);
  if (
    category_slug === "property" ||
    category_slug === "real_estate" ||
    category_slug === "mortgage"
  ) {
    // The account's own property ledger (a property's, or its loan's property's); the card
    // pairing is the loan's.
    const sheetRowsAll = deptoLedgerForAccount(accountId);
    const propertyId = deptoPropertyIdOfAccount(accountId);
    mortgageLedger = mortgageLedgerDto({
      accountId,
      ledger: sheetRowsAll,
      rows:
        category_slug === "mortgage"
          ? sheetRowsAll.filter((r) => isDeptoMortgagePaymentCuota(r.cuota))
          : sheetRowsAll,
      loanAccountId: propertyId != null ? loanAccountIdOfProperty(propertyId) : null,
    });
  }

  // Every account's bundle carries a card ledger; a card's is its own (in its billing frame,
  // `cardBillingCurrency`), any other account's this empty stub.
  let ccLedger: Awaited<ReturnType<typeof creditCardInstallmentsResponse>> = {
    account_id: accountId,
    billing_currency: HOME_CURRENCY, // convention-ok: a non-card account's empty card-ledger stub has no card and no billing frame
    has_installment_ledger: false,
    has_imported_statements: false,
    meta: null,
    purchases: [],
    active_purchases_max_installments: 0,
    purchases_completed: [],
    months: [],
    by_currency: [],
    totals: {
      total_remaining_principal: 0,
      next_calendar_month_total: null,
      next_calendar_month: null,
    },
  };
  if (category_slug === "credit_card") {
    const ledger = creditCardInstallmentsResponse(accountId);
    ccLedger = {
      ...ledger,
      purchases: withPurchaseExpenseLinks(accountId, ledger.purchases),
      purchases_completed: withPurchaseExpenseLinks(accountId, ledger.purchases_completed),
      glance: buildCcGlanceForAccount(accountId),
    };
  }

  const checkingCartolaMonths = MOVEMENT_CARTOLA_SLUGS.has(category_slug)
    ? getCheckingCartolaMonths(accountId)
    : null;

  const monthly_performance = monthlyPerfForAccountDisplay(accountId, unit);
  const period_returns =
    monthly_performance != null &&
    monthly_performance.monthly.length > 0 &&
    isInvestmentPerformanceAccount(accountId)
      ? accountPeriodReturns(
          {
            account_id: accountId,
            name: cat.account_name,
            bucket_slug: cat.bucket_slug,
            import_key: cat.account_import_key,
          },
          monthly_performance.monthly,
          unit
        )
      : null;

  // Only this account's row: the full listing reads every account's live price.
  const dashboard_account_row = (() => {
    const row = buildDashboardAccountRow(accountId, unit);
    if (!row) return null;
    const { notes, ...rest } = row;
    return { ...rest, notes: notes ?? null };
  })();

  // The position page's «at a glance» block, from the position and row above
  // (`positionGlance.ts`): built with the bundle, so a live tick that drops the bundle rebuilds it
  // with the position.
  const position_glance = buildPositionGlanceForAccount(accountId, {
    unit,
    position: positionFull,
    today: { value: latest_valuation, as_of: latest_valuation_date },
    row: dashboard_account_row,
  });

  const opening_holding = positionOpeningHoldingDto(accountId);
  const opening_balance = cashOpeningBalanceDto(accountId);

  // The checking page's head (`checkingStatement.ts`): today's balance, its moves, the balance strip.
  const checking_glance = buildCheckingGlanceForAccount(accountId, unit);

  // The property and mortgage pages (`deptoGlance.ts`): one ledger, every figure both pages draw.
  const depto_glance = buildDeptoGlanceForAccount(accountId, {
    unit,
    mortgageLedger,
    row: dashboard_account_row,
    perf: monthly_performance,
  });

  return {
    summary,
    ts,
    depositInflows,
    mortgageLedger,
    ccLedger,
    checkingCartolaMonths,
    checking_glance,
    depto_glance,
    monthly_performance,
    period_returns,
    dashboard_account_row,
    position_glance,
    ...(opening_holding != null ? { opening_holding } : {}),
    ...(opening_balance != null ? { opening_balance } : {}),
  };
}

/** The terms of an option contract account for the page (`option_contracts`); null elsewhere. */
function optionContractDto(accountId: number) {
  const t = optionContractForAccount(accountId);
  if (!t) return null;
  return {
    occ_symbol: t.occ_symbol,
    underlying_ticker: t.underlying_ticker,
    right: t.right,
    strike: t.strike,
    expiry: t.expiry,
    multiplier: t.multiplier,
  };
}
