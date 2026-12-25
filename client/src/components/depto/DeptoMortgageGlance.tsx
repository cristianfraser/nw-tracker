import { cn } from "../../cn";
import { useTranslation } from "../../i18n";
import { PageGridTile } from "../layout/PageGridTile";
import { loadableClass } from "../ui/Loadable";
import type { DeptoAgreedProjectionDto, DeptoBalanceBandDto, DeptoPayoffPathDto, DeptoProjectionDto } from "../../types";
import { BalanceChart, ChartBox, ProjectionChart } from "./DeptoCharts";
import { pct1, signedMoney, toneOf, years1 } from "./deptoFormat";
import styles from "./Depto.module.css";
import { formatMoney } from "../../format";

const BLANK = " ";

const w = (share: number) => `${share * 100}%`;

/**
 * The mortgage's balance band: the balance's steps (prepagos in the accent) beside a rail with what
 * is paid vs left and the financing cost by year. `balance` undefined while the bundle is pending.
 */
export function DeptoBalanceBand({
  balance,
  asOf,
  unit,
  loanCurrency,
  loading,
}: {
  balance: DeptoBalanceBandDto | undefined;
  asOf: string | undefined;
  unit: string;
  loanCurrency: string | undefined;
  loading: boolean;
}) {
  const { t } = useTranslation();
  return (
    <PageGridTile id="depto-balance" className={cn("page-grid", styles.scope, styles.bands)}>
      <div className={loadableClass(loading, styles.bandChart)}>
        <ChartBox ariaLabel={t("accountDetail.depto.balanceChart")}>
          {(cw, ch) => (balance && asOf && loanCurrency ? <BalanceChart balance={balance} asOf={asOf} loanCurrency={loanCurrency} w={cw} h={ch} /> : null)}
        </ChartBox>
      </div>
      <div className={loadableClass(loading, styles.bandRail)}>
        {balance && loanCurrency ? (
          <>
            <div className={styles.grp}>
              <div className={styles.paidBar}>
                <i style={{ width: w(balance.paid_share), background: "var(--progress-fill, var(--accent))" }} />
                <i style={{ flex: 1, marginLeft: 1, background: "var(--depto-owed)" }} />
              </div>
              <div className={cn("mono", styles.ownl)}>
                <span className={styles.acc}>
                  {formatMoney({ value: balance.paid_loan, currency: loanCurrency })} · {pct1(balance.paid_share)}
                </span>
                <span className={styles.muted}>{formatMoney({ value: balance.left_loan, currency: loanCurrency })}</span>
              </div>
              <div className={cn("mono", styles.q)}>
                <span className={styles.amb}>{formatMoney({ value: balance.prepaid_loan, currency: loanCurrency })}</span> ·{" "}
                <span>{formatMoney({ value: balance.cuotas_paid_loan, currency: loanCurrency })}</span>
              </div>
            </div>
            <div className={styles.grp}>
              <div className={cn("mono", styles.kv)}>
                <span />
                <span className={styles[toneOf(balance.financing_cost.total) ?? "muted"]}>
                  {signedMoney(balance.financing_cost.total, unit)}
                </span>
              </div>
              <div className={styles.yrsFrame}>
                <div className={cn("mono", styles.yrs)}>
                  {balance.financing_cost.years.map((y) => (
                    <div key={y.year}>
                      <em>{y.year}</em>
                      <span className={styles[toneOf(y.cost) ?? "muted"]}>{signedMoney(y.cost, unit)}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className={styles.grp}>
              <div className={styles.paidBar} />
              <div>{BLANK}</div>
              <div className={styles.q}>{BLANK}</div>
            </div>
            <div className={styles.grp}>
              <div>{BLANK}</div>
              <div className={styles.yrsFrame}>
                <div className={styles.yrs}>
                  <div>
                    <em>{BLANK}</em>
                    {BLANK}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </PageGridTile>
  );
}

/** When a path ends, in how many cuotas and years, and the interest it pays. */
function PayoffEnd({ payoff, loanCurrency, accent = false }: { payoff: DeptoPayoffPathDto; loanCurrency: string; accent?: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <div className={cn("mono", styles.payoffKey, accent && styles.acc)}>{payoff.end_date}</div>
      <div className={cn("mono", styles.q)}>
        {t("accountDetail.depto.cuotasYears", { cuotas: payoff.cuotas, years: years1(payoff.years) })} ·{" "}
        <span className={styles.neg}>{formatMoney({ value: payoff.interest_loan, currency: loanCurrency })}</span>
      </div>
    </>
  );
}

/** The payoff of a loan with a fixed payment: the balance so far, the agreed payment and its path to the term's last cuota. */
export function DeptoAgreedProjection({
  balance,
  projection,
  loanCurrency,
  payCurrency,
}: {
  balance: DeptoBalanceBandDto;
  projection: DeptoAgreedProjectionDto;
  loanCurrency: string;
  payCurrency: string;
}) {
  const { t } = useTranslation();
  const { payoff, payment_loan, payment_pay } = projection;
  return (
    <PageGridTile id="depto-projection" className={cn(styles.scope, styles.projection)}>
      <ChartBox ariaLabel={t("accountDetail.depto.projectionChart")}>
        {(cw, ch) => <ProjectionChart balance={balance} payoff={payoff} loanCurrency={loanCurrency} w={cw} h={ch} />}
      </ChartBox>
      <div className={styles.payoff}>
        <div>
          <div className={styles.q}>
            {t("accountDetail.depto.usualPace", { amount: formatMoney({ value: payment_loan, currency: loanCurrency }) })}
            {payment_pay != null ? ` · ${formatMoney({ value: payment_pay, currency: payCurrency })}` : null}
          </div>
          <PayoffEnd payoff={payoff} loanCurrency={loanCurrency} accent />
        </div>
      </div>
    </PageGridTile>
  );
}

/**
 * The payoff projection: the balance so far and the two paths to zero (the usual pace, the
 * minimum), their end dates, cuotas, years and interest, the saving between them, then the term
 * strip with the usual pace at its place.
 */
export function DeptoProjection({
  balance,
  projection,
  unit,
  loanCurrency,
  payCurrency,
}: {
  balance: DeptoBalanceBandDto;
  projection: DeptoProjectionDto;
  unit: string;
  loanCurrency: string;
  payCurrency: string;
}) {
  const { t } = useTranslation();
  const { usual, minimum, saving } = projection;
  const term = (s: DeptoProjectionDto["terms"][number]) =>
    s.term === "max" ? t("accountDetail.depto.termMax") : t("accountDetail.depto.termYears", { years: years1(s.years ?? 0) });
  return (
    <PageGridTile id="depto-projection" className={cn(styles.scope, styles.projection)}>
      <ChartBox ariaLabel={t("accountDetail.depto.projectionChart")}>
        {(cw, ch) => <ProjectionChart balance={balance} payoff={usual} minimum={minimum} loanCurrency={loanCurrency} w={cw} h={ch} />}
      </ChartBox>
      <div className={styles.payoff}>
        <div>
          <div className={styles.q}>
            {t("accountDetail.depto.usualPace", {
              amount: formatMoney({ value: projection.usual_payment_loan, currency: loanCurrency }),
            })}
          </div>
          <PayoffEnd payoff={usual} loanCurrency={loanCurrency} accent />
        </div>
        <div>
          <div className={styles.q}>{t("accountDetail.depto.minimum")}</div>
          <PayoffEnd payoff={minimum} loanCurrency={loanCurrency} />
        </div>
        <div>
          <div className={styles.q}>{t("accountDetail.depto.saving")}</div>
          <div className={cn("mono", styles.payoffKey, styles[toneOf(saving.interest_loan) ?? "muted"])}>{signedMoney(saving.interest_loan, loanCurrency)}</div>
          <div className={cn("mono", styles.q)}>
            {formatMoney({ value: saving.interest, currency: unit })} · {t("accountDetail.depto.yearsEarlier", { years: years1(saving.years_earlier) })}
          </div>
        </div>
      </div>
      <div className={cn("mono", styles.terms)}>
        {projection.terms.map((s) => (
          <div key={String(s.term)} className={s.highlighted ? styles.you : undefined}>
            <em>{term(s)}</em>
            <span>{s.payment_loan != null ? formatMoney({ value: s.payment_loan, currency: loanCurrency }) : "—"}</span>
            <i>{s.payment_pay != null ? formatMoney({ value: s.payment_pay, currency: payCurrency }) : "—"}</i>
          </div>
        ))}
      </div>
    </PageGridTile>
  );
}

