import { memo } from "react";
import { Link } from "react-router-dom";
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
 * remount both, losing their number flash.
 */
function labelKeys<T extends { label: string }>(nodes: readonly T[]): [T, string][] {
  const seen = new Map<string, number>();
  return nodes.map((node) => {
    const n = seen.get(node.label) ?? 0;
    seen.set(node.label, n + 1);
    return [node, `${node.label}#${n}`];
  });
}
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
}: {
  node: CardBreakdownNode;
  unit: DisplayUnit;
  animated: boolean;
  depth: number;
  rowKeyPrefix: string;
  usdFractionDigits: 0 | 1 | 2;
}) {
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
      <li className={cn(liClass, isGroup && reveal === "reveal" && cardRevealClass(reveal))}>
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
    <li className={cn(liClass, isGroup && reveal === "reveal" && cardRevealClass(reveal))}>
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
      {node.children.length > 0 && !hideOnlyChild ? (
        <ul className={styles.nested}>
          {labelKeys(node.children).map(([child, labelKey]) => (
            <BreakdownNodeRow
              key={`${rowKeyPrefix}-${depth + 1}-${labelKey}`}
              node={child}
              unit={unit}
              animated={animated}
              depth={depth + 1}
              rowKeyPrefix={rowKeyPrefix}
              usdFractionDigits={usdFractionDigits}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
});

function BreakdownList({
  lines,
  unit,
  animated,
  className,
  dividerClassName,
  rowKeyPrefix,
  usdFractionDigits,
}: {
  lines: CardBreakdownLine[];
  unit: DisplayUnit;
  animated: boolean;
  className?: string;
  /** The divider above the list (each list opens a section). */
  dividerClassName?: string;
  rowKeyPrefix: string;
  usdFractionDigits: 0 | 1 | 2;
}) {
  // Structurally shared with the last render's: an equal node is the same object (the rows' memo).
  const items = useStructuralValue(nestCardBreakdownLines(lines));
  if (items.length === 0) return null;
  return (
    <>
    <span className={cn("card-divider", dividerClassName)} aria-hidden="true" />
    <ul className={cn("card-breakdown-root", styles.root, className)}>
      {labelKeys(items).map(([node, labelKey]) => (
        <BreakdownNodeRow
          key={`${rowKeyPrefix}-0-${labelKey}`}
          node={node}
          unit={unit}
          animated={animated}
          depth={0}
          rowKeyPrefix={rowKeyPrefix}
          usdFractionDigits={usdFractionDigits}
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
      />
      <div className={styles.push} aria-hidden />
      <BreakdownList
        lines={bottomLines!}
        unit={unit}
        animated={animated}
        rowKeyPrefix="bottom"
        usdFractionDigits={usdFractionDigits}
      />
    </div>
  );
}
