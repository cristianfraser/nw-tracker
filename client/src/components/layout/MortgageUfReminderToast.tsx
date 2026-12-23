import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Button } from "@crfrsr/ui";
import { useTranslation } from "../../i18n";
import { useMortgageUfReminder } from "../../queries/hooks";
import { formatUfDayPesos } from "../../formatNative";
import styles from "./MortgageUfReminderToast.module.css";
import { useUiSoundOncePerSession } from "../../uiSoundListeners";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { CloseButton } from "../ui/CloseButton";
import { MessageActions } from "../ui/MessageActions";
import { MessageContent } from "../ui/DialogIcon";
import { useModalBehaviour } from "../ui/modalBehaviour";
import { useTitleDrag } from "../ui/useTitleDrag";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";

const MORTGAGE_PATH = "/liabilities/mortgage";

/**
 * Global reminder for the CC-paid mortgage cuota in months where waiting past the cierre is
 * cheaper (UF flat/falling). Dismissed by its × or «Dismiss» only — no timeout — and reappears on every route
 * navigation (and naturally on full refresh), so it can't be paid early by mistake. It rises in
 * from its dock's bottom edge and leaves the same way: dismissing marks it `leaving`, and it
 * unmounts when that transition ends. A theme may have it moved by its title bar (`--toast-drag`,
 * from 880): it is docked again each time it appears.
 */
export function MortgageUfReminderToast() {
  const { t } = useTranslation();
  const { data } = useMortgageUfReminder();
  const location = useLocation();
  const navigate = useNavigate();
  const [dismissed, setDismissed] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const toastRef = useRef<HTMLDivElement>(null);
  const narrow = useIsNarrowViewport();
  const { toastDrag } = useModalBehaviour();
  const visible = data?.show === true && !dismissed;
  // `transform`: the rise and the leave animate `translate`.
  const drag = useTitleDrag(toastRef, toastDrag === "titlebar" && !narrow, visible, "transform");

  // Reappear on navigation (in-memory state resets on refresh on its own).
  useEffect(() => {
    setDismissed(false);
    setLeaving(false);
  }, [location.pathname]);

  const { uiSounds } = useDisplayPreferences();
  useUiSoundOncePerSession("notification", "mortgageUf", visible && uiSounds, toastRef);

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
        ref={toastRef}
        className={leaving ? `${styles.toast} ${styles.leaving}` : styles.toast}
        role="status"
        aria-live="polite"
        data-message-box=""
        onTransitionEnd={(e) => {
          if (leaving && e.target === e.currentTarget && e.propertyName === "opacity") setDismissed(true);
        }}
      >
        <div className={styles.header} data-title-drag={drag ? "" : undefined} {...drag}>
          <strong className={styles.title}>{t("reminders.mortgageUf.title")}</strong>
          <CloseButton onClick={() => setLeaving(true)} ariaLabel={t("reminders.mortgageUf.dismiss")} />
        </div>
        <div className={styles.content}>
          <MessageContent icon="warning">
            <p className={styles.message}>{message}</p>
            {data.mode === "wait" && data.horizon_limited ? (
              <p className={styles.horizon}>
                {t("reminders.mortgageUf.horizonNote", { horizon: data.best_pay_date })}
              </p>
            ) : null}
          </MessageContent>
        </div>
        <MessageActions className={styles.actions}>
          <Button variant="secondary" size="sm" data-track="uf-reminder:dismiss" onClick={() => setLeaving(true)}>
            {t("reminders.mortgageUf.dismiss")}
          </Button>
          {/* The cuota's history, and nothing that pays or writes: the payment is made at the bank. */}
          {location.pathname === MORTGAGE_PATH ? null : (
            <Button variant="primary" size="sm" data-track="uf-reminder:mortgage" onClick={() => navigate(MORTGAGE_PATH)}>
              {t("reminders.mortgageUf.viewMortgage")}
            </Button>
          )}
        </MessageActions>
      </div>
    </div>
  );
}
