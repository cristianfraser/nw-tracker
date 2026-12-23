import { memo, type ComponentType, type CSSProperties } from "react";
import { useStructuralValue } from "../../useStructuralValue";
import type { IconProps } from "../icons/iconProps";
import { cn } from "../../cn";
import { Tooltip } from "../ui/Tooltip";
import styles from "./PerfDetailRows.module.css";

/**
 * Money that moved in a period: an icon says what it is (spending, income, contributions), the
 * signed amount which way it went (negatives in parentheses). A figure with no icon of its own
 * (an account's units) takes an arrow for its direction.
 */
export type PerfDetailFlow = {
  key: string;
  icon?: ComponentType<IconProps>;
  /** Only for a flow without an icon. */
  direction?: "in" | "out";
  amount: string;
  /** The figure's name, shown on hover (the rows carry no column labels). */
  title: string;
};

export type PerfDetailRow = {
  key: string;
  period: string;
  closing: string;
  /** A second figure beside the closing (the mortgage's balance in UF). */
  closingNote?: { amount: string; title: string };
  /** Fixed slots, the same keys on every row of a list; a slot with nothing that period is null. */
  flows: readonly (PerfDetailFlow | null)[];
  /** The period's result: ▲ / ▼ by sign, the absolute amount and its % when there is one. */
  result: { sign: 1 | -1 | 0; amount: string; pct?: string; title: string } | null;
  /**
   * Running totals, quieter: the year so far and all time. `pct` (the year so far's return, the
   * server's `ytd_pct`) follows the amount in parentheses when the row carries one.
   */
  totals: readonly { key: string; prefix: string; amount: string; pct?: string; title: string }[];
  dim?: boolean;
};

/**
 * One row. Memoized: its list keeps an unchanged row's object across renders, so a live price
 * move redraws only the period it changes (the month or year in progress). A row is formatted
 * text, so it needs no number-format or language subscription of its own.
 */
const PerfDetailRowItem = memo(function PerfDetailRowItem({ row }: { row: PerfDetailRow }) {
  return (
    <li className={cn(styles.row, row.dim && styles.dim)}>
      <span className={styles.head}>
        <span className={cn("mono", styles.period)}>{row.period}</span>
        <span className={cn("mono", styles.closing)}>
          {row.closing}
          {row.closingNote ? (
            <Tooltip content={row.closingNote.title} focusable={false}>
              <span className={cn("muted", styles.closingNote)}>
                {" "}
                {row.closingNote.amount}
              </span>
            </Tooltip>
          ) : null}
        </span>
      </span>
      <span className={styles.flows}>
        {row.flows.map((flow, i) => (
          // An empty slot is a fixed positional placeholder (it has no key of its own).
          // react-doctor-disable-next-line react-doctor/no-array-index-as-key
          <Tooltip key={flow?.key ?? `empty-${i}`} content={flow?.title ?? null} focusable={false}>
            <span className={cn("mono", styles.flow)}>
              {flow ? (
                <>
                  {flow.icon ? (
                    <flow.icon size={16} className={styles.icon} />
                  ) : (
                    <span className={styles.arrow} aria-hidden="true" data-glyph={flow.direction === "out" ? "left" : "right"}>
                      {flow.direction === "out" ? "←" : "→"}
                    </span>
                  )}
                  <span className="visually-hidden">{flow.title}: </span>
                  {flow.amount}
                </>
              ) : null}
            </span>
          </Tooltip>
        ))}
      </span>
      <Tooltip content={row.result?.title ?? null} focusable={false}>
        <span
          className={cn(
            "mono",
            styles.result,
            row.result?.sign === 1 && styles.positive,
            row.result?.sign === -1 && styles.negative
          )}
        >
          {row.result ? (
            <>
              <span aria-hidden="true">{row.result.sign === 1 ? "▲" : row.result.sign === -1 ? "▼" : "·"}</span>
              <span className="visually-hidden">{row.result.title}: </span>
              {row.result.amount}
              {row.result.pct ? <span className={styles.pct}>({row.result.pct})</span> : null}
            </>
          ) : null}
        </span>
      </Tooltip>
      <span className={styles.totals}>
        {row.totals.map((total) => (
          <Tooltip key={total.key} content={total.title} focusable={false}>
            <span className={cn("mono muted", styles.total)} data-total={total.key}>
              <span className={styles.totalPrefix} aria-hidden="true">
                {total.prefix}
              </span>
              <span className="visually-hidden">{total.title}: </span>
              {total.amount}
              {total.pct ? <span className={styles.pct}>({total.pct})</span> : null}
            </span>
          </Tooltip>
        ))}
      </span>
    </li>
  );
});

/**
 * The «Detalle por mes / año / día» rows, one rendering at every width (no desktop table beside
 * mobile cards), read by arrows, ▲ / ▼ and colour instead of column labels (each figure names
 * itself on hover; flows by an icon each). While every row fits its list on one line the rows share the list's columns
 * (a subgrid of it), so each kind of figure lines up down the list; when they do not, a row is
 * three lines: its period; its closing with its result beside it, the year so far on the right;
 * its flows, the all-time total on the right. One line or wrapped is a container query on the list's
 * frame, at a breakpoint per kind of list (`PerfDetailRows.module.css`: three flow slots need more
 * room than fewer), never a measurement of the rendered rows.
 */
export function PerfDetailRows({ rows: builtRows, flowSlots }: { rows: readonly PerfDetailRow[]; flowSlots: number }) {
  // Callers build the rows on every render: equal rows stay the same objects (the rows' memo).
  const rows = useStructuralValue(builtRows);
  const totalSlots = rows[0]?.totals.length ?? 0;

  return (
    <div
      className={flowSlots >= 3 ? styles.frameWide : styles.frameNarrow}
      // The gaps between period, closing, the flow slots, result and the totals.
      style={{ "--perf-gaps": 2 + flowSlots + totalSlots } as CSSProperties}
    >
      <ul
        role="list"
        data-select-list="" className={styles.list}
        style={{ "--perf-flow-slots": flowSlots, "--perf-total-slots": totalSlots } as CSSProperties}
      >
        {rows.map((row) => (
          <PerfDetailRowItem key={row.key} row={row} />
        ))}
      </ul>
    </div>
  );
}
