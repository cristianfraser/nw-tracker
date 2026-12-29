import type { ReactNode } from "react";
import { cn } from "../../cn";
import { formatMoney } from "../../format";
import { shownNameText, useTranslation } from "../../i18n";
import type { FlowCcExpenseLineRow } from "../../types";
import { Tooltip, TooltipIconButton } from "../ui/Tooltip";
import { InfoIcon } from "../icons/InfoIcon";
import { MoreIcon } from "../icons/MoreIcon";
import { paymentReceiptDetailLines } from "../flows/PaymentReceiptLine";
import { transferCounterpartyDetailLines } from "../flows/TransferCounterpartyLine";
import styles from "./ExpenseVendorLabel.module.css";

/**
 * What a vendor label reads: the one name the server built (`name`), the bank's text behind it for
 * the ⓘ card (`name_detail`) and the links behind it. An expense line carries all of it; a card plan
 * the fields its lines carry.
 */
export type ExpenseVendorSource = Pick<FlowCcExpenseLineRow, "name"> &
  Partial<
    Pick<
      FlowCcExpenseLineRow,
      | "name_detail"
      | "link_label"
      | "payment_receipt"
      | "transfer_counterparty"
      | "expense_deposit_links"
      | "line_role"
      | "nro_cuota_total"
      | "annulled"
      | "annulment"
      | "refund_of"
      | "refund_purchases"
      | "refund_part"
      | "refunded"
    >
  >;

/** What the ⓘ card and the link label read: everything about a source but its name. */
export type ExpenseVendorLinks = Omit<ExpenseVendorSource, "name">;

export type ExpenseVendorLinkLabel = { parts: string[]; inline: boolean };

export function Sep() {
  return (
    <span className={styles.sep} aria-hidden>
      ·
    </span>
  );
}

/** Text parts with a separator between each («Lisboa», «3 nights» → Lisboa · 3 nights). */
export function Joined({ parts }: { parts: readonly string[] }) {
  return (
    <>
      {parts.map((part, i) => (
        // Display-only parts: duplicates are possible and the list is never reordered.
        // react-doctor-disable-next-line react-doctor/no-array-index-as-key
        <span key={i}>
          {i > 0 ? <Sep /> : null}
          {part}
        </span>
      ))}
    </>
  );
}

function InfoBlock({ lines }: { lines: readonly string[] }) {
  return (
    <div className={styles.infoBlock}>
      {lines.map((text, i) => (
        // Display-only lines: duplicates are possible and the list is never reordered.
        // react-doctor-disable-next-line react-doctor/no-array-index-as-key
        <div key={i} className={i === 0 ? undefined : "muted"}>
          {text}
        </div>
      ))}
    </div>
  );
}

/**
 * The ⓘ card: the merchant as the bank prints it (when the row shows another name), a plan's
 * cuota count on its full-price row, and what the source is linked to (transfer counterparty,
 * payment receipt, deposit), in full.
 */
