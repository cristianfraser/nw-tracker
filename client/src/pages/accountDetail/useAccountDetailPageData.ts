import type { CashOpeningBalanceDto, PositionOpeningHoldingDto } from "nw-tracker-contracts/dto/accounts";
import type { CardClosingDto } from "nw-tracker-contracts/dto/creditCard";
import type { AccountHistoryMarks } from "../../components/account/AccountHistoryNotice";
import { useMemo } from "react";
import { useParams } from "react-router-dom";
import {
  filterPointsThroughAsOfDate,
  resolveMonthlyPerfClipEndDate,
} from "../../components/charts/chartData";
import { useDashboardNavSnapshot, useHeldAccountDetailBundle, useSidebarNav } from "../../queries/hooks";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { rollupPerfPointsYearly, rollupTimeseriesBlockYearEnd } from "../../dashboardTimeseriesYearly";
import { chartStrokeFromRgbTriplet } from "../../chartColors";
import { findNavTreeNodeByAccountId } from "../../portfolioNavFromApi";
import i18n from "../../i18n";
import { buildPlaceholderAccountDetailBundle } from "../../placeholders/accountDetailPlaceholders";
import { useSurfacePrefs, type SurfacePrefsValue } from "../../surfaceDisplayPrefs";
import { clipMonthsThenRollup } from "../../timeRange";
import type {
  AccountCcInstallmentsResponse,
  AccountDetailBundleResponse,
  AccountMonthlyPerformanceResponse,
  CheckingCartolaMonthsResponse,
  CheckingGlanceDto,
  DeptoGlanceDto,
  PositionGlanceDto,
  PeriodReturnsPayload,
} from "../../types";
import type { DisplayUnit } from "../../queries/keys";
import { PERIOD_AREA_FILL, PERIOD_AREA_STROKE } from "../../chartTheme";

type DetailBundle = AccountDetailBundleResponse;

export type AccountDetailPageData = {
  id: string | undefined;
  /**
   * The bundle is not in yet, or is held from before a unit switch (shown in its own `unit`): the
   * page keeps its layout and dims (the category-keyed frames come from the placeholder, see
   * `placeholderCategorySlug`).
   */
  contentLoading: boolean;
  /**
   * Which page the account opens is known: from its bundle, its nav node or its row in the nav
   * snapshot. False only before any of them is in (the boot waits for the nav tree, so a slow
   * server): the page then draws its blank title, never a guessed page.
   */
  kindKnown: boolean;
  err: string | null;
  /** What `err` words, for the load-error box. */
  loadError: unknown;
  summary: NonNullable<DetailBundle["summary"]>;
  ts: NonNullable<DetailBundle["ts"]>;
  depositInflows: DetailBundle["depositInflows"];
  mortgageLedger: NonNullable<DetailBundle["mortgageLedger"]>;
  ccLedger: AccountCcInstallmentsResponse;
  checkingCartolaMonths: CheckingCartolaMonthsResponse | null;
  /**
   * The unit-position page's glance (server `position_glance`): undefined while the bundle is not in, null
   * when the account has none (a card, a cash ledger, a property or a loan).
   */
  positionGlance: PositionGlanceDto | null | undefined;
  /** A stock held before its first document (server `opening_holding`): absent on any other account. */
  openingHolding: PositionOpeningHoldingDto | undefined;
  /** A broker's cash that spent money no document brought in (server `opening_balance`): absent on any other account. */
  openingBalance: CashOpeningBalanceDto | undefined;
  /** The row's «history missing» / «price history incomplete» days; null when the server states neither. */
  historyMarks: AccountHistoryMarks | null;
  /** A card whose debt is not known (`DashboardAccountRow.owed_unknown`). */
  owedUnknown: AccountHistoryMarks["owed_unknown"] | null;
  /** A card marked as closed by hand, or that may be (`DashboardAccountRow.card_closing`). */
  cardClosing: CardClosingDto | null;
  /** The checking page's head (server `checking_glance`): undefined while the bundle is not in, null on any other account. */
  checkingGlance: CheckingGlanceDto | null | undefined;
  /** The property / mortgage page (server `depto_glance`): undefined while the bundle is not in, null on any other account or a loan with no ledger rows. */
  deptoGlance: DeptoGlanceDto | null | undefined;
  monthlyPerf: AccountMonthlyPerformanceResponse | null;
  /** undefined while the bundle loads; null is the server stating the account has no period returns. */
  periodReturns: PeriodReturnsPayload | null | undefined;
  /** The unit requests are made in (the display-unit picker's): query keys only, never a format. */
  displayUnit: DisplayUnit;
  /** The unit the bundle on screen is in (a held bundle's own): what its figures format with. */
  unit: DisplayUnit;
  /** Per-surface controls: valuation chart (Diario+3y) and the two P/L combos (Mensual+3y). */
  valuationPrefs: SurfacePrefsValue;
  perfPrefs: SurfacePrefsValue;
  valuationTailClipEndDate: string | null;
  monthlyPerfRows: AccountMonthlyPerformanceResponse["monthly"];
  monthlyPerfYearlyRows: AccountMonthlyPerformanceResponse["yearly"];
  ytdChartPoints: Record<string, string | number | null>[];
  valuationBlockForChart: NonNullable<DetailBundle["ts"]>["accounts"] | null;
  navSelf: ReturnType<typeof findNavTreeNodeByAccountId>;
  accountChartTheme: { bar: string; areaStroke: string; areaFill: string };
};

