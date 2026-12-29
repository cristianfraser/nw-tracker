import { DEMO_EDITS_LIMITED } from "../../demoEdits";
import { chileTodayYmd } from "../../calendarMonth";
import { createContext, Fragment, type ChangeEvent, type ComponentProps, type MouseEvent, type ReactNode, useCallback, useContext, useDeferredValue, useMemo, useState, useEffect, useEffectEvent } from "react";
import { Button, Input } from "@crfrsr/ui";
import { cn } from "../../cn";
import { shownNameText, useTranslation } from "../../i18n";
import { expenseLineRowKey, useCreditCardExpenseLinesSelection } from "./CreditCardExpenseLinesSelection";
import { formatLineAmount, formatMoney, formatNumberInput, lineAmountParts, parseNumberInput } from "../../format";
import { oneOf, themeStore } from "../../themeTraits";
import { useDialogButtonOrder } from "../ui/MessageActions";
import { lineBillingValue, lineValueIn } from "../../lineMoney";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import type {
  CcExpenseBigGroupDto,
  CcExpenseCategoryDto,
  FlowCcExpenseLineRow,
  RefundCandidate,
  LatestMovementCreditKind,
  LatestMovementDirection,
} from "../../types";
import type { Money } from "nw-tracker-contracts/dto/flows";
import type { RefundLinkPut } from "nw-tracker-contracts/requests/flows";
import { linkedChoices, refundLinkPurchases, toggleChoice, type RefundChoice, type RefundLineRef } from "../../refundLinkDraft";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { loadableClass } from "../ui/Loadable";
import { Pill } from "../ui/Pill";
import { PillPicker } from "../ui/PillPicker";
import { expenseLineCategoryTargetId } from "../../ccExpenseLineBuckets";
import { assignableCcExpenseCategories, ccExpenseCategoryPathLabel } from "../../ccExpenseCategories";
import { ExpensePurchaseNoteInput } from "./ExpensePurchaseNoteInput";
import { RowCopyLine, type RowCopyParts } from "../ui/RowCopyLine";
import { ExpenseBigGroupPicker } from "./ExpenseBigGroupPicker";
import { ExpenseOriginIcon, useExpenseOriginLabel } from "./ExpenseOriginIcon";
import { CalendarIcon } from "../icons/CalendarIcon";
import { PencilIcon } from "../icons/PencilIcon";
import { BanIcon, FolderIcon, SplitIcon, TrashIcon } from "../icons/RowToolIcons";
import { ArrowUpRightIcon } from "../icons/ArrowUpRightIcon";
import { ArrowDownRightIcon, ArrowLeftRightIcon, ReturnArrowIcon } from "../icons/MoneyDirectionIcons";
import { ExpenseLinePiecesDialog } from "./ExpenseLinePiecesDialog";
import {
  ExpenseRowMoreButton,
  NeedsActionDot,
  ExpenseVendorLabel,
  ExpenseVendorPanelLink,
  Joined,
  useExpenseVendorLinkLabel,
} from "./ExpenseVendorLabel";
import {
  useAssignCcExpenseLineCategory,
  useDeleteCcPurchaseMutation,
  useDeleteCcStatementLineMutation,
  useAnnulCcPurchaseMutation,
  useUndoCcAnnulledPurchaseMutation,
  useUpdateCcPurchaseCuotasMutation,
  useSetStatementLineCuotasMutation,
  usePostVendorBranchChoiceMutation,
  useHeldRefundCandidates,
  useLinkRefundMutation,
  useUnlinkRefundMutation,
} from "../../queries/hooks";
import { Tooltip } from "../ui/Tooltip";
import { nextSeenKeys } from "../../rowArrivalAnimation";
import { useRowArrivalAnimation } from "../../useRowArrivalAnimation";
import { playUiSound } from "../../uiSounds";
import styles from "./CreditCardExpenseLinesTable.module.css";
import { seriesColor } from "../../chartTheme";
import { categoryColorBySlug } from "../../dataColors";

function lineCategorySlug(line: FlowCcExpenseLineRow): string {
  return line.category_slug === "unclassified" ? "" : line.category_slug;
}

function lineDate(line: FlowCcExpenseLineRow): string {
  return line.purchase_on ?? line.occurred_on;
}

/**
 * Facturación modal order: purchase date, then statement close, then amount. The lines are one
 * card's, so their amounts compare in its billing frame (`billing_value`).
 */
export function sortCreditCardExpenseLinesByStatement(
  a: FlowCcExpenseLineRow,
  b: FlowCcExpenseLineRow
): number {
  return (
    lineDate(b).localeCompare(lineDate(a)) ||
    b.occurred_on.localeCompare(a.occurred_on) ||
    Math.abs(lineBillingValue(b)) - Math.abs(lineBillingValue(a))
  );
}

/** Largest first in `unit` (the unit the lines were requested in), then newest. */
export function sortCreditCardExpenseLinesByAmountDesc(
  unit: string
): (a: FlowCcExpenseLineRow, b: FlowCcExpenseLineRow) => number {
  return (a, b) => lineValueIn(b, unit) - lineValueIn(a, unit) || b.occurred_on.localeCompare(a.occurred_on);
}

type SortKey = "date" | "amount" | "category";
export type ExpenseLinesSort = { key: SortKey; direction: "asc" | "desc" };
type SortState = ExpenseLinesSort | null;

/**
 * Sorts by the column's value; ties keep the incoming order. «No category» stays last in both
 * directions (it is the absence of a category, not a label).
 */
function sortLines(
  lines: readonly FlowCcExpenseLineRow[],
  sort: SortState,
  unit: string,
  categoryLabel: (line: FlowCcExpenseLineRow) => string | null,
  dateOf: (line: FlowCcExpenseLineRow) => string = lineDate
): readonly FlowCcExpenseLineRow[] {
  if (!sort) return lines;
  const sign = sort.direction === "asc" ? 1 : -1;
  return lines
    .map((line, index) => ({ line, index }))
    .sort((a, b) => {
      let cmp: number;
      if (sort.key === "date") cmp = sign * dateOf(a.line).localeCompare(dateOf(b.line));
      else if (sort.key === "amount") cmp = sign * (lineValueIn(a.line, unit) - lineValueIn(b.line, unit));
      else {
        const la = categoryLabel(a.line);
        const lb = categoryLabel(b.line);
        if (la == null || lb == null) cmp = la == null ? (lb == null ? 0 : 1) : -1;
        else cmp = sign * la.localeCompare(lb);
      }
      return cmp || a.index - b.index;
    })
    .map((x) => x.line);
}

function ExpenseLineCategoryPicker({
  line,
  categories,
}: {
  line: FlowCcExpenseLineRow;
  categories: readonly CcExpenseCategoryDto[];
}) {
  const { t } = useTranslation();
  const assign = useAssignCcExpenseLineCategory();
  const assignable = assignableCcExpenseCategories(categories);
  const colorBySlug = categoryColorBySlug(categories);
  const activeSlug = lineCategorySlug(line);
  const active = assignable.find((c) => c.slug === activeSlug);
  const categoryLineId = expenseLineCategoryTargetId(line);
  const pending =
    assign.isPending &&
    assign.variables?.lineId === categoryLineId &&
    assign.variables?.source === line.source;

  // «Específico»: a change writes the rule for this vendor + the line's link (its store, app or
  // recipient) instead of the vendor's general rule. Off by default for food delivery.
  const link = line.category_link;
  const [specific, setSpecific] = useState(
    () => line.category_specific === true || (link?.specific_default ?? false)
  );
  const linkKind = link?.kind;
  const linkKey = link?.key;
  const ruleLink = useMemo(
    () => (linkKind != null && linkKey != null && specific && !line.category_unique ? { kind: linkKind, key: linkKey } : null),
    [linkKind, linkKey, specific, line.category_unique]
  );

  const persistCategory = useCallback(
    (nextSlug: string | null) => {
      assign.mutate(
        nextSlug
          ? { lineId: categoryLineId, source: line.source, unique: line.category_unique, category_slug: nextSlug, rule_link: ruleLink }
          : { lineId: categoryLineId, source: line.source, unique: line.category_unique, clear_category: true, rule_link: ruleLink }
      );
    },
    [assign, categoryLineId, line.category_unique, line.source, ruleLink]
  );

  const persistUnique = useCallback(
    (nextUnique: boolean) => {
      assign.mutate({
        lineId: categoryLineId,
        source: line.source,
        unique: nextUnique,
        ...(activeSlug ? { category_slug: activeSlug } : {}),
      });
    },
    [activeSlug, assign, categoryLineId, line.source]
  );

  const unclassified = t("expenses.creditCard.categories.unclassified");
  const value = active
    ? { key: active.slug, label: ccExpenseCategoryPathLabel(active), color: colorBySlug.get(active.slug) }
    : null;
  return (
    <PillPicker
      value={value}
      emptyLabel={unclassified}
      options={assignable.map((c) => ({
        key: c.slug,
        label: ccExpenseCategoryPathLabel(c),
        color: colorBySlug.get(c.slug),
      }))}
      onSelect={(slug) => persistCategory(slug)}
      onClear={() => persistCategory(null)}
      clearLabel={t("expenses.creditCard.clearCategoryAria")}
      ariaLabel={t("expenses.creditCard.lineRow.categoryPickerAria", {
        category: value?.label ?? unclassified,
      })}
      pending={pending}
      footer={
        <>
          <label className={styles.uniqueLabel}>
            <input
              type="checkbox"
              checked={line.category_unique}
              disabled={pending}
              onChange={(e) => persistUnique(e.target.checked)}
            />
            <span data-focus-label="">{t("expenses.creditCard.categoryUniqueLabel")}</span>
          </label>
          {link && !line.category_unique ? (
            <Tooltip content={t("expenses.creditCard.categorySpecificHint")}>
              <label className={styles.uniqueLabel}>
                <input type="checkbox" checked={specific} disabled={pending} onChange={(e) => setSpecific(e.target.checked)} />
                <span data-focus-label="">{t("expenses.creditCard.categorySpecificLabel", { link: link.label })}</span>
              </label>
            </Tooltip>
          ) : null}
        </>
      }
    />
  );
}

