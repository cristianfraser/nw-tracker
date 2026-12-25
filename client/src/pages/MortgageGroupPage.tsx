import { useMemo } from "react";
import { Link, Navigate, useLocation } from "react-router-dom";
import { cn } from "../cn";
import { useTranslation } from "../i18n";
import { useDisplayPreferences } from "../context/DisplayPreferencesContext";
import { useHeldMortgageGroupGlance, useSidebarNav } from "../queries/hooks";
import { findBestNavNodeForPathname } from "../portfolioNavFromApi";
import { resolveNavTreeLabel } from "../sidebarNavFromApi";
import { DASHBOARD_PATH } from "../dashboardPath";
import { formatMoney } from "../format";
import { PageTitleRow } from "../components/layout/PageTitleRow";
import { PageGridTile } from "../components/layout/PageGridTile";
import { loadableClass } from "../components/ui/Loadable";
import { ChartBox } from "../components/depto/DeptoCharts";
import { pct1, signedMoney, toneOf } from "../components/depto/deptoFormat";
import { MortgageGroupChart } from "../components/liabilities/MortgageGroupChart";
import { MortgageLoanList } from "../components/liabilities/MortgageLoanList";
import { mortgageLoansFromNav } from "../placeholders/mortgageLoansPlaceholder";
import { DebtGlanceHeader } from "../components/liabilities/DebtGlanceHeader";
import { mortgageFieldNames } from "../components/account/mortgageFieldNames";
import { DeptoPaymentsList } from "../components/depto/DeptoPaymentsList";
import depto from "../components/depto/Depto.module.css";
import styles from "../components/liabilities/MortgageGroup.module.css";
import type { MortgageGroupGlanceDto } from "../types";
import { LoadError } from "../components/ui/LoadError";

const BLANK = "\u00a0";

/**
 * Pasivos › mortgage (`/liabilities/mortgage`): the loan page's look over every loan of the group
 * (server `mortgage-glance`, `mortgageGroupGlance.ts`). The header and balance band are the
 * mortgage page's, summed in the display unit; the loan list keeps each loan's own currency beside
 * it and links to its page, where the payoff projection lives; then every loan's payments as one
 * list, the loan page's list merged by the server. The page only picks and formats;
 * while the payload is pending the frames render blank and dimmed. With no loan at all (the server's
 * `no_loan`) it says so and links to the form that creates one.
 */
export function MortgageGroupPage() {
  const { pathname } = useLocation();
  const { displayUnit } = useDisplayPreferences();
  const { data: sidebarNav, isPending: navPending, isFetching: navFetching } = useSidebarNav(); // convention-ok: nav refetch gates «not found» only, no dim
  const navSettled = !navPending && !navFetching;
  const node = useMemo(() => findBestNavNodeForPathname(sidebarNav?.main, pathname), [sidebarNav, pathname]);
  // Held across a unit switch (`heldUnitPayload.ts`): formatted in the shown payload's own unit.
  const query = useHeldMortgageGroupGlance("mortgageGroup.glance", node?.slug, displayUnit);
  const glance = query.data;
  const loading = query.loading;
  const error = query.error;

  if (!node && navSettled) return <Navigate to={DASHBOARD_PATH} replace />;
  const title = node ? resolveNavTreeLabel(node) : "";
  if (error) {
    return (
      <main>
        <PageTitleRow title={title} />
        <LoadError error={error} />
      </main>
    );
  }

  if (glance?.no_loan) {
    return (
      <main>
        <PageTitleRow title={title} loading={loading} />
        <NoLoan noLoan={glance.no_loan} />
      </main>
    );
  }

  return (
    <main>
      <MortgageGroupHeader title={title} glance={glance} loading={loading} />
      <div className={cn("page-grid", depto.scope)}>
        {/* No tile when no loan has a cuota ahead (an empty tile adds a row gap); a frame while loading. */}
        {glance == null || glance.next != null ? (
          <PageGridTile id="mortgage-next">
            <NextPayments glance={glance} loading={loading} />
          </PageGridTile>
        ) : null}
        <PageGridTile id="mortgage-loans">
          <div className={loadableClass(loading, styles.frame)}>
            <MortgageLoanList glance={glance} framedLoans={mortgageLoansFromNav(node)} />
          </div>
        </PageGridTile>
        <BalanceBand glance={glance} loading={loading} />
        {node ? <PaymentsTile slug={node.slug} glance={glance} loading={loading} /> : null}
      </div>
    </main>
  );
}

/** No mortgage in the app: what is missing, whether documents wait for it, and where it is created. */
function NoLoan({ noLoan }: { noLoan: NonNullable<MortgageGroupGlanceDto["no_loan"]> }) {
  const { t } = useTranslation();
  return (
    <PageGridTile id="mortgage-no-loan" className={styles.noLoan}>
      <p>{t("liabilities.mortgageGroup.noLoan")}</p>
      {noLoan.documents_waiting ? <p>{t("liabilities.mortgageGroup.noLoanDocumentsWaiting")}</p> : null}
      {noLoan.missing.length > 0 ? <p>{t("liabilities.mortgageGroup.noLoanMissing", { fields: mortgageFieldNames(t, noLoan.missing) })}</p> : null}
      <p>
        <Link to="/panel/accounts">{t("liabilities.mortgageGroup.createLoan")}</Link>
      </p>
    </PageGridTile>
  );
}

