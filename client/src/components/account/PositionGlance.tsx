import { useChartTheme } from "../../chartTheme";
import type { ReactNode } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { cn } from "../../cn";
import { useTranslation } from "../../i18n";
import { formatInstrumentUnits, formatMoney, formatPct, type MoneyFormatOptions } from "../../format";
import { formatDayMonthShortLabel, formatMonthYearShortLabel } from "../../formatDateLabel";
import type {
  AccountDetailBundleResponse,
  AccountPositionSnapshot,
  PositionGlanceBasketDto,
  PositionGlanceDto,
  PositionGlancePeriodDto,
  PositionGlancePricingDto,
  PositionGlanceSegmentDto,
  PositionGlanceSparkRange,
} from "../../types";
import { queryKeys } from "../../queries/keys";
import { PageTitleRow, PageTitleSecondary, PageTitleValue } from "../layout/PageTitleRow";
import { Tooltip, TooltipIconButton } from "../ui/Tooltip";
import { SurfaceControls } from "../ui/SurfaceControls";
import { useSurfacePrefs } from "../../surfaceDisplayPrefs";
import {
  directionArrow,
  formatSignedMoney,
  formatSignedPct,
  pctOf,
  periodBarBox,
  priceTone,
  sparklinePoints,
  centredLabelLeft,
  fundSeriesLabel,
} from "./positionGlanceLayout";
import styles from "./PositionGlance.module.css";
import { OffHoursMarked, offHoursPriceOf, useOffHoursLabel, type OffHoursPrice } from "../offHours/OffHoursMark";

const BLANK = " ";

/** The sparkline's drawing box (stretched to the rail's width; the stroke does not scale). */
const SPARK_W = 360;
const SPARK_H = 50;

/**
 * Which optional rows a position page's glance has, read from a glance the session holds
 * so the pending glance has the loaded one's rows: the price blocks (none on an account with no
 * unit price), the sub-line, the fund's basket, the composition bar, the broker split.
 */
type PositionGlanceShape = {
  has_pricing: boolean;
  /** The title has a sub-line (with pricing: the instrument's name before the price). */
  has_name: boolean;
  has_composition: boolean;
  basket_rows: number;
  brokers: number;
};

/** The guess for a position with no glance held this session: priced, a name, a composition bar, one broker, no basket. */
const GUESSED_SHAPE: PositionGlanceShape = { has_pricing: true, has_name: true, has_composition: true, basket_rows: 0, brokers: 1 };

/**
 * What the client knows of an account's glance before its bundle is in: a glance react-query still
 * holds for it (another unit's bundle, this session). Null:
 * nothing known (the pending glance draws the guessed rows).
 */
export function usePendingPositionGlanceShape(accountId: number): PositionGlanceShape | null {
  const queryClient = useQueryClient();
  if (accountId <= 0) return null;
  const held = queryClient
    .getQueriesData<AccountDetailBundleResponse>({ queryKey: queryKeys.accountDetailAll(String(accountId)) })
    .map(([, data]) => data)
    .find((d) => d?.position_glance != null);
  if (held?.position_glance) return shapeOf(held.position_glance, held.summary.position?.brokers?.length ?? 0);
  return null;
}

function shapeOf(glance: PositionGlanceDto, brokers: number): PositionGlanceShape {
  const i = glance.instrument;
  return {
    has_pricing: glance.pricing != null,
    // A fund's series and an option's terms are always worded; a market instrument's registry name
    // may be missing; an account valued by a book balance words the balance's day.
    has_name: i.kind === "market" ? i.name != null : i.kind === "book" ? i.valued_on != null : true,
    has_composition: glance.composition != null,
    basket_rows: glance.basket?.rows.length ?? 0,
    brokers,
  };
}

/**
 * The sub-line's text: a market instrument's registry name (null when none), a fund's series
 * worded, an option's terms, the day of a stored balance (null with no value on file).
 */
