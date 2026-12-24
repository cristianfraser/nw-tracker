import { Fragment, memo, useCallback, useState, type CSSProperties, type ReactNode } from "react";
import { Tooltip } from "../ui/Tooltip";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { readPref, writePref } from "../../usePersistedPref";
import { ChevronIcon } from "../ui/ChevronIcon";
import { ColorMarker } from "../ui/ColorMarker";
import { Link } from "react-router-dom";
import { cn } from "../../cn";
import { useTranslation } from "../../i18n";
import { formatMoney, formatPct } from "../../format";
import type {
  GroupGlanceCashDto,
  GroupGlanceDto,
  GroupGlancePeriodFigureDto,
  GroupGlanceRowDto,
  GroupGlanceUnitPriceDto,
  Money,
} from "../../types";
import {
  CompositionGroup,
  GlanceRail,
  GlanceTitleLine,
  PendingCompositionGroup,
  PeriodsGroup,
} from "../account/PositionGlance";
import { AccountHistoryMark } from "../account/AccountHistoryNotice";
import { formatSignedMoney, formatSignedPct, pctOf } from "../account/positionGlanceLayout";
import { loadableClass } from "../ui/Loadable";
import { moneyRoundsToZero, openByDefault, rowKey } from "./groupGlanceRows";
import styles from "./GroupGlance.module.css";
import { OffHoursMarked, offHoursPriceOf } from "../offHours/OffHoursMark";
import { dataFill } from "../../dataColors";

const BLANK = "\u00a0";

function toneClass(v: number | null | undefined): string | undefined {
  if (v == null || v === 0) return undefined;
  return v > 0 ? styles.positive : styles.negative;
}

function SignedMoney({ money }: { money: Money | null }) {
  if (!money) return <>—</>;
  return <span className={toneClass(money.value)}>{formatSignedMoney(money)}</span>;
}

/**
 * The group page's title line: the group's name, today's value and the day's P/L (server
 * `group_glance`); on a cash group the day's change of the balance, the figure its strip shows
 * (`cash.change.day`). `glance` undefined = pending: the nav's name, blank figures.
 */
export function GroupGlanceTitle({
  glance,
  fallbackTitle,
  loading = false,
}: {
  glance: GroupGlanceDto | undefined;
  fallbackTitle: string;
  loading?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <GlanceTitleLine
      // The nav's label (translated like the sidebar's) once known; the server's before.
      title={fallbackTitle || glance?.title || ""}
      value={glance?.value ?? null}
      day={glance?.cash ? glance.cash.change.day : (glance?.day ?? null)}
      dayLabel={glance?.cash ? t("groupPage.cashGlance.dayChange") : undefined}
      loading={loading}
    />
  );
}

/**
 * A row's display name: the server's label, or its i18n key translated at render (a fold's
 * with the number of rows it folds).
 */
function useRowLabel(): (row: Pick<GroupGlanceRowDto, "kind" | "label" | "label_i18n_key" | "members">) => string {
  const { t } = useTranslation();
  return (row) =>
    !row.label_i18n_key
      ? row.label
      : row.kind === "liquidated" || row.kind === "others"
        ? t(row.label_i18n_key, { count: row.members.length })
        : t(row.label_i18n_key);
}

/**
 * A cash group's balances by the currency its accounts hold (server `group_glance.cash`): a bar
 * to scale, each currency's balance in that currency (and in the display unit when it is
 * another), and at the right what the linked cards owe, when the group nets them.
 */