/** A category drawn as a pill nobody can change (payslip deductions, read-only tables). */
function FixedCategoryPill({
  line,
  categories,
}: {
  line: FlowCcExpenseLineRow;
  categories: readonly CcExpenseCategoryDto[];
}) {
  const { t } = useTranslation();
  const c = categories.find((x) => x.slug === line.category_slug);
  const colorBySlug = categoryColorBySlug(categories);
  const value = c
    ? { key: c.slug, label: ccExpenseCategoryPathLabel(c), color: colorBySlug.get(c.slug) }
    : null;
  return (
    <PillPicker
      readOnly
      value={value}
      emptyLabel={t("expenses.creditCard.categories.unclassified")}
      options={[]}
      onSelect={() => undefined}
      onClear={() => undefined}
      clearLabel=""
      ariaLabel=""
    />
  );
}

/**
 * The unit the lines on screen were requested in (their `converted` figures): the shown payload's
 * own `unit`, which during a unit switch is the held payload's, not the picker's. Set by every
 * lines table (`unit`, required) and by {@link ExpenseLinesUnitScope}; there is no fallback.
 */
const LinesUnitContext = createContext<string | null>(null);

/** Sets the lines' unit for the rows below that are not inside a lines table (a candidates list). */
export function ExpenseLinesUnitScope({ unit, children }: { unit: string; children: ReactNode }) {
  return <LinesUnitContext.Provider value={unit}>{children}</LinesUnitContext.Provider>;
}

/**
 * True inside an arrival wrapper, which is the list's `<li>`: the row is then a `<div>`; drawn
 * directly in the list it is the `<li>` itself.
 */
const RowWrappedContext = createContext(false);

/** What in a row keeps its own click: controls, links, fields, popups and the open panel. */
const ROW_OWN_CLICK =
  'a, button, input, select, textarea, label, summary, [role="button"], [role="combobox"], [role="listbox"], [role="option"], [role="menu"], [role="menuitem"], [role="dialog"], [contenteditable="true"]';

/**
 * Where the last press started. A click that began in the row's open details is a selection's drag
 * ending on the row, not a tap. (What is selected says nothing: a press on a row, which takes no
 * selection, leaves an earlier one standing.)
 */
let pressStart: EventTarget | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", (e) => (pressStart = e.target), true);
}

/**
 * A click handler that opens or closes a row's panel from anywhere on the row: not from a control,
 * link or field inside it (they keep their own click), not from the open panel, not from a popup
 * drawn outside the row (a portal's events still bubble through React), and not when the press
 * started in the row's open details. Shared with the card plans' rows. The row's ⋯ button
 * (`ExpenseRowMoreButton quiet`) stays for the keyboard.
 */
export function rowToggleClick(toggle: () => void, open: boolean) {
  return (e: MouseEvent<HTMLElement>) => {
    const target = e.target as Element;
    if (!e.currentTarget.contains(target)) return;
    if (target.closest(ROW_OWN_CLICK)) return;
    const panel = styles.panel ? target.closest(`.${styles.panel}`) : null;
    if (panel && e.currentTarget.contains(panel)) return;
    const from = pressStart instanceof Element ? pressStart.closest("[data-row-detail]") : null;
    if (from && e.currentTarget.contains(from)) return;
    // A click on the row's body is no control's: the sound is said here, once the row really toggles.
    playUiSound(open ? "collapse" : "expand", { gesture: true });
    toggle();
  };
}

/** The unit an expense row formats its `converted` figure in; a row drawn outside one fails. */
export function useLinesUnit(): string {
  const unit = useContext(LinesUnitContext);
  if (unit == null) throw new Error("an expense row is drawn outside a lines table or ExpenseLinesUnitScope (no unit)");
  return unit;
}

/**
 * Which way a row's money went, as the server states it («Últimos movimientos»). A row drawn with
 * it shows a direction icon under its origin icon (none for money out) and its amount unsigned («+» on money in); a row
 * without it keeps its signed amount (lists that add their rows up).
 */
export type ExpenseRowFlow = {
  direction: LatestMovementDirection;
  credit_kind: LatestMovementCreditKind | null;
  /** Money out that is no new expense (a card paid from a bank account): the one `out` row with an arrow. */
  pays_debt: boolean;
  /** A neutral row where cash came back from something sold: its neutral icon is drawn green. */
  neutral_tone?: "in" | null;
};

/**
 * The direction icon: money in (a turning-back arrow when it is spending coming back), between own
 * accounts, or cash leaving to pay a card. A purchase is the list's default and carries none.
 */
function MoneyDirectionIcon({ flow }: { flow: ExpenseRowFlow }) {
  const { t } = useTranslation();
  if (flow.direction === "out" && !flow.pays_debt) return null;
  const soldBack = flow.direction === "neutral" && flow.neutral_tone === "in";
  const kind = flow.pays_debt ? "paysDebt" : soldBack ? "neutralIn" : (flow.credit_kind ?? flow.direction);
  const Icon = flow.pays_debt
    ? ArrowUpRightIcon
    : flow.credit_kind != null
      ? ReturnArrowIcon
      : flow.direction === "in"
        ? ArrowDownRightIcon
        : ArrowLeftRightIcon;
  const label = t(`dashboard.latestMovements.direction.${kind}`);
  return (
    <Tooltip content={label} delay={0}>
      <span role="img" aria-label={label} className={cn(styles.direction, styles[`direction_${flow.direction}`], soldBack && styles.direction_neutral_in)}>
        <Icon size={14} />
      </span>
    </Tooltip>
  );
}

/** Money in that is not income, named on the row: a refund or an annulment. */
function CreditKindTag({ kind }: { kind: LatestMovementCreditKind }) {
  const { t } = useTranslation();
  return <span className={styles.creditTag}>{t(`dashboard.latestMovements.creditKind.${kind}`)}</span>;
}

/**
 * A money amount in its own currency and, when the display unit is another currency, its value in
 * the unit in parentheses («US$13,30 ($13.083)»; «≈» at today's rate). Two spans: in a list narrower
 * than 450 px the row shows only the value in the unit (`.amountOwn` and the parentheses hidden).
 */
export function MoneyAmount({
  money,
  direction,
}: {
  money: { amount: { value: number; currency: string }; converted: FlowCcExpenseLineRow["converted"] };
  /** The row's stated direction: the amount prints unsigned, with «+» on money in. */
  direction?: LatestMovementDirection;
}) {
  const unit = useLinesUnit();
  const shown = direction == null ? money : unsignedMoney(money);
  const parts = lineAmountParts(shown, unit);
  const sign = direction === "in" ? <span className={styles.amountSign}>+</span> : null;
  if (!parts.converted) {
    return (
      <>
        {sign}
        <span className={styles.amountOwn}>{parts.own}</span>
      </>
    );
  }
  return (
    <>
      {sign}
      <span className={styles.amountOwn}>{parts.own}</span>
      <span className={styles.amountConverted}>
        <span className={styles.amountParen}> (</span>
        {parts.converted.live ? "≈ " : ""}
        {parts.converted.text}
        <span className={styles.amountParen}>)</span>
      </span>
    </>
  );
}

/** `MoneyAmount` as plain text, for a row's copy line. */
export function lineAmountText(
  money: { amount: { value: number; currency: string }; converted: FlowCcExpenseLineRow["converted"] },
  unit: string,
  direction?: LatestMovementDirection
): string {
  const parts = lineAmountParts(direction == null ? money : unsignedMoney(money), unit);
  const sign = direction === "in" ? "+" : "";
  if (!parts.converted) return `${sign}${parts.own}`;
  return `${sign}${parts.own} (${parts.converted.live ? "≈ " : ""}${parts.converted.text})`;
}

function unsignedMoney(money: { amount: { value: number; currency: string }; converted: FlowCcExpenseLineRow["converted"] }) {
  return {
    amount: { ...money.amount, value: Math.abs(money.amount.value) },
    converted: money.converted ? { ...money.converted, value: Math.abs(money.converted.value) } : null,
  };
}

/** The separator between the parts of a row's text: drawn by the row, never part of a string. */
/**
 * The amount, with a cuota's detail in superscript («3/6 · $270.000»). A plan's full-price row has
 * none: its cuota count is in the ⓘ card.
 */