export function useAccountDetailPageData(): AccountDetailPageData {
  const { id } = useParams();
  const { displayUnit } = useDisplayPreferences();

  const accountIdNum = id != null && Number.isFinite(Number(id)) && Number(id) > 0 ? Number(id) : 0;
  const valuationPrefs = useSurfacePrefs(`account.${accountIdNum || "pending"}.valuation`, "day", "3y");
  const perfPrefs = useSurfacePrefs(`account.${accountIdNum || "pending"}.combos`, "month", "3y");
  const perfIsYearly = perfPrefs.period === "year";
  const perfRange = perfPrefs.range;

  // The bundle on screen: this unit's, or this account's held across a unit switch (in ITS unit).
  const shownDetail = useHeldAccountDetailBundle("account.bundle", id, displayUnit, "monthly");
  const { data: detail, error: detailError } = shownDetail;
  const { data: sidebarNav } = useSidebarNav();
  const { data: navSnapshot } = useDashboardNavSnapshot(displayUnit);

  const navSelfEarly = useMemo(() => {
    if (accountIdNum <= 0) return null;
    return findNavTreeNodeByAccountId(sidebarNav?.main ?? [], accountIdNum);
  }, [sidebarNav?.main, accountIdNum]);
  // What the client already knows about the account (its nav node, its card row in the live nav
  // snapshot): the placeholder takes its category and name from there, so category-keyed sections
  // frame the right page from first paint.
  const placeholderDashRow = useMemo(
    () => navSnapshot?.accounts.find((a) => a.account_id === accountIdNum) ?? null,
    [navSnapshot, accountIdNum]
  );

  const placeholder = useMemo(
    () =>
      buildPlaceholderAccountDetailBundle(accountIdNum > 0 ? accountIdNum : 1, displayUnit, {
        navNode: navSelfEarly,
        dashRow: placeholderDashRow,
      }),
    [accountIdNum, displayUnit, navSelfEarly, placeholderDashRow]
  );

  const err =
    detailError instanceof Error
      ? detailError.message
      : detailError
        ? i18n.t("common.loadFailed")
        : null;

  const bundleReady =
    detail?.summary != null &&
    detail.ts != null &&
    detail.depositInflows != null &&
    detail.mortgageLedger != null &&
    detail.ccLedger != null;

  const contentLoading = shownDetail.loading || !bundleReady;

  const summary = detail?.summary ?? placeholder.summary;
  const ts: NonNullable<DetailBundle["ts"]> = detail?.ts ?? placeholder.ts!;
  const depositInflows = detail?.depositInflows ?? placeholder.depositInflows;
  const mortgageLedger = detail?.mortgageLedger ?? placeholder.mortgageLedger;
  const ccLedger = (detail?.ccLedger ?? placeholder.ccLedger) as AccountCcInstallmentsResponse;
  const monthlyPerf = detail?.monthly_performance ?? placeholder.monthly_performance;
  const periodReturns = detail?.period_returns;
  const checkingCartolaMonths = detail?.checkingCartolaMonths ?? null;
  const positionGlance = bundleReady ? detail?.position_glance : undefined;
  const openingHolding = bundleReady ? detail?.opening_holding : undefined;
  const openingBalance = bundleReady ? detail?.opening_balance : undefined;
  const bundleRow = bundleReady ? detail?.dashboard_account_row : null;
  const historyMarks =
    bundleRow?.history_missing_before != null || bundleRow?.price_history_missing_from != null || bundleRow?.valued_from_statements_on != null
      ? {
          history_missing_before: bundleRow.history_missing_before,
          price_history_missing_from: bundleRow.price_history_missing_from,
          valued_from_statements_on: bundleRow.valued_from_statements_on,
        }
      : null;
  const checkingGlance = bundleReady ? detail?.checking_glance : undefined;
  const deptoGlance = bundleReady ? detail?.depto_glance : undefined;

  // Tail clip runs server-side; the block carries the clipped x-range when the account ended early.
  const valuationTailClipEndDate = ts?.accounts?.chart_end_ymd ?? null;

  const monthlyPerfRows = useMemo(() => {
    const rows = monthlyPerf?.monthly ?? [];
    const clipEnd = resolveMonthlyPerfClipEndDate(valuationTailClipEndDate, rows);
    return filterPointsThroughAsOfDate(rows, clipEnd);
  }, [monthlyPerf?.monthly, valuationTailClipEndDate]);
  // The server's yearly rows, cut at the same tail clip: a year after the clip month is gone,
  // the clip month's own year stays (the months after it are the trailing zeros).
  const monthlyPerfYearlyRows = useMemo(() => {
    const rows = monthlyPerf?.yearly ?? [];
    const clipEnd = resolveMonthlyPerfClipEndDate(valuationTailClipEndDate, monthlyPerf?.monthly ?? []);
    if (!clipEnd) return rows;
    const clipYear = clipEnd.slice(0, 4);
    return rows.filter((r) => r.as_of_date.slice(0, 4) <= clipYear);
  }, [monthlyPerf?.yearly, monthlyPerf?.monthly, valuationTailClipEndDate]);

  // Yearly combos: months cut at the combos' Rango first, then rolled up (a partial first year).
  const ytdChartPoints = useMemo(() => {
    if (!monthlyPerfRows.length) return [];
    const monthly = [...monthlyPerfRows].reverse().map((r) => ({
      as_of_date: r.as_of_date,
      nominal_pl: r.nominal_pl ?? 0,
      ytd_nominal_pl: r.ytd_nominal_pl ?? 0,
    }));
    if (!perfIsYearly) return monthly;
    return clipMonthsThenRollup(monthly, "year", perfRange, (months) =>
      rollupPerfPointsYearly(months, {
        sumKeys: ["nominal_pl"],
        ytdKey: "ytd_nominal_pl",
      })
    );
  }, [monthlyPerfRows, perfIsYearly, perfRange]);

  const valuationBlockForChart = useMemo(() => {
    if (!ts?.accounts) return null;
    if (valuationPrefs.period !== "year") return ts.accounts;
    return rollupTimeseriesBlockYearEnd(ts.accounts);
  }, [ts?.accounts, valuationPrefs.period]);


  const navSelf = navSelfEarly;

  const accountColorRgb = useMemo(() => {
    return ts.accounts.accounts?.find((a) => a.account_id === summary.account_id)?.color_rgb ?? null;
  }, [summary.account_id, ts.accounts.accounts]);

  const accountChartTheme = useMemo(
    () => ({
      bar: chartStrokeFromRgbTriplet(accountColorRgb),
      areaStroke: PERIOD_AREA_STROKE,
      areaFill: PERIOD_AREA_FILL,
    }),
    [accountColorRgb]
  );

  return {
    id,
    contentLoading: err != null ? false : contentLoading,
    kindKnown: detail?.summary != null || navSelfEarly != null || placeholderDashRow != null,
    err,
    loadError: detailError,
    summary,
    ts,
    depositInflows,
    mortgageLedger,
    ccLedger,
    checkingCartolaMonths,
    positionGlance,
    openingHolding,
    openingBalance,
    historyMarks,
    owedUnknown: bundleRow?.owed_unknown ?? null,
    cardClosing: bundleRow?.card_closing ?? null,
    checkingGlance,
    deptoGlance,
    monthlyPerf,
    periodReturns,
    displayUnit,
    unit: summary.unit,
    valuationPrefs,
    perfPrefs,
    valuationTailClipEndDate,
    monthlyPerfRows,
    monthlyPerfYearlyRows,
    ytdChartPoints,
    valuationBlockForChart,
    navSelf,
    accountChartTheme,
  };
}