function useInstrumentName(): (glance: PositionGlanceDto) => string | null {
  const { t } = useTranslation();
  return (glance) => {
    const i = glance.instrument;
    switch (i.kind) {
      case "market":
        return i.name;
      case "fund":
        return fundSeriesLabel(i.series, t);
      case "option":
        return t("accountDetail.positionGlance.option.terms", {
          right: t(i.right === "C" ? "options.terms.call" : "options.terms.put"),
          underlying: i.underlying,
          strike: formatMoney(i.strike),
          expiry: i.expiry,
          multiplier: formatInstrumentUnits(i.multiplier, "shares"),
        });
      case "book":
        return i.valued_on != null ? t("accountDetail.positionGlance.bookAsOf", { date: i.valued_on }) : null;
    }
  };
}

function toneClass(tone: "positive" | "negative" | "neutral"): string | undefined {
  return tone === "positive" ? styles.positive : tone === "negative" ? styles.negative : undefined;
}

function directionClass(direction: PositionGlancePeriodDto["direction"]): string | undefined {
  return direction === "up" ? styles.positive : direction === "down" ? styles.negative : undefined;
}

/** Today's price in a pill outline of its colour: green above the average cost, red below, text when equal. */
/**
 * The price pill's box while its price is pending: same border, padding and line height with the
 * border transparent, so the row it sits on has its loaded height (a plain blank is a text line,
 * shorter than the pill: the row grew when the price landed).
 */
export function PendingPricePill() {
  return <span className={cn("mono", styles.pricePill, styles.pricePillPending)}>{BLANK}</span>;
}

export function PricePill({
  price,
  priceVsCost,
  className,
}: {
  price: { value: number; currency: string };
  priceVsCost: PositionGlancePricingDto["price_vs_cost"];
  className?: string;
}) {
  return (
    <span className={cn("mono", styles.pricePill, toneClass(priceTone(priceVsCost)), className)}>
      {formatMoney(price)}
    </span>
  );
}

/**
 * What today's price is: a market's session («al cierre de NYSE» / «en vivo · NYSE»), a fund's
 * publication day («al 2026-11-19») or the proxy's estimate («estimado»).
 */
function useSessionLabel(): (glance: PositionGlanceDto) => string {
  const { t } = useTranslation();
  const offHoursLabel = useOffHoursLabel();
  return (glance) => {
    // A price from an off-hours trade names its session and time, not the exchange's close.
    const offHours = glance.pricing ? offHoursPriceOf(glance.pricing.quote) : null;
    if (offHours) return offHoursLabel(offHours);
    const quote = glance.instrument;
    if (quote.kind !== "market" && quote.kind !== "fund") {
      throw new Error(`position_glance: a ${quote.kind} instrument has no priced session`);
    }
    if (quote.kind === "fund") {
      return quote.price_source === "proxy"
        ? t("accountDetail.positionGlance.fundEstimated")
        : t("accountDetail.positionGlance.fundAsOf", { date: quote.published_on });
    }
    const market = t(`accountDetail.positionGlance.market.${quote.market_kind}`);
    return quote.session === "open"
      ? t("accountDetail.positionGlance.sessionOpen", { market })
      : t("accountDetail.positionGlance.sessionClosed", { market });
  };
}

/**
 * The position page's title line: ticker (else the account's name), today's value and the day's
 * P/L; under it the instrument's name (a fund: its series) and today's price with its session or
 * publication day (two rows on a phone) — with no pricing, an option's terms or the day of the
 * stored balance, or no sub-line. `glance` undefined = pending: the title (from the nav) with
 * blank figures, at the loaded height.
 */
