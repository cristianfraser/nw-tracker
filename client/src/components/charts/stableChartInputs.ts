import { prefersReducedMotion } from "../../reducedMotion";
import { replaceEqualDeep } from "@tanstack/react-query";
import { Children, Fragment, cloneElement, isValidElement, useRef, type ReactElement, type ReactNode } from "react";
import { Area, Bar, Legend, Line, Scatter, XAxis, YAxis } from "recharts";
import { useStructuralValue } from "../../useStructuralValue";
import { CHART_TWEEN_MS, type EntrancePhase } from "./chartEntrance";
import { chartFontSize, getChartTheme, type ChartTheme } from "../../chartTheme";

/**
 * How long after a change of shape the series may animate (ms): longer than any series' animation
 * (Recharts' default is 1500 ms, the app's 90–300 ms). An animation can still outlast it — a chart
 * first drawn in a hidden tab, where requestAnimationFrame does not run — and a series switched to
 * `isAnimationActive={false}` mid-animation jumps to its last frame but never reports its end, so
 * Recharts keeps its `isAnimating` (its labels hidden) for good. Hence such a series remounts.
 */
const ANIMATION_WINDOW_MS = 2000;

/** Numbers a value axis's formatter is probed with when the axis states no ticks. */
const NUMERIC_PROBES: readonly number[] = [0, 1.5, -1234.5, 1234567.89];

type Formatter = (value: unknown, index: number) => unknown;

type AxisSlot = {
  props: Record<string, unknown>;
  fn: Formatter | null;
  forwarder: Formatter | null;
  signature: string | null;
};

type Row = Record<string, unknown>;

type SeriesProps = {
  dataKey?: unknown;
  isAnimationActive?: boolean;
  animationDuration?: number;
  onAnimationStart?: () => void;
  onAnimationEnd?: () => void;
  type?: unknown;
  stackId?: unknown;
  stroke?: unknown;
  strokeWidth?: number;
  fillOpacity?: number | string;
};

/** A `<Legend>`'s props kept across renders: equal objects shared, functions forwarded. */
type LegendSlot = {
  props: Record<string, unknown>;
  fns: Record<string, ((...args: unknown[]) => unknown) | undefined>;
  forwarders: Record<string, ((...args: unknown[]) => unknown) | undefined>;
};

/** Legend function props kept as one forwarder each: the content (a component to Recharts) and the formatter. */
const LEGEND_FORWARDED = new Set(["content", "formatter"]);

/** A series' animation state across renders, and the stable callbacks that keep it. */
type SeriesSlot = {
  running: boolean;
  /** A plain bar growing for the chart's entrance: kept animating until Recharts reports its end. */
  entranceGrow: boolean;
  epoch: number;
  onStart: (() => void) | undefined;
  onEnd: (() => void) | undefined;
  start: () => void;
  end: () => void;
};

/** The stacked areas or the bars of a chart, as Recharts holds them. */
type OrderedGroup = { generation: number; mounted: string[] };

/**
 * The order Recharts holds a group of series in once `next` is rendered over `mounted`: it keeps
 * the ones already there where they are and adds a newly mounted one at the end, wherever it sits
 * among the children.
 */
export function mountOrderAfter(mounted: readonly string[], next: readonly string[]): string[] {
  const kept = mounted.filter((k) => next.includes(k));
  return [...kept, ...next.filter((k) => !mounted.includes(k))];
}

/** The group whose order a viewer sees: bars stack or sit side by side, areas stack; null for a series drawn on its own. */
function orderedGroupOf(type: unknown, stackId: unknown): string | null {
  if (type === Bar) return "bars";
  return type === Area && stackId != null ? `areas:${String(stackId)}` : null;
}

