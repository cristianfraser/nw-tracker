import NumberFlow, { type NumberFlowElement } from "@number-flow/react";
import { DIGIT_ROLL_TIMING } from "../../motion";
import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import type { NUMBER_FLOW_INT_FORMAT } from "../../format";
import { NUMBER_CHANGE_FLASH_ENABLED, flashForChange, type SeenValue } from "../../numberChangeEffect";
import { numberTraits } from "../../numberTraits";
import styles from "./AnimatedNumberFlow.module.css";

/** Restarts the green/red flash on the wrapper: a change before the last one finished starts it over. */
function flash(el: HTMLElement, up: boolean): void {
  el.classList.remove(styles.flashUp!, styles.flashDown!);
  void el.offsetWidth;
  el.classList.add(up ? styles.flashUp! : styles.flashDown!);
}

/** Whether the cell's element is on the page and not inside a dimmed (`.is-loading`) surface. */
function showsSettledValue(wrapRef: RefObject<HTMLSpanElement | null>): boolean {
  const wrap = wrapRef.current;
  return wrap != null && wrap.closest(".is-loading") == null;
}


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

  // A theme that holds numbers still (`--number-motion: static`): every change is an instant swap.
  const still = numberTraits.use().motion === "static";
  const flow = value == null ? null : mapDisplayValue(value);
  const shown = flow ? `${flow.prefix ?? ""}|${flow.value}|${flow.suffix ?? ""}` : "";
  if (flow != null && value != null && (seen == null || seen.shown !== shown || seen.unit !== displayUnit)) {
    // Whether the value on screen is a settled one: `.is-loading` is an ancestor's class and no
    // prop says it changed, so it is read from the page as it stands when the new value arrives
    // (the last commit's) — not after each of this cell's renders, which would make every cell
    // render with its card for nothing. No element (nothing shown yet, or an empty figure) is
    // not settled: the value rolls in.
    // react-doctor-disable-next-line react-doctor/no-ref-current-in-render
    const settled = showsSettledValue(wrapRef); // eslint-disable-line react-hooks/refs -- the committed page, see above
    const next = { shown, value, unit: displayUnit };
    setSeen({ ...next, flash: flashForChange(seen, next, flashOnChange && NUMBER_CHANGE_FLASH_ENABLED, settled) });
  }
  const flashed = seen?.flash ?? null;

  useLayoutEffect(() => {
    if (flashed && wrapRef.current) flash(wrapRef.current, flashed.up);
  }, [flashed]);

  const resolvedTransform = transformTiming ?? DIGIT_ROLL_TIMING;
  const resolvedSpin = spinTiming ?? DIGIT_ROLL_TIMING;

  if (flow == null) {
    if (emptyFallback != null) return <>{emptyFallback}</>;
    return null;
  }

  return (
    <span ref={wrapRef} className={wrapClassName} data-number-motion={still ? "static" : undefined}>
      <NumberFlow
        ref={ref}
        className={className}
        value={flow.value}
        animated={still || flashed ? false : animated}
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
