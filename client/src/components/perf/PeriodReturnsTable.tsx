import type { CSSProperties, ReactNode } from "react";
import { Tooltip } from "../ui/Tooltip";
import { BenchmarkSelectOptions, benchmarkOptionLabel } from "../../benchmarkLabels";
import { cn } from "../../cn";
import { formatGroupedDecimal, formatMoney, formatPct } from "../../format";
import { useTranslation } from "../../i18n";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { useBenchmarks, useHeldBenchmarkComparison } from "../../queries/hooks";
import { useSurfaceBenchmark } from "../../surfaceDisplayPrefs";
import type {
  BenchmarkComparisonCell,
  BenchmarkComparisonPayload,
  BenchmarkOption,
  PeriodReturnCell,
  PeriodReturnKey,
  PeriodReturnsPayload,
} from "../../types";
import { loadableClass } from "../ui/Loadable";
import styles from "./PeriodReturnsTable.module.css";
import type { DisplayUnit } from "../../queries/keys";

const PERIOD_LABEL_KEY: Record<PeriodReturnKey, string> = {
  d1: "periodReturns.d1",
  w1: "periodReturns.w1",
  mtd: "periodReturns.mtd",
  ytd: "periodReturns.ytd",
  y1: "periodReturns.y1",
  y3: "periodReturns.y3",
  y5: "periodReturns.y5",
  total: "periodReturns.total",
};

/** Periods the lists show while the payload loads (blank rows, the loaded lists' usual height). */
const COMPACT_PENDING_PERIODS: readonly PeriodReturnKey[] = ["d1", "w1", "mtd", "ytd", "total"];
const FULL_PENDING_PERIODS: readonly PeriodReturnKey[] = ["d1", "w1", "mtd", "ytd", "y1", "total"];

const BLANK = " ";
/** A figure the server sent as null once its payload is in (blank is only for «still loading»). */
const DASH = "—";

/** A figure's name for a screen reader (the column labels are visual only). */
function SrLabel({ children }: { children: string }) {
  return <span className="visually-hidden">{children} </span>;
}

function toneClass(n: number | null | undefined): string | undefined {
  if (n == null || !Number.isFinite(n) || n === 0) return undefined;
  return n > 0 ? styles.up : styles.down;
}

type BenchmarkComparisonProps = {
  options: readonly BenchmarkOption[];
  selected: string;
  onSelect: (slug: string) => void;
  /** Null while loading. In the list's unit, or (held, just after the list flipped) the last one. */
  data: BenchmarkComparisonPayload | null;
  /** `data` is held from before (a unit switch): its figures dim. */
  loading: boolean;
};

type ListRow = {
  period: PeriodReturnKey;
  cell: PeriodReturnCell | null;
  bench: BenchmarkComparisonCell | undefined;
};

/**
 * One line per period carrying a figure of its own — a % or a P/L (a period with neither, e.g. 5Y
 * on a two-year history, is left out; a null % then prints «—»); while the payload loads, the
 * `pending` periods with blank figures. The set does not depend on the comparison, so it does not
 * change when that lands.
 */
function listRows(
  data: PeriodReturnsPayload | null,
  comparison: BenchmarkComparisonProps,
  pending: readonly PeriodReturnKey[]
): ListRow[] {
  const benchByPeriod = new Map<PeriodReturnKey, BenchmarkComparisonCell>();
  for (const c of comparison.data?.periods ?? []) benchByPeriod.set(c.period, c);
  if (data == null) return pending.map((period) => ({ period, cell: null, bench: undefined }));
  return data.periods
    .filter((c) => c.pct != null || c.nominal_pl != null)
    .map((cell) => ({ period: cell.period, cell, bench: benchByPeriod.get(cell.period) }));
}

/** The heading row both lists share: the title and the «vs <benchmark> ▾» picker. */
function ReturnsHeading({
  title,
  titleAs: Title,
  comparison,
}: {
  title: ReactNode;
  titleAs: "h2" | "h3";
  comparison: BenchmarkComparisonProps;
}) {
  const { t } = useTranslation();
  return (
    <div className="chart-panel-title-row">
      <Title>{title}</Title>
      <label className={styles.picker}>
        <span>{t("periodReturns.versus")}</span>
        <select
          className={styles.pickerSelect}
          aria-label={t("periodReturns.compareWith")}
          value={comparison.selected}
          onChange={(e) => comparison.onSelect(e.target.value)}
        >
          <BenchmarkSelectOptions t={t} options={comparison.options} />
        </select>
      </label>
    </div>
  );
}

