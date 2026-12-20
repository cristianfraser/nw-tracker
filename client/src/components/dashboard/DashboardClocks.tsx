import { cn } from "../../cn";
import { clockFace, clockTooltipLines, shownClocks } from "../../dashboardClocks";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { useTranslation } from "../../i18n";
import { useDashboardClocks } from "../../queries/hooks";
import type { ClockHands } from "../../dashboardClocks";
import type { DashboardClockDto } from "../../types";
import { useMinuteNow } from "../../useMinuteNow";
import { Tooltip } from "../ui/Tooltip";
import styles from "./DashboardClocks.module.css";

/**
 * The dashboard's world clocks (docs/dashboard-mobile-redesign-plan.md phase 4): each shown clock's
 * city and time (24 h or AM/PM, the viewer's setting; its UTC offset in the tooltip) on a shared minute tick, dimmed while its market is closed, its
 * market and the next open or close in a tooltip. `row` is the desktop's (beside the summary cards,
 * gap ①), `line` the phone's one line above the activity banner. Nothing while no clock is shown
 * (or before the list arrives: the clocks are an extra, nothing waits for them).
 */
export function DashboardClocks({ variant }: { variant: "row" | "line" }) {
  const { t } = useTranslation();
  const { data } = useDashboardClocks();
  const nowMs = useMinuteNow();
  const clocks = data ? shownClocks(data.clocks) : [];
  if (clocks.length === 0) return null;
  const now = new Date(nowMs);
  return (
    <ul className={cn(styles.clocks, variant === "row" ? styles.row : styles.line)} aria-label={t("dashboard.clocks.title")}>
      {clocks.map((c) => (
        <DashboardClock key={c.id} clock={c} now={now} />
      ))}
    </ul>
  );
}

function DashboardClock({ clock, now }: { clock: DashboardClockDto; now: Date }) {
  const { t } = useTranslation();
  const { clockFormat } = useDisplayPreferences();
  const face = clockFace(clock, now, clockFormat);
  const lines = clockTooltipLines(clock, now, clockFormat, t);
  // A clock's reading for a screen reader: the city, its offset and time, then (described) the tooltip.
  const body = (
    <span className={styles.face}>
      <AnalogFace hands={face.hands} />
      <span className={styles.reading}>
        <span className={styles.head}>
          <span className={styles.city}>{face.label}</span>
          <span className="visually-hidden">{face.offset}</span>
        </span>
        <span className={cn("mono", styles.time)}>
          <BlinkingTime time={face.time} />
          {face.half != null ? <span className={styles.half}>{t(`dashboard.clocks.${face.half}`)}</span> : null}
        </span>
      </span>
    </span>
  );
  return (
    <li className={cn(styles.clock, face.dimmed && styles.dimmed)}>
      <Tooltip
        content={
          <span className={styles.tip}>
            {lines.map((l, i) => (
              <span key={i} className={i === 0 ? undefined : "muted"}>
                {l}
              </span>
            ))}
            <span className="muted">{face.offset}</span>
          </span>
        }
      >
        {body}
      </Tooltip>
    </li>
  );
}

/** The time with its separator blinking every two seconds (lit and still under reduced motion); a screen
 * reader hears the whole time once. */
function BlinkingTime({ time }: { time: string }) {
  const sep = /\D/.exec(time);
  if (!sep) return time;
  return (
    <>
      <span className="visually-hidden">{time}</span>
      <span aria-hidden="true">
        {time.slice(0, sep.index)}
        <span className={styles.sep}>{sep[0]}</span>
        {time.slice(sep.index + 1)}
      </span>
    </>
  );
}

/** A small analog face beside the digits: the hour and minute hands of the clock's wall time. */
function AnalogFace({ hands }: { hands: ClockHands }) {
  return (
    <svg className={styles.analog} viewBox="-12 -12 24 24" aria-hidden="true">
      <circle r="11" className={styles.analogRim} />
      <line y2="-3.8" transform={`rotate(${hands.hour})`} className={styles.analogHand} />
      <line y2="-7.5" transform={`rotate(${hands.minute})`} className={styles.analogHand} />
      <circle r="1.1" className={styles.analogHub} />
    </svg>
  );
}
