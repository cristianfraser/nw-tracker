import { NumberFlowElement, NumberFlowGroup } from "@number-flow/react";
import { memo, useEffect, useRef, type ReactNode } from "react";
import { adaptiveAccountingNumberFlowParts, cardValueFractionPadding, roundCardValue } from "../../format";
import type { DisplayUnit } from "../../queries/keys";
import { useTranslation } from "../../i18n";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { AnimatedNumberFlow } from "./AnimatedNumberFlow";
import { cn } from "../../cn";
import { OffHoursMarked, type OffHoursPrice } from "../offHours/OffHoursMark";
import styles from "./DashboardCardValue.module.css";

export type DashboardCardValueVariant = "main" | "breakdown";

const EASING = "cubic-bezier(0.33, 1, 0.68, 1)";

const VARIANT_TIMING: Record<
  DashboardCardValueVariant,
  { duration: number; transformTiming: { duration: number; easing: string }; spinTiming: { duration: number; easing: string } }
> = {
  main: {
    duration: 550,
    transformTiming: { duration: 550, easing: EASING },
    spinTiming: { duration: 550, easing: EASING },
  },
  breakdown: {
    duration: 320,
    transformTiming: { duration: 320, easing: EASING },
    spinTiming: { duration: 320, easing: EASING },
  },
};

const ALIGN_STYLE: Record<DashboardCardValueVariant, { id: string; css: string }> = {
  main: {
    id: "nw-number-flow-left-align",
    css: `
.number,
.number__inner {
  transform-origin: left top !important;
}
.section--justify-right,
.section--justify-left {
  transform-origin: left center !important;
}
.digit__num[inert] {
  left: 0 !important;
  right: auto !important;
  transform: translateX(0) translateY(var(--y)) !important;
}
.section--justify-right .symbol > [inert],
.section--justify-left .symbol > [inert] {
  left: 0 !important;
  right: auto !important;
}
`,
  },
  breakdown: {
    id: "nw-number-flow-right-align",
    css: `
.number,
.number__inner {
  transform-origin: right top !important;
}
.section--justify-right,
.section--justify-left {
  transform-origin: right center !important;
}
.digit__num[inert] {
  left: auto !important;
  right: 0 !important;
  transform: translateX(0) translateY(var(--y)) !important;
}
.section--justify-right .symbol > [inert],
.section--justify-left .symbol > [inert] {
  left: auto !important;
  right: 0 !important;
}
`,
  },
};

/**
 * The decimals that only pad a figure (55,00; 42,40) are drawn muted, the separator too when every
 * decimal pads: the host says how many (`data-pad-zeros`, `data-pad-all`). The digits are inside
 * number-flow's shadow root, where `::part()` cannot pick «the last n», so the rule lives there.
 * A digit leaving (inert) is not counted.
 */
const PAD_ZEROS_STYLE = {
  id: "nw-number-flow-pad-zeros",
  css: `
:host([data-pad-zeros="1"]) [part~="fraction"] > .digit:nth-last-child(1 of .digit:not([inert])),
:host([data-pad-zeros="2"]) [part~="fraction"] > .digit:nth-last-child(-n + 2 of .digit:not([inert])),
:host([data-pad-all]) [part~="fraction"] > [part~="decimal"] {
  color: color-mix(in srgb, currentColor 40%, transparent);
}
`,
};

function injectStyle(root: ShadowRoot, { id, css }: { id: string; css: string }) {
  if (root.getElementById(id)) return;
  const style = document.createElement("style");
  style.id = id;
  style.textContent = css;
  root.appendChild(style);
}

function injectAlignStyles(host: NumberFlowElement | null, variant: DashboardCardValueVariant) {
  const root = host?.shadowRoot;
  if (!root) return;
  injectStyle(root, ALIGN_STYLE[variant]);
  injectStyle(root, PAD_ZEROS_STYLE);
}

type Props = {
  /** The value in `unit`; null = none on file (an em dash, or `!` when `fxMissing`). */
  value: number | null;
  unit: DisplayUnit;
  animated?: boolean;
  variant?: DashboardCardValueVariant;
  /** When true and there is no value, show a conversion error instead of an em dash. */
  fxMissing?: boolean;
  /** Lower opacity when linked sync source(s) are stale. */
  syncStale?: boolean;
  /** Priced by an off-hours trade: the session icon beside the number (the number is not dimmed). */
  offHours?: OffHoursPrice | null;
  /**
   * Fixed decimals for card sub-balance lists in a currency with minor units — parent passes the
   * max adaptive need across siblings so the column aligns. Omit → adaptive (main balances).
   */
  fractionDigits?: 0 | 1 | 2;
  /** Flash green/red when the value changes while the page is open (`AnimatedNumberFlow`); off = rolling digits. */
  flashOnChange?: boolean;
};