/**
 * The Δ bar: your P/L minus the benchmark's, from a zero mid-track — right (green) when you did
 * better, left (red) when you lagged — on the list's shared scale (`max`, the largest |Δ| among
 * the rows that draw one). Geometry only; the figure is the server's.
 */
function DeltaBar({ delta, max, title }: { delta: number | null | undefined; max: number; title: string }) {
  let fill: { style: CSSProperties; className: string | undefined } | null = null;
  if (delta != null && delta !== 0 && Number.isFinite(delta) && max > 0) {
    const w = Math.min(1, Math.abs(delta) / max) * 50;
    fill =
      delta > 0
        ? { style: { left: "50%", width: `${w}%` }, className: styles.fillUp }
        : { style: { left: `${50 - w}%`, width: `${w}%` }, className: styles.fillDown };
  }
  return (
    <Tooltip content={title} focusable={false}>
      <span className={styles.deltaBar} aria-hidden>
        <span className={styles.track}>
          <span className={styles.zero} style={{ left: "50%" }} />
          {fill ? <span className={cn(styles.fill, fill.className)} style={fill.style} /> : null}
        </span>
      </span>
    </Tooltip>
  );
}

/**
 * What both lists format with: each figure in its own payload's unit (a held comparison may
 * briefly be in another than the list), blank while its payload loads, «—» once a null is in.
 */
function useListFigures(displayUnit: DisplayUnit, comparison: BenchmarkComparisonProps, loading: boolean | undefined) {
  const { t } = useTranslation();
  const selected = comparison.options.find((o) => o.slug === comparison.selected);
  const benchLabel = selected ? benchmarkOptionLabel(t, selected) : "";
  const benchPending = comparison.data == null;
  const benchUnit = comparison.data?.unit;
  const money = (n: number | null | undefined) => (n != null ? formatMoney({ value: n, currency: displayUnit }) : null);
  const benchMoney = (n: number | null | undefined) =>
    n != null && benchUnit != null ? formatMoney({ value: n, currency: benchUnit }) : null;
  const pctText = (n: number | null | undefined) => (n != null ? formatPct(n * 100) : null);
  const deltaText = (n: number | null | undefined) => {
    if (n == null || benchUnit == null) return null;
    const m = formatMoney({ value: n, currency: benchUnit });
    return t("periodReturns.delta", { amount: n > 0 ? `+${m}` : m });
  };
  const ppText = (n: number | null | undefined) =>
    n == null
      ? null
      : t("periodReturns.deltaPp", { pp: `${n > 0 ? "+" : ""}${formatGroupedDecimal(n * 100, 2)}` });
  const shadowMadeText = (n: number | null | undefined) => {
    const m = benchMoney(n);
    return m == null ? null : t("periodReturns.shadowMade", { amount: m });
  };
  const perYear = (n: number) => t("periodReturns.annualizedValue", { pct: formatPct(n * 100) });
  const irrText = (n: number | null | undefined, annual: boolean | undefined) =>
    n == null ? null : t(annual ? "periodReturns.irrAnnual" : "periodReturns.irr", { pct: formatPct(n * 100) });
  return {
    t,
    benchLabel,
    benchPending,
    benchDim: cn((benchPending || comparison.loading) && !loading && styles.pending),
    money,
    benchMoney,
    pctText,
    deltaText,
    ppText,
    shadowMadeText,
    perYear,
    irrText,
    /** Own figures are blank only on a pending row (no cell). */
    own: (cell: PeriodReturnCell | null, s: string | null) => (cell == null ? BLANK : (s ?? DASH)),
    /** The benchmark's figures are blank while the comparison loads. */
    benchFig: (s: string | null) => (benchPending ? BLANK : (s ?? DASH)),
    srBench: (figure: string) => t("periodReturns.srBench", { benchmark: benchLabel, figure }),
    benchTitle: (b: BenchmarkComparisonCell | undefined): string | undefined => {
      if (benchPending) return undefined;
      return b?.benchmark_pct == null
        ? t("periodReturns.benchmarkUnavailable", { benchmark: benchLabel })
        : t("periodReturns.shadowTitle", { benchmark: benchLabel, start: b.window_start_date ?? "—" });
    },
  };
}