export function PositionGlanceTitle({
  glance,
  fallbackTitle,
  pendingShape,
  loading = false,
}: {
  glance: PositionGlanceDto | undefined;
  /** Held prior-unit figures: they dim (the ticker does not). */
  loading?: boolean;
  /** The account's name while the glance is pending (the ticker, for a stock). */
  fallbackTitle: string;
  pendingShape: PositionGlanceShape | null;
}) {
  const sessionLabel = useSessionLabel();
  const instrumentName = useInstrumentName();
  const { t } = useTranslation();
  const shape = pendingShape ?? GUESSED_SHAPE;
  const name = glance ? instrumentName(glance) : null;
  const hasName = glance ? name != null : shape.has_name;
  const hasPricing = glance ? glance.pricing != null : shape.has_pricing;
  const pricing = glance?.pricing ?? null;
  return (
    <GlanceTitleLine
      title={glance?.title ?? fallbackTitle}
      value={glance?.value ?? null}
      valueMissing={glance != null && glance.value == null}
      day={glance?.periods.day ?? null}
      offHours={pricing ? offHoursPriceOf(pricing.quote) : null}
      loading={loading}
    >
      {hasPricing ? (
        <div className={styles.sub}>
          {hasName ? <span className={styles.subName}>{name ?? BLANK}</span> : null}
          {hasName ? (
            <span className={styles.subSep} aria-hidden="true">
              ·
            </span>
          ) : null}
          <span className={styles.subQuote}>
            {glance && pricing ? (
              <>
                <OffHoursMarked price={offHoursPriceOf(pricing.quote)} placement="inline" size={12}>
                  <PricePill price={pricing.quote.price} priceVsCost={pricing.price_vs_cost} />
                </OffHoursMarked>{" "}
                {sessionLabel(glance)}
              </>
            ) : (
              <PendingPricePill />
            )}
          </span>
        </div>
      ) : hasName ? (
        // No unit price: what the value is (an option's terms and how it is valued, a stored balance's day).
        <div className={styles.sub}>
          <span className={styles.subName}>{name ?? BLANK}</span>
          {glance?.instrument.kind === "option" ? (
            <>
              <span className={styles.subSep} aria-hidden="true">
                ·
              </span>
              <span className={styles.subQuote}>{t("accountDetail.positionGlance.option.intrinsic")}</span>
            </>
          ) : null}
        </div>
      ) : null}
    </GlanceTitleLine>
  );
}

/**
 * A glance page's title line (a unit position's, a basket's): the name, today's value and the
 * day's P/L ▲/▼ with its %; `children` is the sub-line under it, if any. `value` null = pending
 * (blank figures at the loaded height).
 */
export function GlanceTitleLine({
  title,
  value,
  valueMissing = false,
  valueFormat,
  secondary = null,
  secondaryLoading = false,
  day,
  dayLabel,
  offHours = null,
  loading = false,
  children,
}: {
  title: string;
  value: { value: number; currency: string } | null;
  /** The page is loaded and the account has no value on file: «—» in the value's place. */
  valueMissing?: boolean;
  /** The value's decimals when not its currency's own (a projection is whole units). */
  valueFormat?: MoneyFormatOptions;
  /** The same value in another currency, quiet beside it (a foreign cash balance in the display unit). */
  secondary?: { value: number; currency: string } | null;
  /** The secondary value is held from another display unit: it alone dims. */
  secondaryLoading?: boolean;
  day: PositionGlancePeriodDto | null;
  /** What the day figure is, for its tooltip (default: the day's P/L). */
  dayLabel?: string;
  /** Today's value priced by an off-hours trade: the session icon raised after it. */
  offHours?: OffHoursPrice | null;
  /** Held or pending figures dim (the name does not). */
  loading?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <PageTitleRow
      title={title}
      loading={loading}
      figures={
        <>
          <OffHoursMarked price={value ? offHours : null} placement="sup" size={10}>
            <PageTitleValue>{value ? formatMoney(value, valueFormat) : valueMissing ? "—" : BLANK}</PageTitleValue>
          </OffHoursMarked>
          {secondary ? <PageTitleSecondary loading={secondaryLoading}>{formatMoney(secondary)}</PageTitleSecondary> : null}
          {day?.pl ? (
            <Tooltip content={dayLabel ?? t("accountDetail.positionGlance.dayPl")}>
              <span className={cn("mono", styles.titleDay, directionClass(day.direction))}>
                {directionArrow(day.direction)}
                {formatMoney({ value: Math.abs(day.pl.value), currency: day.pl.currency })}
                {day.pct != null ? ` (${formatPct(Math.abs(day.pct) * 100)})` : null}
              </span>
            </Tooltip>
          ) : null}
        </>
      }
      sub={children}
    />
  );
}

