import { createContext, useContext, useEffect, useState } from "react";

/**
 * A chart's entrance: how its series first appear once real values are drawn. Owned by the chart
 * wrappers (`AppLineChart`, `AppComposedChart`); a consumer only says how long it lasts
 * (`entranceMs`), never how. The same entrance in every chart style:
 * - lines and areas are wiped in from left to right (a clip on their layers, `charts.css`), so
 *   every line reaches a date at the same moment — Recharts' own line animation runs each line
 *   along its own path instead, and the hand-drawn pens have none;
 * - bars grow from their baseline: Recharts' own animation in the plain style (its duration set
 *   to the entrance's), a CSS scale on each hand-drawn bar.
 * After the entrance, a change of shape tweens (plain style) as Recharts does
 * (`stableChartInputs.ts`). With reduced motion nothing moves: no entrance, no tween.
 */

/** A chart's entrance when the consumer states none (ms). */
export const CHART_ENTRANCE_MS = 400;

/** How long the plain style's series tween between shapes after the entrance (ms), per series type. */
export const CHART_TWEEN_MS = { line: 200, area: 200, bar: 90 } as const;

/** Share of the entrance after which `afterEntrance` children appear (the ATH marker). */
export const AFTER_ENTRANCE_FRACTION = 0.8;

/**
 * False while the charts inside must not start their entrance yet: something around them is not
 * shown (the demo's dashboard preview until its fade-in is over, DemoHomePage). Open by default.
 */
export const ChartEntranceGateContext = createContext(true);

/**
 * When the chart's entrance started (`performance.now()`; null before it runs), for a series
 * element mounted mid-entrance to join it where it is: a hand-drawn bar remounted by Recharts
 * (any recomputation of its rectangles gives the bar series a new animation id) starts its CSS
 * grow with a negative delay instead of from zero.
 */
export const ChartEntranceClockContext = createContext<number | null>(null);

/**
 * The `animation-delay` (ms, ≤ 0) for an element mounting now inside a running entrance: the
 * time the entrance has already played, so its animation lines up with its siblings'.
 */
export function entranceJoinDelayMs(startedAt: number | null, now: number): number {
  return startedAt == null ? 0 : -Math.max(0, now - startedAt);
}

/**
 * `pending`: series hidden, waiting for real values and an open gate; `running`: the entrance
 * plays; `done`: drawn (and from then on a change of shape tweens).
 */
export type EntrancePhase = "pending" | "running" | "done";

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** The phase a chart starts in: with reduced motion it is drawn at once. */
export function initialEntrancePhase(reducedMotion: boolean): EntrancePhase {
  return reducedMotion ? "done" : "pending";
}

/** A pending entrance starts once the chart has real values and its gate is open. */
export function entranceShouldStart(phase: EntrancePhase, hasValues: boolean, gateOpen: boolean): boolean {
  return phase === "pending" && hasValues && gateOpen;
}

/**
 * Drives one chart's entrance: `hasValues` = its series carry real values (not placeholder zeros
 * or an empty grid). Returns the phase and whether `afterEntrance` children may show.
 */
export function useChartEntrance(
  hasValues: boolean,
  ms: number
): { phase: EntrancePhase; afterEntranceShown: boolean; startedAt: number | null } {
  const gateOpen = useContext(ChartEntranceGateContext);
  const [phase, setPhase] = useState<EntrancePhase>(() => initialEntrancePhase(prefersReducedMotion()));
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [afterShown, setAfterShown] = useState(phase === "done");
  useEffect(() => {
    if (!entranceShouldStart(phase, hasValues, gateOpen)) return;
    // One render: the bars remounted as the entrance starts already read when it started.
    // The entrance is a one-way state machine (pending -> running -> done) driven by its inputs, so the effect is the
    // transition, not a state reset.
    setStartedAt(performance.now());
    // react-doctor-disable-next-line react-doctor/no-adjust-state-on-prop-change
    setPhase("running");
  }, [phase, hasValues, gateOpen]);
  useEffect(() => {
    if (phase !== "running") return;
    const after = window.setTimeout(() => setAfterShown(true), ms * AFTER_ENTRANCE_FRACTION);
    const done = window.setTimeout(() => setPhase("done"), ms);
    return () => {
      window.clearTimeout(after);
      window.clearTimeout(done);
    };
  }, [phase, ms]);
  return { phase, afterEntranceShown: afterShown || phase === "done", startedAt: phase === "running" ? startedAt : null };
}

/** The class and CSS variable a wrapper puts on its frame for the entrance (`charts.css`). */
export function entranceFrameProps(phase: EntrancePhase, ms: number): { className: string; style: Record<string, string> } {
  return {
    className: phase === "done" ? "app-chart-frame" : `app-chart-frame chart-entrance chart-entrance--${phase}`,
    style: { width: "100%", height: "100%", "--chart-entrance-ms": `${ms}ms` },
  };
}
