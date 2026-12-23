import type { CSSProperties } from "react";
import { useTranslation } from "../../i18n";
import { formatMoney } from "../../format";
import { formatYearMonthLabel } from "../../formatDateLabel";
import type { CcGroupLanesResponse, CcGroupUpcomingMonthDto } from "../../types";
import { Tooltip } from "../ui/Tooltip";
import styles from "./CcUpcomingPaymentsList.module.css";
import { entityCss } from "../../chartTheme";
import { dataFill } from "../../dataColors";

type Kind = CcGroupUpcomingMonthDto["parts"][number]["kind"];

const KIND_LABEL: Record<Kind, string> = {
  billed: "groupPage.creditCardLanes.kindBilled",
  open: "groupPage.creditCardLanes.kindOpen",
  cuotas: "groupPage.creditCardLanes.kindCuotas",
};

/**
 * «Upcoming payments» on the credit-card group page, a list: one row per pay month
 * (server `upcoming_months`, `ccGroupLanes.ts`) with its total, a bar stacked by card in the lanes'
 * order (each card's colour; a segment's hover names its kind) on one scale for every row, and each
 * card's amount under it, «≈» when it holds an open bill. A card's amount is in its own billing
 * currency; the month's total and the bar's scale are in the payload's `unit`. The client only lays
 * the server's parts out.
 */
export function CcUpcomingPaymentsList({ data, loading }: { data: CcGroupLanesResponse; loading?: boolean }) {
  const { t } = useTranslation();
  const unit = data.unit;
  const months = data.upcoming_months;
  const money = (value: number, currency: string) => formatMoney({ value, currency });
  const cardOf = (id: number) => data.cards.find((c) => c.account_id === id);
  // In the unit: the totals and each part's width share one scale.
  const scale = Math.max(Number.MIN_VALUE, ...months.map((m) => m.total));

  if (months.length === 0) {
    return loading ? null : <p className="muted">{t("groupPage.creditCardLanes.upcomingEmpty")}</p>;
  }
  return (
    <div className={styles.frame}>
      <ol data-select-list="" className={styles.list}>
        {months.map((m) => {
          return (
            <li key={m.month} className={styles.row}>
              <span className={styles.month}>{formatYearMonthLabel(m.month)}</span>
              <span className={styles.bar} aria-hidden>
                {m.parts.map((p) => {
                  const card = cardOf(p.account_id);
                  return (
                    <Tooltip
                      key={`${p.account_id}-${p.kind}`}
                      content={`${card?.name ?? p.account_id} · ${t(KIND_LABEL[p.kind])}: ${money(p.amount, p.currency)}`}
                      focusable={false}
                    >
                      <i
                        style={
                          {
                            width: `${(p.amount_in_unit / scale) * 100}%`,
                            background: card ? dataFill(entityCss(card.color_rgb)) : "var(--muted)",
                          } as CSSProperties
                        }
                      />
                    </Tooltip>
                  );
                })}
              </span>
              <b className={`${styles.total} mono`}>{money(m.total, unit)}</b>
              <span className={styles.parts}>
                {m.by_card.map((v) => {
                  const id = v.account_id;
                  const card = cardOf(id);
                  return (
                    <span key={id} className={styles.part}>
                      <i className={styles.swatch} style={{ background: card ? dataFill(entityCss(card.color_rgb)) : "var(--muted)" }} aria-hidden />
                      {card?.name ?? id}{" "}
                      <Tooltip content={v.estimate ? t("groupPage.creditCardLanes.estimateHint") : null}>
                        <span className="mono">
                          {v.estimate ? "≈ " : ""}
                          {money(v.amount, v.currency)}
                        </span>
                      </Tooltip>
                    </span>
                  );
                })}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