/** A cuota's detail beside its amount («3/6», the plan's total); null on a line that has none. */
function lineCuotaParts(line: FlowCcExpenseLineRow): string[] | null {
  if (
    line.line_role !== "installment_purchase_total" &&
    line.installment_flag &&
    line.nro_cuota_current != null &&
    line.nro_cuota_total != null
  ) {
    const cuota = `${line.nro_cuota_current}/${line.nro_cuota_total}`;
    return line.line_role === "installment_cuota" && line.installment_total != null
      ? [cuota, formatMoney(line.installment_total)]
      : [cuota];
  }
  return null;
}

function lineCuotaText(line: FlowCcExpenseLineRow): string | null {
  return lineCuotaParts(line)?.join(" · ") ?? null;
}

function LineAmount({ line, direction }: { line: FlowCcExpenseLineRow; direction?: LatestMovementDirection }) {
  const sup = lineCuotaParts(line);
  return (
    <span className={cn("mono", styles.amount)}>
      <MoneyAmount money={line} direction={direction} />
      {sup ? (
        <sup className={styles.amountSup}>
          <Joined parts={sup} />
        </sup>
      ) : null}
    </span>
  );
}

type ActionError = { error: string | null; onError: (err: unknown) => void; clear: () => void };

/** A failed row action's message, kept beside the control that ran it (cleared by the next try). */
function useActionError(): ActionError {
  const [error, setError] = useState<string | null>(null);
  const onError = useCallback((err: unknown) => setError(err instanceof Error ? err.message : String(err)), []);
  const clear = useCallback(() => setError(null), []);
  return { error, onError, clear };
}

type RowActions = {
  onEditPieces: (line: FlowCcExpenseLineRow) => void;
  onEditManual?: (line: FlowCcExpenseLineRow) => void;
  enableCheckingNotes: boolean;
};

/**
 * A tool of the row's panel: an icon and a short label. A tool that opens its controls under the
 * toolbar says so (`active`: `aria-expanded`); any other acts at once. Shared with the card plans'
 * rows («Compras activas»), with the panel's layout classes below.
 */
export function ToolButton({
  icon,
  label,
  active,
  danger = false,
  disabled,
  ariaLabel,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  /** Open (true) or closed (false) for a tool with controls of its own; undefined for a plain action. */
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={cn(styles.tool, active && styles.toolOn, danger && styles.toolDanger)}
      data-face=""
      aria-expanded={active}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

/** Delete for a card-feed / pasted line: confirm, then the server removes it. */
function DeleteLineButton({ line }: { line: FlowCcExpenseLineRow }) {
  const { t } = useTranslation();
  const unit = useLinesUnit();
  const del = useDeleteCcStatementLineMutation({ accountId: line.account_id });
  const [confirming, setConfirming] = useState(false);
  const failure = useActionError();
  return (
    <>
      <ToolButton
        icon={<TrashIcon size={14} />}
        label={t("accountDetail.creditCard.facturacionDeleteLine")}
        ariaLabel={t("accountDetail.creditCard.facturacionDeleteLineAria")}
        danger
        disabled={del.isPending}
        onClick={() => {
          failure.clear();
          setConfirming(true);
        }}
      />
      <ConfirmDialog
        open={confirming}
        title={t("accountDetail.creditCard.facturacionDeleteConfirmTitle")}
        icon="warning"
        message={t("accountDetail.creditCard.facturacionDeleteConfirmBody", {
          merchant: shownNameText(line.name),
          amount: formatLineAmount(line, unit),
        })}
        confirmLabel={t("accountDetail.creditCard.facturacionDeleteConfirmAction")}
        cancelLabel={t("accountDetail.creditCard.facturacionDeleteConfirmCancel")}
        confirmDisabled={del.isPending}
        error={failure.error}
        onConfirm={() =>
          del.mutate(line.statement_line_id, {
            onSuccess: () => setConfirming(false),
            onError: failure.onError,
          })
        }
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}

/** «Anulada por el banco»: the bank dropped this unbilled purchase; the day it did, entered here. */
function AnnulPurchaseControl({ line, onCancel }: { line: FlowCcExpenseLineRow; onCancel?: () => void }) {
  const { t } = useTranslation();
  const annul = useAnnulCcPurchaseMutation({ accountId: line.account_id });
  const [day, setDay] = useState(() => chileTodayYmd());
  const failure = useActionError();
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(day);
  const submit = () => {
    if (!valid) return;
    failure.clear();
    annul.mutate({ lineId: line.statement_line_id, annulledOn: day }, { onError: failure.onError });
  };
  return (
    <div className={styles.toolForm}>
      <label className={styles.toolFormField}>
        <span className={styles.panelFieldLabel}>{t("expenses.creditCard.lineRow.annulled.action")}</span>
        <Input
          type="text"
          size="sm"
          inputMode="numeric"
          className="mono"
          value={day}
          placeholder="YYYY-MM-DD"
          aria-label={t("expenses.creditCard.lineRow.annulled.dateLabel")}
          aria-invalid={!valid || undefined}
          disabled={annul.isPending}
          onChange={(e) => setDay(e.target.value.trim())}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
          style={{ width: "7.5rem" }}
        />
      </label>
      <span className={styles.toolFormEnd}>
        {onCancel ? (
          <Button variant="ghost" size="sm" onClick={onCancel}>
            {t("accountDetail.creditCard.facturacionDeleteConfirmCancel")}
          </Button>
        ) : null}
        <Button size="sm" disabled={!valid || annul.isPending} onClick={submit}>
          {t("expenses.creditCard.lineRow.annulled.confirm")}
        </Button>
      </span>
      {!valid ? <span className={cn("error", styles.toolFormNote)}>{t("expenses.creditCard.lineRow.annulled.dateInvalid")}</span> : null}
      {failure.error ? <span className={cn("error", styles.toolFormNote)} role="alert">{failure.error}</span> : null}
    </div>
  );
}

/** Undo for an annulment the user marked: confirm, then the purchase is listed again. */
function UndoAnnulmentButton({ line, annulId }: { line: FlowCcExpenseLineRow; annulId: number }) {
  const { t } = useTranslation();
  const undo = useUndoCcAnnulledPurchaseMutation({ accountId: line.account_id });
  const [confirming, setConfirming] = useState(false);
  const failure = useActionError();
  return (
    <>
      <ToolButton
        icon={<ReturnArrowIcon size={14} />}
        label={t("expenses.creditCard.lineRow.annulled.undo")}
        disabled={undo.isPending}
        onClick={() => {
          failure.clear();
          setConfirming(true);
        }}
      />
      <ConfirmDialog
        open={confirming}
        title={t("expenses.creditCard.lineRow.annulled.undoConfirmTitle")}
        message={t("expenses.creditCard.lineRow.annulled.undoConfirmBody", { merchant: shownNameText(line.name) })}
        confirmLabel={t("expenses.creditCard.lineRow.annulled.undo")}
        cancelLabel={t("accountDetail.creditCard.facturacionDeleteConfirmCancel")}
        confirmDisabled={undo.isPending}
        error={failure.error}
        onConfirm={() =>
          undo.mutate(annulId, {
            onSuccess: () => setConfirming(false),
            onError: failure.onError,
          })
        }
        onCancel={() => setConfirming(false)}
      />
    </>
  );
}

/** Whether a count field has its up-down buttons (`--number-spin`). */
const numberSpin = themeStore((get) => oneOf("--number-spin", get("--number-spin"), ["none", "buttons"]));

/** A purchase's cuota count: a text field, with up-down buttons (and ↑ / ↓) where the theme has them. */
function CuotasInput({
  value,
  onValue,
  onKeyDown,
  disabled,
  ...rest
}: Omit<ComponentProps<typeof Input>, "value" | "onChange" | "size"> & { value: string; onValue: (value: string) => void }) {
  const spin = numberSpin.use() === "buttons";
  // Two cuotas is the least a purchase can have; an empty field starts there.
  const step = (by: 1 | -1) => {
    const parsed = parseNumberInput(value);
    if (!parsed.ok) return;
    onValue(formatNumberInput(parsed.value == null ? 2 : Math.max(2, Math.floor(parsed.value) + by)));
  };
  const input = (
    <Input
      {...rest}
      type="text"
      size="sm"
      inputMode="numeric"
      className="mono"
      value={value}
      disabled={disabled}
      onChange={(e: ChangeEvent<HTMLInputElement>) => onValue(e.target.value)}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (!spin || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
        e.preventDefault();
        step(e.key === "ArrowUp" ? 1 : -1);
      }}
      style={{ width: "3.5rem", textAlign: "right" }}
    />
  );
  if (!spin) return input;
  return (
    <span data-spin="">
      {input}
      {/* The pointer's way to the arrows: the field keeps the focus and takes ↑ / ↓ itself. */}
      <span data-spin-buttons="" aria-hidden="true">
        {([1, -1] as const).map((by) => (
          <button
            key={by}
            type="button"
            tabIndex={-1}
            disabled={disabled}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => step(by)}
          />
        ))}
      </span>
    </span>
  );
}

/**
 * A card line's cuota count, the one control a purchase's cuotas have (`PUT
 * …/cc-statement-lines/:lineId/cuotas`): a plain line asks for the count; a line converted to cuotas
 * (its plan's row) shows its count to change, and «Quitar cuotas» turns it back into one charge.
 */
function LineCuotasControl({ line, failure, onCancel }: { line: FlowCcExpenseLineRow; failure: ActionError; onCancel?: () => void }) {
  const { t } = useTranslation();
  const set = useSetStatementLineCuotasMutation({ accountId: line.account_id, onError: failure.onError });
  const current = line.can_edit_installment === true ? (line.nro_cuota_total ?? null) : null;
  const [value, setValue] = useState(current != null ? String(current) : "");
  const [confirming, setConfirming] = useState(false);
  const parsed = parseNumberInput(value);
  const count = parsed.ok ? parsed.value : null;
  const valid = count != null && Number.isInteger(count) && count >= 2 && count !== current;
  const submit = () => {
    if (!valid || count == null) return;
    failure.clear();
    set.mutate({ lineId: line.statement_line_id, cuotas_totales: count });
  };
  const okFirst = useDialogButtonOrder() === "ok-first";
  const cancelButton =
    current == null && onCancel ? (
      <Button variant="ghost" size="sm" onClick={onCancel}>
        {t("accountDetail.creditCard.facturacionDeleteConfirmCancel")}
      </Button>
    ) : null;
  const saveButton = (
    <Button size="sm" disabled={!valid || set.isPending} onClick={submit}>
      {current == null ? t("accountDetail.creditCard.makeInstallmentDialogConfirm") : t("expenses.creditCard.lineRow.planCountSave")}
    </Button>
  );
  return (
    <div className={styles.toolForm}>
      <label className={styles.toolFormField}>
        <span className={styles.panelFieldLabel}>
          {current == null ? t("expenses.creditCard.lineRow.tools.cuotasLabel") : t("expenses.creditCard.lineRow.tools.cuotas")}
        </span>
        <CuotasInput
          value={value}
          placeholder="N"
          aria-label={t("accountDetail.creditCard.makeInstallmentDialogCuotasLabel")}
          aria-invalid={!parsed.ok || undefined}
          disabled={set.isPending}
          onValue={setValue}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
        />
      </label>
      <span className={styles.toolFormEnd} data-form-actions="">
        {current != null ? (
          <Button variant="ghost" size="sm" disabled={set.isPending} onClick={() => setConfirming(true)}>
            {t("expenses.creditCard.lineRow.planRemove")}
          </Button>
        ) : null}
        {/* Cancel and Confirm follow the theme's dialog button order. */}
        {okFirst ? saveButton : cancelButton}
        {okFirst ? cancelButton : saveButton}
      </span>
      {!parsed.ok ? <span className={cn("error", styles.toolFormNote)}>{parsed.message}</span> : null}
      {failure.error && !confirming ? <span className={cn("error", styles.toolFormNote)} role="alert">{failure.error}</span> : null}
      {current != null ? (
        <ConfirmDialog
          open={confirming}
          title={t("expenses.creditCard.lineRow.planRemoveConfirmTitle")}
          icon="warning"
          message={t("expenses.creditCard.lineRow.planRemoveConfirmBody", { merchant: shownNameText(line.name) })}
          confirmLabel={t("expenses.creditCard.lineRow.planRemove")}
          cancelLabel={t("accountDetail.creditCard.facturacionDeleteConfirmCancel")}
          confirmDisabled={set.isPending}
          error={failure.error}
          onConfirm={() =>
            set.mutate(
              { lineId: line.statement_line_id, cuotas_totales: null },
              { onSuccess: () => setConfirming(false) }
            )
          }
          onCancel={() => setConfirming(false)}
        />
      ) : null}
    </div>
  );
}

/** A manual plan's count, changed in place, and «Quitar cuotas» to turn it back into one charge. */
function PlanCuotasControls({ line }: { line: FlowCcExpenseLineRow }) {
  const { t } = useTranslation();
  const purchaseId = line.installment_purchase_id;
  const update = useUpdateCcPurchaseCuotasMutation({ accountId: line.account_id });
  const remove = useDeleteCcPurchaseMutation({ accountId: line.account_id });
  const [value, setValue] = useState(line.nro_cuota_total != null ? String(line.nro_cuota_total) : "");
  const [confirming, setConfirming] = useState(false);
  if (purchaseId == null) {
    throw new Error(`expense line ${line.statement_line_id} can edit its plan but names none`);
  }
  const parsed = parseNumberInput(value);
  const count = parsed.ok ? parsed.value : null;
  const valid = count != null && Number.isInteger(count) && count >= 2 && count !== line.nro_cuota_total;
  const busy = update.isPending || remove.isPending;
  const { error: failureText, onError, clear } = useActionError();
  const submit = () => {
    if (!valid || count == null) return;
    clear();
    update.mutate({ purchaseId, cuotas_totales: count }, { onError });
  };
  return (
    <div className={styles.toolForm}>
      <label className={styles.toolFormField}>
        <span className={styles.panelFieldLabel}>{t("expenses.creditCard.lineRow.tools.cuotas")}</span>
        <CuotasInput
          value={value}
          aria-label={t("accountDetail.creditCard.makeInstallmentDialogCuotasLabel")}
          aria-invalid={!parsed.ok || undefined}
          disabled={busy}
          onValue={setValue}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
        />
      </label>
      <span className={styles.toolFormEnd} data-form-actions="">
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(true)}>
          {t("expenses.creditCard.lineRow.planRemove")}
        </Button>
        <Button size="sm" disabled={!valid || busy} onClick={submit}>
          {t("expenses.creditCard.lineRow.planCountSave")}
        </Button>
      </span>
      {!parsed.ok ? <span className={cn("error", styles.toolFormNote)}>{parsed.message}</span> : null}
      {failureText && !confirming ? <span className={cn("error", styles.toolFormNote)} role="alert">{failureText}</span> : null}
      <ConfirmDialog
        open={confirming}
        title={t("expenses.creditCard.lineRow.planRemoveConfirmTitle")}
        icon="warning"
        message={t("expenses.creditCard.lineRow.planRemoveConfirmBody", { merchant: shownNameText(line.name) })}
        confirmLabel={t("expenses.creditCard.lineRow.planRemove")}
        cancelLabel={t("accountDetail.creditCard.facturacionDeleteConfirmCancel")}
        confirmDisabled={busy}
        error={failureText}
        onConfirm={() => remove.mutate(purchaseId, { onSuccess: () => setConfirming(false), onError })}
        onCancel={() => setConfirming(false)}
      />
    </div>
  );
}