function sameOffHours(a: OffHoursPrice | null | undefined, b: OffHoursPrice | null | undefined): boolean {
  if (a == null || b == null) return a == b;
  return a.session === b.session && a.tradedAt === b.tradedAt;
}

/**
 * Memoized: a card re-renders on every price move, its figure only when what it shows changes
 * (`offHours` compared by its fields: its callers build it per render). It follows the number
 * format and language through its own subscription.
 */
export const DashboardCardValue = memo(function DashboardCardValue({
  value,
  unit,
  animated = true,
  variant = "main",
  fxMissing = false,
  syncStale = false,
  offHours = null,
  fractionDigits,
  flashOnChange,
}: Props) {
  useDisplayPreferences();
  const { t } = useTranslation();
  const hostRef = useRef<NumberFlowElement | null>(null);
  // Sub-balance lists pin decimals so sibling rows align; main balances adapt to magnitude
  // (cents below 100, tenths below 1.000); a currency without minor units is whole.
  const target = value != null && Number.isFinite(value) ? roundCardValue(value, unit, fractionDigits) : null;
  const pad = target != null ? cardValueFractionPadding(target, unit, fractionDigits) : null;
  const { transformTiming, spinTiming } = VARIANT_TIMING[variant];
  const isMain = variant === "main";

  useEffect(() => {
    injectAlignStyles(hostRef.current, variant);
  }, [variant]);

  const dimClass = syncStale ? ` ${styles.syncStale}` : "";
  const wrapClass = isMain
    ? `${styles.wrap} ${styles.wrapMain} dashboard-card-value dashboard-card-value--main${dimClass}`
    : `${styles.wrap} ${styles.wrapBreakdown} dashboard-card-value dashboard-card-value--breakdown${dimClass}`;
  const valueClass = isMain
    ? `${styles.value} ${styles.valueMain} mono`
    : `${styles.value} ${styles.valueBreakdown} mono`;

  const flow = (
    <AnimatedNumberFlow
      ref={(el) => {
        hostRef.current = el;
        if (el) injectAlignStyles(el, variant);
      }}
      value={target}
      animated={animated}
      flashOnChange={flashOnChange}
      unit={unit}
      mapDisplayValue={(n) => adaptiveAccountingNumberFlowParts(n, unit, "bare", fractionDigits)}
      wrapClassName={wrapClass}
      className={valueClass}
      transformTiming={transformTiming}
      spinTiming={spinTiming}
      data-pad-zeros={pad != null && pad.padding > 0 ? pad.padding : undefined}
      data-pad-all={pad != null && pad.fractionDigits > 0 && pad.padding === pad.fractionDigits ? "" : undefined}
      emptyFallback={
        fxMissing ? (
          <span
            className={cn(valueClass, styles.valueEmpty, "dashboard-card-value-empty", styles.valueFxError)}
            title={t("fxCoverage.cardMissingFx", { unit: unit.toUpperCase() })}
          >
            !
          </span>
        ) : (
          <span className={cn(valueClass, styles.valueEmpty, "dashboard-card-value-empty")}>—</span>
        )
      }
    />
  );
  if (offHours == null) return flow;
  // The icon is drawn beside the number, never in its line: a headline value gets it raised
  // after the number, a right-aligned breakdown line in the space to the number's left.
  if (isMain) {
    return (
      <OffHoursMarked price={offHours} placement="sup" size={10}>
        {flow}
      </OffHoursMarked>
    );
  }
  return (
    <span className={styles.offHoursBreakdown}>
      <OffHoursMarked price={offHours} placement="gutter" size={12}>
        {flow}
      </OffHoursMarked>
    </span>
  );
}, (a, b) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof Props>;
  for (const key of keys) {
    if (key === "offHours" ? !sameOffHours(a.offHours, b.offHours) : !Object.is(a[key], b[key])) return false;
  }
  return true;
});

export function DashboardCardsValueGroup({ children }: { children: ReactNode }) {
  return <NumberFlowGroup>{children}</NumberFlowGroup>;
}
