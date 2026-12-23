import { useChartTheme } from "../../chartTheme";
import { useLayoutEffect, useRef, useState, type ComponentPropsWithRef } from "react";
import { cn } from "../../cn";
import { clockFace, clockTooltipLines, shownClocks } from "../../dashboardClocks";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { useTranslation } from "../../i18n";
import { useDashboardClocks } from "../../queries/hooks";
import type { ClockFace, ClockHands } from "../../dashboardClocks";
import { pixelClockFace, pixelPath, useClockFaceStyle, type PixelFaceKind } from "../../pixelClock";
import type { DashboardClockDto } from "../../types";
import { useMinuteNow } from "../../useMinuteNow";
import { AppMarquee, MarqueeSlot, useInSpareMarqueeCopy } from "../layout/AppMarquee";
import { usePlainStepping } from "../layout/tickerSchedule";
import { Tooltip } from "../ui/Tooltip";
import styles from "./DashboardClocks.module.css";

/**
 * The dashboard's world clocks (docs/history/dashboard-mobile-redesign-plan.md phase 4): each shown clock's
 * city and time (24 h or AM/PM, the viewer's setting; its UTC offset in the tooltip) on a shared minute tick, dimmed while its market is closed, its
 * market and the next open or close in a tooltip. `row` is the desktop's (beside the summary cards,
 * gap ①), `line` the phone's one line above the activity banner (`ClockLine`). Nothing while no
 * clock is shown (or before the list arrives: the clocks are an extra, nothing waits for them).
 */
export function DashboardClocks({ variant }: { variant: "row" | "line" }) {
  const { t } = useTranslation();
  const { data, isPending } = useDashboardClocks();
  const nowMs = useMinuteNow();
  // While the list loads, the line keeps a clock's height (an invisible stand-in), so the page below
  // does not move down when the clocks arrive. A loaded list with no shown clock leaves no line.
  if (isPending) {
    const standIn = (
      <span className={cn(styles.clock, styles.standIn)}>
        <ClockBody kind={variant === "row" ? "well" : "ring"} label="—" time="00:00" half={null} hands={{ hour: 0, minute: 0 }} offset="" />
      </span>
    );
    return variant === "row" ? (
      <div className={cn(styles.clocks, styles.row)} aria-hidden="true">
        {standIn}
      </div>
    ) : (
      <div className={styles.line} aria-hidden="true">
        <div className={cn(styles.clocks, styles.lineParts)}>{standIn}</div>
      </div>
    );
  }
  const clocks = data ? shownClocks(data.clocks) : [];
  if (clocks.length === 0) return null;
  const now = new Date(nowMs);
  if (variant === "line") return <ClockLine clocks={clocks} now={now} />;
  return (
    <ul className={cn(styles.clocks, styles.row)} aria-label={t("dashboard.clocks.title")}>
      {clocks.map((c) => (
        <DashboardClock key={c.id} clock={c} now={now} kind="well" />
      ))}
    </ul>
  );
}

/**
 * The phone's clock line: each clock its own width, spread evenly over the line, while they all fit
 * with at least a gap around each; else a marquee (slower than the market ticker above it; a theme
 * with a stepped ticker moves this one by the same steps, without its hiccups). The choice is made
 * before paint from a hidden set of the clocks at their widest («00:00», the same width as any time
 * in the monospace digits), so a minute tick never changes it; only the line's width or the clocks
 * do. Under reduced motion the marquee stands still and scrolls by hand (`AppMarquee`).
 */
function ClockLine({ clocks, now }: { clocks: DashboardClockDto[]; now: Date }) {
  const { t } = useTranslation();
  const { clockFormat } = useDisplayPreferences();
  const stepping = usePlainStepping();
  const lineRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [fits, setFits] = useState(true);
  // A theme switch changes the line's font: decided again in its own commit.
  const theme = useChartTheme();
  useLayoutEffect(() => {
    const line = lineRef.current;
    const measure = measureRef.current;
    if (line == null || measure == null) return;
    const decide = () => {
      const style = getComputedStyle(line);
      const inner = line.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const gap = parseFloat(style.fontSize) * CLOCK_PART_MIN_GAP_EM;
      const widths = [...measure.children].map((c) => c.getBoundingClientRect().width);
      setFits(widths.reduce((a, w) => a + w, 0) + gap * (widths.length + 1) <= inner);
    };
    decide();
    const observer = new ResizeObserver(decide);
    observer.observe(line);
    observer.observe(measure);
    return () => observer.disconnect();
  }, [clocks.length, theme]);
  return (
    <div ref={lineRef} className={styles.line} role="group" aria-label={t("dashboard.clocks.title")}>
      <div ref={measureRef} className={styles.measure} aria-hidden="true">
        {clocks.map((c) => {
          const face = clockFace(c, now, clockFormat);
          return (
            <span key={c.id} className={styles.clock}>
              <ClockBody kind="ring" label={face.label} time={WIDEST_TIME} half={face.half} hands={face.hands} offset="" />
            </span>
          );
        })}
      </div>
      {fits ? (
        <ul className={cn(styles.clocks, styles.lineParts)}>
          {clocks.map((c) => (
            <DashboardClock key={c.id} clock={c} now={now} kind="ring" />
          ))}
        </ul>
      ) : (
        <AppMarquee speed={CLOCK_MARQUEE_SPEED} stepping={stepping} className={styles.lineMarquee}>
          {clocks.map((c) => (
            <DashboardClock key={c.id} clock={c} now={now} kind="ring" as="span" />
          ))}
        </AppMarquee>
      )}
    </div>
  );
}

