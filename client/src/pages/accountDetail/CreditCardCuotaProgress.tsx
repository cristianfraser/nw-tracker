import { formatMoney } from "../../format";
import { useRef, type PointerEvent } from "react";
import type { CcCuotaProgress, CcCuotaProgressCuota } from "../../types";
import { formatYearMonthLabel } from "../../formatDateLabel";
import { cn } from "../../cn";
import { AnchoredPopover } from "../../components/ui/AnchoredPopover";
import { useHoverCard } from "../../components/ui/useHoverCard";
import { useTranslation } from "../../i18n";
import styles from "./CreditCardCuotaProgress.module.css";

const STATUS_KEY: Record<CcCuotaProgressCuota["status"], string> = {
  paid: "account.creditCard.cuotaProgress.statusPaid",
  billed: "account.creditCard.cuotaProgress.statusBilled",
  pending: "account.creditCard.cuotaProgress.statusPending",
};

/**
 * An installment plan's progress: one segment per cuota, filled when paid, amber when billed. The
 * segment width is the list's (`--cuota-segment-w`, set where the bars are drawn together), so plans
 * compare by length. A mouse hover shows the schedule in the app's hover card under the bar; touch
 * and keyboard read it from the row's «Cuotas» tool. The server states the cuotas; this only draws.
 */
export function CreditCardCuotaProgress({ progress, currency }: { progress: CcCuotaProgress; /** The plan's currency (its statement's). */ currency: string }) {
  const { t } = useTranslation();
  const barRef = useRef<HTMLDivElement>(null);
  const { open, setOpen, schedule, cancel } = useHoverCard();
  const total = progress.cuotas.length;
  const label = t("account.creditCard.cuotaProgress.ariaLabel", { paid: progress.paid_count, total });

  const onPointer = (e: PointerEvent<HTMLDivElement>, over: boolean) => {
    if (e.pointerType === "mouse") schedule(over);
  };

  return (
    <>
      <div
        ref={barRef}
        className={styles.barWrap}
        role="img"
        aria-label={label}
        onPointerEnter={(e) => onPointer(e, true)}
        onPointerLeave={(e) => onPointer(e, false)}
      >
        <div className={styles.bar}>
          {progress.cuotas.map((c) => (
            <span key={c.index} className={cn(styles.segment, styles[c.status])} />
          ))}
        </div>
      </div>
      <AnchoredPopover
        triggerRef={barRef}
        isOpen={open}
        onOpenChange={setOpen}
        ariaLabel={label}
        interactive={false}
        placement="bottom end"
        className={styles.card}
        onMouseEnter={cancel}
        onMouseLeave={() => schedule(false)}
      >
        <CuotaScheduleTable progress={progress} currency={currency} />
      </AnchoredPopover>
    </>
  );
}

/** The plan cuota by cuota (number, facturación, amount, status and the close that billed it) and its total. */
export function CuotaScheduleTable({ progress, currency }: { progress: CcCuotaProgress; /** The plan's currency (its statement's). */ currency: string }) {
  const { t } = useTranslation();
  const total = progress.cuotas.length;
  return (
    <table className={cn("mono", styles.tooltipTable)}>
      <thead>
        <tr>
          <th>{t("account.creditCard.cuotaProgress.colCuota")}</th>
          <th>{t("account.creditCard.cuotaProgress.colBillingMonth")}</th>
          <th className={styles.num}>{t("account.creditCard.cuotaProgress.colAmount")}</th>
          <th>{t("account.creditCard.cuotaProgress.colStatus")}</th>
        </tr>
      </thead>
      <tbody>
        {progress.cuotas.map((c) => (
          <tr key={c.index} className={c.status === "pending" ? styles.rowPending : undefined}>
            <td>
              {c.index}/{total}
            </td>
            <td>{formatYearMonthLabel(c.billing_month)}</td>
            <td className={styles.num}>{formatMoney({ value: c.amount, currency })}</td>
            <td>
              {t(STATUS_KEY[c.status])}
              {c.statement_date ? <span className={styles.statementDate}>{c.statement_date}</span> : null}
            </td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr>
          <td colSpan={2}>{t("account.creditCard.cuotaProgress.total")}</td>
          <td className={styles.num}>{formatMoney({ value: progress.total, currency })}</td>
          <td />
        </tr>
      </tfoot>
    </table>
  );
}
