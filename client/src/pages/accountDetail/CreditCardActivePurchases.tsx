import { useCallback, useId, useState, type CSSProperties } from "react";
import type { CcInstallmentPurchaseComputed } from "../../types";
import { DEMO_EDITS_LIMITED } from "../../demoEdits";
import { formatMoney } from "../../format";
import { formatYearMonthLabel } from "../../formatDateLabel";
import { shownNameText, Trans, useTranslation } from "../../i18n";
import { cn } from "../../cn";
import { useDeleteCcPurchaseMutation } from "../../queries/hooks";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog";
import { CalendarIcon } from "../../components/icons/CalendarIcon";
import { TrashIcon } from "../../components/icons/RowToolIcons";
import { ExpensePurchaseNoteInput } from "../../components/credit-card/ExpensePurchaseNoteInput";
import { RowCopyLine } from "../../components/ui/RowCopyLine";
import { expenseRowPanelClasses, rowToggleClick, ToolButton } from "../../components/credit-card/CreditCardExpenseLinesTable";
import {
  ExpenseRowMoreButton,
  ExpenseVendorLabel,
  ExpenseVendorPanelLink,
  Joined,
  useExpenseVendorLinkLabel,
} from "../../components/credit-card/ExpenseVendorLabel";
import { CreditCardCuotaProgress, CuotaScheduleTable } from "./CreditCardCuotaProgress";
import { purchaseVendorSource } from "./CreditCardPurchaseVendor";
import styles from "./CreditCardActivePurchases.module.css";

const panel = expenseRowPanelClasses;

/**
 * «Compras activas»: one row per active plan, one rendering at every width (a container query on
 * the list's frame). A row is the text — date, vendor (`merchant · note · link ⓘ`, one line), the
 * plan's total — and the figures — the cuotas info («cuota × paid/total · owed»), the cuota bar,
 * the money strip —, with ⋯ centred in a column of its own. Wide, text and figures are two
 * columns, the figures packed tight and centred; narrow, they are three lines of two aligned
 * columns (date | info, vendor | bar, total | strip), the info reaching over the vendor's free space. Every cuota bar shares one segment width, set by the list's
 * longest plan (`active_purchases_max_installments`); the money strip's length is the plan's share
 * of the largest plan (`money_bar`). The server states both; this only draws.
 */
export function CreditCardActivePurchases({
  purchases,
  maxInstallments,
  accountId,
  hasLedger,
  emptyLabel,
}: {
  purchases: readonly CcInstallmentPurchaseComputed[];
  maxInstallments: number;
  accountId: number;
  /** Only a hand-entered plan of a card with a plan ledger can be deleted. */
  hasLedger: boolean;
  /** Shown for a loaded, empty list; null while loading. */
  emptyLabel: string | null;
}) {
  if (purchases.length === 0) {
    return emptyLabel ? <p className="muted">{emptyLabel}</p> : null;
  }
  return (
    <ul data-select-list="" className={styles.list} style={{ "--cuota-max-n": Math.max(maxInstallments, 1) } as CSSProperties}>
      {purchases.map((p) => (
        <ActivePurchaseRow key={p.purchase_id} purchase={p} accountId={accountId} hasLedger={hasLedger} />
      ))}
    </ul>
  );
}

