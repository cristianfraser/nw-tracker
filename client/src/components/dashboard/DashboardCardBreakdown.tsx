import { memo, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useCollapsePresence } from "../../useCollapsePresence";
import { useStructuralValue } from "../../useStructuralValue";
import { cardRevealClass, useCardRevealState } from "./cardReveal";
import {
  nestCardBreakdownLines,
  type CardBreakdownLine,
  type CardBreakdownNode,
} from "../../dashboardCardBreakdown";
import { DashboardCardValue } from "./DashboardCardValue";
import { currencyHasAdaptiveCardDecimals, minAdaptiveUsdFractionDigits } from "../../format";
import type { DisplayUnit } from "../../queries/keys";
import { cn } from "../../cn";
import styles from "./DashboardCardBreakdown.module.css";

const BLANK = "\u00a0";

type Props = {
  lines: CardBreakdownLine[];
  unit: DisplayUnit;
  animated?: boolean;
  bottomLines?: CardBreakdownLine[];
  /** Pin `bottomLines` to the card footer (direct flex child + margin-top: auto). */
  pinBottomToCard?: boolean;
};

/**
 * A row's key from its label (and its occurrence among equal labels), never its position: the
 * rows are sorted by value, so a price move can swap two of them, and a positional key would
 * remount both, losing their number flash. The closing «+N more» line is one key whatever its
 * count says, so a line joining a capped list does not read as that line leaving and coming back.
 */
function labelKeys(nodes: readonly CardBreakdownNode[]): [CardBreakdownNode, string][] {
  const seen = new Map<string, number>();
  return nodes.map((node) => {
    if (node.more) return [node, "+more"];
    const n = seen.get(node.label) ?? 0;
    seen.set(node.label, n + 1);
    return [node, `${node.label}#${n}`];
  });
}

const keyOfLabelled = ([, key]: [CardBreakdownNode, string]) => key;

type RefFor = (key: string) => (el: HTMLElement | null) => void;
function BreakdownAmount({
  node,
  unit,
  animated,
  muted,
  usdFractionDigits,
}: {
  node: CardBreakdownNode;
  unit: DisplayUnit;
  animated: boolean;
  muted: boolean;
  usdFractionDigits: 0 | 1 | 2;
}) {
  const amount = (
    <span className={cn("card-breakdown__amount", "mono", muted && "card-breakdown__amount--muted")}>
      <DashboardCardValue
        value={node.value}
        unit={unit}
        animated={animated}
        variant="breakdown"
        fractionDigits={usdFractionDigits}
        offHours={node.off_hours}
        flashOnChange
      />
    </span>
  );
  if (!node.to) return amount;
  return (
    <Link to={node.to} className={styles.amountLink}>
      {amount}
    </Link>
  );
}

/**
 * Memoized: `BreakdownList` keeps each unchanged node's identity across renders, so a price move
 * re-renders only the rows whose figures changed.
 */
