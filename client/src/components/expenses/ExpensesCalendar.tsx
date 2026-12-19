import type { ExpensesSpentMonth } from "../../types";
import { formatCurrency } from "../../format";
import { formatYearMonthLabel } from "../../formatDateLabel";
import { MonthGrid, type MonthGridHalf } from "../ui/MonthGrid";
import styles from "./ExpensesSpent.module.css";
import { Tooltip } from "../ui/Tooltip";

/**
 * Month grids (7 columns, Monday first), two by two, oldest first; the top row (the older months)
 * is dimmed, with half-height cells. The grid itself is `MonthGrid` (five week rows, a sixth
 * week's day sharing the cell above it). Each day is tinted by its heat level (the server's, one hue: spending only). A month's title picks
 * the month, a day picks the day; days after today are drawn empty.
 */
export function ExpensesCalendar({
  months,
  unit,
  today,
  selectedMonth,
  selectedDay,
  onMonth,
  onDay,
}: {
  /** The months to draw, oldest first. */
  months: readonly ExpensesSpentMonth[];
  unit: string;
  today: string;
  selectedMonth: string;
  selectedDay: string | null;
  onMonth: (ym: string) => void;
  onDay: (ymd: string) => void;
}) {
  return (
    <div className={styles.calendars}>
      {months.map((month, mi) => {
        const byDay = new Map(month.days.map((d) => [d.day, d]));
        const onTitle = month.month === selectedMonth && selectedDay == null;
        const dayCell = (ymd: string, n: number, half: MonthGridHalf | null) => {
          const day = byDay.get(ymd);
          if (!day) {
            return (
              <span key={ymd} className={`${styles.cell} ${styles.cellFuture}`} data-half={half ?? undefined} aria-hidden="true">
                {n}
              </span>
            );
          }
          const classes = [
            styles.cell,
            ymd === selectedDay ? styles.cellOn : "",
            ymd === today ? styles.cellToday : "",
          ].join(" ");
          return (
            <Tooltip key={ymd} content={`${ymd} · ${formatCurrency(day.total, unit)}`}>
              <button
                type="button"
                className={classes}
                data-half={half ?? undefined}
                data-level={day.level}
                aria-pressed={ymd === selectedDay}
                onClick={() => onDay(ymd)}
              >
                {n}
              </button>
            </Tooltip>
          );
        };
        return (
          <div key={month.month} className={mi < months.length - 2 ? styles.calCompact : undefined}>
            <div className={styles.calTitle}>
              <button
                type="button"
                className={`${styles.calTitleButton} ${onTitle ? styles.calTitleOn : ""}`}
                onClick={() => onMonth(month.month)}
              >
                {formatYearMonthLabel(month.month)}
              </button>
              <span className={styles.mono}>{formatCurrency(month.total, unit)}</span>
            </div>
            <MonthGrid month={month.month} renderDay={dayCell} />
          </div>
        );
      })}
    </div>
  );
}