/** «Refunded» on a purchase, with how much came back while it is not all of it. */
function refundedText(refunded: NonNullable<FlowCcExpenseLineRow["refunded"]>, t: ReturnType<typeof useTranslation>["t"]): string {
  if (refunded.whole) return t("expenses.creditCard.lineRow.refund.refundedWhole");
  const amount = refunded.refunds.map((r) => formatMoney(r.amount)).join(" + ");
  return t("expenses.creditCard.lineRow.refund.refundedPart", { amount });
}

/**
 * A refund's «Reembolso de…» (`cardRefundLinks.ts` on the server): the purchases it pays back, which a
 * person may change or undo; the one purchase the server suggests, for one confirm; else the picker.
 * The server decides what it may do (`can_link_refund`).
 */
export function RefundLinkControl({ line, failure }: { line: FlowCcExpenseLineRow; failure: ActionError }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const link = useLinkRefundMutation();
  const unlink = useUnlinkRefundMutation();
  const busy = link.isPending || unlink.isPending;
  const { error: failureText, onError, clear } = failure;
  if (line.source !== "cc" && line.source !== "checking") {
    throw new Error(`expense line ${line.statement_line_id} (${line.source}) can link no purchase`);
  }
  const ref: RefundLineRef = { source: line.source, account_id: line.account_id, line_id: line.statement_line_id };
  const save = (purchases: RefundLinkPut["purchases"]) => {
    clear();
    link.mutate({ ...ref, purchases }, { onSuccess: () => setOpen(false), onError });
  };
  const linked = line.refund_purchases ?? [];
  const suggestion = line.refund_suggestion;
  const paused = line.refund_links_paused === true;
  const isLinked = linked.length > 0 || line.refund_link_broken === true || paused;
  return (
    <div className={styles.refundLink}>
      {line.refund_link_broken ? <span className="error">{t("expenses.creditCard.lineRow.refund.broken")}</span> : null}
      {paused ? <p className="muted">{t("expenses.creditCard.lineRow.refund.paused")}</p> : null}
      {open ? (
        <RefundPurchasesPicker refund={ref} whole={line.refund_part?.whole ?? { ...line.amount, value: -line.amount.value }} busy={busy} onSave={save} onClose={() => setOpen(false)} />
      ) : (
        <>
          {linked.length > 0 ? (
            <ul role="list" aria-label={t("expenses.creditCard.lineRow.refund.label")} className={styles.refundCandidates}>
              {linked.map((p) => (
                <li key={p.flow_id} className={styles.panelBigGroup}>
                  <span className="muted">{t("expenses.creditCard.lineRow.refund.label")}</span>
                  <span>{shownNameText(p.name)}</span>
                  <span className="mono muted">{p.purchase_date}</span>
                  <span className="mono">{formatMoney(p.amount)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <div className={styles.panelBigGroup}>
            {suggestion ? (
              <>
                <span className="muted">{t("expenses.creditCard.lineRow.refund.suggestion")}</span>
                <span>{shownNameText(suggestion.name)}</span>
                <span className="mono muted">{suggestion.purchase_date}</span>
                <span className="mono">{formatMoney(suggestion.amount)}</span>
                <Button size="sm" disabled={busy} onClick={() => save([{ flow_id: suggestion.flow_id, amount: null }])}>
                  {t("expenses.creditCard.lineRow.refund.confirm")}
                </Button>
              </>
            ) : null}
            {paused ? null : (
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setOpen(true)}>
                {isLinked
                  ? t("expenses.creditCard.lineRow.refund.change")
                  : suggestion
                    ? t("expenses.creditCard.lineRow.refund.other")
                    : t("expenses.creditCard.lineRow.refund.pick")}
              </Button>
            )}
            {isLinked ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => {
                  clear();
                  unlink.mutate(ref, { onError });
                }}
              >
                {t("expenses.creditCard.lineRow.refund.unlink")}
              </Button>
            ) : null}
          </div>
        </>
      )}
      {failureText ? (
        <p className="error" role="alert">
          {failureText}
        </p>
      ) : null}
    </div>
  );
}

/** The purchases a refund may pay back, ticked one or several, each with the part a person may say. */
export function RefundPurchasesPicker({
  refund,
  whole,
  busy,
  onSave,
  onClose,
}: {
  refund: RefundLineRef;
  /** All the money that came back. */
  whole: Money;
  busy: boolean;
  onSave: (purchases: RefundLinkPut["purchases"]) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { displayUnit } = useDisplayPreferences();
  const [search, setSearch] = useState("");
  const q = useDeferredValue(search.trim());
  // Null until the person changes something: the picker shows what is linked.
  const [edited, setEdited] = useState<RefundChoice[] | null>(null);
  // Held across a unit switch and a search (dimmed, in its own unit).
  const { data, loading, error } = useHeldRefundCandidates("expenseRow.refundCandidates", displayUnit, refund, q, true);
  const choices = edited ?? linkedChoices(data?.linked ?? []);
  const chosen = new Set(choices.map((c) => c.purchase.flow_id));
  const listed = data ? [...data.linked, ...data.candidates].filter((c) => !chosen.has(c.flow_id)) : [];
  const typed = refundLinkPurchases(choices, whole);
  const purchaseRow = (c: RefundCandidate, checked: boolean) => (
    <label className={cn(styles.refundCandidate, (checked || c.merchant_match) && styles.refundCandidateMatch)} data-row-click="">
      <input type="checkbox" checked={checked} disabled={busy} onChange={() => setEdited(toggleChoice(choices, c))} />
      <span className="mono muted">{c.purchase_date}</span>
      <span className={styles.refundCandidateName}>
        <Joined parts={[shownNameText(c.name), c.origin_label]} />
      </span>
      <span className="mono">
        <MoneyAmount money={c} />
      </span>
    </label>
  );
  return (
    <div className={cn(styles.refundLink, loadableClass(loading))}>
      <Input
        type="search"
        size="sm"
        value={search}
        aria-label={t("expenses.creditCard.lineRow.refund.search")}
        placeholder={t("expenses.creditCard.lineRow.refund.search")}
        onChange={(e: ChangeEvent<HTMLInputElement>) => setSearch(e.target.value)}
      />
      {error ? <p className="error">{error instanceof Error ? error.message : t("common.loadFailed")}</p> : null}
      {data ? (
        // The candidates' own unit (held across a switch), not the lines table's.
        <ExpenseLinesUnitScope unit={data.unit}>
          {choices.length > 0 ? (
            <ul role="list" aria-label={t("expenses.creditCard.lineRow.refund.chosenAria")} className={styles.refundCandidates}>
              {choices.map((choice) => (
                <li key={choice.purchase.flow_id} className={styles.refundChosen}>
                  {purchaseRow(choice.purchase, true)}
                  <Input
                    type="text"
                    inputMode="decimal"
                    size="sm"
                    className={cn("mono", styles.refundPart)}
                    value={choice.part}
                    disabled={busy}
                    aria-label={t("expenses.creditCard.lineRow.refund.partAria", {
                      name: shownNameText(choice.purchase.name),
                      amount: formatMoney(choice.purchase.refundable),
                    })}
                    aria-invalid={!parseNumberInput(choice.part).ok || undefined}
                    placeholder={t("expenses.creditCard.lineRow.refund.partAuto")}
                    onChange={(e: ChangeEvent<HTMLInputElement>) =>
                      setEdited(choices.map((c) => (c === choice ? { ...c, part: e.target.value } : c)))
                    }
                  />
                </li>
              ))}
            </ul>
          ) : null}
          {choices.length > 0 ? <p className={cn("muted", styles.panelFacts)}>{t("expenses.creditCard.lineRow.refund.partHint")}</p> : null}
          {listed.length > 0 ? (
            <ul role="list" aria-label={t("expenses.creditCard.lineRow.refund.pickAria")} className={cn(styles.refundCandidates, styles.refundListed)}>
              {listed.map((c) => (
                <li key={c.flow_id}>{purchaseRow(c, false)}</li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t("expenses.creditCard.lineRow.refund.empty")}</p>
          )}
          {data.more ? <p className={cn("muted", styles.panelFacts)}>{t("expenses.creditCard.lineRow.refund.more")}</p> : null}
        </ExpenseLinesUnitScope>
      ) : null}
      {!typed.ok ? <span className={cn("error", styles.refundError)} role="alert">{typed.message}</span> : null}
      <div className={styles.panelBigGroup} data-form-actions="">
        <Button
          size="sm"
          disabled={busy || edited == null || !typed.ok || choices.length === 0}
          onClick={() => {
            if (typed.ok) onSave(typed.purchases);
          }}
        >
          {t("expenses.creditCard.lineRow.refund.save")}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
          {t("expenses.creditCard.lineRow.refund.close")}
        </Button>
      </div>
    </div>
  );
}

function ExpenseLineRow({
  line: ln,
  categories,
  bigGroups,
  showCategoryControls,
  showBigGroupControls,
  selectable,
  actions,
  expanded,
  onToggleExpanded,
  date,
  flow,
  hideOrigin = false,
  hideDate = false,
}: {
  line: FlowCcExpenseLineRow;
  categories: readonly CcExpenseCategoryDto[];
  bigGroups: readonly CcExpenseBigGroupDto[];
  showCategoryControls: boolean;
  showBigGroupControls: boolean;
  selectable: boolean;
  actions: RowActions;
  expanded: boolean;
  onToggleExpanded: () => void;
  /** The date the row shows instead of the line's purchase date (a list ordered by another day). */
  date?: string;
  /** The row's stated direction (direction icon, unsigned amount, refund / annulment tag). */
  flow?: ExpenseRowFlow;
  /** No origin cell (and so no bulk-select checkbox). */
  hideOrigin?: boolean;
  /** No date cell (a list grouped under day headers). */
  hideDate?: boolean;
}) {
  const { t } = useTranslation();
  const selection = useCreditCardExpenseLinesSelection();
  const linkLabel = useExpenseVendorLinkLabel(ln);
  const originLabel = useExpenseOriginLabel();
  // The one tool of the panel whose controls are open under the toolbar.
  const [openTool, setOpenTool] = useState<"group" | "cuotas" | "refund" | "annul" | null>(null);
  // Kept by the row: an instant update can take away the control that asked, and a failure brings it back.
  const cuotasFailure = useActionError();
  const refundFailure = useActionError();
  const toggleTool = (tool: NonNullable<typeof openTool>) => setOpenTool((cur) => (cur === tool ? null : tool));
  // A payslip deduction's category is the deduction's own: no picker, no bulk select, no group.
  // A linked refund reads its purchase's category and group.
  const fixedCategory = ln.source === "payslip" || ln.category_from_purchase === true;
  const canSelect = !hideOrigin && selectable && selection != null && !fixedCategory && !ln.annulment;
  const selected = canSelect && selection.isSelected(ln);

  // What the row may do is the server's call (`can_*`, `expenseLineShapes.ts`); the demo keeps
  // deletions closed on top of it.
  const canDelete = !DEMO_EDITS_LIMITED && ln.can_delete === true;
  const { annulled, annulment } = ln;
  // A pasted / fed charge may be marked annulled by the bank (a line in cuotas too, its plan undone in
  // the same write: the server's call, `can_annul`); its mark, when the user's, undone.
  const canAnnul = !DEMO_EDITS_LIMITED && ln.can_annul === true;
  const canUndoAnnul = !DEMO_EDITS_LIMITED && annulled?.basis === "manual";
  const canMakeInstallment = ln.can_make_installment === true;
  const canEditInstallment = ln.can_edit_installment === true;
  const canEditPieces = ln.can_edit_pieces === true;
  const hasPieces = ln.piece_seq != null || ln.pieces_remainder === true;
  const canEditManual = actions.onEditManual != null && ln.source === "manual" && ln.statement_line_id > 0;
  const showNoteInput =
    !DEMO_EDITS_LIMITED &&
    Boolean(ln.purchase_key) &&
    (ln.source === "cc" || (actions.enableCheckingNotes && ln.source === "checking"));
  const noteStatementLineId =
    ln.statement_line_id > 0 ? ln.statement_line_id : ln.category_statement_line_id ?? undefined;
  // The demo leaves branch picks closed (they write a catalog row every visitor would see).
  const branchChoices = DEMO_EDITS_LIMITED ? null : ln.branch_choices;
  const canLinkRefund = !DEMO_EDITS_LIMITED && ln.can_link_refund === true;
  // A suggested purchase waits on one confirm.
  // A purchase the feed tagged as in cuotas asks for its count only where it can be answered.
  const needsAction =
    (ln.cuota_purchase_kind != null && canMakeInstallment) ||
    branchChoices != null ||
    (canLinkRefund && (ln.refund_suggestion != null || ln.refund_link_broken === true));
  // A big group shows on the row once set; until then its picker lives in the row's extras.
  const canBigGroup = showBigGroupControls && Boolean(ln.purchase_key) && !fixedCategory;
  const bigGroupOnRow = canBigGroup && ln.big_group_slug != null;
  const bigGroupInPanel = canBigGroup && ln.big_group_slug == null;
  const hasPanel =
    linkLabel != null ||
    showNoteInput ||
    bigGroupInPanel ||
    hasPieces ||
    needsAction ||
    canEditPieces ||
    canEditManual ||
    canMakeInstallment ||
    canEditInstallment ||
    canAnnul ||
    canUndoAnnul ||
    canLinkRefund ||
    canDelete;
  const merchant = shownNameText(ln.name);
  const unit = useLinesUnit();
  const category = categories.find((c) => c.slug === (showCategoryControls && !fixedCategory ? lineCategorySlug(ln) : ln.category_slug));
  const categoryName = annulment
    ? null
    : category
      ? ccExpenseCategoryPathLabel(category)
      : t("expenses.creditCard.categories.unclassified");
  // A refund that waits on a confirm, or whose purchase is gone, shows on top; else it is a tool.
  const refundAsks = canLinkRefund && (ln.refund_suggestion != null || ln.refund_link_broken === true);
  // A credit the user already linked shows its link in the panel at once: it waits on nothing, so it
  // is neither a strip nor a badge, and it needs no tool.
  const refundLinked = canLinkRefund && !refundAsks && (ln.refund_purchases != null || ln.refund_links_paused === true);
  const refundTool = canLinkRefund && !refundAsks && !refundLinked;
  // A purchase the feed tagged as in cuotas asks for its count on top; any other is a tool.
  const cuotasTool = (canMakeInstallment && !ln.cuota_purchase_kind) || canEditInstallment;
  const hasTools =
    bigGroupInPanel || cuotasTool || canEditPieces || refundTool || canAnnul || canUndoAnnul || canEditManual || canDelete;
  // A refund counted in its purchase's month says when the money came; its purchase, that it came back.
  const refundBadge = ln.refund_part
    ? t("expenses.creditCard.lineRow.refund.received", { date: ln.refund_part.received_on })
    : ln.refunded
      ? refundedText(ln.refunded, t)
      : null;
  // Read-only facts, one quiet line: where the line came from, the bank's own text, its piece state.
  const facts = [
    originLabel(ln.origin),
    ...(ln.name_detail?.bank_text ? [ln.name_detail.bank_text] : []),
    ...(hasPieces
      ? [ln.piece_seq != null ? t("expenses.creditCard.pieces.pieceBadge") : t("expenses.creditCard.pieces.remainderBadge")]
      : []),
  ];

  const RowTag = useContext(RowWrappedContext) ? "div" : "li";
  return (
    <RowTag
      data-select-row=""
      className={cn(
        styles.row,
        hideOrigin && (hideDate ? styles.rowBare : styles.rowNoOrigin),
        flow && !hideOrigin && styles.rowWithDirection,
        selected && styles.rowSelected,
        canSelect && styles.rowSelectable,
        hasPanel && styles.rowOpens
      )}
      onClick={hasPanel ? rowToggleClick(onToggleExpanded, expanded) : undefined}
      data-row-click={hasPanel ? "" : undefined}
      data-lit={selected ? "" : undefined}
    >
      {hideOrigin ? null : (
      <div className={styles.origin}>
        <span className={styles.originIcon}>
          <ExpenseOriginIcon
            origin={ln.origin}
            notice={needsAction ? t("expenses.creditCard.lineRow.needsAction") : undefined}
          />
        </span>
        {canSelect ? (
          <input
            type="checkbox"
            className={styles.select}
            checked={selected}
            aria-label={t("expenses.creditCard.selectRowAria", { merchant })}
            onChange={() => selection.toggleLine(ln)}
          />
        ) : null}
        {/* Beside the icon, not in it: the dot stays while the checkbox takes the icon's place. */}
        {needsAction ? <NeedsActionDot /> : null}
      </div>
      )}
      {flow && !hideOrigin ? <MoneyDirectionIcon flow={flow} /> : null}
      {hideDate ? null : <div className={cn("mono", "muted", styles.date)}>{date ?? lineDate(ln)}</div>}
      <div className={styles.pills}>
        {bigGroupOnRow ? (
          <ExpenseBigGroupPicker purchaseKey={ln.purchase_key} value={ln.big_group_slug} groups={bigGroups} />
        ) : null}
        {annulled ? (
          <Pill
            // A status, not a category: a theme that draws swatches gives it none.
            data-swatch={undefined}
            size="small"
            label={t("expenses.creditCard.lineRow.annulled.badge", { date: annulled.annulled_on })}
            backgroundColor={seriesColor("neutral", "#6b7280")}
          />
        ) : null}
        {refundBadge ? (
          <Pill data-swatch={undefined} size="small" label={refundBadge} backgroundColor={seriesColor("neutral", "#6b7280")} />
        ) : null}
        {flow?.credit_kind ? (
          <CreditKindTag kind={flow.credit_kind} />
        ) : annulment ? (
          <Pill data-swatch={undefined} size="small" label={t("expenses.creditCard.lineRow.annulled.annulmentBadge")} backgroundColor={seriesColor("neutral", "#6b7280")} />
        ) : null}
        {showCategoryControls && !fixedCategory && !annulment ? (
          <ExpenseLineCategoryPicker line={ln} categories={categories} />
        ) : (
          <FixedCategoryPill line={ln} categories={categories} />
        )}
      </div>
      <ExpenseVendorLabel source={ln} note={ln.purchase_notes} className={styles.vendor} />
      <div className={styles.amountCell}>
        <LineAmount line={ln} direction={flow?.direction} />
      </div>
      <div className={styles.more}>
        {hasPanel ? (
          <ExpenseRowMoreButton
            expanded={expanded}
            needsAction={needsAction && hideOrigin}
            ariaLabel={t("expenses.creditCard.lineRow.moreAria", { merchant })}
            needsActionTitle={t("expenses.creditCard.lineRow.needsAction")}
            onClick={onToggleExpanded}
            quiet
          />
        ) : null}
      </div>
      {hasPanel && expanded ? (
        <div className={styles.panel} data-row-detail="" data-tool-panel="">
          <RowCopyLine
            parts={[
              date ?? lineDate(ln),
              merchant,
              lineAmountText(ln, unit, flow?.direction),
              flow?.credit_kind
                ? t(`dashboard.latestMovements.creditKind.${flow.credit_kind}`)
                : annulment
                  ? t("expenses.creditCard.lineRow.annulled.annulmentBadge")
                  : null,
              categoryName,
              annulled ? t("expenses.creditCard.lineRow.annulled.badge", { date: annulled.annulled_on }) : null,
              refundBadge,
              originLabel(ln.origin),
              bigGroups.find((g) => g.slug === ln.big_group_slug)?.label,
              lineCuotaText(ln),
            ]}
          />
          {/* What waits on the user comes first. */}
          {refundAsks ? (
            <div className={styles.panelAsk}>
              <RefundLinkControl line={ln} failure={refundFailure} />
            </div>
          ) : null}
          {ln.cuota_purchase_kind && canMakeInstallment ? (
            <div className={cn(styles.panelAsk, styles.panelBadges)}>
              <Pill size="small" label={t("expenses.creditCard.cuotaPurchasePendingBadge")} backgroundColor={seriesColor("billed-installments", "#92400e")} />
              <span className="muted">{t(`expenses.creditCard.cuotaPurchasePendingHint.${ln.cuota_purchase_kind}`)}</span>
              <LineCuotasControl line={ln} failure={cuotasFailure} />
            </div>
          ) : null}
          {branchChoices ? (
            <div className={styles.panelAsk}>
              <BranchChoice choices={branchChoices} />
            </div>
          ) : null}
          {showNoteInput ? (
            <label className={styles.panelNote}>
              <span className={styles.panelFieldLabel}>{t("expenses.creditCard.lineRow.tools.note")}</span>
              <ExpensePurchaseNoteInput
                accountId={ln.account_id}
                purchaseKey={ln.purchase_key}
                statementLineId={noteStatementLineId}
                value={ln.purchase_notes ?? ""}
              />
            </label>
          ) : null}
          {hasTools ? (
            <div className={styles.toolbar} role="toolbar" aria-label={t("expenses.creditCard.lineRow.tools.aria")}>
              {bigGroupInPanel ? (
                <ToolButton
                  icon={<FolderIcon size={14} />}
                  label={t("expenses.creditCard.lineRow.tools.group")}
                  active={openTool === "group"}
                  onClick={() => toggleTool("group")}
                />
              ) : null}
              {cuotasTool ? (
                <ToolButton
                  icon={<CalendarIcon size={14} />}
                  label={t("expenses.creditCard.lineRow.tools.cuotas")}
                  active={openTool === "cuotas"}
                  onClick={() => toggleTool("cuotas")}
                />
              ) : null}
              {canEditPieces ? (
                <ToolButton
                  icon={<SplitIcon size={14} />}
                  label={hasPieces ? t("expenses.creditCard.pieces.actionEdit") : t("expenses.creditCard.pieces.action")}
                  onClick={() => actions.onEditPieces(ln)}
                />
              ) : null}
              {refundTool ? (
                <ToolButton
                  icon={<ReturnArrowIcon size={14} />}
                  label={t("expenses.creditCard.lineRow.tools.refund")}
                  active={openTool === "refund"}
                  onClick={() => toggleTool("refund")}
                />
              ) : null}
              {canAnnul ? (
                <ToolButton
                  icon={<BanIcon size={14} />}
                  label={t("expenses.creditCard.lineRow.tools.annul")}
                  active={openTool === "annul"}
                  onClick={() => toggleTool("annul")}
                />
              ) : null}
              {canUndoAnnul && annulled ? <UndoAnnulmentButton line={ln} annulId={annulled.annulled_purchase_id} /> : null}
              {canEditManual ? (
                <ToolButton
                  icon={<PencilIcon size={14} />}
                  label={t("expenses.creditCard.manualExpense.edit")}
                  onClick={() => actions.onEditManual?.(ln)}
                />
              ) : null}
              {canDelete ? (
                <span className={styles.toolbarEnd}>
                  <DeleteLineButton line={ln} />
                </span>
              ) : null}
            </div>
          ) : null}
          {/* The open tool's controls, in place under the toolbar. */}
          {openTool === "group" && bigGroupInPanel ? (
            <div className={styles.drawer}>
              <div className={styles.panelBigGroup}>
                <span className="muted">{t("expenses.creditCard.lineRow.bigGroupLabel")}</span>
                <ExpenseBigGroupPicker purchaseKey={ln.purchase_key} value={null} groups={bigGroups} />
              </div>
            </div>
          ) : null}
          {openTool === "cuotas" && cuotasTool ? (
            <div className={styles.drawer}>
              {/* A plan with no card line of its own (typed by hand) is edited by its id; any other purchase by its line. */}
              {canEditInstallment && ln.statement_line_id < 0 ? (
                <PlanCuotasControls line={ln} />
              ) : (
                <LineCuotasControl line={ln} failure={cuotasFailure} onCancel={() => setOpenTool(null)} />
              )}
            </div>
          ) : null}
          {openTool === "refund" && refundTool ? (
            <div className={styles.drawer}>
              <RefundLinkControl line={ln} failure={refundFailure} />
            </div>
          ) : null}
          {openTool === "annul" && canAnnul ? (
            <div className={styles.drawer}>
              <AnnulPurchaseControl line={ln} onCancel={() => setOpenTool(null)} />
            </div>
          ) : null}
          {refundLinked ? <RefundLinkControl line={ln} failure={refundFailure} /> : null}
          {linkLabel ? <ExpenseVendorPanelLink linkLabel={linkLabel} /> : null}
          <p className={styles.panelFacts}>
            <Joined parts={facts} />
          </p>
        </div>
      ) : null}
    </RowTag>
  );
}

/** A cut branch that could be several places: one button per place; the pick names every such row. */
function BranchChoice({ choices }: { choices: { key: string; options: string[] } }) {
  const { t } = useTranslation();
  const pick = usePostVendorBranchChoiceMutation();
  return (
    <div className={styles.panelBigGroup}>
      <Tooltip content={t("expenses.creditCard.lineRow.branchChoiceHint")}>
        <span className="muted">{t("expenses.creditCard.lineRow.branchChoiceLabel")}</span>
      </Tooltip>
      {choices.options.map((option) => (
        <Button
          key={option}
          variant="ghost"
          size="sm"
          disabled={pick.isPending}
          onClick={() => pick.mutate({ key: choices.key, display: option })}
        >
          {option}
        </Button>
      ))}
    </div>
  );
}

function SortButton({
  sortKey,
  label,
  sort,
  onSort,
}: {
  sortKey: SortKey;
  label: string;
  sort: SortState;
  onSort: (key: SortKey) => void;
}) {
  const { t } = useTranslation();
  const active = sort?.key === sortKey;
  return (
    <button
      type="button"
      className={cn(styles.sortButton, active && styles.sortButtonActive)}
      aria-label={t("expenses.creditCard.lineRow.sortAria", { column: label })}
      aria-pressed={active}
      onClick={() => onSort(sortKey)}
    >
      {label}
      {active ? (
        <span data-sort-arrow={sort.direction} aria-hidden>
          {sort.direction === "asc" ? " ▲" : " ▼"}
        </span>
      ) : null}
    </button>
  );
}

/**
 * A row of the list that is not an expense line (an income credit on the home «Últimos
 * movimientos»): the same grid and cells — origin icon, date, pills, vendor, amount —, opening its
 * panel (if any) on a click like an expense row.
 */
export function ExpenseListStaticRow({
  origin,
  date,
  pills,
  vendor,
  amount,
  flow,
  panel,
  copy,
  moreAriaLabel,
}: {
  origin: ReactNode;
  date: string;
  pills: ReactNode;
  /** The vendor cell: an `ExpenseVendorLabel` with `className={expenseListVendorClassName}`. */
  vendor: ReactNode;
  amount: ReactNode;
  /** The row's stated direction: its icon under the origin icon (the amount is the caller's node). */
  flow?: ExpenseRowFlow;
  /** The row's extras, opened by a click on the row (none: the row does not open). */
  panel?: ReactNode;
  /** With a `panel`: the row's values, its first line (`RowCopyLine`). */
  copy?: RowCopyParts;
  moreAriaLabel?: string;
}) {
  if (panel != null && copy == null) throw new Error("ExpenseListStaticRow: a row that opens needs its `copy` parts");
  const [expanded, setExpanded] = useState(false);
  const RowTag = useContext(RowWrappedContext) ? "div" : "li";
  const toggle = () => setExpanded((e) => !e);
  return (
    <RowTag
      data-select-row=""
      className={cn(styles.row, flow && styles.rowWithDirection, panel != null && styles.rowOpens)}
      onClick={panel != null ? rowToggleClick(toggle, expanded) : undefined}
      data-row-click={panel != null ? "" : undefined}
    >
      <div className={styles.origin}>
        <span className={styles.originIcon}>{origin}</span>
      </div>
      {flow ? <MoneyDirectionIcon flow={flow} /> : null}
      <div className={cn("mono", "muted", styles.date)}>{date}</div>
      <div className={styles.pills}>{pills}</div>
      {vendor}
      <div className={styles.amountCell}>
        <span className={cn("mono", styles.amount)}>{amount}</span>
      </div>
      <div className={styles.more}>
        {panel != null ? (
          <ExpenseRowMoreButton
            expanded={expanded}
            ariaLabel={moreAriaLabel ?? ""}
            onClick={toggle}
            quiet
          />
        ) : null}
      </div>
      {panel != null && expanded ? (
        <div className={styles.panel} data-row-detail="" data-tool-panel="">
          <RowCopyLine parts={copy!} />
          {panel}
        </div>
      ) : null}
    </RowTag>
  );
}

/** A blank row with a row's parts (two text lines, an unseen pill, the origin box), so it is a row's height. */
function LoadingRow() {
  return (
    <li className={styles.row} aria-hidden="true">
      <div className={styles.origin} />
      <div className={cn("mono", "muted", styles.date)}>{"\u00a0"}</div>
      <div className={cn(styles.pills, styles.loadingPills)}>
        <Pill size="small" label={"\u00a0"} />
      </div>
      <div className={styles.vendor}>
        <span>{"\u00a0"}</span>
      </div>
      <div className={styles.amountCell}>
        <span className={cn("mono", styles.amount)}>{"\u00a0"}</span>
      </div>
    </li>
  );
}

/** The cell class a static row's vendor label takes (the expense rows' vendor styling). */
export const expenseListVendorClassName = styles.vendor;

/** The ⋯ panel's layout pieces, for other rows that open the same panel (the card plans' rows). */
export const expenseRowPanelClasses = {
  panelNote: styles.panelNote,
  panelFieldLabel: styles.panelFieldLabel,
  toolbar: styles.toolbar,
  toolbarEnd: styles.toolbarEnd,
  drawer: styles.drawer,
  panelFacts: styles.panelFacts,
} as const;

/**
 * One row of a list given in its own order (`items`): an expense line, drawn as the Expenses page
 * draws it with `on` as its date, or a row of another kind (`ExpenseListStaticRow`).
 */
export type ExpenseListItem =
  | { kind: "expense"; on?: string; line: FlowCcExpenseLineRow; flow?: ExpenseRowFlow; arrivalKey?: string }
  | { kind: "custom"; key: string; node: ReactNode; arrivalKey?: string };

/**
 * What makes a row "the same row" for the arrival animation: the server's arrival key (the row's
 * flow, which a re-import or a cartola replacing the daily row keeps), else the row key.
 */
function arrivalKeyOf(item: ExpenseListItem): string {
  return item.arrivalKey ?? (item.kind === "custom" ? item.key : expenseLineRowKey(item.line));
}

const NO_LINES: readonly FlowCcExpenseLineRow[] = [];
const NO_BIG_GROUPS: readonly CcExpenseBigGroupDto[] = [];

/**
 * Expense lines as a responsive list: one row per line — origin icon, date and the category pill
 * (+ the big group's once set) on top, the merchant (+ note, ⓘ linked details) and the amount
 * (installment detail in superscript) below; the ⋯ button opens the row's extras (big group while
 * unset, note editor, pieces, installments, delete), with a red badge when the line waits on the user. The header is a set of
 * sort buttons (date, category, amount) that sort and reverse the rows. Same rendering at every
 * width; narrow containers stack the pills under the merchant.
 */
export function CreditCardExpenseLinesTable({
  lines = NO_LINES,
  items,
  categories,
  emptyLabel,
  showCategoryControls = true,
  showBigGroupControls = false,
  bigGroups = NO_BIG_GROUPS,
  collapsedVisibleRows,
  showMoreLabel,
  showLessLabel,
  onEditManual,
  enableCheckingNotes = false,
  hideHeader = false,
  hideOrigin = false,
  hideDate = false,
  defaultSort = null,
  dateOf,
  loading,
  loadingRows = 0,
  animateArrivals = false,
  onRowsArrived,
  unit: unitProp,
}: {
  lines?: readonly FlowCcExpenseLineRow[];
  /**
   * The rows in their own order, expense lines and rows of other kinds interleaved; replaces
   * `lines` (no sort header, no sorting).
   */
  items?: readonly ExpenseListItem[];
  categories: readonly CcExpenseCategoryDto[];
  emptyLabel: string;
  showCategoryControls?: boolean;
  showBigGroupControls?: boolean;
  bigGroups?: readonly CcExpenseBigGroupDto[];
  collapsedVisibleRows?: number;
  showMoreLabel?: string;
  showLessLabel?: string;
  /** Edit or delete a manual expense line (row extras). */
  onEditManual?: (line: FlowCcExpenseLineRow) => void;
  /** Show note inputs for cuenta corriente (checking) rows — expenses tab only. */
  enableCheckingNotes?: boolean;
  /** No sort header: the rows keep the order they come in (a short list such as «Últimos gastos»). */
  hideHeader?: boolean;
  /** Rows without the origin icon (and without bulk selection). */
  hideOrigin?: boolean;
  /** Rows without their date (a list of one day). */
  hideDate?: boolean;
  /** The sort the list starts in (its header shows it); none keeps the incoming order. */
  defaultSort?: ExpenseLinesSort | null;
  /** The day a row shows and the date sort reads, when not the line's purchase date. */
  dateOf?: (line: FlowCcExpenseLineRow) => string;
  /** Lines still loading: the header renders with no rows (not the empty label), dimmed. */
  loading?: boolean;
  /**
   * While loading with no rows, draw this many blank rows of a row's height: a list whose length is
   * known (the phone dashboard's fixed count) keeps its height, so nothing below it moves when the
   * rows arrive.
   */
  loadingRows?: number;
  /**
   * A row whose key was not shown before fades in with a tint and the rows below slide down on
   * desktop (`items` only; first data and value-only refetches animate nothing).
   */
  animateArrivals?: boolean;
  /** Told once per batch of arrivals (with `animateArrivals`). */
  onRowsArrived?: () => void;
  /**
   * The unit the lines were requested in (the shown payload's `unit`, never the picker's); rows
   * below read it. Null only while there are no lines (nothing shown yet).
   */
  unit: string | null;
}) {
  const { t, i18n } = useTranslation();
  const [arrival, setArrival] = useState<{ keys: string; seen: ReadonlySet<string> | null; arrived: ReadonlySet<string> }>({
    keys: "",
    seen: null,
    arrived: new Set(),
  });
  const keysSignature = (items ?? []).map(arrivalKeyOf).join("\n");
  // Adjusting state while rendering: the arrivals are the keys this list has never shown, kept for the render that commits them.
  if (keysSignature !== arrival.keys) {
    const next = nextSeenKeys(arrival.seen, keysSignature === "" ? [] : keysSignature.split("\n"));
    setArrival({ keys: keysSignature, seen: next.seen, arrived: next.arrived });
  }
  const arrivedKeys = arrival.arrived;
  const listRef = useRowArrivalAnimation(animateArrivals && items != null ? arrivedKeys : null);
  // Once per batch: `arrivedKeys` is a new set only when the list's keys change.
  const tellArrivals = useEffectEvent(() => onRowsArrived?.());
  useEffect(() => {
    if (animateArrivals && arrivedKeys.size > 0) tellArrivals();
  }, [animateArrivals, arrivedKeys]);
  const selection = useCreditCardExpenseLinesSelection();
  const [sort, setSort] = useState<SortState>(defaultSort);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [showAll, setShowAll] = useState(false);
  // «Desglosar» lives in the row on every surface: the table mounts the pieces dialog once.
  const [piecesLine, setPiecesLine] = useState<FlowCcExpenseLineRow | null>(null);

  const categoryLabelBySlug = useMemo(
    () => new Map(categories.map((c) => [c.slug, ccExpenseCategoryPathLabel(c)])),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- i18n.language: the labels translate at render (no cached t()).
    [categories, i18n.language]
  );
  const unit = unitProp;
  const rowCount = items != null ? items.length : lines.length;
  if (rowCount > 0 && unit == null) throw new Error("CreditCardExpenseLinesTable: lines drawn without the unit they were requested in");
  const sorted = useMemo(
    () =>
      // No unit only with no lines (checked above): nothing to sort.
      unit == null
        ? lines
        : sortLines(lines, sort, unit, (ln) => {
            const slug = lineCategorySlug(ln);
            return slug ? (categoryLabelBySlug.get(slug) ?? slug) : null;
          }, dateOf),
    [categoryLabelBySlug, lines, sort, unit, dateOf]
  );

  if (rowCount === 0 && !loading) {
    return <p className="muted" style={{ margin: 0 }}>{emptyLabel}</p>;
  }

  const onSort = (key: SortKey) =>
    setSort((prev) =>
      prev?.key === key
        ? { key, direction: prev.direction === "desc" ? "asc" : "desc" }
        : { key, direction: "desc" }
    );
  const toggleExpanded = (key: string) =>
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const limit = collapsedVisibleRows != null && collapsedVisibleRows > 0 ? collapsedVisibleRows : null;
  const hidden = limit != null ? Math.max(0, sorted.length - limit) : 0;
  const visible = hidden > 0 && !showAll ? sorted.slice(0, limit ?? undefined) : sorted;
  const actions: RowActions = {
    onEditPieces: setPiecesLine,
    onEditManual,
    enableCheckingNotes,
  };
  const anySelected = selection != null && selection.selectedKeys.size > 0;

  return (
    <LinesUnitContext.Provider value={unit}>
    <div className={cn(styles.wrap, loading && loadableClass(true))}>
      <div
        data-select-list=""
        className={cn(
          styles.list,
          anySelected && styles.listHasSelection
        )}
      >
        {hideHeader || items != null ? null : (
        <div className={cn(styles.header, hideOrigin && styles.headerNoOrigin)} data-list-head={hideOrigin ? "sort-flush" : "sort"}>
          <SortButton sortKey="date" label={t("expenses.creditCard.lineRow.sortDate")} sort={sort} onSort={onSort} />
          <span className={styles.headerRight}>
            <SortButton
              sortKey="category"
              label={t("expenses.creditCard.lineRow.sortCategory")}
              sort={sort}
              onSort={onSort}
            />
            <SortButton
              sortKey="amount"
              label={t("expenses.creditCard.lineRow.sortAmount")}
              sort={sort}
              onSort={onSort}
            />
          </span>
        </div>
        )}
        <ul role="list" ref={listRef}>
          {loading && rowCount === 0
            ? Array.from({ length: loadingRows }, (_, i) => <LoadingRow key={`loading-${i}`} />)
            : null}
          {(items ?? visible.map((line): ExpenseListItem => ({ kind: "expense", line }))).map((item) => {
            const rowKey = item.kind === "custom" ? item.key : expenseLineRowKey(item.line);
            const wrap = (node: ReactNode) =>
              animateArrivals && items != null ? (
                <li
                  key={rowKey}
                  className={styles.arrivalRow}
                  data-arrival-key={arrivalKeyOf(item)}
                >
                  <RowWrappedContext value>{node}</RowWrappedContext>
                </li>
              ) : (
                <Fragment key={rowKey}>{node}</Fragment>
              );
            if (item.kind === "custom") return wrap(item.node);
            const ln = item.line;
            const key = rowKey;
            return wrap(
              <ExpenseLineRow
                line={ln}
                date={item.on ?? dateOf?.(ln)}
                flow={item.flow}
                categories={categories}
                bigGroups={bigGroups}
                showCategoryControls={showCategoryControls}
                showBigGroupControls={showBigGroupControls}
                selectable={showCategoryControls}
                actions={actions}
                expanded={expandedKeys.has(key)}
                onToggleExpanded={() => toggleExpanded(key)}
                hideOrigin={hideOrigin}
                hideDate={hideDate}
              />
            );
          })}
        </ul>
      </div>
      <ExpenseLinePiecesDialog line={piecesLine} categories={categories} onClose={() => setPiecesLine(null)} />
      {hidden > 0 ? (
        <Button variant="ghost" onClick={() => setShowAll((s) => !s)}>
          {showAll
            ? (showLessLabel ?? t("table.showLess"))
            : (showMoreLabel ?? t("table.showMoreRows", { count: hidden }))}
        </Button>
      ) : null}
    </div>
    </LinesUnitContext.Provider>
  );
}