/** One group of the rail, hairlines between groups. */
export function GlanceGroup({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn(styles.group, className)}>{children}</div>;
}

const Group = GlanceGroup;

/** The rail's column of groups (beside the valuation chart on a desktop, under it on a phone). */
export function GlanceRail({ children }: { children: ReactNode }) {
  return <div className={styles.rail}>{children}</div>;
}

/** Ranges up to 90 days label their axis ends by day («nov 13»), longer ones by month and year («nov 25»). */
const DAY_LABEL_RANGES: ReadonlySet<string> = new Set(["30d", "60d", "90d"]);

/** One range of a glance sparkline: a unit price's (`PositionGlanceSparklineDto`) or a basket index's. */
export type GlanceSparkline = {
  range: PositionGlanceSparkRange;
  from: string;
  to: string;
  points: readonly { x: number; y: number }[];
  /** The dotted cost line's height (0..1); null: none drawn. */
  cost_y: number | null;
  held: readonly { start: number; end: number }[];
};

/**
 * A line over the chosen range (its own range row, default a year, remembered under
 * `surfaceId`): the axis always spans the whole range, the history placed by day, faint outside
 * the held stretches; the dotted line is the cost, the dot today's point in `tone`.
 */
export function GlanceSparklineGroup({
  surfaceId,
  lines,
  tone,
  ariaLabel,
}: {
  surfaceId: string;
  lines: readonly GlanceSparkline[];
  tone: "positive" | "negative" | "neutral";
  ariaLabel: string;
}) {
  const prefs = useSurfacePrefs(surfaceId, "day", "1y");
  const line = lines.find((l) => l.range === prefs.range);
  if (!line) throw new Error(`glance: no sparkline for range ${prefs.range}`);
  const toneCls = toneClass(tone);
  const last = line.points[line.points.length - 1];
  const label = DAY_LABEL_RANGES.has(line.range) ? formatDayMonthShortLabel : formatMonthYearShortLabel;
  // The whole line dimmed, the stretches held drawn again over it through a clip of the server's spans.
  const clipId = `spark-held-${useId().replace(/:/g, "")}`;
  const linePoints = sparklinePoints(line.points, SPARK_W, SPARK_H);
  return (
    <Group>
      <div className={styles.quoteLine}>
        <SurfaceControls range={prefs.range} onRangeChange={prefs.setRange} />
      </div>
      <div className={styles.spark}>
        <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" role="img" aria-label={ariaLabel}>
          {line.cost_y != null ? (
            <line
              className={styles.sparkCost}
              x1={0}
              x2={SPARK_W}
              y1={(1 - line.cost_y) * SPARK_H}
              y2={(1 - line.cost_y) * SPARK_H}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          <defs>
            <clipPath id={clipId}>
              {line.held.map((h) => (
                <rect key={h.start} x={h.start * SPARK_W} y={-2} width={(h.end - h.start) * SPARK_W} height={SPARK_H + 4} />
              ))}
            </clipPath>
          </defs>
          <polyline
            className={cn(styles.sparkLine, styles.sparkLineUnheld)}
            points={linePoints}
            vectorEffect="non-scaling-stroke"
          />
          <polyline
            className={styles.sparkLine}
            points={linePoints}
            clipPath={`url(#${clipId})`}
            vectorEffect="non-scaling-stroke"
          />
        </svg>
        {last ? (
          <i
            className={cn(styles.sparkDot, toneCls)}
            style={{ left: pctOf(last.x), top: `${(1 - last.y) * SPARK_H}px` }}
          />
        ) : null}
        <div className={cn("mono", styles.sparkLabels)}>
          <span>{label(line.from)}</span>
          <span>{label(line.to)}</span>
        </div>
      </div>
    </Group>
  );
}

/** a. The instrument's price since first held; the dotted line is the average cost. */
function QuoteGroup({ title, pricing, accountId }: { title: string; pricing: PositionGlancePricingDto; accountId: number }) {
  const { t } = useTranslation();
  return (
    <GlanceSparklineGroup
      surfaceId={`account.${accountId}.sparkline`}
      lines={pricing.sparklines}
      tone={priceTone(pricing.price_vs_cost)}
      ariaLabel={t("accountDetail.positionGlance.sparkline", { ticker: title })}
    />
  );
}

/** b. The average cost, today's price and the highest close on one track. */
function TrackGroup({ pricing }: { pricing: PositionGlancePricingDto }) {
  const { t } = useTranslation();
  const { track } = pricing;
  const tone = toneClass(priceTone(pricing.price_vs_cost));
  // Today's price above the track and the cost below it, each centred on its own tick
  // (`centredLabelLeft`), placed in px from the measured widths.
  const trackRef = useRef<HTMLDivElement>(null);
  const priceRef = useRef<HTMLSpanElement>(null);
  const costRef = useRef<HTMLSpanElement>(null);
  const [place, setPlace] = useState<{ priceLeft: number; costLeft: number } | null>(null);
  // A theme switch changes the labels' widths: placed again in its own commit.
  const theme = useChartTheme();
  useLayoutEffect(() => {
    const box = trackRef.current;
    if (!box) return;
    const measure = () => {
      const price = priceRef.current;
      const cost = costRef.current;
      if (!price || !cost) return;
      setPlace({
        priceLeft: centredLabelLeft(track.price.share, box.clientWidth, price.offsetWidth),
        costLeft: centredLabelLeft(track.cost.share, box.clientWidth, cost.offsetWidth),
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [track.price.share, track.cost.share, track.price.price.value, track.cost.price.value, theme]);
  return (
    <Group>
      <div className={styles.track} ref={trackRef}>
        <div className={styles.trackBar} />
        {track.fill.side !== "none" ? (
          <div
            className={cn(styles.trackFill, track.fill.side === "gain" ? styles.fillGain : styles.fillLoss)}
            style={{ left: pctOf(track.fill.start), width: pctOf(track.fill.end - track.fill.start) }}
          />
        ) : null}
        <span
          ref={costRef}
          className={cn(styles.trackLabel, styles.trackDown)}
          style={place ? { left: place.costLeft } : { visibility: "hidden" }}
        >
          <span className="mono">{formatMoney(track.cost.price)}</span>
        </span>
        <span
          ref={priceRef}
          className={cn(styles.trackLabel, styles.trackUp)}
          style={place ? { left: place.priceLeft } : { visibility: "hidden" }}
        >
          <span className={cn("mono", styles.pricePill, tone)}>{formatMoney(track.price.price)}</span>
        </span>
        <i className={styles.tick} style={{ left: pctOf(track.cost.share) }} />
        <span className={styles.highAnchor} style={{ left: pctOf(track.high.share) }}>
          <Tooltip
            content={
              <span className={styles.highTip}>
                {t("accountDetail.positionGlance.high")} <span className="mono">{formatMoney(track.high.price)}</span>
                <span className="mono">
                  {" · "}
                  {track.high.date} · {formatSignedPct(track.high.pct_from_high, 1)}
                </span>
              </span>
            }
          >
            <TooltipIconButton className={styles.highTrigger} aria-label={t("accountDetail.positionGlance.high")}>
              <i className={cn(styles.tick, styles.tickHigh)} />
            </TooltipIconButton>
          </Tooltip>
        </span>
        <i className={cn(styles.tick, styles.tickNow, tone)} style={{ left: pctOf(track.price.share) }} />
      </div>
    </Group>
  );
}

/** Each composition segment's fill (every kind the DTO lists; a new kind is a compile error here). */
const SEGMENT_CLASS: Record<PositionGlanceSegmentDto["kind"], string | undefined> = {
  left_out: styles.seg_left_out,
  deposited: styles.seg_deposited,
  state_bonus: styles.seg_state_bonus,
  price: styles.seg_price,
  dividends: styles.seg_dividends,
  loss: styles.seg_loss,
  withdrawn: styles.seg_withdrawn,
};

/** The segments drawn over the bar's tail at the server's positions (the rest flow left to right). */
const OVERLAY_KINDS: ReadonlySet<PositionGlanceSegmentDto["kind"]> = new Set(["loss", "withdrawn"]);

/**
 * c. Today's value as deposited + state bonus + price + dividends, to scale, with their amounts
 * under it (the capital pieces at the left, the results at the right).
 */
export function CompositionGroup({
  composition,
  priced = true,
}: {
  composition: NonNullable<PositionGlanceDto["composition"]>;
  /** False on an account with no unit price: the part beyond the capital is its gain or loss, not a price result. */
  priced?: boolean;
}) {
  const { t } = useTranslation();
  const resultLabel = priced
    ? t("accountDetail.positionGlance.price")
    : composition.price_direction === "down"
      ? t("accountDetail.positionGlance.loss")
      : t("accountDetail.positionGlance.gain");
  const flow = composition.segments.filter((s) => !OVERLAY_KINDS.has(s.kind));
  const overlays = composition.segments.filter((s) => OVERLAY_KINDS.has(s.kind));
  const has = (kind: PositionGlanceSegmentDto["kind"]) => composition.segments.some((s) => s.kind === kind);
  const hasPrice = has("price") || has("loss");
  return (
    <Group>
      <div className={styles.bracket}>
        <i style={{ left: 0, width: pctOf(composition.value_share) }} />
        <span className={styles.bracketLabel} style={{ width: pctOf(composition.value_share) }}>
          <span>
            {composition.is_today
              ? t("accountDetail.positionGlance.valueToday")
              : t("accountDetail.positionGlance.valueOn", { date: composition.as_of })}
          </span>
        </span>
      </div>
      <div className={styles.compBar}>
        {flow.map((s) => (
          <span key={s.kind} className={SEGMENT_CLASS[s.kind]} style={{ width: pctOf(s.share) }} />
        ))}
        {overlays.map((s) => (
          <span key={s.kind} className={SEGMENT_CLASS[s.kind]} style={{ left: pctOf(s.start), width: pctOf(s.share) }} />
        ))}
      </div>
      <div className={styles.compLabels}>
        {/* Net capital: «depositado», or «retirado neto» once more came out than went in (the overlay). */}
        <span>
          <em>
            {has("withdrawn")
              ? t("accountDetail.positionGlance.withdrawn")
              : t("accountDetail.positionGlance.deposited")}
          </em>
          <b className="mono">{formatMoney(composition.deposited)}</b>
        </span>
        {composition.left_out ? (
          <span className={styles.labelNext}>
            <em>{t("accountDetail.positionGlance.leftOut")}</em>
            <b className="mono">{formatMoney(composition.left_out)}</b>
          </span>
        ) : null}
        {has("state_bonus") && composition.state_bonus ? (
          <span className={styles.labelNext}>
            <em>{t("accountDetail.positionGlance.stateBonus")}</em>
            <b className={cn("mono", styles.stateBonus)}>{formatMoney(composition.state_bonus)}</b>
          </span>
        ) : null}
        {/* The results, at the right: one unit, so they wrap together onto a line of their own. */}
        {hasPrice || has("dividends") ? (
          <span className={styles.results}>
            {hasPrice ? (
              <span className={styles.labelRight}>
                <em>{resultLabel}</em>
                <b className={cn("mono", directionClass(composition.price_direction))}>{formatSignedMoney(composition.price)}</b>
              </span>
            ) : null}
            {has("dividends") ? (
              <span className={styles.labelRight}>
                <em>{t("accountDetail.positionGlance.dividends")}</em>
                <b className={cn("mono", styles.dividends)}>{formatSignedMoney(composition.dividends)}</b>
              </span>
            ) : null}
          </span>
        ) : null}
      </div>
      {composition.dividends_received ? (
        <p className={styles.compNote}>
          {t("accountDetail.positionGlance.dividendsReceived", { amount: formatMoney(composition.dividends_received) })}
        </p>
      ) : null}
    </Group>
  );
}

/**
 * A proxy-priced fund's basket: the ETFs it states, heaviest first, then its non-ETF rest («Otros»)
 * — ticker and name, a thin bar at its share of the fund, the % and that share of today's value.
 */
function BasketGroup({ basket }: { basket: PositionGlanceBasketDto }) {
  const { t } = useTranslation();
  return (
    <Group>
      <div className={styles.basketHead}>
        <span>{t("accountDetail.positionGlance.basket.title")}</span>
        <span className="mono">{t("accountDetail.positionGlance.basket.asOf", { date: basket.positions_date })}</span>
      </div>
      <div className={styles.basket}>
        {basket.rows.map((row) => (
          <div key={row.kind === "holding" ? row.ticker : "other"} className={styles.basketRow}>
            <span className={styles.basketName}>
              {row.kind === "holding" ? (
                <>
                  <span className="mono">{row.ticker}</span>
                  {row.name ? <span className={styles.basketFull}>{row.name}</span> : null}
                </>
              ) : (
                <span className={styles.basketOther}>{t("accountDetail.positionGlance.basket.other")}</span>
              )}
            </span>
            <span className={styles.basketBar}>
              <i className={row.kind === "other" ? styles.basketBarOther : undefined} style={{ width: pctOf(row.share) }} />
            </span>
            <span className="mono">{formatPct(row.share * 100, 1)}</span>
            <span className="mono">{formatMoney(row.value)}</span>
          </div>
        ))}
      </div>
    </Group>
  );
}

/** The ticker held through more than one cash account (broker): the shares by account. */
function BrokersGroup({ position }: { position: AccountPositionSnapshot }) {
  const { t } = useTranslation();
  const brokers = position.brokers ?? [];
  return (
    <Group>
      <Tooltip content={t("accountDetail.brokerHoldings.hint")}>
        <div className={styles.brokersTitle}>{t("accountDetail.brokerHoldings.title")}</div>
      </Tooltip>
      <div className={styles.brokers}>
        {brokers.map((h) => (
          <div key={h.cash_account_id ?? "none"} className={styles.brokerRow}>
            <span className={styles.brokerName}>{h.cash_account_name ?? t("accountDetail.brokerHoldings.noCashAccount")}</span>
            <span className="mono">{formatInstrumentUnits(h.units, position.units_kind ?? "shares")}</span>
            <span className="mono">{formatPct(h.share * 100)}</span>
            <span className="mono">{h.value != null ? formatMoney({ value: h.value, currency: position.unit }) : null}</span>
          </div>
        ))}
      </div>
    </Group>
  );
}

/** d. Día / mes / año: a zero-centred bar each, the P/L and its %. */
export function PeriodsGroup({ periods }: { periods: PositionGlanceDto["periods"] | null }) {
  const { t } = useTranslation();
  const rows = [
    { key: "day", label: t("accountDetail.positionGlance.day"), period: periods?.day },
    { key: "month", label: t("accountDetail.positionGlance.month"), period: periods?.month },
    { key: "year", label: t("accountDetail.positionGlance.year"), period: periods?.year },
  ];
  return (
    <Group className={styles.groupLast}>
      <div className={styles.periods}>
        {rows.map(({ key, label, period }) => {
          const box = period ? periodBarBox(period) : null;
          return (
            <div key={key} className={styles.periodRow}>
              <em>{label}</em>
              <div className={styles.thin}>
                {box && period ? <i className={directionClass(period.direction)} style={box} /> : null}
              </div>
              <span className={cn("mono", styles.periodAmount, period && directionClass(period.direction))}>
                {period?.pl
                  ? `${directionArrow(period.direction, true)}${formatMoney({ value: Math.abs(period.pl.value), currency: period.pl.currency })}`
                  : BLANK}
              </span>
              <span className={cn("mono", styles.periodPct)}>
                {period?.pct != null ? formatSignedPct(period.pct) : BLANK}
              </span>
            </div>
          );
        })}
      </div>
    </Group>
  );
}

/** The groups while the bundle is pending: their frames with blank text, at the loaded size. */
/** The sparkline group's frame while its data is pending (blank, at the loaded size). */
export function PendingSparklineGroup() {
  return (
    <Group>
      <div className={styles.quoteLine}>
        <span className="mono">{BLANK}</span>
      </div>
      <div className={styles.spark}>
        <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" aria-hidden="true" />
        <div className={cn("mono", styles.sparkLabels)}>
          <span>{BLANK}</span>
        </div>
      </div>
    </Group>
  );
}

/** The composition group's frame while its data is pending. */
export function PendingCompositionGroup() {
  return (
    <Group>
      <div className={styles.bracket} />
      <div className={styles.compBar} />
      <div className={styles.compLabels}>
        <span>
          <em>{BLANK}</em>
          <b className="mono">{BLANK}</b>
        </span>
      </div>
    </Group>
  );
}

function PendingRail({ shape }: { shape: PositionGlanceShape }) {
  return (
    <>
      {shape.has_pricing ? (
        <>
          <PendingSparklineGroup />
          <Group>
            <div className={styles.track}>
              <div className={styles.trackBar} />
            </div>
          </Group>
        </>
      ) : null}
      {shape.basket_rows > 0 ? (
        <Group>
          <div className={styles.basketHead}>
            <span>{BLANK}</span>
          </div>
          <div className={styles.basket}>
            {Array.from({ length: shape.basket_rows }, (_, i) => (
              <div key={i} className={styles.basketRow}>
                <span>{BLANK}</span>
              </div>
            ))}
          </div>
        </Group>
      ) : null}
      {shape.has_composition ? <PendingCompositionGroup /> : null}
      {shape.brokers >= 2 ? (
        <Group>
          <div className={styles.brokersTitle}>{BLANK}</div>
          <div className={styles.brokers}>
            {Array.from({ length: shape.brokers }, (_, i) => (
              <div key={i} className={styles.brokerRow}>
                <span>{BLANK}</span>
              </div>
            ))}
          </div>
        </Group>
      ) : null}
      <PeriodsGroup periods={null} />
    </>
  );
}

/**
 * The position page's rail (server `position_glance`, `positionGlance.ts`): the unit price since
 * first held and the price track (both absent on an account with no unit price, `pricing` null),
 * a proxy-priced fund's basket, the composition of today's value, the broker split when the
 * ticker is held through two or more, and the día / mes / año bars. `glance` undefined while the
 * page data is pending (the frames with blank figures, dimmed by the page).
 */
export function PositionGlanceRail({
  accountId,
  glance,
  position,
  pendingShape,
}: {
  accountId: number;
  glance: PositionGlanceDto | undefined;
  position: AccountPositionSnapshot | null;
  pendingShape: PositionGlanceShape | null;
}) {
  if (!glance) return <div className={styles.rail}><PendingRail shape={pendingShape ?? GUESSED_SHAPE} /></div>;
  return (
    <div className={styles.rail}>
      {glance.pricing ? (
        <>
          <QuoteGroup title={glance.title} pricing={glance.pricing} accountId={accountId} />
          <TrackGroup pricing={glance.pricing} />
        </>
      ) : null}
      {glance.basket ? <BasketGroup basket={glance.basket} /> : null}
      {glance.composition ? <CompositionGroup composition={glance.composition} priced={glance.pricing != null} /> : null}
      {position && (position.brokers?.length ?? 0) >= 2 ? <BrokersGroup position={position} /> : null}
      <PeriodsGroup periods={glance.periods} />
    </div>
  );
}

export type { PositionGlanceShape };
