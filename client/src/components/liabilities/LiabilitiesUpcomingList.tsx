import { useState } from "react";
import { useTranslation } from "../../i18n";
import { formatMoney } from "../../format";
import { formatYearMonthLabel } from "../../formatDateLabel";
import type { LiabilitiesGlanceDto } from "../../types";
import { Tooltip } from "../ui/Tooltip";
import styles from "./CcUpcomingPaymentsList.module.css";
import { entityCss } from "../../chartTheme";
import { dataFill } from "../../dataColors";

/**
 * «Upcoming payments» on the Liabilities page — the credit-card group's list (same look and
 * layout, `CcUpcomingPaymentsList`) with the loans in it: a row per pay month (server
 * `upcoming_months`, `liabilitiesGlance.ts`) with its total, one bar on a scale shared by every row,
 * each debt in its colour — a loan's cuota as «Upcoming» shows it (its usual pace), then the
 * cards' payments; under the bar each debt's amount, «≈» when it is an estimate, a loan's minimum
 * and maximum only on hover. A month with many loans lists them as one line (the server's
 * `loans_folded`) that opens into each loan's cuota. The client only lays the server's parts out.
 */
export function LiabilitiesUpcomingList({ data, loading }: { data: LiabilitiesGlanceDto | undefined; loading: boolean }) {
  const { t } = useTranslation();
  const [openMonths, setOpenMonths] = useState<ReadonlySet<string>>(() => new Set());
  const months = data?.upcoming_months ?? [];
  if (data == null || months.length === 0) {
    return data == null || loading ? null : <p className="muted">{t("liabilities.page.upcomingEmpty")}</p>;
  }
  const unit = data.unit;
  const money = (v: number) => formatMoney({ value: v, currency: unit });
  const known = (v: number | null) => (v == null ? t("dashboard.ccUpcoming.amountMissing") : money(v));
  const scale = Math.max(1, ...months.map((m) => m.total ?? m.parts.reduce((sum, p) => sum + (p.amount ?? 0), 0)));
  const boundsHint = (p: (typeof months)[number]["parts"][number]) =>
    p.bounds == null ? null : t("liabilities.page.boundsHint", { min: money(p.bounds.min), max: money(p.bounds.max) });
  return (
    <div className={styles.frame}>
      <ol data-select-list="" className={styles.list}>
        {months.map((m) => (
          <li key={m.month} className={styles.row}>
            <span className={styles.month}>{formatYearMonthLabel(m.month)}</span>
            <span className={styles.bar} aria-hidden>
              {m.parts.map((p, i) => (
                <Tooltip
                  key={`${p.kind}-${p.account_id}-${i}`}
                  content={`${p.name}: ${known(p.amount)}${p.bounds != null ? ` (${boundsHint(p)})` : ""}`}
                  focusable={false}
                >
                  <i style={{ width: `${((p.amount ?? 0) / scale) * 100}%`, background: dataFill(entityCss(p.color_rgb)) }} />
                </Tooltip>
              ))}
            </span>
            <b className={`${styles.total} mono`}>{known(m.total)}</b>
            <span className={styles.parts}>
              {m.loans_folded ? (
                <span className={styles.part}>
                  <Tooltip content={t("liabilities.page.loansFoldedHint")}>
                  <button
                    type="button"
                    className={styles.foldToggle}
                    aria-expanded={openMonths.has(m.month)}
                    onClick={() =>
                      setOpenMonths((prev) => {
                        const next = new Set(prev);
                        if (next.has(m.month)) next.delete(m.month);
                        else next.add(m.month);
                        return next;
                      })
                    }
                  >
                    <i
                      className={styles.foldSwatch}
                      style={{ background: stripes(m.parts.filter((p) => p.kind === "mortgage").map((p) => p.color_rgb)) }}
                      aria-hidden
                    />
                    {t("liabilities.page.loansFolded", { count: m.loans_folded.count })}{" "}
                    <span className="mono">
                      {m.loans_folded.estimate ? "≈ " : ""}
                      {known(m.loans_folded.amount)}
                    </span>
                    <span className={styles.foldChevron} data-disclosure="" aria-hidden>
                      ›
                    </span>
                  </button>
                  </Tooltip>
                </span>
              ) : null}
              {m.parts.map((p, i) => (
                m.loans_folded && p.kind === "mortgage" && !openMonths.has(m.month) ? null : (
                // The index only breaks ties between equal kind and account; the parts are never reordered.
                // react-doctor-disable-next-line react-doctor/no-array-index-as-key
                <span key={`${p.kind}-${p.account_id}-${i}`} className={styles.part}>
                  <i className={styles.swatch} style={{ background: dataFill(entityCss(p.color_rgb)) }} aria-hidden />
                  {p.name}{" "}
                  <Tooltip content={[p.amount == null ? t("dashboard.ccUpcoming.amountMissingHint") : null, p.estimate ? t("liabilities.page.estimateHint") : null, boundsHint(p)].filter((x) => x != null).join(" · ") || null}>
                    <span className="mono">
                      {p.estimate ? "≈ " : ""}
                      {known(p.amount)}
                    </span>
                  </Tooltip>
                </span>
                )
              ))}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** A swatch striped in the folded loans' colours (at most four), so the line reads as theirs. */
function stripes(colors: readonly string[]): string {
  const shown = [...new Set(colors)].slice(0, 4);
  if (shown.length === 0) return "var(--muted)";
  const step = 100 / shown.length;
  return `linear-gradient(90deg, ${shown.map((c, i) => `${dataFill(entityCss(c))} ${i * step}% ${(i + 1) * step}%`).join(", ")})`;
}