export function useExpenseVendorInfo(source: ExpenseVendorLinks): ReactNode[] {
  const { t } = useTranslation();
  const blocks: ReactNode[] = [];
  const detail = source.name_detail;
  if (detail) {
    // The row shows another name: the store's name (when a payment's or refund's took its place) and the bank's text go here.
    const bank = detail.store_name != null ? [detail.store_name, detail.bank_text] : [detail.bank_text];
    if (detail.processor) bank.push(t("expenses.creditCard.lineRow.viaProcessor", { processor: detail.processor }));
    blocks.push(<InfoBlock key="bank" lines={bank} />);
  }
  if (source.line_role === "installment_purchase_total") {
    blocks.push(
      <InfoBlock
        key="cuotas"
        lines={[t("expenses.creditCard.installmentPurchaseTotalLabel", { count: source.nro_cuota_total ?? 0 })]}
      />
    );
  }
  if (source.annulled) {
    blocks.push(
      <InfoBlock
        key="annulled"
        lines={[
          t("expenses.creditCard.lineRow.annulled.decided", {
            date: source.annulled.annulled_on,
            basis: t(`expenses.creditCard.lineRow.annulled.basis.${source.annulled.basis}`),
          }),
        ]}
      />
    );
  }
  if (source.annulment) {
    blocks.push(
      <InfoBlock
        key="annulment"
        lines={[t("expenses.creditCard.lineRow.annulled.annulmentOf", { date: source.annulment.purchase_date })]}
      />
    );
  }
  // A refund of a known purchase: the purchase's day (an annulment's own block already says it) and,
  // below, the purchase's receipt.
  if (source.refund_of && !source.annulment) {
    blocks.push(
      <InfoBlock
        key="refundOf"
        lines={[t("expenses.creditCard.lineRow.refundOfPurchase", { date: source.refund_of.purchase_date })]}
      />
    );
  }
  const part = source.refund_part;
  if (source.refund_purchases) {
    blocks.push(
      <InfoBlock
        key="refundPurchases"
        lines={source.refund_purchases.map((p) =>
          t("expenses.creditCard.lineRow.refund.partFor", { amount: formatMoney(p.amount), name: shownNameText(p.name), date: p.purchase_date })
        )}
      />
    );
  }
  if (part) {
    blocks.push(
      <InfoBlock
        key="refundPart"
        lines={[
          t(part.rest ? "expenses.creditCard.lineRow.refund.restOf" : "expenses.creditCard.lineRow.refund.partOf", {
            amount: formatMoney(part.whole),
            date: part.received_on,
          }),
        ]}
      />
    );
  }
  if (source.refunded) {
    blocks.push(
      <InfoBlock
        key="refunded"
        lines={source.refunded.refunds.map((r) =>
          t("expenses.creditCard.lineRow.refund.cameBack", { amount: formatMoney(r.amount), date: r.received_on })
        )}
      />
    );
  }
  const c = source.transfer_counterparty;
  if (c) blocks.push(<InfoBlock key="counterparty" lines={transferCounterpartyDetailLines(c)} />);
  const r = source.payment_receipt ?? source.refund_of?.payment_receipt;
  if (r) {
    const lines = paymentReceiptDetailLines(r);
    lines[0] = `${r.guess ? "≈" : "→"} ${lines[0]}`;
    blocks.push(<InfoBlock key="receipt" lines={lines} />);
  }
  const mortgageLink = source.expense_deposit_links?.find((l) => l.depto_cuota != null);
  if (mortgageLink) {
    blocks.push(
      <InfoBlock
        key="deposit"
        lines={[t("expenses.creditCard.mortgageDepositLinkCuota", { cuota: mortgageLink.depto_cuota })]}
      />
    );
  } else if ((source.expense_deposit_links?.length ?? 0) > 0) {
    blocks.push(<InfoBlock key="deposit" lines={[t("expenses.creditCard.investmentDepositLink")]} />);
  }
  return blocks;
}

/**
 * The short label of what the source is linked to, as parts the row separates — «Fogata Burger
 * (Aurora)», «Lisboa» + «3 nights», «Festival Uno» + «2026-09-12», «← Ana Perez» — or the deposit it pairs with; null when it has none.
 */
export function useExpenseVendorLinkLabel(source: ExpenseVendorLinks): ExpenseVendorLinkLabel | null {
  const { t } = useTranslation();
  const l = source.link_label ?? source.refund_of?.link_label;
  if (l) {
    // «→» (paid to) is what a link on an expense means; only the other directions are shown.
    const parts = [l.arrow === "→" ? l.text : `${l.arrow} ${l.text}`];
    if (l.nights != null) {
      parts.push(
        t(l.nights === 1 ? "expenses.creditCard.lineRow.nightsOne" : "expenses.creditCard.lineRow.nightsMany", {
          count: l.nights,
        })
      );
    }
    if (l.event_on) parts.push(l.event_on);
    return { parts, inline: l.inline };
  }
  const mortgageLink = source.expense_deposit_links?.find((d) => d.depto_cuota != null);
  if (mortgageLink) {
    return { parts: [t("expenses.creditCard.mortgageDepositLinkCuota", { cuota: mortgageLink.depto_cuota })], inline: true };
  }
  if ((source.expense_deposit_links?.length ?? 0) > 0) {
    return { parts: [t("expenses.creditCard.investmentDepositLink")], inline: true };
  }
  return null;
}

