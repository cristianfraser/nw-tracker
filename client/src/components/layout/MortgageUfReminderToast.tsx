import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { useMortgageUfReminder } from "../../queries/hooks";
import { formatUfDayPesos } from "../../formatNative";
import styles from "./MortgageUfReminderToast.module.css";
import { Button } from "@crfrsr/ui";

/**
 * Global reminder for the CC-paid mortgage cuota in months where waiting past the cierre is
 * cheaper (UF flat/falling). Manually dismissed — no timeout — and reappears on every route
 * navigation (and naturally on full refresh), so it can't be paid early by mistake. It rises in
 * from its dock's bottom edge and leaves the same way: dismissing marks it `leaving`, and it
 * unmounts when that transition ends.
 */
export function MortgageUfReminderToast() {
  const { t } = useTranslation();
  const { data } = useMortgageUfReminder();
  const location = useLocation();
  const [dismissed, setDismissed] = useState(false);
  const [leaving, setLeaving] = useState(false);

  // Reappear on navigation (in-memory state resets on refresh on its own).
  useEffect(() => {
    setDismissed(false);
    setLeaving(false);
  }, [location.pathname]);

  if (!data?.show || dismissed) return null;

  const trend = t(
    data.uf_best != null && data.uf_now != null && data.uf_best === data.uf_now
      ? "reminders.mortgageUf.trendFlat"
      : "reminders.mortgageUf.trendLower"
  );

  // Format numbers at render time (never cache — decimal separator changes re-render the tree).
  const message =
    data.mode === "wait"
      ? t("reminders.mortgageUf.waitMessage", {
          trend,
          cierre: data.cierre_iso,
          nextMonth: data.next_billing_month,
          bestDate: data.best_pay_date,
          ufBest: formatUfDayPesos(data.uf_best),
          ufNow: formatUfDayPesos(data.uf_now),
        })
      : t("reminders.mortgageUf.payTodayMessage", {
          nextMonth: data.next_billing_month,
        });

  return (
    <div className={styles.dock}>
      <div
        className={leaving ? `${styles.toast} ${styles.leaving}` : styles.toast}
        role="status"
        aria-live="polite"
        onTransitionEnd={(e) => {
          if (leaving && e.target === e.currentTarget && e.propertyName === "opacity") setDismissed(true);
        }}
      >
        <div className={styles.header}>
          <strong className={styles.title}>{t("reminders.mortgageUf.title")}</strong>
          <Button variant="ghost" size="icon"
            onClick={() => setLeaving(true)}
            aria-label={t("reminders.mortgageUf.dismiss")}
          >
            ×
          </Button>
        </div>
        <p className={styles.message}>{message}</p>
        {data.mode === "wait" && data.horizon_limited ? (
          <p className={styles.horizon}>
            {t("reminders.mortgageUf.horizonNote", { horizon: data.best_pay_date })}
          </p>
        ) : null}
        <Button variant="secondary" onClick={() => setDismissed(true)}>
          {t("reminders.mortgageUf.dismiss")}
        </Button>
      </div>
    </div>
  );
}
