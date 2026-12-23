import { memo, useCallback, useMemo, useState } from "react";
import { useTranslation } from "../../i18n";
import { useBreakdownGroupOpen } from "./breakdownOpenChoices";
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
import { ChangeFigure } from "./ChangeFigure";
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
  /**
   * Every line with lines under it folds, and its whole row is the toggle (the phone card and
   * the card sheet): the label and amount are no links there, and a tap on it never reaches the
   * card. Elsewhere a section line always shows its lines and a group folds by its caret.
   */
  rowToggles?: boolean;
  /**
   * Draw each line's day (the card sheet): its change and % beside its balance, as the «Changes
   * shown as» setting says; `narrow` (a phone) shows the % alone where «both» would be drawn.
   * The balances keep one column (`.rootDay`), so the day figures line up against it.
   */
  dayFigures?: BreakdownDayFigures;
};

/** How the sheet draws each line's day (`DashboardCardBreakdown`'s `dayFigures`). */
export type BreakdownDayFigures = { fractionDigits: number; narrow: boolean };

/** A line's day figure, or an empty slot when the line has none (the «+N more» line, a liability). */
function BreakdownDay({ node, unit, figures }: { node: CardBreakdownNode; unit: DisplayUnit; figures: BreakdownDayFigures }) {
  return (
    <span className={styles.day}>
      {node.day ? (
        <ChangeFigure
          delta={node.day.delta}
          pct={node.day.pct}
          unit={unit}
          fractionDigits={figures.fractionDigits}
          animated={false}
          short={figures.narrow}
          bothAsPct={figures.narrow}
        />
      ) : null}
    </span>
  );
}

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