/** The group heads over the figure columns: you, the benchmark (its swatch and name), the difference. */
function GroupHeads({ benchLabel, rowClass, diffSpan }: { benchLabel: string; rowClass: string | undefined; diffSpan: 1 | 2 }) {
  const { t } = useTranslation();
  return (
    <div className={cn(rowClass, styles.groupHead)} data-list-head="" aria-hidden>
      <span />
      <span className={styles.groupSpan2}>{t("periodReturns.groupYou")}</span>
      <span className={styles.groupSpan2}>
        <span className={styles.swatch} />
        {benchLabel}
      </span>
      <span className={diffSpan === 2 ? styles.groupSpan2 : undefined}>{t("periodReturns.groupDifference")}</span>
    </div>
  );
}

/**
 * Rentabilidad — one line per period with a return, in the payload's order, its figures in three
 * groups: yours (the chained flow-adjusted %, its yearly rate under it on windows over a year;
 * the P/L, the money's IRR under it), the benchmark's with the same flows (its %, the P/L it would
 * have made and its IRR), and the difference (Δ P/L, the % gap in points under it, and a bar from
 * zero on the list's scale — the Total, which dwarfs the others, keeps its figures and draws
 * none). Every figure is server-computed. Group and column heads sit over the list while one line
 * per period fits its frame; narrower (a container query on the frame, never the viewport) each
 * period is three lines: %, P/L and Δ; the bar; the benchmark's figures, muted.
 */
