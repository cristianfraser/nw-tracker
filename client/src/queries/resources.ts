import type { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "./keys";

/** One invalidation: a key (a prefix unless `exact`). */
export type Invalidation = { queryKey: readonly unknown[]; exact?: boolean };

/**
 * What a write touches, by resource (docs/untangle-plan.md F12): each mutation declares the
 * resources it changes and every query reading one refetches — the lists are written once, here,
 * so two edits of the same kind cannot invalidate differently (bug 13: the manual expense and
 * pieces edits skipped «Últimos gastos»).
 */
export const resources = {
  /** The expense lines and everything built from them: gastos views, flows overview, «Últimos gastos» (the home bundle). */
  expenseLines: (): Invalidation[] => [
    { queryKey: queryKeys.flowsExpenses() },
    { queryKey: queryKeys.dashboardAll() },
  ],
  /** A reference line added or removed: the home chart's lines and every point's levels. */
  chartReferenceLines: (): Invalidation[] => [
    { queryKey: queryKeys.chartReferenceLines() },
    { queryKey: queryKeys.dashboardAll() },
    { queryKey: queryKeys.dashboardOverviewDailyAll() },
    { queryKey: queryKeys.dashboardNavSnapshotAll() },
  ],
  /** The lines' rows only (names, labels): the gastos views and the overview do not move. */
  expenseLineRows: (): Invalidation[] => [
    { queryKey: queryKeys.flowsExpensesLinesAll() },
    { queryKey: queryKeys.flowsExpensesSpentLinesAll() },
    { queryKey: queryKeys.dashboardAll() },
  ],
  /**
   * A big group on a line: the rows, the spent views (chart filter, usage), the summary (the
   * active groups, the chart's default exclusion), «Últimos gastos».
   */
  expenseBigGroups: (): Invalidation[] => [
    { queryKey: queryKeys.flowsExpensesSpentAll() },
    { queryKey: queryKeys.flowsExpensesLinesAll() },
    { queryKey: queryKeys.flowsExpensesSummaryAll() },
    { queryKey: queryKeys.dashboardAll() },
  ],
  /** The big-group catalog (labels) on the Expenses page. */
  expenseBigGroupCatalog: (): Invalidation[] => [{ queryKey: queryKeys.flowsExpenses() }],
  expenseLinePieces: (): Invalidation[] => [{ queryKey: queryKeys.expenseLinePiecesAll() }],
  deposits: (): Invalidation[] => [{ queryKey: queryKeys.flowsDeposits() }],
  income: (): Invalidation[] => [{ queryKey: queryKeys.income() }],
  /**
   * A declared income regime: the regimes list, the income page, the flows overview (its
   * projected income) and the home bundle's flows card.
   */
  incomeRegimes: (): Invalidation[] => [
    { queryKey: queryKeys.income() },
    { queryKey: queryKeys.flowsExpenses() },
    { queryKey: queryKeys.dashboardAll() },
  ],
  /** A payslip booked: what waits, the income and expenses it states, the tax drafts, and the notice that named it. */
  payslips: (): Invalidation[] => [
    { queryKey: queryKeys.payslipsWaiting() },
    { queryKey: queryKeys.income() },
    { queryKey: queryKeys.flowsExpenses() },
    { queryKey: queryKeys.dashboardAll() },
    { queryKey: queryKeys.taxReturnAll() },
    { queryKey: queryKeys.messagesAll() },
  ],
  payslipsWaiting: (): Invalidation[] => [{ queryKey: queryKeys.payslipsWaiting() }],
  /** A shipment closed by hand: the calendar and the home bundle's «Upcoming» list deliveries. */
  shipments: (): Invalidation[] => [{ queryKey: queryKeys.calendarAll() }, { queryKey: queryKeys.dashboardAll() }],
  /** Every año tributario's draft (a rent mark or a place's DFL-2 flag moves its codes). */
  taxReturn: (): Invalidation[] => [{ queryKey: queryKeys.taxReturnAll() }],
  /** A declared residency period: the list, and every año tributario's regime. */
  taxResidency: (): Invalidation[] => [{ queryKey: queryKeys.taxResidency() }, { queryKey: queryKeys.taxReturnAll() }],
  /**
   * One account's page bundles in every unit (a unit the page is not showing must not keep an
   * older copy to step back to), and the blocks fetched apart: the
   * prepaid-vs-invested ones of every mortgage, since a property and its mortgage share one
   * ledger and a payment is written or edited from either page, and the pages that read every
   * loan's or card's page: the mortgage group, the card lanes (credit-card group and Liabilities)
   * and the Liabilities page.
   */
  accountPage: (accountId: string | number): Invalidation[] => [
    { queryKey: queryKeys.accountDetailAll(String(accountId)) },
    { queryKey: queryKeys.deptoPrepaymentsAll() },
    { queryKey: queryKeys.mortgageCompleteness() },
    { queryKey: queryKeys.mortgageGroupGlanceAll() },
    { queryKey: queryKeys.realEstateGroupGlanceAll() },
    { queryKey: queryKeys.liabilitiesGlanceAll() },
    { queryKey: queryKeys.portfolioGroupCcLanesAll() },
  ],
  /** The benchmarks built from the loans' own rates: their list is cached for good, and a new rate keeps the slug. */
  loanBenchmarks: (): Invalidation[] => [{ queryKey: queryKeys.benchmarks() }, { queryKey: queryKeys.benchmarkComparisonAll() }],
  accountFlows: (): Invalidation[] => [{ queryKey: queryKeys.accountFlowsAll() }],
  accountValuations: (accountId: number | string): Invalidation[] => [
    { queryKey: queryKeys.accountValuations(accountId) },
  ],
  /** What each row of a savings account is. */
  savingsRows: (accountId: number | string): Invalidation[] => [{ queryKey: queryKeys.savingsRows(accountId) }],
  /** The pages that list a savings deposit someone else paid in: its income kind, refund or exclusion is that mark. */
  outsideDeposits: (): Invalidation[] => [{ queryKey: queryKeys.savingsRowsAll() }, { queryKey: queryKeys.flowsDepositsReconciliationAll() }],
  realEstateExpenses: (): Invalidation[] => [{ queryKey: queryKeys.flowsRealEstateExpenses() }],
  realEstateCandidates: (): Invalidation[] => [
    { queryKey: queryKeys.realEstateUnlinkedPurchasesAll() },
    { queryKey: queryKeys.realEstateLinkCandidatesAll() },
  ],
  realEstateLinkCandidates: (): Invalidation[] => [{ queryKey: queryKeys.realEstateLinkCandidatesAll() }],
  sidebarNav: (): Invalidation[] => [{ queryKey: queryKeys.sidebarNav() }],
  movementMirrors: (): Invalidation[] => [{ queryKey: queryKeys.movementMirrorCandidates() }],
  /** Every surface that draws an entity's colour (bundles, group pages, account pages). */
  entityColors: (): Invalidation[] => [
    { queryKey: queryKeys.dashboardAll() },
    { queryKey: queryKeys.portfolioGroupAll() },
    { queryKey: queryKeys.mortgageGroupGlanceAll() },
    { queryKey: queryKeys.realEstateGroupGlanceAll() },
    { queryKey: queryKeys.liabilitiesGlanceAll() },
    { queryKey: queryKeys.portfolioGroupCcLanesAll() },
    { queryKey: queryKeys.accountDetailAll() },
    { queryKey: queryKeys.accountMonthlyPerformanceAll() },
    { queryKey: queryKeys.calendarAll() },
  ],
  dashboard: (): Invalidation[] => [{ queryKey: queryKeys.dashboardAll() }],
  /** The home bundle and the nav contexts, every display unit (what an account write moves there). */
  dashboardAndNav: (): Invalidation[] => [
    { queryKey: queryKeys.dashboardAll() },
    { queryKey: queryKeys.dashboardNavAll() },
  ],
  /** Movements written from an account page's form: its bundles, every flows list, the dashboard (every unit). */
  accountMovements: (accountId: string | number): Invalidation[] => [
    { queryKey: queryKeys.accountDetailAll(String(accountId)) },
    { queryKey: queryKeys.accountFlowsAll() },
    { queryKey: queryKeys.mortgageCompleteness() },
    // A movement on a loan's or a card's page moves the mortgage group and Liabilities pages.
    { queryKey: queryKeys.mortgageGroupGlanceAll() },
    { queryKey: queryKeys.realEstateGroupGlanceAll() },
    { queryKey: queryKeys.liabilitiesGlanceAll() },
    { queryKey: queryKeys.deptoPrepaymentsAll() },
    { queryKey: queryKeys.dashboardAll() },
    { queryKey: queryKeys.dashboardNavAll() },
  ],
  /** The account lists: sidebar tree, the panel's tree, the accounts list. */
  accountLists: (): Invalidation[] => [
    { queryKey: queryKeys.sidebarNav() },
    { queryKey: queryKeys.panelNetWorthTree() },
    { queryKey: queryKeys.accountsAll() },
  ],
  /** An account created, renamed, moved, deleted or excluded from totals in the panel. */
  panelAccounts: (): Invalidation[] => [
    { queryKey: queryKeys.accountsAll() },
    { queryKey: queryKeys.panelNetWorthTree() },
    { queryKey: queryKeys.sidebarNav() },
    { queryKey: queryKeys.dashboardAll() },
  ],
  /** A buy / sell rate saved from the rates page: its review list and everything the page draws. */
  ratesPage: (): Invalidation[] => [
    { queryKey: queryKeys.marketSeriesAll() },
    { queryKey: queryKeys.ratesGlanceAll() },
    { queryKey: queryKeys.fxBidAskGaps() },
  ],
  /** The watchlist page and the marquee built from it. */
  watchlist: (): Invalidation[] => [
    { queryKey: queryKeys.watchlistAll() },
    { queryKey: queryKeys.marketTickerAll() },
  ],
  jobQueue: (): Invalidation[] => [{ queryKey: queryKeys.jobQueue() }],
  ingestRuns: (): Invalidation[] => [{ queryKey: queryKeys.ingestRunsStatus() }],
  genericUniqueMerchants: (): Invalidation[] => [{ queryKey: queryKeys.genericUniqueMerchants() }],
  /** A broker's company name answered: the names on file, and the condition that asked. */
  brokerFundNames: (): Invalidation[] => [{ queryKey: queryKeys.brokerFundNames() }, { queryKey: queryKeys.messagesAll() }],
  /** An unverified card statement accepted (its notice ends), or its acceptance taken back: the card's list, the notice, and the job rows that count it. */
  cardUnverifiedStatements: (): Invalidation[] => [{ queryKey: queryKeys.cardUnverifiedStatementsAll() }, { queryKey: queryKeys.messagesAll() }, { queryKey: queryKeys.jobQueue() }],
  /**
   * A message's read or resolved state: every message list and count, and the job rows that list
   * their messages (and count the open ones).
   */
  messageReadState: (): Invalidation[] => [{ queryKey: queryKeys.messagesAll() }, { queryKey: queryKeys.jobQueue() }],
  /** Every query (the empty key is a prefix of all): a write that rewrites movements, a finished ingest run. */
  everything: (): Invalidation[] => [{ queryKey: [] }],
};

/** Invalidates what the resources name (each key once). */
export function invalidateResources(queryClient: QueryClient, ...groups: Invalidation[][]): Promise<void> {
  const seen = new Set<string>();
  const done: Promise<void>[] = [];
  for (const inv of groups.flat()) {
    const id = `${JSON.stringify(inv.queryKey)}|${inv.exact === true}`;
    if (seen.has(id)) continue;
    seen.add(id);
    done.push(queryClient.invalidateQueries({ queryKey: inv.queryKey, exact: inv.exact }));
  }
  return Promise.all(done).then(() => undefined);
}
