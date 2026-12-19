import type { ReactNode } from "react";
import { cn } from "../../cn";
import { DashboardCardsValueGroup } from "./DashboardCardValue";

export type PortfolioEntityCardsStripProps = {
  /** Hero row (e.g. net worth `CompactEntityCard`); null when the accounts table carries it. */
  compactSlot: ReactNode | null;
  /** More summary cards beside the hero in row 1, same shell (home: the Inversiones hub). */
  summarySlots?: readonly { key: string; slot: ReactNode }[];
  /** Row 2: detailed group cards. Omitted when empty. */
  detailSlots?: ReactNode;
  /** Full-width accounts summary table under the cards (leaf-bucket pages). */
  accountsTableSlot?: ReactNode;
  /** When true, wraps in `DashboardCardsValueGroup` for shared number-flow context. */
  wrapValueGroup?: boolean;
  /** Extra classes on the compact strip shell (e.g. `card--cash`). */
  compactStripClassName?: string;
  /** Hide the strip from assistive tech (the nameless placeholder strip). */
  ariaHidden?: boolean;
  /**
   * The phone (`useIsNarrowViewport`): the summary cards after the hero lead the detail block, so
   * they sit in its two columns instead of a half row of their own; only the hero spans the width.
   */
  summaryJoinsDetail?: boolean;
  /** Right of the summary row's cards, in its empty cells (the dashboard's clocks, gap ①). */
  summaryAside?: ReactNode;
  /** A full-width row atop the summary cards (the phone's net-worth sparkline). */
  summaryBanner?: ReactNode;
};

/** Shell of the row-1 summary cards (a `CompactEntityCard` renders inside). */
const SUMMARY_SHELL = cn("card", "card--detail", "card--detail-stretch");

/**
 * Dashboard-style card strip: one `.cards-strip` holding the summary block (row 1) over the
 * detail block (the detailed group children, present only when there are any) — two `.cards`
 * grids on the page's columns, separated by one hairline (`cards.css`) — then, as its own
 * sibling, the optional full-width per-account summary table. Same grid as the home dashboard.
 */
export function PortfolioEntityCardsStrip({
  compactSlot,
  summarySlots = [],
  detailSlots,
  accountsTableSlot,
  wrapValueGroup = true,
  compactStripClassName,
  ariaHidden = false,
  summaryJoinsDetail = false,
  summaryAside,
  summaryBanner,
}: PortfolioEntityCardsStripProps) {
  const hasDetails = detailSlots != null && detailSlots !== false;
  const hasAccountsTable = accountsTableSlot != null && accountsTableSlot !== false;
  const hasCompact = compactSlot != null && compactSlot !== false;
  // Joining needs a hero to keep the summary row and a detail block to join.
  const joinDetail = summaryJoinsDetail && hasCompact && hasDetails && summarySlots.length > 0;
  const summaryRow = joinDetail ? [] : summarySlots;
  const summaryShells = (slots: readonly { key: string; slot: ReactNode }[]) =>
    slots.map(({ key, slot }) => (
      <div key={key} className={SUMMARY_SHELL}>
        {slot}
      </div>
    ));
  const hasSummary = hasCompact || summaryRow.length > 0;
  const cards = !hasSummary && !hasDetails ? null : (
    <div className="cards-strip" aria-hidden={ariaHidden || undefined}>
      {summaryBanner != null ? <div className="cards-summary__banner">{summaryBanner}</div> : null}
      {hasSummary ? (
        <div className="cards cards--summary">
          {hasCompact ? (
            <div className={cn(SUMMARY_SHELL, compactStripClassName)}>{compactSlot}</div>
          ) : null}
          {summaryShells(summaryRow)}
          {summaryAside != null ? (
            // From the cell after the last card to the row's end (an end alone would span one cell).
            <div
              className="cards-summary__aside"
              style={{ gridColumnStart: (hasCompact ? 1 : 0) + summaryRow.length + 1 }}
            >
              {summaryAside}
            </div>
          ) : null}
        </div>
      ) : null}
      {hasDetails ? (
        <div className="cards cards--detail">
          {joinDetail ? summaryShells(summarySlots) : null}
          {detailSlots}
        </div>
      ) : null}
    </div>
  );
  // The table stays OUTSIDE the number-flow group: grouped flows animate in lockstep, and
  // the table's hidden parallel rendering (mobile twin) measures 0-width while coupled,
  // which collapsed zero-valued visible cells to empty digits.
  const table = hasAccountsTable ? (
    <div className="cards-strip__table">{accountsTableSlot}</div>
  ) : null;
  if (wrapValueGroup) {
    return (
      <>
        {cards ? <DashboardCardsValueGroup>{cards}</DashboardCardsValueGroup> : null}
        {table}
      </>
    );
  }
  return (
    <>
      {cards}
      {table}
    </>
  );
}
