import { cn } from "../../cn";
import { useTranslation } from "../../i18n";
import { Pill } from "../ui/Pill";
import { Tooltip } from "../ui/Tooltip";
import styles from "./FlowRows.module.css";

/** One movement as the list draws it (every string already formatted). */
export type FlowRowItem = {
  key: string;
  date: string;
  type: string;
  /** The accounts cell: names either side of the arrow; null when the page or the outside world is that side. */
  accounts: FlowAccountsCell;
  amount: string;
  /** Units moved («12,4 acciones»): their own column on a units list (`unitsColumn`), else drawn small after the amount. */
  units: string | null;
  /** The text shown (the server's `name`, worded). */
  note: string | null;
  /** The stored note, in the tooltip, when it is not the text shown. */
  noteTitle: string | null;
};

export type FlowAccountsCell = { left: string | null; arrow: "→" | "←" | null; right: string | null };

/**
 * What the accounts cell reads. On an account's page (`account`) the page's account is not
 * named: the arrow says whether money left (→) or arrived (←), then the other account when
 * there is one. On a group or the dashboard (`group`) it always reads origin → target: a
 * transfer from → to (shown once when both are on the page), money arriving from outside
 * «→ account», money leaving «account →». A movement a person linked to one of another account names it as a transfer does.
 */
export function flowAccountsCell(
  mode: "account" | "group",
  row: {
    account_name: string;
    from_account_name: string | null;
    to_account_name: string | null;
    counterpart_account_name: string | null;
    linked_account_name: string | null;
    money_direction: "in" | "out" | null;
  }
): FlowAccountsCell {
  if (row.money_direction == null) return { left: mode === "group" ? row.account_name : null, arrow: null, right: null };
  if (mode === "account") {
    return { left: null, arrow: row.money_direction === "out" ? "→" : "←", right: row.counterpart_account_name ?? row.linked_account_name };
  }
  if (row.from_account_name != null && row.to_account_name != null) {
    return { left: row.from_account_name, arrow: "→", right: row.to_account_name };
  }
  return row.money_direction === "in"
    ? { left: row.linked_account_name, arrow: "→", right: row.account_name }
    : { left: row.account_name, arrow: "→", right: row.linked_account_name };
}

/**
 * The flows list, one rendering at every width (no desktop table beside mobile cards), styled
 * like the detalle and expense rows. While every row fits on one line the rows share the list's
 * columns (a subgrid of it) under a header line: date, type, accounts (`flowAccountsCell`),
 * amount, units (an account page whose account holds units: `unitsColumn`), note. Below the
 * list's breakpoint (a container query on its frame, wider for a list that names both accounts:
 * `FlowRows.module.css`) a row is three lines: date and type with the amount (and the units)
 * on the right; the accounts; the note.
 */
export function FlowRows({
  rows,
  accountsLabel,
  emptyMessage,
  bothAccounts,
  unitsColumn = false,
  unitsLabel,
  placeholderRows = 0,
}: {
  rows: readonly FlowRowItem[];
  /** The rows name both accounts (a group's list): they need more room before wrapping. */
  bothAccounts: boolean;
  /**
   * The units moved are a column of their own (right-aligned, quiet) instead of a superscript on
   * the amount: an account's list whose account holds units (the page knows its `unitsKind`).
   */
  unitsColumn?: boolean;
  /** The units column's header («Cuotas» on a fund); default «Unidades». */
  unitsLabel?: string;
  /** Header of the accounts column («Cuentas» with the row's account shown, «Cuenta contraparte» without). */
  accountsLabel: string;
  /** Shown when there are no rows; null while loading. */
  emptyMessage: string | null;
  /**
   * Blank rows to draw while there are no rows yet (one page while loading): each has a real
   * row's cells, so the list takes its loaded height and nothing below it moves when data lands.
   */
  placeholderRows?: number;
}) {
  const { t } = useTranslation();
  return (
    <div className={bothAccounts ? styles.frameWide : unitsColumn ? styles.frameUnits : styles.frameNarrow}>
      <ul role="list" data-select-list="" className={cn(styles.list, unitsColumn && styles.listUnits)}>
        <li className={styles.header} data-list-head="" aria-hidden="true">
          <span>{t("accountDetail.flowDateColumn")}</span>
          <span>{t("accountDetail.flowTypeColumn")}</span>
          <span>{accountsLabel}</span>
          <span className={styles.headerAmount}>{t("accountDetail.flowAmountColumn")}</span>
          {unitsColumn ? <span className={styles.headerAmount}>{unitsLabel ?? t("accountDetail.flowUnitsColumn")}</span> : null}
          <span>{t("accountDetail.flowNoteColumn")}</span>
        </li>
        {rows.length === 0 && emptyMessage ? (
          <li className={cn("muted", styles.empty)}>{emptyMessage}</li>
        ) : null}
        {rows.length === 0
          ? Array.from({ length: placeholderRows }, (_, i) => (
              <li key={`placeholder-${i}`} aria-hidden="true" className={styles.row}>
                <span className={cn("mono", styles.date)}>{"\u00a0"}</span>
                <span className={styles.type}>
                  <Pill size="small" uppercase={false} label={"\u00a0"} backgroundColor="transparent" textColor="transparent" />
                </span>
                <span className={styles.accounts}>{"\u00a0"}</span>
                <span className={cn("mono", styles.amount)}>{"\u00a0"}</span>
                {unitsColumn ? <span className={cn("mono", styles.unitsCell)}>{"\u00a0"}</span> : null}
                <span className={styles.note}>{"\u00a0"}</span>
              </li>
            ))
          : null}
        {rows.map((row) => (
          <li key={row.key} className={styles.row}>
            <span className={cn("mono", styles.date)}>{row.date}</span>
            <span className={styles.type}>
              <Pill
                size="small"
                uppercase={false}
                label={row.type}
                backgroundColor="var(--surface2)"
                textColor="var(--text)"
              />
            </span>
            <span className={styles.accounts}>
              <FlowAccounts cell={row.accounts} />
            </span>
            <span className={cn("mono", styles.amount)}>
              {row.amount}
              {row.units && !unitsColumn ? (
                <Tooltip content={unitsLabel ?? t("accountDetail.flowUnitsColumn")}>
                  <sup className={styles.units}>{row.units}</sup>
                </Tooltip>
              ) : null}
            </span>
            {unitsColumn ? (
              <Tooltip content={unitsLabel ?? t("accountDetail.flowUnitsColumn")}>
                <span className={cn("mono", styles.unitsCell)}>{row.units}</span>
              </Tooltip>
            ) : null}
            <span className={cn("muted", styles.note)} title={row.noteTitle ?? row.note ?? undefined}>
              {row.note}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The two sides of the accounts cell and the arrow between them; an unnamed side is left out, and
 * with neither named nothing is drawn (the amount's sign already says which way the money went).
 */
function FlowAccounts({ cell }: { cell: FlowAccountsCell }) {
  if (!cell.left && !cell.right) return null;
  return (
    <>
      {cell.left ? (
        <span className={styles.accountName} title={cell.left}>
          {cell.left}
        </span>
      ) : null}
      {cell.arrow ? (
        <span className={styles.arrow} aria-hidden="true" data-glyph={cell.arrow === "\u2190" ? "left" : "right"}>
          {cell.arrow}
        </span>
      ) : null}
      {cell.right ? (
        <span className={styles.accountName} title={cell.right}>
          {cell.right}
        </span>
      ) : null}
    </>
  );
}