const BreakdownNodeRow = memo(function BreakdownNodeRow({
  node,
  unit,
  animated,
  depth,
  rowKeyPrefix,
  usdFractionDigits,
  presenceKey,
  refFor,
  leaving,
  animateLines,
}: {
  node: CardBreakdownNode;
  unit: DisplayUnit;
  animated: boolean;
  depth: number;
  rowKeyPrefix: string;
  usdFractionDigits: 0 | 1 | 2;
  /** The row's key in its list and the list's `refFor` (`useCollapsePresence`): its collapse target. */
  presenceKey: string;
  refFor: RefFor;
  /** On its way out: inert while it collapses. */
  leaving: boolean;
  /** Whether lines coming and going animate (live figures; see `DashboardCardBreakdown`). */
  animateLines: boolean;
}) {
  const rowRef = useMemo(() => refFor(presenceKey), [refFor, presenceKey]);
  // The strip's frame before its bundle (`CardRevealScope`): every line at its height, no text;
  // the lines that replace it mount fresh and fade in.
  const reveal = useCardRevealState();
  const pending = reveal === "pending";
  const isGroup = depth === 0;
  /** One account leaf under a group: show the group total only (same as brokerage “Fondos mutuos”). */
  const soleChild = node.children.length === 1 ? node.children[0]! : null;
  const hideOnlyChild =
    soleChild != null &&
    soleChild.children.length === 0 &&
    Boolean(soleChild.to?.startsWith("/account/"));
  // A group's own lines: none while it shows a sole account through its own line, so a second
  // account arriving grows both in, and the last but one leaving collapses both.
  const nested = useCollapsePresence(
    hideOnlyChild ? NO_LABELLED : labelKeys(node.children),
    keyOfLabelled,
    animateLines && !leaving
  );
  const liClass = cn(isGroup ? styles.group : styles.child, node.more && styles.more);
  const rowStale = node.sync_stale === true;
  const label = pending ? (
    <span className={styles.label}>{BLANK}</span>
  ) : node.to ? (
    <Link to={node.to} className={styles.labelLink}>
      {node.label}
    </Link>
  ) : (
    <span className={styles.label}>{node.label}</span>
  );

  if (node.more && node.to && !pending) {
    // The closing «+N more» line is one link: its count and its sum read as one phrase.
    return (
      <li
        ref={rowRef}
        inert={leaving}
        className={cn(liClass, isGroup && reveal === "reveal" && cardRevealClass(reveal))}
      >
        <Link to={node.to} className={cn(styles.row, styles.moreLink)}>
          <span className={styles.label}>{node.label}</span>
          <BreakdownAmount
            node={{ ...node, to: undefined }}
            unit={unit}
            animated={animated}
            muted
            usdFractionDigits={usdFractionDigits}
          />
        </Link>
      </li>
    );
  }

  return (
    // A top-level row fades with its nested rows (fading those too would compound).
    <li
      ref={rowRef}
      inert={leaving}
      className={cn(liClass, isGroup && reveal === "reveal" && cardRevealClass(reveal))}
    >
      <div className={cn(styles.row, rowStale && styles.rowStale)}>
        {label}
        {pending ? (
          // The real amount element, hidden, so a blank line has a loaded line's height.
          <span className={styles.pendingAmount} aria-hidden>
            <BreakdownAmount
              node={{ ...node, value: 0, to: undefined }}
              unit={unit}
              animated={false}
              muted={!isGroup || node.more === true}
              usdFractionDigits={usdFractionDigits}
            />
          </span>
        ) : (
          <BreakdownAmount
            node={node}
            unit={unit}
            animated={animated}
            muted={!isGroup || node.more === true}
            usdFractionDigits={usdFractionDigits}
          />
        )}
      </div>
      {nested.entries.length > 0 ? (
        <ul className={styles.nested}>
          {nested.entries.map(({ key: labelKey, item: [child], state }) => (
            <BreakdownNodeRow
              key={`${rowKeyPrefix}-${depth + 1}-${labelKey}`}
              node={child}
              unit={unit}
              animated={animated}
              depth={depth + 1}
              rowKeyPrefix={rowKeyPrefix}
              usdFractionDigits={usdFractionDigits}
              presenceKey={labelKey}
              refFor={nested.refFor}
              leaving={leaving || state === "leaving"}
              animateLines={animateLines}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
});

const NO_LABELLED: [CardBreakdownNode, string][] = [];

function BreakdownList({
  lines,
  unit,
  animated,
  className,
  dividerClassName,
  rowKeyPrefix,
  usdFractionDigits,
  animateLines,
}: {
  lines: CardBreakdownLine[];
  unit: DisplayUnit;
  animated: boolean;
  className?: string;
  /** The divider above the list (each list opens a section). */
  dividerClassName?: string;
  rowKeyPrefix: string;
  usdFractionDigits: 0 | 1 | 2;
  animateLines: boolean;
}) {
  // Structurally shared with the last render's: an equal node is the same object (the rows' memo).
  const items = useStructuralValue(nestCardBreakdownLines(lines));
  const { entries, refFor } = useCollapsePresence(labelKeys(items), keyOfLabelled, animateLines);
  if (entries.length === 0) return null;
  return (
    <>
    <span className={cn("card-divider", dividerClassName)} aria-hidden="true" />
    <ul className={cn("card-breakdown-root", styles.root, className)}>
      {entries.map(({ key: labelKey, item: [node], state }) => (
        <BreakdownNodeRow
          key={`${rowKeyPrefix}-0-${labelKey}`}
          node={node}
          unit={unit}
          animated={animated}
          depth={0}
          rowKeyPrefix={rowKeyPrefix}
          usdFractionDigits={usdFractionDigits}
          presenceKey={labelKey}
          refFor={refFor}
          leaving={state === "leaving"}
          animateLines={animateLines}
        />
      ))}
    </ul>
    </>
  );
}

export function DashboardCardBreakdown({
  lines,
  unit,
  animated = true,
  bottomLines,
  pinBottomToCard = false,
}: Props) {
  // Lines grow in and collapse away only between two draws of live figures in one unit: never
  // on the first draw, while the strip is its pending frame, or across a unit switch (the held
  // payload in its own unit giving way to the new one), where whole sets of lines change at once.
  const reveal = useCardRevealState();
  const [drawnUnit, setDrawnUnit] = useState(unit);
  const unitSwitched = drawnUnit !== unit;
  if (unitSwitched) setDrawnUnit(unit);
  const animateLines = reveal !== "pending" && !unitSwitched;
  const hasMain = lines.length > 0;
  const hasBottom = (bottomLines?.length ?? 0) > 0;
  if (!hasMain && !hasBottom) return null;
  // One decimal count for the whole card (main + bottom rows): the least adaptive
  // decimals across rows, so the largest sub-balance keeps every sibling clean.
  const usdFractionDigits = currencyHasAdaptiveCardDecimals(unit)
    ? minAdaptiveUsdFractionDigits((hasBottom ? [...lines, ...bottomLines!] : lines).map((l) => l.value))
    : 0;

  if (!hasBottom) {
    return (
      <BreakdownList
        lines={lines}
        unit={unit}
        animated={animated}
        rowKeyPrefix="row"
        usdFractionDigits={usdFractionDigits}
        animateLines={animateLines}
      />
    );
  }

  if (pinBottomToCard) {
    return (
      <>
        {hasMain ? (
          <BreakdownList
            lines={lines}
            unit={unit}
            animated={animated}
            rowKeyPrefix="main"
            usdFractionDigits={usdFractionDigits}
            animateLines={animateLines}
          />
        ) : null}
        <div className="card-breakdown-spacer" aria-hidden />
        <BreakdownList
          lines={bottomLines!}
          unit={unit}
          animated={animated}
          className="card-breakdown-bottom"
          dividerClassName="card-breakdown-bottom"
          rowKeyPrefix="bottom"
          usdFractionDigits={usdFractionDigits}
          animateLines={animateLines}
        />
      </>
    );
  }

  return (
    <div className={styles.stack}>
      <BreakdownList
        lines={lines}
        unit={unit}
        animated={animated}
        rowKeyPrefix="main"
        usdFractionDigits={usdFractionDigits}
        animateLines={animateLines}
      />
      <div className={styles.push} aria-hidden />
      <BreakdownList
        lines={bottomLines!}
        unit={unit}
        animated={animated}
        rowKeyPrefix="bottom"
        usdFractionDigits={usdFractionDigits}
        animateLines={animateLines}
      />
    </div>
  );
}