/** A list's nodes with its closing «+N more» line replaced by the lines it left out, once opened. */
function withMoreOpened(nodes: CardBreakdownNode[], open: boolean): CardBreakdownNode[] {
  if (!open) return nodes;
  return nodes.flatMap((n) => (n.more && n.hidden ? n.hidden : [n]));
}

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
  rowToggles,
  onOpenMore,
  dayFigures,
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
  /** Fold every line with lines under it by a whole-row toggle (`DashboardCardBreakdown`). */
  rowToggles: boolean;
  /** On the closing «+N more» line: opens its list's left-out lines in its place. */
  onOpenMore?: () => void;
  dayFigures?: BreakdownDayFigures;
}) {
  const { t } = useTranslation();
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
  // A group under a section line folds its lines behind a caret, closed until opened (the choice
  // kept per group); a section line always shows its lines — except with `rowToggles`, where
  // every line folds (the phone card starts at its group rows).
  const foldable = (depth >= 1 || rowToggles) && !hideOnlyChild && node.children.length > 0 && !node.more;
  const [groupOpen, toggleGroup] = useBreakdownGroupOpen(node.to ?? `label:${node.label}`);
  const showsChildren = !hideOnlyChild && (!foldable || groupOpen);
  const [moreOpen, setMoreOpen] = useState(false);
  const openMore = useCallback(() => setMoreOpen(true), []);
  // A group's own lines: none while it shows a sole account through its own line, so a second
  // account arriving grows both in, and the last but one leaving collapses both.
  const nested = useCollapsePresence(
    showsChildren ? labelKeys(withMoreOpened(node.children, moreOpen)) : NO_LABELLED,
    keyOfLabelled,
    animateLines && !leaving
  );
  const liClass = cn(isGroup ? styles.group : styles.child, node.more && styles.more);
  const day = dayFigures && !pending ? <BreakdownDay node={node} unit={unit} figures={dayFigures} /> : null;
  const rowStale = node.sync_stale === true;
  const label = pending ? (
    <span className={styles.label}>{BLANK}</span>
  ) : node.to ? (
    <Link to={node.to} className={styles.labelLink}>
      <span data-focus-label="">{node.label}</span>
    </Link>
  ) : (
    <span className={styles.label}>
      <span data-focus-label="">{node.label}</span>
    </span>
  );

  if (node.more && onOpenMore && !pending) {
    // The closing «+N more» line is one button: its count and its sum read as one phrase, and it
    // gives way to the lines it stands for.
    return (
      <li
        ref={rowRef}
        inert={leaving}
        className={cn(liClass, isGroup && reveal === "reveal" && cardRevealClass(reveal))}
      >
        <button type="button" data-row-click="" className={cn(styles.row, styles.moreButton)} data-track="breakdown-more" onClick={onOpenMore} aria-expanded={false} data-ui-sound="expander">
          <span className={styles.label}>{node.label}</span>
          {day}
          <BreakdownAmount
            node={{ ...node, to: undefined }}
            unit={unit}
            animated={animated}
            muted
            usdFractionDigits={usdFractionDigits}
          />
        </button>
      </li>
    );
  }

  const rowToggle = rowToggles && foldable && !pending;
  return (
    // A top-level row fades with its nested rows (fading those too would compound).
    <li
      ref={rowRef}
      inert={leaving}
      className={cn(liClass, isGroup && reveal === "reveal" && cardRevealClass(reveal))}
    >
      {rowToggle ? (
        // The whole row opens and closes the group; the tap stops here, so it never opens the
        // card's sheet.
        <button
          type="button"
          data-track="breakdown-toggle"
          data-row-click=""
          className={cn(styles.row, styles.rowToggle, rowStale && styles.rowStale)}
          aria-expanded={groupOpen}
          onClick={(e) => {
            e.stopPropagation();
            toggleGroup();
          }}
        >
          <span className={cn(styles.toggleCaret, groupOpen && styles.toggleCaretOpen)} data-disclosure="" aria-hidden />
          <span className={styles.label}>{node.label}</span>
          {day}
          <BreakdownAmount
            node={{ ...node, to: undefined }}
            unit={unit}
            animated={animated}
            muted={!isGroup || node.more === true}
            usdFractionDigits={usdFractionDigits}
          />
        </button>
      ) : (
      <div className={cn(styles.row, rowStale && styles.rowStale)}>
        {foldable && !pending ? (
          <button
            type="button"
            data-track="breakdown-toggle"
            className={cn(styles.caret, groupOpen && styles.caretOpen)}
            data-disclosure=""
            aria-expanded={groupOpen}
            aria-label={t(groupOpen ? "dashboard.breakdownClose" : "dashboard.breakdownOpen", { name: node.label })}
            onClick={toggleGroup}
          />
        ) : null}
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
          <>
            {day}
            <BreakdownAmount
              node={node}
              unit={unit}
              animated={animated}
              muted={!isGroup || node.more === true}
              usdFractionDigits={usdFractionDigits}
            />
          </>
        )}
      </div>
      )}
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
              rowToggles={rowToggles}
              onOpenMore={child.more ? openMore : undefined}
              dayFigures={dayFigures}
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
  rowToggles,
  dayFigures,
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
  rowToggles: boolean;
  dayFigures?: BreakdownDayFigures;
}) {
  // Structurally shared with the last render's: an equal node is the same object (the rows' memo).
  const items = useStructuralValue(nestCardBreakdownLines(lines));
  const [moreOpen, setMoreOpen] = useState(false);
  const openMore = useCallback(() => setMoreOpen(true), []);
  const { entries, refFor } = useCollapsePresence(
    labelKeys(withMoreOpened(items, moreOpen)),
    keyOfLabelled,
    animateLines
  );
  if (entries.length === 0) return null;
  return (
    <>
    <span className={cn("card-divider", dividerClassName)} aria-hidden="true" />
    <ul className={cn("card-breakdown-root", styles.root, rowToggles && styles.rootToggles, dayFigures && styles.rootDay, className)}>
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
          rowToggles={rowToggles}
          onOpenMore={node.more ? openMore : undefined}
          dayFigures={dayFigures}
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
  rowToggles = false,
  dayFigures,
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
        rowToggles={rowToggles}
        dayFigures={dayFigures}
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
            rowToggles={rowToggles}
            dayFigures={dayFigures}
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
          rowToggles={rowToggles}
          dayFigures={dayFigures}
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
        rowToggles={rowToggles}
        dayFigures={dayFigures}
      />
      <div className={styles.push} aria-hidden />
      <BreakdownList
        lines={bottomLines!}
        unit={unit}
        animated={animated}
        rowKeyPrefix="bottom"
        usdFractionDigits={usdFractionDigits}
        animateLines={animateLines}
        rowToggles={rowToggles}
        dayFigures={dayFigures}
      />
    </div>
  );
}
