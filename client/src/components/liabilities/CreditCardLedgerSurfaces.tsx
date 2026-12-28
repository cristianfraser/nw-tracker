import { useMemo, type ReactNode } from "react";
import { useTranslation } from "../../i18n";
import { buildCcDailyHistorialRows } from "../../ccDailyHistorial";
import { windowCcHistorialRows } from "../../chartRangeWindow";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { useHeldDailySeries } from "../../queries/hooks";
import { dailyPayloadPending } from "../../queries/pageShapeReady";
import { monthYearSurfacePeriod, useSurfacePrefs } from "../../surfaceDisplayPrefs";
import { timeRangeToDays } from "../../timeRange";
import type { AccountCcInstallmentsResponse, DailySeriesResponse } from "../../types";
import { CcInstallmentHistoryChart } from "../charts/lazyCharts";
import { SurfaceControls } from "../ui/SurfaceControls";
import { loadableClass } from "../ui/Loadable";
import { PageGridTile } from "../layout/PageGridTile";
import { CreditCardDetallePorMesTable } from "../../pages/accountDetail/CreditCardDetallePorMesTable";

/**
 * The two CC ledger surfaces — historial chart and detalle-por-mes table — rendered once for
 * both hosts: a card's own page (`variant: "account"`, `cc.<id>.*` prefs, account-scope daily
 * series) and the Pasivos / credit-card group section (`variant: "group"`, `liab.cc.<slug>.*`
 * prefs, group-scope daily series summed over the merged ledger's masters). Each surface owns
 * its Período control: the historial is D/M/Y + Rango, the table M/Y only (billing detail has
 * no day-grain form). One implementation so the two hosts cannot drift.
 */

type Variant = "account" | "group";

/** Heading level per host (the document outline); the page grid's row gap does the spacing. */
type Heading = "h2" | "h3";

const HEADINGS: Record<Variant, { historial: Heading; detalle: Heading }> = {
  account: { historial: "h2", detalle: "h3" },
  group: { historial: "h3", detalle: "h3" },
};

const MONTH_YEAR = ["month", "year"] as const;

function SurfaceHeading({ heading, children }: { heading: Heading; children: ReactNode }) {
  const Tag = heading;
  return <Tag>{children}</Tag>;
}

/** Per-surface prefs scope: `cc.<accountId>` on a card page, `liab.cc.<slug>` on a group page. */
export type CcSurfaceScope =
  | { variant: "account"; accountId: number }
  | { variant: "group"; portfolioGroup: string };

function surfaceIdPrefix(scope: CcSurfaceScope): string {
  return scope.variant === "account" ? `cc.${scope.accountId}` : `liab.cc.${scope.portfolioGroup}`;
}

/** The currency the daily payload's CC block is in; a block that states none is a server bug. */
function ccBlockCurrency(daily: DailySeriesResponse): string {
  if (daily.cc_currency == null) throw new Error("CC historial: the daily payload's CC block names no currency");
  return daily.cc_currency;
}

/**
 * «Historial» — saldo total + deuda en cuotas lines over the stacked facturación bars (cuotas,
 * rest of CLP, US$). D/M/Y + Rango. Day mode swaps in the daily-series CC block (owed walk, plan
 * debt, plan tail and each card's bar on its close day — in the card's billing currency on a card's
 * page whatever unit it is asked in, in the display unit on a group's; the block names it,
 * `cc_currency`). Renders
 * nothing without an installment ledger — unless the host is still `loading` its
 * ledger bundle (a placeholder says nothing about absence): then the frame (title row + pending
 * chart box) renders dimmed.
 */