/** `merchant · note · link ⓘ` — the vendor cell of an expense row and of a card plan. */
export function ExpenseVendorLabel({
  source,
  note,
  className,
  inline = false,
  oneLine = false,
}: {
  source: ExpenseVendorSource;
  note: string | null | undefined;
  className?: string;
  /** Inside a line of text (the cuotas-por-facturación detail) rather than a block of its own. */
  inline?: boolean;
  /** One line: the name, note and link label are cut with an ellipsis, ⓘ stays after them. */
  oneLine?: boolean;
}) {
  const { t } = useTranslation();
  const info = useExpenseVendorInfo(source);
  const linkLabel = useExpenseVendorLinkLabel(source);
  const trimmedNote = note?.trim() ?? "";
  const Root = inline ? "span" : "div";
  const text = (
    <>
      <span className={styles.merchant}>{shownNameText(source.name)}</span>
      {trimmedNote ? (
        <>
          <Sep />
          <span className={styles.note}>{trimmedNote}</span>
        </>
      ) : null}
      {linkLabel?.inline ? (
        <>
          <Sep />
          <span className={styles.linkLabel}>
            <Joined parts={linkLabel.parts} />
          </span>
        </>
      ) : null}
    </>
  );
  return (
    <Root className={cn(styles.vendor, inline && styles.inline, oneLine && styles.oneLine, className)}>
      {oneLine ? <span className={styles.oneLineText}>{text}</span> : text}
      {info.length > 0 ? (
        <Tooltip content={info}>
          <TooltipIconButton className={styles.infoTrigger} aria-label={t("expenses.creditCard.lineRow.infoAria")}>
            <InfoIcon size={14} />
          </TooltipIconButton>
        </Tooltip>
      ) : null}
    </Root>
  );
}

/** The link label in full, the first line of a row's ⋯ panel. */
export function ExpenseVendorPanelLink({ linkLabel }: { linkLabel: ExpenseVendorLinkLabel }) {
  return (
    <div className={styles.panelLink}>
      <Joined parts={linkLabel.parts} />
    </div>
  );
}

/** The red dot of a row that waits on the user, on the corner of its positioned parent. */
export function NeedsActionDot() {
  return <span className={styles.needsActionBadge} aria-hidden />;
}

/** The ⋯ button that opens a row's extras, with a red corner dot when the row waits on the user and has no origin icon to carry it. */
export function ExpenseRowMoreButton({
  expanded,
  needsAction,
  ariaLabel,
  needsActionTitle,
  controls,
  onClick,
  quiet = false,
}: {
  expanded: boolean;
  needsAction?: boolean;
  ariaLabel: string;
  needsActionTitle?: string;
  /** The id of the panel the button opens (`aria-controls`). */
  controls?: string;
  onClick: () => void;
  /**
   * The row itself opens the panel on a click (`rowToggleClick`): the button draws only on keyboard
   * focus, its «needs action» dot always.
   */
  quiet?: boolean;
}) {
  return (
    <Tooltip content={needsAction ? needsActionTitle : null}>
      <button
        type="button"
        className={cn(styles.moreButton, quiet && styles.moreButtonQuiet, !quiet && expanded && styles.moreButtonOpen)}
        aria-expanded={expanded}
        data-ui-sound="expander"
        aria-controls={controls}
        aria-label={ariaLabel}
        onClick={onClick}
      >
        <MoreIcon size={16} />
        {needsAction ? <NeedsActionDot /> : null}
      </button>
    </Tooltip>
  );
}