function isShareable(v: unknown): boolean {
  if (Array.isArray(v)) return true;
  if (v == null || typeof v !== "object" || isValidElement(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function dataRows(data: unknown): Row[] {
  return Array.isArray(data) ? (data as Row[]) : [];
}

/** The values a formatter is judged by: the axis's own ticks, else a few of its category values, else numbers. */
function formatterProbeValues(isX: boolean, props: Record<string, unknown>, rows: Row[]): readonly unknown[] {
  const ticks = props.ticks;
  if (Array.isArray(ticks) && ticks.length > 0) return ticks;
  const dataKey = props.dataKey;
  if (isX && props.type !== "number" && typeof dataKey === "string") {
    if (!rows.length) return [];
    return [rows[0], rows[rows.length >> 1], rows[rows.length - 1]].map((r) => r?.[dataKey]);
  }
  return NUMERIC_PROBES;
}

/** True when some series carries a real value (not a placeholder of zeros or nulls). */
function seriesHaveValues(rows: Row[], seriesKeys: string[]): boolean {
  for (const r of rows) {
    for (const k of seriesKeys) {
      const v = r[k];
      if (typeof v === "number" && v !== 0 && Number.isFinite(v)) return true;
    }
  }
  return false;
}

function seriesShapeKey(rows: Row[], xKey: string | null, seriesKeys: string[], hasValues: boolean): string {
  const first = rows[0];
  const last = rows[rows.length - 1];
  const edge = (r: Row | undefined) => (r && xKey ? String(r[xKey] ?? "") : "");
  // A placeholder of zeros (or nulls) turning into real values is a change of shape: the
  // loaded data draws in, and a live update of real values does not.
  return [rows.length, edge(first), edge(last), [...seriesKeys].sort().join(","), hasValues ? 1 : 0].join("|");
}

/** The plain style's tween between shapes for a series type ({@link CHART_TWEEN_MS}). */
function tweenMsFor(type: unknown): number {
  return type === Bar ? CHART_TWEEN_MS.bar : type === Area ? CHART_TWEEN_MS.area : CHART_TWEEN_MS.line;
}

/**
 * What the app's chart wrappers hand Recharts, kept stable while nothing a viewer would see has
 * changed. Recharts restarts a series' animation whenever its computed points are a new object,
 * and those are rebuilt from any new `data` array and any axis whose `tickFormatter` or `ticks`
 * is a new reference (axes compare those by `===`), so a chart re-rendered by a live-quote poll
 * re-animated, and an Area hid its labels while doing so. Three layers:
 *
 * 1. `data` keeps its identity while equal ({@link useStructuralValue}).
 * 2. Every `<XAxis>` / `<YAxis>` keeps equal array / object props as the previous objects, and its
 *    `tickFormatter` as one forwarding function that calls the latest formatter. The forwarder is
 *    replaced (so the axis re-renders its labels) whenever the formatter's output changes on the
 *    axis's ticks, a few of its categories or a set of probe numbers — a language, decimal
 *    separator, unit or compact-format change — never kept stale.
 * 3. Series (`Line`, `Area`, `Bar`, `Scatter`) animate only for {@link ANIMATION_WINDOW_MS} after
 *    the chart's shape changes (first draw, row count, first or last category, the set of series,
 *    placeholder zeros becoming values, or the caller's `animationKey`); a live update of today's
 *    point redraws without a tween.
 *
 * The order of bars and stacked areas is the children's: Recharts stacks in mount order, so when a
 * series would mount out of place ({@link mountOrderAfter}) its whole group remounts.
 *
 * Animation is the wrapper's, never the consumer's (`chartEntrance.ts`): each series tweens for its
 * type's {@link CHART_TWEEN_MS} unless it states its own duration; while the chart's `entrance`
 * is pending or running, lines and areas do not animate (the wrapper's wipe reveals them) and
 * plain bars remount when it starts, growing for `entranceMs`; with reduced motion nothing
 * animates. A series stating `isAnimationActive={false}` never animates. `hasValues` tells the
 * wrapper when real values arrive (its entrance waits for them).
 */
export function useStableChartInputs<D>(
  data: D,
  children: ReactNode,
  animationKey: string | null | undefined,
  entrance: { phase: EntrancePhase; ms: number }
): { data: D; children: ReactNode; hasValues: boolean } {
  const stableData = useStructuralValue(data);
  const rows = dataRows(stableData);
  const slots = useRef(new Map<string, AxisSlot>());
  const legendSlots = useRef(new Map<string, LegendSlot>());
  const shape = useRef<{ key: string | null; until: number }>({ key: null, until: 0 });
  const series = useRef(new Map<string, SeriesSlot>());
  const wasAnimate = useRef(true);
  const orderedGroups = useRef(new Map<string, OrderedGroup>());

  let xKey: string | null = null;
  const seriesKeys: string[] = [];
  const scan = (node: ReactNode) => {
    Children.forEach(node, (child) => {
      if (!isValidElement(child)) return;
      const props = child.props as Record<string, unknown>;
      if (child.type === XAxis && xKey == null && typeof props.dataKey === "string") xKey = props.dataKey;
      if (isSeries(child.type)) seriesKeys.push(String(props.dataKey ?? ""));
      if (child.type === Fragment) scan(props.children as ReactNode);
    });
  };
  scan(children);

  const hasValues = seriesHaveValues(rows, seriesKeys);
  const key = `${seriesShapeKey(rows, xKey, seriesKeys, hasValues)}|${animationKey ?? ""}`;
  const now = performance.now();
  // Render-time on purpose (the animation decision is read in this render); a discarded render
  // can at worst open the window early or remount one series without its tween.
  // react-doctor-disable-next-line react-doctor/no-ref-current-in-render
  if (shape.current.key !== key) shape.current = { key, until: now + ANIMATION_WINDOW_MS };
  const theme = getChartTheme();
  const still = prefersReducedMotion() || !theme.animation;
  const animate = !still && now < shape.current.until;
  // A series switched to still while its animation is running (an animation can outlast the
  // window, e.g. one first drawn in a hidden tab) gets a new key and remounts with no animation
  // state, so it cannot stay "animating". Only those: a remounted Line has not measured its path
  // yet, so the next change of shape would wipe it in from the left instead of tweening.
  if (wasAnimate.current && !animate) {
    for (const slot of series.current.values()) {
      if (slot.running) {
        slot.running = false;
        slot.epoch += 1;
      }
    }
  }
  // react-doctor-disable-next-line react-doctor/no-ref-current-in-render
  wasAnimate.current = animate;

  const seriesSeen = new Map<string, number>();
  const seriesIdOf = (el: ReactElement, seen: Map<string, number>): string => {
    const base = el.key ?? `series:${String((el.props as SeriesProps).dataKey ?? "")}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}:${n}`;
  };
  const stabilizeSeries = (el: ReactElement): ReactElement => {
    const props = el.props as SeriesProps;
    const id = seriesIdOf(el, seriesSeen);
    let slot = series.current.get(id);
    if (slot == null) {
      const created: SeriesSlot = { running: false, entranceGrow: false, epoch: 0, onStart: undefined, onEnd: undefined, start: () => {}, end: () => {} };
      // One function per series for good: Recharts restarts an animation when its callbacks change.
      created.start = () => {
        created.running = true;
        created.onStart?.();
      };
      created.end = () => {
        created.running = false;
        created.onEnd?.();
      };
      series.current.set(id, created);
      slot = created;
    }
    slot.onStart = props.onAnimationStart;
    slot.onEnd = props.onAnimationEnd;
    const isBar = el.type === Bar;
    // A plain bar is drawn hidden while the entrance waits and remounts when it starts, so it
    // grows from its baseline (Recharts' own first draw) for the entrance's length.
    const entranceKey = isBar && entrance.phase === "pending" ? "|in" : "";
    const group = orderedGroupOf(el.type, props.stackId);
    const generation = group == null ? 0 : (orderedGroups.current.get(group)?.generation ?? 0);
    const next: Partial<SeriesProps> & { key: string } = {
      key: `${el.key ?? ""}|e${slot.epoch}g${generation}${entranceKey}`,
      onAnimationStart: slot.start,
      onAnimationEnd: slot.end,
    };
    if (props.animationDuration == null) next.animationDuration = tweenMsFor(el.type);
    if (props.isAnimationActive === false || still) {
      next.isAnimationActive = false;
    } else if (isBar && (entrance.phase === "running" || (slot.entranceGrow && slot.running))) {
      // The entrance's grow, and its last frames after the entrance's own end (a timer, while the
      // grow runs on animation frames): never switched off mid-way, which would stick Recharts'
      // `isAnimating`, nor remounted, which would draw the bars again from zero.
      slot.entranceGrow = true;
      next.isAnimationActive = true;
      next.animationDuration = entrance.ms;
    } else {
      slot.entranceGrow = false;
      if (entrance.phase !== "done" || !animate) next.isAnimationActive = false;
    }
    return cloneElement(el as ReactElement<SeriesProps>, { ...next, ...themedSeriesProps(el.type, props, theme) });
  };

  const groupOrder = new Map<string, string[]>();
  const orderSeen = new Map<string, number>();
  const collectOrder = (node: ReactNode) => {
    Children.forEach(node, (child) => {
      if (!isValidElement(child)) return;
      if (child.type === Fragment) return collectOrder((child.props as { children?: ReactNode }).children);
      if (!isSeries(child.type)) return;
      const id = seriesIdOf(child, orderSeen);
      const group = orderedGroupOf(child.type, (child.props as SeriesProps).stackId);
      if (group == null) return;
      const entry = groupOrder.get(group) ?? [];
      // A new epoch remounts that series alone, so it counts as a new one here.
      entry.push(`${id}|e${series.current.get(id)?.epoch ?? 0}`);
      groupOrder.set(group, entry);
    });
  };
  collectOrder(children);
  for (const [group, mountKeys] of groupOrder) {
    const held = orderedGroups.current.get(group);
    const inPlace = held == null || mountOrderAfter(held.mounted, mountKeys).every((k, i) => k === mountKeys[i]);
    orderedGroups.current.set(group, { generation: (held?.generation ?? 0) + (inPlace ? 0 : 1), mounted: mountKeys });
  }
  for (const group of orderedGroups.current.keys()) if (!groupOrder.has(group)) orderedGroups.current.delete(group);

  const seen = new Map<string, number>();
  const stabilizeAxis = (el: ReactElement, isX: boolean): ReactElement => {
    const props = el.props as Record<string, unknown>;
    const id = String((isX ? props.xAxisId : props.yAxisId) ?? 0);
    const base = `${isX ? "x" : "y"}:${id}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const slotKey = `${base}:${n}`;
    const slot = slots.current.get(slotKey) ?? { props: {}, fn: null, forwarder: null, signature: null };
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      if (k === "children" || k === "tickFormatter") continue;
      next[k] = isShareable(v) && k in slot.props ? replaceEqualDeep(slot.props[k], v) : v;
    }
    const fmt = props.tickFormatter;
    if (typeof fmt === "function") {
      slot.fn = fmt as Formatter;
      const signature = formatterProbeValues(isX, next, rows)
        .map((v) => String(slot.fn!(v, 0)))
        .join("\u0001");
      if (slot.forwarder == null || slot.signature !== signature) {
        slot.forwarder = (value, index) => slot.fn!(value, index);
        slot.signature = signature;
      }
      next.tickFormatter = slot.forwarder;
    } else {
      slot.fn = null;
      slot.forwarder = null;
      slot.signature = null;
    }
    // After sharing: the override is read each render, never kept in the slot.
    slot.props = next;
    slots.current.set(slotKey, slot);
    return cloneElement(el, themedTick(next, theme));
  };

  const legendsSeen = { n: 0 };
  const stabilizeLegend = (el: ReactElement): ReactElement => {
    const props = el.props as Record<string, unknown>;
    const id = `legend:${legendsSeen.n++}`;
    let slot = legendSlots.current.get(id);
    if (slot == null) {
      const created: LegendSlot = { props: {}, fns: {}, forwarders: {} };
      legendSlots.current.set(id, created);
      slot = created;
    }
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      if (k === "children") continue;
      if (typeof v === "function" && LEGEND_FORWARDED.has(k)) {
        // Recharts renders a function `content` as a component: a new function each render was a
        // new component type, which remounted the legend (and, re-measured, moved the plot).
        slot.fns[k] = v as (...args: unknown[]) => unknown;
        slot.forwarders[k] ??= (...args: unknown[]) => slot.fns[k]!(...args);
        next[k] = slot.forwarders[k];
        continue;
      }
      next[k] = isShareable(v) && k in slot.props ? replaceEqualDeep(slot.props[k], v) : v;
    }
    slot.props = next;
    return cloneElement(el, next);
  };

  const map = (node: ReactNode): ReactNode =>
    Children.map(node, (child) => {
      if (!isValidElement(child)) return child;
      if (child.type === Legend) return stabilizeLegend(child);
      if (child.type === XAxis) return stabilizeAxis(child, true);
      if (child.type === YAxis) return stabilizeAxis(child, false);
      if (isSeries(child.type)) return stabilizeSeries(child);
      // Fragments are walked; any other element is the chart's own component, left as it is.
      if (child.type !== Fragment) return child;
      return cloneElement(child, undefined, map((child.props as { children?: ReactNode }).children));
    });

  return { data: stableData, children: map(children), hasValues };
}

const SMOOTH_CURVES = new Set(["monotone", "monotoneX", "natural"]);

/** What the theme overrides on a series: its curve, its line width, an area's opacity. */
function themedSeriesProps(type: unknown, props: SeriesProps, theme: ChartTheme): Partial<SeriesProps> {
  const over: Partial<SeriesProps> = {};
  if (theme.curve !== "smooth" && typeof props.type === "string" && SMOOTH_CURVES.has(props.type)) {
    over.type = theme.curve === "step" ? "step" : "linear";
  }
  // A `transparent` line is a hover target, as wide as it needs to be.
  if (theme.lineWidth != null && type === Line && props.stroke !== "transparent") over.strokeWidth = theme.lineWidth;
  if (theme.areaOpacity != null && type === Area) over.fillOpacity = theme.areaOpacity;
  return over;
}

function themedTick(axis: Record<string, unknown>, theme: ChartTheme): Record<string, unknown> {
  const tick = axis.tick as { fontSize?: unknown } | undefined;
  if (typeof tick?.fontSize !== "number") return axis;
  const fontSize = chartFontSize(tick.fontSize, theme);
  return fontSize === tick.fontSize ? axis : { ...axis, tick: { ...tick, fontSize } };
}

function isSeries(type: unknown): boolean {
  return type === Line || type === Area || type === Bar || type === Scatter;
}