export function CreditCardHistorialSurface({
  ccLedger,
  scope,
  loading,
  className,
}: {
  ccLedger: AccountCcInstallmentsResponse;
  scope: CcSurfaceScope;
  /** The host's ledger bundle is still a placeholder: dim the surface, never gate it away. */
  loading?: boolean;
  /** Placement in the host's grid (the credit-card group page pairs it with another chart). */
  className?: string;
}) {
  const { t } = useTranslation();
  const heading = HEADINGS[scope.variant].historial;
  const prefs = useSurfacePrefs(`${surfaceIdPrefix(scope)}.historial`, "month", "3y");
  const timeRange = prefs.range;
  const isDaily = prefs.period === "day";
  const rows = ccLedger.historial_chart;
  const hasHistorial = ccLedger.has_installment_ledger && (rows?.length ?? 0) > 0;

  // A card's block is in the card's billing currency whatever unit the series is asked in, so a
  // card's page asks in that currency (one series per card, nothing refetched on a unit switch); a
  // group's block is in the display unit it is asked in. The block says which (`cc_currency`).
  // Held across a range or unit change.
  const { displayUnit } = useDisplayPreferences();
  const daily = useHeldDailySeries("cc.historialDaily",
    scope.variant === "account"
      ? { accountId: scope.accountId }
      : { portfolioGroup: scope.portfolioGroup },
    scope.variant === "account" ? ccLedger.billing_currency : displayUnit,
    timeRangeToDays(timeRange),
    isDaily && hasHistorial
  );
  const dailyPending = dailyPayloadPending(isDaily, daily);
  const dailyRows = useMemo(
    () =>
      isDaily && !dailyPending && daily.data
        ? buildCcDailyHistorialRows(daily.data, timeRange)
        : null,
    [isDaily, dailyPending, daily.data, timeRange]
  );
  // Monthly/yearly: the same range window as the daily grid (left-clip + pad the empty 20 %
  // lead so the left edge matches across D/M/Y; the right edge keeps the projected plan
  // tail). The yearly rollup runs inside the chart over these windowed rows.
  const windowedRows = useMemo(
    () => (isDaily ? (rows ?? []) : windowCcHistorialRows(rows ?? [], timeRange)),
    [rows, isDaily, timeRange]
  );

  if (!hasHistorial && !loading) return null;

  return (
    <PageGridTile id="cc-historial" className={loadableClass(loading, className)} aria-busy={loading || undefined}>
      <div className="chart-panel-title-row">
        <SurfaceHeading heading={heading}>{t("accountDetail.creditCard.historialTitle")}</SurfaceHeading>
        <SurfaceControls
          period={prefs.period}
          onPeriodChange={prefs.setPeriod}
          range={prefs.range}
          onRangeChange={prefs.setRange}
        />
      </div>
      {isDaily && dailyRows == null && daily.error != null ? (
        <p className="error">
          {daily.error instanceof Error ? daily.error.message : t("common.loadFailed")}
        </p>
      ) : isDaily && dailyRows == null && daily.data && !daily.loading ? (
        // Loaded, and the server states there is no daily series: a real absence.
        <p className="muted">{t("accountDetail.creditCard.historialEmpty")}</p>
      ) : (
        <CcInstallmentHistoryChart
          rows={isDaily && !dailyRows?.length ? [] : windowedRows}
          openBillingMonth={ccLedger.open_billing_month}
          dailyRows={dailyRows}
          period={prefs.period}
          // Day mode draws the daily payload's CC block, in the currency it states (held across a switch).
          billingCurrency={isDaily && dailyRows != null && daily.data != null ? ccBlockCurrency(daily.data) : ccLedger.billing_currency}
          statementGaps={isDaily ? daily.data?.cc_statement_gaps : ccLedger.statement_gaps}
          loading={loading || (isDaily && (dailyRows == null || daily.loading))}
        />
      )}
    </PageGridTile>
  );
}

/** «Detalle por mes / por año» — billing detail table (full history, paginated). M/Y period only. */
export function CreditCardDetalleSurface({
  ccLedger,
  scope,
  loading,
}: {
  ccLedger: AccountCcInstallmentsResponse;
  scope: CcSurfaceScope;
  /** The host's ledger bundle is still a placeholder: dim the surface, never gate it away. */
  loading?: boolean;
}) {
  const { t } = useTranslation();
  const heading = HEADINGS[scope.variant].detalle;
  const prefs = useSurfacePrefs(`${surfaceIdPrefix(scope)}.detalle`, "month", "total");
  const period = monthYearSurfacePeriod(prefs.period);
  const isYearly = period === "year";
  const rows = ccLedger.billing_detail_by_month ?? [];

  if (rows.length === 0 && !loading) return null;

  return (
    <PageGridTile id="cc-detalle" className={loadableClass(loading)} aria-busy={loading || undefined}>
      <div className="chart-panel-title-row">
        <SurfaceHeading heading={heading}>
          {t(isYearly ? "accountDetail.yearlyDetailTitle" : "accountDetail.monthlyDetailTitle")}
        </SurfaceHeading>
        <SurfaceControls period={period} onPeriodChange={prefs.setPeriod} periodOptions={MONTH_YEAR} />
      </div>
      <CreditCardDetallePorMesTable rows={rows} statementGaps={ccLedger.statement_gaps} period={period} billingCurrency={ccLedger.billing_currency} />
    </PageGridTile>
  );
}