function PeriodReturnsFullList({
  title,
  titleAs,
  data,
  displayUnit,
  comparison,
  loading,
}: {
  title: ReactNode;
  titleAs: "h2" | "h3";
  data: PeriodReturnsPayload | null;
  displayUnit: DisplayUnit;
  comparison: BenchmarkComparisonProps;
  loading?: boolean;
}) {
  const f = useListFigures(displayUnit, comparison, loading);
  const { t } = f;
  const rows = listRows(data, comparison, FULL_PENDING_PERIODS);
  const barMax = Math.max(
    0,
    ...rows.filter((r) => r.period !== "total").map((r) => Math.abs(r.bench?.delta_pl ?? 0))
  );
  const yearly = (n: number | null | undefined) =>
    n != null ? (
      <Tooltip content={t("periodReturns.annualizedTitle")}>
        <span className={styles.sub}>{f.perYear(n)}</span>
      </Tooltip>
    ) : null;
  // A pending figure keeps the second line the loaded one will carry, so the row does not grow
  // when the payload lands.
  const pendingSub = <span className={styles.sub}>{BLANK}</span>;
  const irrSub = (n: number | null | undefined, annual: boolean | undefined, pending: boolean) =>
    pending ? (
      pendingSub
    ) : (
      <Tooltip content={t("periodReturns.irrTitle")}>
        <span className={styles.sub}>{f.irrText(n, annual) ?? DASH}</span>
      </Tooltip>
    );
  const cellTitle = (cell: PeriodReturnCell | null): string | undefined => {
    if (cell == null || loading) return undefined;
    if (cell.window_start_date) return t("periodReturns.windowTitleDate", { start: cell.window_start_date });
    if (cell.window_start_month) {
      return t("periodReturns.windowTitle", { start: cell.window_start_month, months: cell.months });
    }
    return undefined;
  };
  const barTitle = t("periodReturns.deltaBarTitle", { benchmark: f.benchLabel });

  return (
    <>
      <ReturnsHeading title={title} titleAs={titleAs} comparison={comparison} />
      {rows.length === 0 ? <p className={styles.empty}>{t("periodReturns.empty")}</p> : null}
      <div data-select-list="" className={styles.frame} hidden={rows.length === 0}>
        <div role="list" className={loadableClass(loading, styles.full)} aria-busy={loading || undefined}>
          <GroupHeads benchLabel={f.benchLabel} rowClass={styles.fullRow} diffSpan={2} />
          <div className={cn(styles.fullRow, styles.colHead)} data-list-head="" aria-hidden>
            <span />
            <span>{t("periodReturns.colPct")}</span>
            <span>{t("periodReturns.colPl")}</span>
            <span>{t("periodReturns.colPct")}</span>
            <span>{t("periodReturns.colPl")}</span>
            <span>{t("periodReturns.colPl")}</span>
            <span />
          </div>
          {rows.map(({ period, cell, bench: b }) => {
            const benchDetail = [
              [t("periodReturns.srReturn"), f.pctText(b?.benchmark_pct)],
              [t("periodReturns.annualizedTitle"), b?.benchmark_annualized_pct != null ? f.perYear(b.benchmark_annualized_pct) : null],
              [t("periodReturns.srPl"), f.benchMoney(b?.shadow_pl)],
              [t("periodReturns.srIrr"), f.irrText(b?.shadow_irr_pct, b?.irr_annualized)],
            ]
              .filter((piece): piece is [string, string] => piece[1] != null)
              .map(([label, text]) => [label, text.replace(/ /g, "\u00a0")] as const);
            return (
              <div key={period} role="listitem" className={cn(styles.fullRow, period === "total" && styles.total)}>
                <span className={styles.label}>{t(PERIOD_LABEL_KEY[period])}</span>
                <Tooltip content={cellTitle(cell)}>
                  <span className={cn("mono", styles.num)}>
                    <SrLabel>{t("periodReturns.srReturn")}</SrLabel>
                    <span className={toneClass(cell?.pct)}>{f.own(cell, f.pctText(cell?.pct))}</span>
                    {cell == null ? (period === "total" ? pendingSub : null) : yearly(cell.annualized_pct)}
                  </span>
                </Tooltip>
                <span className={cn("mono", styles.num)}>
                  <SrLabel>{t("periodReturns.srPl")}</SrLabel>
                  <span className={toneClass(cell?.nominal_pl)}>{f.own(cell, f.money(cell?.nominal_pl))}</span>
                  <span className={f.benchDim}>
                    <SrLabel>{t("periodReturns.srIrr")}</SrLabel>
                    {irrSub(b?.real_irr_pct, b?.irr_annualized, f.benchPending)}
                  </span>
                </span>
                <Tooltip content={f.benchTitle(b)}>
                  <span className={cn("mono", styles.num, styles.muted, styles.wideOnly, f.benchDim)}>
                    <SrLabel>{f.srBench(t("periodReturns.srReturn"))}</SrLabel>
                    <span>{f.benchFig(f.pctText(b?.benchmark_pct))}</span>
                    {f.benchPending ? (period === "total" ? pendingSub : null) : yearly(b?.benchmark_annualized_pct)}
                  </span>
                </Tooltip>
                <Tooltip content={f.benchTitle(b)}>
                  <span className={cn("mono", styles.num, styles.muted, styles.wideOnly, f.benchDim)}>
                    <SrLabel>{f.srBench(t("periodReturns.srPl"))}</SrLabel>
                    <span>{f.benchFig(f.benchMoney(b?.shadow_pl))}</span>
                    <SrLabel>{f.srBench(t("periodReturns.srIrr"))}</SrLabel>
                    {irrSub(b?.shadow_irr_pct, b?.irr_annualized, f.benchPending)}
                  </span>
                </Tooltip>
                <span className={cn("mono", styles.num, styles.delta, f.benchDim)}>
                  <SrLabel>{t("periodReturns.srDelta", { benchmark: f.benchLabel })}</SrLabel>
                  <span className={toneClass(b?.delta_pl)}>{f.benchFig(f.deltaText(b?.delta_pl))}</span>
                  <SrLabel>{t("periodReturns.srDeltaPct", { benchmark: f.benchLabel })}</SrLabel>
                  <span className={styles.sub}>{f.benchPending ? BLANK : (f.ppText(b?.delta_pct) ?? DASH)}</span>
                </span>
                {period === "total" ? (
                  <span className={styles.deltaBar} aria-hidden />
                ) : (
                  <DeltaBar delta={f.benchPending ? null : b?.delta_pl} max={barMax} title={barTitle} />
                )}
                <Tooltip content={f.benchTitle(b)}>
                  <span className={cn("mono", styles.detail, f.benchDim)}>
                    <span className={styles.swatch} />
                    {benchDetail.length
                      ? benchDetail.map(([label, text], i) => (
                          <span key={label}>
                            {i > 0 ? <span aria-hidden>{" · "}</span> : null}
                            <SrLabel>{f.srBench(label)}</SrLabel>
                            {text}
                          </span>
                        ))
                      : f.benchFig(null)}
                  </span>
                </Tooltip>
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}

/**
 * Rentabilidad as a short list (a page that places it beside a chart): one line per period the
 * payload has a return for, in three groups — yours (%, P/L), the benchmark's with the same flows
 * (%, the P/L it would have made), the difference (Δ P/L) — under group and column heads, a
 * hairline under each line. Narrower (a container query on its frame) each period is two lines:
 * yours, then the benchmark's figures and Δ, muted. Every figure is the payload's and the
 * comparison's, as in the full list.
 */
function PeriodReturnsCompactList({
  title,
  titleAs,
  data,
  displayUnit,
  comparison,
  loading,
}: {
  title: ReactNode;
  titleAs: "h2" | "h3";
  data: PeriodReturnsPayload | null;
  displayUnit: DisplayUnit;
  comparison: BenchmarkComparisonProps;
  loading?: boolean;
}) {
  const f = useListFigures(displayUnit, comparison, loading);
  const { t } = f;
  const rows = listRows(data, comparison, COMPACT_PENDING_PERIODS);
  return (
    <>
      <ReturnsHeading title={title} titleAs={titleAs} comparison={comparison} />
      {rows.length === 0 ? <p className={styles.empty}>{t("periodReturns.empty")}</p> : null}
      <div data-select-list="" className={styles.compactFrame} hidden={rows.length === 0}>
        <div role="list" className={loadableClass(loading, styles.compact)} aria-busy={loading || undefined}>
          <GroupHeads benchLabel={f.benchLabel} rowClass={styles.compactRow} diffSpan={1} />
          <div className={cn(styles.compactRow, styles.colHead)} data-list-head="" aria-hidden>
            <span />
            <span>{t("periodReturns.colPct")}</span>
            <span>{t("periodReturns.colPl")}</span>
            <span>{t("periodReturns.colPct")}</span>
            <span>{t("periodReturns.colPl")}</span>
            <span>{t("periodReturns.colPl")}</span>
          </div>
          {rows.map(({ period, cell, bench: b }) => (
            <div key={period} role="listitem" className={cn(styles.compactRow, period === "total" && styles.total)}>
              <span className={styles.label}>{t(PERIOD_LABEL_KEY[period])}</span>
              <span className={cn("mono", styles.num, toneClass(cell?.pct))}>
                <SrLabel>{t("periodReturns.srReturn")}</SrLabel>
                {f.own(cell, f.pctText(cell?.pct))}
              </span>
              <span className={cn("mono", styles.num, toneClass(cell?.nominal_pl))}>
                <SrLabel>{t("periodReturns.srPl")}</SrLabel>
                {f.own(cell, f.money(cell?.nominal_pl))}
              </span>
              <Tooltip content={f.benchTitle(b)}>
                <span className={cn("mono", styles.num, styles.muted, styles.wideOnly, f.benchDim)}>
                  <SrLabel>{f.srBench(t("periodReturns.srReturn"))}</SrLabel>
                  {f.benchFig(f.pctText(b?.benchmark_pct))}
                </span>
              </Tooltip>
              <Tooltip content={f.benchTitle(b)}>
                <span className={cn("mono", styles.num, styles.muted, styles.wideOnly, f.benchDim)}>
                  <SrLabel>{f.srBench(t("periodReturns.srPl"))}</SrLabel>
                  {f.benchFig(f.benchMoney(b?.shadow_pl))}
                </span>
              </Tooltip>
              <span className={cn("mono", styles.num, styles.delta, styles.wideOnly, toneClass(b?.delta_pl), f.benchDim)}>
                <SrLabel>{t("periodReturns.srDelta", { benchmark: f.benchLabel })}</SrLabel>
                {f.benchFig(f.deltaText(b?.delta_pl))}
              </span>
              <Tooltip content={f.benchTitle(b)}>
                <span className={cn("mono", styles.detail, f.benchDim)}>
                  <span className={styles.swatch} />
                  <span>
                    <SrLabel>{f.srBench(t("periodReturns.srReturn"))}</SrLabel>
                    {f.benchFig(f.pctText(b?.benchmark_pct))}
                  </span>
                  <span aria-hidden>{" · "}</span>
                  <span>
                    <SrLabel>{f.srBench(t("periodReturns.srPl"))}</SrLabel>
                    {f.benchFig(f.shadowMadeText(b?.shadow_pl))}
                  </span>
                  <span aria-hidden>{" · "}</span>
                  <span className={toneClass(b?.delta_pl)}>
                    <SrLabel>{t("periodReturns.srDelta", { benchmark: f.benchLabel })}</SrLabel>
                    {f.benchFig(f.deltaText(b?.delta_pl))}
                  </span>
                </span>
              </Tooltip>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

/**
 * Rentabilidad with its benchmark comparison: the choice is remembered per surface
 * (`<pageKey>.returns`), default the first loan at its own rate. A stored slug the server no longer lists falls
 * back to the default. `data` is null only while the payload loads (callers pass null with
 * `loading`, never as a server-stated absence — that gate stays on the caller); the comparison is
 * not fetched until a list is on screen. It is requested in the unit of the list on screen (the
 * display unit's warmed meanwhile) and held across a change of it, each figure in its own
 * payload's unit; after the list flips, the held comparison stays (dimmed) until the new one is in.
 * Static (no NumberFlow): figures format at render time.
 */
export function PeriodReturnsWithBenchmark({
  title,
  titleAs = "h2",
  data,
  scope,
  surfaceId,
  loading,
  compact,
}: {
  /** The heading, in one row with the benchmark picker. */
  title: ReactNode;
  titleAs?: "h2" | "h3";
  /** The list on screen (this unit's, or held from before in its own unit). */
  data: PeriodReturnsPayload | null;
  scope: { accountId: number } | { portfolioGroup: string };
  /** Null until the page's scope is known (its benchmark choice is not read or stored). */
  surfaceId: string | null;
  /** The payload is not in yet (or is held prior data): the list dims. */
  loading?: boolean;
  /** The short list (%, amount and the benchmark's % per period) instead of the full one. */
  compact?: boolean;
}) {
  const { displayUnit } = useDisplayPreferences();
  const benchmarks = useBenchmarks();
  // The server's: the first loan at its own rate, else the first market benchmark.
  const defaultBenchmark = benchmarks.data?.default_benchmark ?? "";
  const { benchmark, setBenchmark } = useSurfaceBenchmark(surfaceId, defaultBenchmark);
  const options = benchmarks.data?.benchmarks ?? [];
  const selected = options.some((o) => o.slug === benchmark) ? benchmark : defaultBenchmark;
  // A list pending with nothing to show has no unit yet: no comparison is asked for beside it.
  const listUnit = data?.unit;
  // Asked for in the list's own unit, so the pair flips together; the display unit's is warmed
  // while the list still shows another one.
  const comparison = useHeldBenchmarkComparison(`periodReturns.${surfaceId}`, 
    scope,
    selected,
    listUnit ?? displayUnit,
    displayUnit,
    data != null && options.some((o) => o.slug === selected)
  );
  const cmp = comparison.data;
  // The list's unit's comparison, or — just after the list flipped, while its new unit's is in
  // flight — the one held from before, dimmed in its own unit: the figures never go blank.
  const shown =
    cmp != null && cmp.benchmark.slug === selected && (cmp.unit === listUnit || comparison.held) ? cmp : null;
  const comparisonProps: BenchmarkComparisonProps = {
    options,
    selected,
    onSelect: setBenchmark,
    data: shown,
    loading: shown != null && comparison.loading,
  };
  const List = compact ? PeriodReturnsCompactList : PeriodReturnsFullList;
  return (
    <List
      title={title}
      titleAs={titleAs}
      data={data}
      displayUnit={listUnit ?? displayUnit}
      comparison={comparisonProps}
      loading={loading}
    />
  );
}
