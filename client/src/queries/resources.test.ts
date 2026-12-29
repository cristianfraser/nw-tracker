import { describe, expect, it } from "vitest";
import { hashKey, QueryClient } from "@tanstack/react-query";
import { entityKeyLength, queryKeys } from "./keys";
import { invalidateResources, resources } from "./resources";

describe("resources", () => {
  it("an expense-line write refetches «Últimos gastos» (bug 13)", () => {
    const keys = resources.expenseLines().map((i) => i.queryKey);
    expect(keys).toContainEqual(queryKeys.dashboardAll());
    expect(keys).toContainEqual(queryKeys.flowsExpenses());
  });

  it("invalidates each key once", async () => {
    const qc = new QueryClient();
    const calls: unknown[] = [];
    qc.invalidateQueries = ((f: { queryKey: unknown }) => {
      calls.push(f.queryKey);
      return Promise.resolve();
    }) as QueryClient["invalidateQueries"];
    await invalidateResources(qc, resources.expenseLines(), resources.expenseLines(), resources.income());
    expect(calls).toEqual([queryKeys.flowsExpenses(), queryKeys.dashboardAll(), queryKeys.income()]);
  });

  it("display-unit keys declare their entity length; others throw", () => {
    expect(entityKeyLength(queryKeys.accountDetail("42", "usd", "monthly"))).toBe(2);
    expect(entityKeyLength(queryKeys.dashboard("clp"))).toBe(1);
    expect(() => entityKeyLength(queryKeys.sidebarNav())).toThrow(/entity length/);
  });

  it("a loan's new rate refetches the benchmark list and every comparison, whatever its slug", () => {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.benchmarks(), { benchmarks: [] });
    qc.setQueryData(queryKeys.benchmarkComparison("g:brokerage", "mortgage:1", "usd"), {});
    void invalidateResources(qc, resources.loanBenchmarks());
    expect(qc.getQueryState(queryKeys.benchmarks())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(queryKeys.benchmarkComparison("g:brokerage", "mortgage:1", "usd"))?.isInvalidated).toBe(true);
  });

  it("pins what each account, panel and operations resource invalidates", () => {
    const keysOf = (list: { queryKey: readonly unknown[] }[]) => list.map((i) => i.queryKey);
    expect(keysOf(resources.accountMovements(42))).toEqual([
      queryKeys.accountDetailAll("42"),
      queryKeys.accountFlowsAll(),
      queryKeys.mortgageCompleteness(),
      queryKeys.mortgageGroupGlanceAll(),
      queryKeys.realEstateGroupGlanceAll(),
      queryKeys.liabilitiesGlanceAll(),
      queryKeys.deptoPrepaymentsAll(),
      queryKeys.dashboardAll(),
      queryKeys.dashboardNavAll(),
    ]);
    expect(keysOf(resources.dashboardAndNav())).toEqual([queryKeys.dashboardAll(), queryKeys.dashboardNavAll()]);
    expect(keysOf(resources.panelAccounts())).toEqual([
      queryKeys.accountsAll(),
      queryKeys.panelNetWorthTree(),
      queryKeys.sidebarNav(),
      queryKeys.dashboardAll(),
    ]);
    expect(keysOf(resources.accountLists())).toEqual([
      queryKeys.sidebarNav(),
      queryKeys.panelNetWorthTree(),
      queryKeys.accountsAll(),
    ]);
    expect(keysOf(resources.watchlist())).toEqual([queryKeys.watchlistAll(), queryKeys.marketTickerAll()]);
    expect(keysOf(resources.ratesPage())).toEqual([
      queryKeys.marketSeriesAll(),
      queryKeys.ratesGlanceAll(),
      queryKeys.fxBidAskGaps(),
    ]);
    expect(keysOf(resources.jobQueue())).toEqual([queryKeys.jobQueue()]);
    expect(keysOf(resources.ingestRuns())).toEqual([queryKeys.ingestRunsStatus()]);
    expect(keysOf(resources.genericUniqueMerchants())).toEqual([queryKeys.genericUniqueMerchants()]);
    expect(keysOf(resources.messageReadState())).toEqual([queryKeys.messagesAll(), queryKeys.jobQueue()]);
  });

  it("an account write reaches every unit's copy of its page and of the dashboard", async () => {
    const qc = new QueryClient();
    for (const unit of ["clp", "usd", "eur"]) {
      qc.setQueryData(queryKeys.accountDetail("42", unit, "monthly"), unit);
      qc.setQueryData(queryKeys.dashboard(unit), unit);
      qc.setQueryData(queryKeys.dashboardNav("net_worth", unit), unit);
    }
    qc.setQueryData(queryKeys.accountDetail("43", "usd", "monthly"), "other");
    await invalidateResources(qc, resources.accountMovements(42));
    for (const unit of ["clp", "usd", "eur"]) {
      expect(qc.getQueryState(queryKeys.accountDetail("42", unit, "monthly"))?.isInvalidated).toBe(true);
      expect(qc.getQueryState(queryKeys.dashboard(unit))?.isInvalidated).toBe(true);
      expect(qc.getQueryState(queryKeys.dashboardNav("net_worth", unit))?.isInvalidated).toBe(true);
    }
    expect(qc.getQueryState(queryKeys.accountDetail("43", "usd", "monthly"))?.isInvalidated).toBe(false);
  });

  it("«everything» reaches every query, like a bare invalidateQueries()", async () => {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.sidebarNav(), 1);
    qc.setQueryData(queryKeys.dashboard("clp"), 2);
    await invalidateResources(qc, resources.everything());
    expect(qc.getQueryState(queryKeys.sidebarNav())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(queryKeys.dashboard("clp"))?.isInvalidated).toBe(true);
  });

  it("a flows or market write reaches every unit's copy of the pages keyed on it", async () => {
    const qc = new QueryClient();
    const params = (unit: string) => ({
      unit,
      mode: "split" as const,
      level: "category" as const,
      range: "1y" as const,
      excludedBigGroups: [],
      includePreTax: false,
    });
    const keysFor = (unit: string) => [
      queryKeys.dashboard(unit),
      queryKeys.flowsOverview(unit, "split"),
      queryKeys.flowsExpensesSummary(unit),
      queryKeys.flowsExpenseLines(unit, { kind: "uncategorized", include_pre_tax: false }, { page: 1, pageSize: 10 }),
      queryKeys.flowsExpensesSpent(params(unit)),
      queryKeys.flowsExpensesSpentLines(params(unit), "2026-11", null, null),
      queryKeys.refundCandidates(unit, { source: "cc", account_id: 7, line_id: 8 }, ""),
      queryKeys.incomePage(unit),
      queryKeys.flowsDepositsPage(unit),
      queryKeys.watchlist(unit),
      queryKeys.marketTicker(unit),
      queryKeys.marketSeries(unit),
      queryKeys.ratesGlance(unit),
    ];
    for (const unit of ["clp", "usd", "eur"]) for (const key of keysFor(unit)) qc.setQueryData(key, unit);
    await invalidateResources(
      qc,
      resources.expenseLines(),
      resources.income(),
      resources.deposits(),
      resources.watchlist(),
      resources.ratesPage()
    );
    for (const unit of ["clp", "usd", "eur"]) {
      for (const key of keysFor(unit)) expect(qc.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true);
    }
    // A line's row edit reaches the lists in every unit too.
    const qc2 = new QueryClient();
    qc2.setQueryData(queryKeys.flowsExpenseLines("eur", { kind: "deposit_matched", include_pre_tax: true }), 1);
    await invalidateResources(qc2, resources.expenseLineRows());
    expect(
      qc2.getQueryState(queryKeys.flowsExpenseLines("eur", { kind: "deposit_matched", include_pre_tax: true }))?.isInvalidated
    ).toBe(true);
  });

  it("the flows keys hold across a unit (and page or window) change, never across lists", () => {
    const entity = (key: readonly unknown[]) => hashKey(key.slice(0, entityKeyLength(key)));
    const uncategorized = { kind: "uncategorized", include_pre_tax: false } as const;
    const page = (n: number) => ({ page: n, pageSize: 10 });
    expect(entity(queryKeys.flowsExpenseLines("usd", uncategorized, page(2)))).toBe(
      entity(queryKeys.flowsExpenseLines("clp", uncategorized, page(1)))
    );
    expect(entity(queryKeys.flowsExpenseLines("usd", uncategorized))).not.toBe(
      entity(queryKeys.flowsExpenseLines("usd", { kind: "deposit_matched", include_pre_tax: false }))
    );
    expect(entity(queryKeys.flowsExpenseLines("usd", { kind: "facturacion", account_id: 1, billing_month: "2026-10" }))).not.toBe(
      entity(queryKeys.flowsExpenseLines("usd", { kind: "facturacion", account_id: 1, billing_month: "2026-11" }))
    );
    expect(entity(queryKeys.flowsOverview("usd", "split", 90))).toBe(entity(queryKeys.flowsOverview("clp", "total")));
    expect(entity(queryKeys.flowsPl("usd", 90))).toBe(entity(queryKeys.flowsPl("clp")));
    expect(entity(queryKeys.refundCandidates("usd", { source: "cc", account_id: 7, line_id: 8 }, ""))).not.toBe(entity(queryKeys.refundCandidates("usd", { source: "checking", account_id: 7, line_id: 8 }, "")));
    expect(entity(queryKeys.projections("usd", "{}"))).toBe(entity(queryKeys.projections("clp", '{"a":1}')));
  });
});
