import { useMemo } from "react";
import { Loadable } from "../../components/ui/Loadable";
import { PageGridTile } from "../../components/layout/PageGridTile";
import type {
  AccountCcInstallmentsResponse,
  CcInstallmentMonthBreakdown,
  CcInstallmentPurchaseComputed,
} from "../../types";
import { formatOrDash } from "../../format";
import { cardBillingFormatter, formatCardBilling } from "../../formatNative";
import { cn } from "../../cn";
import { Trans, useTranslation } from "../../i18n";
import { formatYearMonthLabel } from "../../formatDateLabel";
import { CreditCardFacturacionesTable } from "./CreditCardFacturacionesTable";
import { CreditCardActivePurchases } from "./CreditCardActivePurchases";
import { purchaseVendorSource } from "./CreditCardPurchaseVendor";
import { ExpenseVendorLabel } from "../../components/credit-card/ExpenseVendorLabel";
import { TableMobileCardSection } from "../../components/ui/TableMobileCard";
import { ColumnTable, type TableColumn } from "../../components/ui/ColumnTable";
import styles from "../AccountDetailPage.module.css";

function CreditCardInstallmentsSection({
  ledger,
  accountId,
  loading = false,
}: {
  ledger: AccountCcInstallmentsResponse;
  accountId: number;
  /** The ledger is a placeholder or held prior data: the section keeps its frame, dimmed, with no «empty» copy. */
  loading?: boolean;
}) {
  const { t } = useTranslation();
  const m = ledger.meta;
  const hasData =
    ledger.has_installment_ledger ||
    ledger.has_imported_statements ||
    ledger.purchases.length > 0 ||
    ledger.purchases_completed.length > 0;
  // A placeholder ledger (loading, nothing in it) states no installment ledger yet: frame the
  // ledger layout, not the legacy columns.
  const hasLedger = ledger.has_installment_ledger || (loading && !hasData);
  const facturaciones = ledger.facturaciones ?? [];

  // The «Cuotas por facturación» breakdown names past months' cuotas too, so it looks plans up
  // among the completed ones as well (no table lists those any more).
  const purchaseById = useMemo(() => {
    const map = new Map<string, CcInstallmentPurchaseComputed>();
    for (const p of [...ledger.purchases, ...ledger.purchases_completed]) {
      map.set(p.purchase_id, p);
    }
    return map;
  }, [ledger.purchases, ledger.purchases_completed]);

  const renderMonthCuotasBreakdown = (
    breakdown: readonly CcInstallmentMonthBreakdown[],
    listClassName: string | undefined
  ) => (
    <ul className={listClassName}>
      {breakdown.map((b, i) => (
        // The index only breaks ties between equal purchase and installment; the breakdown is never reordered.
        // react-doctor-disable-next-line react-doctor/no-array-index-as-key
        <li key={`${b.purchase_id}-${b.installment_index}-${i}`} className="mono muted">
          <Trans
            i18nKey="account.creditCard.monthCuotasBreakdownLine"
            values={{
              amount: formatCardBilling(b.amount, ledger.billing_currency),
              current: b.installment_index + 1,
              total:
                b.installment_count ??
                purchaseById.get(b.purchase_id)?.installment_count ??
                "?",
            }}
            components={{ name: <CuotaVendor breakdown={b} purchase={purchaseById.get(b.purchase_id)} /> }}
          />
        </li>
      ))}
    </ul>
  );

  // «Cuotas por facturación» per stream, each in its currency (the server's `by_currency`): a card
  // with cuotas in more than one currency shows each stream's figure of the month beside the total.
  const streamTotals = useMemo(
    () =>
      ledger.by_currency.map((st) => ({
        currency: st.currency,
        byMonth: new Map(st.months.map((m) => [m.month, m.total] as const)),
      })),
    [ledger.by_currency]
  );
  const streamTotalsCell = (month: string): string =>
    streamTotals
      .filter((st) => st.byMonth.has(month))
      .map((st) => formatCardBilling(st.byMonth.get(month)!, st.currency))
      .join(" · ") || "—";

  type MonthRow = (typeof ledger.months)[number];
  const monthColumns: TableColumn<MonthRow>[] = [
    {
      key: "month",
      header: t("account.creditCard.colFacturacionPayBy"),
      className: "mono",
      cell: (row) => (
        <>
          {formatYearMonthLabel(row.month)} <span className="muted">({row.pay_by_date})</span>
        </>
      ),
      title: (row) => `${formatYearMonthLabel(row.month)} (${row.pay_by_date})`,
    },
    {
      key: "total",
      header: t("account.creditCard.colMonthCuotaTotal"),
      className: "mono",
      cell: (row) => formatCardBilling(row.total, ledger.billing_currency),
    },
    ...(streamTotals.length > 1
      ? [
          {
            key: "byCurrency",
            header: t("account.creditCard.colMonthCuotaByCurrency"),
            className: "mono",
            cell: (row: MonthRow) => streamTotalsCell(row.month),
          } satisfies TableColumn<MonthRow>,
        ]
      : []),
    {
      key: "debtAfter",
      header: t("account.creditCard.colDebtAfterPayment"),
      className: "mono muted",
      cardClassName: "muted",
      cell: (row) => formatCardBilling(row.debt_after, ledger.billing_currency),
    },
    // On the card the breakdown is a section of its own under a bare label (`cardTail`), and
    // only when the month has cuotas.
    {
      key: "breakdown",
      header: t("account.creditCard.colMonthBreakdown"),
      cell: (row) => renderMonthCuotasBreakdown(row.breakdown, styles.nestedList),
      desktopOnly: true,
    },
  ];


  // A page grid of its own (styles/page-grid.css): the summary and each table are tiles, so the
  // row gap is the only space between them; one dim marker for the whole section.
  return (
    <Loadable loading={loading} className="page-grid">
      <PageGridTile id="cc-installments">
        <h2>{t("account.creditCard.installmentsTitle")}</h2>
        {ledger.has_installment_ledger ? (
          <p className={cn("muted", styles.proseMuted)}>
            {m?.installment_purchase_count != null && m?.installment_payment_count != null ? (
              <Trans
                i18nKey="account.creditCard.installmentsCounts"
                values={{
                  purchases: m.installment_purchase_count,
                  payments: m.installment_payment_count,
                }}
                components={{ 1: <span className="mono" />, 2: <span className="mono" /> }}
              />
            ) : null}
          </p>
        ) : null}
        {!hasData && !loading ? (
          <p className="muted">{t("account.creditCard.installmentsEmpty")}</p>
        ) : (
          <div className="cards" data-summary="">
            <div className="card">
              <div className="label">{t("account.creditCard.totalRemainingLabel")}</div>
              <div className="value mono">{formatOrDash(ledger.totals.total_remaining_principal, cardBillingFormatter(ledger.billing_currency))}</div>
            </div>
            <div className="card">
              <div className="label">{t("account.creditCard.nextMonthWithCharges")}</div>
              <div className={cn("value", "mono", styles.cardValueSecondary)}>
                {ledger.totals.next_calendar_month
                  ? `${formatYearMonthLabel(ledger.totals.next_calendar_month)} · ${formatCardBilling(ledger.totals.next_calendar_month_total ?? 0, ledger.billing_currency)}`
                  : "—"}
              </div>
            </div>
          </div>
        )}
      </PageGridTile>
      {!hasData && !loading ? null : (
        <>
          {(ledger.has_installment_ledger && facturaciones.length > 0) || loading ? (
            <PageGridTile id="cc-facturaciones">
              <h3>{t("accountDetail.creditCard.facturacionesTitle")}</h3>
              <CreditCardFacturacionesTable
                rows={facturaciones}
                accountId={accountId}
                facturacionProxy={ledger.facturacion_proxy}
                proxyTickers={ledger.proxy_tickers}
                pendingCuotaPurchases={ledger.pending_cuota_purchases}
                billingCurrency={ledger.billing_currency}
              />
            </PageGridTile>
          ) : null}

          <PageGridTile id="cc-active-purchases">
            <h3>{t("account.creditCard.activePurchasesTitle")}</h3>
            <CreditCardActivePurchases
              purchases={ledger.purchases}
              maxInstallments={ledger.active_purchases_max_installments}
              accountId={accountId}
              hasLedger={hasLedger}
              emptyLabel={loading ? null : t("account.creditCard.activePurchasesEmpty")}
            />
          </PageGridTile>

          <PageGridTile id="cc-month-cuotas">
            <h3>{t("account.creditCard.monthCuotasTitle")}</h3>
            <ColumnTable
              rows={ledger.months}
              columns={monthColumns}
              rowKey={(row) => row.month}
              cardsBelow="37rem"
              tableClassName={styles.tableCompact}
              emptyLabel={t("account.creditCard.monthCuotasEmpty")}
              loading={loading}
              cardTail={(row) =>
                row.breakdown.length > 0 ? (
                  <TableMobileCardSection>
                    <div className="table-mobile-card__label">{t("account.creditCard.colMonthBreakdown")}</div>
                    {renderMonthCuotasBreakdown(row.breakdown, styles.nestedList)}
                  </TableMobileCardSection>
                ) : null
              }
            />
          </PageGridTile>
        </>
      )}
    </Loadable>
  );
}

export function CreditCardDetailSections(props: Parameters<typeof CreditCardInstallmentsSection>[0]) {
  return <CreditCardInstallmentsSection {...props} />;
}


/**
 * A cuota of the cuotas-por-facturación detail, named as its purchase row names it (name · note ·
 * link ⓘ); a cuota whose purchase the page does not list keeps the bank's text.
 */
function CuotaVendor({
  breakdown,
  purchase,
}: {
  breakdown: CcInstallmentMonthBreakdown;
  purchase: CcInstallmentPurchaseComputed | undefined;
}) {
  if (!purchase) return <span>{breakdown.label}</span>;
  return <ExpenseVendorLabel source={purchaseVendorSource(purchase)} note={purchase.purchase_notes} inline />;
}
