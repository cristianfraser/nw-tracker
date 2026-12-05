import { useTranslation } from "../../i18n";
import { formatMoney } from "../../format";
import { formatYearMonthLabel } from "../../formatDateLabel";
import type { LiabilitiesGlanceDto } from "../../types";
import styles from "./CcUpcomingPaymentsList.module.css";

/**
 * «Upcoming payments» on the Liabilities page — the credit-card group's list (same look and
 * layout, `CcUpcomingPaymentsList`) with the loans in it: a row per pay month (server
 * `upcoming_months`, `liabilitiesGlance.ts`) with its total, one bar on a scale shared by every row,
 * each debt in its colour — a loan's cuota as «Próximos pagos» shows it (its usual pace), then the
 * cards' payments; under the bar each debt's amount, «≈» when it is an estimate, a loan's minimum
 * and maximum only on hover. The client only lays the server's parts out.
 */
export function LiabilitiesUpcomingList({ data, loading }: { data: LiabilitiesGlanceDto | undefined; loading: boolean }) {
  const { t } = useTranslation();
  const months = data?.upcoming_months ?? [];
  if (data == null || months.length === 0) {
    return data == null || loading ? null : <p className="muted">{t("liabilities.page.upcomingEmpty")}</p>;
  }
  const unit = data.unit;
  const money = (v: number) => formatMoney({ value: v, currency: unit });
  const scale = Math.max(1, ...months.map((m) => m.total));
  const boundsHint = (p: (typeof months)[number]["parts"][number]) =>
    p.bounds == null ? null : t("liabilities.page.boundsHint", { min: money(p.bounds.min), max: money(p.bounds.max) });
  return (
    <div className={styles.frame}>
      <ol className={styles.list}>
        {months.map((m) => (
          <li key={m.month} className={styles.row}>
            <span className={styles.month}>{formatYearMonthLabel(m.month)}</span>
            <span className={styles.bar} aria-hidden>
              {m.parts.map((p, i) => (
                <i
                  key={`${p.kind}-${p.account_id}-${i}`}
                  title={`${p.name}: ${money(p.amount)}${p.bounds != null ? ` (${boundsHint(p)})` : ""}`}
                  style={{ width: `${(p.amount / scale) * 100}%`, background: `rgb(${p.color_rgb})` }}
                />
              ))}
            </span>
            <b className={`${styles.total} mono`}>{money(m.total)}</b>
            <span className={styles.parts}>
              {m.parts.map((p, i) => (
                // The index only breaks ties between equal kind and account; the parts are never reordered.
                // react-doctor-disable-next-line react-doctor/no-array-index-as-key
                <span key={`${p.kind}-${p.account_id}-${i}`} className={styles.part}>
                  <i className={styles.swatch} style={{ background: `rgb(${p.color_rgb})` }} aria-hidden />
                  {p.name}{" "}
                  <span
                    className="mono"
                    title={[p.estimate ? t("liabilities.page.estimateHint") : null, boundsHint(p)].filter((x) => x != null).join(" · ") || undefined}
                  >
                    {p.estimate ? "≈ " : ""}
                    {money(p.amount)}
                  </span>
                </span>
              ))}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