/** The space between two clocks, and at the line's ends, at least (em of the line's text). */
const CLOCK_PART_MIN_GAP_EM = 1;
/** The clock line's marquee speed (px/s): slower than the market ticker's 42 above it. */
const CLOCK_MARQUEE_SPEED = 20;
/** A time at its widest: the digits are monospace, so any 24-hour time, or a 12-hour one from 10:00. */
const WIDEST_TIME = "00:00";

function DashboardClock({ clock, now, kind, as: Item = "li" }: { clock: DashboardClockDto; now: Date; kind: PixelFaceKind; as?: "li" | "span" }) {
  const { t } = useTranslation();
  const { clockFormat } = useDisplayPreferences();
  const face = clockFace(clock, now, clockFormat);
  const lines = clockTooltipLines(clock, now, clockFormat, t);
  const spareCopy = useInSpareMarqueeCopy();
  // A clock's reading for a screen reader: the city, its offset and time, then (described) the tooltip.
  const body = (
    <ClockBody
      kind={kind}
      label={face.label}
      time={face.time}
      half={face.half}
      hands={face.hands}
      offset={face.offset}
      slot={Item === "span"}
      tabIndex={spareCopy ? undefined : 0}
    />
  );
  return (
    <Item className={cn(styles.clock, face.dimmed && styles.dimmed)}>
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
    </Item>
  );
}

/**
 * A clock's face: the analog dial, then the city over the time (`slot`: in a marquee, its width held
 * while it scrolls). The rest of its props (a `Tooltip`'s ref, handlers, `tabIndex`, …) go on its
 * root element, so it can be a tooltip's trigger.
 */
function ClockBody({
  kind,
  label,
  time,
  half,
  hands,
  offset,
  slot = false,
  ...trigger
}: Pick<ClockFace, "label" | "time" | "half" | "hands" | "offset"> & { kind: PixelFaceKind; slot?: boolean } & Omit<ComponentPropsWithRef<"span">, "slot">) {
  const { t } = useTranslation();
  const reading = (
    <span className={cn("mono", styles.time)}>
      <BlinkingTime time={time} />
      {half != null ? <span className={styles.half}>{t(`dashboard.clocks.${half}`)}</span> : null}
    </span>
  );
  return (
    <span {...trigger} className={styles.face}>
      <AnalogFace hands={hands} kind={kind} />
      <span className={styles.reading}>
        <span className={styles.head}>
          <span className={styles.city}>{label}</span>
          <span className="visually-hidden">{offset}</span>
        </span>
        {slot ? <MarqueeSlot>{reading}</MarqueeSlot> : reading}
      </span>
    </span>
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

/**
 * A small analog face beside the digits: the hour and minute hands of the clock's wall time.
 * `kind`: which pixel face a theme that asks for one draws here (the row's or the phone line's).
 */
function AnalogFace({ hands, kind }: { hands: ClockHands; kind: PixelFaceKind }) {
  if (useClockFaceStyle() === "pixel") return <PixelAnalogFace hands={hands} kind={kind} />;
  return (
    <svg className={styles.analog} viewBox="-12 -12 24 24" aria-hidden="true">
      <circle r="11" className={styles.analogRim} />
      <line y2="-3.8" transform={`rotate(${hands.hour})`} className={styles.analogHand} />
      <line y2="-7.5" transform={`rotate(${hands.minute})`} className={styles.analogHand} />
      <circle r="1.1" className={styles.analogHub} />
    </svg>
  );
}

/** The face drawn pixel by pixel, at exactly its own size in CSS px. */
function PixelAnalogFace({ hands, kind }: { hands: ClockHands; kind: PixelFaceKind }) {
  const face = pixelClockFace(kind, hands);
  return (
    <svg
      className={cn(styles.pixel, kind === "well" ? styles.pixelWell : styles.pixelRing)}
      width={face.size}
      height={face.size}
      viewBox={`0 0 ${face.size} ${face.size}`}
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      <path d={pixelPath(face.minor)} className={styles.pixelMinor} />
      <path d={pixelPath([...face.marks, ...face.minuteHand, ...face.hourHand, ...face.hub])} className={styles.pixelInk} />
    </svg>
  );
}