function ActivePurchaseRow({
  purchase: p,
  accountId,
  hasLedger,
}: {
  purchase: CcInstallmentPurchaseComputed;
  accountId: number;
  hasLedger: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const source = purchaseVendorSource(p);
  const progress = p.cuota_progress ?? null;
  const bar = p.money_bar ?? null;
  return (
    <li className={styles.row}>
      <div className={styles.top} data-row-click="" onClick={rowToggleClick(() => setExpanded((v) => !v), expanded)}>
        <div className={styles.text}>
          <div className={cn("mono", styles.date)}>{p.purchase_date ?? "—"}</div>
          <ExpenseVendorLabel source={source} note={p.purchase_notes} className={styles.vendor} oneLine />
          {progress ? <div className={cn("mono", styles.total)}>{formatMoney({ value: progress.total, currency: p.currency })}</div> : null}
        </div>
        <div className={styles.figures}>
          <div className={cn("mono", styles.caption)}>
            {progress ? (
              <Trans
                i18nKey="account.creditCard.cuotaProgress.rowCaption"
                values={{
                  cuota: formatMoney({ value: p.cuota, currency: p.currency }),
                  paidCount: progress.paid_count,
                  total: progress.cuotas.length,
                  owed: formatMoney({ value: progress.billed + progress.pending, currency: p.currency }),
                }}
                components={{ 1: <b className={styles.owed} /> }}
              />
            ) : (
              formatMoney({ value: p.cuota, currency: p.currency })
            )}
          </div>
          {progress ? (
            <div className={styles.cuotaSlot}>
              <CreditCardCuotaProgress progress={progress} currency={p.currency} />
            </div>
          ) : null}
          {bar ? (
            <div className={styles.track}>
              <div
                className={styles.money}
                style={{ width: `${bar.share_of_largest * 100}%` }}
                role="img"
                aria-label={t("account.creditCard.cuotaProgress.moneyAria", {
                  paid: formatMoney({ value: progress?.paid ?? 0, currency: p.currency }),
                  billed: formatMoney({ value: progress?.billed ?? 0, currency: p.currency }),
                  total: formatMoney({ value: progress?.total ?? 0, currency: p.currency }),
                })}
              >
                <span className={styles.moneyPaid} style={{ width: `${bar.paid_share * 100}%` }} />
                {bar.billed_share > 0 ? (
                  <span
                    className={styles.moneyBilled}
                    style={{ left: `${bar.paid_share * 100}%`, width: `${bar.billed_share * 100}%` }}
                  />
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
        <div className={styles.more}>
          <ExpenseRowMoreButton
            expanded={expanded}
            controls={panelId}
            ariaLabel={t("expenses.creditCard.lineRow.moreAria", { merchant: shownNameText(source.name) })}
            onClick={() => setExpanded((v) => !v)}
            quiet
          />
        </div>
      </div>
      {expanded ? <PurchasePanel id={panelId} purchase={p} accountId={accountId} hasLedger={hasLedger} /> : null}
    </li>
  );
}

/**
 * The ⋯ panel, the expense row's: the labelled note, one toolbar whose tools open in place under it
 * («Cuotas»: the schedule; «Eliminar», apart at the end, on a hand-entered plan), the link label,
 * and one quiet facts line (where the plan came from, its first cuota, its id).
 */
function PurchasePanel({
  id,
  purchase: p,
  accountId,
  hasLedger,
}: {
  id: string;
  purchase: CcInstallmentPurchaseComputed;
  accountId: number;
  hasLedger: boolean;
}) {
  const { t } = useTranslation();
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const linkLabel = useExpenseVendorLinkLabel(purchaseVendorSource(p));
  const progress = p.cuota_progress ?? null;
  const canDelete = !DEMO_EDITS_LIMITED && hasLedger && p.can_delete === true && p.purchase_db_id != null;
  const facts = [
    p.origin === "manual" ? t("account.creditCard.originManual") : t("account.creditCard.originImportDocument"),
    t("account.creditCard.planFirstCuota", { month: formatYearMonthLabel(p.first_due_month) }),
    p.purchase_id,
  ];
  return (
    <div id={id} className={styles.panel} data-row-detail="">
      <RowCopyLine
        parts={[
          p.purchase_date,
          shownNameText(purchaseVendorSource(p).name),
          formatMoney({ value: progress?.total ?? p.cuota, currency: p.currency }),
          t("expenses.creditCard.lineRow.tools.cuotas"),
          progress
            ? t("account.creditCard.cuotaProgress.rowCaption", {
                cuota: formatMoney({ value: p.cuota, currency: p.currency }),
                paidCount: progress.paid_count,
                total: progress.cuotas.length,
                owed: formatMoney({ value: progress.billed + progress.pending, currency: p.currency }),
              }).replace(/<\/?1>/g, "")
            : null,
          p.purchase_notes,
        ]}
      />
      {p.expense_purchase_key ? (
        <label className={panel.panelNote}>
          <span className={panel.panelFieldLabel}>{t("expenses.creditCard.lineRow.tools.note")}</span>
          <ExpensePurchaseNoteInput accountId={accountId} purchaseKey={p.expense_purchase_key} value={p.purchase_notes ?? ""} />
        </label>
      ) : null}
      {progress || canDelete ? (
        <div className={panel.toolbar} role="toolbar" aria-label={t("account.creditCard.planToolsAria")}>
          {progress ? (
            <ToolButton
              icon={<CalendarIcon size={14} />}
              label={t("expenses.creditCard.lineRow.tools.cuotas")}
              active={scheduleOpen}
              onClick={() => setScheduleOpen((v) => !v)}
            />
          ) : null}
          {canDelete ? (
            <span className={panel.toolbarEnd}>
              <DeletePlanButton purchase={p} accountId={accountId} />
            </span>
          ) : null}
        </div>
      ) : null}
      {scheduleOpen && progress ? (
        <div className={cn(panel.drawer, styles.scheduleDrawer)}>
          <CuotaScheduleTable progress={progress} currency={p.currency} />
        </div>
      ) : null}
      {linkLabel ? <ExpenseVendorPanelLink linkLabel={linkLabel} /> : null}
      <p className={panel.panelFacts}>
        <Joined parts={facts} />
      </p>
    </div>
  );
}

/** A hand-entered plan's delete, behind a confirm (a statement plan comes back with the next import, so it has none). */
function DeletePlanButton({ purchase: p, accountId }: { purchase: CcInstallmentPurchaseComputed; accountId: number }) {
  const { t } = useTranslation();
  const del = useDeleteCcPurchaseMutation({ accountId });
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onError = useCallback((err: unknown) => setError(err instanceof Error ? err.message : String(err)), []);
  return (
    <>
      <ToolButton
        icon={<TrashIcon size={14} />}
        label={t("account.creditCard.manualDelete")}
        danger
        disabled={del.isPending}
        onClick={() => {
          setError(null);
          setConfirming(true);
        }}
      />
      <ConfirmDialog
        open={confirming}
        title={t("account.creditCard.manualDeleteConfirm.title")}
        icon="warning"
        message={t("account.creditCard.manualDeleteConfirm.body", {
          merchant: shownNameText(purchaseVendorSource(p).name),
          total: formatMoney({ value: p.cuota_progress?.total ?? p.principal, currency: p.currency }),
          count: p.installment_count,
        })}
        confirmLabel={t("account.creditCard.manualDeleteConfirm.action")}
        cancelLabel={t("account.creditCard.manualDeleteConfirm.cancel")}
        confirmDisabled={del.isPending}
        error={error}
        onConfirm={() => del.mutate(p.purchase_db_id!, { onSuccess: () => setConfirming(false), onError })}
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}