function MortgageGroupHeader({
  title,
  glance,
  loading,
}: {
  title: string;
  glance: MortgageGroupGlanceDto | undefined;
  loading: boolean;
}) {
  const { t } = useTranslation();
  return (
    <DebtGlanceHeader
      title={title}
      figures={glance ? { unit: glance.unit, value: glance.balance, strip: glance.strip } : undefined}
      sub={glance && glance.loans.length > 1 ? t("liabilities.mortgageGroup.loanCount", { count: glance.loans.length }) : null}
      loading={loading}
    />
  );
}

function NextPayments({ glance, loading }: { glance: MortgageGroupGlanceDto | undefined; loading: boolean }) {
  const { t } = useTranslation();
  const next = glance?.next;
  const unit = glance?.unit;
  return (
    <div className={loadableClass(loading, cn("mono", styles.next))}>
      <em>{next && next.count > 1 ? t("liabilities.mortgageGroup.nextPayments") : t("liabilities.mortgageGroup.nextPayment")}</em>
      {next && unit ? (
        <>
          <span>{next.first_date === next.last_date ? next.first_date : `${next.first_date} … ${next.last_date}`}</span>
          <span>
            {next.min != null ? formatMoney({ value: next.min, currency: unit }) : "—"}
            {next.max != null ? ` … ${formatMoney({ value: next.max, currency: unit })}` : ""}
          </span>
        </>
      ) : (
        <span>{BLANK}</span>
      )}
    </div>
  );
}

/** The loan page's balance band over the group: the stacked balances beside the rail (paid vs left, financing cost by year). */
function BalanceBand({ glance, loading }: { glance: MortgageGroupGlanceDto | undefined; loading: boolean }) {
  const { t } = useTranslation();
  const rail = glance?.rail;
  const unit = glance?.unit;
  const money = (value: number) => formatMoney({ value, currency: unit! });
  return (
    <PageGridTile id="mortgage-balance" className={cn("page-grid", depto.bands)}>
      <div className={loadableClass(loading, depto.bandChart)}>
        <ChartBox ariaLabel={t("accountDetail.depto.balanceChart")}>
          {(cw, ch) => (glance ? <MortgageGroupChart glance={glance} w={cw} h={ch} /> : null)}
        </ChartBox>
      </div>
      <div className={loadableClass(loading, depto.bandRail)}>
        {rail && unit ? (
          <>
            <div className={depto.grp}>
              <div className={depto.paidBar}>
                <i style={{ width: `${rail.paid_share * 100}%`, background: "var(--progress-fill, var(--accent))" }} />
                <i style={{ flex: 1, marginLeft: 1, background: "var(--depto-owed)" }} />
              </div>
              <div className={cn("mono", depto.ownl)}>
                <span className={depto.acc}>
                  {money(rail.paid)} · {pct1(rail.paid_share)}
                </span>
                <span className={depto.muted}>{money(rail.left)}</span>
              </div>
              <div className={cn("mono", depto.q)}>
                <span className={depto.amb}>{money(rail.prepaid)}</span> {t("accountDetail.depto.prepaid")} ·{" "}
                {t("liabilities.mortgageGroup.inCuotas", { amount: money(rail.cuotas_paid) })}
              </div>
            </div>
            <div className={depto.grp}>
              <div className={cn("mono", depto.kv)}>
                <span>{t("liabilities.mortgageGroup.financingCost")}</span>
                <span className={depto[toneOf(rail.financing_cost.total) ?? "muted"]}>{signedMoney(rail.financing_cost.total, unit)}</span>
              </div>
              <div className={depto.yrsFrame}>
                <div className={cn("mono", depto.yrs)}>
                  {rail.financing_cost.years.map((y) => (
                    <div key={y.year}>
                      <em>{y.year}</em>
                      <span className={depto[toneOf(y.cost) ?? "muted"]}>{signedMoney(y.cost, unit)}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className={depto.grp}>
            <div className={depto.paidBar} />
            <div>{BLANK}</div>
            <div className={depto.q}>{BLANK}</div>
          </div>
        )}
      </div>
    </PageGridTile>
  );
}

/**
 * Every loan's payments as one list (the server's merge of the loan pages' lists): each loan's next
 * cuota, one Σ row, the payments newest first, a loan's swatch on its rows when there are several.
 * Payments are recorded from the loan's page.
 */
function PaymentsTile({ slug, glance, loading }: { slug: string; glance: MortgageGroupGlanceDto | undefined; loading: boolean }) {
  const { t } = useTranslation();
  const payments = glance?.payments;
  const mixed = glance?.payments_mixed_currencies === true;
  if (glance && payments == null && !mixed) return null;
  return (
    <PageGridTile id="mortgage-payments">
      <h2>{t("accountDetail.depto.paymentsTitle")}</h2>
      <div className={loadableClass(loading)} aria-busy={loading || undefined}>
        {mixed ? <p className="muted">{t("liabilities.mortgageGroup.paymentsMixedCurrencies")}</p> : null}
        {glance && payments ? (
          <DeptoPaymentsList
            scope={{ portfolioGroup: slug }}
            payments={payments}
            loanCurrency={payments.loan_currency}
            payCurrency={payments.payment_currency}
            onRegisterPayment={null}
          />
        ) : null}
      </div>
    </PageGridTile>
  );
}
