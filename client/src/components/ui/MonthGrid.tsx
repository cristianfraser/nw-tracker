import type { ReactNode } from "react";
import { useTranslation } from "../../i18n";
import styles from "./MonthGrid.module.css";

/**
 * Week rows every month gets, so months drawn side by side or one under another line up: a sixth
 * week's days (at most two) fold into the cell above them, split on the diagonal.
 */
const WEEK_ROWS = 5;

/** Monday-first weekday columns: `common.weekdayShort` is Sunday = 0. */
const WEEKDAYS_MONDAY_FIRST = [1, 2, 3, 4, 5, 6, 0] as const;

/** Which triangle of a shared cell a day takes: the earlier day the top-left, the later one the bottom-right. */
export type MonthGridHalf = "top" | "bottom";

function weekdayMondayFirst(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return (new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay() + 6) % 7;
}

function daysInMonth(ym: string): number {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y!, m!, 0)).getUTCDate();
}

/**
 * A month as a grid: the weekday names over 7 columns (Monday first) and five week rows. It owns
 * the geometry only; `renderDay` draws each day's cell (keyed by its date) and puts `data-half` on
 * the cell when it is given a half, which positions and clips it inside the shared cell. The
 * cell's aspect ratio is the consumer's; a shared cell follows `--month-cell-ratio` (1.25 unless set).
 */
export function MonthGrid({
  month,
  renderDay,
}: {
  /** YYYY-MM. */
  month: string;
  renderDay: (ymd: string, day: number, half: MonthGridHalf | null) => ReactNode;
}) {
  const { t } = useTranslation();
  const lead = weekdayMondayFirst(`${month}-01`);
  const total = daysInMonth(month);
  const ymd = (n: number) => `${month}-${String(n).padStart(2, "0")}`;
  return (
    <>
      <div className={styles.weekdays} aria-hidden="true">
        {WEEKDAYS_MONDAY_FIRST.map((w) => (
          <span key={w}>{t(`common.weekdayShort.${w}`)}</span>
        ))}
      </div>
      <div className={styles.grid}>
        {Array.from({ length: lead }, (_, i) => (
          <span key={`lead-${i}`} />
        ))}
        {Array.from({ length: Math.min(total, WEEK_ROWS * 7 - lead) }, (_, i) => {
          const n = i + 1;
          // A day of a sixth week shares the cell of its weekday one week earlier.
          const folded = lead + n - 1 + 7 >= WEEK_ROWS * 7 && n + 7 <= total ? n + 7 : null;
          if (folded == null) return renderDay(ymd(n), n, null);
          return (
            // The key is the day of the month, not a list index.
            // react-doctor-disable-next-line react-doctor/no-array-index-as-key
            <span key={n} className={styles.split}>
              {renderDay(ymd(n), n, "top")}
              {renderDay(ymd(folded), folded, "bottom")}
            </span>
          );
        })}
      </div>
    </>
  );
}