function CurrencyGroup({ cash, unit }: { cash: GroupGlanceCashDto; unit: string }) {
  const { t } = useTranslation();
  return (
    <div className={styles.currencies}>
      <div className={styles.stripCaption}>{t("groupPage.cashGlance.byCurrency")}</div>
      <div className={styles.currencyBar}>
        {cash.by_currency.map((c, i) => (
          <span key={c.currency} className={styles[`currency${Math.min(i, 3)}`]} style={{ width: pctOf(c.share) }} />
        ))}
      </div>
      <div className={styles.currencyLabels}>
        {cash.by_currency.map((c, i) => (
          <span key={c.currency}>
            <em>
              <i className={styles[`currency${Math.min(i, 3)}`]} />
              {c.currency.toUpperCase()}
            </em>
            <b className="mono">{formatMoney(c.native, { precision: "full" })}</b>
            {c.currency !== unit ? <small className="mono">{formatMoney(c.value)}</small> : null}
          </span>
        ))}
        {cash.linked_cards ? (
          <span className={styles.currencyCards}>
            <em>
              <Link to={cash.linked_cards.route_path}>
                {cash.linked_cards.label_i18n_key ? t(cash.linked_cards.label_i18n_key) : cash.linked_cards.label}
              </Link>
            </em>
            <b className={cn("mono", toneClass(cash.linked_cards.value.value))}>
              {formatMoney(cash.linked_cards.value)}
            </b>
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The strip under the band: the «valor hoy» composition bar (the position page's, summed over the
 * group's members by the server) | the día / mes / año bars. A cash group (`cash`): its balances
 * by currency | the change of its balance over the day, the month and the year, on the same bars.
 * Pending: their frames.
 */
export function GroupGlanceStrip({ glance, cash = false }: { glance: GroupGlanceDto | undefined; cash?: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <div className={styles.stripComposition}>
        <GlanceRail>
          {glance ? (
            glance.cash ? (
              <CurrencyGroup cash={glance.cash} unit={glance.unit} />
            ) : glance.composition ? (
              <CompositionGroup composition={glance.composition} />
            ) : null
          ) : (
            <PendingCompositionGroup />
          )}
        </GlanceRail>
      </div>
      <div className={styles.stripPeriods}>
        <GlanceRail>
          {cash ? <div className={styles.stripCaption}>{t("groupPage.cashGlance.change")}</div> : null}
          <PeriodsGroup periods={cash ? (glance?.cash?.change ?? null) : (glance?.periods ?? null)} />
        </GlanceRail>
      </div>
    </>
  );
}

const SPARK_W = 120;
const SPARK_H = 20;

/** Height 0..1 from the bottom → the spark's SVG y (1px inset top and bottom). */
function sparkY(y: number): string {
  return ((1 - y) * (SPARK_H - 2) + 1).toFixed(1);
}

/**
 * A row's one-year sparkline (server points, x/y in 0..1): the balance on the row's own scale, or
 * the chained return on the table's shared scale with a dashed 0 % line at `zeroY`.
 */
function Spark({
  points,
  zeroY,
  className,
}: {
  points: readonly { x: number; y: number }[];
  zeroY?: number;
  className?: string;
}) {
  if (points.length < 2) return <span className={styles.spark} />;
  const d = points.map((p) => `${(p.x * SPARK_W).toFixed(1)},${sparkY(p.y)}`).join(" ");
  return (
    <svg className={cn("chart-svg", styles.spark, className)} viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" aria-hidden="true">
      {zeroY != null ? (
        <line
          className={styles.sparkZero}
          x1={0}
          x2={SPARK_W}
          y1={sparkY(zeroY)}
          y2={sparkY(zeroY)}
          vectorEffect="non-scaling-stroke"
        />
      ) : null}
      <polyline points={d} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

type SparkMode = "perf" | "balance";
const SPARK_MODES: readonly SparkMode[] = ["perf", "balance"];
const SPARK_MODE_LS_KEY = "nw-tracker.groupGlance.spark";

function parseSparkMode(raw: string | null): SparkMode {
  return raw === "balance" ? "balance" : "perf";
}

/** What the sparklines draw: the chained return on the shared scale, or the row's balance. */
type SparkView = { mode: "perf"; zeroY: number } | { mode: "balance" };

function sameSparkView(a: SparkView, b: SparkView): boolean {
  return a.mode === b.mode && (a.mode !== "perf" || (b.mode === "perf" && a.zeroY === b.zeroY));
}

type RowCaret = { open: boolean; onToggle: () => void };

/** A caret is rebuilt on every render; only its state matters (`onToggle` reads the latest choices). */
function sameCaret(a: RowCaret | undefined, b: RowCaret | undefined): boolean {
  return (a == null) === (b == null) && a?.open === b?.open;
}

const GLANCE_OPEN_LS_PREFIX = "nw-tracker.groupGlance.open.";

/** Tolerant parse of the stored choices (a per-viewer convenience): anything else is no choice. */
function parseOpenChoices(raw: string | null): Record<string, boolean> {
  if (raw == null) return {};
  let parsed: unknown;
  try {
    // json-ok: only boolean entries of an object are kept below
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, boolean> = {};
  for (const [key, open] of Object.entries(parsed)) {
    if (typeof open === "boolean") out[key] = open;
  }
  return out;
}

/**
 * One line of a cash group's table: dot + name | one-year balance line | balance in the currency
 * the accounts hold | value in the unit | weight | month change | year change.
 */
type CashGlanceRowProps = {
  row: GroupGlanceRowDto;
  color: string;
  variant: "total" | "child" | "member";
  caret?: RowCaret;
};

/**
 * Memoized: a live price move gives the table a new glance whose unchanged rows keep their objects
 * (react-query's structural sharing), so only the rows it changes render again.
 */
const CashGlanceRow = memo(function CashGlanceRow({ row, color, variant, caret }: CashGlanceRowProps) {
  useDisplayPreferences();
  const { t } = useTranslation();
  const label = useRowLabel()(row);
  const sold = !row.held && variant !== "total";
  const cards = row.kind === "linked_cards";
  return (
    <div
      role="row"
      className={cn(
        styles.row,
        variant === "total" && styles.totalRow,
        variant === "member" && styles.memberRow,
        sold && styles.soldRow
      )}
    >
      <span role="cell" className={styles.nameCell}>
        {caret ? (
          <button
            type="button"
            className={cn(styles.caret, caret.open && styles.caretOpen)}
            data-disclosure=""
            aria-expanded={caret.open}
            aria-label={t(caret.open ? "groupPage.investmentGlance.collapse" : "groupPage.investmentGlance.expand", {
              name: label,
            })}
            onClick={caret.onToggle}
          >
            <ChevronIcon />
          </button>
        ) : (
          <span className={styles.caretSpace} />
        )}
        <ColorMarker color={color} className={styles.dot} />
        <Link to={row.route_path} className={styles.name} data-focus-label="">
          {label}
        </Link>
      </span>
      <span role="cell" className={styles.sparkCell}>
        <Spark points={row.spark} className={variant !== "total" ? styles.sparkChild : styles.sparkTotalPerf} />
      </span>
      <span role="cell" className={cn("mono", styles.num, styles.native)}>
        {row.native.length > 0
          ? row.native.map((m) => <span key={m.currency}>{formatMoney(m, { precision: "full" })}</span>)
          : "—"}
      </span>
      <span role="cell" className={cn("mono", styles.num, styles.value, cards && toneClass(row.value.value))}>
        {formatMoney(row.value)}
      </span>
      <span role="cell" className={styles.shareCell}>
        {sold || cards ? null : (
          <>
            <span className={styles.shareBar}>
              <i style={{ width: pctOf(row.share ?? 0), background: variant === "total" ? undefined : color }} />
            </span>
            <span className={cn("mono", styles.sharePct)}>{formatPct(row.share == null ? null : row.share * 100, 2)}</span>
          </>
        )}
      </span>
      <span role="cell" className={cn("mono", styles.num, styles.month)}>
        <SignedMoney money={row.change?.month ?? null} />
      </span>
      <span role="cell" className={cn("mono", styles.num, styles.year)}>
        <SignedMoney money={row.change?.year ?? null} />
      </span>
    </div>
  );
},
(a: CashGlanceRowProps, b: CashGlanceRowProps) =>
  a.row === b.row && a.color === b.color && a.variant === b.variant && sameCaret(a.caret, b.caret));

/** The unit price's display-unit figure is shown (in «hoy») unless the native one, under the name, says the same. */
function unitPriceDiffersFromNative(price: GroupGlanceUnitPriceDto): boolean {
  return !price.native || price.native.currency !== price.in_unit.currency;
}

/**
 * The «hoy» cell: today's value, and under it the day's P/L and % (a sold-out row: the value only).
 */
function TodayCell({ row, sold }: { row: GroupGlanceRowDto; sold: boolean }) {
  const { t } = useTranslation();
  const pl = row.period_figures?.day.pl ?? null;
  const pct = row.day_pct;
  // A sold row shows its day only when it moved today: the day it was sold (or the fold holding it).
  const showChange = sold ? !moneyRoundsToZero(pl) : pl != null || pct != null;
  const offHours = sold ? null : offHoursPriceOf(row);
  const offHoursPl = row.period_figures?.day.off_hours ?? null;
  return (
    <span role="cell" className={cn("mono", styles.num, styles.today)}>
      <span className={styles.value}>
        <OffHoursMarked price={offHours} placement="gutter" size={11}>
          <span>{formatMoney(row.value)}</span>
        </OffHoursMarked>
      </span>
      {row.unit_price && !sold && unitPriceDiffersFromNative(row.unit_price) ? (
        <span className={styles.unitPrice}>
          <span className="visually-hidden">{t("groupPage.investmentGlance.figure.unitPrice")} </span>
          {formatMoney(row.unit_price.in_unit)}
        </span>
      ) : null}
      {showChange ? (
        <span className={cn(styles.todayChange, toneClass(pl?.value ?? pct))}>
          <span className={styles.figureAmount}>
            <span className="visually-hidden">{t("groupPage.investmentGlance.figure.dayPl")} </span>
            {pl ? formatSignedMoney(pl) : "—"}
          </span>
          <span>{pct != null ? formatSignedPct(pct) : "—"}</span>
        </span>
      ) : null}
      {showChange && offHoursPl ? (
        <Tooltip content={t("dashboard.cardBreakdown.offHoursDelta")}>
          <span className={styles.offHoursChange}>
            <span className="visually-hidden">{t("dashboard.cardBreakdown.offHoursDelta")} </span>
            <OffHoursMarked price={offHours} placement="inline" size={11}>
              <span>({formatSignedMoney(offHoursPl)})</span>
            </OffHoursMarked>
          </span>
        </Tooltip>
      ) : null}
    </span>
  );
}

/**
 * A period cell (mes, año, total): the % on top, the period's P/L under it and, after a thin rule,
 * the period's net aportes in the neutral tone. The aportes line keeps its place when there are
 * none, so a row's cells line up. A sold-out row's month and year read «—».
 */
function PeriodCell({
  label,
  pct,
  figure,
  className,
  empty = false,
}: {
  /** The period's name, shown in the cell only where the row is a card (narrow frame). */
  label: string;
  pct: number | null;
  figure: GroupGlancePeriodFigureDto | null;
  className: string | undefined;
  empty?: boolean;
}) {
  const { t } = useTranslation();
  const labelLine = <span className={styles.periodLabel}>{label}</span>;
  if (empty) {
    return (
      <span role="cell" className={cn(styles.num, styles.period, className)}>
        {labelLine}
        <span className={styles.periodPct}>—</span>
      </span>
    );
  }
  const pl = figure?.pl ?? null;
  const deposits = figure?.deposits ?? null;
  const depositsShown = deposits != null && deposits.value !== 0;
  return (
    <span role="cell" className={cn(styles.num, styles.period, className)}>
      {labelLine}
      <span className={cn(styles.periodPct, toneClass(pct ?? pl?.value))}>{pct != null ? formatSignedPct(pct) : "—"}</span>
      <span className={cn(styles.figureAmount, toneClass(pl?.value))}>
        <span className="visually-hidden">{t("groupPage.investmentGlance.figure.pl")} </span>
        {pl ? formatSignedMoney(pl) : "—"}
      </span>
      <Tooltip content={depositsShown ? t("groupPage.investmentGlance.figure.deposits") : null}>
        <span
          className={cn(styles.periodDeposits, !depositsShown && styles.periodDepositsEmpty)}
          aria-hidden={depositsShown ? undefined : true}
        >
          {depositsShown ? (
            <>
              <span className="visually-hidden">{t("groupPage.investmentGlance.figure.deposits")} </span>
              {formatSignedMoney(deposits)}
            </>
          ) : (
            BLANK
          )}
        </span>
      </Tooltip>
    </span>
  );
}

/**
 * One line of the table: dot + name | hoy (value, the day's P/L and %) | sparkline | peso | mes |
 * año | total — each period its %, P/L and aportes stacked. A member row is indented by its `depth`
 * under the page's rows. A fold row (liquidated, others) has no page: a click on its name opens it, like its caret.
 */
type GlanceRowProps = {
  row: GroupGlanceRowDto;
  color: string;
  variant: "total" | "child" | "member";
  depth?: number;
  sparkView: SparkView;
  caret?: RowCaret;
};

/** Memoized like {@link CashGlanceRow}: a price move renders only the rows it changes. */
const GlanceRow = memo(function GlanceRow({ row, color, variant, depth = 1, sparkView, caret }: GlanceRowProps) {
  useDisplayPreferences();
  const { t } = useTranslation();
  const label = useRowLabel()(row);
  const sold = !row.held && variant !== "total";
  const figures = row.period_figures;
  return (
    <div
      role="row"
      className={cn(
        styles.row,
        styles.periodRow,
        variant === "total" && styles.totalRow,
        variant === "member" && styles.memberRow,
        sold && styles.soldRow
      )}
      style={variant === "member" ? ({ "--glance-depth": depth } as CSSProperties) : undefined}
    >
      <span role="cell" className={styles.nameCell}>
        {caret ? (
          <button
            type="button"
            className={cn(styles.caret, caret.open && styles.caretOpen)}
            data-disclosure=""
            aria-expanded={caret.open}
            aria-label={t(caret.open ? "groupPage.investmentGlance.collapse" : "groupPage.investmentGlance.expand", {
              name: label,
            })}
            onClick={caret.onToggle}
          >
            <ChevronIcon />
          </button>
        ) : (
          <span className={styles.caretSpace} />
        )}
        <ColorMarker color={color} className={styles.dot} />
        <span className={styles.nameStack}>
          {row.kind === "liquidated" || row.kind === "others" ? (
            // A pointer target only: the caret beside it is the control (name and state).
            // react-doctor-disable-next-line react-doctor/click-events-have-key-events
            // react-doctor-disable-next-line react-doctor/no-static-element-interactions
            <span className={cn(styles.name, styles.nameToggle)} data-row-click="" onClick={caret?.onToggle} data-focus-label="">
              {label}
            </span>
          ) : (
            <Link to={row.route_path} className={styles.name} data-focus-label="">
              {label}
            </Link>
          )}
          <AccountHistoryMark row={row} />
          {row.unit_price?.native && !sold ? (
            <span className={cn("mono", styles.nativePrice)}>
              <span className="visually-hidden">{t("groupPage.investmentGlance.figure.unitPrice")} </span>
              {formatMoney(row.unit_price.native)}
            </span>
          ) : null}
        </span>
      </span>
      <TodayCell row={row} sold={sold} />
      <span role="cell" className={styles.sparkCell}>
        <Spark
          points={sparkView.mode === "perf" ? row.perf_spark : row.spark}
          zeroY={sparkView.mode === "perf" ? sparkView.zeroY : undefined}
          className={
            variant !== "total" ? styles.sparkChild : sparkView.mode === "perf" ? styles.sparkTotalPerf : undefined
          }
        />
      </span>
      <span role="cell" className={styles.shareCell}>
        {sold ? null : (
          <>
            <span className={styles.shareBar}>
              <i style={{ width: pctOf(row.share ?? 0), background: variant === "total" || row.kind === "others" ? undefined : color }} />
            </span>
            <span className={cn("mono", styles.sharePct)}>{formatPct(row.share == null ? null : row.share * 100, 2)}</span>
          </>
        )}
      </span>
      <PeriodCell
        label={t("groupPage.investmentGlance.col.month")}
        pct={row.month_pct}
        figure={figures?.month ?? null}
        className={styles.month}
        empty={sold && periodIsQuiet(figures?.month ?? null)}
      />
      <PeriodCell
        label={t("groupPage.investmentGlance.col.year")}
        pct={row.year_pct}
        figure={figures?.year ?? null}
        className={styles.year}
        empty={sold && periodIsQuiet(figures?.year ?? null)}
      />
      <PeriodCell
        label={t("groupPage.investmentGlance.col.total")}
        pct={row.total_pct}
        figure={{ pl: row.total_pl, deposits: row.deposits }}
        className={styles.total}
      />
    </div>
  );
},
(a: GlanceRowProps, b: GlanceRowProps) =>
  a.row === b.row &&
  a.color === b.color &&
  a.variant === b.variant &&
  a.depth === b.depth &&
  sameSparkView(a.sparkView, b.sparkView) &&
  sameCaret(a.caret, b.caret));

/**
 * A period in which a row had neither P/L nor aportes: a sold row shows it as one «—», so a row
 * sold before the period reads empty, while one sold inside it shows what the period did.
 */
function periodIsQuiet(figure: GroupGlancePeriodFigureDto | null): boolean {
  return moneyRoundsToZero(figure?.pl) && moneyRoundsToZero(figure?.deposits);
}

/** A pending period cell: the loaded cell's lines (label, %, P/L, aportes rule), each blank. */
function PendingPeriodCell({ label, className }: { label: string; className: string | undefined }) {
  return (
    <span role="cell" className={cn(styles.num, styles.period, className)}>
      <span className={styles.periodLabel}>{label}</span>
      <span className={styles.periodPct}>{BLANK}</span>
      <span className={styles.figureAmount}>{BLANK}</span>
      <span className={cn(styles.periodDeposits, styles.periodDepositsEmpty)} aria-hidden>
        {BLANK}
      </span>
    </span>
  );
}

/**
 * A pending row: the name from the nav tree and the loaded row's cells with every line blank
 * (the same classes and line count as `GlanceRow` / `CashGlanceRow`), so the table keeps its
 * height when the figures land.
 */
function PendingRow({
  label,
  total = false,
  cash = false,
  depth = 0,
  sold = false,
}: {
  label: string;
  total?: boolean;
  cash?: boolean;
  /** A row that holds nothing: the loaded table's sold style (shorter, muted). */
  sold?: boolean;
  /** 0 = a page row; deeper = a member row under an open pending row (indented like `GlanceRow`). */
  depth?: number;
}) {
  const { t } = useTranslation();
  const member = depth > 0;
  const memberStyle = member && !cash ? ({ "--glance-depth": depth } as CSSProperties) : undefined;
  const nameCell = (
    <span role="cell" className={styles.nameCell}>
      <span className={styles.caretSpace} />
      <span className={cn(styles.dot, styles.dotPending)} />
      <span className={styles.name}>{label || BLANK}</span>
    </span>
  );
  const sparkCell = <span role="cell" className={styles.sparkCell} />;
  const shareCell = (
    <span role="cell" className={styles.shareCell}>
      <span className={styles.shareBar} />
      <span className={cn("mono", styles.sharePct)}>{BLANK}</span>
    </span>
  );
  if (cash) {
    return (
      <div role="row" className={cn(styles.row, total && styles.totalRow, member && styles.memberRow, sold && styles.soldRow)}>
        {nameCell}
        {sparkCell}
        <span role="cell" className={cn("mono", styles.num, styles.native)}>
          <span>{BLANK}</span>
        </span>
        <span role="cell" className={cn("mono", styles.num, styles.value)}>
          {BLANK}
        </span>
        {shareCell}
        <span role="cell" className={cn("mono", styles.num, styles.month)}>
          {BLANK}
        </span>
        <span role="cell" className={cn("mono", styles.num, styles.year)}>
          {BLANK}
        </span>
      </div>
    );
  }
  return (
    <div
      role="row"
      className={cn(styles.row, styles.periodRow, total && styles.totalRow, member && styles.memberRow, sold && styles.soldRow)}
      style={memberStyle}
    >
      {nameCell}
      <span role="cell" className={cn("mono", styles.num, styles.today)}>
        <span className={styles.value}>{BLANK}</span>
        <span className={styles.todayChange}>
          <span className={styles.figureAmount}>{BLANK}</span>
        </span>
      </span>
      {sparkCell}
      {shareCell}
      <PendingPeriodCell label={t("groupPage.investmentGlance.col.month")} className={styles.month} />
      <PendingPeriodCell label={t("groupPage.investmentGlance.col.year")} className={styles.year} />
      <PendingPeriodCell label={t("groupPage.investmentGlance.col.total")} className={styles.total} />
    </div>
  );
}

/**
 * The children table (server `group_glance`): the group's own row first, a hairline, then one
 * row per child heaviest first, a row with rows under it opening them (indented under a caret, at
 * any depth; `openByDefault`, toggles kept per page), sold-out children last and muted — two or
 * more folded by the server into one «Liquidadas (n)» row, closed until opened. The sparkline column
 * draws each row's chained return on one shared scale (default) or its balance, one choice kept for
 * every group page. «hoy» is today's value over the day's P/L and %; mes, año and total stack the
 * %, the P/L and the period's aportes (lifetime for total). One row list at every width: a
 * container query drops año on a middle frame and, narrow, turns each row into a card — name and
 * hoy on one line, mes / año / total side by side under it, each naming itself (no horizontal
 * scroll). Each dot takes the child's chart
 * colour (`colorFor`, the page's group colour maps), so dot, band and bar match.
 *
 * A cash group (`cash`): the same rows without return figures — the line is always the balance,
 * the columns the balance in the currency the accounts hold, the value in the unit, the weight
 * and the month's and year's change; the linked cards are a row of their own (negative). Narrow,
 * it keeps name, balance and value.
 */
/**
 * A row of the pending table, from the nav tree before the glance is in: its key as the loaded
 * row's (`rowKey`: `g:<slug>` for a group, `a:<id>` for an account), its label and the rows under it.
 */
export type GlancePendingNode = {
  key: string;
  label: string;
  /** Holds nothing (a sold-out row, the liquidated fold): drawn as the loaded table draws it. */
  sold?: boolean;
  children: readonly GlancePendingNode[];
};

/**
 * The pending rows, opened by the loaded table's rule: the viewer's stored choice, else open when
 * every row under it is a group (`openByDefault`; the nav tree lists only held rows). Like the
 * glance (server `rowsUnder`), a group row carries its members at any depth, except on a cash
 * glance (`oneLevel`), where only a page row carries them.
 */
function pendingRowsOf(
  nodes: readonly GlancePendingNode[],
  openChoices: Record<string, boolean>,
  oneLevel: boolean
): { path: string; label: string; depth: number; sold: boolean }[] {
  const out: { path: string; label: string; depth: number; sold: boolean }[] = [];
  const walk = (node: GlancePendingNode, depth: number, path: string) => {
    out.push({ path, label: node.label, depth, sold: node.sold === true });
    const hasMembers = (!oneLevel || depth === 0) && node.children.length > 0;
    const open =
      hasMembers && (openChoices[path] ?? node.children.every((c) => c.key.startsWith("g:")));
    if (open) for (const c of node.children) walk(c, depth + 1, `${path}>${c.key}`);
  };
  for (const n of nodes) walk(n, 0, n.key);
  return out;
}

/** The pending rows grouped as the loaded table groups them: one rowgroup per page row and its members. */
function pendingRowGroups<R extends { depth: number }>(rows: readonly R[]): [R, ...R[]][] {
  const groups: [R, ...R[]][] = [];
  for (const r of rows) {
    const current = groups.at(-1);
    if (r.depth === 0 || current === undefined) groups.push([r]);
    else current.push(r);
  }
  return groups;
}

export function GroupGlanceTable({
  glance,
  slug,
  title,
  pendingTree,
  colorFor,
  totalColor,
  loading = false,
  cash = false,
}: {
  glance: GroupGlanceDto | undefined;
  /** A cash group's table (known from the nav node before the glance is in). */
  cash?: boolean;
  /** The group's name (the pending total row's). */
  title: string;
  /** The group's slug (the glance's), so the pending rows read the viewer's stored open choices. */
  slug: string;
  /** The nav node's children (and theirs), for the pending rows. */
  pendingTree: readonly GlancePendingNode[];
  colorFor: (row: GroupGlanceRowDto) => string;
  /** The total row's dot (the group's own colour). */
  totalColor: string;
  loading?: boolean;
}) {
  const { t } = useTranslation();
  // The viewer's open/closed choices, kept per page; a row without one follows `openByDefault`.
  const storageKey = `${GLANCE_OPEN_LS_PREFIX}${glance?.slug ?? slug}`;
  const [choices, setChoices] = useState<{ key: string; open: Record<string, boolean> }>(() => ({
    key: storageKey,
    open: parseOpenChoices(readPref(storageKey)),
  }));
  // Another page (or the slug arriving after the pending frame) reads its own stored choices.
  const openChoices = choices.key === storageKey ? choices.open : parseOpenChoices(readPref(storageKey));
  // Reads the latest choices: a memoized row keeps the caret of the render it last drew.
  const persist = glance != null;
  const toggle = useCallback(
    (key: string, current: boolean) => {
      setChoices((prev) => {
        const base = prev.key === storageKey ? prev.open : parseOpenChoices(readPref(storageKey));
        const next = { ...base, [key]: !current };
        if (persist) writePref(storageKey, JSON.stringify(next));
        return { key: storageKey, open: next };
      });
    },
    [storageKey, persist]
  );
  // One choice for every group page.
  const [sparkMode, setSparkModeState] = useState<SparkMode>(() => parseSparkMode(readPref(SPARK_MODE_LS_KEY)));
  const setSparkMode = (mode: SparkMode) => {
    setSparkModeState(mode);
    writePref(SPARK_MODE_LS_KEY, mode);
  };
  const sparkView: SparkView | undefined = glance
    ? sparkMode === "perf"
      ? { mode: "perf", zeroY: glance.perf_zero_y }
      : { mode: "balance" }
    : undefined;
  const pendingRows = glance ? [] : pendingRowsOf(pendingTree, openChoices, cash);
  const rowOpen = (row: GroupGlanceRowDto) => row.members.length > 0 && (openChoices[rowKey(row)] ?? openByDefault(row));
  /**
   * A row and, while open, the rows under it, at any depth. A row's colour is its parent's, the
   * page's rows their own; a fold (liquidated, others) passes on the colour its list has. Open choices are
   * kept by the row's path (a page row's is its own key; a row that gets folded starts over).
   */
  const renderRow = (
    row: GroupGlanceRowDto,
    depth: number,
    path: string,
    inherited: string | null,
    view: SparkView
  ): ReactNode => {
    const folded = row.kind === "liquidated" || row.kind === "others";
    const color = folded ? "transparent" : (inherited ?? dataFill(colorFor(row)));
    const hasMembers = row.members.length > 0;
    const open = hasMembers && (openChoices[path] ?? openByDefault(row));
    const membersView: SparkView =
      view.mode === "perf" && row.members_perf_zero_y != null ? { mode: "perf", zeroY: row.members_perf_zero_y } : view;
    return (
      <Fragment key={path}>
        <GlanceRow
          row={row}
          color={color}
          variant={depth === 0 ? "child" : "member"}
          depth={depth}
          sparkView={view}
          caret={hasMembers ? { open, onToggle: () => toggle(path, open) } : undefined}
        />
        {open
          ? row.members.map((m) =>
              renderRow(m, depth + 1, `${path}>${rowKey(m)}`, folded ? inherited : color, membersView)
            )
          : null}
      </Fragment>
    );
  };
  if (cash) {
    return (
      <div className={loadableClass(loading, styles.frame)}>
        {/* A CSS grid of subgrid rows: a real <table> would fight the layout. */}
        {/* react-doctor-disable-next-line react-doctor/prefer-tag-over-role */}
        <div className={styles.yearFrame}>
          <div
            role="table"
            data-select-list="" className={cn(styles.table, styles.tableCash)}
            aria-label={t("groupPage.cashGlance.tableLabel", { name: title })}
          >
            <div role="row" className={cn(styles.row, styles.headRow)} data-list-head="">
              <span role="columnheader" className={styles.nameCell}>
                <span className="visually-hidden">{t("groupPage.investmentGlance.col.name")}</span>
              </span>
              <span role="columnheader" className={cn(styles.sparkCell, styles.num)}>
                {t("groupPage.cashGlance.col.spark")}
              </span>
              <span role="columnheader" className={cn(styles.num, styles.native)}>
                {t("groupPage.cashGlance.col.native")}
              </span>
              <span role="columnheader" className={cn(styles.num, styles.value)}>
                {t("groupPage.investmentGlance.col.value")}
              </span>
              <span role="columnheader" className={styles.shareCell}>
                {t("groupPage.investmentGlance.col.share")}
              </span>
              <span role="columnheader" className={cn(styles.num, styles.month)}>
                {t("groupPage.investmentGlance.col.month")}
              </span>
              <span role="columnheader" className={cn(styles.num, styles.year)}>
                {t("groupPage.investmentGlance.col.year")}
              </span>
            </div>
            {glance ? (
              <>
                <CashGlanceRow row={glance.total} color={totalColor} variant="total" />
                {glance.rows.map((row) => {
                  const key = rowKey(row);
                  const color = dataFill(colorFor(row));
                  const open = rowOpen(row);
                  return (
                    <div key={key} role="rowgroup" className={styles.rowGroup}>
                      <CashGlanceRow
                        row={row}
                        color={color}
                        variant="child"
                        caret={row.members.length > 0 ? { open, onToggle: () => toggle(key, open) } : undefined}
                      />
                      {open
                        ? row.members.map((m) => <CashGlanceRow key={rowKey(m)} row={m} color={color} variant="member" />)
                        : null}
                    </div>
                  );
                })}
              </>
            ) : (
              <>
                <PendingRow label={title} total cash />
                {pendingRowGroups(pendingRows).map((group) => (
                  <div key={group[0].path} role="rowgroup" className={styles.rowGroup}>
                    {group.map((r) => (
                      <PendingRow key={r.path} label={r.label} depth={r.depth} sold={r.sold} cash />
                    ))}
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className={loadableClass(loading, styles.frame)}>
      {/* A CSS grid of subgrid rows: a real <table> would fight the layout. */}
      {/* react-doctor-disable-next-line react-doctor/prefer-tag-over-role */}
      <div className={styles.yearFrame}>
        <div role="table" data-select-list="" className={styles.table} aria-label={t("groupPage.investmentGlance.tableLabel", { name: title })}>
          <div role="row" className={cn(styles.row, styles.headRow)} data-list-head="">
            <span role="columnheader" className={styles.nameCell}>
              <span className="visually-hidden">{t("groupPage.investmentGlance.col.name")}</span>
            </span>
            <span role="columnheader" className={cn(styles.num, styles.today)}>
              {t("groupPage.investmentGlance.col.today")}
            </span>
            <span role="columnheader" className={styles.sparkCell}>
              <span
                className={cn("surface-controls__set", styles.sparkToggle)}
                role="group"
                aria-label={t("groupPage.investmentGlance.sparkMode.label")}
              >
                {SPARK_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={mode === sparkMode ? "is-on" : undefined}
                    aria-pressed={mode === sparkMode}
                    onClick={() => setSparkMode(mode)}
                  >
                    {t(`groupPage.investmentGlance.sparkMode.${mode}`)}
                  </button>
                ))}
              </span>
            </span>
            <span role="columnheader" className={styles.shareCell}>
              {t("groupPage.investmentGlance.col.share")}
            </span>
            <span role="columnheader" className={cn(styles.num, styles.month)}>
              {t("groupPage.investmentGlance.col.month")}
            </span>
            <span role="columnheader" className={cn(styles.num, styles.year)}>
              {t("groupPage.investmentGlance.col.year")}
            </span>
            <span role="columnheader" className={cn(styles.num, styles.total)}>
              {t("groupPage.investmentGlance.col.total")}
            </span>
          </div>
          {glance && sparkView ? (
            <>
              <GlanceRow row={glance.total} color={totalColor} variant="total" sparkView={sparkView} />
              {glance.rows.map((row) => (
                <div key={rowKey(row)} role="rowgroup" className={styles.rowGroup}>
                  {renderRow(row, 0, rowKey(row), null, sparkView)}
                </div>
              ))}
            </>
          ) : (
            <>
              <PendingRow label={title} total />
              {pendingRowGroups(pendingRows).map((group) => (
                <div key={group[0].path} role="rowgroup" className={styles.rowGroup}>
                  {group.map((r) => (
                    <PendingRow key={r.path} label={r.label} depth={r.depth} sold={r.sold} />
                  ))}
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
