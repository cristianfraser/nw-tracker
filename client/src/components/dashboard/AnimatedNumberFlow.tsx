import NumberFlow, { type NumberFlowElement } from "@number-flow/react";
import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
} from "react";
import type { NUMBER_FLOW_INT_FORMAT } from "../../format";
import { NUMBER_CHANGE_FLASH_ENABLED } from "../../numberChangeEffect";
import styles from "./AnimatedNumberFlow.module.css";

/** Restarts the green/red flash on the wrapper: a change before the last one finished starts it over. */
function flash(el: HTMLElement, up: boolean): void {
  el.classList.remove(styles.flashUp!, styles.flashDown!);
  void el.offsetWidth;
  el.classList.add(up ? styles.flashUp! : styles.flashDown!);
}

/** The value last shown; `flash` when showing it flashed instead of rolling (and which way). */
type SeenValue = { shown: string; value: number; unit: string | null; flash: { up: boolean } | null };

const DEFAULT_EASING = "cubic-bezier(0.33, 1, 0.68, 1)";
const DEFAULT_DIGIT_DURATION_MS = 320;

export type NumberFlowFormatOptions = {
  minimumFractionDigits?: number;
  maximumFractionDigits?: number;
  signDisplay?: "auto" | "never" | "always" | "exceptZero";
};

export type AnimatedNumberFlowMapResult = {
  value: number;
  prefix?: string;
  suffix?: string;
  locales?: string;
  format?: typeof NUMBER_FLOW_INT_FORMAT | NumberFlowFormatOptions;
};

type NumberFlowPassthrough = Omit<
  ComponentPropsWithoutRef<typeof NumberFlow>,
  "value" | "animated" | "prefix" | "suffix" | "locales" | "format"
>;

export type AnimatedNumberFlowProps = NumberFlowPassthrough & {
  /**
   * Target value (signed). The first render paints it as it is — a cached placeholder shows
   * its stored number — and every later change spins the digits to the new value.
   */
  value: number | null;
  animated?: boolean;
  mapDisplayValue: (displayValue: number) => AnimatedNumberFlowMapResult;
  className?: string;
  wrapClassName?: string;
  emptyFallback?: ReactNode;
  /**
   * Flash instead of rolling when the value changes in the same display unit after a settled
   * render (`numberChangeEffect.ts`). A unit switch, or a render that was a dimmed placeholder
   * (`.is-loading` around it), keeps `animated`.
   */
  flashOnChange?: boolean;
  /** The currency the value is in (its payload's unit; null for a unitless figure, a percent); a
   * change of it rolls, never flashes. */
  unit: string | null;
  /** The NumberFlow element itself (null while the value is empty). */
  ref?: Ref<NumberFlowElement>;
};

export function AnimatedNumberFlow({
  value,
  animated = true,
  mapDisplayValue,
  className,
  wrapClassName,
  emptyFallback,
  transformTiming,
  spinTiming,
  flashOnChange = false,
  unit: displayUnit,
  ref,
  ...rest
}: AnimatedNumberFlowProps) {
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  // What the last value shown was, and whether showing it flashed. State, not a ref: the render
  // that brings a new value decides from it whether the digits roll.
  const [seen, setSeen] = useState<SeenValue | null>(null);
  // Whether the last commit was a settled render (no `.is-loading` around it).
  // `settled` is read during render (it decides whether a change flashes), so it stays state.
  // react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
  const [settled, setSettled] = useState(false);

  const flow = value == null ? null : mapDisplayValue(value);
  const shown = flow ? `${flow.prefix ?? ""}|${flow.value}|${flow.suffix ?? ""}` : "";
  if (flow != null && value != null && (seen == null || seen.shown !== shown || seen.unit !== displayUnit)) {
    const flashes =
      flashOnChange &&
      NUMBER_CHANGE_FLASH_ENABLED &&
      seen != null &&
      settled &&
      seen.unit === displayUnit &&
      seen.shown !== shown;
    setSeen({ shown, value, unit: displayUnit, flash: flashes ? { up: value > seen.value } : null });
  }
  const flashed = seen?.flash ?? null;

  useLayoutEffect(() => {
    if (flashed && wrapRef.current) flash(wrapRef.current, flashed.up);
  }, [flashed]);

  // Every commit, on purpose: `.is-loading` is an ancestor's class and no prop says it changed.
  // Setting the same answer again does not render again.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (value != null) setSettled(wrap != null && wrap.closest(".is-loading") == null);
  });

  const resolvedTransform = transformTiming ?? {
    duration: DEFAULT_DIGIT_DURATION_MS,
    easing: DEFAULT_EASING,
  };
  const resolvedSpin = spinTiming ?? { duration: DEFAULT_DIGIT_DURATION_MS, easing: DEFAULT_EASING };

  if (flow == null) {
    if (emptyFallback != null) return <>{emptyFallback}</>;
    return null;
  }

  return (
    <span ref={wrapRef} className={wrapClassName}>
      <NumberFlow
        ref={ref}
        className={className}
        value={flow.value}
        animated={flashed ? false : animated}
        locales={flow.locales}
        format={flow.format}
        prefix={flow.prefix}
        suffix={flow.suffix}
        transformTiming={resolvedTransform}
        spinTiming={resolvedSpin}
        {...rest}
      />
    </span>
  );
}
